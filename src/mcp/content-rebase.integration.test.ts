import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { McpServer } from "@modelcontextprotocol/server";
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bindInputs, readContext } from "../../examples/mcp/helpers.mjs";

// The assertions intentionally inspect decoded MCP JSON contracts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Bag = Record<string, any>;
const prefix = "resume-life-content-rebase-";
let directory: string, db: DatabaseSync, client: Client, server: McpServer, materialId: number;
async function connect(allowlist: Set<string> | null = null) {
  await client?.close(); await server?.close();
  server = (await import("./server")).createResumeLifeMcpServer({ allowlist, writeEnabled: true, llmEnabled: false, timeoutMs: 60_000 });
  client = new Client({ name: "content-rebase-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await client.connect(a);
}
async function ok(name: string, args: Bag = {}): Promise<Bag> {
  const r = await client.callTool({ name, arguments: args });
  expect(r.isError, JSON.stringify(r.structuredContent ?? r.content)).not.toBe(true);
  return (r.structuredContent as { data: Bag }).data;
}
async function fails(name: string, args: Bag, code: string) {
  const r = await client.callTool({ name, arguments: args });
  expect(r.structuredContent).toMatchObject({ ok: false, error: { code } });
}
async function full(name: string, args: Bag) {
  let page = await ok(name, args), text = page.text;
  const revision = page.revision, previewToken = page.previewToken;
  while (page.nextOffset !== null) {
    const next = { offset: page.nextOffset, length: 1801, expectedRevision: revision };
    page = await ok(name, { ...args, ...(name === "get_project_material_context" ? next : { page: next }) }); text += page.text;
  }
  expect(text.length).toBe(page.totalLength);
  return { revision, previewToken, value: JSON.parse(text) as Bag };
}
async function materialBase() {
  const source = await full("get_project_material_context", { projectId: 1, materialId });
  return (await full("preview_project_material_rebase", { mode: "capture", projectId: 1, materialId, expectedRevision: source.revision })).value;
}
async function introBase(kind = "30s") {
  const source = (await import("@/lib/intro-store")).loadIntroRecord(1)!;
  return (await full("preview_intro_rebase", { mode: "capture", introId: 1, kind, expectedRevision: source.versions.find(v => v.kind === kind)!.revision })).value;
}
function materialInput(base: Bag, proposed: Bag) { return { mode: "rebase", projectId: 1, materialId, baseToken: base.baseToken, proposed }; }
function introInput(base: Bag, sentences: Bag[]) { return { mode: "rebase", introId: 1, kind: "30s", baseToken: base.baseToken, proposed: { sentences } }; }
async function editMaterial(fields: Bag) {
  const { loadProjectMaterial, updateProjectMaterial } = await import("@/lib/project-materials");
  const before = loadProjectMaterial(1, materialId)!;
  expect(updateProjectMaterial(1, materialId, { ...before, ...fields, expectedRevision: before.revision }).status).toBe("ok");
}
async function editIntro(texts: string[], comments?: string[]) {
  const previous = (await import("@/lib/intro-store")).loadIntroRecord(1)!.versions.find(v => v.kind === "30s")!;
  if (comments) {
    expect((await import("@/lib/intro-versions")).saveIntroVersion(1, "30s", previous.revision,
      texts.map((text, i) => ({ text, comment: comments[i]! }))).status).toBe(200);
  } else {
    const input = { introId: 1, kind: "30s", expectedRevision: previous.revision, texts };
    const preview = await ok("preview_intro_edit", input);
    await ok("save_intro_edit", { ...input, previewToken: preview.previewToken, idempotencyKey: "web-edit-" + previous.revision });
  }
}
async function savePrepared(r: Bag, key = "content-rebase-save") {
  expect(r.prepared).not.toBeNull();
  if (r.prepared.tool === "preview_project_material_edit") {
    const flow = (await import("./runtime-workflow-catalog")).MCP_RUNTIME_WORKFLOWS.find(f => f.id === "material-conflict-resolution")!;
    const step = flow.steps[4]!;
    expect(bindInputs(step.inputs, { projectId: 1, materialId, resolved: r }, step.optionalInputs)).toEqual(r.prepared.arguments);
  }
  const preview = r.prepared.tool === "preview_intro_edit" ? await ok(r.prepared.tool, r.prepared.arguments) : await full(r.prepared.tool, r.prepared.arguments);
  const args = { ...r.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: key };
  const tool = r.prepared.tool.replace(/^preview_/, "save_");
  await ok(tool, args); await ok(tool, args); return args;
}
const readSentences = () => JSON.parse(String(db.prepare("SELECT sentences FROM intro_versions WHERE intro_id=1 AND kind='30s'").get()!.sentences)) as { text: string; comment: string }[];
beforeEach(async () => {
  vi.resetModules(); directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("@/lib/db")).getDb();
  db.exec(`INSERT INTO projects(id,name,created_at,updated_at) VALUES(1,'project','','');
    INSERT INTO resumes(id,title,created_at,updated_at) VALUES(1,'resume','','');
    INSERT INTO intros(id,resume_id,created_at) VALUES(1,1,'');
    INSERT INTO intro_versions(intro_id,kind,sentences,updated_at) VALUES
    (1,'30s','[{"text":"A","comment":"comment A"},{"text":"B","comment":"comment B"},{"text":"C","comment":"comment C"}]',''),
    (1,'2min','[{"text":"long","comment":"long comment"}]','')`);
  const content = "base content";
  materialId = (await import("@/lib/project-materials")).createProjectMaterial(1, { title: "base title", content, filename: "source.docx", source: "file",
    tableProvenance: { version: 1, format: "docx", offsetUnit: "utf16", textSha256: createHash("sha256").update(content).digest("hex"), markers: [] } })!;
  await connect();
});
afterEach(async () => {
  await client?.close(); await server?.close(); db?.close(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs();
  const resolved = path.resolve(directory);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith(prefix)) throw new Error("unsafe cleanup");
  fs.rmSync(resolved, { recursive: true, force: true });
});

it("discovers both read-only tools and registers strict schemas and source permissions", async () => {
  const list = await client.listTools();
  for (const name of ["preview_project_material_rebase", "preview_intro_rebase"]) {
    const tool = list.tools.find(t => t.name === name)!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.outputSchema).toBeDefined();
  }
  const base = await introBase(), input = introInput(base, base.original.sentences);
  await connect(new Set(["preview_intro_rebase"]));
  await fails("preview_intro_rebase", input, "FORBIDDEN");
  await connect(new Set(["preview_project_material_rebase", "get_project"]));
  await fails("preview_project_material_rebase", { mode: "capture", projectId: 1, materialId, expectedRevision: "0".repeat(64) }, "FORBIDDEN");
});

it("automatically merges independent material fields and retains current provenance, summary and history", async () => {
  const base = await materialBase();
  await editMaterial({ filename: "corrected.docx" });
  const history = db.prepare("SELECT * FROM project_summary_history").all(), summary = db.prepare("SELECT summary FROM projects").get();
  const r = (await full("preview_project_material_rebase", materialInput(base, { title: "agent title" }))).value;
  expect(r).toMatchObject({ unresolved: 0, blockers: [], prepared: { arguments: { title: "agent title" } } });
  expect(Object.keys(r.prepared.arguments).sort()).toEqual(["expectedRevision", "materialId", "projectId", "title"]);
  expect(db.prepare("SELECT title FROM project_materials").get()!.title).toBe("base title");
  await savePrepared(r);
  const saved = (await import("@/lib/project-materials")).loadProjectMaterial(1, materialId)!;
  expect(saved).toMatchObject({ title: "agent title", filename: "corrected.docx", source: "file", tableProvenance: base.original.metadata.tableProvenance });
  expect(db.prepare("SELECT * FROM project_summary_history").all()).toEqual(history); expect(db.prepare("SELECT summary FROM projects").get()).toEqual(summary);
});

it.each(["title", "content", "filename"])("rejects incomplete Unicode in material %s before preview or save", async (field) => {
  const base = await materialBase();
  const original = db.prepare("SELECT * FROM project_materials WHERE id=?").get(materialId);
  const { previewProjectMaterialEdit, saveProjectMaterialEdit } = await import("@/lib/mcp-project-materials");
  const { revision } = await full("get_project_material_context", { projectId: 1, materialId });
  for (const value of ["before\ud800after", "before\udc00after"]) {
    const proposed = { [field]: value };
    const edit = { projectId: 1, materialId, expectedRevision: revision, ...proposed };
    await fails("preview_project_material_rebase", materialInput(base, proposed), "INVALID_ARGUMENT");
    await fails("preview_project_material_edit", edit, "INVALID_ARGUMENT");
    const save = { ...edit, previewToken: "0".repeat(64), idempotencyKey: "invalid-unicode-" + field };
    await fails("save_project_material_edit", save, "INVALID_ARGUMENT");
    expect(() => previewProjectMaterialEdit(edit, {})).toThrow("完整的 Unicode");
    expect(() => saveProjectMaterialEdit(save)).toThrow("完整的 Unicode");
  }
  expect(db.prepare("SELECT * FROM project_materials WHERE id=?").get(materialId)).toEqual(original);
  expect(db.prepare("SELECT count(*) n FROM mcp_creation_receipts WHERE tool='save_project_material_edit'").get()!.n).toBe(0);
});

it("round trips complete Unicode and embedded NUL in material edits", async () => {
  const base = await materialBase(), proposed = { title: "材料 😀\u0000标题", content: "正文 🧪\u0000内容", filename: "来源 📄\u0000文件" };
  const result = (await full("preview_project_material_rebase", materialInput(base, proposed))).value;
  expect(result).toMatchObject({ unresolved: 0, blockers: [] });
  await savePrepared(result, "complete-unicode-roundtrip");
  expect(db.prepare("SELECT title,content,filename FROM project_materials WHERE id=?").get(materialId)).toEqual(proposed);
});

it.each(["cancel", "timeout", "commit", "outer-rollback"] as const)("retries material capture immediately after %s rolls back its receipt", async failure => {
  const { previewProjectMaterialRebase } = await import("@/lib/mcp-rebase-content");
  const { inTransaction } = await import("@/lib/db");
  const { withOperationGuard, withOperationLimits, OperationTimeoutError } = await import("@/lib/operation-deadline");
  const source = await ok("get_project_material_context", { projectId: 1, materialId });
  const input = { mode: "capture" as const, projectId: 1, materialId, expectedRevision: source.revision, choices: [] };
  const reason = failure === "timeout" ? new OperationTimeoutError() : new Error(`injected ${failure}`);
  const capture = () => previewProjectMaterialRebase(input);
  const retained = () => db.prepare("SELECT request_key FROM mcp_operation_results WHERE tool='rebase-base:project-material'").get();
  if (failure === "outer-rollback") {
    expect(() => inTransaction(() => { capture(); expect(retained()).toBeDefined(); throw reason; })).toThrow(reason);
  } else if (failure === "commit") {
    const execute = db.exec.bind(db);
    const commit = vi.spyOn(db, "exec").mockImplementation(sql => {
      if (sql === "COMMIT") throw reason;
      return execute(sql);
    });
    try { expect(capture).toThrow(reason); } finally { commit.mockRestore(); }
  } else {
    const controller = new AbortController();
    expect(() => withOperationLimits({ signal: controller.signal }, () => withOperationGuard(() => {
      if (!retained()) return;
      if (failure === "timeout") throw reason;
      controller.abort(reason);
      controller.signal.throwIfAborted();
    }, capture))).toThrow(reason);
  }
  expect(retained()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM mcp_creation_receipts WHERE tool='rebase-base:project-material'").get()).toBeUndefined();
  const retried = JSON.parse(capture().text);
  expect(retried).toMatchObject({ mode: "capture", original: { title: "base title", content: "base content" } });
  expect(retained()?.request_key).toBe(retried.baseToken);
  expect((await full("preview_project_material_rebase", input)).value).toEqual(retried);
});

it("invalidates cached capture pages when another writer commits before the report is cached", async () => {
  const { previewProjectMaterialRebase } = await import("@/lib/mcp-rebase-content");
  const { DatabaseSync } = await import("node:sqlite");
  const source = await ok("get_project_material_context", { projectId: 1, materialId });
  const input = { mode: "capture" as const, projectId: 1, materialId, expectedRevision: source.revision, choices: [] };
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  const execute = db.exec.bind(db);
  const commit = vi.spyOn(db, "exec").mockImplementation(sql => {
    const result = execute(sql);
    if (sql === "COMMIT") writer.prepare("UPDATE project_materials SET title='concurrent title' WHERE id=?").run(materialId);
    return result;
  });
  let first;
  try { first = previewProjectMaterialRebase({ ...input, page: { length: 10 } }); }
  finally { commit.mockRestore(); writer.close(); }
  expect(first.nextOffset).not.toBeNull();
  expect(() => previewProjectMaterialRebase({ ...input, page: { offset: first.nextOffset!, expectedRevision: first.revision } }))
    .toThrow("项目材料或来源已变化");
});

it("reuses the project material comparison across all continuation pages", async () => {
  const materials = await import("@/lib/project-materials");
  await editMaterial({ content: "target body\n".repeat(1000) });
  for (let index = 0; index < 24; index++) {
    materials.createProjectMaterial(1, { title: `source ${index}`, content: "source".repeat(10000), source: "paste", filename: "" });
  }
  const source = await ok("get_project_material_context", { projectId: 1, materialId });
  const base = (await full("preview_project_material_rebase", { mode: "capture", projectId: 1, materialId, expectedRevision: source.revision })).value;
  using reads = vi.spyOn(materials, "iterateProjectMaterialSources");
  const input = materialInput(base, { title: "renamed" });
  let page = await ok("preview_project_material_rebase", input), pages = 1, text = page.text;
  while (page.nextOffset !== null) {
    page = await ok("preview_project_material_rebase", { ...input, page: { offset: page.nextOffset, expectedRevision: page.revision } });
    pages++;
    text += page.text;
  }
  expect(pages).toBeGreaterThan(1);
  expect(reads).toHaveBeenCalledTimes(1);
  const comparison = JSON.parse(text);
  expect(comparison).toMatchObject({ blockers: [], safeBlockers: [], prepared: { arguments: { title: "renamed" } } });
  expect(comparison.safeProposal).toEqual(comparison.prepared.arguments);
  await savePrepared(comparison, "large-project-rebase");
  expect(materials.loadProjectMaterial(1, materialId)?.title).toBe("renamed");
});

it("reads material revisions, cold comparisons and edit previews while another connection is writing", async () => {
  const original = await materialBase();
  // Invalidate the report cache without changing the captured material.
  db.exec("INSERT INTO projects(name,created_at,updated_at) VALUES('unrelated','','')");
  const { DatabaseSync } = await import("node:sqlite");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("UPDATE project_materials SET content='pending content' WHERE id=?").run(materialId);
    writer.prepare("DELETE FROM project_material_table_provenance WHERE material_id=?").run(materialId);
    const revision = await full("get_project_material_context", { projectId: 1, materialId, revisionOnly: true });
    expect(revision.value.sourceRevision).toBe(original.sourceRevision);
    const replay = await full("preview_project_material_rebase", { mode: "capture", projectId: 1, materialId,
      expectedRevision: original.sourceRevision });
    expect(replay.value).toEqual(original);
    const comparison = await full("preview_project_material_rebase", materialInput(original, { title: "renamed" }));
    expect(comparison.value.current.content).toBe("base content");
    const preview = await full("preview_project_material_edit", comparison.value.prepared.arguments);
    expect(preview.value.after).toMatchObject({ title: "renamed", content: "base content" });
    writer.exec("COMMIT");
    await fails("save_project_material_edit", { ...comparison.value.prepared.arguments, previewToken: preview.previewToken,
      idempotencyKey: "material-after-concurrent-edit" }, "CONFLICT");
  } finally {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    writer.close();
  }
});

it("can compare and preview an intro from its last committed version during a concurrent edit", async () => {
  const original = await introBase();
  const { DatabaseSync } = await import("node:sqlite");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("UPDATE intro_versions SET sentences=? WHERE kind='30s'").run(JSON.stringify([{ text: "pending", comment: "" }]));
    const replay = await full("preview_intro_rebase", { mode: "capture", introId: 1, kind: "30s", expectedRevision: original.sourceRevision });
    expect(replay.value).toEqual(original);
    const proposed = [{ ...original.original.sentences[0], text: "new first sentence" }, ...original.original.sentences.slice(1)];
    const comparison = await full("preview_intro_rebase", introInput(original, proposed));
    expect(comparison.value.currentRevision).toBe(original.sourceRevision);
    const preview = await ok("preview_intro_edit", comparison.value.prepared.arguments);
    expect(preview.changes).toMatchObject([{ before: "A", after: "new first sentence" }]);
    writer.exec("COMMIT");
    await fails("save_intro_edit", { ...comparison.value.prepared.arguments, previewToken: preview.previewToken,
      idempotencyKey: "intro-after-concurrent-edit" }, "CONFLICT");
  } finally {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    writer.close();
  }
});

it("keeps material data and its revision in the same snapshot when the generation advances during the read", async () => {
  const { getProjectMaterialContext } = await import("@/lib/mcp-project-materials");
  const materials = await import("@/lib/project-materials");
  const before = getProjectMaterialContext(1, materialId, {});
  const { DatabaseSync } = await import("node:sqlite");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  const iterate = materials.iterateProjectMaterialSources;
  try {
    using intercept = vi.spyOn(materials, "iterateProjectMaterialSources").mockImplementationOnce((id, reader) => {
      writer.exec("BEGIN IMMEDIATE");
      writer.prepare("UPDATE project_materials SET title='committed elsewhere' WHERE id=?").run(materialId);
      writer.exec("INSERT OR REPLACE INTO runtime_state(id,data_generation) VALUES(1,'new-test-generation')");
      writer.exec("COMMIT");
      return iterate(id, reader);
    });
    expect(getProjectMaterialContext(1, materialId, {})).toEqual(before);
    expect(intercept).toHaveBeenCalledOnce();
    expect(getProjectMaterialContext(1, materialId, {}).revision).not.toBe(before.revision);
  } finally { writer.close(); }
});

it("uses a caller's uncommitted edits for material previews and discards them on rollback", async () => {
  const { inTransaction } = await import("@/lib/db");
  const { getProjectMaterialContext, previewProjectMaterialEdit } = await import("@/lib/mcp-project-materials");
  const { previewProjectMaterialRebase } = await import("@/lib/mcp-rebase-content");
  const base = await materialBase();
  const comparison = { mode: "rebase" as const, projectId: 1, materialId, baseToken: String(base.baseToken),
    proposed: { title: "renamed" }, choices: [] };
  const before = previewProjectMaterialRebase(comparison);
  expect(() => inTransaction(() => {
    db.prepare("UPDATE project_materials SET filename='pending.docx' WHERE id=?").run(materialId);
    const context = getProjectMaterialContext(1, materialId, {});
    expect(context.revision).not.toBe(base.sourceRevision);
    const report = JSON.parse(previewProjectMaterialRebase(comparison).text);
    expect(report.current).toMatchObject({ filename: "pending.docx" });
    const preview = JSON.parse(previewProjectMaterialEdit(report.prepared.arguments, {}).text);
    expect(preview.before).toMatchObject({ filename: "pending.docx" });
    throw new Error("rollback material preview");
  })).toThrow("rollback material preview");
  expect(previewProjectMaterialRebase(comparison)).toEqual(before);
});

it("reads cached capture and comparison pages while another connection holds the writer lock", async () => {
  await editMaterial({ content: "large body\n".repeat(2000) });
  const source = await ok("get_project_material_context", { projectId: 1, materialId });
  const capture = { mode: "capture" as const, projectId: 1, materialId, expectedRevision: source.revision, choices: [] };
  const { previewProjectMaterialRebase } = await import("@/lib/mcp-rebase-content");
  const captured = previewProjectMaterialRebase(capture);
  const base = (await full("preview_project_material_rebase", capture)).value;
  const input = { ...materialInput(base, { title: "renamed" }), mode: "rebase" as const, projectId: 1, materialId, choices: [] };
  const first = previewProjectMaterialRebase(input);
  const { DatabaseSync } = await import("node:sqlite");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    writer.exec("BEGIN IMMEDIATE");
    for (const [args, page] of [[capture, captured], [input, first]] as const) {
      expect(previewProjectMaterialRebase({ ...args, page: { offset: page.nextOffset!, expectedRevision: page.revision } })).toMatchObject({ revision: page.revision });
    }
  } finally { writer.exec("ROLLBACK"); writer.close(); }
});

// Building 10,000 provenance markers and reading 100+ pages exceeds the default 5s on CI.
it("pages a large cached material report without reloading or serializing its full bodies", async () => {
  const source = "[表格]\n[表格结束]\n".repeat(5000);
  const tableProvenance = { version: 1 as const, format: "docx" as const, offsetUnit: "utf16" as const,
    textSha256: createHash("sha256").update(source).digest("hex"),
    markers: [...source.matchAll(/\[表格\]|\[表格结束\]/g)].map(match => ({ start: match.index, end: match.index + match[0].length })) };
  (await import("@/lib/project-materials")).createProjectMaterial(1, {
    title: "unrelated tables", content: source, filename: "tables.docx", source: "file", tableProvenance,
  });
  const content = "x".repeat(195_000);
  await editMaterial({ content });
  const base = await materialBase();
  const input = materialInput(base, { title: "renamed" });
  let page = await ok("preview_project_material_rebase", input), text = page.text, pages = 1;
  const state = await import("@/lib/mcp-state");
  using reads = vi.spyOn(state, "readMcpOperationResult");
  const stringify = JSON.stringify;
  let largeSerializations = 0;
  using serializations = vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
    const result = stringify(...args);
    if (result && result.length > 195_000) largeSerializations++;
    return result;
  });
  while (page.nextOffset !== null) {
    page = await ok("preview_project_material_rebase", { ...input, page: { offset: page.nextOffset, expectedRevision: page.revision } });
    text += page.text;
    pages++;
  }
  expect(pages).toBeGreaterThan(100);
  expect(reads).not.toHaveBeenCalled();
  expect(serializations).toHaveBeenCalled();
  expect(largeSerializations).toBe(0);
  expect(JSON.parse(text)).toMatchObject({ original: { content }, proposed: { content, title: "renamed" }, blockers: [] });
}, 30_000);

it.each(["insert", "update", "delete"])("invalidates cached material pages after a provenance %s from another connection", async change => {
  const provenance = String(db.prepare("SELECT provenance FROM project_material_table_provenance WHERE material_id=?").get(materialId)!.provenance);
  if (change === "insert") db.prepare("DELETE FROM project_material_table_provenance WHERE material_id=?").run(materialId);
  const base = await materialBase(), input = materialInput(base, { title: "mine" });
  const first = await ok("preview_project_material_rebase", { ...input, page: { length: 10 } });
  const { DatabaseSync } = await import("node:sqlite");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    if (change === "insert") writer.prepare("INSERT INTO project_material_table_provenance VALUES (?,?)").run(materialId, provenance);
    else if (change === "update") writer.prepare("UPDATE project_material_table_provenance SET provenance=? WHERE material_id=?").run(provenance + " ", materialId);
    else writer.prepare("DELETE FROM project_material_table_provenance WHERE material_id=?").run(materialId);
  } finally { writer.close(); }
  const next = { ...input, page: { offset: first.nextOffset, expectedRevision: first.revision } };
  // Whitespace-only source changes invalidate the cache but preserve the decoded report.
  if (change === "update") {
    using reads = vi.spyOn(await import("@/lib/mcp-state"), "readMcpOperationResult");
    expect(await ok("preview_project_material_rebase", next)).toMatchObject({ revision: first.revision });
    expect(reads).toHaveBeenCalled();
  } else await fails("preview_project_material_rebase", next, "CONFLICT");
});

it("expires cached material pages at the durable base deadline within the memory cache window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const base = await materialBase();
  const scope = "rebase-base:project-material";
  const retained = db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE scope=? AND cache_key=?").get(scope, base.baseToken)!;
  const createdAt = new Date(Date.now() - Number(retained.ttl_hours) * 3_600_000 + 1_000).toISOString();
  db.prepare("UPDATE mcp_creation_receipts SET created_at=? WHERE tool=? AND request_key=?").run(createdAt, scope, base.baseToken);
  const input = materialInput(base, { title: "renamed" });
  const first = await ok("preview_project_material_rebase", { ...input, page: { length: 10 } });
  vi.setSystemTime(Date.now() + 1_001);
  await fails("preview_project_material_rebase", { ...input, page: { offset: first.nextOffset, expectedRevision: first.revision } }, "NOT_FOUND");
});

it("rejects cached material pages once their retained base body is reclaimed", async () => {
  const base = await materialBase(), input = materialInput(base, { title: "renamed" });
  const first = await ok("preview_project_material_rebase", { ...input, page: { length: 10 } });
  db.prepare("DELETE FROM mcp_operation_results WHERE tool='rebase-base:project-material' AND request_key=?").run(base.baseToken);
  await fails("preview_project_material_rebase", { ...input, page: { offset: first.nextOffset, expectedRevision: first.revision } }, "NOT_FOUND");
});

it("invalidates cached material comparisons after external edits, provenance changes, or base expiry", async () => {
  const base = await materialBase(), input = materialInput(base, { title: "mine" });
  const first = await ok("preview_project_material_rebase", { ...input, page: { length: 10 } });
  const next = { ...input, page: { offset: first.nextOffset, expectedRevision: first.revision } };
  const { DatabaseSync } = await import("node:sqlite");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try { writer.prepare("UPDATE project_materials SET filename='other.txt' WHERE id=?").run(materialId); }
  finally { writer.close(); }
  await fails("preview_project_material_rebase", next, "CONFLICT");
  const fresh = await ok("preview_project_material_rebase", { ...input, page: { length: 10 } });
  db.prepare("DELETE FROM project_material_table_provenance WHERE material_id=?").run(materialId);
  await fails("preview_project_material_rebase", { ...input, page: { offset: fresh.nextOffset, expectedRevision: fresh.revision } }, "CONFLICT");
  await full("preview_project_material_rebase", input);
  db.prepare("UPDATE mcp_creation_receipts SET created_at='2000-01-01T00:00:00.000Z' WHERE tool='rebase-base:project-material' AND request_key=?").run(base.baseToken);
  await fails("preview_project_material_rebase", input, "NOT_FOUND");
});

it("runs the material catalog with compact revisions when project context exceeds the client limit", async () => {
  const materials = await import("@/lib/project-materials");
  for (let index = 0; index < 48; index++) {
    materials.createProjectMaterial(1, { title: `source ${index}`, content: "x".repeat(190000), source: "paste", filename: "" });
  }
  const legacy = await ok("get_project_material_context", { projectId: 1, materialId });
  expect(legacy.totalLength).toBeGreaterThan(8 * 1024 * 1024);
  const flow = (await import("./runtime-workflow-catalog")).MCP_RUNTIME_WORKFLOWS.find(f => f.id === "material-conflict-resolution")!;
  const variables: Bag = { projectId: 1, materialId, proposed: { title: "renamed" }, choices: [], persisted: { saveKey: "compact-material-save" } };
  const contextStep = flow.steps[0]!;
  variables.basis = await readContext(ok, contextStep.tool, bindInputs(contextStep.inputs, variables));
  expect(variables.basis.value).toEqual({ sourceRevision: legacy.revision });
  expect(JSON.stringify(variables.basis).length).toBeLessThan(256);
  for (const [index, output] of [[1, "base"], [2, "comparison"], [3, "resolved"]] as const) {
    const step = flow.steps[index]!;
    variables[output] = (await readContext(ok, step.tool, bindInputs(step.inputs, variables), true)).value;
  }
  expect(variables.base.original).toMatchObject({ title: "base title", content: "base content", filename: "source.docx" });
  expect(variables.resolved).toMatchObject({ unresolved: 0, prepared: { arguments: { title: "renamed" } } });
  await savePrepared(variables.resolved, variables.persisted.saveKey);
  expect(materials.loadProjectMaterial(1, materialId)?.title).toBe("renamed");
});

it("invalidates compact material revisions and continuations when another project material changes", async () => {
  const input = { projectId: 1, materialId, revisionOnly: true };
  const basis = await readContext(ok, "get_project_material_context", input);
  const first = await ok("get_project_material_context", { ...input, length: 12 });
  (await import("@/lib/project-materials")).createProjectMaterial(1, { title: "other", content: "other", source: "paste", filename: "" });
  await fails("get_project_material_context", { ...input, offset: first.nextOffset, expectedRevision: first.revision }, "CONFLICT");
  await fails("preview_project_material_rebase", { mode: "capture", projectId: 1, materialId, expectedRevision: basis.value.sourceRevision }, "CONFLICT");
  const fresh = await readContext(ok, "get_project_material_context", input);
  expect(fresh.value.sourceRevision).not.toBe(basis.value.sourceRevision);
  expect(fresh.value.sourceRevision).toBe((await ok("get_project_material_context", { projectId: 1, materialId })).revision);
});

it.each(["base", "proposed", "current"])("requires explicit same-field material choice: %s", async take => {
  const base = await materialBase(); await editMaterial({ title: "web title" });
  const input = materialInput(base, { title: "agent title", filename: "agent.docx" });
  const r = (await full("preview_project_material_rebase", input)).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null, safeProposal: { filename: "agent.docx" } });
  expect(Object.hasOwn(r.safeProposal, "title")).toBe(false);
  const choices = [{ path: ["title"], take }];
  await fails("preview_project_material_rebase", { ...input, choices }, "INVALID_ARGUMENT");
  const resolved = (await full("preview_project_material_rebase", { ...input, choices, expectedRevision: r.currentRevision })).value;
  await savePrepared(resolved);
  expect(db.prepare("SELECT title FROM project_materials").get()!.title).toBe(take === "base" ? "base title" : take === "proposed" ? "agent title" : "web title");
});

it("requires a prepared material proposal to bind the catalog preview and save", async () => {
  const base = await materialBase(); await editMaterial({ title: "web title" });
  const conflict = (await full("preview_project_material_rebase", materialInput(base, { title: "agent title", filename: "agent.docx" }))).value;
  expect(conflict).toMatchObject({ prepared: null, unresolved: 1 });
  const flow = (await import("./runtime-workflow-catalog")).MCP_RUNTIME_WORKFLOWS.find(f => f.id === "material-conflict-resolution")!;
  const variables = { projectId: 1, materialId, resolved: conflict, preview: { previewToken: "0".repeat(64) }, persisted: { saveKey: "test-material-save" } };
  for (const step of flow.steps.slice(4)) expect(() => bindInputs(step.inputs, variables, step.optionalInputs)).toThrow(/prepared/);
});

it("requires acknowledgement of changed trusted metadata, never allows provenance input, clears it only on body edit", async () => {
  const base = await materialBase(); await editMaterial({ content: "web body" });
  const input = materialInput(base, { title: "agent title" });
  const r = (await full("preview_project_material_rebase", input)).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null });
  expect(r.conflicts).toMatchObject([{ path: ["metadata"], reason: "metadata-changed-use-current" }]);
  await fails("preview_project_material_rebase", { ...input, expectedRevision: r.currentRevision, choices: [{ path: ["metadata"], take: "base" }] }, "INVALID_ARGUMENT");
  await fails("preview_project_material_rebase", { ...input, proposed: { title: "x", source: "paste" } }, "INVALID_ARGUMENT");
  await fails("preview_project_material_rebase", { ...input, proposed: { title: "x", tableProvenance: base.original.metadata.tableProvenance } }, "INVALID_ARGUMENT");
  const resolved = (await full("preview_project_material_rebase", { ...input, expectedRevision: r.currentRevision, choices: [{ path: ["metadata"], take: "current" }] })).value;
  await savePrepared(resolved);
  expect((await import("@/lib/project-materials")).loadProjectMaterial(1, materialId)).toMatchObject({ content: "web body", source: "file" });
  expect(db.prepare("SELECT * FROM project_material_table_provenance").all()).toHaveLength(0);
});

it("refuses source changes after material comparison, preview and during pagination", async () => {
  const base = await materialBase(), input = materialInput(base, { title: "mine" });
  const first = await ok("preview_project_material_rebase", { ...input, page: { length: 30 } });
  const r = (await full("preview_project_material_rebase", input)).value;
  const preview = await full(r.prepared.tool, r.prepared.arguments);
  // Another material changes the whole source context, not just the edited material.
  (await import("@/lib/project-materials")).createProjectMaterial(1, { title: "other", content: "other", source: "paste", filename: "" });
  await fails("preview_project_material_rebase", { ...input, expectedRevision: r.currentRevision }, "CONFLICT");
  await fails("preview_project_material_rebase", { ...input, page: { offset: first.nextOffset, expectedRevision: first.revision } }, "CONFLICT");
  await fails("save_project_material_edit", { ...r.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "stale-material-save" }, "CONFLICT");
});

it("preserves immutable repository evidence history while rebase edits current material and clears DOCX provenance", async () => {
  const { inTransaction } = await import("@/lib/db"), { upsertRepositoryEvidence } = await import("@/lib/repository-evidence-store");
  materialId = inTransaction(() => upsertRepositoryEvidence({ projectId: 1, root: directory, captureKey: "test-evidence", capturedAt: new Date().toISOString(),
    file: { locator: "repo/file.ts", content: "export const a = 1;", sha256: createHash("sha256").update("export const a = 1;").digest("hex"), truncated: false }, allowReplace: false }));
  const history = db.prepare("SELECT * FROM project_repository_evidence").all();
  const base = await materialBase(); await editMaterial({ filename: "reviewed/file.ts" });
  const r = (await full("preview_project_material_rebase", materialInput(base, { content: base.original.content + "\nmanual annotation" }))).value;
  await savePrepared(r);
  expect(db.prepare("SELECT * FROM project_repository_evidence").all()).toEqual(history);
  expect((await import("@/lib/project-materials")).loadProjectMaterial(1, materialId)).toMatchObject({ filename: "reviewed/file.ts", source: "file", content: base.original.content + "\nmanual annotation" });
});

it("recaptures independent sentence edits before saving and preserves current unedited feedback", async () => {
  const base = await introBase(), original = base.original.sentences as Bag[];
  const other = db.prepare("SELECT * FROM intro_versions WHERE kind='2min'").get();
  await editIntro(["A", "web B", "C"]);
  const r = (await full("preview_intro_rebase", introInput(base, original.map((s, i) => ({ ...s, text: i === 0 ? "agent A" : s.text }))))).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase();
  const updated = fresh.original.sentences.map((s: Bag, i: number) => ({ ...s, text: i === 0 ? "agent A" : s.text }));
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, updated))).value);
  expect(readSentences()).toEqual([{ text: "agent A", comment: "" }, { text: "web B", comment: "" }, { text: "C", comment: "comment C" }]);
  expect(db.prepare("SELECT * FROM intro_versions WHERE kind='2min'").get()).toEqual(other);
});

it.each(["base", "proposed", "current"])("requires explicit list choice after a sentence edit and preserves feedback only for current: %s", async take => {
  const base = await introBase(), proposed = base.original.sentences.map((s: Bag, i: number) => ({ ...s, text: i === 1 ? "agent B" : s.text }));
  await editIntro(["A", "web B", "C"], ["fresh A", "fresh B", "fresh C"]);
  const input = introInput(base, proposed), r = (await full("preview_intro_rebase", input)).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const choices = [{ path: r.conflicts[0].path, take }];
  await fails("preview_intro_rebase", { ...input, choices }, "INVALID_ARGUMENT");
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: r.currentRevision, choices })).value;
  await savePrepared(resolved);
  expect(readSentences()).toEqual([{ text: "A", comment: take === "current" ? "fresh A" : "" }, { text: take === "base" ? "B" : take === "proposed" ? "agent B" : "web B", comment: take === "current" ? "fresh B" : "" }, { text: "C", comment: take === "current" ? "fresh C" : "" }]);
});

it("recaptures before insert/delete/reorder to retain concurrent additions and their feedback", async () => {
  const base = await introBase(), [a, , c] = base.original.sentences;
  await editIntro(["A", "B", "C", "web D"]);
  const r = (await full("preview_intro_rebase", introInput(base, [c, { id: "new:insert", text: "agent E" }, a]))).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase(), [currentA, , currentC, currentD] = fresh.original.sentences;
  const updated = [currentC, currentD, { id: "new:insert", text: "agent E" }, currentA];
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, updated))).value);
  expect(readSentences().map(s => s.text)).toEqual(["C", "web D", "agent E", "A"]);
  expect(readSentences().filter(s => ["A", "C"].includes(s.text))).toEqual([{ text: "C", comment: "comment C" }, { text: "A", comment: "comment A" }]);
});

it.each([1, 2])("requires explicit current choice for identical concurrent additions without changing duplicate counts (%s)", async count => {
  const base = await introBase();
  const texts = ["A", "B", "C", ...Array<string>(count).fill("same addition")];
  await editIntro(texts, texts.map((_, i) => `current feedback ${i}`));
  const proposed = [...base.original.sentences, ...Array.from({ length: count }, (_, i) => ({ id: `new:added-${i}`, text: "same addition" }))];
  const input = introInput(base, proposed), r = (await full("preview_intro_rebase", input)).value;
  expect(r).toMatchObject({ unresolved: 1, blockers: [], prepared: null, conflicts: [{ path: ["sentences"] }] });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: r.currentRevision,
    choices: [{ path: ["sentences"], take: "current" }] })).value;
  expect(resolved.prepared.arguments).toMatchObject({ texts, sourceIndexes: texts.map((_, i) => i) });
  await savePrepared(resolved);
  expect(readSentences()).toEqual(texts.map((text, i) => ({ text, comment: `current feedback ${i}` })));
});

it.each([0, 1, 3])("requires explicit choice for different additions in the same sentence gap %s", async position => {
  const base = await introBase();
  const current = ["A", "B", "C"].toSpliced(position, 0, "I have six years of experience.");
  const proposed = base.original.sentences.toSpliced(position, 0, { id: "new:experience", text: "I have five years of experience." });
  await editIntro(current);
  const input = introInput(base, proposed), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  expect(readSentences().map(s => s.text)).toEqual(current);
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision,
    choices: [{ path: ["sentences"], take: "proposed" }] })).value;
  expect(resolved.unresolved).toBe(0);
  await savePrepared(resolved);
  expect(readSentences().map(s => s.text)).toEqual(proposed.map((s: Bag) => s.text));
});

it("recaptures to keep different new sentences in separate gaps", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["A", "web addition", "B", "C"]);
  const result = (await full("preview_intro_rebase", introInput(base, [a, b, { id: "new:agent", text: "agent addition" }, c]))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase(), [currentA, webAddition, currentB, currentC] = fresh.original.sentences;
  const updated = [currentA, webAddition, currentB, { id: "new:agent", text: "agent addition" }, currentC];
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, updated))).value);
  expect(readSentences().map(s => s.text)).toEqual(["A", "web addition", "B", "agent addition", "C"]);
});

it.each([
  { deleted: 0, position: 1 },
  { deleted: 1, position: 1 },
  { deleted: 1, position: 2 },
  { deleted: 2, position: 2 },
])("requires a list choice for overlapping additions after deleting anchor $deleted at gap $position", async ({ deleted, position }) => {
  const base = await introBase();
  const current = ["A", "B", "C"].toSpliced(position, 0, "I have six years of experience.");
  const proposed = (base.original.sentences as Bag[])
    .toSpliced(position, 0, { id: "new:experience", text: "I have five years of experience." })
    .filter(sentence => sentence.id !== `base:${deleted}`);
  await editIntro(current);
  const input = introInput(base, proposed);
  const result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }], safeProposal: { texts: current } });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision,
    choices: [{ path: ["sentences"], take: "proposed" }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(sentence => sentence.text)).toEqual(proposed.map(sentence => sentence.text));
});

it.each([1, 2])("recaptures before deleting a sentence beside matching additions at gap %s", async position => {
  const base = await introBase(), [a, , c] = base.original.sentences;
  const current = ["A", "B", "C"].toSpliced(position, 0, "shared addition");
  await editIntro(current, current.map(text => `feedback ${text}`));
  const result = (await full("preview_intro_rebase", introInput(base, [a, { id: "new:shared", text: "shared addition" }, c]))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase();
  const updated = fresh.original.sentences.filter((s: Bag) => s.text !== "B");
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, updated))).value);
  expect(readSentences()).toEqual(["A", "shared addition", "C"].map(text => ({ text, comment: `feedback ${text}` })));
});

it("rehydrates a truncated legacy sentence before returning a usable preview token", async () => {
  const original = "long legacy sentence ".repeat(700) + "original ending";
  db.prepare("UPDATE intro_versions SET sentences=? WHERE intro_id=1 AND kind='30s'")
    .run(JSON.stringify([{ text: original, comment: "" }]));
  const source = await ok("get_intro", { id: 1 });
  const input = { introId: 1, kind: "30s", expectedRevision: source.versions.find((v: Bag) => v.kind === "30s").revision, texts: ["New sentence."] };
  const bounded = await ok("preview_intro_edit", input);
  expect(bounded.changes[0]).toMatchObject({ truncated: true });
  expect(bounded.changes[0].before).not.toContain("original ending");
  const preview = await readContext(ok, "preview_intro_edit", input, true);
  expect(preview.value.changes).toEqual([{ line: 1, before: original, after: "New sentence." }]);
  await ok("save_intro_edit", { ...input, previewToken: preview.previewToken, idempotencyKey: "complete-legacy-preview" });
  expect(readSentences()).toEqual([{ text: "New sentence.", comment: "" }]);
});

it("can preview and save a title-only rebase of a material exceeding the MCP body limit", async () => {
  const content = "大".repeat(100_001);
  await editMaterial({ content });
  const base = await materialBase();
  await editMaterial({ filename: "current.txt" });
  const r = (await full("preview_project_material_rebase", materialInput(base, { title: "renamed" }))).value;
  expect(r).toMatchObject({ unresolved: 0, blockers: [] });
  expect(Object.hasOwn(r.prepared.arguments, "content")).toBe(false);
  await savePrepared(r);
  expect((await import("@/lib/project-materials")).loadProjectMaterial(1, materialId)).toMatchObject({ title: "renamed", content, filename: "current.txt" });
});

it("keeps material revisions and search cursors stable after a converged rebase save", async () => {
  const base = await materialBase();
  await editMaterial({ title: "same final title" });
  const input = materialInput(base, { title: "same final title" });
  const before = await full("get_project_material_context", { projectId: 1, materialId });
  const epochs = () => db.prepare("SELECT domain,revision FROM mcp_search_epochs ORDER BY domain").all();
  const previousEpochs = epochs();
  const r = (await full("preview_project_material_rebase", input)).value;
  expect(r).toMatchObject({ unresolved: 0, blockers: [], noChanges: true });
  await savePrepared(r, "converged-material-save");
  expect((await full("get_project_material_context", { projectId: 1, materialId })).revision).toBe(before.revision);
  expect(epochs()).toEqual(previousEpochs);
});

it("recaptures matching insertion blocks before applying independent sentence edits", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["A", "web B", "C", "shared addition"], ["feedback A", "feedback B", "feedback C", "shared feedback"]);
  const proposed = [{ ...a, text: "agent A" }, b, c, { id: "new:shared", text: "shared addition" }];
  const r = (await full("preview_intro_rebase", introInput(base, proposed))).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase();
  const updated = fresh.original.sentences.map((s: Bag, i: number) => i === 0 ? { ...s, text: "agent A" } : s);
  const resolved = (await full("preview_intro_rebase", introInput(fresh, updated))).value;
  expect(resolved.prepared.arguments.texts).toEqual(["agent A", "web B", "C", "shared addition"]);
  await savePrepared(resolved);
  expect(readSentences().at(-1)).toEqual({ text: "shared addition", comment: "shared feedback" });
});

it.each([
  { position: "before", webRewrites: true, take: "current" },
  { position: "after", webRewrites: true, take: "proposed" },
  { position: "before", webRewrites: false, take: "proposed" },
  { position: "after", webRewrites: false, take: "current" },
  { position: "moved anchor", webRewrites: true, take: "base" },
  { position: "moved anchor", webRewrites: false, take: "current" },
  { position: "deleted anchor", webRewrites: true, take: "proposed" },
  { position: "moved replacement", webRewrites: true, take: "proposed" },
])("asks about the same text inserted beside a replacement ($position, webRewrites=$webRewrites)", async ({ position, webRewrites, take }) => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  const x = { id: "new:x", text: "X" };
  const positions = new Map([
    ["before", [a, x, b, c]], ["after", [a, b, x, c]], ["moved anchor", [c, a, x, b]],
    ["deleted anchor", [x, b, c]], ["moved replacement", [a, c, x, b]],
  ]);
  const inserted = positions.get(position)!;
  const rewritten = [a, { ...b, text: "X" }, c];
  const current = (webRewrites ? rewritten : inserted).map(s => s.text);
  const proposed = webRewrites ? inserted : rewritten;
  await editIntro(current);
  const input = introInput(base, proposed);
  const comparison = (await full("preview_intro_rebase", input)).value;
  expect(comparison).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }], safeProposal: { texts: current } });
  const chosen = (await full("preview_intro_rebase", { ...input, expectedRevision: comparison.currentRevision, choices: [{ path: ["sentences"], take }] })).value;
  await savePrepared(chosen);
  const expected = take === "base" ? ["A", "B", "C"] : take === "current" ? current : proposed.map(s => s.text);
  expect(readSentences().map(s => s.text)).toEqual(expected);
});

it("requires list selection for separate insertions and deliberate duplicates after another sentence edit", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["A", "X", "C"]);
  const x = { id: "new:x", text: "X" };
  for (const proposed of [[a, b, c, x], [a, x, { ...b, text: "X" }, c]]) {
    const input = introInput(base, proposed);
    const comparison = (await full("preview_intro_rebase", input)).value;
    expect(comparison).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
    const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: comparison.currentRevision,
      choices: [{ path: ["sentences"], take: "proposed" }] })).value;
    expect(resolved.prepared.arguments).toMatchObject({ texts: proposed.map(s => s.text), sourceIndexes: proposed.map(() => null) });
  }
});

it("asks when the same insertion is inferred as replacements of different neighboring sentences", async () => {
  await editIntro(["A", "B", "C", "D"]);
  const base = await introBase(), [a, b, c, d] = base.original.sentences;
  await editIntro(["A", "B", "C", "X"]);
  const input = introInput(base, [a, b, { ...c, text: "X" }, d]);
  const comparison = (await full("preview_intro_rebase", input)).value;
  expect(comparison).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  await savePrepared((await full("preview_intro_rebase", { ...input, expectedRevision: comparison.currentRevision,
    choices: [{ path: ["sentences"], take: "proposed" }] })).value);
  expect(readSentences().map(s => s.text)).toEqual(["A", "B", "X", "D"]);
});

it("requires explicit current choice to retain a deletion and insertion across unchanged text", async () => {
  const base = await introBase();
  await editIntro(["A", "C", "X"], ["feedback A", "feedback C", "feedback X"]);
  const proposed = [...base.original.sentences, { id: "new:shared", text: "X" }];
  const input = introInput(base, proposed), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  await savePrepared((await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision,
    choices: [{ path: ["sentences"], take: "current" }] })).value);
  expect(readSentences()).toEqual(["A", "C", "X"].map(text => ({ text, comment: `feedback ${text}` })));
});

it("requires explicit current choice to preserve an addition when both editors delete an earlier sentence", async () => {
  const base = await introBase(), [a, , c] = base.original.sentences;
  await editIntro(["A", "C", "X"]);
  const input = introInput(base, [a, c]), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  await savePrepared((await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision,
    choices: [{ path: ["sentences"], take: "current" }] })).value);
  expect(readSentences().map(s => s.text)).toEqual(["A", "C", "X"]);
});

it("requires list selection when a replacement cannot be located among moved anchors", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["C", "X", "A"]);
  const input = introInput(base, [{ ...a, text: "agent A" }, b, c]);
  const result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, alignment: "ambiguous-use-explicit-list-choice", conflicts: [{ path: ["sentences"] }] });
  const selected = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision, choices: [{ path: ["sentences"], take: "current" }] })).value;
  await savePrepared(selected);
  expect(readSentences().map(s => s.text)).toEqual(["C", "X", "A"]);
});

it.each([true, false].flatMap(webDeletes => ["base", "proposed", "current"].map(take => ({ webDeletes, take }))))
("resolves a deletion against a concurrent move (web deletes=$webDeletes, take=$take)", async ({ webDeletes, take }) => {
  const original = ["A", "B", "C", "D"], removed = ["A", "C", "D"], moved = ["A", "C", "D", "B"];
  await editIntro(original);
  const base = await introBase();
  const current = webDeletes ? removed : moved, proposed = webDeletes ? moved : removed;
  const sentences = proposed.map(text => base.original.sentences.find((s: Bag) => s.text === text));
  await editIntro(current);
  const input = introInput(base, sentences), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }], safeProposal: { texts: current } });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision, choices: [{ path: ["sentences"], take }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(s => s.text)).toEqual(take === "base" ? original : take === "current" ? current : proposed);
});

it("requires an explicit choice when either sentence of an adjacent swap could have moved", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["B", "A", "C"]);
  for (const retained of [[a, c], [b, c]]) {
    const result = (await full("preview_intro_rebase", introInput(base, retained))).value;
    expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  }
});

it.each([true, false])("requires a list choice when the other editor reverses an insertion's anchors (web inserts=%s)", async webInserts => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  const inserted = [a, { id: "new:proof", text: "X" }, b, c], moved = [b, a, c];
  const current = (webInserts ? inserted : moved).map(s => s.text), proposed = webInserts ? moved : inserted;
  await editIntro(current);
  const input = introInput(base, proposed);
  const result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }], safeProposal: { texts: current } });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision, choices: [{ path: ["sentences"], take: "proposed" }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(s => s.text)).toEqual(proposed.map(s => s.text));
});

it("checks the surviving insertion anchors when a closer sentence was deleted", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["C", "A"]);
  const result = (await full("preview_intro_rebase", introInput(base, [a, { id: "new:x", text: "X" }, b, c]))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
});

it("recaptures before an insertion when the other editor moves neighboring sentences together", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["C", "A", "B"]);
  const result = (await full("preview_intro_rebase", introInput(base, [a, { id: "new:x", text: "X" }, b, c]))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase(), [currentC, currentA, currentB] = fresh.original.sentences;
  const updated = [currentC, currentA, { id: "new:x", text: "X" }, currentB];
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, updated))).value);
  expect(readSentences().map(s => s.text)).toEqual(["C", "A", "X", "B"]);
});

it("recaptures before a deletion after another editor moves a sentence", async () => {
  await editIntro(["A", "B", "C", "D"]);
  const base = await introBase(), [a, , c, d] = base.original.sentences;
  await editIntro(["D", "A", "B", "C"]);
  const result = (await full("preview_intro_rebase", introInput(base, [a, c, d]))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase(), [currentD, currentA, , currentC] = fresh.original.sentences;
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, [currentD, currentA, currentC]))).value);
  expect(readSentences().map(s => s.text)).toEqual(["D", "A", "C"]);
});

it("requires explicit list choice when overlapping additions have different counts", async () => {
  const base = await introBase();
  await editIntro(["A", "B", "C", "shared"]);
  const r = (await full("preview_intro_rebase", introInput(base, [...base.original.sentences,
    { id: "new:first", text: "shared" }, { id: "new:second", text: "shared" },
  ]))).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
});

it.each(["base", "proposed", "current"])("does not move a duplicate sentence edit to another project after a reorder: %s", async take => {
  const original = ["Project A", "Tested releases", "Project B", "Tested releases"];
  await editIntro(original);
  const base = await introBase();
  const current = ["Project B", "Tested releases", "Project A", "Tested releases"];
  await editIntro(current);
  const sentences = base.original.sentences.map((s: Bag, i: number) => i === 1 ? { ...s, text: "Tested releases for A" } : s);
  const input = introInput(base, sentences), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ alignment: "ambiguous-use-explicit-list-choice", unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision, choices: [{ path: ["sentences"], take }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(s => s.text)).toEqual(take === "base" ? original : take === "current" ? current : sentences.map((s: Bag) => s.text));
});

it("requires a fresh base before editing duplicate sentences after whole sections move", async () => {
  await editIntro(["Project A", "Tested releases", "End A", "Project B", "Tested releases", "End B"]);
  const base = await introBase();
  await editIntro(["Project B", "Tested releases", "End B", "Project A", "Tested releases", "End A"]);
  const sentences = base.original.sentences.map((s: Bag, i: number) => i === 1 ? { ...s, text: "Tested releases for A" } : s);
  const result = (await full("preview_intro_rebase", introInput(base, sentences))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase();
  const updated = fresh.original.sentences.map((s: Bag, i: number) => i === 4 ? { ...s, text: "Tested releases for A" } : s);
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, updated))).value);
  expect(readSentences().map(s => s.text)).toEqual(["Project B", "Tested releases", "End B", "Project A", "Tested releases for A", "End A"]);
});

it.each(["current", "proposed", "base"])("requires a list choice when repeated lines have renamed, reordered headings (%s)", async take => {
  const original = ["Start", "Project A", "Tested releases", "Project B", "Tested releases", "End"];
  await editIntro(original);
  const base = await introBase();
  const current = ["Start", "Project B (2026)", "Tested releases", "Project A (2026)", "Tested releases", "End"];
  await editIntro(current);
  const proposed = base.original.sentences.map((s: Bag, i: number) => i === 2 ? { ...s, text: "Tested releases for A" } : s);
  const input = introInput(base, proposed), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, alignment: "ambiguous-use-explicit-list-choice",
    conflicts: [{ path: ["sentences"] }], safeProposal: { texts: current } });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision, choices: [{ path: ["sentences"], take }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(s => s.text)).toEqual(take === "current" ? current : take === "base" ? original : proposed.map((s: Bag) => s.text));
});

it.each([
  { location: "before", base: ["Project A", "Tested releases", "Other experience", "Project B", "Tested releases"],
    web: ["Project B (2026)", "Tested releases", "Other experience", "Project A (2026)", "Tested releases"] },
  { location: "after", base: ["Tested releases", "Project A", "Other experience", "Tested releases", "Project B"],
    web: ["Tested releases", "Project B (2026)", "Other experience", "Tested releases", "Project A (2026)"] },
  { location: "both ends", base: ["Start", "Project A", "Tested releases", "End A", "Part II", "Project B", "Tested releases", "End B", "Part III", "Project C", "Tested releases", "End C", "End"],
    web: ["Start", "Project C (2026)", "Tested releases", "End C (2026)", "Part II", "Project A (2026)", "Tested releases", "End A (2026)", "Part III", "Project B (2026)", "Tested releases", "End B (2026)", "End"] },
])("detects changed section identity $location a repeated line across fixed dividers", async ({ base: original, web }) => {
  await editIntro(original);
  const base = await introBase();
  await editIntro(web);
  const first = original.indexOf("Tested releases");
  const proposed = base.original.sentences.map((s: Bag, i: number) => i === first ? { ...s, text: "Tested releases for A" } : s);
  const input = introInput(base, proposed), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, alignment: "ambiguous-use-explicit-list-choice",
    conflicts: [{ path: ["sentences"] }], safeProposal: { texts: web } });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision, choices: [{ path: ["sentences"], take: "current" }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(s => s.text)).toEqual(web);
});

it("requires a fresh duplicate occurrence choice after an otherwise independent revision", async () => {
  await editIntro(["Project A", "S", "End A", "Project B", "S", "End B", "Closing"]);
  const base = await introBase();
  await editIntro(["Project A", "S", "End A", "Project B", "S", "End B", "Revised closing"]);
  const proposed = base.original.sentences.map((s: Bag, i: number) => i === 1 ? { ...s, text: "S for A" } : s);
  const result = (await full("preview_intro_rebase", introInput(base, proposed))).value;
  const expected = ["Project A", "S for A", "End A", "Project B", "S", "End B", "Revised closing"];
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase();
  const updated = fresh.original.sentences.map((s: Bag, i: number) => i === 1 ? { ...s, text: "S for A" } : s);
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, updated))).value);
  expect(readSentences().map(s => s.text)).toEqual(expected);
});

it("requires list selection when repeated headings move duplicate sentences within the same anchors", async () => {
  await editIntro(["Start", "Project A", "Tested releases", "Project B", "Tested releases", "Project A", "Tested releases", "Project B", "Tested releases", "End"]);
  const base = await introBase();
  const current = ["Start", "Project B", "Tested releases", "Project A", "Tested releases", "Project A", "Tested releases", "Project B", "Tested releases", "End"];
  await editIntro(current);
  const sentences = base.original.sentences.map((s: Bag, i: number) => i === 2 ? { ...s, text: "Tested releases for A" } : s);
  const input = introInput(base, sentences), result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ alignment: "ambiguous-use-explicit-list-choice", unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision, choices: [{ path: ["sentences"], take: "current" }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(s => s.text)).toEqual(current);
});

it("keeps exact historical material titles and blocks a base choice that would trim one", async () => {
  await editMaterial({ title: " base title " });
  const base = await materialBase();
  await editMaterial({ title: " peer title " });
  const input = materialInput(base, { title: "mine", filename: "mine.txt" });
  const compared = (await full("preview_project_material_rebase", input)).value;
  expect(compared.unresolved).toBe(1);
  const resolved = (await full("preview_project_material_rebase", { ...input, expectedRevision: compared.currentRevision,
    choices: [{ path: ["title"], take: "base" }] })).value;
  expect(resolved).toMatchObject({ unresolved: 0, prepared: null, safeBlockers: [], safeProposal: { filename: "mine.txt" } });
  expect(resolved.blockers.length).toBeGreaterThan(0);
  const independent = (await full("preview_project_material_rebase", materialInput(base, { filename: "mine.txt" }))).value;
  await savePrepared(independent);
  expect(db.prepare("SELECT title,filename FROM project_materials WHERE id=?").get(materialId)).toEqual({ title: " peer title ", filename: "mine.txt" });
});

it.each([false, true])("retains an unchanged raw title when only content changes (concurrent rename=%s)", async peerRename => {
  await editMaterial({ title: " old title " });
  const base = await materialBase();
  if (peerRename) await editMaterial({ title: " peer title " });
  const compared = (await full("preview_project_material_rebase", materialInput(base, { title: " old title ", content: "new body" }))).value;
  expect(compared).toMatchObject({ unresolved: 0, blockers: [] });
  expect(compared.prepared.arguments.title).toBeUndefined();
  await savePrepared(compared);
  expect(db.prepare("SELECT title,content FROM project_materials WHERE id=?").get(materialId)).toEqual({ title: peerRename ? " peer title " : " old title ", content: "new body" });
});

it("normalizes only an explicitly changed material title", async () => {
  const base = await materialBase();
  const compared = (await full("preview_project_material_rebase", materialInput(base, { title: " new title " }))).value;
  expect(compared.prepared.arguments.title).toBe("new title");
  await savePrepared(compared);
  expect(db.prepare("SELECT title FROM project_materials WHERE id=?").get(materialId)!.title).toBe("new title");
});

it("checks escaped JSON size when a base choice restores a material body", async () => {
  await editMaterial({ content: '"'.repeat(64_000) });
  const base = await materialBase();
  await editMaterial({ content: "web body" });
  const input = materialInput(base, { content: "agent body" }), first = (await full("preview_project_material_rebase", input)).value;
  const r = (await full("preview_project_material_rebase", { ...input, expectedRevision: first.currentRevision, choices: [{ path: ["content"], take: "base" }] })).value;
  expect(r.unresolved).toBe(0);
  expect(r.prepared === null).toBe(true);
  expect(r.blockers).not.toHaveLength(0);
});

it("reads a full near-limit comparison with workflow pagination and rejects invalid or stale cursors", async () => {
  const base = await materialBase(), input = materialInput(base, { content: "" });
  input.proposed.content = '"'.repeat(Math.floor((128_000 - JSON.stringify(input).length) / 2));
  const name = "preview_project_material_rebase";
  expect(JSON.stringify(input).length).toBeGreaterThanOrEqual(127_999);
  const first = await ok(name, input);
  expect(first.nextOffset).toBe(4000);
  const page = { offset: first.nextOffset, length: 4000, expectedRevision: first.revision };
  expect(JSON.stringify({ ...input, page }).length).toBeGreaterThan(128_000);
  const result = await readContext(ok, name, input, true);
  expect(result.value.proposed.content === input.proposed.content).toBe(true);
  expect(result.value.prepared === null).toBe(true);
  expect(result.value.blockers).toContain("合并后的材料修改超过 MCP 请求上限");
  await fails(name, { ...input, page: { ...page, expectedRevision: "0".repeat(64) } }, "CONFLICT");
  await fails(name, { ...input, page: { ...page, extra: { data: "x".repeat(256) } } }, "INVALID_ARGUMENT");
  await fails(name, { ...input, page: { offset: 0 }, proposed: { content: input.proposed.content + "xx" } }, "INVALID_ARGUMENT");
});

it("reserves bounded pagination for all four comparison schemas at the structural limit", async () => {
  const { toolInputWithinBudget } = await import("@/lib/mcp-rebase-types");
  const comparison = { payload: Array(998).fill(0) };
  const page = { offset: Number.MAX_SAFE_INTEGER, length: 4000, expectedRevision: "0".repeat(64) };
  for (const name of ["preview_resume_draft_rebase", "preview_application_rebase", "preview_project_material_rebase", "preview_intro_rebase"]) {
    expect(toolInputWithinBudget(name, { ...comparison, page })).toBe(true);
    expect(toolInputWithinBudget(name, { ...comparison, page: { unexpected: true } })).toBe(false);
    expect(toolInputWithinBudget(name, { ...comparison, page: { offset: Array(1000).fill(0) } })).toBe(false);
    expect(toolInputWithinBudget(name, { ...comparison, extra: true, page })).toBe(false);
  }
  expect(toolInputWithinBudget("save_application_edit", { ...comparison, page })).toBe(false);
  // Reject invalid path components before attempting to serialize their contents.
  let nested: unknown = "bad component";
  for (let depth = 0; depth < 10_000; depth++) nested = [nested];
  const invalidChoice = { path: [nested], take: "current" };
  const stringify = JSON.stringify;
  using serialization = vi.spyOn(JSON, "stringify").mockImplementation(value => {
    if (value?.choices?.[0] === invalidChoice) throw new Error("Tried to serialize an invalid choice");
    return stringify(value);
  });
  expect(toolInputWithinBudget("preview_resume_draft_rebase", { mode: "rebase", choices: [invalidChoice] })).toBe(false);
  expect(serialization).toHaveBeenCalled();
});

it("rejects oversized comparison paths before reading their elements", async () => {
  const { toolInputWithinBudget } = await import("@/lib/mcp-rebase-types");
  const guardedPath = (length: number) => Object.defineProperty(new Array(length), 0, {
    get() { throw new Error("Oversized paths must be rejected before reading an element"); },
  });
  for (const name of ["preview_resume_draft_rebase", "preview_application_rebase", "preview_project_material_rebase", "preview_intro_rebase"]) {
    expect(toolInputWithinBudget(name, { mode: "rebase", choices: [{ path: guardedPath(31), take: "current" }] })).toBe(false);
  }
  expect(toolInputWithinBudget("preview_resume_draft_rebase", { mode: "rebase", detail: { path: guardedPath(8193) } })).toBe(false);
});

it("accepts the full supported comparison controls and short-circuits nested path values", async () => {
  const { toolInputWithinBudget } = await import("@/lib/mcp-rebase-types");
  const name = "preview_resume_draft_rebase";
  const selected = { path: Array(30).fill("module"), take: "current" };
  expect(toolInputWithinBudget(name, { mode: "rebase", expectedRevision: "0".repeat(64), choices: Array(12_000).fill(selected) })).toBe(true);
  expect(toolInputWithinBudget(name, { mode: "rebase", detail: { path: Array(8192).fill(0) } })).toBe(true);
  let nested: unknown = "invalid component";
  for (let depth = 0; depth < 10_000; depth++) nested = [nested];
  expect(toolInputWithinBudget(name, { mode: "rebase", detail: { path: [nested] } })).toBe(false);
  expect(toolInputWithinBudget(name, { mode: "rebase", choices: [{ path: [nested], take: "current" }] })).toBe(false);
});

it("fits the resume comparison budgets in one UTF-8 stdio request, including pagination and workflow metadata", async () => {
  const { MCP_INPUT_MAX_CHARS, MCP_STDIO_BUFFER_BYTES, RESUME_REBASE_MAX_RESOLUTION_CHARS } = await import("@/lib/mcp-input-budget");
  const { toolInputWithinBudget } = await import("@/lib/mcp-rebase-types");
  const name = "preview_resume_draft_rebase", revision = "1".repeat(64);
  const args = { resumeId: 1, mode: "rebase", baseToken: revision, proposed: { title: "编辑" },
    detail: { path: ["conflicts", 0] }, page: { offset: 0, length: 4000, expectedRevision: revision }, expectedRevision: revision };
  const message = { jsonrpc: "2.0", id: Number.MAX_SAFE_INTEGER, method: "tools/call",
    params: { name, _meta: { "resume-life/workspaceBinding": revision }, arguments: args } };
  const frameOverhead = Buffer.byteLength(JSON.stringify(message) + "\n");
  const bytesPerCodeUnit = Buffer.byteLength("界");
  expect(MCP_STDIO_BUFFER_BYTES).toBeGreaterThanOrEqual(frameOverhead
    + bytesPerCodeUnit * (RESUME_REBASE_MAX_RESOLUTION_CHARS + 2 * MCP_INPUT_MAX_CHARS));

  // Distinct choices may repeat the same module and row IDs. Measure one real
  // multibyte / JSON-escaped path without sending a large frame to a service.
  const parent = ["modules", "@key:" + "a".repeat(100), "content", "@id:" + "\u0001".repeat(100), "subItems"];
  const choices = Array.from({ length: 12_000 }, (_, index) => ({
    path: [...parent, "@id:" + "界".repeat(94) + String(index).padStart(6, "0")], take: "current",
  }));
  expect(toolInputWithinBudget(name, { ...args, choices })).toBe(true);
  const frameBytes = frameOverhead + Buffer.byteLength(',"choices":[]') + choices.length - 1
    + choices.length * Buffer.byteLength(JSON.stringify(choices[0]));
  expect(frameBytes).toBeGreaterThan(10 * 1024 * 1024);
  expect(frameBytes).toBeLessThan(MCP_STDIO_BUFFER_BYTES);
});

it("resolves a near-limit proposal with the current body and saves its independent title", async () => {
  const base = await materialBase();
  await editMaterial({ content: "web body" });
  const input = materialInput(base, { title: "agent title", content: "" });
  input.proposed.content = '"'.repeat(Math.floor((128_000 - JSON.stringify(input).length) / 2));
  const name = "preview_project_material_rebase";
  const first = (await readContext(ok, name, input, true)).value;
  expect(first.unresolved).toBe(2);
  const choices = [{ path: ["content"], take: "current" }, { path: ["metadata"], take: "current" }];
  const resolution = { ...input, expectedRevision: first.currentRevision, choices };
  expect(JSON.stringify(resolution).length).toBeGreaterThan(128_000);
  const resolved = (await readContext(ok, name, resolution, true)).value;
  expect(resolved).toMatchObject({ unresolved: 0, blockers: [], prepared: { arguments: { title: "agent title" } } });
  expect(resolved.prepared.arguments).not.toHaveProperty("content");
  await savePrepared(resolved, "near-limit-resolved");
  expect(db.prepare("SELECT title,content FROM project_materials").get()).toMatchObject({ title: "agent title", content: "web body" });
});

it("resolves 1,050 individual delete/edit conflicts and saves the selected education rows", async () => {
  const moduleKeys = Array.from({ length: 21 }, (_, i) => "edu-" + i);
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: String(i).padStart(i === 0 ? 100 : 2, "x"), school: "School",
    degree: "", field: "", start: "", end: "", description: "base" }));
  const insert = db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,?,'education',?,?,?,'')");
  moduleKeys.forEach((key, i) => insert.run(key, key, i, JSON.stringify(rows)));
  const update = db.prepare("UPDATE resume_modules SET content=? WHERE module_key=?");
  const { captureResumeDraft } = await import("@/lib/mcp-resume-draft"), { mcpContextRevision } = await import("@/lib/mcp-context");
  const name = "preview_resume_draft_rebase", source = mcpContextRevision(captureResumeDraft(1));
  const capture = (await readContext(ok, name, { mode: "capture", resumeId: 1, expectedRevision: source }, true)).value;
  const web = rows.map(row => ({ ...row, description: "web" }));
  moduleKeys.forEach(key => update.run(JSON.stringify(web), key));
  const input = { mode: "rebase", resumeId: 1, baseToken: capture.baseToken, proposed: { modules: moduleKeys.map(key => ({ key, type: "education", label: key, content: [] })) } };
  const conflicts = (await readContext(ok, name, input, true)).value;
  expect(conflicts.unresolved).toBe(1050);
  const selected = conflicts.conflicts.map(({ path }: { path: string[] }, i: number) => ({ path, take: i % 50 === 0 ? "current" : "proposed" }));
  const resolution = { ...input, expectedRevision: conflicts.currentRevision, choices: selected };
  const resolved = (await readContext(ok, name, resolution, true)).value;
  expect(resolved.unresolved).toBe(0);
  expect(resolved.blockers).toEqual([]);
  const preview = await ok(resolved.prepared.tool, resolved.prepared.arguments);
  await ok("save_resume_draft_edit", { ...resolved.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "mixed-education-choices" });
  for (const { content } of db.prepare("SELECT content FROM resume_modules").all()) expect(JSON.parse(String(content))).toEqual([web[0]]);
  await fails(name, { ...resolution, choices: [{ ...selected[0], extra: true }] }, "INVALID_ARGUMENT");
  await fails(name, { ...resolution, choices: Array(12_001).fill(selected[0]) }, "INVALID_ARGUMENT");
});

it("checks escaped JSON size when restoring an intro list from the retained base", async () => {
  const texts = Array.from({ length: 28 }, (_, i) => `row${i}` + "\u0001".repeat(790));
  await editIntro(texts, texts.map(() => ""));
  const base = await introBase();
  await editIntro(texts.map((_, i) => `web ${i}`));
  const input = introInput(base, base.original.sentences.map((s: Bag, i: number) => ({ ...s, text: `agent ${i}` })));
  const first = (await full("preview_intro_rebase", input)).value;
  const result = (await full("preview_intro_rebase", { ...input, expectedRevision: first.currentRevision, choices: [{ path: ["sentences"], take: "base" }] })).value;
  await fails("preview_intro_edit", { introId: 1, kind: "30s", expectedRevision: result.currentRevision, texts }, "INVALID_ARGUMENT");
  expect(result.unresolved).toBe(0);
  expect(result.prepared === null).toBe(true);
  expect(result.blockers).not.toHaveLength(0);
  expect(result.safeProposal).not.toBeNull();
});

it("blocks restoring an oversized material field instead of returning an unusable prepared request", async () => {
  await editMaterial({ content: "大".repeat(100_001) });
  const base = await materialBase();
  await editMaterial({ content: "web body" });
  const input = materialInput(base, { content: "agent body" });
  const first = (await full("preview_project_material_rebase", input)).value;
  const r = (await full("preview_project_material_rebase", { ...input, expectedRevision: first.currentRevision, choices: [{ path: ["content"], take: "base" }] })).value;
  expect(r.unresolved).toBe(0);
  expect(r.prepared === null).toBe(true);
  expect(r.blockers).not.toHaveLength(0);
});

it("does not clone feedback when inserting duplicate text, and supports editing/deleting specific duplicate occurrences", async () => {
  await editIntro(["same", "same", "C"], ["first", "second", "comment C"]);
  const base = await introBase(), [first, second, c] = base.original.sentences;
  const r = (await full("preview_intro_rebase", introInput(base, [second, first, { id: "new:duplicate", text: "same" }, c]))).value;
  await savePrepared(r);
  expect(readSentences()).toEqual([{ text: "same", comment: "second" }, { text: "same", comment: "first" }, { text: "same", comment: "" }, { text: "C", comment: "comment C" }]);
  const b2 = await introBase(), s = b2.original.sentences;
  await savePrepared((await full("preview_intro_rebase", introInput(b2, [{ ...s[0], text: "rewritten" }, s[2], s[3]]))).value, "edit-duplicate-save");
  expect(readSentences()).toEqual([{ text: "rewritten", comment: "" }, { text: "same", comment: "" }, { text: "C", comment: "comment C" }]);
});

it("clears rewritten sentence feedback even when its new text equals another original sentence", async () => {
  await editIntro(["Design", "Build", "Deploy"], ["design feedback", "build feedback", "deploy feedback"]);
  const base = await introBase();
  const texts = ["Build", "Deploy", "Support"];
  const result = (await full("preview_intro_rebase", introInput(base,
    base.original.sentences.map((sentence: Bag, index: number) => ({ ...sentence, text: texts[index] }))))).value;
  expect(result).toMatchObject({ unresolved: 0, blockers: [], prepared: { arguments: { sourceIndexes: [0, 1, 2] } } });
  await savePrepared(result);
  expect(readSentences()).toEqual(texts.map(text => ({ text, comment: "" })));
});

it("keeps feedback attached to surviving IDs when a duplicate is inserted first", async () => {
  const base = await introBase();
  const result = (await full("preview_intro_rebase", introInput(base,
    [{ id: "new:duplicate", text: "A" }, ...base.original.sentences]))).value;
  await savePrepared(result);
  expect(readSentences()).toEqual([
    { text: "A", comment: "" }, { text: "A", comment: "comment A" },
    { text: "B", comment: "comment B" }, { text: "C", comment: "comment C" },
  ]);
});

it("previews and saves feedback-only changes when identical sentences move or are replaced", async () => {
  await editIntro(["same", "same"], ["first", "second"]);
  const base = await introBase(), [a, b] = base.original.sentences;
  const result = (await full("preview_intro_rebase", introInput(base, [b, a]))).value;
  const preview = await ok("preview_intro_edit", result.prepared.arguments);
  expect(preview).toMatchObject({ changeCount: 2, changes: [
    { line: 1, before: "same", after: "same", beforeComment: "first", afterComment: "second" },
    { line: 2, before: "same", after: "same", beforeComment: "second", afterComment: "first" },
  ] });
  await savePrepared(result);
  expect(readSentences().map(s => s.comment)).toEqual(["second", "first"]);
  const next = await introBase();
  await savePrepared((await full("preview_intro_rebase", introInput(next,
    [{ id: "new:replacement", text: "same" }, next.original.sentences[1]]))).value, "replace-identical-sentence");
  expect(readSentences().map(s => s.comment)).toEqual(["", "first"]);
});

it("binds exact source occurrences to previews and rejects invalid or copied sources", async () => {
  await editIntro(["same", "same"], ["equal feedback", "equal feedback"]);
  const base = await introBase();
  const input = { introId: 1, kind: "30s", expectedRevision: base.sourceRevision, texts: ["same", "same"], sourceIndexes: [1, 0] };
  const preview = await ok("preview_intro_edit", input);
  const saved = { ...input, previewToken: preview.previewToken, idempotencyKey: "mapped-save" };
  await fails("save_intro_edit", { ...saved, sourceIndexes: [0, 1] }, "CONFLICT");
  const withoutSources: Bag = { ...saved };
  delete withoutSources.sourceIndexes;
  await fails("save_intro_edit", withoutSources, "CONFLICT");
  for (const sourceIndexes of [[0], [0, 0], [0, 2], [0, -1], [0, 0.5]]) {
    await fails("preview_intro_edit", { ...input, sourceIndexes }, "INVALID_ARGUMENT");
  }
  await ok("save_intro_edit", saved);
  await ok("save_intro_edit", saved);
  await fails("save_intro_edit", { ...saved, sourceIndexes: [0, 1] }, "CONFLICT");
});

it("requires a fresh occurrence choice after duplicate feedback changes", async () => {
  await editIntro(["same", "same"], ["first", "second"]);
  const base = await introBase(), [a, b] = base.original.sentences;
  await editIntro(["same", "same"], ["updated first", "updated second"]);
  const result = (await full("preview_intro_rebase", introInput(base, [b, a]))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase(), [first, second] = fresh.original.sentences;
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, [second, first]))).value);
  expect(readSentences().map(s => s.comment)).toEqual(["updated second", "updated first"]);
});

it.each(["base", "proposed", "current"])("does not misattach feedback after concurrent identical-sentence swaps (%s)", async take => {
  await editIntro(["same", "same"], ["first", "second"]);
  const base = await introBase(), [first, second] = base.original.sentences;
  const swapped = (await full("preview_intro_rebase", introInput(base, [second, first]))).value;
  await savePrepared(swapped, "concurrent-duplicate-swap");
  expect(readSentences().map(s => s.comment)).toEqual(["second", "first"]);
  const input = introInput(base, [second]);
  const comparison = (await full("preview_intro_rebase", input)).value;
  expect(comparison).toMatchObject({ unresolved: 1, prepared: null, alignment: "ambiguous-use-explicit-list-choice" });
  expect(comparison.safeProposal.sourceIndexes).toEqual([0, 1]);
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: comparison.currentRevision,
    choices: [{ path: ["sentences"], take }] })).value;
  await savePrepared(resolved);
  expect(readSentences().map(s => s.comment)).toEqual(take === "current" ? ["second", "first"] : take === "base" ? ["", ""] : [""]);
});

it.each(["base", "proposed", "current"])("does not infer duplicate identity across anchors after a concurrent swap (%s)", async take => {
  const texts = ["A", "same", "B", "same", "C"];
  await editIntro(texts, ["comment A", "first", "comment B", "second", "comment C"]);
  const base = await introBase(), [a, , b, second, c] = base.original.sentences;
  const swap = { introId: 1, kind: "30s", expectedRevision: base.sourceRevision, texts, sourceIndexes: [0, 3, 2, 1, 4] };
  const preview = await ok("preview_intro_edit", swap);
  await ok("save_intro_edit", { ...swap, previewToken: preview.previewToken, idempotencyKey: "swap-across-anchors" });
  const input = introInput(base, [a, b, second, c]);
  const comparison = (await full("preview_intro_rebase", input)).value;
  expect(comparison).toMatchObject({ unresolved: 1, prepared: null, alignment: "ambiguous-use-explicit-list-choice" });
  expect(comparison.safeProposal.sourceIndexes).toEqual([0, 1, 2, 3, 4]);
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: comparison.currentRevision,
    choices: [{ path: ["sentences"], take }] })).value;
  expect(resolved.prepared.arguments.sourceIndexes).toEqual(take === "current" ? [0, 1, 2, 3, 4] : take === "base" ? [null, null, null, null, null] : [null, null, null, null]);
  await savePrepared(resolved);
  expect(readSentences().filter(s => s.text === "same").map(s => s.comment)).toEqual(take === "current" ? ["second", "first"] : take === "base" ? ["", ""] : [""]);
});

it.each(["base", "proposed", "current"])("does not treat unidentified duplicate sentences as concurrent additions (%s)", async take => {
  await editIntro(["same", "same"], ["first", "second"]);
  const base = await introBase();
  const swap = { introId: 1, kind: "30s", expectedRevision: base.sourceRevision, texts: ["same", "same"], sourceIndexes: [1, 0] };
  const preview = await ok("preview_intro_edit", swap);
  await ok("save_intro_edit", { ...swap, previewToken: preview.previewToken, idempotencyKey: "swap-before-new-sentences" });
  const input = introInput(base, [{ id: "new:first", text: "same" }, { id: "new:second", text: "same" }]);
  const comparison = (await full("preview_intro_rebase", input)).value;
  expect(comparison).toMatchObject({ unresolved: 1, prepared: null, alignment: "ambiguous-use-explicit-list-choice" });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: comparison.currentRevision,
    choices: [{ path: ["sentences"], take }] })).value;
  expect(resolved.prepared.arguments.sourceIndexes).toEqual(take === "current" ? [0, 1] : [null, null]);
  const checked = await ok("preview_intro_edit", resolved.prepared.arguments);
  expect(checked.changes.map((change: Bag) => change.afterComment)).toEqual(take === "current" ? [] : ["", ""]);
  await savePrepared(resolved);
  expect(readSentences().map(s => s.comment)).toEqual(take === "current" ? ["second", "first"] : ["", ""]);
});

it("restores both sides of a truncated preview before returning the save token", async () => {
  const texts = ["\u0001".repeat(800), "\u0002".repeat(800)], comments = ["\u0003".repeat(300), "\u0004".repeat(300)];
  await editIntro(texts, comments);
  const base = await introBase();
  const input = { introId: 1, kind: "30s", expectedRevision: base.sourceRevision, texts: texts.toReversed(), sourceIndexes: [1, 0] };
  const bounded = await ok("preview_intro_edit", input);
  expect(bounded.changes[0]).toMatchObject({ truncated: true });
  expect(bounded.changes[0].after).not.toBe(texts[1]);
  const preview = await readContext(ok, "preview_intro_edit", input, true);
  expect(preview.value.changes).toEqual(texts.map((text, index) => ({ line: index + 1, before: text, after: texts[1 - index],
    beforeComment: comments[index], afterComment: comments[1 - index] })));
  await ok("save_intro_edit", { ...input, previewToken: preview.previewToken, idempotencyKey: "complete-escaped-preview" });
  expect(readSentences()).toEqual(texts.toReversed().map((text, index) => ({ text, comment: comments[1 - index] })));
});

it("requires explicit replacement choice when another editor has deleted a different sentence", async () => {
  const base = await introBase(), [, , c] = base.original.sentences;
  await editIntro(["A", "C"]);
  const input = introInput(base, [{ id: "new:replacement", text: "A" }, c]);
  const result = (await full("preview_intro_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: result.currentRevision,
    choices: [{ path: ["sentences"], take: "proposed" }] })).value;
  expect(resolved.prepared.arguments.sourceIndexes).toEqual([null, null]);
  await savePrepared(resolved);
  expect(readSentences()).toEqual([{ text: "A", comment: "" }, { text: "C", comment: "" }]);
});

it.each(["base", "proposed", "current"])("requires explicit identity choice after rewriting a unique sentence to a deleted sentence's text (%s)", async take => {
  const base = await introBase(), [a, , c] = base.original.sentences;
  const rewrite = { introId: 1, kind: "30s", expectedRevision: base.sourceRevision, texts: ["B", "C"], sourceIndexes: [0, 2] };
  const preview = await ok("preview_intro_edit", rewrite);
  await ok("save_intro_edit", { ...rewrite, previewToken: preview.previewToken, idempotencyKey: "unique-rewrite-delete" });
  expect(readSentences()).toEqual([{ text: "B", comment: "" }, { text: "C", comment: "comment C" }]);
  const input = introInput(base, [a, c]);
  const comparison = (await full("preview_intro_rebase", input)).value;
  expect(comparison).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }],
    current: { sentences: [{ id: "current:0", text: "B" }, { id: "current:1", text: "C" }] },
    safeProposal: { texts: ["B", "C"], sourceIndexes: [0, 1] } });
  const resolved = (await full("preview_intro_rebase", { ...input, expectedRevision: comparison.currentRevision,
    choices: [{ path: ["sentences"], take }] })).value;
  const texts = take === "current" ? ["B", "C"] : take === "base" ? ["A", "B", "C"] : ["A", "C"];
  expect(resolved.prepared.arguments).toMatchObject({ texts, sourceIndexes: take === "current" ? [0, 1] : texts.map(() => null) });
  const checked = await ok("preview_intro_edit", resolved.prepared.arguments);
  expect(checked.changes.filter((change: Bag) => change.beforeComment === "comment C"))
    .toEqual(take === "current" ? [] : [expect.objectContaining({ afterComment: "" })]);
  await savePrepared(resolved);
  expect(readSentences()).toEqual(texts.map(text => ({ text, comment: take === "current" && text === "C" ? "comment C" : "" })));
});

it("recaptures unique sentences after a concurrent rewrite and applies edits with exact current feedback", async () => {
  const stale = await introBase();
  const rewrite = { introId: 1, kind: "30s", expectedRevision: stale.sourceRevision, texts: ["B", "C"], sourceIndexes: [0, 2] };
  const preview = await ok("preview_intro_edit", rewrite);
  await ok("save_intro_edit", { ...rewrite, previewToken: preview.previewToken, idempotencyKey: "rewrite-before-recapture" });
  const fresh = await introBase(), [b, c] = fresh.original.sentences;
  const result = (await full("preview_intro_rebase", introInput(fresh, [c, { ...b, text: "Rewritten A" }]))).value;
  expect(result).toMatchObject({ unresolved: 0, prepared: { arguments: { texts: ["C", "Rewritten A"], sourceIndexes: [1, 0] } } });
  await savePrepared(result);
  expect(readSentences()).toEqual([{ text: "C", comment: "comment C" }, { text: "Rewritten A", comment: "" }]);
});

it.each([false, true])("keeps current and its revision when a stale proposal makes no changes (feedback only=%s)", async feedbackOnly => {
  const base = await introBase();
  const texts = feedbackOnly ? ["A", "B", "C"] : ["B", "C", "A", "new"];
  await editIntro(texts, texts.map((_, i) => `current ${i}`));
  const current = await introBase();
  const result = (await full("preview_intro_rebase", introInput(base, base.original.sentences))).value;
  expect(result).toMatchObject({ unresolved: 0, conflicts: [], prepared: { arguments: { texts, sourceIndexes: texts.map((_, i) => i) } } });
  expect((await ok("preview_intro_edit", result.prepared.arguments)).changes).toEqual([]);
  await savePrepared(result);
  expect((await introBase()).sourceRevision).toBe(current.sourceRevision);
  expect(readSentences()).toEqual(texts.map((text, i) => ({ text, comment: `current ${i}` })));
});

it("fully reads a historical long comment before saving a same-text replacement", async () => {
  const comment = "historical feedback ".repeat(1000);
  db.prepare("UPDATE intro_versions SET sentences=? WHERE intro_id=1 AND kind='30s'")
    .run(JSON.stringify([{ text: "same", comment }]));
  const base = await introBase();
  const result = (await full("preview_intro_rebase", introInput(base, [{ id: "new:replacement", text: "same" }]))).value;
  const input = result.prepared.arguments;
  const bounded = await ok("preview_intro_edit", input);
  expect(bounded.changes[0].truncated).toBe(true);
  const preview = await readContext(ok, "preview_intro_edit", input, true);
  expect(preview.value.changes).toEqual([{ line: 1, before: "same", after: "same", beforeComment: comment, afterComment: "" }]);
  await ok("save_intro_edit", { ...input, previewToken: preview.previewToken, idempotencyKey: "legacy-comment-replacement" });
  expect(readSentences()).toEqual([{ text: "same", comment: "" }]);
});

it("exposes delete/edit and competing order conflicts instead of silently dropping a sentence", async () => {
  const base = await introBase(), [a, b, c] = base.original.sentences;
  await editIntro(["A", "web B", "C"]);
  const input = introInput(base, [a, c]), r = (await full("preview_intro_rebase", input)).value;
  expect(r).toMatchObject({ unresolved: 1, conflicts: [{ path: ["sentences"], reason: "coupled-fields" }] });
  await savePrepared((await full("preview_intro_rebase", { ...input, expectedRevision: r.currentRevision, choices: [{ path: r.conflicts[0].path, take: "proposed" }] })).value);
  expect(readSentences().map(s => s.text)).toEqual(["A", "C"]);
  await editIntro(["A", "B", "C"]);
  const b2 = await introBase(); await editIntro(["C", "A", "B"]);
  const orderInput = introInput(b2, [b, a, c]), order = (await full("preview_intro_rebase", orderInput)).value;
  expect(order).toMatchObject({ unresolved: 1, conflicts: [{ path: ["sentences"], reason: "coupled-fields" }] });
  await savePrepared((await full("preview_intro_rebase", { ...orderInput, expectedRevision: order.currentRevision, choices: [{ path: ["sentences"], take: "proposed" }] })).value, "order-save");
  expect(readSentences().map(s => s.text)).toEqual(["B", "A", "C"]);
});

it("recaptures an independent edit after all copies of a repeated sentence were deleted", async () => {
  await editIntro(["Intro", "Repeat", "Repeat", "End"]);
  const base = await introBase(), [intro, first, second, end] = base.original.sentences;
  const proposed = [intro, first, second, { ...end, text: "Edited end" }];
  await editIntro(["Intro", "End"]);
  const result = (await full("preview_intro_rebase", introInput(base, proposed))).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const editedDuplicate = [intro, { ...first, text: "Edited repeat" }, second, end];
  const conflict = (await full("preview_intro_rebase", introInput(base, editedDuplicate))).value;
  expect(conflict).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  const fresh = await introBase(), [currentIntro, currentEnd] = fresh.original.sentences;
  await savePrepared((await full("preview_intro_rebase", introInput(fresh, [currentIntro, { ...currentEnd, text: "Edited end" }]))).value);
  expect(readSentences().map(s => s.text)).toEqual(["Intro", "Edited end"]);
  await editIntro(["Intro", "New text", "End"]);
  const rewritten = (await full("preview_intro_rebase", introInput(base, proposed))).value;
  expect(rewritten).toMatchObject({ unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
});

it.each([false, true])("requires explicit list choice for ambiguous concurrent replacements or duplicate counts (%s)", async duplicates => {
  if (duplicates) await editIntro(["same", "same", "C"]);
  const base = await introBase();
  await editIntro(duplicates ? ["same", "C"] : ["X", "Y", "C"]);
  const proposed = base.original.sentences.map((s: Bag, i: number) => ({ ...s, text: i === 2 ? "agent C" : s.text }));
  const input = introInput(base, proposed), r = (await full("preview_intro_rebase", input)).value;
  expect(r).toMatchObject({ alignment: "ambiguous-use-explicit-list-choice", unresolved: 1, prepared: null, conflicts: [{ path: ["sentences"] }] });
  await savePrepared((await full("preview_intro_rebase", { ...input, expectedRevision: r.currentRevision, choices: [{ path: ["sentences"], take: "proposed" }] })).value);
  expect(readSentences().map(s => s.text)).toEqual(proposed.map((s: Bag) => s.text));
});

it("refuses changed feedback after comparison and save preview, and invalidates continuation pages", async () => {
  const base = await introBase(), input = introInput(base, base.original.sentences.map((s: Bag, i: number) => ({ ...s, text: i === 0 ? "mine" : s.text })));
  const r = (await full("preview_intro_rebase", input)).value, page = await ok("preview_intro_rebase", { ...input, page: { length: 20 } });
  const preview = await ok(r.prepared.tool, r.prepared.arguments);
  await editIntro(["A", "B", "C"], ["new feedback A", "new feedback B", "new feedback C"]);
  await fails("preview_intro_rebase", { ...input, expectedRevision: r.currentRevision }, "CONFLICT");
  await fails("preview_intro_rebase", { ...input, page: { offset: page.nextOffset, expectedRevision: page.revision } }, "CONFLICT");
  await fails("save_intro_edit", { ...r.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "stale-intro-save" }, "CONFLICT");
});

it("rejects forged bases, duplicate/unknown sentence IDs, comments, stale choices and invalid final sentences", async () => {
  const base = await introBase(), input = introInput(base, base.original.sentences);
  await fails("preview_intro_rebase", { ...input, baseToken: "0".repeat(64) }, "NOT_FOUND");
  await fails("preview_intro_rebase", { ...input, original: { sentences: [] } }, "INVALID_ARGUMENT");
  for (const sentences of [[base.original.sentences[0], base.original.sentences[0]], [{ id: "base:99", text: "new" }], [{ ...base.original.sentences[0], comment: "forged" }]]) {
    await fails("preview_intro_rebase", introInput(base, sentences), "INVALID_ARGUMENT");
  }
  await fails("preview_intro_rebase", { ...input, expectedRevision: base.sourceRevision, choices: [{ path: ["sentences"], take: "proposed" }] }, "INVALID_ARGUMENT");
  const invalid = (await full("preview_intro_rebase", introInput(base, [{ ...base.original.sentences[0], text: "   " }]))).value;
  expect(invalid.prepared).toBeNull(); expect(invalid.blockers).not.toHaveLength(0);
  await fails("preview_intro_rebase", { ...input, kind: "2min" }, "NOT_FOUND");
});

it.each(["material", "intro"])("expires retained %s bases and allows recapture without reviving them", async domain => {
  const base = domain === "material" ? await materialBase() : await introBase();
  const tool = domain === "material" ? "preview_project_material_rebase" : "preview_intro_rebase";
  const input = domain === "material" ? materialInput(base, { title: "mine" }) : introInput(base, base.original.sentences);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 169 * 3600000);
  await fails(tool, input, "NOT_FOUND");
  expect((domain === "material" ? await materialBase() : await introBase()).baseToken).not.toBe(base.baseToken);
});

it.each(["material", "intro"])("recaptures expired %s bases after a retention change reuses the time window", async domain => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-05T04:00:00Z"));
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "719");
  const original = domain === "material" ? await materialBase() : await introBase();
  vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "720");
  const tool = domain === "material" ? "preview_project_material_rebase" : "preview_intro_rebase";
  const input = domain === "material" ? materialInput(original, { title: "mine" }) : introInput(original, original.original.sentences);
  await fails(tool, input, "NOT_FOUND");
  const fresh = domain === "material" ? await materialBase() : await introBase();
  expect(fresh.baseToken).not.toBe(original.baseToken);
  expect(fresh.original).toEqual(original.original);
  expect(db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE cache_key=?").get(fresh.baseToken)).toEqual({ ttl_hours: 720 });
  await fails(tool, input, "NOT_FOUND");
});

it("uses the new retention when a material capture report is still cached", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "8759");
  const original = await materialBase();
  vi.stubEnv("RESUME_LIFE_MCP_CACHE_TTL_HOURS", "8760");
  const fresh = await materialBase();
  expect(fresh.baseToken).not.toBe(original.baseToken);
  expect((await materialBase()).baseToken).toBe(fresh.baseToken);
  expect(db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE cache_key=?").get(original.baseToken)).toEqual({ ttl_hours: 8759 });
  expect(db.prepare("SELECT ttl_hours FROM mcp_cache_retention WHERE cache_key=?").get(fresh.baseToken)).toEqual({ ttl_hours: 8760 });
  expect((await full("preview_project_material_rebase", materialInput(original, { title: "mine" }))).value.prepared).not.toBeNull();
});

it("rejects both retained bases and formal save replays after actual backup restore", async () => {
  const material = await materialBase(), intro = await introBase();
  const mi = materialInput(material, { title: "mine" }), ii = introInput(intro, intro.original.sentences.map((s: Bag, i: number) => ({ ...s, text: i === 0 ? "mine" : s.text })));
  const ma = await savePrepared((await full("preview_project_material_rebase", mi)).value, "material-before-restore");
  const ia = await savePrepared((await full("preview_intro_rebase", ii)).value, "intro-before-restore");
  const { createBackupRecordStream } = await import("@/lib/backup-records"), { stageBackupRecordStream } = await import("@/lib/backup-staging"), { restoreAllData } = await import("@/lib/backup");
  const staged = await stageBackupRecordStream(createBackupRecordStream(db), db);
  try { restoreAllData(staged, true); } finally { staged.dispose(); }
  await fails("preview_project_material_rebase", mi, "CONFLICT"); await fails("preview_intro_rebase", ii, "CONFLICT");
  await fails("save_project_material_edit", ma, "CONFLICT"); await fails("save_intro_edit", ia, "CONFLICT");
  expect((await materialBase()).binding).not.toBe(material.binding); expect((await introBase()).binding).not.toBe(intro.binding);
});
