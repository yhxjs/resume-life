import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { dataGeneration, getDb, inTransaction, now, withReadSnapshot } from "./db";
import { withoutWaitingForLock } from "./operation-deadline";
import { McpOperationError } from "./mcp-errors";
import { assertMcpCacheCapacity, assertMcpCacheFresh, recordMcpCacheRetention } from "./mcp-cache";
import { jobMatchesArguments, mcpInputHash } from "./mcp-job-input";
import { MCP_JOB_OPERATIONS } from "@/mcp/job-policy.mjs";
import { isMcpProcessAlive } from "./mcp-work-leases";
import { assertMcpReceiptCreationAllowed } from "./mcp-receipt-replay";

type JobReservation = { input_hash: string; payload_json: string | null; generation: string;
  status: string; owner_pid: number; lease_expires_at: string; deadline_at: string };

function matchingJob(operation: string, key: string, input: object, generation: string) {
  if (!Object.hasOwn(MCP_JOB_OPERATIONS, operation)) return;
  const job = getDb().prepare("SELECT input_hash,payload_json,generation,status,owner_pid,lease_expires_at,deadline_at FROM mcp_jobs WHERE operation=? AND request_key=?")
    .get(operation, key) as JobReservation | undefined;
  if (job && (job.generation !== generation || !jobMatchesArguments(job, input, key))) {
    throw new McpOperationError("CONFLICT", "任务幂等键属于其他参数或数据世代");
  }
  return job;
}

function matchingReceipt(tool: string, key: string, hash: string, generation: string) {
  const receipt = getDb().prepare("SELECT input_hash,generation,target_id FROM mcp_creation_receipts WHERE tool=? AND request_key=?")
    .get(tool, key) as { input_hash: string; generation: string; target_id: number } | undefined;
  if (receipt) {
    if (receipt.input_hash !== hash) throw new McpOperationError("CONFLICT", "此幂等键已用于不同内容，请使用新的幂等键");
    if (receipt.generation !== generation) throw new McpOperationError("CONFLICT", "数据已恢复，请核对当前记录并使用新的幂等键");
  }
  return receipt;
}

/** Check before new work starts. A synchronous owner already in flight may still finish after its waiting job ends. */
export function assertMcpJobCanStart(operation: string, key: string, input: object) {
  inTransaction(() => {
    const generation = dataGeneration() ?? "initial";
    // Before job reservations were shared, a synchronous commit could use different
    // arguments from an older failed job. Replay that validated commit without new work.
    if (matchingReceipt(operation, key, mcpInputHash(input), generation)) return;
    const job = matchingJob(operation, key, input, generation);
    if (!job) return;
    if (job.status !== "running" || job.deadline_at <= now() || job.lease_expires_at <= now() || !isMcpProcessAlive(job.owner_pid)) {
      throw new McpOperationError("CONFLICT", "此幂等键的任务已结束，请核对任务结果并使用新的幂等键", { retryable: false });
    }
  });
}

/** Receipt and business mutation commit together. Keep tombstones across deletion/restore. */
export function mcpCreateOnce(tool: string, key: string, input: object,
  create: () => { id: number }, exists: (id: number) => boolean): { id: number } {
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw new McpOperationError("INVALID_ARGUMENT", "幂等键需为 8–128 位字母、数字或 ._:-");
  return inTransaction(() => {
    const db = getDb();
    const hash = mcpInputHash(input);
    const generation = dataGeneration() ?? "initial";
    const receipt = matchingReceipt(tool, key, hash, generation);
    if (receipt) {
      if (!exists(receipt.target_id)) throw new McpOperationError("CONFLICT", "此前创建的记录已删除，请核对后使用新的幂等键");
      return { id: receipt.target_id };
    }
    assertMcpReceiptCreationAllowed();
    // The OCR attempt is claimed before the model call. Its key belongs to the same extraction job.
    const operation = tool === "extract_uploaded_file:attempt" ? "extract_uploaded_file" : tool;
    matchingJob(operation, key, input, generation);
    const result = create();
    db.prepare("INSERT INTO mcp_creation_receipts (tool, request_key, input_hash, generation, target_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(tool, key, hash, generation, result.id, now());
    // The creation capability never grants access to subsequent edits, even on replay.
    return { id: result.id };
  });
}

export function recordMcpOperation(input: { requestId: string; tool: string; targetId: number | null; errorCode?: string; durationMs: number }) {
  // Diagnostic failures must never turn a committed operation into an apparent failure.
  try {
    withoutWaitingForLock(() => inTransaction(() => {
      const db = getDb();
      db.prepare("INSERT INTO mcp_operation_logs (request_id, tool, target_id, status, error_code, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(input.requestId, input.tool, input.targetId, input.errorCode ? "error" : "success", input.errorCode ?? null, Math.max(0, Math.round(input.durationMs)), now());
      db.exec("DELETE FROM mcp_operation_logs WHERE id < (SELECT id FROM mcp_operation_logs ORDER BY id DESC LIMIT 1 OFFSET 4999)");
    }));
  } catch { console.error("[mcp] 操作记录写入失败"); }
}

/** Multi-record operations retain their exact result alongside the receipt in one transaction. */
export function mcpCreateWithResult<T extends { id: number }>(tool: string, key: string, input: object, create: () => T, exists: (id: number) => boolean,
  options: { chunked?: boolean } = {}): T {
  return inTransaction(() => {
    let created: T | undefined;
    mcpCreateOnce(tool, key, input, () => { created = create(); return { id: created.id }; }, exists);
    if (created) {
      const bytes = Buffer.from(JSON.stringify(created));
      const chunked = bytes.length > 2 * 1024 * 1024;
      if (chunked && !options.chunked) throw new McpOperationError("INVALID_ARGUMENT", "批量操作结果过大，请分批提交");
      // The marker has no id, so it cannot collide with any existing result.
      const result = chunked ? JSON.stringify({ mcpResultChunks: 1, byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }) : bytes.toString("utf8");
      assertMcpCacheCapacity(Buffer.byteLength(result) + (chunked ? bytes.length : 0));
      recordMcpCacheRetention(tool, key);
      getDb().prepare("INSERT INTO mcp_operation_results(tool,request_key,result_json) VALUES(?,?,?)").run(tool, key, result);
      if (chunked) {
        const insert = getDb().prepare("INSERT INTO mcp_operation_result_chunks(tool,request_key,chunk_index,bytes) VALUES(?,?,?,?)");
        const chunkBytes = 1024 * 1024;
        for (let offset = 0; offset < bytes.length; offset += chunkBytes) insert.run(tool, key, offset / chunkBytes, bytes.subarray(offset, offset + chunkBytes));
      }
      return created;
    }
    return readMcpOperationResult(tool, key) as T;
  });
}

export function readMcpOperationResult(tool: string, key: string, reader?: DatabaseSync): object {
  const read = (db: DatabaseSync) => {
    const row = db.prepare(`SELECT r.generation,r.created_at,o.result_json FROM mcp_creation_receipts r
      LEFT JOIN mcp_operation_results o ON o.tool=r.tool AND o.request_key=r.request_key WHERE r.tool=? AND r.request_key=?`)
      .get(tool, key) as { generation: string; created_at: string; result_json: string | null } | undefined;
    if (!row) throw new McpOperationError("NOT_FOUND", "操作回执不存在");
    if (row.generation !== (dataGeneration(db) ?? "initial")) throw new McpOperationError("CONFLICT", "数据已恢复，旧批量结果失效");
    if (!row.result_json) throw new McpOperationError("NOT_FOUND", "操作结果已失效");
    assertMcpCacheFresh(tool, key, row.created_at, db);
    const result = JSON.parse(row.result_json);
    if (result.mcpResultChunks !== 1 || Object.hasOwn(result, "id")) return result as object;
    const chunks = db.prepare("SELECT chunk_index,bytes FROM mcp_operation_result_chunks WHERE tool=? AND request_key=? ORDER BY chunk_index")
      .all(tool, key) as { chunk_index: number; bytes: Uint8Array }[];
    const bytes = Buffer.concat(chunks.map(chunk => chunk.bytes));
    if (!chunks.length || chunks.some((chunk, index) => chunk.chunk_index !== index) || bytes.length !== result.byteLength ||
        createHash("sha256").update(bytes).digest("hex") !== result.sha256) throw new McpOperationError("NOT_FOUND", "缓存结果不完整，请重新捕获来源");
    return JSON.parse(bytes.toString("utf8")) as object;
  };
  // Reuse an enclosing transaction so receipts committed by this operation are
  // visible. Standalone readers need only a consistent WAL snapshot.
  if (reader) return read(reader);
  const db = getDb();
  return db.isTransaction ? read(db) : withReadSnapshot(read);
}
