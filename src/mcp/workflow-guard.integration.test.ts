import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { ResumeLifeClient } from "../../examples/mcp/client.mjs";
import { openWorkflowStore } from "../../examples/mcp/workflow-store.mjs";
import { runWorkflow } from "../../examples/mcp/workflow-runner.mjs";
import { WORKFLOW_RECEIPT_MISSING } from "./workflow-binding.mjs";
import { MCP_INPUT_MAX_CHARS } from "../lib/mcp-input-budget";
import { examplePortrait } from "../../examples/mcp/workflow.mjs";

let directory: string, db: DatabaseSync, client: ResumeLifeClient, store: ReturnType<typeof openWorkflowStore>;
beforeEach(async () => {
  vi.resetModules();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-workflow-guard-"));
  vi.stubEnv("RESUME_LIFE_DATA_DIR", path.join(directory, "data"));
  db = (await import("@/lib/db")).getDb();
  client = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "data"), preset: "authoring" });
  store = openWorkflowStore(path.join(directory, "journal.db"));
});
afterEach(async () => {
  await client?.close(); store?.close(); db?.close(); vi.unstubAllEnvs();
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("resume-workflow-guard-")) throw new Error("Unsafe cleanup");
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("only recovers the original committed request and rejects a changed workspace", async () => {
  const { workspaceBinding } = await client.call("get_mcp_status");
  const args = { name: "receipt sample", idempotencyKey: "receipt-only-project" };
  const replay = { workspaceBinding, receiptOnly: true };
  await expect(client.call("create_project", args, replay)).rejects.toMatchObject({ code: "NOT_FOUND", message: WORKFLOW_RECEIPT_MISSING, retryable: false });
  expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 0 });
  const saved = await client.call("create_project", args, { workspaceBinding });
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM projects WHERE id=?").run(saved.id);
    await expect(client.call("create_project", args, replay)).resolves.toEqual(saved);
    await expect(client.call("create_project", { ...args, name: "different payload" }, replay)).rejects.toMatchObject({ code: "CONFLICT" });
  } finally { db.exec("ROLLBACK"); }
  await expect(client.call("create_project", args, { ...replay, workspaceBinding: "0".repeat(64) })).rejects.toMatchObject({ code: "CONFLICT" });
  db.prepare("UPDATE mcp_creation_receipts SET generation='obsolete' WHERE tool='create_project'").run();
  await expect(client.call("create_project", args, replay)).rejects.toMatchObject({ code: "CONFLICT" });
  await client.close();
  client = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "data"), preset: "authoring", allowedTools: ["get_mcp_status"] });
  await expect(client.call("create_project", args, replay)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 1 });
}, 30_000);

it("reads committed upload and batch results while another connection holds the writer lock", async () => {
  await client.close();
  client = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "data"), preset: "collaboration" });
  const { workspaceBinding } = await client.call("get_mcp_status");
  const replay = { workspaceBinding, receiptOnly: true };
  const upload = { filename: "sample.txt", purpose: "resume", byteLength: 5, sha256: "a".repeat(64), idempotencyKey: "locked-upload-receipt" };
  const savedUpload = await client.call("begin_mcp_upload", upload);
  const proposal = { direction: "SQL", kind: "tech", text: "How do WAL snapshots work?" };
  const { previewToken } = await client.call("preview_bank_import", proposal);
  const batch = { ...proposal, previewToken, idempotencyKey: "locked-bank-receipt" };
  const savedBatch = await client.call("save_bank_import", batch);
  db.exec("BEGIN IMMEDIATE");
  try {
    await expect(client.call("begin_mcp_upload", upload, replay)).resolves.toEqual(savedUpload);
    await expect(client.call("save_bank_import", batch, replay)).resolves.toEqual(savedBatch);
    await expect(client.call("save_bank_import", { ...batch, idempotencyKey: "uncommitted-bank-key" }, replay))
      .rejects.toMatchObject({ code: "NOT_FOUND", message: WORKFLOW_RECEIPT_MISSING });
  } finally { db.exec("ROLLBACK"); }
}, 30_000);

it("retains a read-only receipt snapshot across awaits and detects a concurrent generation change", async () => {
  const { dataGeneration, getDb, inTransaction, withReadSnapshot } = await import("@/lib/db");
  const { withDataGenerationScope } = await import("@/lib/data-generation");
  const { withMcpReceiptReplay } = await import("@/lib/mcp-receipt-replay");
  const args = { name: "Original", idempotencyKey: "async-project-receipt" };
  const project = await client.call("create_project", args);
  const readName = (connection: DatabaseSync) => connection.prepare("SELECT name FROM projects WHERE id=?").get(project.id);
  for (const restored of [false, true]) {
    const before = readName(db);
    const pending = withDataGenerationScope(() => withMcpReceiptReplay("create_project", args, async () => {
      const reader = getDb();
      expect(reader).not.toBe(db);
      expect(inTransaction(() => readName(getDb()))).toEqual(before);
      expect(() => inTransaction(() => getDb().prepare("UPDATE projects SET name='Unexpected' WHERE id=?").run(project.id))).toThrow();
      await Promise.resolve();
      expect(withReadSnapshot(readName)).toEqual(before);
    }), dataGeneration(db));
    db.prepare("UPDATE projects SET name='Updated' WHERE id=?").run(project.id);
    if (restored) db.exec("INSERT INTO runtime_state(id,data_generation) VALUES(1,'restored-while-reading') ON CONFLICT(id) DO UPDATE SET data_generation=excluded.data_generation");
    if (restored) await expect(pending).rejects.toMatchObject({ name: "DataGenerationConflictError" });
    else await expect(pending).resolves.toBeUndefined();
    expect(getDb()).toBe(db);
  }
});

it("confirms receipt-only metadata with an explicit read-only status probe", async () => {
  const { workspaceBinding } = await client.call("get_mcp_status");
  const args = { requireWorkspaceBinding: true, requireReceiptReplay: true };
  await expect(client.call("get_mcp_status", args, { workspaceBinding, receiptOnly: true }))
    .resolves.toMatchObject({ workspaceBinding, requestBindingVerified: true, requestReceiptReplayVerified: true });
  await expect(client.call("get_mcp_status", args, { workspaceBinding })).rejects.toMatchObject({ code: "CONFIGURATION" });
  await expect(client.call("get_mcp_status", args)).rejects.toMatchObject({ code: "CONFIGURATION" });
  await expect(client.call("get_mcp_status", { requireWorkspaceBinding: true }, { workspaceBinding, receiptOnly: true }))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await expect(client.call("list_projects", { requireReceiptReplay: true }, { workspaceBinding, receiptOnly: true }))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await expect(client.call("get_mcp_status", { ...args, receiptLookup: { tool: "get_mcp_status", arguments: args } }, { workspaceBinding, receiptOnly: true }))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  const original = { source: { extractionKey: "original-extraction", target: { kind: "resume" } }, expectedRevision: "a".repeat(64),
    result: { text: "" }, idempotencyKey: "original-import-request" };
  original.result.text = "x".repeat(MCP_INPUT_MAX_CHARS - JSON.stringify(original).length);
  await expect(client.call("submit_file_import", original, { workspaceBinding, receiptOnly: true }))
    .rejects.toMatchObject({ code: "NOT_FOUND", message: WORKFLOW_RECEIPT_MISSING });
  original.result.text += "x";
  await expect(client.call("submit_file_import", original, { workspaceBinding, receiptOnly: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts").get()).toEqual({ n: 0 });
});

const legacyResumeFlow = () => ({ id: "legacy-reference-preview", steps: [
  { id: "created", kind: "write", tool: "create_resume_draft", arguments: { title: "Legacy source" } },
  { id: "source", kind: "context", tool: "get_resume_draft_context", arguments: { resumeId: "$steps.created.id" } },
  { id: "preview", kind: "preview", tool: "preview_resume_draft_edit", arguments: {
    resumeId: "$steps.created.id", expectedRevision: "$steps.source.revision", title: "Reviewed title", modules: [],
  } },
  { id: "saved", kind: "write", tool: "save_resume_draft_edit", arguments: {
    resumeId: "$steps.created.id", expectedRevision: "$steps.source.revision", title: "$steps.preview.value.title",
    modules: "$steps.preview.value.modules", previewToken: "$steps.preview.previewToken",
  } },
  { id: "read", kind: "read", tool: "get_resume", arguments: { id: "$steps.created.id" } },
] });

function replaceWithLegacyPreview(id: string, stepId = "preview") {
  const owner = store.acquire(id);
  try {
    const journal = owner.load(), preview = journal.steps[stepId];
    for (const field of ["titleBefore", "modules", "changes"]) preview.result.value[field] = { detail: { path: [field] } };
    preview.result.value.representation = "references";
    preview.result.value.detailInstructions = "Read the referenced details";
    owner.save(journal);
  } finally { owner.release(); }
  return store.get(id)!.journal;
}

it.each([0, 1])("validates a legacy preview's hydrated module index %i before an independent write", async index => {
  const [created, source, preview] = legacyResumeFlow().steps;
  const flow = { id: "legacy-cli-binding-check", steps: [created!, source!,
    { ...preview!, arguments: { ...preview!.arguments, modules: [
      { key: "summary", type: "summary", label: "Summary", content: { text: "Reviewed note" } },
    ] } },
    { id: "project", kind: "write", tool: "create_project", arguments: { name: "Independent project" } },
    { id: "result", kind: "read", tool: "search_records_page", arguments: { query: `$steps.preview.value.modules.${index}.label`, domains: ["project"] } },
  ] };
  const connection = { dataDirectory: path.join(directory, "data"), preset: "authoring", repositoryRoots: [] };
  await client.runWorkflow(flow, { store, connection, pauseAfter: "preview" });
  replaceWithLegacyPreview(flow.id);
  const args = [path.resolve("scripts/mcp-workflow.mjs"), "resume", flow.id, "--store", path.join(directory, "journal.db")];
  const env = { ...process.env, RESUME_LIFE_MCP_WRITE_ENABLED: "true", RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,preview_resume_draft_edit,get_resume,get_resume_draft_context,create_project,search_records_page,list_projects,get_project" };
  const resume = promisify(execFile)(process.execPath, args, { env });
  if (index === 0) {
    await resume;
    expect(store.get(flow.id)!.journal.steps.result.arguments.query).toBe("Summary");
  } else {
    await expect(resume).rejects.toMatchObject({ code: 3 });
    expect(store.get(flow.id)!.journal.error).toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("modules.1.label") });
  }
  expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: index === 0 ? 1 : 0 });
}, 30_000);

it("upgrades a persisted reference preview before binding downstream inputs and supports pausing for review", async () => {
  const flow = legacyResumeFlow();
  expect((await client.runWorkflow(flow, { store, pauseAfter: "preview" })).status).toBe("paused");
  const original = replaceWithLegacyPreview(flow.id);
  const call = vi.fn(client.call.bind(client));
  const reviewed = await runWorkflow(call, flow, { store, resume: true, pauseAfter: "preview" });
  expect(reviewed.status).toBe("paused");
  expect(call.mock.calls.some(([name]) => name === "preview_resume_draft_edit")).toBe(true);
  expect(call.mock.calls.some(([name]) => name === "save_resume_draft_edit")).toBe(false);
  expect(store.get(flow.id)!.journal.steps.preview).toMatchObject({ arguments: original.steps.preview.arguments,
    result: { previewToken: original.steps.preview.result.previewToken, value: { titleBefore: "Legacy source", modules: [], changes: [] } } });
  expect(store.get(flow.id)!.journal.steps.preview.result.value).not.toHaveProperty("representation");
  expect(store.get(flow.id)!.journal.steps).not.toHaveProperty("saved");
  const resumed = await client.runWorkflow(flow, { store, resume: true });
  expect(resumed.results.read).toMatchObject({ resume: { title: "Reviewed title" } });
  expect(store.get(flow.id)!.journal.steps.saved.arguments.modules).toEqual([]);
});

it.each([false, true])("recovers legacy pending saves safely through a CLI-style receipt wrapper (committed=%s)", async committed => {
  const flow = legacyResumeFlow();
  await expect(runWorkflow(async (name, args, options) => {
    if (name === "save_resume_draft_edit") {
      if (committed) await client.call(name, args, options);
      throw new Error("interrupted save");
    }
    return client.call(name, args, options);
  }, flow, { store })).rejects.toThrow("interrupted save");
  const original = replaceWithLegacyPreview(flow.id);
  const calls = vi.fn(client.call.bind(client));
  let recovering = true;
  const wrapped: typeof client.call = async (name, args, options) => {
    if (recovering && name === "save_resume_draft_edit") {
      try { return await calls(name, args, { ...options, receiptOnly: true }); }
      catch (error) {
        const failure = error as { code?: string; message?: string };
        if (failure.code !== "NOT_FOUND" || failure.message !== WORKFLOW_RECEIPT_MISSING) throw error;
      }
      recovering = false;
    }
    if (name === "save_resume_draft_edit" && !options?.receiptOnly) {
      expect(store.get(flow.id)!.journal.steps.preview.result.value).not.toHaveProperty("representation");
    }
    return calls(name, args, options);
  };
  const result = await runWorkflow(wrapped, flow, { store, resume: true });
  expect(result.status).toBe("succeeded");
  expect(result.results.read).toMatchObject({ resume: { title: "Reviewed title" } });
  expect(store.get(flow.id)!.journal.steps.saved.arguments).toEqual(original.steps.saved.arguments);
  const mutations = calls.mock.calls.filter(([name, , options]) => name === "save_resume_draft_edit" && !options?.receiptOnly);
  expect(mutations).toHaveLength(committed ? 0 : 1);
  const previews = calls.mock.calls.filter(([name]) => name === "preview_resume_draft_edit");
  expect(previews.length > 0).toBe(!committed);
  const firstLookup = calls.mock.calls.findIndex(([name, args]) => name === "get_mcp_status" && args?.receiptLookup);
  expect(calls.mock.calls[firstLookup]?.[1]?.receiptLookup).toEqual({ tool: "save_resume_draft_edit", arguments: original.steps.saved.arguments });
  expect(calls.mock.calls[firstLookup]?.[2]).toMatchObject({ receiptOnly: true });
  if (!committed) expect(firstLookup).toBeLessThan(calls.mock.calls.findIndex(([name]) => name === "preview_resume_draft_edit"));
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 1 });
});

it.each(["drop-option", "drop-lookup-option", "drop-lookup-argument", "drop-probe-argument", "old-server"])("fails safely before a legacy pending save when receipt confirmation is unavailable (%s)", async scenario => {
  const flow = legacyResumeFlow();
  await expect(runWorkflow(client.call.bind(client), flow, { store, onCheckpoint: journal => {
    if (journal.steps.saved?.status === "pending") throw new Error("interrupted before save");
  } })).rejects.toThrow("interrupted before save");
  const original = replaceWithLegacyPreview(flow.id);
  const calls = vi.fn<typeof client.call>(async (name, args, options) => {
    if (scenario === "drop-option" || scenario === "drop-lookup-option" && args?.receiptLookup) options = options && { workspaceBinding: options.workspaceBinding };
    if (scenario === "drop-lookup-argument" && args?.receiptLookup) args = { requireWorkspaceBinding: true, requireReceiptReplay: true };
    if (scenario === "drop-probe-argument" && args?.requireReceiptReplay) args = { requireWorkspaceBinding: true };
    const result = await client.call(name, args, options);
    if (scenario === "old-server" && name === "get_mcp_status") delete result.receiptReplayVersion;
    return result;
  });
  await expect(runWorkflow(calls, flow, { store, resume: true })).rejects.toMatchObject({ code: "CONFIGURATION" });
  expect(calls.mock.calls.some(([name]) => name === "save_resume_draft_edit")).toBe(false);
  expect(store.get(flow.id)!.journal.steps.saved.arguments).toEqual(original.steps.saved.arguments);
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()).toEqual({ title: "Legacy source" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 0 });
});

it.each([
  { scenario: "source-change", committed: false }, { scenario: "permission-withdrawal", committed: false },
  { scenario: "source-change", committed: true }, { scenario: "permission-withdrawal", committed: true },
])("retains legacy receipts across $scenario (committed=$committed)", async ({ scenario, committed }) => {
  const flow = legacyResumeFlow();
  await expect(runWorkflow(async (name, args, options) => {
    if (name === "save_resume_draft_edit") {
      if (committed) await client.call(name, args, options);
      throw new Error("interrupted save");
    }
    return client.call(name, args, options);
  }, flow, { store })).rejects.toThrow("interrupted save");
  const original = replaceWithLegacyPreview(flow.id);
  if (scenario === "source-change") db.prepare("UPDATE resumes SET title='Peer change' WHERE id=1").run();
  else {
    const { enabledTools } = await client.call("get_mcp_status");
    await client.close();
    client = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "data"), preset: "authoring",
      allowedTools: enabledTools.filter((name: string) => name !== "preview_resume_draft_edit") });
  }
  const calls = vi.fn(client.call.bind(client));
  const recovered = runWorkflow(calls, flow, { store, resume: true });
  if (committed && scenario === "source-change") {
    await expect(recovered).resolves.toMatchObject({ status: "succeeded", results: { read: { resume: { title: "Peer change" } } } });
  } else await expect(recovered).rejects.toMatchObject({ code: scenario === "source-change" ? "CONFLICT" : "FORBIDDEN" });
  expect(store.get(flow.id)!.journal.steps.preview.result).toEqual(original.steps.preview.result);
  expect(store.get(flow.id)!.journal.steps.saved.arguments).toEqual(original.steps.saved.arguments);
  expect(calls.mock.calls.filter(([name, , options]) => name === "save_resume_draft_edit" && !options?.receiptOnly)).toHaveLength(0);
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: committed ? 1 : 0 });
});

it("reconfirms receipt metadata after reconnecting before retrying a legacy pending write", async () => {
  const flow = legacyResumeFlow();
  await expect(runWorkflow(client.call.bind(client), flow, { store, onCheckpoint: journal => {
    if (journal.steps.saved?.status === "pending") throw new Error("interrupted before save");
  } })).rejects.toThrow("interrupted before save");
  replaceWithLegacyPreview(flow.id);
  let reconnected = false;
  const calls = vi.fn<typeof client.call>(async (name, args, options) => {
    if (name === "get_mcp_status" && args?.receiptLookup && !reconnected) throw Object.assign(new Error("disconnected receipt request"), { code: "ECONNRESET" });
    return client.call(name, args, reconnected && options ? { workspaceBinding: options.workspaceBinding } : options);
  });
  await expect(runWorkflow(calls, flow, { store, resume: true, reconnect: async () => { reconnected = true; } }))
    .rejects.toMatchObject({ code: "CONFIGURATION" });
  expect(reconnected).toBe(true);
  expect(calls.mock.calls.some(([name]) => name === "save_resume_draft_edit")).toBe(false);
  expect(calls.mock.calls.filter(([name, args]) => name === "get_mcp_status" && args?.receiptLookup)).toHaveLength(1);
  expect(calls.mock.calls.filter(([name, args]) => name === "get_mcp_status" && args?.requireReceiptReplay && !args.receiptLookup)).toHaveLength(2);
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()).toEqual({ title: "Legacy source" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 0 });
});

it.each([false, true])("only reopens an unused legacy preview for explicit review (review=%s)", async review => {
  const base = legacyResumeFlow();
  const flow = { ...base, steps: [...base.steps.slice(0, 3), { id: "projects", kind: "read", tool: "list_projects" }] };
  await client.runWorkflow(flow, { store, pauseAfter: "preview" });
  const original = replaceWithLegacyPreview(flow.id);
  if (!review) db.prepare("UPDATE resumes SET title='Peer change' WHERE id=?").run(original.steps.created.result.id);

  const calls = vi.fn(client.call.bind(client));
  const result = await runWorkflow(calls, flow, { store, resume: true, ...(review && { pauseAfter: "preview" }) });
  if (review) {
    expect(result.status).toBe("paused");
    expect(result.results.preview.value).toMatchObject({ titleBefore: "Legacy source", modules: [] });
    expect(result.results.preview.value).not.toHaveProperty("representation");
    expect(result.results).not.toHaveProperty("projects");
  } else {
    expect(result.status).toBe("succeeded");
    expect(calls.mock.calls.some(([tool]) => tool === "preview_resume_draft_edit")).toBe(false);
    expect(calls.mock.calls.some(([tool]) => tool === "list_projects")).toBe(true);
    expect(store.get(flow.id)!.journal.steps.preview).toEqual(original.steps.preview);
  }
});

it("finishes remaining reads after an already checkpointed legacy save without rereading its stale preview", async () => {
  const flow = legacyResumeFlow();
  expect((await client.runWorkflow(flow, { store, pauseAfter: "saved" })).status).toBe("paused");
  const original = replaceWithLegacyPreview(flow.id);
  const calls = vi.fn(client.call.bind(client));
  const result = await runWorkflow(calls, flow, { store, resume: true });
  expect(result.results.read).toMatchObject({ resume: { title: "Reviewed title" } });
  expect(calls.mock.calls.some(([name]) => ["preview_resume_draft_edit", "save_resume_draft_edit"].includes(name))).toBe(false);
  expect(store.get(flow.id)!.journal.steps.preview).toEqual(original.steps.preview);
  const completed = store.get(flow.id)!.journal;
  calls.mockClear();
  expect(await runWorkflow(calls, flow, { store, resume: true })).toEqual(result);
  expect(calls.mock.calls.every(([name]) => name === "get_mcp_status")).toBe(true);
  expect(store.get(flow.id)!.journal).toEqual(completed);
});

it("honors review of a stale legacy preview before a new independent write", async () => {
  const base = legacyResumeFlow();
  const flow = { ...base, steps: [...base.steps, { id: "project", kind: "write", tool: "create_project", arguments: { name: "After review" } }] };
  await client.runWorkflow(flow, { store, pauseAfter: "saved" });
  const original = replaceWithLegacyPreview(flow.id);
  const calls = vi.fn(client.call.bind(client));
  const result = await runWorkflow(calls, flow, { store, resume: true, pauseAfter: "preview" });
  expect(result.status).toBe("paused");
  expect(store.get(flow.id)!.journal).toMatchObject({ currentStep: "preview", steps: { preview: original.steps.preview } });
  expect(calls.mock.calls.some(([name]) => ["preview_resume_draft_edit", "save_resume_draft_edit", "create_project"].includes(name))).toBe(false);
  expect((await client.runWorkflow(flow, { store, resume: true })).status).toBe("succeeded");
  expect(db.prepare("SELECT name FROM projects").all()).toEqual([{ name: "After review" }]);
});

it.each([false, true])("preserves unused legacy candidates after a committed save (checkpointed=%s)", async checkpointed => {
  const base = legacyResumeFlow();
  const candidate = { ...base.steps[2]!, id: "alternative", arguments: { ...base.steps[2]!.arguments, title: "Unused title" } };
  const flow = { ...base, steps: [...base.steps.slice(0, 3), candidate, ...base.steps.slice(3)] };
  if (checkpointed) await client.runWorkflow(flow, { store, pauseAfter: "saved" });
  else await expect(runWorkflow(async (name, args, options) => {
    const result = await client.call(name, args, options);
    if (name === "save_resume_draft_edit") throw new Error("lost save reply");
    return result;
  }, flow, { store })).rejects.toThrow("lost save reply");
  replaceWithLegacyPreview(flow.id);
  const original = replaceWithLegacyPreview(flow.id, "alternative");
  const calls = vi.fn(client.call.bind(client));
  const result = await runWorkflow(calls, flow, { store, resume: true });
  expect(result).toMatchObject({ status: "succeeded", results: { read: { resume: { title: "Reviewed title" } } } });
  expect(calls.mock.calls.some(([name]) => name === "preview_resume_draft_edit")).toBe(false);
  expect(calls.mock.calls.filter(([name, , options]) => name === "save_resume_draft_edit" && !options?.receiptOnly)).toHaveLength(0);
  expect(store.get(flow.id)!.journal.steps.alternative).toEqual(original.steps.alternative);
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 1 });
});

it("requires complete legacy candidates before a remaining step consumes them", async () => {
  const base = legacyResumeFlow();
  const candidate = { ...base.steps[2]!, id: "alternative", arguments: { ...base.steps[2]!.arguments, title: "Unused title" } };
  const flow = { ...base, steps: [...base.steps.slice(0, 3), candidate, ...base.steps.slice(3),
    { id: "anotherSave", kind: "write", tool: "save_resume_draft_edit", arguments: {
      ...base.steps[3]!.arguments, title: "$steps.alternative.value.title", modules: "$steps.alternative.value.modules", previewToken: "$steps.alternative.previewToken",
    } },
  ] };
  await client.runWorkflow(flow, { store, pauseAfter: "saved" });
  replaceWithLegacyPreview(flow.id, "alternative");
  const calls = vi.fn(client.call.bind(client));
  await expect(runWorkflow(calls, flow, { store, resume: true })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(calls.mock.calls.some(([name]) => name === "save_resume_draft_edit")).toBe(false);
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 1 });
});

it("uses complete legacy summary fields in remaining reads after their save commits", async () => {
  const base = legacyResumeFlow();
  const flow = { ...base, steps: [...base.steps.slice(0, 4), {
    id: "searched", kind: "read", tool: "search_records_page", arguments: { query: "$steps.preview.value.title", domains: ["resume"] },
  }] };
  await client.runWorkflow(flow, { store, pauseAfter: "saved" });
  const original = replaceWithLegacyPreview(flow.id);
  const calls = vi.fn(client.call.bind(client));
  const result = await runWorkflow(calls, flow, { store, resume: true });
  expect(result.status).toBe("succeeded");
  expect(calls.mock.calls.some(([name]) => name === "preview_resume_draft_edit")).toBe(false);
  expect(calls.mock.calls.find(([name]) => name === "search_records_page")?.[1]).toEqual({ query: "Reviewed title", domains: ["resume"] });
  expect(store.get(flow.id)!.journal.steps.preview).toEqual(original.steps.preview);
});

it("requires full legacy preview review when a new save only binds its token", async () => {
  const base = legacyResumeFlow();
  const flow = { ...base, steps: [...base.steps, {
    id: "savedAgain", kind: "write", tool: "save_resume_draft_edit", arguments: {
      resumeId: "$steps.created.id", expectedRevision: "$steps.source.revision", title: "Reviewed title", modules: [], previewToken: "$steps.preview.previewToken",
    },
  }] };
  await client.runWorkflow(flow, { store, pauseAfter: "saved" });
  replaceWithLegacyPreview(flow.id);
  const calls = vi.fn(client.call.bind(client));
  await expect(runWorkflow(calls, flow, { store, resume: true })).rejects.toMatchObject({ code: "CONFLICT" });
  expect(calls.mock.calls.some(([name]) => name === "save_resume_draft_edit")).toBe(false);
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 1 });
});

it("allows an independent resume save to reuse a complete legacy title with its own preview token", async () => {
  const base = legacyResumeFlow();
  const flow = { ...base, steps: [...base.steps,
    { id: "second", kind: "write", tool: "create_resume_draft", arguments: { title: "Second source" } },
    { id: "secondSource", kind: "context", tool: "get_resume_draft_context", arguments: { resumeId: "$steps.second.id" } },
    { id: "secondPreview", kind: "preview", tool: "preview_resume_draft_edit", arguments: {
      resumeId: "$steps.second.id", expectedRevision: "$steps.secondSource.revision", title: "$steps.preview.value.title", modules: [],
    } },
    { id: "secondSave", kind: "write", tool: "save_resume_draft_edit", arguments: {
      resumeId: "$steps.second.id", expectedRevision: "$steps.secondSource.revision", title: "$steps.preview.value.title",
      modules: "$steps.secondPreview.value.modules", previewToken: "$steps.secondPreview.previewToken",
    } },
  ] };
  await client.runWorkflow(flow, { store, pauseAfter: "saved" });
  const original = replaceWithLegacyPreview(flow.id);
  const calls = vi.fn(client.call.bind(client));
  const result = await runWorkflow(calls, flow, { store, resume: true });
  expect(result.status).toBe("succeeded");
  expect(store.get(flow.id)!.journal.steps.preview).toEqual(original.steps.preview);
  expect(calls.mock.calls.filter(([name, args]) => name === "preview_resume_draft_edit" && args?.resumeId === result.results.created.id)).toHaveLength(0);
  expect(db.prepare("SELECT title FROM resumes ORDER BY id").all()).toEqual([{ title: "Reviewed title" }, { title: "Reviewed title" }]);
});

it.each(["none", "pause-after", "external-pause", "restore-with-pause"])("finalizes a checkpointed legacy preview after its last read (%s)", async scenario => {
  const flow = legacyResumeFlow();
  flow.steps = flow.steps.slice(0, 3);
  await expect(runWorkflow(client.call.bind(client), flow, { store, onCheckpoint: journal => {
    if (journal.steps.preview?.status === "succeeded") throw new Error("lost completion");
  } })).rejects.toThrow("lost completion");
  replaceWithLegacyPreview(flow.id);
  const call = vi.fn(client.call.bind(client));
  const completion = runWorkflow(call, flow, {
    store, resume: true, pauseAfter: scenario === "pause-after" ? "preview" : undefined,
    onCheckpoint: () => {
      const journal = store.get(flow.id)!.journal;
      if (journal.status !== "running" || journal.currentStep !== "preview" || journal.steps.preview.result.value.representation) return;
      if (scenario === "external-pause" || scenario === "restore-with-pause") store.requestPause(flow.id);
      if (scenario === "restore-with-pause") {
        db.prepare("INSERT INTO runtime_state (id, data_generation) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data_generation=excluded.data_generation")
          .run("restored-during-final-preview");
      }
    },
  });
  if (scenario === "restore-with-pause") {
    await expect(completion).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.get(flow.id)!.journal).toMatchObject({ status: "needs_attention", error: { code: "CONFLICT", stepId: null } });
    return;
  }
  const result = await completion;
  expect(result.status).toBe("succeeded");
  expect(result.results.preview.value).not.toHaveProperty("representation");
  expect(call.mock.calls.at(-1)).toEqual(["get_mcp_status", { requireWorkspaceBinding: true }, { workspaceBinding: store.get(flow.id)!.journal.binding }]);
  expect(store.get(flow.id)).toMatchObject({ journal: { status: "succeeded" }, pauseRequested: false });
  expect(db.prepare("SELECT title FROM resumes WHERE id=1").get()).toEqual({ title: "Legacy source" });
});

it("hydrates a real legacy reference summary and persists all old content before allowing its save", async () => {
  const { id } = await client.call("create_resume_draft", { title: "Large legacy source", idempotencyKey: "large-legacy-resume" });
  const previous = Array.from({ length: 49 }, (_, row) => ({ id: `row-${row}`, school: "School", degree: "", field: "", start: "", end: "", description: "x".repeat(20_000) }));
  const insert = db.prepare("INSERT INTO resume_modules(resume_id,module_key,type,label,sort,content,updated_at) VALUES(?,?,'education',?,?,?,'')");
  const modules = Array.from({ length: 9 }, (_, index) => ({ key: `legacy-${index}`, type: "education", label: `Legacy ${index}`, content: [] }));
  for (const [index, entry] of modules.entries()) insert.run(id, entry.key, entry.label, index + 10, JSON.stringify(previous));
  const flow = { id: "large-legacy-preview", steps: [
    { id: "source", kind: "context", tool: "get_resume_draft_context", arguments: { resumeId: id, revisionOnly: true } },
    { id: "preview", kind: "preview", tool: "preview_resume_draft_edit", arguments: { resumeId: id,
      expectedRevision: "$steps.source.value.sourceRevision", title: "Reviewed large source", modules } },
    { id: "saved", kind: "write", tool: "save_resume_draft_edit", arguments: { resumeId: id,
      expectedRevision: "$steps.source.value.sourceRevision", title: "Reviewed large source", modules, previewToken: "$steps.preview.previewToken" } },
  ] };
  await expect(runWorkflow(async (name, args, options) => {
    if (name === "preview_resume_draft_edit") throw new Error("legacy runner stopped");
    return client.call(name, args, options);
  }, flow, { store })).rejects.toThrow("legacy runner stopped");
  const argumentsBefore = store.get(flow.id)!.journal.steps.preview.arguments;
  const legacyResult = await client.readContext("preview_resume_draft_edit", argumentsBefore, true);
  expect(legacyResult.value.representation).toBe("references");
  const owner = store.acquire(flow.id);
  try {
    const journal = owner.load();
    journal.steps.preview = { status: "succeeded", arguments: argumentsBefore, result: legacyResult };
    owner.save(journal);
  } finally { owner.release(); }
  const reviewed = await client.runWorkflow(flow, { store, resume: true, pauseAfter: "preview" });
  expect(reviewed.status).toBe("paused");
  const persisted = store.get(flow.id)!.journal.steps.preview;
  expect(persisted.arguments).toEqual(argumentsBefore);
  expect(persisted.result.previewToken).toBe(legacyResult.previewToken);
  expect(persisted.result.value).not.toHaveProperty("representation");
  expect(persisted.result.value.modules).toEqual(modules);
  expect(persisted.result.value.changes).toHaveLength(9);
  for (const change of persisted.result.value.changes) expect(change.before.content).toEqual(previous);
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 0 });
  expect((await client.runWorkflow(flow, { store, resume: true })).status).toBe("succeeded");
  for (const entry of modules) expect(db.prepare("SELECT content FROM resume_modules WHERE resume_id=? AND module_key=?").get(id, entry.key)?.content).toBe("[]");
}, 120_000);

it.each(["none", "job", "artifact"].flatMap(source => [false, true].map(committed => ({ source, committed }))))(
  "resumes a legacy preview journal through the actual CLI with $source sources (committed=$committed)", async ({ source, committed }) => {
  const sourceSteps = [];
  if (source !== "none") {
    const resume = await client.call("create_resume_draft", { title: "Export source", idempotencyKey: "legacy-cli-source" });
    const exportSource = { resumeId: resume.id };
    const context = await client.call("get_resume_export_context", { source: exportSource });
    const job = await client.call("start_mcp_job", { operation: "export_resume", arguments: {
      source: exportSource, format: "markdown", expectedRevision: context.revision, idempotencyKey: "legacy-cli-export",
    } });
    const completed = await client.waitForJob(job.jobId, { intervalMs: 20 });
    expect(completed.job.status).toBe("succeeded");
    sourceSteps.push(source === "job"
      ? { id: "external", kind: "read", tool: "get_mcp_job", arguments: { jobId: job.jobId } }
      : { id: "external", kind: "read", tool: "read_export_artifact", arguments: { artifactId: completed.result.artifactId, length: 1 } });
  }
  const base = legacyResumeFlow(), flow = { ...base, steps: [...base.steps, ...sourceSteps] };
  const connection = { dataDirectory: path.join(directory, "data"), preset: "authoring", repositoryRoots: [], cwd: process.cwd() };
  await expect(runWorkflow(async (name, args, options) => {
    if (name === "save_resume_draft_edit") {
      if (committed) await client.call(name, args, options);
      throw new Error("interrupted save");
    }
    return client.call(name, args, options);
  }, flow, { store, connection })).rejects.toThrow("interrupted save");
  const original = replaceWithLegacyPreview(flow.id);
  const resumeId = original.steps.created.result.id;
  const command = [path.resolve("scripts/mcp-workflow.mjs"), "resume", flow.id, "--store", path.join(directory, "journal.db")];
  const execution = await promisify(execFile)(process.execPath, [...command, "--retry", "--pause-after", "preview"], { windowsHide: true, timeout: 30_000 });
  expect(JSON.parse(execution.stdout)).toMatchObject({ ok: true, workflow: { status: committed ? "succeeded" : "paused" } });
  expect(store.get(flow.id)!.journal.steps.saved.arguments).toEqual(original.steps.saved.arguments);
  expect(db.prepare("SELECT title FROM resumes WHERE id=?").get(resumeId)).toEqual({ title: committed ? "Reviewed title" : "Legacy source" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: committed ? 1 : 0 });
  if (!committed) {
    expect(store.get(flow.id)!.journal.steps.preview.result.value).not.toHaveProperty("representation");
    const resumed = await promisify(execFile)(process.execPath, command, { windowsHide: true, timeout: 30_000 });
    expect(JSON.parse(resumed.stdout)).toMatchObject({ ok: true, workflow: { status: "succeeded" } });
  }
  expect(store.get(flow.id)!.journal.steps.read.result).toMatchObject({ resume: { title: "Reviewed title" } });
  if (source !== "none") expect(store.get(flow.id)!.journal.steps.external.status).toBe("succeeded");
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_creation_receipts WHERE tool='save_resume_draft_edit'").get()).toEqual({ n: 1 });
}, 30_000);

it("replays external draft receipts and never submits a missing draft during receipt recovery", async () => {
  await client.close();
  client = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "data"), preset: "collaboration" });
  const { workspaceBinding } = await client.call("get_mcp_status");
  const { id } = await client.call("create_application", { company: "Synthetic", role: "Engineer", jd: "Test source", idempotencyKey: "draft-replay-application" });
  const context = await client.call("get_ai_workflow_context", { kind: "jd", applicationId: id });
  const args = { kind: "jd", applicationId: id, expectedSourceRevision: context.sourceRevision, result: examplePortrait, idempotencyKey: "receipt-only-draft" };
  const replay = { workspaceBinding, receiptOnly: true };
  await expect(client.call("submit_ai_draft", args, replay)).rejects.toMatchObject({ code: "NOT_FOUND", message: WORKFLOW_RECEIPT_MISSING });
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_drafts").get()).toEqual({ n: 0 });
  const saved = await client.call("submit_ai_draft", args, { workspaceBinding });
  db.prepare("UPDATE applications SET jd='changed source' WHERE id=?").run(id);
  db.exec("BEGIN IMMEDIATE");
  try {
    await expect(client.call("submit_ai_draft", args, replay)).resolves.toEqual(saved);
  } finally { db.exec("ROLLBACK"); }
  await expect(client.call("submit_ai_draft", { ...args, result: { ...examplePortrait, role: "different" } }, replay)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_drafts").get()).toEqual({ n: 1 });
}, 30_000);

it.each(["checkpoint", "dispatch", "completion"])("stops real stdio writes when backup restore occurs at %s", async when => {
  const { createBackupRecordStream } = await import("@/lib/backup-records");
  const { stageBackupRecordStream } = await import("@/lib/backup-staging");
  const { restoreAllData } = await import("@/lib/backup");
  const staged = await stageBackupRecordStream(createBackupRecordStream(db), db);
  const plan = { id: "restore-between-writes", steps: [
    { id: "first", kind: "write", tool: "create_project", arguments: { name: "before restore" } },
    { id: "second", kind: "write", tool: "create_project", arguments: { name: "after restore" } },
  ] };
  let restored = false;
  const restore = () => { if (!restored) { restoreAllData(staged, true); restored = true; } };
  try {
    const call: typeof client.call = async (name, args, ...options) => {
      if (when === "dispatch" && name === "create_project" && args?.name === "after restore") restore();
      return client.call(name, args, ...options);
    };
    await expect(runWorkflow(call, plan, { store, onCheckpoint: journal => {
      if (when === "checkpoint" && journal.steps.first?.status === "succeeded" || when === "completion" && journal.steps.second?.status === "succeeded") restore();
    } })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(restored).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 0 });
    expect(store.get(plan.id)?.journal).toMatchObject({ status: "needs_attention", steps: { first: { status: "succeeded" }, second: { status: when === "completion" ? "succeeded" : "pending" } } });
  } finally { staged.dispose(); }
}, 30_000);

it("rejects legacy adapters before dispatching any write, even when they also drop status arguments", async () => {
  const plan = { id: "legacy-workflow-adapter", steps: [{ id: "save", kind: "write", tool: "create_project", arguments: { name: "unexpected" } }] };
  const adapters: Array<typeof client.call> = [
    (name, args) => client.call(name, args),
    (name, args) => client.call(name, name === "get_mcp_status" ? {} : args),
  ];
  for (const adapter of adapters) {
    const call = vi.fn(adapter);
    await expect(runWorkflow(call, plan, { store })).rejects.toMatchObject({ code: "CONFIGURATION" });
    expect(call.mock.calls.map(([name]) => name)).toEqual(["get_mcp_status", "get_mcp_status"]);
    expect(store.get(plan.id)).toMatchObject({ active: false, journal: { status: "needs_attention", steps: {}, error: { code: "CONFIGURATION" } } });
  }
  expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 0 });
});

it("rejects a final status response from a different real workspace and preserves committed checkpoints", async () => {
  const second = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "second"), preset: "readonly" });
  const plan = { id: "final-workspace-changed", steps: [{ id: "read", kind: "read", tool: "list_projects" }] };
  let finished = false;
  const call: typeof client.call = async (name, args, options) => {
    if (finished && name === "get_mcp_status") return second.call("get_mcp_status");
    const result = await client.call(name, args, options);
    if (name === "list_projects") finished = true;
    return result;
  };
  try {
    await expect(runWorkflow(call, plan, { store })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.get(plan.id)?.journal).toMatchObject({ status: "needs_attention", error: { stepId: null }, steps: { read: { status: "succeeded" } } });
    await expect(client.runWorkflow(plan, { store, resume: true })).resolves.toMatchObject({ status: "succeeded" });
  } finally { await second.close(); }
}, 30_000);

it("reads every cursor-based intro preview page before saving through the workflow", async () => {
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(1,'sample','',''); INSERT INTO intros(id,resume_id,created_at) VALUES(1,1,'')");
  db.prepare("INSERT INTO intro_versions(intro_id,kind,sentences,updated_at) VALUES(1,'30s',?,'')")
    .run(JSON.stringify(["A", "B", "C"].map(text => ({ text, comment: "" }))));
  const expectedRevision = (await import("@/lib/intro-store")).loadIntroRecord(1)!.versions[0]!.revision;
  const input = { introId: 1, kind: "30s", expectedRevision, texts: ["A revised", "B revised", "C revised"] };
  const result = await client.runWorkflow({ id: "cursor-intro-preview", steps: [
    { id: "preview", kind: "preview", tool: "preview_intro_edit", arguments: { ...input, limit: 2 } },
    { id: "saved", kind: "write", tool: "save_intro_edit", arguments: { ...input, previewToken: "$steps.preview.previewToken" } },
  ] }, { store });
  expect(result.status).toBe("succeeded");
  expect(result.results.preview).toMatchObject({ value: { changes: [{ line: 1 }, { line: 2 }, { line: 3 }], nextCursor: null } });
  expect(JSON.parse(String(db.prepare("SELECT sentences FROM intro_versions WHERE intro_id=1").get()!.sentences)).map((s: { text: string }) => s.text)).toEqual(input.texts);
}, 30_000);

it("repairs a legacy intro with more than sixty sentences using the actual preview and save tools", async () => {
  const previous = Array.from({ length: 61 }, (_, index) => ({ text: `Line ${index + 1}`, comment: "" }));
  db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(1,'legacy','',''); INSERT INTO intros(id,resume_id,created_at) VALUES(1,1,'')");
  db.prepare("INSERT INTO intro_versions(intro_id,kind,sentences,updated_at) VALUES(1,'30s',?,'')").run(JSON.stringify(previous));
  const expectedRevision = (await import("@/lib/intro-store")).loadIntroRecord(1)!.versions[0]!.revision;
  const input = { introId: 1, kind: "30s", expectedRevision, texts: previous.slice(0, 60).map(sentence => sentence.text) };
  const result = await client.runWorkflow({ id: "repair-legacy-intro", steps: [
    { id: "preview", kind: "preview", tool: "preview_intro_edit", arguments: input },
    { id: "saved", kind: "write", tool: "save_intro_edit", arguments: { ...input, previewToken: "$steps.preview.previewToken" } },
  ] }, { store });
  expect(result.status).toBe("succeeded");
  expect(result.results.preview).toMatchObject({ value: { changes: [{ line: 61, before: "Line 61", after: null }] } });
  expect(JSON.parse(String(db.prepare("SELECT sentences FROM intro_versions WHERE intro_id=1").get()!.sentences))).toHaveLength(60);
}, 30_000);

it.each([false, true])("checks the binding when resuming only completed checkpoints (restore=%s)", async restore => {
  const { createBackupRecordStream } = await import("@/lib/backup-records");
  const { stageBackupRecordStream } = await import("@/lib/backup-staging");
  const { restoreAllData } = await import("@/lib/backup");
  const staged = await stageBackupRecordStream(createBackupRecordStream(db), db);
  const plan = { id: "resume-final-confirmation", steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "completed before disconnect" } },
  ] };
  try {
    let created = false;
    const disconnect: typeof client.call = async (name, args, options) => {
      if (name === "create_project") created = true;
      if (created && name === "get_mcp_status") throw Object.assign(new Error("Lost final confirmation"), { code: "CONNECTION_CLOSED" });
      return client.call(name, args, options);
    };
    await expect(runWorkflow(disconnect, plan, { store })).rejects.toMatchObject({ code: "CONNECTION_CLOSED" });
    expect(store.get(plan.id)!.journal.error.stepId).toBeNull();
    const checkpoint = store.get(plan.id)!.journal.steps.created;
    expect(checkpoint.status).toBe("succeeded");
    let writes = 0;
    const resumed: typeof client.call = async (name, args, options) => {
      if (name === "create_project") writes++;
      const result = await client.call(name, args, options);
      if (restore && name === "get_mcp_status" && !options?.workspaceBinding) restoreAllData(staged, true);
      return result;
    };
    const pending = runWorkflow(resumed, plan, { store, resume: true, requireExplicitRetry: true, retryAttention: true });
    if (restore) await expect(pending).rejects.toMatchObject({ code: "CONFLICT" });
    else await expect(pending).resolves.toMatchObject({ status: "succeeded" });
    expect(writes).toBe(0);
    expect(store.get(plan.id)!.journal).toMatchObject({ status: restore ? "needs_attention" : "succeeded", steps: { created: checkpoint } });
    expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: restore ? 0 : 1 });
  } finally { staged.dispose(); }
}, 30_000);

it("reads a bound WAL snapshot while another process holds the write lock", async () => {
  await client.close();
  client = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "data"), preset: "authoring", timeoutMs: 800 });
  const status = await client.call("get_mcp_status");
  db.exec("INSERT INTO projects(id,name,created_at,updated_at) VALUES(1,'visible sample','','')");
  const args = { query: "sample", domains: ["project"] };
  await client.call("search_records_page", args, { workspaceBinding: status.workspaceBinding });
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("UPDATE projects SET name='uncommitted edit' WHERE id=1");
    expect(await client.call("search_records_page", args, { workspaceBinding: status.workspaceBinding }))
      .toMatchObject({ total: 1, items: [{ id: 1, title: "visible sample" }] });
    await expect(client.call("search_records_page", args, { workspaceBinding: "0".repeat(64) })).rejects.toMatchObject({ code: "CONFLICT" });
  } finally { db.exec("ROLLBACK"); }
}, 30_000);

it.each(["handshake", "completion"])("completes a read workflow while a writer holds the lock at %s", async when => {
  await client.close();
  client = await ResumeLifeClient.connect({ dataDirectory: path.join(directory, "data"), preset: "readonly", timeoutMs: 800 });
  await client.call("get_mcp_status");
  const plan = { id: `readonly-lock-${when}`, steps: [{ id: "projects", kind: "read", tool: "list_projects", arguments: {} }] };
  let locked = false;
  const lock = () => {
    if (!locked) { db.exec("BEGIN IMMEDIATE"); locked = true; }
  };
  if (when === "handshake") lock();
  try {
    await expect(runWorkflow(client.call.bind(client), plan, { store, onCheckpoint: journal => {
      if (when === "completion" && journal.steps.projects?.status === "succeeded") lock();
    } })).resolves.toMatchObject({ status: "succeeded" });
    expect(locked).toBe(true);
    expect(store.get(plan.id)!.journal).toMatchObject({ status: "succeeded", steps: { projects: { status: "succeeded" } } });
  } finally { if (locked) db.exec("ROLLBACK"); }
}, 30_000);
