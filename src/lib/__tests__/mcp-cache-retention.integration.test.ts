import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dropMcpRuntimeV17 } from "./mcp-runtime-fixture";

let directory: string;
let db: DatabaseSync;
beforeEach(async () => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-retention-"));
  vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("../db")).getDb();
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  vi.unstubAllEnvs();
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("resume-life-retention-")) throw new Error("Unsafe cleanup");
  fs.rmSync(directory, { recursive: true, force: true });
});

it("accounts chunked snapshots as one cache result and expires all chunks together", async () => {
  const { mcpCreateWithResult, readMcpOperationResult } = await import("../mcp-state");
  const { previewMcpCache, maintainMcpCache } = await import("../mcp-cache");
  const tool = "rebase-base:resume", key = "chunked-retention-test";
  const result = { id: 1, original: "中文😀".repeat(600_000) };
  expect(mcpCreateWithResult(tool, key, {}, () => result, () => true, { chunked: true })).toEqual(result);
  expect(readMcpOperationResult(tool, key)).toEqual(result);
  expect(mcpCreateWithResult(tool, key, {}, () => { throw new Error("must replay"); }, () => true, { chunked: true })).toEqual(result);
  const stored = db.prepare("SELECT count(*) n,SUM(length(bytes)) bytes FROM mcp_operation_result_chunks").get()!;
  expect(stored.n).toBeGreaterThan(1);
  expect(stored.bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
  const manifestBytes = Number(db.prepare("SELECT length(CAST(result_json AS BLOB)) bytes FROM mcp_operation_results").get()!.bytes);
  expect(previewMcpCache()).toMatchObject({ resultCount: 1, totalBytes: Number(stored.bytes) + manifestBytes, candidates: [] });
  db.prepare("UPDATE mcp_creation_receipts SET created_at=?").run(new Date(Date.now() - 169 * 3_600_000).toISOString());
  expect(() => readMcpOperationResult(tool, key)).toThrow();
  expect(maintainMcpCache()).toMatchObject({ removedEntries: 1, removedBytes: Number(stored.bytes) + manifestBytes });
  expect(db.prepare("SELECT count(*) n FROM mcp_operation_result_chunks").get()!.n).toBe(0);
  expect(db.prepare("SELECT count(*) n FROM mcp_creation_receipts").get()!.n).toBe(1);
});

it("reserves all chunk bytes atomically and retains the ordinary batch result limit", async () => {
  const { mcpCreateWithResult } = await import("../mcp-state");
  const result = { id: 1, original: "x".repeat(3 * 1024 * 1024) };
  expect(() => mcpCreateWithResult("batch", "ordinary-result-limit", {}, () => result, () => true)).toThrow("批量操作结果过大");
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_MAX_BYTES", String(1024 * 1024));
  expect(() => mcpCreateWithResult("rebase-base:resume", "chunked-capacity-test", {}, () => result, () => true, { chunked: true })).toThrow("MCP 缓存容量不足");
  for (const table of ["mcp_creation_receipts", "mcp_operation_results", "mcp_operation_result_chunks"]) {
    expect(db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n).toBe(0);
  }
});

it("keeps the number of SQL queries per upload chunk independent of interrupted job count", async () => {
  const { appendMcpUpload, beginMcpUpload, completeMcpUpload } = await import("../mcp-uploads");
  const { assertMcpCacheCapacity, getMcpCacheUsage, previewMcpCache, MCP_UPLOAD_HEADER_BYTES } = await import("../mcp-cache");
  const content = Buffer.from("ABC");
  const { uploadId } = beginMcpUpload({ purpose: "resume", filename: "quota.txt", byteLength: content.length,
    sha256: createHash("sha256").update(content).digest("hex"), idempotencyKey: "quota-query-count" });
  const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
  function append(offset: number) {
    queries.mockClear();
    appendMcpUpload({ uploadId, offset, data: content.subarray(offset, offset + 1).toString("base64") });
    return queries.mock.calls.length;
  }
  const baseline = append(0);
  queries.mockClear();
  const initialUsage = getMcpCacheUsage(), usageQueries = queries.mock.calls.length;
  const payload = JSON.stringify({ text: "履历" }), result = JSON.stringify({ text: "𠮷" });
  const jobCount = 1000;
  const at = new Date().toISOString();
  db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<?)
    INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,result_json,required_tools,
      status,owner_token,owner_pid,lease_expires_at,deadline_at,created_at,updated_at)
    SELECT 'job-'||n,'export_resume','req-'||n,'legacy','initial',?,?,'[]','interrupted','old',1,?,?,?,? FROM ids`)
    .run(jobCount, payload, result, at, at, at, at);
  expect(append(1)).toBe(baseline);
  expect(append(2)).toBe(baseline);
  expect(completeMcpUpload(uploadId).status).toBe("complete");
  const expectedBytes = MCP_UPLOAD_HEADER_BYTES + content.length + jobCount * (Buffer.byteLength(payload) + Buffer.byteLength(result));
  queries.mockClear();
  expect(getMcpCacheUsage().totalBytes).toBe(expectedBytes);
  expect(queries.mock.calls.length).toBe(usageQueries);
  const freeEntries = initialUsage.policy.maxEntries - jobCount - 1 - content.length;
  expect(() => assertMcpCacheCapacity(0, freeEntries)).not.toThrow();
  expect(() => assertMcpCacheCapacity(0, freeEntries + 1)).toThrow(expect.objectContaining({ code: "BUSY" }));
  expect(previewMcpCache()).toMatchObject({ totalBytes: expectedBytes, jobCacheCount: jobCount });
});

it("keeps legacy result objects readable and rejects an incomplete chunked snapshot", async () => {
  const { mcpCreateWithResult, readMcpOperationResult } = await import("../mcp-state");
  const legacy = { id: 1, mcpResultChunks: 1, body: "legacy" };
  mcpCreateWithResult("rebase-base:resume", "legacy-object-test", {}, () => legacy, () => true);
  expect(readMcpOperationResult("rebase-base:resume", "legacy-object-test")).toEqual(legacy);
  mcpCreateWithResult("rebase-base:resume", "broken-chunk-test", {}, () => ({ id: 1, body: "x".repeat(3 * 1024 * 1024) }), () => true, { chunked: true });
  db.prepare("DELETE FROM mcp_operation_result_chunks WHERE request_key=? AND chunk_index=1").run("broken-chunk-test");
  expect(() => readMcpOperationResult("rebase-base:resume", "broken-chunk-test")).toThrow("缓存结果不完整");
});

it("clears all chunk bodies on backup restore while retaining an invalidated receipt", async () => {
  const { mcpCreateWithResult, readMcpOperationResult } = await import("../mcp-state");
  mcpCreateWithResult("rebase-base:resume", "restore-chunks-test", {}, () => ({ id: 1, body: "x".repeat(3 * 1024 * 1024) }), () => true, { chunked: true });
  const { createBackupRecordStream } = await import("../backup-records"), { stageBackupRecordStream } = await import("../backup-staging"), { restoreAllData } = await import("../backup");
  const staged = await stageBackupRecordStream(createBackupRecordStream(db), db);
  try { restoreAllData(staged, true); } finally { staged.dispose(); }
  expect(db.prepare("SELECT count(*) n FROM mcp_operation_result_chunks").get()!.n).toBe(0);
  expect(db.prepare("SELECT count(*) n FROM mcp_operation_results").get()!.n).toBe(0);
  expect(db.prepare("SELECT count(*) n FROM mcp_creation_receipts").get()!.n).toBe(1);
  expect(() => readMcpOperationResult("rebase-base:resume", "restore-chunks-test")).toThrow("数据已恢复");
});

it("reads complete chunks without acquiring a writer lock and sees its own uncommitted result", async () => {
  const { mcpCreateWithResult, readMcpOperationResult } = await import("../mcp-state");
  const { inTransaction } = await import("../db");
  const tool = "rebase-base:resume", key = "chunk-lock-test", result = { id: 1, text: "x".repeat(3 * 1024 * 1024) };
  inTransaction(() => {
    mcpCreateWithResult(tool, key, {}, () => result, () => true, { chunked: true });
    expect(readMcpOperationResult(tool, key)).toEqual(result);
  });
  const { DatabaseSync } = await import("node:sqlite");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("DELETE FROM mcp_operation_result_chunks WHERE tool=? AND request_key=?").run(tool, key);
    expect(readMcpOperationResult(tool, key)).toEqual(result);
  } finally { writer.exec("ROLLBACK"); writer.close(); }
});

it.each(["worker", "receipt recovery"])("replaces the job payload at the exact reduced byte limit during %s", async completion => {
  const { createMcpArtifact } = await import("../mcp-artifacts");
  const { getMcpCacheUsage } = await import("../mcp-cache");
  const { recoverJobResult } = await import("../mcp-job-recovery");
  const { startMcpJob, getMcpJob, getMcpJobResult } = await import("../mcp-jobs");
  const key = "reduce-job-cache-quota";
  const args = { options: { resumeId: 1, selectedProjects: [], siteSubtitle: "履".repeat(500) }, expectedRevision: "a".repeat(64) };
  const payload = { ...args, idempotencyKey: key };
  const descriptor = await createMcpArtifact("export_portfolio", key, args, async () => ({
    filename: "site.zip", mimeType: "application/zip", bytes: Buffer.alloc(1024 * 1024), sourceRevision: args.expectedRevision, validate() {},
  }));
  const job = startMcpJob({ operation: "export_portfolio", payload, requiredTools: [], timeoutMs: 30_000 }, async () => descriptor);
  const before = getMcpCacheUsage().totalBytes;
  const after = before - Buffer.byteLength(JSON.stringify(payload)) + Buffer.byteLength(JSON.stringify(descriptor));
  const stored = () => db.prepare("SELECT status,payload_json,result_json FROM mcp_jobs WHERE job_id=?").get(job.jobId);
  try {
    expect(after).toBeLessThan(before);
    vi.stubEnv("RESUME_LIFE_MCP_CACHE_MAX_BYTES", String(after - 1));
    expect(getMcpJob(job.jobId, () => true, recoverJobResult)).toMatchObject({ status: "succeeded", resultAvailable: true });
    expect(JSON.parse(getMcpJobResult(job.jobId, {}, () => true, recoverJobResult).text)).toEqual(descriptor);
    expect(stored()).toEqual({ status: "running", payload_json: JSON.stringify(payload), result_json: null });
    expect(getMcpCacheUsage().totalBytes).toBe(before);

    vi.stubEnv("RESUME_LIFE_MCP_CACHE_MAX_BYTES", String(after));
    if (completion === "worker") await new Promise<void>(resolve => setImmediate(resolve));
    else expect(JSON.parse(getMcpJobResult(job.jobId, {}, () => true, recoverJobResult).text)).toEqual(descriptor);
    expect(stored()).toEqual({ status: "succeeded", payload_json: null, result_json: JSON.stringify(descriptor) });
    expect(getMcpCacheUsage().totalBytes).toBe(after);
  } finally {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
});

it.each(["poll then clean", "clean before poll", "late heartbeat"])("keeps the original commit time when a worker finishes after %s", async order => {
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "1");
  const { startMcpJob, getMcpJob } = await import("../mcp-jobs");
  const { mcpCreateOnce } = await import("../mcp-state");
  const { maintainMcpCache } = await import("../mcp-cache");
  const committed = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const key = "delayed-export-worker", result = { id: 1 };
  const job = startMcpJob({ operation: "export_resume", payload: { idempotencyKey: key }, requiredTools: [], timeoutMs: 30_000 }, async () => {
    mcpCreateOnce("export_resume", key, {}, () => result, () => true);
    committed.resolve();
    await finish.promise;
    return result;
  }, () => result);
  const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
  try {
    await committed.promise;
    if (order === "poll then clean") expect(getMcpJob(job.jobId, () => true, () => result)).toMatchObject({ status: "succeeded", resultAvailable: true });
    db.prepare("UPDATE mcp_creation_receipts SET created_at=? WHERE request_key=?").run(at, key);
    const lastHeartbeat = order === "late heartbeat" ? new Date().toISOString() : at;
    db.prepare("UPDATE mcp_jobs SET created_at=?,updated_at=?,lease_expires_at=? WHERE job_id=?").run(at, lastHeartbeat, at, job.jobId);
    if (order !== "late heartbeat") expect(maintainMcpCache().removedEntries).toBe(1);
  } finally {
    finish.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(getMcpJob(job.jobId, () => true)).toMatchObject({ status: "succeeded", resultAvailable: false, resultUnavailableReason: "expired", updatedAt: at });
  expect(db.prepare("SELECT result_json FROM mcp_jobs WHERE job_id=?").get(job.jobId)).toEqual({ result_json: null });
});

async function createCaches(ageHours = 8 * 24) {
  const { startMcpJob, getMcpJob } = await import("../mcp-jobs");
  const { createMcpArtifact } = await import("../mcp-artifacts");
  const { mcpCreateWithResult } = await import("../mcp-state");
  const { beginMcpUpload, appendMcpUpload, completeMcpUpload } = await import("../mcp-uploads");
  const bytes = Buffer.from("synthetic");
  const key = "retention-export";
  const job = startMcpJob({ operation: "export_resume", payload: { idempotencyKey: key }, requiredTools: [], timeoutMs: 30_000 },
    signal => createMcpArtifact("export_resume", key, {}, async () => ({
      filename: "test.md", bytes, mimeType: "text/plain", sourceRevision: "a".repeat(64), validate: () => {},
    }), signal));
  await vi.waitFor(() => expect(getMcpJob(job.jobId, () => true).status).toBe("succeeded"));
  mcpCreateWithResult("save_bank_import", "retention-batch", {}, () => ({ id: 1 }), () => true);
  const { uploadId } = beginMcpUpload({ purpose: "resume", filename: "test.txt", byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), idempotencyKey: "retention-upload" });
  appendMcpUpload({ uploadId, offset: 0, data: bytes.toString("base64") });
  completeMcpUpload(uploadId);
  const at = new Date(Date.now() - ageHours * 3_600_000).toISOString();
  db.prepare("UPDATE mcp_jobs SET updated_at=?").run(at);
  db.prepare("UPDATE mcp_creation_receipts SET created_at=?").run(at);
  db.prepare("UPDATE mcp_uploads SET created_at=?").run(at);
  return { jobId: job.jobId, uploadId, at };
}

it("reports expiry for legacy job result pages both before and after cache cleanup", async () => {
  const { getMcpJob, getMcpJobResult } = await import("../mcp-jobs");
  const { maintainMcpCache } = await import("../mcp-cache");
  const { jobId } = await createCaches();
  const oldFingerprint = createHash("sha256").update(JSON.stringify({ idempotencyKey: "retention-export" })).digest("hex");
  db.prepare("UPDATE mcp_jobs SET payload_json=NULL,input_hash=? WHERE job_id=?").run(oldFingerprint, jobId);
  function expectExpired() {
    expect(getMcpJob(jobId, () => true)).toMatchObject({ resultAvailable: false, resultUnavailableReason: "expired" });
    expect(() => getMcpJobResult(jobId, {}, () => true)).toThrow("缓存结果已过期");
  }
  expect(db.prepare("SELECT result_json FROM mcp_jobs WHERE job_id=?").get(jobId)?.result_json).toEqual(expect.any(String));
  expectExpired();
  maintainMcpCache();
  expect(db.prepare("SELECT result_json FROM mcp_jobs WHERE job_id=?").get(jobId)?.result_json).toBeNull();
  expectExpired();
});

// A separate process opens the database with the normal Web default of 168 hours.
function inspectFromWeb(jobId: string, uploadId: string) {
  const env = { ...process.env };
  delete env.RESUME_LIFE_MCP_CACHE_TTL_HOURS;
  const proc = spawnSync(process.execPath, ["--import", "tsx", "-e", `
    const [jobId, uploadId] = process.argv.slice(1);
    const { managementJobDetail, managementJobDownload, previewManagementCache, cleanupManagementCache } = require("./src/lib/mcp-management.ts");
    const { getMcpJobResult } = require("./src/lib/mcp-jobs.ts");
    const { getMcpUpload, readMcpUploadBytes } = require("./src/lib/mcp-uploads.ts");
    const { readMcpOperationResult } = require("./src/lib/mcp-state.ts");
    function canRead(read) {
      try { read(); return true; }
      catch (error) { if (error.code === "NOT_FOUND") return false; throw error; }
    }
    const { job, binding } = managementJobDetail(jobId);
    const page = previewManagementCache();
    const readable = [
      canRead(() => managementJobDownload(jobId, binding)),
      canRead(() => getMcpJobResult(jobId, {}, () => true)),
      canRead(() => readMcpUploadBytes(uploadId)),
      canRead(() => readMcpOperationResult("save_bank_import", "retention-batch")),
    ];
    console.log(JSON.stringify({ resultState: job.resultState, expiresAt: job.expiresAt,
      uploadStatus: getMcpUpload(uploadId).status, readable, kinds: page.candidates.map(x => x.kind),
      removed: cleanupManagementCache(page.previewToken).removedEntries }));
  `, jobId, uploadId], { env, encoding: "utf8", timeout: 20_000, windowsHide: true });
  expect(proc.status, proc.stderr).toBe(0);
  return JSON.parse(proc.stdout.trim().split("\n").at(-1)!);
}

it.each([{ ttl: 720, ageHours: 192, avail: true }, { ttl: 1, ageHours: 48, avail: false }])("reads and cleans every cache with its creator's $ttl hour retention", async ({ ttl, ageHours, avail }) => {
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", String(ttl));
  const { jobId, uploadId, at } = await createCaches(ageHours);
  expect(inspectFromWeb(jobId, uploadId)).toEqual({
    expiresAt: new Date(Date.parse(at) + ttl * 3_600_000).toISOString(), resultState: avail ? "available" : "expired",
    uploadStatus: avail ? "complete" : "expired", readable: [avail, avail, avail, avail],
    kinds: avail ? [] : ["artifact", "job", "result", "upload"], removed: avail ? 0 : 4,
  });
  const { readMcpArtifact } = await import("../mcp-artifacts");
  if (avail) expect(readMcpArtifact({ artifactId: jobId }, () => {}).byteLength).toBe(9);
  else expect(() => readMcpArtifact({ artifactId: jobId }, () => {})).toThrow();
});

it.each([15, 16])("keeps expired legacy caches expired when opening v%s without retention metadata", async version => {
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "168");
  const { jobId, uploadId, at } = await createCaches();
  if (version === 15) (dropMcpRuntimeV17(db), db).exec("DROP TABLE mcp_cache_retention; PRAGMA user_version=15");
  else db.exec("DELETE FROM mcp_cache_retention");
  expect(inspectFromWeb(jobId, uploadId)).toEqual({
    expiresAt: new Date(Date.parse(at) + 168 * 3_600_000).toISOString(), resultState: "expired",
    uploadStatus: "expired", readable: [false, false, false, false],
    kinds: ["artifact", "job", "result", "upload"], removed: 4,
  });
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "8760");
  const { initializeDatabase } = await import("../db-schema");
  initializeDatabase(db);
  expect(db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE scope='legacy-policy'").get()).toEqual({ ttl_hours: 168 });
});

it.each([15, 16])("persists the existing custom TTL when v%s legacy caches are first opened", async version => {
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "720");
  const { jobId, uploadId, at } = await createCaches();
  if (version === 15) (dropMcpRuntimeV17(db), db).exec("DROP TABLE mcp_cache_retention; PRAGMA user_version=15");
  else db.exec("DELETE FROM mcp_cache_retention");
  const { initializeDatabase } = await import("../db-schema");
  initializeDatabase(db);
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "1");
  initializeDatabase(db);
  expect(inspectFromWeb(jobId, uploadId)).toEqual({
    expiresAt: new Date(Date.parse(at) + 720 * 3_600_000).toISOString(), resultState: "available",
    uploadStatus: "complete", readable: [true, true, true, true], kinds: [], removed: 0,
  });
  expect(db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE scope='legacy-policy'").get()).toEqual({ ttl_hours: 720 });
});

it("initializes legacy retention independently of the cache capacity configuration", async () => {
  const { initializeDatabase } = await import("../db-schema");
  db.exec("DELETE FROM mcp_cache_retention WHERE scope='legacy-policy'");
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "720");
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_MAX_BYTES", "invalid");
  initializeDatabase(db);
  expect(db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE scope='legacy-policy'").get()).toEqual({ ttl_hours: 720 });
});

it("preserves upload tombstones and frees their quota when upgrading v15", async () => {
  const { beginMcpUpload, appendMcpUpload, completeMcpUpload, getMcpUpload, readMcpUploadBytes } = await import("../mcp-uploads");
  const { previewMcpCache, maintainMcpCache } = await import("../mcp-cache");
  const { createMcpArtifact, downloadMcpArtifact } = await import("../mcp-artifacts");
  const { initializeDatabase } = await import("../db-schema");
  const bytes = Buffer.from("AB");
  const upload = (idempotencyKey: string) => ({ purpose: "resume" as const, filename: "test.txt", byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), idempotencyKey });
  const append = (uploadId: string, offset: number, text: string) => appendMcpUpload({ uploadId, offset, data: Buffer.from(text).toString("base64") });
  const old = new Date(Date.now() - 14 * 24 * 3_600_000).toISOString();
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "168");
  const completeKey = upload("reclaimed-complete"), partialKey = upload("reclaimed-partial");
  const complete = beginMcpUpload(completeKey).uploadId, partial = beginMcpUpload(partialKey).uploadId;
  append(complete, 0, "AB");
  completeMcpUpload(complete);
  append(partial, 0, "A");
  db.prepare("UPDATE mcp_uploads SET created_at=?").run(old);
  expect(maintainMcpCache().removedEntries).toBe(2);

  const retained = beginMcpUpload(upload("retained-partial")).uploadId;
  append(retained, 0, "A");
  const empty = beginMcpUpload(upload("awaiting-first-chunk")).uploadId;
  db.prepare("UPDATE mcp_uploads SET created_at=? WHERE upload_id IN (?,?)")
    .run(new Date(Date.now() - 24 * 3_600_000).toISOString(), retained, empty);
  (dropMcpRuntimeV17(db), db).exec("DROP TABLE mcp_cache_retention; PRAGMA user_version=15");
  // Fill the old entry limit with the same metadata left by v15 cleanup.
  db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<9998)
    INSERT INTO mcp_uploads(upload_id,generation,purpose,filename,byte_length,sha256,received_bytes,status,created_at)
    SELECT printf('%064x',n),generation,purpose,filename,byte_length,sha256,received_bytes,status,created_at
    FROM ids,mcp_uploads WHERE upload_id=?`).run(complete);
  initializeDatabase(db);

  expect(previewMcpCache()).toMatchObject({ totalBytes: 513, candidates: [] }); // one resumed header plus one byte
  for (const id of [complete, partial]) expect(getMcpUpload(id).status).toBe("expired");
  expect(() => readMcpUploadBytes(complete)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  expect(() => beginMcpUpload(completeKey)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  expect(() => beginMcpUpload({ ...completeKey, filename: "other.txt" })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  expect(() => append(partial, 1, "B")).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  expect(append(retained, 1, "B").receivedBytes).toBe(2);
  const fresh = beginMcpUpload(upload("fresh-after-upgrade")).uploadId;
  for (const id of [empty, fresh]) expect(append(id, 0, "AB").receivedBytes).toBe(2);
  for (const id of [retained, empty, fresh]) {
    expect(completeMcpUpload(id).status).toBe("complete");
    expect(readMcpUploadBytes(id).bytes).toEqual(bytes);
  }
  const artifact = await createMcpArtifact("export_resume", "export-after-upgrade", {}, async () => ({
    filename: "test.md", bytes, mimeType: "text/plain", sourceRevision: "a".repeat(64), validate: () => {},
  }));
  expect(downloadMcpArtifact(artifact.artifactId).bytes).toEqual(bytes);
});

it("keeps abandoned legacy upload headers from consuming quota until their first chunk", async () => {
  const { beginMcpUpload, appendMcpUpload, completeMcpUpload, getMcpUpload, readMcpUploadBytes } = await import("../mcp-uploads");
  const { previewMcpCache } = await import("../mcp-cache");
  const { initializeDatabase } = await import("../db-schema");
  const bytes = Buffer.from("ok");
  const input = { purpose: "resume" as const, filename: "resume.txt", byteLength: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), idempotencyKey: "abandoned-legacy-upload" };
  const legacy = beginMcpUpload(input);
  db.prepare("UPDATE mcp_uploads SET created_at=?").run(new Date(Date.now() - 24 * 3_600_000).toISOString());
  (dropMcpRuntimeV17(db), db).exec("DROP TABLE mcp_cache_retention; PRAGMA user_version=15");
  db.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<9999)
    INSERT INTO mcp_uploads(upload_id,generation,purpose,filename,byte_length,sha256,status,created_at)
    SELECT printf('%064x',n),generation,purpose,filename,byte_length,sha256,status,created_at
    FROM ids,mcp_uploads WHERE upload_id=?`).run(legacy.uploadId);
  initializeDatabase(db);
  expect(previewMcpCache().totalBytes).toBe(0);
  expect(beginMcpUpload(input).uploadId).toBe(legacy.uploadId);
  const fresh = beginMcpUpload({ ...input, idempotencyKey: "new-after-legacy-uploads" });
  expect(previewMcpCache().totalBytes).toBe(512);
  // Revive 9,998 other headers to leave exactly one entry available for the legacy upload.
  db.prepare(`INSERT INTO mcp_cache_retention(scope,cache_key,ttl_hours)
    SELECT 'upload',upload_id,8760 FROM mcp_uploads WHERE upload_id NOT IN (?,?) ORDER BY upload_id LIMIT 9998`)
    .run(fresh.uploadId, legacy.uploadId);
  const appendFirst = () => appendMcpUpload({ uploadId: legacy.uploadId, offset: 0, data: bytes.toString("base64") });
  expect(appendFirst).toThrow(expect.objectContaining({ code: "BUSY" }));
  expect(getMcpUpload(legacy.uploadId).receivedBytes).toBe(0);
  const copies = db.prepare("SELECT cache_key FROM mcp_cache_retention WHERE scope='upload' AND cache_key<>?").all(fresh.uploadId) as { cache_key: string }[];
  const expireHeader = db.prepare("UPDATE mcp_uploads SET created_at='2000-01-01' WHERE upload_id=?");
  expireHeader.run(copies[0]!.cache_key);
  appendFirst(); // the header and first chunk take the two free slots
  expect(() => beginMcpUpload({ ...input, idempotencyKey: "full-after-first-chunk" })).toThrow(expect.objectContaining({ code: "BUSY" }));
  db.prepare("UPDATE mcp_uploads SET created_at='2000-01-01' WHERE upload_id NOT IN (?,?)").run(fresh.uploadId, legacy.uploadId);
  expect(previewMcpCache().totalBytes).toBe(1024 + bytes.length);
  completeMcpUpload(legacy.uploadId);
  expect(readMcpUploadBytes(legacy.uploadId).bytes).toEqual(bytes);
});

it.each([{ fileHours: 720, jobHours: 1 }, { fileHours: 1, jobHours: 720 }])(
  "downloads a committed export according to its own $fileHours-hour lifetime after job replay", async ({ fileHours, jobHours }) => {
    const { startMcpJob } = await import("../mcp-jobs");
    const { recoverJobResult } = await import("../mcp-job-recovery");
    const { createMcpArtifact } = await import("../mcp-artifacts");
    const { GET } = await import("@/app/api/settings/mcp/manage/route");
    const key = "cross-host-export-replay", bytes = Buffer.from("checked result");
    vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", String(fileHours));
    const descriptor = await createMcpArtifact("export_resume", key, {}, async () => ({
      filename: "resume.md", bytes, mimeType: "text/markdown", sourceRevision: "a".repeat(64), validate() {},
    }));
    vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", String(jobHours));
    const job = startMcpJob({ operation: "export_resume", payload: { idempotencyKey: key }, requiredTools: [], timeoutMs: 30_000 },
      async () => { throw new Error("A completed export must not rerun"); }, recoverJobResult);
    expect(job.status).toBe("succeeded");
    await new Promise<void>(resolve => setImmediate(resolve));
    const time = Date.now() - 2 * 3_600_000, at = new Date(time).toISOString();
    db.prepare("UPDATE mcp_jobs SET updated_at=?").run(at);
    db.prepare("UPDATE mcp_creation_receipts SET created_at=?").run(at);
    const read = (view: string, binding?: string) => GET(new Request(`http://localhost/api/settings/mcp/manage?view=${view}&jobId=${job.jobId}${binding ? `&binding=${binding}` : ""}`));
    for (const clean of [false, true]) {
      if (clean) {
        const proc = spawnSync(process.execPath, ["--import", "tsx", "-e", `
          const { previewMcpCache, maintainMcpCache } = require("./src/lib/mcp-cache.ts");
          console.log(maintainMcpCache(100, previewMcpCache(100).previewToken).removedEntries);
        `], { env: { ...process.env, RESUME_LIFE_MCP_CACHE_TTL_HOURS: "168" }, encoding: "utf8", timeout: 20_000, windowsHide: true });
        expect(proc.status, proc.stderr).toBe(0);
        expect(proc.stdout.trim().split("\n").at(-1)).toBe("1");
      }
      const detail = await (await read("detail")).json();
      expect(detail.job).toMatchObject({ resultState: fileHours > 2 ? "available" : "expired",
        expiresAt: new Date(time + fileHours * 3_600_000).toISOString(), resultAvailable: jobHours > 2 });
      const download = await read("download", detail.binding);
      if (fileHours > 2) {
        expect(detail.result).toEqual(descriptor);
        expect(detail.download.filename).toBe("resume.md");
        expect(download.status).toBe(200);
        expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes);
      } else {
        expect(detail.download).toBeNull();
        expect(download.status).toBe(404);
      }
    }
  }, 30_000,
);

it.each([
  { status: "running", matchingReceipt: true },
  { status: "interrupted", matchingReceipt: true },
  { status: "running", matchingReceipt: false },
  { status: "interrupted", matchingReceipt: false },
])("retains a $status recovery payload until its matching commit expires, receipt matches=$matchingReceipt", async ({ status, matchingReceipt }) => {
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "1");
  const { createMcpArtifact, readMcpArtifact } = await import("../mcp-artifacts");
  const { mcpJobId } = await import("../mcp-job-record-links");
  const { getMcpJob, getMcpJobResult } = await import("../mcp-jobs");
  const { recoverJobResult } = await import("../mcp-job-recovery");
  const { previewMcpCache, maintainMcpCache } = await import("../mcp-cache");
  const key = "recent-crashed-export", id = mcpJobId("export_resume", key);
  const time = Date.now();
  const created = new Date(time - 3_800_000).toISOString();
  const heartbeat = new Date(time - 3_700_000).toISOString();
  const committed = new Date(time - 3_500_000).toISOString();
  const descriptor = await createMcpArtifact("export_resume", key, matchingReceipt ? {} : { format: "html" }, async () => ({
    filename: "recent.md", bytes: Buffer.from("committed result"), mimeType: "text/markdown",
    sourceRevision: "a".repeat(64), validate() {},
  }));
  db.prepare("UPDATE mcp_creation_receipts SET created_at=? WHERE request_key=?").run(committed, key);
  const payload = JSON.stringify({ idempotencyKey: key });
  db.prepare(`INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,required_tools,
    status,error_code,owner_token,owner_pid,lease_expires_at,deadline_at,created_at,updated_at)
    VALUES(?,'export_resume',?,?,'initial',?,'[]',?,NULL,'exited-worker',-1,?,?,?,?)`)
    .run(id, key, createHash("sha256").update(payload).digest("hex"), payload, status, heartbeat, heartbeat, created, heartbeat);
  db.prepare("INSERT INTO mcp_cache_retention VALUES('job',?,1)").run(id);
  const before = db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id);
  const preview = previewMcpCache();
  expect(preview.candidates.some(row => row.kind === "job" && row.id === id)).toBe(!matchingReceipt);
  expect(db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id)).toEqual(before);
  maintainMcpCache(100, preview.previewToken);
  expect(db.prepare("SELECT payload_json FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ payload_json: matchingReceipt ? payload : null });
  expect(readMcpArtifact({ artifactId: descriptor.artifactId, offset: 0, length: 1 }, () => {})).toMatchObject({ byteLength: 16 });
  if (matchingReceipt) {
    expect(getMcpJob(id, () => true, recoverJobResult)).toMatchObject({ status: "succeeded", updatedAt: committed, resultAvailable: true });
    expect(JSON.parse(getMcpJobResult(id, {}, () => true, recoverJobResult).text)).toEqual(descriptor);
  } else {
    expect(getMcpJob(id, () => true, recoverJobResult).resultAvailable).toBe(false);
  }
});

it.each(["available", "expired", "corrupt", "restored", "uncommitted", "failed"] as const)(
  "reconciles a crashed job after cache cleanup with an %s result", async state => {
    const { createMcpArtifact } = await import("../mcp-artifacts");
    const { mcpJobId } = await import("../mcp-job-record-links");
    const { getMcpJob, getMcpJobResult } = await import("../mcp-jobs");
    const { recoverJobResult } = await import("../mcp-job-recovery");
    const { getMcpStatus } = await import("../mcp-status");
    const { previewMcpCache, maintainMcpCache } = await import("../mcp-cache");
    const { listManagementJobs, managementJobDetail, managementJobDownload } = await import("../mcp-management");
    const key = "retention-crashed-export", id = mcpJobId("export_resume", key);
    const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
    if (state !== "uncommitted" && state !== "failed") {
      vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", state === "expired" ? "1" : "168");
      await createMcpArtifact("export_resume", key, {}, async () => ({
        filename: "checked.md", bytes: Buffer.from("verified"), mimeType: "text/markdown",
        sourceRevision: "a".repeat(64), validate() {},
      }));
      db.prepare("UPDATE mcp_creation_receipts SET created_at=? WHERE request_key=?").run(at, key);
      if (state === "corrupt") fs.writeFileSync(path.join(directory, "mcp-artifacts", id + ".json"), "{");
    }
    const payload = JSON.stringify({ idempotencyKey: key });
    db.prepare(`INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,required_tools,
      status,error_code,owner_token,owner_pid,lease_expires_at,deadline_at,created_at,updated_at)
      VALUES(?,'export_resume',?,?,? ,?,'[]',?,?,'owner',-1,?,?,?,?)`)
      .run(id, key, createHash("sha256").update(payload).digest("hex"), state === "restored" ? "previous" : "initial",
        state === "failed" ? null : payload, state === "failed" ? "failed" : "running",
        state === "failed" ? "INVALID_ARGUMENT" : null, at, at, at, at);
    db.prepare("INSERT INTO mcp_cache_retention VALUES('job',?,1)").run(id);
    maintainMcpCache(100, previewMcpCache(100).previewToken);
    expect(db.prepare("SELECT payload_json FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ payload_json: null });

    const expected = state === "restored" ? "invalidated" : state === "uncommitted" || state === "failed" ? "failed" : "succeeded";
    expect(getMcpStatus().jobs[expected]).toBe(1);
    expect(listManagementJobs({ limit: 5, cursor: null, status: expected }).items.map(row => row.jobId)).toEqual([id]);
    expect(getMcpJob(id, () => true, recoverJobResult)).toMatchObject({ status: expected, resultAvailable: false });
    expect(() => getMcpJobResult(id, {}, () => true, recoverJobResult)).toThrow(expect.objectContaining({ code: state === "restored" ? "CONFLICT" : "NOT_FOUND" }));
    const detail = managementJobDetail(id);
    expect(detail.job.resultState).toBe(expected === "succeeded" ? state === "corrupt" ? "unavailable" : state : expected === "invalidated" ? "invalidated" : "not_completed");
    expect(detail.records).toEqual([]);
    expect(detail.job.record?.href).toBe(`/resumes?mcpWorkspaceBinding=${detail.binding}`);
    if (state === "available") expect(managementJobDownload(id, detail.binding).bytes.toString()).toBe("verified");
    else expect(detail.download).toBeNull();
  },
);

it.each(["timeout", "lease", "committed", "failed", "cancelled"] as const)("preserves %s status and timing when expired job bodies are cleared", async scenario => {
  const { mcpJobId } = await import("../mcp-job-record-links");
  const { mcpCreateOnce } = await import("../mcp-state");
  const { getMcpJob, getMcpJobMetadata, cancelMcpJob } = await import("../mcp-jobs");
  const { getMcpStatus } = await import("../mcp-status");
  const { maintainMcpCache } = await import("../mcp-cache");
  const key = `cleanup-state-${scenario}`, id = mcpJobId("export_resume", key);
  const created = new Date(Date.now() - 4 * 3_600_000).toISOString();
  const heartbeat = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const ended = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const terminal = scenario === "failed" || scenario === "cancelled";
  const status = terminal ? scenario : "running";
  const errorCode = scenario === "failed" ? "INVALID_ARGUMENT" : scenario === "cancelled" ? "CANCELLED" : null;
  const payload = JSON.stringify({ idempotencyKey: key });
  if (scenario === "committed") {
    mcpCreateOnce("export_resume", key, {}, () => ({ id: 1 }), () => true);
    db.prepare("UPDATE mcp_creation_receipts SET created_at=? WHERE request_key=?").run(ended, key);
  }
  db.prepare(`INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,result_json,required_tools,
    status,error_code,owner_token,owner_pid,lease_expires_at,deadline_at,created_at,updated_at,last_heartbeat_at)
    VALUES(?,'export_resume',?,?,'initial',?,'{}','[]',?,?,'exited-owner',-1,?,?,?,?,?)`)
    .run(id, key, createHash("sha256").update(payload).digest("hex"), payload, status, errorCode,
      scenario === "timeout" ? ended : heartbeat, ended, created, terminal ? ended : heartbeat,
      scenario === "committed" ? null : heartbeat);
  db.prepare("INSERT INTO mcp_cache_retention VALUES('job',?,1)").run(id);
  db.prepare("INSERT INTO mcp_job_progress(job_id,phase,completed,total,unit,updated_at) VALUES(?,'rendering',1,1,'files',?)").run(id, heartbeat);

  const expectedStatus = scenario === "committed" ? "succeeded" : scenario === "lease" ? "interrupted" : scenario === "cancelled" ? "cancelled" : "failed";
  const expectedError = scenario === "timeout" ? "TIMEOUT" : scenario === "lease" ? "CANCELLED" : errorCode;
  const expectedUpdated = scenario === "lease" ? heartbeat : ended;
  const expected = { status: expectedStatus, errorCode: expectedError, updatedAt: expectedUpdated,
    lastHeartbeatAt: heartbeat, elapsedMs: Date.parse(expectedUpdated) - Date.parse(created) };
  expect(getMcpJobMetadata(id, () => true)).toMatchObject(expected);
  expect(getMcpStatus().jobs[expectedStatus]).toBe(1);
  if (scenario === "committed") {
    // Polling without a result reader must retain the committed receipt and pending recovery input.
    expect(getMcpJob(id, () => true)).toMatchObject({ ...expected, progress: { phase: "succeeded", updatedAt: ended } });
    expect(cancelMcpJob(id, () => true)).toMatchObject(expected);
    expect(db.prepare("SELECT status,payload_json FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ status: "running", payload_json: payload });
  }
  expect(maintainMcpCache().removedEntries).toBe(1);
  expect(db.prepare("SELECT status,error_code,payload_json,result_json FROM mcp_jobs WHERE job_id=?").get(id))
    .toEqual({ status: expectedStatus, error_code: expectedError, payload_json: null, result_json: null });
  expect(getMcpJobMetadata(id, () => true)).toMatchObject(expected);
  expect(getMcpJob(id, () => true)).toMatchObject({ ...expected, resultAvailable: false });
  expect(getMcpStatus().jobs[expectedStatus]).toBe(1);
  if (scenario === "committed") expect(getMcpJobMetadata(id, () => true).progress?.phase).toBe("succeeded");
});

it.each(["failed", "interrupted", "succeeded"])("replays a committed synchronous export after upgrading a conflicting legacy %s job", async status => {
  const { createMcpArtifact, readMcpArtifact } = await import("../mcp-artifacts");
  const { initializeDatabase } = await import("../db-schema");
  const { getMcpJob, getMcpJobResult } = await import("../mcp-jobs");
  const { managementJobDetail, managementJobDownload } = await import("../mcp-management");
  const { recoverJobResult } = await import("../mcp-job-recovery");
  const key = "legacy-conflicting-export";
  const committed = { source: { resumeId: 7 }, format: "markdown", expectedRevision: "a".repeat(64) };
  const oldJob = { ...committed, format: "docx", idempotencyKey: key };
  const render = vi.fn(async () => ({ filename: "resume.md", bytes: Buffer.from("saved result"),
    mimeType: "text/markdown", sourceRevision: committed.expectedRevision, validate() {} }));
  const descriptor = await createMcpArtifact("export_resume", key, committed, render);
  // v14 allowed a synchronous export to commit different arguments after a failed job.
  // Construct that persisted state, including its legacy hash and discarded payload.
  const at = new Date(Date.now() - 60_000).toISOString();
  db.prepare(`INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,result_json,required_tools,
    status,error_code,owner_token,owner_pid,lease_expires_at,deadline_at,created_at,updated_at)
    VALUES(?,'export_resume',?,?,'initial',NULL,?,'[]',?,'CANCELLED','old-owner',-1,?,?,?,?)`)
    .run(descriptor.artifactId, key, createHash("sha256").update(JSON.stringify(oldJob)).digest("hex"),
      status === "succeeded" ? JSON.stringify(descriptor) : null, status, at, at, at, at);
  (dropMcpRuntimeV17(db), db).exec("DROP TABLE mcp_job_record_links; DROP TABLE mcp_cache_retention; PRAGMA user_version=14");
  initializeDatabase(db);

  expect(await createMcpArtifact("export_resume", key, committed, render)).toEqual(descriptor);
  expect(Buffer.from(readMcpArtifact({ artifactId: descriptor.artifactId }, () => {}).data, "base64").toString()).toBe("saved result");
  expect(render).toHaveBeenCalledTimes(1);
  expect(getMcpJob(descriptor.artifactId, () => true, recoverJobResult)).toMatchObject({ status, resultAvailable: false });
  expect(() => getMcpJobResult(descriptor.artifactId, {}, () => true, recoverJobResult)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  const detail = managementJobDetail(descriptor.artifactId);
  expect(detail.job.resultState).toBe(status === "succeeded" ? "unavailable" : "not_completed");
  expect(detail.result).toBeNull();
  expect(detail.download).toBeNull();
  expect(() => managementJobDownload(descriptor.artifactId, detail.binding)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  for (const format of ["docx", "pdf"]) {
    await expect(createMcpArtifact("export_resume", key, { ...committed, format }, render))
      .rejects.toMatchObject({ code: "CONFLICT" });
  }
  fs.unlinkSync(path.join(directory, "mcp-artifacts", descriptor.artifactId + ".bin"));
  await expect(createMcpArtifact("export_resume", key, committed, render)).rejects.toMatchObject({ code: "CONFLICT" });
  db.exec("INSERT INTO runtime_state(id,data_generation) VALUES(1,'restored')");
  await expect(createMcpArtifact("export_resume", key, committed, render)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(render).toHaveBeenCalledTimes(1);
});

it("counts the remaining files when a concurrent cleanup removes an artifact after readdir", async () => {
  const { getMcpCacheUsage } = await import("../mcp-cache");
  const root = path.join(directory, "mcp-artifacts");
  fs.mkdirSync(root);
  const filename = "a".repeat(64) + ".bin";
  fs.writeFileSync(path.join(root, filename), "removed");
  fs.writeFileSync(path.join(root, "b".repeat(64) + ".bin"), "kept");
  const readDir = fs.readdirSync.bind(fs);
  const spy = vi.spyOn(fs, "readdirSync").mockImplementationOnce((...args) => {
    const files = readDir(...args);
    fs.unlinkSync(path.join(root, filename));
    return files;
  });
  expect(getMcpCacheUsage().totalBytes).toBe(4);
  expect(spy).toHaveBeenCalledWith(root);
});

async function seedLegacyExtraction(status: "succeeded" | "running" | "interrupted", ocrMode = "vision", pdfMode = "auto") {
  const { mcpCreateWithResult } = await import("../mcp-state");
  const { mcpJobId } = await import("../mcp-job-record-links");
  const { mcpInputHash } = await import("../mcp-job-input");
  const { initializeDatabase } = await import("../db-schema");
  const key = "legacy-extraction", id = mcpJobId("extract_uploaded_file", key);
  const args = { uploadId: "1".repeat(64), ocrMode, pdfMode };
  const legacyHash = mcpInputHash({ ...args, idempotencyKey: key });
  const at = new Date(Date.now() - 8 * 24 * 3_600_000).toISOString();
  mcpCreateWithResult("extract_uploaded_file", key, args, () => ({ id: 1, uploadId: args.uploadId,
    filename: "legacy.txt", text: "extracted text", sha256: "2".repeat(64), purpose: "resume" }), () => true);
  db.prepare("UPDATE mcp_creation_receipts SET created_at=? WHERE request_key=?").run(at, key);
  db.prepare(`INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,result_json,required_tools,
    status,owner_token,owner_pid,lease_expires_at,deadline_at,created_at,updated_at)
    VALUES(?,'extract_uploaded_file',?,?,'initial',NULL,'{}','["get_file_extraction"]',?,'old-owner',-1,?,?,?,?)`)
    .run(id, key, legacyHash, status, at, at, at, at);
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(8,'imported resume','','')");
  db.prepare("INSERT INTO mcp_job_record_links(job_id,kind,record_id) VALUES(?,'resume',8)").run(id);
  (dropMcpRuntimeV17(db), db).exec("DROP TABLE mcp_cache_retention; PRAGMA user_version=15");
  initializeDatabase(db);
  return { id, key, args, legacyHash };
}

it.each([
  ["off", "auto"], ["off", "image"], ["local", "auto"], ["local", "image"], ["vision", "auto"], ["vision", "image"],
])("keeps legacy extraction links when %s/%s results expire before the first detail read", async (ocrMode, pdfMode) => {
  const { id, key, args } = await seedLegacyExtraction("succeeded", ocrMode, pdfMode);
  const { previewMcpCache, maintainMcpCache } = await import("../mcp-cache");
  const { managementJobDetail, managementJobRecord } = await import("../mcp-management");
  const { jobInputFingerprint } = await import("../mcp-job-input");
  const preview = previewMcpCache();
  expect(preview.candidates.map(row => row.kind)).toEqual(["job", "result"]);
  expect(maintainMcpCache(100, preview.previewToken).removedEntries).toBe(2);
  expect(db.prepare("SELECT input_hash,payload_json,result_json FROM mcp_jobs WHERE job_id=?").get(id))
    .toEqual({ input_hash: jobInputFingerprint(args), payload_json: null, result_json: null });
  expect(db.prepare("SELECT 1 FROM mcp_operation_results WHERE request_key=?").get(key)).toBeUndefined();
  const detail = managementJobDetail(id);
  expect(detail.job).toMatchObject({ status: "succeeded", resultState: "expired", resultAvailable: false });
  expect(detail.records).toHaveLength(1);
  expect(managementJobRecord(id, detail.binding, "/resumes/8")).toBe(`/resumes/8?mcpWorkspaceBinding=${detail.binding}`);
});

it.each(["running", "interrupted"] as const)("counts a committed legacy %s extraction before recovery without mutating its job", async status => {
  const { id, legacyHash } = await seedLegacyExtraction(status);
  const { getMcpStatus } = await import("../mcp-status");
  const { managementJobDetail } = await import("../mcp-management");
  const before = db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id);
  expect(getMcpStatus(tool => tool !== "get_file_extraction").jobs.succeeded).toBe(0);
  expect(getMcpStatus().jobs).toMatchObject({ running: 0, interrupted: 0, succeeded: 1 });
  expect(db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id)).toEqual(before);
  expect(before?.input_hash).toBe(legacyHash);
  expect(managementJobDetail(id).job).toMatchObject({ status: "succeeded", resultState: "expired" });
  expect(getMcpStatus().jobs).toMatchObject({ running: 0, interrupted: 0, succeeded: 1 });
});

it.each(["arguments", "receipt", "generation", "upload"])("rejects a legacy extraction with mismatched %s during status and cleanup", async mismatch => {
  const { id, key, legacyHash } = await seedLegacyExtraction("interrupted");
  const { mcpInputHash } = await import("../mcp-job-input");
  const { getMcpStatus } = await import("../mcp-status");
  const { maintainMcpCache } = await import("../mcp-cache");
  const { managementJobDetail } = await import("../mcp-management");
  const badHash = mcpInputHash({ uploadId: "3".repeat(64), ocrMode: "vision", pdfMode: "auto", idempotencyKey: key });
  if (mismatch === "arguments") db.prepare("UPDATE mcp_jobs SET input_hash=? WHERE job_id=?").run(badHash, id);
  if (mismatch === "receipt") db.prepare("UPDATE mcp_creation_receipts SET input_hash='unrelated' WHERE request_key=?").run(key);
  if (mismatch === "generation") db.prepare("UPDATE mcp_creation_receipts SET generation='previous' WHERE request_key=?").run(key);
  if (mismatch === "upload") db.prepare("UPDATE mcp_operation_results SET result_json=json_set(result_json,'$.uploadId',?) WHERE request_key=?").run("3".repeat(64), key);
  expect(getMcpStatus().jobs).toMatchObject({ interrupted: 1, succeeded: 0 });
  expect(maintainMcpCache().removedEntries).toBe(2);
  expect(db.prepare("SELECT input_hash FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ input_hash: mismatch === "arguments" ? badHash : legacyHash });
  expect(managementJobDetail(id).records).toEqual([]);
});
