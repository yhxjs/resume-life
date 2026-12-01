import { randomUUID } from "node:crypto";
import { JOB_ARGUMENTS_REQUIRED, JOB_NOT_FOUND, JOB_RUNNING } from "@/mcp/job-policy.mjs";
import { dataGeneration, getDb, inTransaction, now, withCurrentReadSnapshot } from "./db";
import { withDataGenerationScope } from "./data-generation";
import { classifyMcpError, McpOperationError } from "./mcp-errors";
import { isSqliteBusy, OperationTimeoutError, withoutWaitingForLock, withOperationGuard, withOperationLimits } from "./operation-deadline";
import { mcpCleanupScope, MCP_WORK_LEASE_MS } from "./mcp-work-leases";
import { mcpContextPage, type ContextPageInput } from "./mcp-context";
import { fitPage, pageParams } from "./mcp-read";
import { assertMcpCacheCapacity, mcpCacheExpiresAt, recordMcpCacheRetention } from "./mcp-cache";
import { withMcpProgress, type McpProgress } from "./mcp-progress";
import { mcpJobId, rememberJobSources } from "./mcp-job-record-links";
import { jobInputFingerprint, jobMatchesReceipt, mcpInputHash } from "./mcp-job-input";
import { getMcpJobReceipt } from "./mcp-job-receipts";
import { observedOwnerExit, resolveMcpJobState, type McpJobState, type McpJobStatus } from "./mcp-job-state";

type Job = { job_id: string; operation: string; request_key: string; input_hash: string; generation: string;
  payload_json: string | null; required_tools: string; status: McpJobStatus; owner_token: string; owner_pid: number;
  lease_expires_at: string; deadline_at: string; result_json: string | null; error_code: string | null; created_at: string; updated_at: string;
  last_heartbeat_at: string | null };
const active = new Map<string, AbortController>();
const expiry = () => new Date(Date.now() + MCP_WORK_LEASE_MS).toISOString();
const load = (id: string, db = getDb()) => db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id) as Job | undefined;

function metadata(row: Job, db = getDb()) {
  const invalidated = row.generation !== (dataGeneration(db) ?? "initial");
  const progress = db.prepare("SELECT phase,completed,total,unit,updated_at AS updatedAt FROM mcp_job_progress WHERE job_id=?").get(row.job_id) as
    (McpProgress & { updatedAt: string }) | undefined;
  return { jobId: row.job_id, operation: row.operation, idempotencyKey: row.request_key,
    status: invalidated ? "invalidated" : row.status, errorCode: invalidated ? "CONFLICT" : row.error_code,
    createdAt: row.created_at, updatedAt: row.updated_at, deadlineAt: row.deadline_at,
    progress: progress && row.status === "succeeded" ? { ...progress, phase: "succeeded" as const, updatedAt: row.updated_at } : progress ?? null,
    elapsedMs: Math.max(0, (row.status === "running" && !invalidated ? Date.now() : Date.parse(row.updated_at)) - Date.parse(row.created_at)),
    lastHeartbeatAt: row.last_heartbeat_at ?? row.updated_at };
}

function completedJobResult(row: Job, metadataOnly: boolean, db: ReturnType<typeof getDb>) {
  if (mcpCacheExpiresAt("job", row.job_id, row.updated_at, db) <= Date.now()) return "expired";
  if (row.result_json === null) return "unavailable";
  if (getMcpJobReceipt(row.job_id, { metadataOnly }, db)) return "available";
  // Original arguments can only recover a live legacy descriptor with a domain receipt.
  if (row.payload_json === null && !row.input_hash.startsWith("operation:") &&
    db.prepare("SELECT 1 FROM mcp_creation_receipts WHERE tool=? AND request_key=? AND generation=?").get(row.operation, row.request_key, row.generation)) {
    return "original_arguments_required";
  }
  return "unavailable";
}

function visible(row: Job, readOnly = false, db = getDb()) {
  const job = metadata(row, db);
  const state = job.status === "succeeded" ? completedJobResult(row, readOnly, db) : "unavailable";
  return { ...job, resultAvailable: state === "available",
    ...(state === "expired" || state === "original_arguments_required" ? { resultUnavailableReason: state } : {}),
    result: { tool: "get_mcp_job_result", jobId: row.job_id } };
}

function settleJobForRead(row: Job, state: ReturnType<typeof resolveMcpJobState>, at: string) {
  try { return withoutWaitingForLock(() => recoverMcpJob(row.job_id, undefined, at), true); }
  catch (error) {
    if (!isSqliteBusy(error)) throw error;
    // Only a persisted early owner exit is proof for a later reader. The
    // timestamps themselves are durable even while another writer holds the lock.
    return observedOwnerExit(row, state.status, at) ? row : { ...row, ...state, last_heartbeat_at: row.last_heartbeat_at ?? row.updated_at };
  }
}

/** Project status without loading result bodies or consuming a pending recovery payload. */
export function getMcpJobMetadata(id: string, permits: (tool: string) => boolean, at = now()) {
  const row = getDb().prepare(`SELECT job_id,operation,request_key,input_hash,generation,payload_json,required_tools,
    status,owner_token,owner_pid,lease_expires_at,deadline_at,NULL AS result_json,error_code,created_at,updated_at,last_heartbeat_at
    FROM mcp_jobs WHERE job_id=?`).get(id) as Job | undefined;
  if (!row) throw new McpOperationError("NOT_FOUND", "任务不存在");
  if (!(JSON.parse(row.required_tools) as string[]).every(permits)) throw new McpOperationError("FORBIDDEN", "未获任务来源读取权限");
  const lastHeartbeatAt = row.last_heartbeat_at ?? row.updated_at;
  if (row.generation === (dataGeneration() ?? "initial")) {
    const receipt = row.status === "running" || row.status === "interrupted"
      ? getMcpJobReceipt(id, { metadataOnly: true }) : undefined;
    const state = resolveMcpJobState(row, row.generation, receipt, at);
    Object.assign(row, observedOwnerExit(row, state.status, at) ? settleJobForRead(row, state, at) : state);
  }
  const job = metadata(row);
  return { ...job, lastHeartbeatAt };
}

type Recovery = (operation: string, key: string, db?: ReturnType<typeof getDb>) => object | undefined;

function committedAt(row: Job): string | undefined {
  const receipt = getMcpJobReceipt(row.job_id);
  if (!receipt) return;
  // A job may be created from a pre-existing synchronous receipt. Later heartbeats never extend retention.
  return receipt.created_at > row.created_at ? receipt.created_at : row.created_at;
}

function recoveredDescriptor(row: Job, at: string, readResult: () => object | undefined, db = getDb()) {
  const receipt = getMcpJobReceipt(row.job_id, { metadataOnly: true }, db);
  const sourceExpiresAt = receipt ? mcpCacheExpiresAt(row.operation, row.request_key, receipt.created_at, db) : Infinity;
  if (row.payload_json && Math.min(sourceExpiresAt, mcpCacheExpiresAt("job", row.job_id, at, db)) > Date.now()) {
    try {
      const result = readResult();
      if (!result) return undefined;
      // Job results are descriptors; large bodies remain in their own paged caches.
      const text = JSON.stringify(result);
      return Buffer.byteLength(text) <= 32_000 ? text : null;
    } catch (error) {
      if (!(error instanceof McpOperationError) || !["NOT_FOUND", "CONFLICT", "INVALID_ARGUMENT"].includes(error.code)) throw error;
      return undefined;
    }
  }
  return null;
}

function finishJob(row: Job, at: string, readResult: () => object | undefined): Job {
  const cached = recoveredDescriptor(row, at, readResult);
  const completed: Job = { ...row, status: "succeeded", error_code: null, updated_at: at,
    last_heartbeat_at: row.last_heartbeat_at ?? row.updated_at, result_json: cached ?? null };
  if (cached === undefined) return completed;
  if (cached !== null) {
    try {
      assertMcpCacheCapacity(Buffer.byteLength(cached), 0, getDb(), Buffer.byteLength(row.payload_json ?? "") + Buffer.byteLength(row.result_json ?? ""));
    } catch (error) {
      // The receipt proves the result. Keep the arguments for another attempt at persisting it.
      if (error instanceof McpOperationError && error.code === "BUSY") return completed;
      throw error;
    }
  }
  // Preserve the original arguments before clearing a pre-upgrade job's payload.
  const fingerprint = row.payload_json && !row.input_hash.startsWith("operation:")
    ? jobInputFingerprint(JSON.parse(row.payload_json)) : null;
  getDb().prepare("UPDATE mcp_jobs SET status='succeeded',input_hash=COALESCE(?,input_hash),result_json=?,payload_json=NULL,error_code=NULL,last_heartbeat_at=COALESCE(last_heartbeat_at,updated_at),updated_at=? WHERE job_id=?")
    .run(fingerprint, cached, at, row.job_id);
  getDb().prepare("UPDATE mcp_job_progress SET phase='succeeded',updated_at=? WHERE job_id=?").run(at, row.job_id);
  return { ...completed, input_hash: fingerprint ?? row.input_hash, payload_json: null };
}

/** Lease/process checks never relaunch work. The commit outlives the job payload and result caches. */
export function recoverMcpJob(id: string, recover?: Recovery, observedAt?: string): Job {
  return inTransaction(() => {
    const row = load(id);
    if (!row) throw new McpOperationError("NOT_FOUND", "任务不存在");
    if (row.generation !== (dataGeneration() ?? "initial")) return row;
    const receipt = row.status === "running" || row.status === "interrupted" ? getMcpJobReceipt(id) : undefined;
    const state = resolveMcpJobState(row, row.generation, receipt, observedAt);
    if (receipt) {
      // Keep the payload available until a caller can reconstruct the result.
      if (!recover) return { ...row, ...state, last_heartbeat_at: row.last_heartbeat_at ?? row.updated_at };
      return finishJob(row, state.updated_at, () => recover(row.operation, row.request_key));
    }
    if (row.status === "running" && state.status === "failed") {
      // A poll can beat the worker's timeout callback. Persist the same terminal
      // outcome here so clients never observe a transient interrupted/CANCELLED.
      getDb().prepare(`UPDATE mcp_jobs SET status='failed',error_code='TIMEOUT',payload_json=NULL,
        last_heartbeat_at=COALESCE(last_heartbeat_at,updated_at),updated_at=deadline_at WHERE job_id=?`).run(id);
      active.get(id)?.abort(new OperationTimeoutError());
      return load(id)!;
    }
    if (row.status === "running" && state.status === "interrupted") {
      getDb().prepare("UPDATE mcp_jobs SET status='interrupted',error_code='CANCELLED' WHERE job_id=?").run(id);
      return load(id)!;
    }
    return row;
  });
}

function authorized(id: string, permits: (tool: string) => boolean, db = getDb()) {
  const row = load(id, db);
  if (!row) throw new McpOperationError("NOT_FOUND", JOB_NOT_FOUND);
  if (!(JSON.parse(row.required_tools) as string[]).every(permits)) throw new McpOperationError("FORBIDDEN", "未获任务来源读取权限");
  return row;
}
function recoverJobForRead(row: Job, permits: (tool: string) => boolean, recover: Recovery | undefined, db: ReturnType<typeof getDb>) {
  if (row.status !== "running" && row.status !== "interrupted") return;
  const at = now(), id = row.job_id;
  const receipt = getMcpJobReceipt(id, { metadataOnly: true }, db);
  const state = resolveMcpJobState(row, dataGeneration(db) ?? "initial", receipt, at);
  if (state.status !== row.status) {
    // Persist transitions when possible. The subsequent page read may fail
    // independently, for example when the committed descriptor has expired.
    try {
      withoutWaitingForLock(() => inTransaction(() => {
        authorized(id, permits, db);
        recoverMcpJob(id, recover, at);
      }), true);
    } catch (error) { if (!isSqliteBusy(error)) throw error; }
  }
}

function projectJob(row: Job, recover: Recovery | undefined, reader: ReturnType<typeof getDb>): Job {
  if (row.status !== "running" && row.status !== "interrupted") return row;
  const generation = dataGeneration(reader) ?? "initial";
  if (row.generation !== generation) return row;
  const proof = getMcpJobReceipt(row.job_id, { metadataOnly: true }, reader), observedAt = now();
  const projected = resolveMcpJobState(row, generation, proof, observedAt);
  if (projected.status === row.status || observedOwnerExit(row, projected.status, observedAt)) return row;
  const result = proof && recover && recoveredDescriptor(row, projected.updated_at, () => recover(row.operation, row.request_key, reader), reader);
  return { ...row, ...projected, result_json: result ?? null, last_heartbeat_at: row.last_heartbeat_at ?? row.updated_at };
}

function readJob<T>(id: string, permits: (tool: string) => boolean, recover: Recovery | undefined,
  read: (row: Job, db: ReturnType<typeof getDb>) => T) {
  const db = getDb();
  recoverJobForRead(authorized(id, permits, db), permits, recover, db);
  return withCurrentReadSnapshot(reader => read(projectJob(authorized(id, permits, reader), recover, reader), reader));
}
export function getMcpJob(id: string, permits: (tool: string) => boolean, recover?: Recovery) {
  return readJob(id, permits, recover, (row, db) => visible(row, true, db));
}
export function getMcpJobResult(id: string, page: ContextPageInput, permits: (tool: string) => boolean, recover?: Recovery) {
  // Recover transitions first, then read the descriptor and its proof from one
  // snapshot. Completed results remain readable while another writer is active.
  return readJob(id, permits, recover, (row, db) => {
    if (row.generation !== (dataGeneration(db) ?? "initial")) throw new McpOperationError("CONFLICT", "数据已恢复，旧任务结果失效");
    if (row.status === "running") throw new McpOperationError("BUSY", JOB_RUNNING);
    const state = row.status === "succeeded" ? completedJobResult(row, true, db) : "unavailable";
    if (state === "expired") throw new McpOperationError("NOT_FOUND", "缓存结果已过期，请核对正式记录并用新幂等键重新生成");
    if (state === "original_arguments_required") throw new McpOperationError("NOT_FOUND", JOB_ARGUMENTS_REQUIRED);
    if (state !== "available" || row.result_json === null) throw new McpOperationError("NOT_FOUND", "任务无可用结果；请核对状态后使用新幂等键");
    return mcpContextPage(JSON.parse(row.result_json), page, db);
  });
}
export function listMcpJobs(input: { cursor?: string; limit?: number }, permits: (tool: string) => boolean, recover?: Recovery) {
  const { limit, idCursor } = pageParams(input);
  const before = idCursor ?? Number.MAX_SAFE_INTEGER;
  const db = getDb();
  const canRead = (row: Job) => (JSON.parse(row.required_tools) as string[]).every(permits);
  // A numeric rowid cursor scans every row even when a page contains only unauthorized tasks.
  const pageWindow = "FROM mcp_jobs WHERE rowid < ? ORDER BY rowid DESC LIMIT ?";
  // Settle only the visible jobs that may need a write before opening the page's snapshot.
  const pending = db.prepare(`SELECT * FROM mcp_jobs WHERE rowid IN (SELECT rowid ${pageWindow}) AND status IN ('running','interrupted')`)
    .all(before, limit) as Job[];
  for (const row of pending) if (canRead(row)) recoverJobForRead(row, permits, recover, db);
  return withCurrentReadSnapshot(reader => {
    const rows = reader.prepare(`SELECT rowid AS id,* ${pageWindow}`).all(before, limit + 1) as (Job & { id: number })[];
    const selected = rows.slice(0, limit);
    const cursors = new Map(selected.map(row => [row.job_id, String(row.id)]));
    const items = selected.filter(canRead).map(row => visible(projectJob(row, recover, reader), true, reader));
    return fitPage(items, rows.length > limit ? String(selected.at(-1)!.id) : null, item => cursors.get(item.jobId)!);
  });
}
export function cancelMcpJob(id: string, permits: (tool: string) => boolean, recover?: Recovery) {
  return inTransaction(() => {
    authorized(id, permits);
    const row = recoverMcpJob(id, recover);
    if (!permits(row.operation)) throw new McpOperationError("FORBIDDEN", "未获对应任务写权限");
    if (row.generation !== (dataGeneration() ?? "initial")) throw new McpOperationError("CONFLICT", "数据已恢复，旧任务已失效");
    if (row.status === "running") {
      getDb().prepare("UPDATE mcp_jobs SET status='cancelled',error_code='CANCELLED',payload_json=NULL,last_heartbeat_at=COALESCE(last_heartbeat_at,updated_at),updated_at=? WHERE job_id=?").run(now(), id);
      active.get(id)?.abort(new McpOperationError("CANCELLED", "任务已取消"));
    }
    return visible(row.status === "running" ? load(id)! : row);
  });
}

function assertJobSlotAvailable(generation: string, at: string) {
  const limit = 8, db = getDb();
  const candidates = db.prepare(`SELECT j.job_id,j.status,j.error_code,j.generation,j.owner_pid,j.lease_expires_at,
    j.deadline_at,j.created_at,j.updated_at,r.tool AS receipt_tool FROM mcp_jobs j
    LEFT JOIN mcp_creation_receipts r ON r.tool=j.operation AND r.request_key=j.request_key AND r.generation=j.generation
    WHERE j.status='running' AND j.generation=? AND j.lease_expires_at>? AND j.deadline_at>?`)
    .all(generation, at, at) as (McpJobState & { job_id: string; receipt_tool: string | null })[];
  if (candidates.length < limit) return;
  let running = 0;
  for (const row of candidates) {
    const receipt = row.receipt_tool ? getMcpJobReceipt(row.job_id, { metadataOnly: true }, db) : undefined;
    const state = resolveMcpJobState(row, generation, receipt, at);
    if (observedOwnerExit(row, state.status, at)) {
      db.prepare("UPDATE mcp_jobs SET status='interrupted',error_code='CANCELLED' WHERE job_id=?").run(row.job_id);
    }
    if (state.status === "running" && ++running >= limit) throw new McpOperationError("BUSY", "运行中任务数量达到上限");
  }
}

export function startMcpJob(input: { operation: string; payload: Record<string, unknown>; requiredTools: string[]; timeoutMs: number },
  run: (signal: AbortSignal) => Promise<object>, recover?: Recovery) {
  const key = input.payload.idempotencyKey;
  if (typeof key !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw new McpOperationError("INVALID_ARGUMENT", "任务参数需要原操作的幂等键");
  const id = mcpJobId(input.operation, key), fingerprint = jobInputFingerprint(input.payload), owner = randomUUID();
  const created = inTransaction(() => {
    const generation = dataGeneration() ?? "initial";
    const attempt = input.operation === "extract_uploaded_file" ? "extract_uploaded_file:attempt" : null;
    const receipts = getDb().prepare("SELECT input_hash,generation FROM mcp_creation_receipts WHERE tool IN (?,?) AND request_key=?")
      .all(input.operation, attempt, key) as { input_hash: string; generation: string }[];
    if (receipts.some(receipt => receipt.generation !== generation || !jobMatchesReceipt({ input_hash: fingerprint, payload_json: null }, receipt.input_hash))) {
      throw new McpOperationError("CONFLICT", "原操作幂等键已用于不同参数或数据世代");
    }
    const previous = load(id);
    if (previous) {
      if (previous.generation !== generation) throw new McpOperationError("CONFLICT", "任务幂等键属于其他参数或数据世代");
      if (previous.input_hash !== fingerprint) {
        if (previous.input_hash !== mcpInputHash(input.payload)) throw new McpOperationError("CONFLICT", "任务幂等键属于其他参数或数据世代");
        getDb().prepare("UPDATE mcp_jobs SET input_hash=? WHERE job_id=?").run(fingerprint, id);
      }
      return false;
    }
    const at = now();
    assertJobSlotAvailable(generation, at);
    assertMcpCacheCapacity(Buffer.byteLength(JSON.stringify(input.payload)));
    recordMcpCacheRetention("job", id);
    getDb().prepare(`INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,required_tools,status,owner_token,owner_pid,lease_expires_at,deadline_at,created_at,updated_at,last_heartbeat_at)
      VALUES(?,?,?,?,?,?,?,'running',?,?,?,?,?,?,?)`).run(id, input.operation, key, fingerprint, generation, JSON.stringify(input.payload),
        JSON.stringify(input.requiredTools), owner, process.pid, expiry(), new Date(Date.now() + input.timeoutMs).toISOString(), at, at, at);
    getDb().prepare("INSERT INTO mcp_job_progress(job_id,phase,completed,total,unit,updated_at) VALUES(?,'starting',0,NULL,'steps',?)").run(id, at);
    rememberJobSources(id, input.operation, input.payload);
    return true;
  });
  if (created) {
    const generation = dataGeneration(), controller = new AbortController(); active.set(id, controller);
    // Separate request limits and generation scopes: transport disconnect is not task cancellation.
    setImmediate(() => { void execute(); });
    async function execute() {
      const database = mcpCleanupScope(() => getDb());
      const row = database.prepare("SELECT deadline_at,status FROM mcp_jobs WHERE job_id=?").get(id) as Job | undefined;
      // A synchronous receipt can already prove completion even if the descriptor could not be persisted.
      if (!row || row.status !== "running" || recover && getMcpJobReceipt(id, { metadataOnly: true }, database)) {
        active.delete(id); return;
      }
      const remainingMs = Math.max(0, Date.parse(row.deadline_at) - Date.now());
      const deadline = performance.now() + remainingMs;
      const timeout = setTimeout(() => controller.abort(new OperationTimeoutError()), remainingMs);
      const guard = () => {
        controller.signal.throwIfAborted();
        const row = database.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id) as Job | undefined;
        if (!row || row.owner_token !== owner || row.status !== "running" || row.lease_expires_at <= now()) throw new McpOperationError("CANCELLED", "任务已取消或执行权已失效");
        if (row.deadline_at <= now()) throw new OperationTimeoutError();
      };
      const heartbeat = setInterval(() => {
        try { mcpCleanupScope(() => inTransaction(() => {
          const heartbeatAt = now();
          if (!getDb().prepare("UPDATE mcp_jobs SET lease_expires_at=?,updated_at=?,last_heartbeat_at=? WHERE job_id=? AND owner_token=? AND status='running' AND lease_expires_at > ?")
            .run(expiry(), heartbeatAt, heartbeatAt, id, owner, heartbeatAt).changes) controller.abort(new McpOperationError("CANCELLED", "任务执行权已失效"));
        })); } catch { /* Commit guard checks cancellation/expiry even if heartbeat cannot obtain the lock. */ }
      }, 5000);
      try {
        await withOperationLimits({ deadline, signal: controller.signal }, () => withDataGenerationScope(async () => {
          let lastPhase = "", lastReport = 0;
          const report = (progress: McpProgress) => {
            guard();
            if (!Number.isSafeInteger(progress.completed) || progress.completed < 0 || progress.total !== null && (!Number.isSafeInteger(progress.total) || progress.total < progress.completed)) throw new Error("Invalid task progress");
            if (lastPhase === progress.phase && Date.now() - lastReport < 100 && progress.completed !== progress.total) return;
            inTransaction(() => {
              getDb().prepare("UPDATE mcp_job_progress SET phase=?,completed=?,total=?,unit=?,updated_at=? WHERE job_id=?")
                .run(progress.phase, progress.completed, progress.total, progress.unit, now(), id);
            });
            lastPhase = progress.phase; lastReport = Date.now();
          };
          const result = await withMcpProgress(report, () => withOperationGuard(guard, () => run(controller.signal)));
          // The domain receipt is committed already; completion must not report a retroactive timeout.
          mcpCleanupScope(() => inTransaction(() => {
            if ((dataGeneration() ?? "initial") !== (generation ?? "initial")) return;
            const previous = load(id);
            if (!previous || previous.owner_token !== owner || (previous.status !== "running" && previous.status !== "interrupted")) return;
            const at = committedAt(previous);
            if (previous.status === "running" || at) finishJob(previous, at ?? now(), () => result);
          }));
        }, generation));
      } catch (error) {
        try { mcpCleanupScope(() => inTransaction(() => {
          const committed = recoverMcpJob(id, recover);
          // Recovery has already settled lease loss, timeout, explicit cancellation or a commit.
          if (committed.status !== "running") return;
          const code = classifyMcpError(error).code;
          getDb().prepare("UPDATE mcp_jobs SET status=?,error_code=?,payload_json=NULL,last_heartbeat_at=COALESCE(last_heartbeat_at,updated_at),updated_at=? WHERE job_id=? AND owner_token=? AND generation=? AND status='running'")
            .run(code === "CANCELLED" ? "cancelled" : "failed", code, now(), id, owner, dataGeneration() ?? "initial");
        })); } catch { /* A later query recovers committed receipts or marks the expired lease interrupted. */ }
      } finally { clearTimeout(timeout); clearInterval(heartbeat); active.delete(id); }
    }
  }
  return visible(recoverMcpJob(id, recover));
}
