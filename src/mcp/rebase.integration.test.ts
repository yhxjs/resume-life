import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as z from "zod/v4";
import type { RebaseRegistrar } from "./rebase-tools";
import type { McpTools } from "./tools";
import { bindInputs } from "../../examples/mcp/helpers.mjs";
import { ResumeLifeClient } from "../../examples/mcp/client.mjs";
import { openWorkflowStore } from "../../examples/mcp/workflow-store.mjs";

// Integration fixtures deliberately inspect arbitrary decoded JSON contracts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Bag = Record<string, any>;
let directory: string, db: DatabaseSync, appId: number;
const connections: { client: Client; server: McpServer }[] = [];
let client: Client;
async function connect(allow?: Set<string>) {
  const server = new McpServer({ name: "isolated-rebase-test", version: "1" });
  const { classifyMcpError } = await import("@/lib/mcp-errors");
  const { REBASE_OUTPUT_SCHEMAS } = await import("@/lib/mcp-rebase-types");
  const registrar: RebaseRegistrar = {
    permits: (...names) => !allow || names.every(n => allow.has(n)),
    register(name, config, run) {
      server.registerTool(name, { ...config, inputSchema: config.inputSchema as z.ZodType }, async args => {
        try {
          const response = await run(config.inputSchema.parse(args));
          if (Object.hasOwn(REBASE_OUTPUT_SCHEMAS, name)) {
            const text = response.content.find(v => v.type === "text");
            REBASE_OUTPUT_SCHEMAS[name].parse(JSON.parse(text?.type === "text" ? text.text : "{}"));
          }
          return response;
        }
        catch (error) { return { isError: true, content: [{ type: "text", text: JSON.stringify(classifyMcpError(error)) }] }; }
      });
    },
  };
  (await import("./rebase-tools")).registerRebaseTools(registrar);
  // Same callbacks as production; central config/output registries intentionally remain the main agent's scope.
  (await import("./resume-draft-tools")).registerResumeDraftTools(registrar as unknown as McpTools);
  const c = new Client({ name: "agent", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await c.connect(a);
  connections.push({ client: c, server }); return c;
}
async function call(name: string, args: Bag, c = client) {
  const result = await c.callTool({ name, arguments: args });
  const text = (result.content as { type: string; text: string }[]).find(v => v.type === "text")!.text;
  let value: Bag;
  try { value = JSON.parse(text); } catch { value = { message: text }; }
  return { result, value };
}
async function ok(name: string, args: Bag, c = client): Promise<Bag> {
  const { result, value } = await call(name, args, c); expect(result.isError, JSON.stringify(value)).not.toBe(true); return value;
}
async function fail(name: string, args: Bag, code: string, c = client) {
  const { result, value } = await call(name, args, c); expect(result.isError).toBe(true); expect(value.code).toBe(code); return value;
}
async function full(name: string, args: Bag, c = client) {
  let section = await ok(name, args, c), text = section.text;
  const revision = section.revision, previewToken = section.previewToken;
  while (section.nextOffset !== null) {
    const page = { offset: section.nextOffset, expectedRevision: revision, length: args.page?.length ?? 4000 };
    section = await ok(name, { ...args, ...(name === "get_resume_draft_context" ? page : { page }) }, c); text += section.text;
  }
  expect(text.length).toBe(section.totalLength);
  return { revision, previewToken, value: JSON.parse(text) as Bag };
}
async function resumeBase() {
  const read = await full("get_resume_draft_context", { resumeId: 1 });
  return (await full("preview_resume_draft_rebase", { mode: "capture", resumeId: 1, expectedRevision: read.revision })).value;
}
async function appBase() {
  const { getApplicationById } = await import("@/lib/applications"), { mcpRevision } = await import("@/lib/mcp-revision");
  return (await full("preview_application_rebase", { mode: "capture", applicationId: appId, expectedRevision: mcpRevision("application", getApplicationById(appId)!) })).value;
}
async function webResume(content: Bag) {
  const { loadResume } = await import("@/lib/resumes"), { PATCH } = await import("@/app/api/resumes/[id]/route");
  const mod = loadResume(1)!.modules[0]!;
  const response = await PATCH(new Request("http://localhost/api/resumes/1", { method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modules: { [mod.key]: content }, moduleRevisions: { [mod.key]: mod.revision } }) }), { params: Promise.resolve({ id: "1" }) });
  expect(response.status, JSON.stringify(await response.json())).toBe(200);
}
async function webApplication(fields: Bag) {
  const { PATCH } = await import("@/app/api/applications/[id]/route");
  const response = await PATCH(new Request("http://localhost/api/applications/1", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fields) }),
    { params: Promise.resolve({ id: String(appId) }) });
  expect(response.status, JSON.stringify(await response.json())).toBe(200);
}
beforeEach(async () => {
  vi.resetModules(); directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-rebase-")); vi.stubEnv("RESUME_LIFE_DATA_DIR", directory);
  db = (await import("@/lib/db")).getDb();
  db.exec(`INSERT INTO resumes(id,title,created_at,updated_at) VALUES(1,'resume','','');
    INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,'basic','basic','基本',0,'{"name":"base","phone":"123","email":"a@b.c","location":"HK","birthday":"","links":""}','')`);
  const version = (await import("@/lib/resume-versions")).publishResumeVersion(1, { name: "published" });
  appId = (await import("@/lib/applications")).createApplication({ company: "company", role: "role", stage: "applied", resume_id: 1, resume_version_id: version.id, notes: "base note", jd: "base jd" }).id;
  client = await connect();
});
afterEach(async () => {
  for (const c of connections.splice(0)) { await c.client.close(); await c.server.close(); }
  db?.close(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("resume-life-rebase-")) throw new Error("unsafe cleanup");
  fs.rmSync(directory, { recursive: true, force: true });
});

it("preserves Web changes and both Agents' disjoint edits using real preview/save, with fixed published snapshots", async () => {
  const agent2 = await connect(), base = await resumeBase();
  const frozen = db.prepare("SELECT snapshot FROM resume_versions").all();
  const submission = db.prepare("SELECT submitted_resume,submitted_jd FROM applications WHERE id=?").get(appId);
  const old = base.original.modules[0];
  await webResume({ ...old.content, phone: "web" });
  for (const [c, field, value] of [[client, "name", "agent1"], [agent2, "email", "agent2@example.com"]] as const) {
    const result = (await full("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: base.baseToken,
      proposed: { modules: [{ ...old, content: { ...old.content, [field]: value } }] } }, c)).value;
    expect(result.unresolved).toBe(0); expect(result.prepared).not.toBeNull();
    const preview = await full(result.prepared.tool, result.prepared.arguments, c);
    const args = { ...result.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: `save-agent-${field}` };
    await ok("save_resume_draft_edit", args, c); await ok("save_resume_draft_edit", args, c);
  }
  const final = JSON.parse(String(db.prepare("SELECT content FROM resume_modules").get()!.content));
  expect(final).toMatchObject({ name: "agent1", email: "agent2@example.com", phone: "web" });
  expect(db.prepare("SELECT snapshot FROM resume_versions").all()).toEqual(frozen);
  expect(db.prepare("SELECT submitted_resume,submitted_jd FROM applications WHERE id=?").get(appId)).toEqual(submission);
});

it("requires choices for the same field and fresh comparison after a further edit; never writes on preview", async () => {
  const base = await resumeBase(), old = base.original.modules[0];
  await webResume({ ...old.content, name: "web" });
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { modules: [{ ...old, content: { ...old.content, name: "mine", email: "new" } }] } };
  const result = (await full("preview_resume_draft_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 1, prepared: null });
  expect(result.safeProposal.modules[0].content).toMatchObject({ name: "web", email: "new" });
  const choice = { path: result.conflicts[0].path, take: "proposed" };
  await fail("preview_resume_draft_rebase", { ...input, choices: [choice] }, "INVALID_ARGUMENT");
  const resolved = (await full("preview_resume_draft_rebase", { ...input, expectedRevision: result.currentRevision, choices: [choice] })).value;
  const preview = await full(resolved.prepared.tool, resolved.prepared.arguments);
  await webResume({ ...old.content, name: "web2" });
  await fail("save_resume_draft_edit", { ...resolved.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "stale-after-preview" }, "CONFLICT");
  await fail("preview_resume_draft_rebase", { ...input, expectedRevision: result.currentRevision, choices: [choice] }, "CONFLICT");
});

it("merges application fields and recovers save after reconnect without altering first submission", async () => {
  const base = await appBase(), submission = db.prepare("SELECT submitted_resume,submitted_jd FROM applications WHERE id=?").get(appId);
  await webApplication({ notes: "web note" });
  const input = { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { jd: "mine jd" } };
  const r = (await full("preview_application_rebase", input)).value;
  expect(r.unresolved).toBe(0); expect(r.safeProposal.fields).toEqual({ jd: "mine jd" });
  const before = db.prepare("SELECT * FROM applications WHERE id=?").get(appId);
  const preview = await full(r.prepared.tool, r.prepared.arguments);
  expect(db.prepare("SELECT * FROM applications WHERE id=?").get(appId)).toEqual(before);
  const args = { ...r.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "application-reconnect" };
  await ok("save_application_edit", args);
  const client2 = await connect(); await ok("save_application_edit", args, client2);
  expect(db.prepare("SELECT notes,jd FROM applications WHERE id=?").get(appId)).toEqual({ notes: "web note", jd: "mine jd" });
  expect(db.prepare("SELECT submitted_resume,submitted_jd FROM applications WHERE id=?").get(appId)).toEqual(submission);
  expect(db.prepare("SELECT count(*) n FROM mcp_creation_receipts WHERE tool='save_application_edit'").get()!.n).toBe(1);
});

it.each(["omitted", "echoed", "peer edit"])("preserves a historical termination reason and batch when editing independent text (%s)", async mode => {
  await webApplication({ stage: "rejected", terminal_stage: "resume_screening", terminal_reason: "reason" });
  const originalReason = " archived reason ";
  const batch = " archived batch ";
  db.prepare("UPDATE applications SET terminal_reason=?, batch_name=? WHERE id=?").run(originalReason, batch, appId);
  const base = await appBase();
  const currentReason = mode === "peer edit" ? "peer changed the reason" : originalReason;
  if (mode === "peer edit") await webApplication({ terminal_reason: currentReason });
  const history = db.prepare("SELECT * FROM application_stage_history WHERE application_id=? ORDER BY id");
  const before = history.all(appId);
  const proposed = { notes: " new notes ", jd: " new JD ", ...(mode !== "omitted" && { terminal_reason: originalReason }) };
  const ready = (await full("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed })).value;
  expect(ready).toMatchObject({ unresolved: 0, blockers: [], safeBlockers: [], proposed: { lifecycle: { terminal_reason: originalReason } } });
  expect(ready.prepared.arguments.fields).toEqual({ notes: "new notes", jd: "new JD" });
  const preview = await full(ready.prepared.tool, ready.prepared.arguments);
  await ok("save_application_edit", { ...ready.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "normalize-direct-text" });
  expect(db.prepare("SELECT terminal_reason,batch_name,notes,jd FROM applications WHERE id=?").get(appId))
    .toEqual({ terminal_reason: currentReason, batch_name: batch, notes: "new notes", jd: "new JD" });
  expect(history.all(appId)).toEqual(before);
});

it("normalizes a genuinely edited termination reason through comparison, preview and save", async () => {
  await webApplication({ stage: "rejected", terminal_stage: "resume_screening", terminal_reason: "original" });
  const base = await appBase();
  const input = { mode: "rebase", applicationId: appId, baseToken: base.baseToken };
  const ready = (await full("preview_application_rebase", { ...input, proposed: { terminal_reason: "  revised reason\n" } })).value;
  expect(ready).toMatchObject({ unresolved: 0, blockers: [], prepared: { arguments: { fields: { terminal_reason: "revised reason" } } } });
  const preview = await full(ready.prepared.tool, ready.prepared.arguments);
  await ok("save_application_edit", { ...ready.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "edit-reason-explicitly" });
  expect(db.prepare("SELECT terminal_reason FROM applications WHERE id=?").get(appId)!.terminal_reason).toBe("revised reason");
  expect(db.prepare("SELECT reason FROM application_stage_history WHERE application_id=? ORDER BY id DESC LIMIT 1").get(appId)!.reason).toBe("revised reason");
});

it.each([false, true])("preserves echoed historical application text when a peer edit is %s", async (peerEdit) => {
  const original = { notes: "    Markdown code\n", jd: "  original JD\n" };
  db.prepare("UPDATE applications SET notes=?,jd=? WHERE id=?").run(original.notes, original.jd, appId);
  const base = await appBase();
  const current = peerEdit ? { notes: "peer notes", jd: "peer JD" } : original;
  if (peerEdit) await webApplication(current);
  const input = { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: original };
  const unchanged = (await full("preview_application_rebase", input)).value;
  expect(unchanged).toMatchObject({ unresolved: 0, blockers: [], noChanges: true });
  expect(unchanged.safeProposal.fields).toEqual({});
  const stageEdit = (await full("preview_application_rebase", { ...input, proposed: { ...original, stage: "interviewing" } })).value;
  expect(stageEdit).toMatchObject({ unresolved: 0, blockers: [], noChanges: false });
  expect(stageEdit.prepared.arguments.fields).toEqual({ stage: "interviewing" });
  const preview = await full(stageEdit.prepared.tool, stageEdit.prepared.arguments);
  await ok("save_application_edit", { ...stageEdit.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "preserve-echoed-text" });
  expect(db.prepare("SELECT notes,jd,stage FROM applications WHERE id=?").get(appId)).toEqual({ ...current, stage: "interviewing" });
});

it("keeps historical module labels unchanged or blocks edits that would silently rename them", async () => {
  db.prepare("UPDATE resume_modules SET label=? WHERE module_key='basic'").run(" 基本 ");
  const base = await resumeBase(), old = base.original.modules[0];
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { modules: [old] } };
  const unchanged = (await full("preview_resume_draft_rebase", input)).value;
  expect(unchanged).toMatchObject({ unresolved: 0, blockers: [], prepared: { arguments: { modules: [] } } });
  const bodyEdit = { ...old, content: { ...old.content, name: "mine" } };
  const blocked = (await full("preview_resume_draft_rebase", { ...input, proposed: { modules: [bodyEdit] } })).value;
  expect(blocked).toMatchObject({ unresolved: 0, prepared: null });
  expect(blocked.blockers.join()).toContain("名称会被正式编辑工具改写");
  expect(blocked.proposed.modules[0].label).toBe(old.label);
  expect(db.prepare("SELECT label FROM resume_modules WHERE module_key='basic'").get()!.label).toBe(old.label);
  const renamed = (await full("preview_resume_draft_rebase", { ...input, proposed: { modules: [{ ...bodyEdit, label: " 新名称 " }] } })).value;
  expect(renamed).toMatchObject({ unresolved: 0, blockers: [] });
  const preview = await full(renamed.prepared.tool, renamed.prepared.arguments);
  await ok("save_resume_draft_edit", { ...renamed.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "explicit-module-rename" });
  expect(db.prepare("SELECT label FROM resume_modules WHERE module_key='basic'").get()!.label).toBe("新名称");
  expect(JSON.parse(String(db.prepare("SELECT content FROM resume_modules WHERE module_key='basic'").get()!.content)).name).toBe("mine");
});

it("merges an echoed historical module label with a peer rename", async () => {
  db.prepare("UPDATE resume_modules SET label=? WHERE module_key='basic'").run(" 基本 ");
  const base = await resumeBase(), old = base.original.modules[0];
  db.prepare("UPDATE resume_modules SET label=? WHERE module_key='basic'").run("Peer name");
  const result = (await full("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: base.baseToken,
    proposed: { modules: [{ ...old, content: { ...old.content, name: "mine" } }] } })).value;
  expect(result).toMatchObject({ unresolved: 0, blockers: [] });
  const preview = await full(result.prepared.tool, result.prepared.arguments);
  await ok("save_resume_draft_edit", { ...result.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "peer-module-rename" });
  expect(db.prepare("SELECT label FROM resume_modules WHERE module_key='basic'").get()!.label).toBe("Peer name");
});

it("blocks a base choice when formal application editing would change its exact text", async () => {
  db.prepare("UPDATE applications SET notes=?,jd=? WHERE id=?").run(" old notes ", " old JD ", appId);
  const base = await appBase();
  await webApplication({ notes: "web notes", jd: "web JD" });
  const input = { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { notes: "mine", jd: "mine" } };
  const compared = (await full("preview_application_rebase", input)).value;
  expect(compared.unresolved).toBe(2);
  const resolved = (await full("preview_application_rebase", { ...input, expectedRevision: compared.currentRevision,
    choices: compared.conflicts.map((entry: Bag) => ({ path: entry.path, take: "base" })) })).value;
  expect(resolved).toMatchObject({ unresolved: 0, prepared: null, safeBlockers: [] });
  expect(resolved.blockers.length).toBeGreaterThan(0);
  expect(db.prepare("SELECT notes,jd FROM applications WHERE id=?").get(appId)).toEqual({ notes: "web notes", jd: "web JD" });
});

it("reports application same-field and lifecycle coupling conflicts and requires new preview", async () => {
  const base = await appBase(); await webApplication({ notes: "web", stage: "interviewing" });
  const input = { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { notes: "mine", stage: "rejected", terminal_stage: "resume_screening", terminal_reason: "reason" } };
  const r = (await full("preview_application_rebase", input)).value;
  expect(r.unresolved).toBe(2); expect(r.conflicts.map((v: Bag) => v.path)).toEqual([["notes"], ["lifecycle"]]);
  const resolved = (await full("preview_application_rebase", { ...input, expectedRevision: r.currentRevision,
    choices: r.conflicts.map((v: Bag) => ({ path: v.path, take: "proposed" })) })).value;
  const preview = await full(resolved.prepared.tool, resolved.prepared.arguments);
  await fail("save_application_edit", { ...resolved.prepared.arguments, fields: { notes: "tampered" }, previewToken: preview.previewToken, idempotencyKey: "tampered-preview" }, "CONFLICT");
  await webApplication({ notes: "later" });
  await fail("save_application_edit", { ...resolved.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "stale-app-preview" }, "CONFLICT");
});

it("binds base to source, workspace and generation and keeps it usable on a fresh server connection", async () => {
  const rb = await resumeBase(), ab = await appBase();
  const input = { mode: "rebase", resumeId: 1, baseToken: rb.baseToken, proposed: { title: "new", modules: [] } };
  await full("preview_resume_draft_rebase", input, await connect());
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(2,'other','','')");
  await fail("preview_resume_draft_rebase", { ...input, resumeId: 2 }, "CONFLICT");
  db.exec("UPDATE mcp_runtime_identity SET instance_id='different-workspace' WHERE id=1");
  await fail("preview_resume_draft_rebase", input, "CONFLICT");
  db.exec("UPDATE runtime_state SET data_generation='restored' WHERE id=1");
  await fail("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: ab.baseToken, proposed: { notes: "old" } }, "CONFLICT");
});

it("fails before reading sources when permissions are missing, even with a stolen valid token", async () => {
  const base = await resumeBase(), applicationBase = await appBase();
  const denied = await connect(new Set());
  const before = db.prepare("SELECT count(*) n FROM mcp_creation_receipts").get();
  for (const resumeId of [1, 999999]) {
    const result = await fail("preview_resume_draft_rebase", { mode: "rebase", resumeId, baseToken: base.baseToken, proposed: { modules: [] } }, "FORBIDDEN", denied);
    expect(JSON.stringify(result)).not.toContain("a@b.c");
  }
  await fail("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: applicationBase.baseToken, proposed: { notes: "test" } }, "FORBIDDEN", denied);
  expect(db.prepare("SELECT count(*) n FROM mcp_creation_receipts").get()).toEqual(before);
});

it("pages large Unicode comparisons losslessly, rejecting a cursor when source changes", async () => {
  const base = await appBase(), input = { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { notes: "😀中文".repeat(4000) }, page: { length: 3999 } };
  const value = (await full("preview_application_rebase", input)).value;
  expect(value.prepared.arguments.fields.notes).toBe(input.proposed.notes);
  const first = await ok("preview_application_rebase", input);
  await webApplication({ jd: "new" });
  await fail("preview_application_rebase", { ...input, page: { offset: first.nextOffset, expectedRevision: first.revision } }, "CONFLICT");
});

it("continues chunked captures and comparisons under a writer lock, and invalidates expired or reclaimed bases", async () => {
  const { previewResumeDraftRebase } = await import("@/lib/mcp-rebase");
  const { captureResumeDraft } = await import("@/lib/mcp-resume-draft");
  const { mcpContextRevision } = await import("@/lib/mcp-context");
  const { DatabaseSync } = await import("node:sqlite");
  const description = "履历😀".repeat(3000);
  const content = JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ id: String(i), school: "", degree: "", field: "", start: "", end: "", description })));
  const insert = db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,?,'education',?,?,?,'')");
  for (let i = 1; i <= 2; i++) insert.run("education-" + i, "Education " + i, i, content);
  const source = mcpContextRevision(captureResumeDraft(1));
  const capture = { mode: "capture" as const, choices: [], resumeId: 1, expectedRevision: source };
  const first = previewResumeDraftRebase(capture);
  expect(first.totalLength).toBeGreaterThan(1_000_000);
  const token = db.prepare("SELECT request_key FROM mcp_creation_receipts WHERE tool='rebase-base:resume'").get()!.request_key as string;
  expect(db.prepare("SELECT COUNT(*) n FROM mcp_operation_result_chunks WHERE request_key=?").get(token)!.n).toBeGreaterThan(1);
  const comparison = { mode: "rebase" as const, choices: [], resumeId: 1, baseToken: token, proposed: { title: "Updated", modules: [] } };
  const compared = previewResumeDraftRebase(comparison);
  // This changes the domain epoch without changing the captured draft fields.
  db.exec("UPDATE resume_modules SET updated_at='new module timestamp' WHERE resume_id=1");
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    db.exec("PRAGMA busy_timeout=1");
    writer.exec("BEGIN IMMEDIATE");
    for (const [input, initial] of [[capture, first], [comparison, compared]] as const) {
      const next = { offset: initial.nextOffset!, expectedRevision: initial.revision };
      expect(previewResumeDraftRebase({ ...input, page: next })).toMatchObject({ offset: next.offset, revision: initial.revision });
      expect(() => previewResumeDraftRebase({ ...input, page: { ...next, expectedRevision: "0".repeat(64) } })).toThrow("修订令牌");
      const selected = { ...input, expectedRevision: source,
        detail: { path: ["original", "modules", "1", "content", "0", "description"], offset: 4000 } };
      const part = previewResumeDraftRebase(selected);
      const tail = previewResumeDraftRebase({ ...selected, page: { offset: part.nextOffset!, expectedRevision: part.revision } });
      expect(JSON.parse(part.text + tail.text).text).toBe(description.slice(4000, 8000));
    }
    writer.exec("ROLLBACK");
    writer.exec("UPDATE resumes SET title='concurrent draft' WHERE id=1");
    expect(() => previewResumeDraftRebase(capture)).toThrow("草稿已变化");
    expect(() => previewResumeDraftRebase({ ...comparison, page: { offset: 4000, expectedRevision: compared.revision } })).toThrow("修订令牌");
    previewResumeDraftRebase(comparison);
    const receipt = db.prepare("SELECT created_at FROM mcp_creation_receipts WHERE request_key=?").get(token) as { created_at: string };
    writer.prepare("UPDATE mcp_creation_receipts SET created_at='2000-01-01' WHERE request_key=?").run(token);
    expect(() => previewResumeDraftRebase(comparison)).toThrow("过期");
    writer.prepare("UPDATE mcp_creation_receipts SET created_at=? WHERE request_key=?").run(receipt.created_at, token);
    writer.prepare("DELETE FROM mcp_operation_result_chunks WHERE request_key=? AND chunk_index=0").run(token);
    expect(() => previewResumeDraftRebase(comparison)).toThrow("缓存结果不完整");
  } finally { if (writer.isTransaction) writer.exec("ROLLBACK"); writer.close(); }
});

// The 32 MiB fixture exercises bounded previews, not a 5s end-to-end latency contract.
it("reads an oversized formal draft preview and its details on a WAL snapshot while a writer is active", async () => {
  const { captureResumeDraft, getResumeDraftContext, previewResumeDraftEdit } = await import("@/lib/mcp-resume-draft");
  const { mcpContextRevision } = await import("@/lib/mcp-context");
  const { DatabaseSync } = await import("node:sqlite");
  const description = "a😀" + "学".repeat(19_490);
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: String(i), school: "", degree: "", field: "", start: "", end: "", description }));
  const content = JSON.stringify(rows);
  const insert = db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,?,'education',?,?,?,'')");
  const modules = Array.from({ length: 12 }, (_, i) => {
    const key = "education-" + i, label = "Education " + i;
    insert.run(key, label, i + 1, content);
    return { key, type: "education" as const, label, content: [] };
  });
  expect(Buffer.byteLength(content) * modules.length).toBeGreaterThan(32 * 1024 * 1024);
  const source = mcpContextRevision(captureResumeDraft(1));
  const input = { resumeId: 1, expectedRevision: source, modules };
  const detail = { path: ["changes", 0, "before", "content", 0, "description"] };
  const writer = new DatabaseSync(path.join(directory, "resume-life.db"));
  try {
    db.exec("PRAGMA busy_timeout=1");
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("UPDATE resumes SET title='pending concurrent title' WHERE id=1");
    expect(JSON.parse(getResumeDraftContext(1, {}, true).text).sourceRevision).toBe(source);
    const first = previewResumeDraftEdit(input, {});
    expect(JSON.parse(first.text).representation).toBe("references");
    expect(previewResumeDraftEdit(input, { length: 50 }, { ...detail, offset: 3 }).previewToken).toBe(first.previewToken);
    expect(() => previewResumeDraftEdit(input, {}, { ...detail, offset: 2 })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    writer.exec("COMMIT");
    expect(() => previewResumeDraftEdit(input, {}, detail)).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
  } finally { if (writer.isTransaction) writer.exec("ROLLBACK"); writer.close(); }
}, 30_000);

it("persists oversized comparisons through the normal client and reads pinned conflict details", async () => {
  const rows = (size: number) => Array.from({ length: 50 }, (_, i) => ({ id: `row-${i}`, school: "school", degree: "", field: "", start: "", end: "", description: "a".repeat(size) }));
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,?,'education','Education',?,?, '')")
    .run(`education-${i}`, i + 1, JSON.stringify(rows(11_000)));
  const context = (await import("@/lib/mcp-resume-draft")).captureResumeDraft(1);
  const original = { title: context.resume.title, modules: context.modules.map(({ key, type, label, content }) => ({ key, type, label, content })),
    metadata: { template: context.resume.template, style_overrides: context.resume.style_overrides, base_version_id: context.resume.base_version_id,
      moduleOrder: context.modules.map(({ key, sort }) => ({ key, sort })), templateDefinition: context.template } };
  const { asJson, captureBase } = await import("@/lib/mcp-rebase");
  const captured = captureBase("resume", 1, (await import("@/lib/mcp-context")).mcpContextRevision(context), asJson(original));
  db.prepare("UPDATE resume_modules SET content=? WHERE type='education'").run(JSON.stringify(rows(19_000)));
  const longKey = "historical-" + "x".repeat(302);
  const legacyText = "unknown data 😀".repeat(600);
  let nested: unknown = legacyText;
  for (let i = 0; i < 35; i++) nested = { [longKey]: nested };
  db.prepare("UPDATE resume_modules SET content=? WHERE module_key='basic'").run(JSON.stringify({ name: "base", [longKey]: nested }));
  const server = (await import("./server")).createResumeLifeMcpServer({ writeEnabled: true, llmEnabled: false, allowlist: null, timeoutMs: 120_000 });
  const transportClient = new Client({ name: "large-rebase-client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await transportClient.connect(a);
  connections.push({ client: transportClient, server });
  const api = new ResumeLifeClient(transportClient);
  const store = openWorkflowStore(path.join(directory, "large-comparison.db"));
  const args = { mode: "rebase", resumeId: 1, baseToken: captured.baseToken,
    proposed: { modules: Array.from({ length: 3 }, (_, i) => ({ key: `education-${i}`, type: "education", label: "Education", content: [] })) } };
  try {
    const flow = { id: "oversized-rebase-report", steps: [{ id: "comparison", kind: "preview", tool: "preview_resume_draft_rebase", arguments: args }] };
    const result = await api.runWorkflow(flow, { store });
    expect(result.status).toBe("succeeded");
    const report = store.get(flow.id)!.journal.steps.comparison.result.value;
    expect(report).toMatchObject({ representation: "references", unresolved: 150, conflicts: { count: 150 }, prepared: null });
    const detailArgs = { ...args, expectedRevision: report.currentRevision, detail: report.conflicts.detail };
    const first = (await api.readContext("preview_resume_draft_rebase", detailArgs, true)).value;
    expect(first).toMatchObject({ type: "array", totalLength: 150, nextOffset: 50 });
    expect(first.items).toHaveLength(50);
    const conflict = (await api.readContext("preview_resume_draft_rebase", { ...detailArgs, detail: first.items[0].detail }, true)).value;
    expect(conflict.items.find((item: Bag) => item.key === "path").value).toEqual(["modules", "@key:education-0", "content", "@id:row-0"]);
    const textArgs = { ...detailArgs, detail: { path: ["conflicts", "0", "current", "value", "description"] } };
    let text = "", offset = 0;
    for (;;) {
      const section = (await api.readContext("preview_resume_draft_rebase", { ...textArgs, detail: { ...textArgs.detail, offset } }, true)).value;
      text += section.text;
      if (section.nextOffset === null) break;
      offset = section.nextOffset;
    }
    expect(text).toBe("a".repeat(19_000));
    let detail = { path: ["current", "modules", "0", "content"] as (string | number)[] };
    let legacy = (await api.readContext("preview_resume_draft_rebase", { ...detailArgs, detail }, true)).value;
    let visited = 0;
    while (legacy.type === "object") {
      const field = legacy.items.find((item: Bag) => item.key === longKey);
      expect(field?.detail).toBeDefined();
      detail = field.detail;
      expect(typeof detail.path.at(-1)).toBe("number");
      legacy = (await api.readContext("preview_resume_draft_rebase", { ...detailArgs, detail }, true)).value;
      visited++;
    }
    expect(visited).toBe(36);
    let legacyResult = legacy.text;
    while (legacy.nextOffset !== null) {
      legacy = (await api.readContext("preview_resume_draft_rebase", { ...detailArgs, detail: { ...detail, offset: legacy.nextOffset } }, true)).value;
      legacyResult += legacy.text;
    }
    expect(legacyResult).toBe(legacyText);
    await expect(api.readContext("preview_resume_draft_rebase", { ...args, detail: report.conflicts.detail }, true)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    db.prepare("UPDATE resumes SET title='changed' WHERE id=1").run();
    await expect(api.readContext("preview_resume_draft_rebase", detailArgs, true)).rejects.toMatchObject({ code: "CONFLICT" });
  } finally { store.close(); }
}, 60_000);

it("does not drop unknown current metadata, silently change module types or accept spoofed base", async () => {
  const base = await resumeBase(), old = base.original.modules[0];
  db.prepare("UPDATE resumes SET style_overrides=? WHERE id=1").run('{"fontSize":13}');
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { title: "title", modules: [] } };
  const r = (await full("preview_resume_draft_rebase", input)).value;
  expect(r).toMatchObject({ unresolved: 1, prepared: null }); expect(r.conflicts[0].reason).toBe("metadata-changed-use-current");
  const ack = (await full("preview_resume_draft_rebase", { ...input, expectedRevision: r.currentRevision, choices: [{ path: ["metadata"], take: "current" }] })).value;
  expect(ack.prepared.arguments.title).toBe("title");
  const typeChange = (await full("preview_resume_draft_rebase", { ...input, proposed: { modules: [{ key: "basic", type: "summary", label: "基本", content: { text: "type-change" } }] } })).value;
  expect(typeChange.prepared).toBeNull(); expect(typeChange.blockers.join()).toContain("类型");
  db.prepare("UPDATE resume_modules SET content=? WHERE resume_id=1").run(JSON.stringify({ ...old.content, futureMetadata: "retain" }));
  const unknown = (await full("preview_resume_draft_rebase", { ...input, proposed: { modules: [{ ...old, content: { ...old.content, name: "mine" } }] } })).value;
  expect(unknown.prepared).toBeNull(); expect(unknown.blockers.join()).toContain("字段");
  expect(unknown.safeProposal).toBeNull(); expect(unknown.safeBlockers.length).toBeGreaterThan(0);
  expect(JSON.stringify(unknown.current)).toContain("futureMetadata");
  const spoof = await call("preview_resume_draft_rebase", { ...input, base: base.original });
  expect(spoof.result.isError).toBe(true);
});

it.each(["resume", "module", "template", "zero-padded-template"])("invalidates a paged formal preview after a %s change", async kind => {
  db.exec("INSERT INTO resume_templates(id,name,style,created_at,updated_at) VALUES(1,'template','{}','',''); UPDATE resumes SET template='custom:1' WHERE id=1");
  if (kind === "zero-padded-template") db.exec("UPDATE resumes SET template='custom:01' WHERE id=1");
  const { previewResumeDraftEdit, captureResumeDraft } = await import("@/lib/mcp-resume-draft");
  const { mcpContextRevision } = await import("@/lib/mcp-context");
  const input = { resumeId: 1, expectedRevision: mcpContextRevision(captureResumeDraft(1)), modules: [] };
  const first = previewResumeDraftEdit(input, {});
  expect(previewResumeDraftEdit(input, {})).toEqual(first);
  if (kind === "resume") db.exec("UPDATE resumes SET title='changed' WHERE id=1");
  if (kind === "module") db.exec("UPDATE resume_modules SET label='changed' WHERE resume_id=1");
  if (kind === "template" || kind === "zero-padded-template") db.exec("UPDATE resume_templates SET style='{\"fontSize\":16}' WHERE id=1");
  expect(() => previewResumeDraftEdit(input, {})).toThrow(/变化/);
});

it("does not retain a formal preview built inside a rolled back transaction", async () => {
  const { previewResumeDraftEdit, captureResumeDraft } = await import("@/lib/mcp-resume-draft");
  const { mcpContextRevision } = await import("@/lib/mcp-context");
  const { inTransaction } = await import("@/lib/db");
  const original = { resumeId: 1, expectedRevision: mcpContextRevision(captureResumeDraft(1)), modules: [] };
  const first = previewResumeDraftEdit(original, {});
  let changed = original;
  expect(() => inTransaction(() => {
    db.exec("UPDATE resumes SET title='uncommitted' WHERE id=1");
    changed = { ...original, expectedRevision: mcpContextRevision(captureResumeDraft(1)) };
    previewResumeDraftEdit(changed, {});
    throw new Error("roll back");
  })).toThrow("roll back");
  expect(() => previewResumeDraftEdit(changed, {})).toThrow(/变化/);
  expect(previewResumeDraftEdit(original, {})).toEqual(first);
});

it("captures and edits a large valid resume through the default client without loading the full draft", async () => {
  const description = "中文😀".repeat(4500);
  const insert = db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,?,'education',?,?,?,'')");
  for (let i = 0; i < 10; i++) {
    const content = Array.from({ length: 49 }, (_, row) => ({ id: `row-${row}`, school: "School", degree: "", field: "", start: "", end: "", description }));
    insert.run(`education-${i}`, `Education ${i}`, i + 1, JSON.stringify(content));
  }
  const context = (await import("@/lib/mcp-resume-draft")).captureResumeDraft(1);
  expect(JSON.stringify(context).length).toBeGreaterThan(8 * 1024 * 1024);
  const server = (await import("./server")).createResumeLifeMcpServer({ writeEnabled: true, llmEnabled: false, allowlist: null, timeoutMs: 120_000 });
  const transportClient = new Client({ name: "large-base-client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await transportClient.connect(a);
  connections.push({ client: transportClient, server });
  const api = new ResumeLifeClient(transportClient);
  const basis = await api.readContext("get_resume_draft_context", { resumeId: 1, revisionOnly: true });
  expect(basis.value.sourceRevision).toBe((await import("@/lib/mcp-context")).mcpContextRevision(context));
  const captureArgs = { mode: "capture", resumeId: 1, expectedRevision: basis.value.sourceRevision };
  const captured = (await api.readContext("preview_resume_draft_rebase", captureArgs, true)).value;
  expect(captured).toMatchObject({ representation: "references", original: { detail: { path: ["original"] } } });
  expect((await api.readContext("preview_resume_draft_rebase", captureArgs, true)).value).toEqual(captured);
  expect(db.prepare("SELECT count(*) n FROM mcp_operation_result_chunks").get()!.n).toBeGreaterThan(2);
  let text = "", offset = 0;
  for (;;) {
    const detail = (await api.readContext("preview_resume_draft_rebase", { ...captureArgs,
      detail: { path: ["original", "modules", "1", "content", "0", "description"], offset } }, true)).value;
    text += detail.text;
    if (detail.nextOffset === null) break;
    offset = detail.nextOffset;
  }
  expect(text).toBe(description);
  const compared = (await api.readContext("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: captured.baseToken,
    proposed: { title: "Large resume 😀", modules: [] } }, true)).value;
  expect(compared).toMatchObject({ representation: "references", unresolved: 0, blockers: [] });
  const preview = await api.readContext(compared.prepared.tool, compared.prepared.arguments, true);
  await api.call("save_resume_draft_edit", { ...compared.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "large-resume-save" });
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()).toEqual({ title: "Large resume 😀" });
  expect(db.prepare("SELECT content FROM resume_modules WHERE module_key='education-0'").get()!.content)
    .toBe(JSON.stringify(context.modules[1]!.content));
  await expect(api.readContext("preview_resume_draft_rebase", { ...captureArgs, detail: { path: ["original"] } }, true)).rejects.toMatchObject({ code: "CONFLICT" });
  const clearedModules = context.modules.filter(module => module.type === "education")
    .map(({ key, type, label }) => ({ key, type, label, content: [] }));
  const clearing = (await api.readContext("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: captured.baseToken,
    proposed: { modules: clearedModules } }, true)).value;
  expect(clearing).toMatchObject({ blockers: [], unresolved: 0 });
  const clearPreview = await api.readContext(clearing.prepared.tool, clearing.prepared.arguments, true);
  expect(clearPreview.value).toMatchObject({ representation: "references", changes: { detail: { path: ["changes"] } } });
  const changeList = await api.readContext(clearing.prepared.tool, {
    ...clearing.prepared.arguments, detail: clearPreview.value.changes.detail,
  }, true);
  expect(changeList.previewToken).toBe(clearPreview.previewToken);
  expect(changeList.value).toMatchObject({ type: "array", totalLength: 10, nextOffset: null });
  expect(changeList.value.items).toHaveLength(10);
  let beforeText = "", beforeOffset = 0;
  for (;;) {
    const part = await api.readContext(clearing.prepared.tool, { ...clearing.prepared.arguments,
      detail: { path: ["changes", "0", "before", "content", "0", "description"], offset: beforeOffset } }, true);
    expect(part.previewToken).toBe(clearPreview.previewToken);
    beforeText += part.value.text;
    if (part.value.nextOffset === null) break;
    beforeOffset = part.value.nextOffset;
  }
  expect(beforeText).toBe(description);
  const finalChange = await api.readContext(clearing.prepared.tool, { ...clearing.prepared.arguments,
    detail: { path: ["changes", "9", "after"] } }, true);
  expect(finalChange.value.value.content).toEqual([]);
  const workflowStore = openWorkflowStore(path.join(directory, "large-clear-workflow.sqlite"));
  try {
    const flow = { id: "large-resume-clear-workflow", steps: [
      { id: "preview", kind: "preview", tool: clearing.prepared.tool, arguments: clearing.prepared.arguments },
      { id: "saved", kind: "write", tool: "save_resume_draft_edit", arguments: { ...clearing.prepared.arguments,
        previewToken: "$steps.preview.previewToken" } },
    ] };
    const paused = await api.runWorkflow(flow, { store: workflowStore, pauseAfter: "preview" });
    expect(paused.status).toBe("paused");
    expect(paused.results.preview.value.changes).toHaveLength(10);
    expect(paused.results.preview.value.changes[0].before.content[0].description).toBe(description);
    expect(paused.results.preview.value.changes[9].after.content).toEqual([]);
    expect(db.prepare("SELECT content FROM resume_modules WHERE module_key='education-0'").get()!.content)
      .toBe(JSON.stringify(context.modules[1]!.content));
    expect((await api.runWorkflow(flow, { store: workflowStore, resume: true })).status).toBe("succeeded");
  } finally { workflowStore.close(); }
  expect(db.prepare("SELECT content FROM resume_modules WHERE type='education'").all()).toEqual(Array.from({ length: 10 }, () => ({ content: "[]" })));
  await expect(api.readContext(clearing.prepared.tool, { ...clearing.prepared.arguments,
    detail: clearPreview.value.changes.detail }, true)).rejects.toMatchObject({ code: "CONFLICT" });
}, 180_000);

it.each(["\uD83D", "\uDC00"])("rejects malformed Unicode names before preview or save (%j)", async malformed => {
  const base = await resumeBase();
  const revision = (await full("get_resume_draft_context", { resumeId: 1 })).revision;
  for (const edit of [{ title: `Title${malformed}`, modules: [] },
    { modules: [{ ...base.original.modules[0], label: `Name${malformed}` }] }]) {
    expect((await call("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: edit })).result.isError).toBe(true);
    expect((await call("preview_resume_draft_edit", { resumeId: 1, expectedRevision: revision, ...edit })).result.isError).toBe(true);
  }
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()).toEqual({ title: "resume" });
});

it("preserves complete emoji in rebase titles and module labels through SQLite", async () => {
  const base = await resumeBase();
  const compared = (await full("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: base.baseToken,
    proposed: { title: "Resume 😀", modules: [{ ...base.original.modules[0], label: "基本 😀" }] } })).value;
  expect(compared.blockers).toEqual([]);
  const preview = await full(compared.prepared.tool, compared.prepared.arguments);
  await ok("save_resume_draft_edit", { ...compared.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "unicode-resume-save" });
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()).toEqual({ title: "Resume 😀" });
  expect(db.prepare("SELECT label FROM resume_modules WHERE module_key='basic'").get()).toEqual({ label: "基本 😀" });
});

it.each([false, true])("preserves an unchanged raw title while editing content (concurrent rename=%s)", async concurrent => {
  const title = " old title ", currentTitle = concurrent ? " peer title " : title;
  db.prepare("UPDATE resumes SET title=? WHERE id=1").run(title);
  const base = await resumeBase(), old = base.original.modules[0];
  if (concurrent) db.prepare("UPDATE resumes SET title=? WHERE id=1").run(currentTitle);
  const resolved = (await full("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: base.baseToken,
    proposed: { title, modules: [{ ...old, content: { ...old.content, name: "changed" } }] } })).value;
  expect(resolved).toMatchObject({ unresolved: 0, blockers: [], safeBlockers: [], proposed: { title } });
  expect(resolved.prepared.arguments).not.toHaveProperty("title");
  expect(resolved.safeProposal).toEqual(resolved.prepared.arguments);
  const preview = await full(resolved.prepared.tool, resolved.prepared.arguments);
  await ok("save_resume_draft_edit", { ...resolved.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "unchanged-raw-title" });
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()!.title).toBe(currentTitle);
  expect(JSON.parse(String(db.prepare("SELECT content FROM resume_modules WHERE module_key='basic'").get()!.content)).name).toBe("changed");
});

it("normalizes an explicit title rename while preserving the peer's content edit", async () => {
  db.prepare("UPDATE resumes SET title=? WHERE id=1").run(" old title ");
  const base = await resumeBase(), old = base.original.modules[0];
  await webResume({ ...old.content, phone: "peer phone" });
  const resolved = (await full("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: base.baseToken,
    proposed: { title: " new title " } })).value;
  expect(resolved).toMatchObject({ unresolved: 0, blockers: [], safeBlockers: [], proposed: { title: "new title" } });
  expect(resolved.prepared.arguments).toMatchObject({ title: "new title", modules: [] });
  expect(resolved.safeProposal).toEqual(resolved.prepared.arguments);
  const preview = await full(resolved.prepared.tool, resolved.prepared.arguments);
  await ok("save_resume_draft_edit", { ...resolved.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "explicit-raw-title-rename" });
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()!.title).toBe("new title");
  expect(JSON.parse(String(db.prepare("SELECT content FROM resume_modules WHERE module_key='basic'").get()!.content)).phone).toBe("peer phone");
});

it("saves a module edit near the request limit without spending budget on an unchanged title", async () => {
  const title = "T".repeat(200);
  db.prepare("UPDATE resumes SET title=? WHERE id=1").run(title);
  const base = await resumeBase();
  const skills = { key: "skills", type: "skills", label: "Skills", content: { items: [...Array<string>(6).fill("x".repeat(20_000)), ""] } };
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { modules: [skills] } };
  const saveEnvelope = { resumeId: 1, expectedRevision: base.sourceRevision, modules: [skills], previewToken: "0".repeat(64), idempotencyKey: "k".repeat(128) };
  skills.content.items[6] = "y".repeat(127_950 - JSON.stringify(saveEnvelope).length);
  const { inputWithinBudget } = await import("@/lib/mcp-input-budget");
  expect(inputWithinBudget(input)).toBe(true);
  const resolved = (await full("preview_resume_draft_rebase", input)).value;
  expect(resolved).toMatchObject({ unresolved: 0, blockers: [], safeBlockers: [] });
  expect(resolved.prepared.arguments).not.toHaveProperty("title");
  const preview = await full(resolved.prepared.tool, resolved.prepared.arguments);
  const save = { ...resolved.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "k".repeat(128) };
  expect(inputWithinBudget(save)).toBe(true);
  expect(inputWithinBudget({ ...save, title })).toBe(false);
  await ok("save_resume_draft_edit", save);
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()!.title).toBe(title);
  expect(JSON.parse(String(db.prepare("SELECT content FROM resume_modules WHERE module_key='skills'").get()!.content))).toEqual(skills.content);
});

it("rebases a near-limit module proposal whose preview has a separate paging budget", async () => {
  const base = await resumeBase();
  const modules = Array.from({ length: 10 }, (_, index) => ({
    key: `skills-${index}`, type: "skills", label: `Skills ${index}`,
    content: { items: Array<string>(index === 0 ? 96 : 93).fill("TypeScript") },
  }));
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { modules } };
  const { toolInputWithinBudget } = await import("@/lib/mcp-rebase-types");
  const { inputWithinBudget } = await import("@/lib/mcp-input-budget");
  expect(toolInputWithinBudget("preview_resume_draft_rebase", input)).toBe(true);
  const resolved = (await full("preview_resume_draft_rebase", input)).value;
  expect(resolved).toMatchObject({ unresolved: 0, blockers: [], safeBlockers: [] });
  const args = { ...resolved.prepared.arguments, page: { offset: 0, length: 4000, expectedRevision: "0".repeat(64) } };
  expect(inputWithinBudget(args)).toBe(false);
  expect(toolInputWithinBudget("preview_resume_draft_edit", args)).toBe(true);
  const preview = await full(resolved.prepared.tool, resolved.prepared.arguments);
  const save = { ...resolved.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "k".repeat(128) };
  expect(toolInputWithinBudget("save_resume_draft_edit", save)).toBe(true);
  await ok("save_resume_draft_edit", save);
  for (const skillModule of modules) {
    expect(JSON.parse(String(db.prepare("SELECT content FROM resume_modules WHERE module_key=?").get(skillModule.key)!.content))).toEqual(skillModule.content);
  }
});

it("preserves a legacy title through the catalog preview and save and blocks restoring it over a different title", async () => {
  const title = "旧".repeat(201);
  db.prepare("UPDATE resumes SET title=? WHERE id=1").run(title);
  const base = await resumeBase(), old = base.original.modules[0];
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { modules: [{ ...old, content: { ...old.content, name: "changed" } }] } };
  const resolved = (await full("preview_resume_draft_rebase", input)).value;
  expect(resolved).toMatchObject({ unresolved: 0, blockers: [], safeBlockers: [] });
  expect(resolved.prepared.arguments).not.toHaveProperty("title");
  expect(resolved.safeProposal).toEqual(resolved.prepared.arguments);
  const catalog = (await import("./runtime-workflow-catalog")).MCP_RUNTIME_WORKFLOWS;
  const [previewStep, saveStep] = catalog.find(f => f.id === "resume-conflict-resolution")!.steps.slice(-2);
  const variables = { resumeId: 1, resolved, persisted: { saveKey: "legacy-title-save" } };
  const previewArgs = bindInputs(previewStep!.inputs, variables, previewStep!.optionalInputs);
  expect(previewArgs).toEqual(resolved.prepared.arguments);
  const preview = await full(previewStep!.tool, previewArgs);
  await ok(saveStep!.tool, bindInputs(saveStep!.inputs, { ...variables, preview }, saveStep!.optionalInputs));
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()!.title).toBe(title);
  expect(JSON.parse(String(db.prepare("SELECT content FROM resume_modules WHERE module_key='basic'").get()!.content)).name).toBe("changed");

  db.prepare("UPDATE resumes SET title='web' WHERE id=1").run();
  const change = { ...input, proposed: { title: "agent" } };
  const conflict = (await full("preview_resume_draft_rebase", change)).value;
  const restored = (await full("preview_resume_draft_rebase", { ...change, expectedRevision: conflict.currentRevision, choices: [{ path: ["title"], take: "base" }] })).value;
  expect(restored).toMatchObject({ unresolved: 0, prepared: null, safeBlockers: [] });
  expect(restored.safeProposal).not.toHaveProperty("title");
  expect(restored.blockers.join()).toContain("标题");
});

it("preserves the peer's exact module label when previewing another edit", async () => {
  const base = await resumeBase(), old = base.original.modules[0], label = " edited on peer ";
  db.prepare("UPDATE resume_modules SET label=? WHERE module_key='basic'").run(label);
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { modules: [{ ...old, content: { ...old.content, name: "mine" } }] } };
  const result = (await full("preview_resume_draft_rebase", input)).value;
  expect(result).toMatchObject({ unresolved: 0, prepared: null, safeProposal: null });
  expect(result.blockers.join()).toContain("名称");
  expect(result.safeBlockers).toEqual(result.blockers);
  const independent = (await full("preview_resume_draft_rebase", { ...input, proposed: { title: "independent" } })).value;
  expect(independent.prepared.arguments.modules).toEqual([]);
  const preview = await full(independent.prepared.tool, independent.prepared.arguments);
  await ok("save_resume_draft_edit", { ...independent.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "independent-label-check" });
  expect(db.prepare("SELECT label FROM resume_modules WHERE module_key='basic'").get()!.label).toBe(label);
});

it("blocks application and resume base choices that cannot fit a formal request", async () => {
  const large = "\u0001".repeat(11_000);
  await webApplication({ jd: large, notes: large });
  const application = await appBase();
  await webApplication({ jd: "web", notes: "web" });
  const appInput = { mode: "rebase", applicationId: appId, baseToken: application.baseToken, proposed: { notes: "agent", jd: "agent" } };
  const firstApp = (await full("preview_application_rebase", appInput)).value;
  const restoredApp = (await full("preview_application_rebase", { ...appInput, expectedRevision: firstApp.currentRevision,
    choices: ["jd", "notes"].map(field => ({ path: [field], take: "base" })) })).value;
  expect(restoredApp.unresolved).toBe(0);
  expect(restoredApp.prepared === null).toBe(true);
  expect(restoredApp.blockers).toContain("合并后的投递修改超过 MCP 请求上限");

  const skills = { key: "skills", type: "skills", label: "Skills", content: { items: ["agent"] } };
  db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,'skills','skills','Skills',1,?,'')").run(JSON.stringify({ items: [large, large] }));
  const resume = await resumeBase();
  db.prepare("UPDATE resume_modules SET content=? WHERE module_key='skills'").run(JSON.stringify({ items: ["web"] }));
  const draftInput = { mode: "rebase", resumeId: 1, baseToken: resume.baseToken, proposed: { modules: [skills] } };
  const firstDraft = (await full("preview_resume_draft_rebase", draftInput)).value;
  const restoredDraft = (await full("preview_resume_draft_rebase", { ...draftInput, expectedRevision: firstDraft.currentRevision,
    choices: [{ path: ["modules", "@key:skills", "content", "items"], take: "base" }] })).value;
  expect(restoredDraft.unresolved).toBe(0);
  expect(restoredDraft.prepared === null).toBe(true);
  expect(restoredDraft.blockers).toContain("合并后的简历修改超过 MCP 请求上限");
});

it("preserves stable entry/subitem IDs through actual rebase and save and surfaces delete/edit", async () => {
  const work = { key: "work", type: "work", label: "工作", content: [{ id: "entry-a", company: "A", title: "base", start: "", end: "", description: "base", subItems: [{ id: "sub-a", label: "label", value: "base" }] }] };
  db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,'work','work','工作',1,?,'')").run(JSON.stringify(work.content));
  const base = await resumeBase();
  const current = structuredClone(work.content); current[0]!.company = "Web company"; current[0]!.subItems[0]!.label = "Web label";
  db.prepare("UPDATE resume_modules SET content=? WHERE module_key='work'").run(JSON.stringify(current));
  const proposed = structuredClone(work); proposed.content[0]!.title = "Agent title"; proposed.content[0]!.subItems[0]!.value = "Agent value";
  const input = { mode: "rebase", resumeId: 1, baseToken: base.baseToken, proposed: { modules: [proposed] } };
  const result = (await full("preview_resume_draft_rebase", input)).value;
  expect(result.prepared).not.toBeNull(); const preview = await full(result.prepared.tool, result.prepared.arguments);
  await ok("save_resume_draft_edit", { ...result.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "stable-array-save" });
  const saved = JSON.parse(String(db.prepare("SELECT content FROM resume_modules WHERE module_key='work'").get()!.content));
  expect(saved).toMatchObject([{ id: "entry-a", company: "Web company", title: "Agent title", subItems: [{ id: "sub-a", label: "Web label", value: "Agent value" }] }]);
  db.prepare("UPDATE resume_modules SET content='[]' WHERE module_key='work'").run();
  const deleted = (await full("preview_resume_draft_rebase", input)).value;
  expect(deleted.conflicts[0]).toMatchObject({ reason: "delete-edit", path: ["modules", "@key:work", "content", "@id:entry-a"] });
});

it("refuses to silently remove unknown base fields or normalize away an intended description edit", async () => {
  const old = (await resumeBase()).original.modules[0];
  db.prepare("UPDATE resume_modules SET content=? WHERE module_key='basic'").run(JSON.stringify({ ...old.content, future: "metadata" }));
  const base = await resumeBase();
  const result = (await full("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: base.baseToken,
    proposed: { modules: [{ ...old, content: { ...old.content, name: "mine" } }] } })).value;
  expect(result.prepared).toBeNull(); expect(result.blockers.join()).toContain("来源");
  const work = { key: "work", type: "work", label: "工作", content: [{ id: "a", company: "A", title: "T", start: "", end: "", description: "old", descriptionItems: ["old"] }] };
  db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(1,'work','work','工作',1,?,'')").run(JSON.stringify(work.content));
  const wb = await resumeBase(); work.content[0]!.description = "mine";
  const r = (await full("preview_resume_draft_rebase", { mode: "rebase", resumeId: 1, baseToken: wb.baseToken, proposed: { modules: [work] } })).value;
  expect(r.prepared).toBeNull(); expect(r.blockers.join()).toContain("规范化");
});

it("invalidates base and committed replay after actual backup restore; newly captured base works", async () => {
  const base = await appBase();
  const r = (await full("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { notes: "new" } })).value;
  const preview = await full(r.prepared.tool, r.prepared.arguments);
  const args = { ...r.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "restore-replay-test" };
  await ok("save_application_edit", args);
  const { createBackupRecordStream } = await import("@/lib/backup-records"), { stageBackupRecordStream } = await import("@/lib/backup-staging"), { restoreAllData } = await import("@/lib/backup");
  const staged = await stageBackupRecordStream(createBackupRecordStream(db), db);
  try { restoreAllData(staged, true); } finally { staged.dispose(); }
  await fail("save_application_edit", args, "CONFLICT");
  await fail("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { notes: "old" } }, "CONFLICT");
  const fresh = await appBase(); expect(fresh.binding).not.toBe(base.binding);
});

it("can capture the same unchanged source after cache TTL expires without reviving the old token", async () => {
  const base = await appBase();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 169 * 3600000);
  await fail("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { notes: "old" } }, "NOT_FOUND");
  const fresh = await appBase(); expect(fresh.baseToken).not.toBe(base.baseToken);
});

it("requires preview capability for application save and rejects a mismatched published resume binding", async () => {
  const base = await appBase();
  const r = (await full("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { notes: "mine" } })).value;
  const preview = await full(r.prepared.tool, r.prepared.arguments);
  const denied = await connect(new Set(["get_application"]));
  await fail("save_application_edit", { ...r.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: "denied-preview-save" }, "FORBIDDEN", denied);
  const bad = (await full("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed: { resume_id: 1, resume_version_id: 999999 } })).value;
  expect(bad.prepared).toBeNull(); expect(bad.blockers.length).toBeGreaterThan(0);
  expect(bad.safeProposal).toBeNull();
  expect(db.prepare("SELECT count(*) n FROM mcp_creation_receipts WHERE tool='save_application_edit'").get()!.n).toBe(0);
});

it.each([{ resume_id: 1, resume_version_id: null }, { resume_version_id: null }])("rejects an implicit latest-version switch in application rebase: %j", async proposed => {
  const base = await appBase();
  const before = db.prepare("SELECT * FROM applications WHERE id=?").get(appId);
  const latest = (await import("@/lib/resume-versions")).publishResumeVersion(1, { name: "later publication" });
  expect(latest.id).not.toBe(base.original.resume.resume_version_id);
  await fail("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed }, "INVALID_ARGUMENT");
  expect(db.prepare("SELECT * FROM applications WHERE id=?").get(appId)).toEqual(before);
});

it("preserves explicit application version selection and complete resume unbinding", async () => {
  const latest = (await import("@/lib/resume-versions")).publishResumeVersion(1, { name: "explicit publication" });
  for (const proposed of [{ resume_id: 1, resume_version_id: latest.id }, { resume_id: null }]) {
    const base = await appBase();
    const comparison = (await full("preview_application_rebase", { mode: "rebase", applicationId: appId, baseToken: base.baseToken, proposed })).value;
    expect(comparison.unresolved).toBe(0);
    const preview = await full(comparison.prepared.tool, comparison.prepared.arguments);
    const expected = { resume_id: proposed.resume_id, resume_version_id: proposed.resume_id === null ? null : latest.id };
    expect(preview.value.after.resume).toEqual(expected);
    await ok("save_application_edit", { ...comparison.prepared.arguments, previewToken: preview.previewToken, idempotencyKey: `explicit-resume-${proposed.resume_id}` });
    expect(db.prepare("SELECT resume_id,resume_version_id FROM applications WHERE id=?").get(appId)).toEqual(expected);
  }
});
