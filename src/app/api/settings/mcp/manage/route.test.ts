import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jobInputFingerprint, mcpInputHash } from "@/lib/mcp-job-input";

let directory: string, db: DatabaseSync;
beforeEach(async () => {
  vi.resetModules(); directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-manage-test-"));
  vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("@/lib/db")).getDb();
});
afterEach(async () => {
  await new Promise<void>(resolve => setImmediate(resolve)); db?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("resume-life-manage-test-")) throw new Error("Unsafe cleanup");
  fs.rmSync(directory, { recursive: true, force: true });
});
const url = "http://127.0.0.1/api/settings/mcp/manage";
const get = (query = "") => new Request(url + query);
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
function seed(id: string, status = "succeeded", result: object | null = { id: 1 }, generation = "initial") {
  const time = new Date().toISOString();
  db.prepare(`INSERT INTO mcp_jobs(job_id,operation,request_key,input_hash,generation,payload_json,required_tools,status,owner_token,owner_pid,lease_expires_at,deadline_at,result_json,error_code,created_at,updated_at)
    VALUES(?,'export_resume',?,?,?,NULL,'["get_resume"]',?,'owner',?,'2099-01-01','2099-01-01',?,NULL,?,?)`)
    .run(id, "key-" + id, jobInputFingerprint({}), generation, status, process.pid, result ? JSON.stringify(result) : null, time, time);
}

it("filters and paginates job metadata while reserving result availability for detail", async () => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const descriptor = await createMcpArtifact("export_resume", "key-" + "c".repeat(64), {}, async () => ({ sourceRevision: "c".repeat(64),
    filename: "list.md", mimeType: "text/markdown", bytes: Buffer.from("verified"), validate() {} }));
  seed("a".repeat(64)); seed("b".repeat(64), "failed", null); seed("c".repeat(64));
  const { GET } = await import("./route");
  const response = await GET(get("?status=succeeded&limit=1"));
  expect(response.headers.get("cache-control")).toBe("no-store");
  const page = await response.json(); expect(page.items).toHaveLength(1); expect(page.items[0]).toMatchObject({ jobId: "c".repeat(64), status: "succeeded" });
  expect(page.items[0]).not.toHaveProperty("resultState"); expect(page.items[0]).not.toHaveProperty("resultAvailable");
  expect(page.items[0]).not.toHaveProperty("payload_json");
  const next = await (await GET(get(`?status=succeeded&limit=1&cursor=${page.nextCursor}`))).json(); expect(next.items[0].jobId).toBe("a".repeat(64)); expect(next.nextCursor).toBeNull();
  const detail = await (await GET(get(`?view=detail&jobId=${"c".repeat(64)}`))).json(); expect(detail.result).toEqual(descriptor); expect(detail.download.filename).toBe("list.md");
});

it.each(["succeeded", "failed", "cancelled", "invalidated"])("reads a settled %s job and its download while another connection writes", async status => {
  const { DatabaseSync } = await import("node:sqlite");
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const { GET } = await import("./route");
  const id = "f".repeat(64), key = "key-" + id;
  await createMcpArtifact("export_resume", key, {}, async () => ({ sourceRevision: "a".repeat(64),
    filename: "read-during-write.md", mimeType: "text/markdown", bytes: Buffer.from("completed export"), validate() {} }));
  seed(id, status === "invalidated" ? "succeeded" : status, { id: 1 }, status === "invalidated" ? "previous-generation" : "initial");
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(8,'formal','','')");
  const { rememberJobSources } = await import("@/lib/mcp-job-record-links");
  rememberJobSources(id, "export_resume", { source: { resumeId: 8 } });
  const before = db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id);
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  db.exec("PRAGMA busy_timeout=1");
  writer.exec("BEGIN IMMEDIATE");
  try {
    const response = await GET(get(`?view=detail&jobId=${id}`));
    expect(response.status).toBe(200);
    const detail = await response.json();
    expect(detail.job).toMatchObject({ status, resultState: status === "invalidated" ? "invalidated" : "available" });
    const download = await GET(get(`?view=download&jobId=${id}&binding=${detail.binding}`));
    expect(download.status).toBe(status === "invalidated" ? 404 : 200);
    if (status !== "invalidated") expect(await download.text()).toBe("completed export");
    const navigation = await GET(get(`?view=record&jobId=${id}&binding=${detail.binding}&target=/resumes/8`));
    expect(navigation.status).toBe(status === "invalidated" ? 409 : 303);
    expect(db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id)).toEqual(before);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

it.each(["running", "interrupted"])("reads an unchanged %s job without a receipt while another connection writes", async status => {
  const { DatabaseSync } = await import("node:sqlite");
  const { GET } = await import("./route");
  const id = "f".repeat(64);
  seed(id, status, null);
  const before = db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id);
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  db.exec("PRAGMA busy_timeout=1");
  writer.exec("BEGIN IMMEDIATE");
  try {
    expect((await GET(get())).status).toBe(200);
    const response = await GET(get(`?view=detail&jobId=${id}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ job: { status, resultState: "not_completed", resultAvailable: false }, result: null });
    expect(db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id)).toEqual(before);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

it("keeps completion distinct from expired results, restores and running cancellation", async () => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  await createMcpArtifact("export_resume", "key-" + "a".repeat(64), {}, async () => ({ sourceRevision: "a".repeat(64),
    filename: "expired.md", mimeType: "text/markdown", bytes: Buffer.from("expired"), validate() {} }));
  seed("a".repeat(64)); seed("b".repeat(64), "running", null); seed("c".repeat(64), "succeeded", { id: 1 }, "previous-generation");
  db.prepare("UPDATE mcp_jobs SET updated_at='2000-01-01' WHERE job_id=?").run("a".repeat(64));
  db.prepare("UPDATE mcp_creation_receipts SET created_at='2000-01-01' WHERE request_key=?").run("key-" + "a".repeat(64));
  const { GET, POST } = await import("./route");
  const expired = await (await GET(get(`?view=detail&jobId=${"a".repeat(64)}`))).json();
  expect(expired.job).toMatchObject({ status: "succeeded", resultState: "expired", resultAvailable: false }); expect(expired.result).toBeNull();
  expect((await GET(get(`?view=download&jobId=${"a".repeat(64)}&binding=${expired.binding}`))).status).toBe(404);
  const restored = await (await GET(get("?status=invalidated"))).json(); expect(restored.items).toHaveLength(1);
  expect((await POST(post({ action: "cancel", jobId: "c".repeat(64), binding: expired.binding }))).status).toBe(409);
  const cancelled = await (await POST(post({ action: "cancel", jobId: "b".repeat(64), binding: expired.binding }))).json(); expect(cancelled.status).toBe("cancelled");
  const completed = await (await POST(post({ action: "cancel", jobId: "a".repeat(64), binding: expired.binding }))).json(); expect(completed.status).toBe("succeeded");
});

it.each(["cancelled", "timeout"])("exposes a synchronous export committed after its matching background job is %s", async outcome => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const { startMcpJob, getMcpJobResult } = await import("@/lib/mcp-jobs");
  const { recoverJobResult } = await import("@/lib/mcp-job-recovery");
  const { GET, POST } = await import("./route");
  const key = "management-late-export", input = { format: "markdown" }, bytes = Buffer.from("completed synchronous export");
  const release = Promise.withResolvers<void>(), backgroundStarted = Promise.withResolvers<void>();
  let renders = 0;
  const render = async () => {
    if (++renders === 2) backgroundStarted.resolve();
    await release.promise;
    return { sourceRevision: "a".repeat(64), filename: "late.md", mimeType: "text/markdown", bytes, validate() {} };
  };
  const synchronous = createMcpArtifact("export_resume", key, input, render);
  try {
    const job = startMcpJob({ operation: "export_resume", payload: { ...input, idempotencyKey: key }, requiredTools: ["get_resume"], timeoutMs: 10_000 },
      signal => createMcpArtifact("export_resume", key, input, render, signal), recoverJobResult);
    await backgroundStarted.promise;
    const initial = await (await GET(get(`?view=detail&jobId=${job.jobId}`))).json();
    const status = outcome === "cancelled" ? "cancelled" : "failed", errorCode = outcome === "cancelled" ? "CANCELLED" : "TIMEOUT";
    if (outcome === "cancelled") {
      const response = await POST(post({ action: "cancel", jobId: job.jobId, binding: initial.binding }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status, errorCode, resultState: "not_completed" });
    } else {
      db.prepare("UPDATE mcp_jobs SET deadline_at='2000-01-01' WHERE job_id=?").run(job.jobId);
      const timedOut = await (await GET(get(`?view=detail&jobId=${job.jobId}`))).json();
      expect(timedOut.job).toMatchObject({ status, errorCode, resultState: "not_completed" });
    }
    release.resolve();
    const descriptor = await synchronous;
    await new Promise<void>(resolve => setImmediate(resolve));
    const detail = await (await GET(get(`?view=detail&jobId=${job.jobId}`))).json();
    expect(detail.job).toMatchObject({ status, errorCode, resultState: "available", resultAvailable: false });
    expect(detail.job.guidance).toContain("相同请求已有已提交结果");
    expect(detail.result).toEqual(descriptor);
    expect(await (await GET(new Request(new URL(detail.download.href, url)))).text()).toBe(bytes.toString());
    const page = await (await GET(get(`?status=${status}`))).json();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ jobId: job.jobId, status });
    expect(() => getMcpJobResult(job.jobId, {}, () => true, recoverJobResult)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    db.prepare("UPDATE mcp_creation_receipts SET created_at='2000-01-01' WHERE request_key=?").run(key);
    const expired = await (await GET(get(`?view=detail&jobId=${job.jobId}`))).json();
    expect(expired).toMatchObject({ job: { status, resultState: "expired" }, result: null, download: null });
    expect(expired.job.guidance).toContain("缓存过期后先核对正式资料");
    expect((await GET(new Request(new URL(detail.download.href, url)))).status).toBe(404);
    db.exec("INSERT INTO runtime_state(id,data_generation) VALUES(1,'restored')");
    const invalidated = await (await GET(get(`?view=detail&jobId=${job.jobId}`))).json();
    expect(invalidated).toMatchObject({ job: { status: "invalidated", resultState: "invalidated", expiresAt: null }, result: null, download: null });
    expect(invalidated.job.guidance).toContain("备份恢复后旧任务失效");
  } finally {
    release.resolve();
    await synchronous;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
});

it("reads a committed export before its background job finalizes while another writer is active", async () => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const { startMcpJob, getMcpJob, getMcpJobResult } = await import("@/lib/mcp-jobs");
  const { recoverJobResult } = await import("@/lib/mcp-job-recovery");
  const { DatabaseSync } = await import("node:sqlite");
  const { GET } = await import("./route");
  const key = "committed-export-reader", bytes = Buffer.from("confirmed export");
  const release = Promise.withResolvers<object>();
  const job = startMcpJob({ operation: "export_resume", payload: { idempotencyKey: key }, requiredTools: ["get_resume"], timeoutMs: 30_000 },
    () => release.promise, recoverJobResult);
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    const descriptor = await createMcpArtifact("export_resume", key, {}, async () => ({
      sourceRevision: "b".repeat(64), filename: "committed.md", mimeType: "text/markdown", bytes, validate() {} }));
    db.exec("PRAGMA busy_timeout=1");
    writer.exec("BEGIN IMMEDIATE");
    const response = await GET(get(`?view=detail&jobId=${job.jobId}`));
    expect(response.status).toBe(200);
    const detail = await response.json();
    expect(detail).toMatchObject({ job: { status: "succeeded", resultAvailable: true }, result: descriptor });
    expect(await (await GET(new Request(new URL(detail.download.href, url)))).text()).toBe(bytes.toString());
    expect(getMcpJob(job.jobId, () => true, recoverJobResult)).toMatchObject({ status: "succeeded", resultAvailable: true });
    expect(JSON.parse(getMcpJobResult(job.jobId, {}, () => true, recoverJobResult).text)).toEqual(descriptor);
    expect(() => getMcpJobResult(job.jobId, {}, () => false, recoverJobResult)).toThrowError(expect.objectContaining({ code: "FORBIDDEN" }));
    expect(db.prepare("SELECT status,result_json FROM mcp_jobs WHERE job_id=?").get(job.jobId)).toEqual({ status: "running", result_json: null });
    writer.exec("ROLLBACK");
    expect(getMcpJob(job.jobId, () => true, recoverJobResult).resultAvailable).toBe(true);
    expect(db.prepare("SELECT status,payload_json FROM mcp_jobs WHERE job_id=?").get(job.jobId)).toEqual({ status: "succeeded", payload_json: null });
  } finally {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    writer.close(); release.resolve({});
    await new Promise<void>(resolve => setImmediate(resolve));
  }
});

it.each(["detail", "cancel"])("recovers a receipt committed after the initial %s inspection", async scenario => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const { getMcpJobResult } = await import("@/lib/mcp-jobs");
  const { recoverJobResult } = await import("@/lib/mcp-job-recovery");
  const { mcpWorkspaceBinding } = await import("@/lib/mcp-runtime");
  const { GET, POST } = await import("./route");
  const id = "9".repeat(64), key = "key-" + id;
  const descriptor = await createMcpArtifact("export_resume", key, {}, async () => ({ sourceRevision: "a".repeat(64),
    filename: "concurrent.md", mimeType: "text/markdown", bytes: Buffer.from("committed during inspection"), validate() {} }));
  const receipt = db.prepare("SELECT input_hash,generation,target_id,created_at FROM mcp_creation_receipts WHERE request_key=?").get(key) as
    { input_hash: string; generation: string; target_id: number; created_at: string };
  db.prepare("DELETE FROM mcp_creation_receipts WHERE request_key=?").run(key);
  seed(id, "running", null);
  db.prepare("UPDATE mcp_jobs SET payload_json=? WHERE job_id=?").run(JSON.stringify({ idempotencyKey: key }), id);
  // An expired deadline requires a recovery write even without a commit receipt.
  if (scenario === "detail") db.prepare("UPDATE mcp_jobs SET deadline_at='2000-01-01' WHERE job_id=?").run(id);
  const binding = mcpWorkspaceBinding(), execute = db.exec.bind(db);
  let transactions = 0, committed = false;
  vi.spyOn(db, "exec").mockImplementation(sql => {
    if (sql === "BEGIN IMMEDIATE" && ++transactions === 1) {
      // Model another process committing after the unlocked inspection and before this write lock.
      db.prepare("INSERT INTO mcp_creation_receipts(tool,request_key,input_hash,generation,target_id,created_at) VALUES('export_resume',?,?,?,?,?)")
        .run(key, receipt.input_hash, receipt.generation, receipt.target_id, receipt.created_at);
      committed = true;
    }
    return execute(sql);
  });
  const response = scenario === "cancel"
    ? await POST(post({ action: "cancel", jobId: id, binding }))
    : await GET(get(`?view=detail&jobId=${id}`));
  expect(committed).toBe(true);
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(scenario === "cancel" ? result : result.job).toMatchObject({ status: "succeeded", errorCode: null, resultState: "available" });
  expect(db.prepare("SELECT status,payload_json,error_code FROM mcp_jobs WHERE job_id=?").get(id))
    .toEqual({ status: "succeeded", payload_json: null, error_code: null });
  expect(JSON.parse(getMcpJobResult(id, {}, () => true, recoverJobResult).text)).toEqual(descriptor);
});

it.each(["cancelled", "failed"])("withholds a receipt for different arguments from a %s job sharing its key", async status => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const id = "5".repeat(64);
  await createMcpArtifact("export_resume", "key-" + id, { format: "markdown" }, async () => ({ sourceRevision: "a".repeat(64),
    filename: "unrelated.md", mimeType: "text/markdown", bytes: Buffer.from("different arguments"), validate() {} }));
  seed(id, status, null);
  const { GET } = await import("./route");
  const detail = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect(detail).toMatchObject({ job: { status, resultState: "not_completed", expiresAt: null }, result: null, download: null });
  expect(detail.job.guidance).not.toContain("相同请求已有已提交结果");
  expect((await GET(get(`?view=download&jobId=${id}&binding=${detail.binding}`))).status).toBe(404);
});

it.each(["[]", "invalid config"])("recovers committed capture jobs without the Agent repository configuration (%s)", async roots => {
  db.exec("INSERT INTO projects(id,name,created_at,updated_at) VALUES(1,'project','','')");
  const root = path.join(directory, "repository"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "package.json"), '{"name":"management-recovery"}');
  fs.writeFileSync(path.join(root, "README.md"), "private repository source");
  vi.stubEnv("RESUME_LIFE_MCP_REPO_ROOTS", JSON.stringify([root]));
  const { captureProjectRepository, getRepositoryCatalog, getProjectMaterialContext, getRepositoryCapture } = await import("@/lib/mcp-project-materials");
  const key = "management-capture-recovery", id = "1".repeat(64), other = "2".repeat(64);
  const input = { projectId: 1, repositoryIndex: 0, idempotencyKey: key,
    expectedCatalogRevision: getRepositoryCatalog({}).revision, expectedProjectRevision: getProjectMaterialContext(1, undefined, {}).revision };
  const descriptor = await captureProjectRepository(input, new AbortController().signal);
  seed(other); seed(id, "running", null);
  db.prepare("UPDATE mcp_jobs SET operation='capture_project_repository',request_key=?,input_hash=?,payload_json=?,owner_pid=-1 WHERE job_id=?")
    .run(key, jobInputFingerprint(input), JSON.stringify(input), id);
  vi.stubEnv("RESUME_LIFE_MCP_REPO_ROOTS", roots);
  const { GET, POST } = await import("./route");
  const response = await GET(get("?status=succeeded"));
  expect(response.status).toBe(200);
  expect((await response.json()).items.map((job: { jobId: string }) => job.jobId).sort()).toEqual([id, other]);
  const detail = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect(detail.job).toMatchObject({ status: "succeeded", resultState: "available" });
  expect(detail.result).toEqual(descriptor);
  expect(JSON.stringify(detail)).not.toContain("private repository source");
  expect(() => getRepositoryCapture(key, {})).toThrow();
  expect((await (await POST(post({ action: "cancel", jobId: id, binding: detail.binding }))).json()).status).toBe("succeeded");
  vi.stubEnv("RESUME_LIFE_MCP_REPO_ROOTS", JSON.stringify([root]));
  expect(getRepositoryCapture(key, {}).text).toContain("private repository source");
});

it.each(["missing", "changed"])("keeps list metadata available while detail and download reject a %s artifact", async state => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const bytes = Buffer.from("本地验收 artifact\n".repeat(2000));
  const descriptor = await createMcpArtifact("export_resume", "key-" + "d".repeat(64), {}, async () => ({ sourceRevision: "a".repeat(64),
    filename: "合成履历.md", mimeType: "text/markdown", bytes, validate: () => {} }));
  seed("d".repeat(64), "succeeded", descriptor);
  const { GET } = await import("./route");
  const detail = await (await GET(get(`?view=detail&jobId=${"d".repeat(64)}`))).json(); expect(detail.download.filename).toBe("合成履历.md");
  const listed = async () => (await (await GET(get())).json()).items.find((job: { jobId: string }) => job.jobId === "d".repeat(64));
  expect(await listed()).toMatchObject({ status: "succeeded" });
  expect(await listed()).not.toHaveProperty("resultState");
  const response = await GET(new Request(new URL(detail.download.href, url))); expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes); expect(response.headers.get("content-disposition")).toContain("filename*=UTF-8''");
  seed("c".repeat(64), "succeeded", descriptor);
  const unrelated = await (await GET(get(`?view=detail&jobId=${"c".repeat(64)}`))).json();
  expect(unrelated).toMatchObject({ job: { resultState: "unavailable" }, result: null, download: null });
  expect((await GET(get(`?view=download&jobId=${"c".repeat(64)}&binding=${detail.binding}`))).status).toBe(404);
  const file = path.join(directory, "mcp-artifacts", descriptor.artifactId + ".bin");
  if (state === "missing") fs.unlinkSync(file);
  else fs.writeFileSync(file, Buffer.alloc(bytes.length, "x"));
  expect(await listed()).toMatchObject({ status: "succeeded" });
  expect(await listed()).not.toHaveProperty("resultState");
  const missing = await (await GET(get(`?view=detail&jobId=${"d".repeat(64)}`))).json(); expect(missing.resultError).toBeTruthy();
  expect(missing).toMatchObject({ job: { status: "succeeded", resultState: "unavailable" }, result: null, download: null });
  expect((await GET(new Request(new URL(detail.download.href, url)))).status).toBe(404);
  fs.writeFileSync(file, bytes);
  expect(await listed()).toMatchObject({ status: "succeeded" });
  expect(await listed()).not.toHaveProperty("resultState");
  expect((await (await GET(get(`?view=detail&jobId=${"d".repeat(64)}`))).json()).download).not.toBeNull();
});

it.each(["json", "bin"])("reports a concurrent cleanup of the %s artifact on the first detail read", async extension => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const { GET } = await import("./route");
  const id = "d".repeat(64);
  const descriptor = await createMcpArtifact("export_resume", "key-" + id, {}, async () => ({
    sourceRevision: "a".repeat(64), filename: "race.md", mimeType: "text/markdown", bytes: Buffer.from("export"), validate() {},
  }));
  seed(id, "succeeded", descriptor);
  const file = path.join(directory, "mcp-artifacts", descriptor.artifactId + "." + extension);
  if (extension === "json") {
    const readFile = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
      if (args[0] === file && fs.existsSync(file)) fs.unlinkSync(file);
      return readFile(...args);
    });
  } else {
    const open = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args) => {
      if (args[0] === file && fs.existsSync(file)) fs.unlinkSync(file);
      return open(...args);
    });
  }
  const response = await GET(get(`?view=detail&jobId=${id}`));
  expect(response.status).toBe(200);
  const detail = await response.json();
  expect(detail).toMatchObject({ job: { status: "succeeded", resultState: "unavailable" }, result: null, download: null });
  const download = await GET(get(`?view=download&jobId=${id}&binding=${detail.binding}`));
  expect(download.status).toBe(404);
  expect(await download.json()).toMatchObject({ code: "NOT_FOUND" });
});

it("propagates an unexpected filesystem failure while verifying an export", async () => {
  const { createMcpArtifact, verifyMcpArtifact } = await import("@/lib/mcp-artifacts");
  const descriptor = await createMcpArtifact("export_resume", "unreadable-export", {}, async () => ({
    sourceRevision: "a".repeat(64), filename: "race.md", mimeType: "text/markdown", bytes: Buffer.from("export"), validate() {},
  }));
  const error = Object.assign(new Error("read failed"), { code: "EIO" });
  vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => { throw error; });
  expect(() => verifyMcpArtifact(descriptor.artifactId)).toThrow(error);
});

it.each(["missing", "changed"])("preserves pending recovery when the committed artifact is temporarily %s", async state => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const { getMcpJobResult } = await import("@/lib/mcp-jobs");
  const { recoverJobResult } = await import("@/lib/mcp-job-recovery");
  const id = "d".repeat(64), key = "key-" + id;
  const bytes = Buffer.from("recoverable export");
  const descriptor = await createMcpArtifact("export_resume", key, {}, async () => ({ sourceRevision: "a".repeat(64),
    filename: "recovery.md", mimeType: "text/markdown", bytes, validate() {} }));
  seed(id, "running", null);
  const payload = JSON.stringify({ idempotencyKey: key });
  db.prepare("UPDATE mcp_jobs SET payload_json=?,owner_pid=-1 WHERE job_id=?").run(payload, id);
  const file = path.join(directory, "mcp-artifacts", descriptor.artifactId + ".bin");
  if (state === "missing") fs.unlinkSync(file);
  else fs.writeFileSync(file, Buffer.alloc(bytes.length, "x"));
  const { GET } = await import("./route");
  const unavailable = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect(unavailable).toMatchObject({ job: { status: "succeeded", resultState: "unavailable" }, result: null });
  expect(db.prepare("SELECT status,payload_json,result_json FROM mcp_jobs WHERE job_id=?").get(id))
    .toEqual({ status: "running", payload_json: payload, result_json: null });

  fs.writeFileSync(file, bytes);
  const recovered = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect(recovered).toMatchObject({ job: { status: "succeeded", resultState: "available", resultAvailable: true }, result: descriptor });
  const result = getMcpJobResult(id, {}, () => true, recoverJobResult);
  expect(JSON.parse(result.text)).toEqual(descriptor);
  expect(db.prepare("SELECT status,payload_json FROM mcp_jobs WHERE job_id=?").get(id))
    .toEqual({ status: "succeeded", payload_json: null });
});

it("lists exports without reading artifacts or taking a write lock and verifies only the selected detail", async () => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const { GET } = await import("./route");
  const bytes = Buffer.alloc(4 * 1024 * 1024, "v"), count = 20;
  let changedArtifact = "", selectedId = "";
  for (let index = 1; index <= count; index++) {
    const id = index.toString(16).padStart(64, "0");
    const descriptor = await createMcpArtifact("export_resume", "key-" + id, {}, async () => ({
      sourceRevision: "a".repeat(64), filename: "list.md", mimeType: "text/markdown", bytes, validate() {},
    }));
    seed(id, "succeeded", descriptor);
    changedArtifact = descriptor.artifactId;
    selectedId = id;
  }
  const readsInTransaction: boolean[] = [], originalRead = fs.readSync;
  const read = vi.spyOn(fs, "readSync").mockImplementation((...args: Parameters<typeof fs.readSync>) => {
    readsInTransaction.push(db.isTransaction);
    return originalRead(...args);
  });
  const exec = vi.spyOn(db, "exec");
  const readFile = vi.spyOn(fs, "readFileSync");
  const bytesRead = () => read.mock.results.reduce((sum, result) => sum + (result.type === "return" ? Number(result.value) : 0), 0);
  const listed = async () => (await (await GET(get("?limit=20"))).json()).items as { status: string; resultState?: string }[];
  for (let refresh = 0; refresh < 3; refresh++) expect((await listed()).filter(job => job.status === "succeeded")).toHaveLength(count);
  expect(bytesRead()).toBe(0);
  expect(readFile.mock.calls.filter(([file]) => String(file).includes("mcp-artifacts"))).toEqual([]);
  expect(exec.mock.calls.filter(([sql]) => sql.includes("BEGIN IMMEDIATE"))).toEqual([]);
  const detail = await (await GET(get(`?view=detail&jobId=${selectedId}`))).json();
  expect(detail.job.resultState).toBe("available");
  expect(bytesRead()).toBe(bytes.length);
  expect(readsInTransaction).not.toContain(true);
  read.mockClear();
  fs.writeFileSync(path.join(directory, "mcp-artifacts", changedArtifact + ".bin"), Buffer.alloc(bytes.length, "x"));
  const changed = await listed();
  expect(changed.every(job => job.resultState === undefined)).toBe(true);
  expect(bytesRead()).toBe(0);
  const corrupt = await GET(new Request(new URL(detail.download.href, url)));
  expect(corrupt.status).toBe(404);
  expect(bytesRead()).toBe(bytes.length);
  expect(readsInTransaction).not.toContain(true);
});

it.each([false, true])("preserves pending extraction recovery without parsing its body in the list (legacy %s)", async legacy => {
  const state = await import("@/lib/mcp-state");
  const key = "management-extraction-recovery", id = "7".repeat(64);
  const args = { uploadId: "upload-fixture", ocrMode: "off", pdfMode: "auto" }, input = { ...args, idempotencyKey: key };
  const text = "extracted source\n".repeat(50_000);
  state.mcpCreateWithResult("extract_uploaded_file", key, args,
    () => ({ id: 1, ...args, filename: "fixture.txt", text, sha256: "a".repeat(64) }), () => true);
  seed(id, "running", null);
  db.prepare("UPDATE mcp_jobs SET operation='extract_uploaded_file',request_key=?,input_hash=?,payload_json=?,owner_pid=-1 WHERE job_id=?")
    .run(key, legacy ? mcpInputHash(input) : jobInputFingerprint(input), JSON.stringify(input), id);
  const { GET } = await import("./route");
  const read = state.readMcpOperationResult, transactions: boolean[] = [];
  const body = vi.spyOn(state, "readMcpOperationResult").mockImplementation((...args) => {
    transactions.push(db.isTransaction);
    return read(...args);
  });
  const prepare = vi.spyOn(db, "prepare");
  const page = await (await GET(get("?status=succeeded"))).json();
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ jobId: id, status: "succeeded" });
  expect(page.items[0]).not.toHaveProperty("resultState");
  expect(body).not.toHaveBeenCalled();
  expect(prepare.mock.calls.some(([sql]) => sql.includes("mcp_operation_results"))).toBe(false);
  expect(db.prepare("SELECT status,payload_json,result_json FROM mcp_jobs WHERE job_id=?").get(id))
    .toEqual({ status: "running", payload_json: JSON.stringify(input), result_json: null });
  const detail = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect(detail).toMatchObject({ job: { status: "succeeded", resultState: "available" }, result: { textLength: text.length } });
  expect(transactions).toEqual([false]);
  expect(db.prepare("SELECT status,payload_json,input_hash FROM mcp_jobs WHERE job_id=?").get(id))
    .toEqual({ status: "succeeded", payload_json: null, input_hash: jobInputFingerprint(input) });
  const { getMcpJobResult } = await import("@/lib/mcp-jobs");
  expect(getMcpJobResult(id, {}, () => true).text).toContain('"extractionKey"');
  db.prepare("DELETE FROM mcp_operation_results WHERE request_key=?").run(key);
  const missing = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect(missing).toMatchObject({ job: { status: "succeeded", resultState: "unavailable" }, result: null });
});

it("verifies a settled legacy extraction without rewriting its fingerprint", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mcpCreateWithResult } = await import("@/lib/mcp-state");
  const key = "management-cleared-legacy", id = "6".repeat(64);
  const args = { uploadId: "legacy-upload", ocrMode: "vision", pdfMode: "image" }, input = { ...args, idempotencyKey: key };
  mcpCreateWithResult("extract_uploaded_file", key, args,
    () => ({ id: 1, ...args, filename: "legacy.png", text: "recognized text", sha256: "b".repeat(64) }), () => true);
  seed(id, "succeeded", null);
  db.prepare("UPDATE mcp_jobs SET operation='extract_uploaded_file',request_key=?,input_hash=? WHERE job_id=?").run(key, mcpInputHash(input), id);
  const { GET } = await import("./route");
  const prepare = vi.spyOn(db, "prepare");
  const page = await (await GET(get())).json();
  expect(page.items[0]).toMatchObject({ status: "succeeded" });
  expect(page.items[0]).not.toHaveProperty("resultAvailable");
  expect(prepare.mock.calls.some(([sql]) => sql.includes("mcp_operation_results"))).toBe(false);
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  db.exec("PRAGMA busy_timeout=1");
  writer.exec("BEGIN IMMEDIATE");
  try {
    const response = await GET(get(`?view=detail&jobId=${id}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ job: { resultState: "available" }, result: { extractionKey: key } });
    expect(db.prepare("SELECT input_hash FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ input_hash: mcpInputHash(input) });
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

it.each(["running", "interrupted"])("lists a committed legacy extraction before opening its %s detail", async status => {
  const { mcpCreateWithResult } = await import("@/lib/mcp-state");
  const { getMcpStatus } = await import("@/lib/mcp-status");
  const key = "management-legacy-first-list", id = "5".repeat(64);
  const args = { uploadId: "legacy-upload", ocrMode: "vision", pdfMode: "image" }, input = { ...args, idempotencyKey: key };
  mcpCreateWithResult("extract_uploaded_file", key, args,
    () => ({ id: 1, ...args, filename: "legacy.png", text: "recognized text", sha256: "b".repeat(64) }), () => true);
  seed(id, status, null);
  db.prepare("UPDATE mcp_jobs SET operation='extract_uploaded_file',request_key=?,input_hash=?,owner_pid=-1 WHERE job_id=?")
    .run(key, mcpInputHash(input), id);
  const before = db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id);
  expect(getMcpStatus().jobs).toMatchObject({ succeeded: 1, interrupted: 0, running: 0 });
  const { GET } = await import("./route");
  const page = await (await GET(get("?status=succeeded"))).json();
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ jobId: id, status: "succeeded", errorCode: null });
  expect((await (await GET(get("?status=interrupted"))).json()).items).toEqual([]);
  expect(db.prepare("SELECT * FROM mcp_jobs WHERE job_id=?").get(id)).toEqual(before);
  const detail = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect(detail).toMatchObject({ job: { status: "succeeded", resultState: "available" }, result: { extractionKey: key } });
  expect(db.prepare("SELECT input_hash FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ input_hash: jobInputFingerprint(input) });
});

it.each(["different upload", "missing result"])("keeps an unverified legacy extraction interrupted (%s)", async scenario => {
  const { mcpCreateWithResult } = await import("@/lib/mcp-state");
  const key = "management-legacy-different-request", id = "5".repeat(64);
  const args = { uploadId: "committed-upload", ocrMode: "off", pdfMode: "auto" };
  mcpCreateWithResult("extract_uploaded_file", key, args,
    () => ({ id: 1, ...args, filename: "legacy.txt", text: "recognized text", sha256: "b".repeat(64) }), () => true);
  seed(id, "interrupted", null);
  const hash = mcpInputHash({ ...args, uploadId: scenario === "different upload" ? "other-upload" : args.uploadId, idempotencyKey: key });
  db.prepare("UPDATE mcp_jobs SET operation='extract_uploaded_file',request_key=?,input_hash=? WHERE job_id=?").run(key, hash, id);
  if (scenario === "missing result") db.prepare("DELETE FROM mcp_operation_results WHERE request_key=?").run(key);
  const { getMcpStatus } = await import("@/lib/mcp-status");
  expect(getMcpStatus().jobs).toMatchObject({ succeeded: 0, interrupted: 1 });
  const { GET } = await import("./route");
  expect((await (await GET(get("?status=succeeded"))).json()).items).toEqual([]);
  expect((await (await GET(get("?status=interrupted"))).json()).items[0]).toMatchObject({ jobId: id, status: "interrupted" });
  expect(db.prepare("SELECT input_hash FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ input_hash: hash });
});

it("keeps stopped job elapsed times and last heartbeats stable across list, detail and MCP reads", async () => {
  const timedOut = "3".repeat(64), interrupted = "4".repeat(64);
  seed(timedOut, "running", null); seed(interrupted, "running", null);
  const at = Date.now(), created = new Date(at - 60_000).toISOString(), heartbeat = new Date(at - 10_000).toISOString();
  db.prepare("UPDATE mcp_jobs SET created_at=?,updated_at=?").run(created, heartbeat);
  const firstExpiry = new Date(at - 5000).toISOString(), secondExpiry = new Date(at + 5000).toISOString();
  const update = db.prepare("UPDATE mcp_jobs SET deadline_at=?,lease_expires_at=? WHERE job_id=?");
  update.run(firstExpiry, secondExpiry, timedOut);
  update.run(secondExpiry, firstExpiry, interrupted);
  const { GET } = await import("./route");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(at);
    const first = await (await GET(get())).json();
    vi.setSystemTime(at + 60_000);
    expect((await (await GET(get())).json()).items).toEqual(first.items);
    expect((await import("@/lib/mcp-status")).getMcpStatus().jobs).toMatchObject({ failed: 1, interrupted: 1 });
    const { getMcpJob } = await import("@/lib/mcp-jobs");
    for (const id of [timedOut, interrupted]) {
      const detail = await (await GET(get(`?view=detail&jobId=${id}`))).json();
      const expected = first.items.find((job: { jobId: string }) => job.jobId === id);
      expect(detail.job).toMatchObject({ status: expected.status, elapsedMs: expected.elapsedMs, lastHeartbeatAt: heartbeat });
      expect(getMcpJob(id, () => true)).toMatchObject({ status: expected.status, elapsedMs: expected.elapsedMs, lastHeartbeatAt: heartbeat });
    }
    vi.setSystemTime(at + 120_000);
    const second = await (await GET(get())).json();
    expect(second.items).toEqual(first.items);
    expect(second.items.find((job: { jobId: string }) => job.jobId === timedOut))
      .toMatchObject({ status: "failed", errorCode: "TIMEOUT", lastHeartbeatAt: heartbeat, elapsedMs: 55_000 });
    expect(second.items.find((job: { jobId: string }) => job.jobId === interrupted))
      .toMatchObject({ status: "interrupted", errorCode: "CANCELLED", lastHeartbeatAt: heartbeat, elapsedMs: 50_000 });
  } finally { vi.useRealTimers(); }
});

it.each(["list", "status", "deadline", "list before lease", "status before lease", "lease"])("serves contested owner exit observations and persists the confirmed outcome (%s)", async reader => {
  const { DatabaseSync } = await import("node:sqlite");
  const id = "a".repeat(64);
  seed(id, "running", null);
  const at = Date.now(), deadline = new Date(at + (reader.includes("lease") ? 30_000 : 5000)).toISOString(), lease = new Date(at + 10_000).toISOString();
  db.prepare("UPDATE mcp_jobs SET owner_pid=-1,deadline_at=?,lease_expires_at=? WHERE job_id=?").run(deadline, lease, id);
  const { GET } = await import("./route");
  const { getMcpStatus } = await import("@/lib/mcp-status");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  db.exec("PRAGMA busy_timeout=1");
  writer.exec("BEGIN IMMEDIATE");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(at);
    const page = await GET(get());
    expect(page.status).toBe(200);
    expect((await page.json()).items[0].status).toBe("running");
    expect(getMcpStatus().jobs).toMatchObject({ running: 1, interrupted: 0 });
    expect((await (await GET(get(`?view=detail&jobId=${id}`))).json()).job.status).toBe("running");
    if (reader !== "deadline" && reader !== "lease") {
      writer.exec("ROLLBACK");
      if (reader.startsWith("list")) expect((await (await GET(get())).json()).items[0].status).toBe("interrupted");
      else expect(getMcpStatus().jobs.interrupted).toBe(1);
      db.prepare("UPDATE mcp_jobs SET owner_pid=? WHERE job_id=?").run(process.pid, id);
      expect((await (await GET(get())).json()).items[0].status).toBe("interrupted");
    }
    vi.setSystemTime(at + 60_000);
    const status = reader === "deadline" ? "failed" : "interrupted";
    const expected = { status, errorCode: reader === "deadline" ? "TIMEOUT" : "CANCELLED" };
    const detail = () => GET(get(`?view=detail&jobId=${id}`)).then(response => response.json());
    expect((await (await GET(get())).json()).items[0]).toMatchObject(expected);
    expect(getMcpStatus().jobs[status]).toBe(1);
    expect((await detail()).job).toMatchObject(expected);
    if (writer.isTransaction) {
      expect(db.prepare("SELECT status FROM mcp_jobs WHERE job_id=?").get(id)?.status).toBe("running");
      writer.exec("ROLLBACK");
      expect((await detail()).job).toMatchObject(expected);
    }
    expect(db.prepare("SELECT status FROM mcp_jobs WHERE job_id=?").get(id)?.status).toBe(status);
  } finally { if (writer.isTransaction) writer.exec("ROLLBACK"); writer.close(); vi.useRealTimers(); }
});

it("rejects a detail whose workspace generation changes during file verification", async () => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const id = "5".repeat(64);
  const descriptor = await createMcpArtifact("export_resume", "key-" + id, {}, async () => ({ sourceRevision: "a".repeat(64),
    filename: "restore.md", mimeType: "text/markdown", bytes: Buffer.from("old workspace"), validate() {} }));
  seed(id, "succeeded", descriptor);
  const { GET } = await import("./route");
  const read = fs.readSync;
  vi.spyOn(fs, "readSync").mockImplementationOnce((...args: Parameters<typeof fs.readSync>) => {
    expect(db.isTransaction).toBe(false);
    const result = read(...args);
    db.exec("INSERT INTO runtime_state(id,data_generation) VALUES(1,'restored-during-read')");
    return result;
  });
  const response = await GET(get(`?view=detail&jobId=${id}`));
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain("old workspace");
});

it("rejects stale detail, download and cancellation requests after switching databases with reused job IDs", async () => {
  const exportId = "8".repeat(64), runningId = "9".repeat(64);
  async function createWorkspace(content: string) {
    const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
    const artifact = await createMcpArtifact("export_resume", "key-" + exportId, {}, async () => ({
      sourceRevision: "a".repeat(64), filename: "resume.md", mimeType: "text/markdown", bytes: Buffer.from(content), validate() {},
    }));
    seed(exportId, "succeeded", artifact);
    seed(runningId, "running", null);
    return import("./route");
  }
  const first = await createWorkspace("original resume");
  const page = await (await first.GET(get())).json();
  const detail = await (await first.GET(get(`?view=detail&jobId=${exportId}&binding=${page.binding}`))).json();
  const oldDownload = new Request(new URL(detail.download.href, url));
  expect(await (await first.GET(oldDownload.clone())).text()).toBe("original resume");
  db.close(); vi.resetModules();
  vi.stubEnv("RESUME_LIFE_DATA_DIR", path.join(directory, "second-workspace"));
  db = (await import("@/lib/db")).getDb();
  const second = await createWorkspace("replacement resume");
  expect((await second.GET(get(`?view=detail&jobId=${exportId}&binding=${page.binding}`))).status).toBe(409);
  expect((await second.GET(oldDownload)).status).toBe(409);
  expect((await second.POST(post({ action: "cancel", jobId: runningId, binding: detail.binding }))).status).toBe(409);
  expect(db.prepare("SELECT status FROM mcp_jobs WHERE job_id=?").get(runningId)).toEqual({ status: "running" });
  const current = await (await second.GET(get(`?view=detail&jobId=${exportId}`))).json();
  expect(current.binding).not.toBe(detail.binding);
  expect(await (await second.GET(new Request(new URL(current.download.href, url)))).text()).toBe("replacement resume");
  expect((await (await second.POST(post({ action: "cancel", jobId: runningId, binding: current.binding }))).json()).status).toBe("cancelled");
});

it("rejects a cache cleanup preview from a different database with identical candidates", async () => {
  const id = "a".repeat(64);
  seed(id); db.exec("UPDATE mcp_jobs SET updated_at='2000-01-01'");
  const first = await import("./route");
  const original = await (await first.GET(get("?view=cache"))).json();
  db.close(); vi.resetModules();
  vi.stubEnv("RESUME_LIFE_DATA_DIR", path.join(directory, "second-workspace"));
  db = (await import("@/lib/db")).getDb();
  seed(id); db.exec("UPDATE mcp_jobs SET updated_at='2000-01-01'");
  const second = await import("./route");
  const current = await (await second.GET(get("?view=cache"))).json();
  expect(current.candidates).toEqual(original.candidates);
  expect(current.previewToken).not.toBe(original.previewToken);
  expect((await second.POST(post({ action: "cleanup", previewToken: original.previewToken }))).status).toBe(409);
  expect(db.prepare("SELECT result_json FROM mcp_jobs WHERE job_id=?").get(id)).toEqual({ result_json: '{"id":1}' });
  expect((await (await second.POST(post({ action: "cleanup", previewToken: current.previewToken }))).json()).removedEntries).toBe(1);
});

it.each(["running", "succeeded"])("isolates corrupt export metadata from the job list and other completed tasks (%s)", async status => {
  const { createMcpArtifact } = await import("@/lib/mcp-artifacts");
  const key = "management-corrupt-result", id = "3".repeat(64), other = "4".repeat(64);
  const descriptor = await createMcpArtifact("export_resume", key, {}, async () => ({ sourceRevision: "a".repeat(64),
    filename: "result.md", mimeType: "text/markdown", bytes: Buffer.from("result"), validate: () => {} }));
  seed(other); seed(id, status, status === "running" ? null : descriptor);
  db.prepare("UPDATE mcp_jobs SET request_key=?,payload_json=?,owner_pid=-1 WHERE job_id=?").run(key, status === "running" ? "{}" : null, id);
  fs.writeFileSync(path.join(directory, "mcp-artifacts", descriptor.artifactId + ".json"), "{invalid JSON");
  const { GET } = await import("./route");
  const list = await GET(get("?status=succeeded"));
  expect(list.status).toBe(200);
  expect((await list.json()).items.find((job: { jobId: string }) => job.jobId === id))
    .toMatchObject({ status: "succeeded" });
  const response = await GET(get(`?view=detail&jobId=${id}`));
  expect(response.status).toBe(200);
  const detail = await response.json();
  expect(detail.job).toMatchObject({ status: "succeeded", resultState: "unavailable" });
  expect(detail.download).toBeNull();
  expect((await GET(get(`?view=detail&jobId=${other}`))).status).toBe(200);
});

it("retains exact formal links after cache expiry but never links deleted or restored IDs", async () => {
  const id = "e".repeat(64); seed(id);
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(8,'formal','',''); INSERT INTO projects(id,name,created_at,updated_at) VALUES(9,'project','','')");
  const { rememberJobSources } = await import("@/lib/mcp-job-record-links");
  rememberJobSources(id, "export_portfolio", { options: { resumeId: 8, selectedProjects: [{ projectId: 9 }, { projectId: 9 }] } });
  db.exec("UPDATE mcp_jobs SET result_json=NULL,updated_at='2000-01-01'");
  const { GET } = await import("./route");
  const detail = async () => (await GET(get(`?view=detail&jobId=${id}`))).json();
  expect((await detail()).records.map((row: { href: string }) => new URL(row.href, url).searchParams.get("target"))).toEqual(["/knowledge/9", "/resumes/8"]);
  db.exec("DELETE FROM projects WHERE id=9"); expect((await detail()).records).toHaveLength(1);
  db.exec("UPDATE mcp_jobs SET generation='previous'"); expect((await detail()).records).toEqual([]);
});

it("checks saved task links at navigation time after a restore reuses the record ID", async () => {
  const id = "6".repeat(64); seed(id);
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(8,'original','','')");
  const { rememberJobSources } = await import("@/lib/mcp-job-record-links");
  rememberJobSources(id, "export_resume", { source: { resumeId: 8 } });
  const { GET } = await import("./route");
  const detail = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  const link = new URL(detail.records[0].href, url);
  const navigate = () => GET(new Request(link));
  const first = await navigate();
  expect(first.status).toBe(303);
  const destination = new URL(first.headers.get("location")!, url);
  expect(destination.pathname).toBe("/resumes/8");
  expect(destination.searchParams.get("mcpWorkspaceBinding")).toBe(detail.binding);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const { GET: readResume } = await import("@/app/api/resumes/[id]/route");
  const read = () => readResume(new Request("http://127.0.0.1/api/resumes/8", {
    headers: { "X-Resume-Life-Workspace-Binding": destination.searchParams.get("mcpWorkspaceBinding")! },
  }), { params: Promise.resolve({ id: "8" }) });
  expect((await read()).status).toBe(200);
  const unrelated = new URL(link); unrelated.searchParams.set("target", "/resumes/9");
  expect((await GET(new Request(unrelated))).status).toBe(404);
  db.exec("DELETE FROM resumes WHERE id=8");
  expect((await navigate()).status).toBe(404);
  db.exec("INSERT INTO runtime_state(id,data_generation) VALUES(1,'restored'); INSERT INTO resumes(id,title,created_at,updated_at) VALUES(8,'different resume','','')");
  // The redirect already succeeded before this restore. The later data read
  // must still reject the binding instead of exposing the replacement record.
  const staleRead = await read();
  expect(staleRead.status).toBe(409);
  expect(await staleRead.text()).not.toContain("different resume");
  const stale = await navigate();
  expect(stale.status).toBe(409);
  expect(stale.headers.get("location")).toBeNull();
  expect(await stale.json()).toMatchObject({ code: "CONFLICT" });
  const current = await (await GET(get())).json();
  const scoped = await GET(new Request(link, { headers: { "X-Resume-Life-Workspace-Binding": current.binding } }));
  expect(scoped.status).toBe(409);
  expect(await scoped.json()).toMatchObject({ code: "WORKSPACE_BINDING_CONFLICT" });
  // Even a later job with the same ID cannot revive a link from an old document.
  db.prepare("UPDATE mcp_jobs SET generation='restored' WHERE job_id=?").run(id);
  expect((await navigate()).status).toBe(409);
});

it("finds a stale running job behind more than 100 already interrupted jobs", async () => {
  const oldest = "f".repeat(64); seed(oldest, "running", null);
  db.prepare("UPDATE mcp_jobs SET lease_expires_at='2000-01-01' WHERE job_id=?").run(oldest);
  for (let i = 0; i < 105; i++) seed(i.toString(16).padStart(64, "0"), "interrupted", null);
  const { GET } = await import("./route");
  let cursor = "", found = false;
  do {
    const page = await (await GET(get(`?status=interrupted&limit=50${cursor ? `&cursor=${cursor}` : ""}`))).json();
    found ||= page.items.some((row: { jobId: string }) => row.jobId === oldest); cursor = page.nextCursor;
  } while (cursor);
  expect(found).toBe(true);
});

it("projects only exact SQL matches for cancelled and invalidated jobs", async () => {
  const cancelled = "a".repeat(64), invalidated = "b".repeat(64);
  seed(cancelled, "cancelled", null);
  seed(invalidated, "running", null, "previous-generation");
  for (let i = 0; i < 150; i++) seed(i.toString(16).padStart(64, "0"), "running", null);
  const metadata = vi.spyOn(await import("@/lib/mcp-jobs"), "getMcpJobMetadata");
  const { GET } = await import("./route");
  for (const [status, id] of [["cancelled", cancelled], ["invalidated", invalidated]]) {
    metadata.mockClear();
    const page = await (await GET(get(`?status=${status}&limit=1`))).json();
    expect(page.items.map((job: { jobId: string }) => job.jobId)).toEqual([id]);
    expect(page.nextCursor).toBeNull();
    expect(metadata.mock.calls.map(([jobId]) => jobId)).toEqual([id]);
  }
});

it("seeks exact filtered pages in rowid order across multiple restores", async () => {
  const { GET } = await import("./route");
  const id = (i: number) => i.toString(16).padStart(64, "0");
  seed(id(1), "running", null);
  db.exec("INSERT INTO runtime_state VALUES(1,'second')");
  seed(id(2), "cancelled", null, "second");
  db.exec("UPDATE runtime_state SET data_generation='third'");
  seed(id(3), "cancelled", null, "third");
  seed(id(4), "succeeded", null, "initial");
  seed(id(5), "cancelled", null, "third");
  for (let i = 6; i < 206; i++) seed(id(i), "succeeded", null, "third");
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  vi.spyOn(db, "prepare").mockImplementation(sql => {
    if (sql.includes("1 AS eligible FROM mcp_jobs")) {
      const params = { before: 201, take: 2 };
      const plan = prepare("EXPLAIN QUERY PLAN " + sql).all(sql.includes(":generation") ? { ...params, generation: "third" } : params);
      plans.push(plan.map(row => row.detail).join(" "));
    }
    return prepare(sql);
  });
  for (const [status, expected] of [["invalidated", [4, 2, 1]], ["cancelled", [5, 3]]] as const) {
    let cursor: string | null = null;
    for (const wanted of expected) {
      const page = await (await GET(get(`?status=${status}&limit=1${cursor ? `&cursor=${cursor}` : ""}`))).json();
      expect(page.items.map((job: { jobId: string }) => job.jobId)).toEqual([id(wanted)]);
      expect(plans.at(-1)).toContain(`USING INDEX idx_mcp_jobs_${status}`);
      expect(plans.at(-1)).toContain("rowid<?");
      expect(plans.at(-1)).not.toContain("TEMP B-TREE");
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
  }
});

it("bounds dynamic job projections and advances past empty pages without losing or repeating matches", async () => {
  const id = (index: number) => index.toString(16).padStart(64, "0");
  // Two old live jobs, one live job in the middle and a recent stretch of dead workers.
  const live = [0, 1, 92];
  for (let i = 0; i < 235; i++) seed(id(i), "running", null);
  db.prepare("UPDATE mcp_jobs SET owner_pid=-1, lease_expires_at='2098-01-01' WHERE job_id NOT IN (?,?,?)")
    .run(...live.map(id));
  const metadata = vi.spyOn(await import("@/lib/mcp-jobs"), "getMcpJobMetadata");
  const { GET } = await import("./route");
  const found: string[] = [];
  let cursor: string | null = null, sawEmptyPage = false;
  do {
    metadata.mockClear();
    const page = await (await GET(get(`?status=running&limit=1${cursor ? `&cursor=${cursor}` : ""}`))).json();
    expect(metadata.mock.calls.length).toBeLessThanOrEqual(64);
    expect(page.items.length).toBeLessThanOrEqual(1);
    found.push(...page.items.map((job: { jobId: string }) => job.jobId));
    if (page.nextCursor) {
      expect(Number(page.nextCursor)).toBeLessThan(Number(cursor ?? Infinity));
      if (!page.items.length) sawEmptyPage = true;
      if (cursor === null) seed(id(236), "running", null);
    }
    cursor = page.nextCursor;
  } while (cursor);
  expect(sawEmptyPage).toBe(true);
  expect(found).toEqual(live.reverse().map(id));
});

it("never links a failed missing-source export to a subsequently created resume", async () => {
  const { startMcpJob, getMcpJob } = await import("@/lib/mcp-jobs");
  const { exportMcpResume } = await import("@/lib/mcp-resume-export");
  const { recoverJobResult } = await import("@/lib/mcp-job-recovery");
  const input = { source: { resumeId: 1 }, format: "markdown" as const, expectedRevision: "a".repeat(64), idempotencyKey: "missing-source-export" };
  const job = startMcpJob({ operation: "export_resume", payload: input, requiredTools: ["get_resume", "get_resume_export_context"], timeoutMs: 10_000 },
    signal => exportMcpResume(input, signal), recoverJobResult);
  await vi.waitFor(() => expect(getMcpJob(job.jobId, () => true, recoverJobResult)).toMatchObject({ status: "failed", errorCode: "NOT_FOUND" }));
  const { GET } = await import("./route");
  const detail = async () => (await GET(get(`?view=detail&jobId=${job.jobId}`))).json();
  expect((await detail()).records).toEqual([]);
  const { createResume } = await import("@/lib/resume-creation");
  expect(createResume({ title: "Unrelated later resume" }).id).toBe(1);
  expect((await detail()).records).toEqual([]);
});

it("records only existing source IDs and versions belonging to the selected resume", async () => {
  const id = "7".repeat(64); seed(id);
  db.exec(`INSERT INTO resumes(id,title,created_at,updated_at) VALUES(1,'one','',''),(2,'two','','');
    INSERT INTO resume_versions(id,resume_id,version,name,created_at,snapshot) VALUES(3,2,1,'foreign','','{}'),(4,1,1,'selected','','{}');
    INSERT INTO projects(id,name,created_at,updated_at) VALUES(5,'selected','','')`);
  const { rememberJobSources, jobRecordLinks } = await import("@/lib/mcp-job-record-links");
  rememberJobSources(id, "export_portfolio", { options: { resumeId: 1, versionId: 3, selectedProjects: [{ projectId: 5 }, { projectId: 6 }] } });
  expect(jobRecordLinks(id).map(row => row.href)).toEqual(["/knowledge/5", "/resumes/1"]);
  db.exec("INSERT INTO projects(id,name,created_at,updated_at) VALUES(6,'unrelated later project','','')");
  rememberJobSources(id, "export_resume", { source: { resumeId: 1, versionId: 4 } });
  db.exec("INSERT INTO resume_versions(id,resume_id,version,name,created_at,snapshot) VALUES(7,1,2,'newer','','{}')");
  expect(jobRecordLinks(id)).toContainEqual({ key: "version:4", label: "查看简历发布版 #4", href: "/resumes/1/versions?version=4" });
  expect(jobRecordLinks(id).map(row => row.label)).toEqual(["查看项目 #5", "查看简历 #1", "查看简历发布版 #4"]);
  const { GET } = await import("./route");
  const detail = await (await GET(get(`?view=detail&jobId=${id}`))).json();
  for (const record of detail.records as { href: string }[]) {
    const link = new URL(record.href, url);
    const expected = new URL(link.searchParams.get("target")!, url);
    expected.searchParams.set("mcpWorkspaceBinding", detail.binding);
    const keyed = await GET(new Request(link));
    expect(keyed.status).toBe(303);
    expect(keyed.headers.get("location")).toBe(expected.pathname + expected.search);
    link.searchParams.set("record", "material:5");
    expect((await GET(new Request(link))).status).toBe(404);
    link.searchParams.delete("record");
    expect((await GET(new Request(link))).headers.get("location")).toBe(expected.pathname + expected.search);
  }
});

it("previews the committed cache while a writer holds uncommitted changes", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { GET, POST } = await import("./route");
  const id = "a".repeat(64);
  seed(id);
  const sql = "UPDATE mcp_jobs SET updated_at='2000-01-01' WHERE job_id=?";
  const before = await (await GET(get("?view=cache"))).json();
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  db.exec("PRAGMA busy_timeout=1");
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare(sql).run(id);
    const response = await GET(get("?view=cache"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(before);
    writer.exec("COMMIT");
  } finally {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    writer.close();
  }
  const after = await (await GET(get("?view=cache"))).json();
  expect(after.candidates).toEqual([expect.objectContaining({ kind: "job", id })]);
  expect((await POST(post({ action: "cleanup", previewToken: before.previewToken }))).status).toBe(409);
  const cleanup = await POST(post({ action: "cleanup", previewToken: after.previewToken }));
  expect(await cleanup.json()).toMatchObject({ removedEntries: 1 });
});

it("cleans only the reviewed expired cache and refuses changed preview tokens", async () => {
  seed("a".repeat(64)); db.exec("UPDATE mcp_jobs SET updated_at='2000-01-01'");
  const { GET, POST } = await import("./route");
  const old = await (await GET(get("?view=cache"))).json(); expect(old.candidates).toHaveLength(1);
  seed("b".repeat(64));
  expect((await POST(post({ action: "cleanup", previewToken: old.previewToken }))).status).toBe(409);
  const current = await (await GET(get("?view=cache"))).json();
  expect((await (await POST(post({ action: "cleanup", previewToken: current.previewToken }))).json()).removedEntries).toBe(1);
  expect(db.prepare("SELECT status,result_json FROM mcp_jobs WHERE job_id=?").get("a".repeat(64))).toEqual({ status: "succeeded", result_json: null });
});

it("requires local authenticated access and validates origin, pagination and bounded mutations", async () => {
  const { GET, POST } = await import("./route");
  for (const query of ["?view=wrong", "?status=wrong", "?limit=bad", "?cursor=-1", "?view=detail&jobId=../file"]) expect((await GET(get(query))).status).toBe(400);
  expect((await POST(post({ action: "cancel", jobId: "a".repeat(64), extra: 1 }))).status).toBe(400);
  expect((await POST(post({ junk: "a".repeat(1100) }))).status).toBe(413);
  expect((await POST(post({}, { "content-type": "text/plain" }))).status).toBe(415);
  expect((await GET(new Request(url, { headers: { origin: "https://evil.invalid" } }))).status).toBe(403);
  expect((await POST(post({}, { origin: "https://evil.invalid" }))).status).toBe(403);
  vi.stubEnv("NODE_ENV", "production"); expect((await GET(get())).status).toBe(401); expect((await POST(post({}))).status).toBe(401);
});
