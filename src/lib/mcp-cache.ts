import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DATA_DIR, dataGeneration, getDb, inTransaction, now, withReadSnapshot } from "./db";
import { McpOperationError } from "./mcp-errors";
import { DEFAULT_CACHE_TTL_HOURS, readMcpCachePolicy } from "@/mcp/cache-config.mjs";
import { jobInputFingerprint } from "./mcp-job-input";
import { getMcpJobReceipt } from "./mcp-job-receipts";
import { resolveMcpJobState, type McpJobState } from "./mcp-job-state";
import { mcpWorkspaceBinding } from "./mcp-runtime";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Candidate = { kind: "artifact" | "orphan" | "result" | "job" | "upload"; id: string; bytes: number; reason: "expired" | "restored" | "orphan";
  files?: { name: string; fingerprint: string }[]; tool?: string; key?: string };
export function mcpCachePolicy() {
  try { return readMcpCachePolicy(); }
  catch (error) { throw new McpOperationError("CONFIGURATION", error instanceof Error ? error.message : "缓存配置无效"); }
}
// Write in the same transaction as the cache entry.
export function recordMcpCacheRetention(scope: string, key: string) {
  getDb().prepare("INSERT INTO mcp_cache_retention(scope,cache_key,ttl_hours) VALUES(?,?,?)")
    .run(scope, key, mcpCachePolicy().ttlHours);
}
function legacyRetention(db = getDb()) {
  const row = db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE scope='legacy-policy' AND cache_key='default'")
    .get() as { ttl_hours: number } | undefined;
  // Restore clears local retention together with its invalidated cached bodies.
  return row?.ttl_hours ?? DEFAULT_CACHE_TTL_HOURS;
}
function expiry(timestamp: string, ttlHours: number) {
  return Date.parse(timestamp) + ttlHours * 3_600_000;
}
export function mcpCacheExpiresAt(scope: string, key: string, timestamp: string, db = getDb()) {
  const row = db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE scope=? AND cache_key=?")
    .get(scope, key) as { ttl_hours: number } | undefined;
  return expiry(timestamp, row?.ttl_hours ?? legacyRetention(db));
}
export function assertMcpCacheFresh(scope: string, key: string, timestamp: string, db = getDb()) {
  if (mcpCacheExpiresAt(scope, key, timestamp, db) <= Date.now()) {
    throw new McpOperationError("NOT_FOUND", "缓存结果已过期，请核对正式记录并用新幂等键重新生成");
  }
}
// Cleanup keeps the receipt and progress. An untouched upload can still accept its first chunk.
export function isMcpUploadReclaimed(receivedBytes: number, hasChunks: boolean) {
  return receivedBytes > 0 && !hasChunks;
}
export const MCP_UPLOAD_HEADER_BYTES = 512;
// Legacy empty uploads had no recorded TTL. Charge their header when the first chunk arrives.
export function isUnreservedUpload(receivedBytes: number, ttlHours: number | null) {
  return receivedBytes === 0 && ttlHours === null;
}
function stamp(stat: fs.BigIntStats) { return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"); }
function cacheRoot() {
  const root = path.join(DATA_DIR, "mcp-artifacts");
  if (fs.existsSync(root)) {
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new McpOperationError("CONFIGURATION", "产物缓存目录无效");
  }
  return root;
}

const resultBytes = `octet_length(o.result_json) + COALESCE((SELECT SUM(length(c.bytes)) FROM mcp_operation_result_chunks c
  WHERE c.tool=o.tool AND c.request_key=o.request_key),0)`;
const jobHasBody = "payload_json IS NOT NULL OR result_json IS NOT NULL";
const jobBytes = "COALESCE(octet_length(payload_json),0) + COALESCE(octet_length(result_json),0)";

function uploadInventory(db: ReturnType<typeof getDb>, generation: string, legacyTtl: number, time: number, candidates?: Candidate[]) {
  const uploads = db.prepare(`SELECT u.upload_id,u.generation,u.created_at,u.received_bytes,t.ttl_hours,COALESCE(SUM(length(c.bytes)),0) AS bytes,COUNT(c.offset) AS chunks
    FROM mcp_uploads u LEFT JOIN mcp_upload_chunks c ON c.upload_id=u.upload_id
    LEFT JOIN mcp_cache_retention t ON t.scope='upload' AND t.cache_key=u.upload_id GROUP BY u.upload_id`)
    .iterate() as Iterable<{ upload_id: string; generation: string; created_at: string; received_bytes: number; bytes: number; chunks: number; ttl_hours: number | null }>;
  let totalBytes = 0, entryCount = 0, uploadCacheCount = 0;
  for (const row of uploads) {
    if (row.bytes) uploadCacheCount++;
    if (isMcpUploadReclaimed(row.received_bytes, row.chunks > 0) || isUnreservedUpload(row.received_bytes, row.ttl_hours)) continue;
    const active = row.generation === generation && expiry(row.created_at, row.ttl_hours ?? legacyTtl) > time;
    totalBytes += row.bytes + (active ? MCP_UPLOAD_HEADER_BYTES : 0);
    if (row.bytes || active) entryCount += 1 + row.chunks;
    if (row.bytes && !active) candidates?.push({ kind: "upload", id: row.upload_id, bytes: row.bytes, reason: row.generation !== generation ? "restored" : "expired" });
  }
  return { totalBytes, entryCount, uploadCacheCount };
}

function artifactInventory(visit?: (name: string, stat: fs.BigIntStats) => void) {
  const root = cacheRoot(), names = fs.existsSync(root) ? fs.readdirSync(root) : [];
  let totalBytes = 0;
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.(?:json|bin)(?:\.[a-f0-9-]+\.tmp)?$/.test(name)) continue;
    const stat = fs.lstatSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    totalBytes += Number(stat.size);
    visit?.(name, stat);
  }
  return { totalBytes, entryCount: names.length };
}

// Quota measures stored bytes and entries. Resolving job receipts is only needed to decide what can expire.
function cacheUsage(db: ReturnType<typeof getDb>) {
  const policy = mcpCachePolicy();
  const results = db.prepare(`SELECT COUNT(*) AS entries,COALESCE(SUM(${resultBytes}),0) AS bytes FROM mcp_operation_results o`)
    .get() as { entries: number; bytes: number };
  const jobs = db.prepare(`SELECT COUNT(*) AS entries,COALESCE(SUM(${jobBytes}),0) AS bytes FROM mcp_jobs WHERE ${jobHasBody}`)
    .get() as { entries: number; bytes: number };
  const uploads = uploadInventory(db, dataGeneration(db) ?? "initial", legacyRetention(db), Date.now());
  const artifacts = artifactInventory();
  return { policy, totalBytes: results.bytes + jobs.bytes + uploads.totalBytes + artifacts.totalBytes,
    entryCount: results.entries + jobs.entries + uploads.entryCount + artifacts.entryCount };
}

function inventory(db = getDb()) {
  const policy = mcpCachePolicy(), legacyTtl = legacyRetention(db), generation = dataGeneration(db) ?? "initial", time = Date.now();
  const candidates: Candidate[] = [];
  const running = db.prepare("SELECT operation,request_key FROM mcp_jobs WHERE status='running' AND lease_expires_at > ? AND deadline_at > ? AND generation=?")
    .all(now(), now(), generation) as { operation: string; request_key: string }[];
  const protectedKeys = new Set(running.map(row => JSON.stringify([row.operation, row.request_key])));
  const results = db.prepare(`SELECT o.tool,o.request_key,r.created_at,r.generation,t.ttl_hours,${resultBytes} AS bytes
    FROM mcp_operation_results o JOIN mcp_creation_receipts r ON r.tool=o.tool AND r.request_key=o.request_key
    LEFT JOIN mcp_cache_retention t ON t.scope=o.tool AND t.cache_key=o.request_key`).all() as
    { tool: string; request_key: string; created_at: string; generation: string; bytes: number; ttl_hours: number | null }[];
  let totalBytes = 0, artifactCount = 0;
  for (const row of results) {
    totalBytes += row.bytes;
    if (!protectedKeys.has(JSON.stringify([row.tool, row.request_key])) && (row.generation !== generation || expiry(row.created_at, row.ttl_hours ?? legacyTtl) <= time)) {
      candidates.push({ kind: "result", id: hash([row.tool, row.request_key]), bytes: row.bytes, reason: row.generation !== generation ? "restored" : "expired", tool: row.tool, key: row.request_key });
    }
  }
  const jobs = db.prepare(`SELECT job_id,status,error_code,generation,owner_pid,created_at,updated_at,lease_expires_at,deadline_at,t.ttl_hours,${jobBytes} AS bytes
    FROM mcp_jobs LEFT JOIN mcp_cache_retention t ON t.scope='job' AND t.cache_key=job_id WHERE ${jobHasBody}`)
    .all() as (McpJobState & { job_id: string; bytes: number; ttl_hours: number | null })[];
  for (const row of jobs) {
    totalBytes += row.bytes;
    const running = row.status === "running" && row.generation === generation && row.lease_expires_at > now() && row.deadline_at > now();
    if (running) continue;
    const receipt = row.status === "running" || row.status === "interrupted" ? getMcpJobReceipt(row.job_id, { metadataOnly: true }, db) : undefined;
    const resolved = resolveMcpJobState(row, generation, receipt);
    if (row.generation !== generation || expiry(resolved.updated_at, row.ttl_hours ?? legacyTtl) <= time) candidates.push({ kind: "job", id: row.job_id, bytes: row.bytes, reason: row.generation !== generation ? "restored" : "expired" });
  }
  const uploads = uploadInventory(db, generation, legacyTtl, time, candidates);
  const receipts = db.prepare(`SELECT tool,request_key,created_at,generation,t.ttl_hours FROM mcp_creation_receipts
    LEFT JOIN mcp_cache_retention t ON t.scope=tool AND t.cache_key=request_key WHERE tool IN ('export_resume','export_portfolio')`)
    .all() as { tool: string; request_key: string; created_at: string; generation: string; ttl_hours: number | null }[];
  const byId = new Map(receipts.map(row => [hash([row.tool, row.request_key]), row]));
  const groups = new Map<string, { name: string; fingerprint: string; bytes: number; modified: number }[]>();
  const artifacts = artifactInventory((name, stat) => {
    const bytes = Number(stat.size);
    const id = name.endsWith(".tmp") ? name : name.slice(0, 64);
    groups.set(id, [...(groups.get(id) ?? []), { name, fingerprint: stamp(stat), bytes, modified: Number(stat.mtimeMs) }]);
  });
  totalBytes += uploads.totalBytes + artifacts.totalBytes;
  for (const [id, files] of groups) {
    const receipt = byId.get(id), bytes = files.reduce((sum, file) => sum + file.bytes, 0);
    if (receipt) {
      artifactCount++;
      if (protectedKeys.has(JSON.stringify([receipt.tool, receipt.request_key]))) continue;
      if (receipt.generation !== generation || expiry(receipt.created_at, receipt.ttl_hours ?? legacyTtl) <= time) candidates.push({ kind: "artifact", id, bytes,
        reason: receipt.generation !== generation ? "restored" : "expired", files });
    } else if (files.every(file => file.modified <= Date.now() - policy.orphanGraceHours * 3_600_000)) {
      candidates.push({ kind: "orphan", id: hash(id), bytes, reason: "orphan", files });
    }
  }
  candidates.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  return { policy, generation, totalBytes, artifactCount, resultCount: results.length, jobCacheCount: jobs.length, uploadCacheCount: uploads.uploadCacheCount, candidates };
}
export function getMcpCacheUsage() {
  return withReadSnapshot(db => {
    const { policy, totalBytes } = cacheUsage(db);
    return { policy, totalBytes };
  });
}
function preview(limit: number, db = getDb()) {
  const state = inventory(db);
  const candidates = state.candidates.slice(0, limit);
  return { ...state, candidates, remainingCandidates: state.candidates.length - candidates.length,
    previewToken: hash([mcpWorkspaceBinding(db), state.policy, state.totalBytes, candidates]) };
}
export function previewMcpCache(limit = 100) {
  const read = (db: ReturnType<typeof getDb>) => {
    const state = preview(limit, db);
    return { policy: state.policy, totalBytes: state.totalBytes, artifactCount: state.artifactCount, resultCount: state.resultCount, jobCacheCount: state.jobCacheCount, uploadCacheCount: state.uploadCacheCount,
      candidates: state.candidates.map(({ kind, id, bytes, reason }) => ({ kind, id, bytes, reason })), remainingCandidates: state.remainingCandidates, previewToken: state.previewToken };
  };
  return getDb().isTransaction ? read(getDb()) : withReadSnapshot(read);
}
export function maintainMcpCache(limit = 100, expectedPreviewToken?: string) {
  return inTransaction(() => {
    const state = preview(limit);
    if (expectedPreviewToken !== undefined && state.previewToken !== expectedPreviewToken) throw new McpOperationError("CONFLICT", "缓存清理预览已变化，请重新读取");
    const db = getDb(), root = cacheRoot();
    let removedEntries = 0, removedBytes = 0;
    for (const entry of state.candidates) {
      if (entry.files) {
        const files = entry.files.map(file => ({ ...file, path: path.join(root, file.name) }));
        if (files.some(file => !fs.existsSync(file.path) || stamp(fs.lstatSync(file.path, { bigint: true })) !== file.fingerprint)) continue;
        // Only expired cache files, never business uploads. Receipts remain as tombstones.
        for (const file of files) fs.unlinkSync(file.path);
      } else if (entry.kind === "result") {
        // Legacy extraction jobs need the upload id in this result to preserve
        // their receipt proof after cached bodies expire.
        const jobs = db.prepare(`SELECT job_id FROM mcp_jobs WHERE operation=? AND request_key=?
          AND operation='extract_uploaded_file' AND input_hash NOT LIKE 'operation:%'`).all(entry.tool!, entry.key!) as { job_id: string }[];
        for (const job of jobs) getMcpJobReceipt(job.job_id);
        db.prepare("DELETE FROM mcp_operation_results WHERE tool=? AND request_key=?").run(entry.tool!, entry.key!);
      }
      else if (entry.kind === "upload") db.prepare("DELETE FROM mcp_upload_chunks WHERE upload_id=?").run(entry.id);
      else {
        const job = db.prepare(`SELECT status,error_code,generation,owner_pid,lease_expires_at,deadline_at,created_at,updated_at,payload_json
          FROM mcp_jobs WHERE job_id=?`).get(entry.id) as McpJobState & { payload_json: string | null };
        const resolved = resolveMcpJobState(job, state.generation, getMcpJobReceipt(entry.id));
        // Keep proof of the original arguments before discarding pre-upgrade payloads.
        const fingerprint = job.payload_json ? jobInputFingerprint(JSON.parse(job.payload_json)) : null;
        db.prepare(`UPDATE mcp_jobs SET input_hash=COALESCE(?,input_hash),payload_json=NULL,result_json=NULL,
          status=?,error_code=?,last_heartbeat_at=COALESCE(last_heartbeat_at,updated_at),updated_at=? WHERE job_id=?`)
          .run(fingerprint, resolved.status, resolved.error_code, resolved.updated_at, entry.id);
        if (resolved.status === "succeeded") db.prepare("UPDATE mcp_job_progress SET phase='succeeded',updated_at=? WHERE job_id=?").run(resolved.updated_at, entry.id);
      }
      removedEntries++; removedBytes += entry.bytes;
    }
    return { removedEntries, removedBytes, remainingCandidates: state.remainingCandidates };
  });
}
export function assertMcpCacheCapacity(bytes: number, additionalEntries = 1, db = getDb(), replacedBytes = 0) {
  if (![bytes, additionalEntries, replacedBytes].every(value => Number.isSafeInteger(value) && value >= 0)) throw new McpOperationError("INVALID_ARGUMENT", "缓存大小无效");
  const state = cacheUsage(db);
  if (state.entryCount + additionalEntries > state.policy.maxEntries) throw new McpOperationError("BUSY", "缓存条目数量达到上限，请先清理过期缓存");
  if (state.totalBytes - replacedBytes + bytes > state.policy.maxBytes) throw new McpOperationError("BUSY", "MCP 缓存容量不足，请预览并清理过期缓存或调整容量后重试");
}
