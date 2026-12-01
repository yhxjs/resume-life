import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { openWorkflowStore } from "../../examples/mcp/workflow-store.mjs";
import { ResumeLifeClient } from "../../examples/mcp/client.mjs";
import { openWorkflowTransport } from "../../scripts/mcp-workflow-transport.mjs";
import { mcpPresets } from "./config.mjs";
import { runWorkflow } from "../../examples/mcp/workflow-runner.mjs";
import { importedResumePlan } from "../../examples/mcp/import-workflow.mjs";
import { MCP_RUNTIME_WORKFLOWS } from "./runtime-workflow-catalog";

const entry = path.resolve("scripts/mcp-workflow.mjs");
let directory: string, storePath: string, dataDirectory: string, planPath: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-workflow-cli-"));
  storePath = path.join(directory, "journals", "workflow.db");
  dataDirectory = path.join(directory, "data");
  planPath = path.join(directory, "caller-reviewed.json");
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

function launch(args: string[], env: Partial<NodeJS.ProcessEnv> = {}, script = entry, detached = false) {
  const child = spawn(process.execPath, [script, ...args], { cwd: directory, env: { ...process.env, ...env }, detached, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; }); child.stderr.on("data", bytes => { stderr += bytes; });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("CLI timeout: " + stderr)); }, 45_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  return { child, done };
}
async function cli(...args: string[]) {
  const result = await launch(args).done;
  return { ...result, json: JSON.parse(result.stdout) };
}
const runArgs = (preset = "collaboration") => ["run", "--plan", planPath, "--store", storePath, "--data-dir", dataDirectory, "--preset", preset];
function writePlan(plan: object) { fs.writeFileSync(planPath, JSON.stringify(plan)); }
function applicationPlan() {
  return { id: "cli-application-workflow", variables: { company: "原始公司 ; echo never-executed", role: "开发" }, steps: [
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "$input.company", role: "$input.role" } },
    { id: "read", kind: "read", tool: "get_application", arguments: { id: "$steps.created.id" } },
  ] };
}
function snapshot(id: string) {
  const store = openWorkflowStore(storePath, { readOnly: true });
  try {
    const state = store.get(id);
    if (!state) throw new Error("Missing workflow: " + id);
    return state;
  } finally { store.close(); }
}

it("reads a UTF-8 BOM plan produced by Windows PowerShell", async () => {
  const plan = { id: "powershell-bom-plan", steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] };
  fs.writeFileSync(planPath, "\uFEFF" + JSON.stringify(plan));
  const result = await cli(...runArgs("readonly"));
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(snapshot(plan.id).journal.status).toBe("succeeded");
}, 30_000);

it.each(["list", "show", "status", "pause", "resume"])("rejects an existing empty file without initializing it through %s", async command => {
  fs.mkdirSync(path.dirname(storePath)); fs.writeFileSync(storePath, "");
  const result = await cli(command, ...(command === "list" ? [] : ["empty-journal-test"]), "--store", storePath);
  expect(result.code, result.stdout + result.stderr).toBe(2);
  expect(result.json.error.code).toBe("INVALID_ARGUMENT");
  expect(fs.statSync(storePath).size).toBe(0);
  expect(fs.readdirSync(path.dirname(storePath))).toEqual(["workflow.db"]);
});

it("reads legacy journals without adding tables, indexes or changing journal mode", async () => {
  fs.mkdirSync(path.dirname(storePath));
  const db = new DatabaseSync(storePath), id = "readonly-legacy-log";
  db.exec(`CREATE TABLE workflows(id TEXT PRIMARY KEY,document TEXT NOT NULL,revision INTEGER NOT NULL);
    CREATE TABLE ownership(id TEXT PRIMARY KEY,token TEXT NOT NULL,pid INTEGER NOT NULL,expires INTEGER NOT NULL)`);
  db.prepare("INSERT INTO workflows VALUES(?,?,1)").run(id, JSON.stringify({ id, binding: null, status: "paused",
    updatedAt: new Date().toISOString(), plan: { id, steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] }, steps: {} }));
  db.close();
  const original = fs.readFileSync(storePath);
  for (const command of ["list", "show", "status"]) {
    const result = await cli(command, ...(command === "list" ? [] : [id]), "--store", storePath);
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(command === "list" ? result.json.workflows[0] : result.json.workflow).toMatchObject({ id, active: false, pauseRequested: false });
    expect(fs.readFileSync(storePath)).toEqual(original);
    expect(fs.readdirSync(path.dirname(storePath))).toEqual(["workflow.db"]);
  }
});

it("omits missing optional input and completed-step bindings during CLI preflight and resume", async () => {
  const plan = { id: "optional-cli-bindings", steps: [
    { id: "first", kind: "read", tool: "list_projects", arguments: { limit: "$input.limit" }, optionalInputs: ["limit"] },
    { id: "second", kind: "read", tool: "list_projects", arguments: { limit: "$steps.first.missing" }, optionalInputs: ["limit"] },
  ] };
  writePlan(plan);
  const paused = await cli(...runArgs("readonly"), "--pause-after", "first");
  expect(paused.code, paused.stdout + paused.stderr).toBe(0);
  const resumed = await cli("resume", plan.id, "--store", storePath);
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  const state = snapshot(plan.id);
  expect(state.journal.status).toBe("succeeded");
  expect(state.journal.steps.first.arguments).toEqual({});
  expect(state.journal.steps.second.arguments).toEqual({});
}, 30_000);

it("omits a nested optional source before checking source read permissions", async () => {
  const plan = { id: "optional-nested-source", steps: [
    { id: "created", kind: "write", tool: "create_resume_draft", arguments: {
      title: "无复制来源的新简历", source: { resumeId: "$input.sourceId", expectedRevision: "$input.sourceRevision" },
    }, optionalInputs: ["source"] },
  ] };
  writePlan(plan);
  const result = await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,create_resume_draft" }).done;
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(snapshot(plan.id).journal.steps.created.arguments).toEqual({ title: "无复制来源的新简历", idempotencyKey: expect.any(String) });
}, 30_000);

it("omits a nested optional completed-step source during resume without replaying writes", async () => {
  const plan = { id: "optional-nested-resume", steps: [
    { id: "first", kind: "write", tool: "create_resume_draft", arguments: { title: "首份简历" } },
    { id: "second", kind: "write", tool: "create_resume_draft", arguments: {
      title: "第二份简历", source: { resumeId: "$steps.first.missing", expectedRevision: "a".repeat(64) },
    }, optionalInputs: ["source"] },
  ] };
  writePlan(plan);
  expect((await cli(...runArgs(), "--pause-after", "first")).code).toBe(0);
  const first = snapshot(plan.id).journal.steps.first;
  const resumed = await launch(["resume", plan.id, "--store", storePath], {
    RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,create_resume_draft",
  }).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  const state = snapshot(plan.id);
  expect(state.journal.steps.first).toEqual(first);
  expect(state.journal.steps.second.arguments).toEqual({ title: "第二份简历", idempotencyKey: expect.any(String) });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM resumes").get()).toEqual({ n: 2 }); } finally { db.close(); }
}, 30_000);

it.each(["", "-wal", "-shm", "-journal"])("rejects a journal at the business SQLite path %s before creating any files", async suffix => {
  writePlan({ id: "reserved-sqlite-path", steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] });
  const reserved = path.join(dataDirectory, "resume-life.db" + suffix);
  const args = runArgs("readonly"); args[args.indexOf("--store") + 1] = reserved;
  const result = await cli(...args);
  expect(result.code, result.stdout + result.stderr).toBe(2);
  expect(result.json.error).toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("SQLite 配套文件") });
  expect(fs.existsSync(dataDirectory)).toBe(false);
});

it("rejects aliases of protected SQLite paths before modifying existing bytes", async () => {
  writePlan({ id: "reserved-sqlite-alias", steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] });
  fs.mkdirSync(dataDirectory);
  const linkedData = path.join(directory, "linked-data");
  fs.symlinkSync(dataDirectory, linkedData, process.platform === "win32" ? "junction" : "dir");
  const reserved = path.join(dataDirectory, "resume-life.db-wal");
  const args = runArgs("readonly");
  args[args.indexOf("--store") + 1] = reserved;
  args[args.indexOf("--data-dir") + 1] = linkedData;
  expect((await cli(...args)).json.error.code).toBe("INVALID_ARGUMENT");
  expect(fs.readdirSync(dataDirectory)).toEqual([]);
  fs.writeFileSync(reserved, "");
  const alias = path.join(directory, "hard-linked-journal.db"); fs.linkSync(reserved, alias);
  args[args.indexOf("--store") + 1] = alias;
  expect((await cli(...args)).json.error.code).toBe("INVALID_ARGUMENT");
  expect(fs.statSync(reserved).size).toBe(0);
  expect(fs.readdirSync(dataDirectory)).toEqual(["resume-life.db-wal"]);
  if (process.platform === "win32") {
    args[args.indexOf("--store") + 1] = reserved.toUpperCase();
    expect((await cli(...args)).json.error.code).toBe("INVALID_ARGUMENT");
    expect(fs.statSync(reserved).size).toBe(0);
  }
});

it.each(["resume", "pause"])("rejects a legacy journal moved to a protected path before %s can migrate it", async command => {
  fs.mkdirSync(dataDirectory);
  const reserved = path.join(dataDirectory, "resume-life.db-wal"), id = "moved-legacy-journal";
  const db = new DatabaseSync(reserved);
  db.exec(`CREATE TABLE workflows(id TEXT PRIMARY KEY,document TEXT NOT NULL,revision INTEGER NOT NULL);
    CREATE TABLE ownership(id TEXT PRIMARY KEY,token TEXT NOT NULL,pid INTEGER NOT NULL,expires INTEGER NOT NULL)`);
  db.prepare("INSERT INTO workflows VALUES(?,?,1)").run(id, JSON.stringify({ id, status: "paused", steps: {},
    plan: { id, steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] }, connection: { dataDirectory },
  }));
  db.close();
  const before = fs.readFileSync(reserved);
  const result = await cli(command, id, "--store", reserved);
  expect(result.code, result.stdout + result.stderr).toBe(2);
  expect(result.json.error).toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("SQLite 配套文件") });
  expect(fs.readFileSync(reserved)).toEqual(before);
  expect(fs.readdirSync(dataDirectory)).toEqual(["resume-life.db-wal"]);
});

it.each(["resolved", "preview"])("persists and resumes title-only material rebase catalog inputs after %s", async pauseAfter => {
  const catalog = MCP_RUNTIME_WORKFLOWS.find(flow => flow.id === "material-conflict-resolution")!;
  const reviewedSteps = catalog.steps.slice(-2).map((step, index) => ({ id: index === 0 ? "preview" : "saved", kind: index === 0 ? "preview" : "write", tool: step.tool,
    arguments: Object.fromEntries(Object.entries(step.inputs).map(([key, value]) => [key, typeof value === "string" ? value
      .replace(/^\$projectId$/, "$steps.created.id").replace(/^\$materialId$/, "$steps.material.id")
      .replace(/^\$resolved\./, "$steps.resolved.value.").replace(/^\$preview\./, "$steps.preview.")
      .replace(/^\$persisted.saveKey$/, "$input.saveKey") : value])), optionalInputs: step.optionalInputs }));
  const plan = { id: "material-title-only-cli", variables: { saveKey: "title-only-save-key" }, steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "标题恢复测试" } },
    { id: "project", kind: "read", tool: "get_project", arguments: { id: "$steps.created.id" } },
    { id: "material", kind: "write", tool: "add_project_material", arguments: { projectId: "$steps.created.id", expectedRevision: "$steps.project.project.revision", title: "原始标题", content: "保留的材料正文" } },
    { id: "basis", kind: "context", tool: "get_project_material_context", arguments: { projectId: "$steps.created.id", materialId: "$steps.material.id" } },
    { id: "base", kind: "preview", tool: "preview_project_material_rebase", arguments: { mode: "capture", projectId: "$steps.created.id", materialId: "$steps.material.id", expectedRevision: "$steps.basis.revision" } },
    { id: "resolved", kind: "preview", tool: "preview_project_material_rebase", arguments: { mode: "rebase", projectId: "$steps.created.id", materialId: "$steps.material.id", baseToken: "$steps.base.value.baseToken", proposed: { title: "更新后的标题" } } },
    ...reviewedSteps,
  ] };
  writePlan(plan);
  const paused = await cli(...runArgs("authoring"), "--pause-after", pauseAfter);
  expect(paused.code, paused.stdout + paused.stderr).toBe(0);
  const resumed = await cli("resume", plan.id, "--store", storePath);
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  const state = snapshot(plan.id);
  expect(state.journal.status).toBe("succeeded");
  for (const id of ["preview", "saved"]) {
    expect(state.journal.steps[id].arguments.title).toBe("更新后的标题");
    expect(state.journal.steps[id].arguments).not.toHaveProperty("content");
    expect(state.journal.steps[id].arguments).not.toHaveProperty("filename");
  }
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT title,content FROM project_materials").all()).toEqual([{ title: "更新后的标题", content: "保留的材料正文" }]); }
  finally { db.close(); }
}, 40_000);

it.each(["step", "literal", "input", "read"].flatMap(binding => [false, true].map(resume => ({ binding, resume }))))("imports a resume with only file-import permissions ($binding, resume=$resume)", async ({ binding, resume }) => {
  const plan = importedResumePlan({ id: "limited-resume-import", filename: "resume.txt", bytes: Buffer.from("姓名：示例人物\n参与 SQLite 项目。"),
    result: { title: "限权导入", basic: { name: "示例人物" }, summary: { text: "参与 SQLite 项目。" } } });
  if (binding !== "step") {
    // The catalog shares one persisted key between submit, preview and save.
    Object.assign(plan.variables, { proposalKey: "shared-import-proposal" });
    const proposalKey = binding === "literal" ? "shared-import-proposal" : "$input.proposalKey";
    Object.assign(plan.steps[3]!.arguments, { idempotencyKey: binding === "read" ? "$steps.key.value.source.direction" : proposalKey });
    Object.assign(plan.steps[4]!.arguments, { proposalKey });
    Object.assign(plan.steps[5]!.arguments, { proposalKey });
    // Valid step names must not read inherited checkpoint properties.
    if (binding === "literal") plan.steps[3]!.id = "__defineGetter__";
  }
  const keyStep = { id: "key", kind: "context", tool: "get_practice_generation_context",
    arguments: { source: { kind: "job", direction: "shared-import-proposal", jd: "fixture", count: 1 } } };
  writePlan(binding === "read" ? { ...plan, steps: [keyStep, ...plan.steps] } : plan);
  const allowed = ["get_mcp_status", "begin_mcp_upload", "get_mcp_upload", "append_mcp_upload", "complete_mcp_upload",
    "extract_uploaded_file", "start_mcp_job", "get_mcp_job", "get_mcp_job_result", "get_file_extraction",
    "get_file_import_context", "submit_file_import", "preview_file_import", "save_file_import", ...(binding === "read" ? [keyStep.tool] : [])];
  const env = { RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed.join(",") };
  const first = await launch([...runArgs(), ...(resume ? ["--pause-after", plan.steps[3]!.id] : [])], env).done;
  expect(first.code, first.stdout + first.stderr).toBe(0);
  if (resume) {
    expect(snapshot(plan.id).journal.status).toBe("paused");
    const continued = await launch(["resume", plan.id, "--store", storePath], env).done;
    expect(continued.code, continued.stdout + continued.stderr).toBe(0);
  }
  const state = snapshot(plan.id);
  expect(state.journal.status).toBe("succeeded");
  expect(state.journal.steps.saved.result).toEqual({ id: 1 });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT title FROM resumes").all()).toEqual([{ title: "限权导入" }]); }
  finally { db.close(); }
}, 30_000);

it.each([["resume", "literal"], ["resume", "read"], ["resume", "resume"], ["project", "read"]] as const)(
  "checks a stored %s import proposal using its actual source (%s)", async (kind, keySource) => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  const proposalKey = "existing-file-import-proposal";
  try {
    const upload = await client.uploadBytes({ bytes: Buffer.from("sample engineering experience"), filename: "sample.txt", purpose: kind, idempotencyKey: "proposal-upload" });
    const extraction = await client.call("extract_uploaded_file", { uploadId: upload.uploadId, idempotencyKey: "proposal-extraction" });
    const target = kind === "resume" ? { kind } : { kind, projectId: (await client.call("create_project", { name: "sample project", idempotencyKey: "proposal-project" })).id };
    const source = { extractionKey: extraction.extractionKey, target };
    const context = await client.readContext("get_file_import_context", { source });
    await client.call("submit_file_import", { source, expectedRevision: context.revision, idempotencyKey: proposalKey,
      result: kind === "resume" ? { title: "sample resume", summary: { text: "sample experience" } } : { title: "sample material" } });
    const fixture = await client.call("create_application", { company: "source fixture", role: "dev", notes: proposalKey, idempotencyKey: "proposal-fixture" });
    const plan = { id: "stored-import-proposal", steps: [
      ...(keySource === "literal" ? [] : [{ id: "source", kind: "read", tool: "get_application", arguments: { id: fixture.id } }]),
      ...(kind === "project" ? [{ id: "write", kind: "write", tool: "create_application", arguments: { company: "must not be created", role: "dev" } }] : []),
      { id: "preview", kind: "context", tool: "preview_file_import", arguments: { proposalKey: keySource === "literal" ? proposalKey : "$steps.source.application.notes" } },
    ] };
    const tools = ["get_mcp_status", "get_mcp_upload", "get_file_extraction", "get_file_import_context", ...plan.steps.map(step => step.tool)];
    const env = { RESUME_LIFE_MCP_ALLOWED_TOOLS: tools.join(",") };
    writePlan(plan);
    if (keySource === "resume") {
      const paused = await launch([...runArgs(), "--pause-after", "source"], env).done;
      expect(paused.code, paused.stdout + paused.stderr).toBe(0);
    }
    const result = await launch(keySource === "resume" ? ["resume", plan.id, "--store", storePath] : runArgs(), env).done;
    if (kind === "resume") {
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(snapshot(plan.id).journal.steps.preview.result).toMatchObject({ previewToken: expect.any(String), value: { kind, proposalKey } });
    } else {
      expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("对应来源读取工具未获授权") } });
      expect(snapshot(plan.id).journal.steps.source.status).toBe("succeeded");
      expect((await client.call("list_applications")).items).toHaveLength(1);
    }
  } finally { await client.close(); }
}, 40_000);

it("lists bounded pages of summaries and preserves the show response for legacy journals", async () => {
  const store = openWorkflowStore(storePath);
  try {
    for (const id of ["list-page-a", "list-page-b", "list-page-c"]) {
      const owner = store.acquire(id);
      owner.save({ version: 1, id, status: "paused", binding: null, updatedAt: "2026-11-28T01:00:00.000Z",
        plan: { id, variables: { secret: "private-input" }, steps: [{ id: "read", kind: "read", tool: "get_mcp_status" }] },
        steps: { read: { status: "succeeded", result: { secret: "private-result" } } } });
      owner.release();
    }
  } finally { store.close(); }
  const first = await cli("list", "--store", storePath, "--limit", "2");
  expect(first.code, first.stderr).toBe(0);
  expect(first.json.workflows.map((item: { id: string }) => item.id)).toEqual(["list-page-c", "list-page-b"]);
  expect(first.json.nextCursor).toEqual(expect.any(String));
  expect(first.stdout).not.toMatch(/private-input|private-result/);
  const shown = await cli("show", "list-page-c", "--store", storePath);
  expect(first.json.workflows[0]).toEqual(shown.json.workflow);
  const next = await cli("list", "--store", storePath, "--limit", "2", "--cursor", first.json.nextCursor);
  expect(next.code, next.stderr).toBe(0);
  expect(next.json.workflows.map((item: { id: string }) => item.id)).toEqual(["list-page-a"]);
  expect(next.json.nextCursor).toBeNull();
  for (const args of [["--limit", "101"], ["--limit", "1e1"], ["--cursor", "invalid"]]) {
    const invalid = await cli("list", "--store", storePath, ...args);
    expect(invalid.code).toBe(2);
    expect(invalid.json.error.code).toBe("INVALID_ARGUMENT");
  }
});

it("resumes an immutable legacy CLI plan larger than the new plan-file limit", async () => {
  const plan = { id: "legacy-cli-large-plan", variables: { text: "x".repeat(17 * 1024 * 1024) },
    steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] };
  writePlan(plan);
  const rejected = await cli(...runArgs("readonly"));
  expect(rejected.code).toBe(2);
  expect(fs.existsSync(storePath)).toBe(false);
  const store = openWorkflowStore(storePath);
  try {
    const owner = store.acquire(plan.id, { version: 1, id: plan.id, plan, binding: null, status: "starting", steps: {},
      updatedAt: new Date().toISOString(), fingerprint: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
      connection: { dataDirectory, preset: "readonly", repositoryRoots: [], cwd: path.resolve(".") } });
    owner.release();
  } finally { store.close(); }
  const recovered = await cli("resume", plan.id, "--store", storePath);
  expect(recovered.code, recovered.stdout + recovered.stderr).toBe(0);
  expect(snapshot(plan.id).journal).toMatchObject({ status: "succeeded", plan });
}, 30_000);

it.each([
  { tool: "get_portfolio_sources", kind: "read", missing: "get_project" },
  { tool: "create_resume_draft", kind: "write", missing: "get_resume" },
  { tool: "get_notebook_organization_context", kind: "read", missing: "get_notebook_entry" },
  { tool: "search_records_page", kind: "read", missing: "list_bank_entries" },
  { tool: "capture_project_repository", kind: "job", missing: "get_repository_capture" },
  { tool: "get_practice_answer_context", kind: "read", missing: "get_interview" },
])("preflights unresolved legacy argument sources for $tool before earlier writes", async ({ tool, kind, missing }) => {
  const plan = { id: "legacy-deferred-sources", steps: [
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } },
    { id: "later", kind: "read", tool: "get_mcp_status" },
    { id: "source", kind, tool, arguments: "$steps.later" },
  ] };
  const store = openWorkflowStore(storePath);
  try {
    const owner = store.acquire(plan.id, { version: 1, id: plan.id, plan, binding: null, status: "starting", steps: {},
      updatedAt: new Date().toISOString(), fingerprint: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
      connection: { dataDirectory, preset: "collaboration", repositoryRoots: [directory], cwd: path.resolve(".") } });
    owner.release();
  } finally { store.close(); }
  const original = snapshot(plan.id).journal;
  const allowed = mcpPresets.collaboration.tools.filter((name: string) => name !== missing);
  const resumed = await launch(["resume", plan.id, "--store", storePath], {
    RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed.join(","), RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([directory]),
  }).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(1);
  expect(JSON.parse(resumed.stdout).error).toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining(missing) });
  expect(snapshot(plan.id).journal).toEqual(original);
  expect(fs.existsSync(dataDirectory)).toBe(false);
});

it("resumes a legacy annotated plan without repeating its committed write", async () => {
  const plan = applicationPlan();
  writePlan(plan);
  const paused = await cli(...runArgs(), "--pause-after", "created");
  expect(paused.code, paused.stdout + paused.stderr).toBe(0);
  const annotated = { ...plan, description: "Legacy caller annotations", steps: plan.steps.map(step => ({ ...step, purpose: `Complete ${step.id}` })) };
  const store = openWorkflowStore(storePath);
  try {
    const owner = store.acquire(plan.id);
    try {
      const original = owner.load();
      owner.save({ ...original, plan: annotated, fingerprint: createHash("sha256").update(JSON.stringify(annotated)).digest("hex") });
    } finally { owner.release(); }
  } finally { store.close(); }
  const original = snapshot(plan.id).journal;
  const resumed = await cli("resume", plan.id, "--store", storePath);
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(plan.id).journal).toMatchObject({ status: "succeeded", plan: annotated, fingerprint: original.fingerprint,
    steps: { created: original.steps.created, read: { status: "succeeded", result: { application: { id: original.steps.created.result.id } } } } });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 1 }); } finally { db.close(); }
}, 30_000);

it("preflights a job ID from a completed read before the next write", async () => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  try {
    const upload = await client.uploadBytes({ bytes: Buffer.from("synthetic extraction fixture"), filename: "fixture.txt", purpose: "project", idempotencyKey: "bound-job-upload" });
    const job = await client.call("start_mcp_job", { operation: "extract_uploaded_file", arguments: { uploadId: upload.uploadId, ocrMode: "off", idempotencyKey: "bound-job-extraction" } });
    expect((await client.waitForJob(job.jobId, { intervalMs: 20 })).job.status).toBe("succeeded");
    const application = await client.call("create_application", { company: "job reference fixture", role: "developer", notes: job.jobId, idempotencyKey: "bound-job-source" });
    const plan = { id: "resolved-job-permission", steps: [
      { id: "source", kind: "read", tool: "get_application", arguments: { id: application.id } },
      { id: "created", kind: "write", tool: "create_project", arguments: { name: "must not be written" } },
      { id: "read", kind: "read", tool: "get_mcp_job", arguments: { jobId: "$steps.source.application.notes" } },
    ] };
    writePlan(plan);
    const result = await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_application,create_project,get_mcp_job,get_mcp_upload" }).done;
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(snapshot(plan.id).journal.steps.source.status).toBe("succeeded");
    expect(snapshot(plan.id).journal.steps.created).toBeUndefined();
    expect((await client.call("list_projects")).items).toEqual([]);
  } finally { await client.close(); }
}, 30_000);

it("checks fixed practice questions around the step that can create them", async () => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  try {
    await client.call("get_mcp_status");
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
    try {
      db.exec("INSERT INTO bank_entries(kind, question, created_at) VALUES ('tech','How do transactions work?','')");
    } finally { db.close(); }
    const { items: [entry] } = await client.call("list_bank_entries");
    const create = { id: "create", kind: "write", tool: "create_practice_session", arguments: { entries: [{ id: entry.id, revision: entry.revision }] } };
    const grade = { id: "grade", kind: "read", tool: "get_practice_answer_context", arguments: { questionId: 1 } };
    const grants = { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,list_bank_entries,create_practice_session,get_practice_question,list_practice_sessions,get_practice_answer_context" };

    // The later occurrence of question 1 must not postpone the first mandatory check.
    const early = { id: "grade-before-creation", steps: [grade, create, { ...grade, id: "again" }] };
    writePlan(early);
    const missing = await launch(runArgs(), grants).done;
    expect(JSON.parse(missing.stdout).error.code).toBe("NOT_FOUND");
    expect(snapshot(early.id).journal.steps).toEqual({});

    const plan = { id: "grade-new-question", steps: [create, grade] };
    writePlan(plan);
    const run = await launch(runArgs(), grants).done;
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(snapshot(plan.id).journal.steps.grade.result).toMatchObject({ id: 1, source: "bank", question: entry.question });

    const change = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
    try { change.exec("UPDATE drills SET source='interview' WHERE id=1"); } finally { change.close(); }
    const denied = { ...plan, id: "protected-before-creation" };
    writePlan(denied);
    const forbidden = await launch(runArgs(), grants).done;
    expect(JSON.parse(forbidden.stdout).error.code).toBe("FORBIDDEN");
    expect(snapshot(denied.id).journal.steps).toEqual({});
  } finally { await client.close(); }
}, 40_000);

it("checks the source of a question produced by save_generated_practice", async () => {
  const source = { kind: "job", direction: "backend", count: 1 };
  const question = "How do transactions work?";
  const plan = { id: "grade-generated-question", steps: [
    { id: "context", kind: "context", tool: "get_practice_generation_context", arguments: { source } },
    { id: "save", kind: "write", tool: "save_generated_practice",
      arguments: { source, expectedRevision: "$steps.context.revision", result: { questions: [{ question, kind: "tech" }] } } },
    { id: "grade", kind: "read", tool: "get_practice_answer_context", arguments: { questionId: 1 } },
  ] };
  writePlan(plan);
  const run = await launch(runArgs(), {
    RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_practice_generation_context,save_generated_practice,get_practice_question,list_practice_sessions,get_practice_answer_context",
  }).done;
  expect(run.code, run.stdout + run.stderr).toBe(0);
  expect(snapshot(plan.id).journal.steps.grade.result).toMatchObject({ id: 1, source: "bank", question });
}, 30_000);

it("uses the question's actual sources for grading, paging and submitting under restricted grants", async () => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  try {
    const { id: projectId } = await client.call("create_project", { name: "practice source", idempotencyKey: "practice-project" });
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
    try {
      db.prepare("INSERT INTO drills(id,source,project_id,created_at) VALUES (1,'bank',NULL,''),(2,'project',?,''),(3,'interview',NULL,'')").run(projectId);
      db.exec("INSERT INTO drill_questions(id,drill_id,idx,question) VALUES (1,1,1,'bank question'),(2,2,1,'project question'),(3,3,1,'interview question'),(4,1,2,'resume')");
    } finally { db.close(); }
    const grants = { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_practice_question,list_practice_sessions,get_practice_answer_context,read_record_section,submit_practice_answer,create_application" };
    const lookup = (id: number) => ({ id: "lookup", kind: "read", tool: "get_practice_question", arguments: { id } });
    const context = { id: "grade", kind: "read", tool: "get_practice_answer_context", arguments: { questionId: "$steps.lookup.id" } };
    const plan = { id: "bank-question-grading", steps: [lookup(1), context,
      { id: "segment", kind: "read", tool: "read_record_section", arguments: { kind: "$steps.grade.fullContent.kind", id: "$steps.grade.fullContent.id", length: 100 } },
      { id: "submit", kind: "write", tool: "submit_practice_answer", arguments: { questionId: 1, expectedRevision: "$steps.grade.revision",
        answer: "bank answer", evaluation: { depth: 8, structure: 8, authenticity: 8, completeness: 8, comment: "clear answer", reference: "sample answer" } } },
    ] };
    writePlan(plan);
    const bank = await launch(runArgs(), grants).done;
    expect(bank.code, bank.stdout + bank.stderr).toBe(0);
    expect(snapshot(plan.id).journal.steps.grade.result.source).toBe("bank");
    expect(snapshot(plan.id).journal.steps.segment.status).toBe("succeeded");
    expect((await client.call("get_practice_question", { id: 1 })).answer).toBe("bank answer");
    const deniedSection = { id: "protected-section-kind", steps: [lookup(4),
      { id: "earlier", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } },
      { id: "segment", kind: "read", tool: "read_record_section", arguments: { kind: "$steps.lookup.question", id: 1, length: 100 } },
    ] };
    writePlan(deniedSection);
    const deniedPage = await launch(runArgs(), grants).done;
    expect(JSON.parse(deniedPage.stdout).error).toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("get_resume") });
    expect(snapshot(deniedSection.id).journal.steps.lookup.status).toBe("succeeded");
    expect(snapshot(deniedSection.id).journal.steps.earlier).toBeUndefined();
    for (const id of [2, 3]) {
      const restricted = { id: "protected-question-" + id, steps: [lookup(id),
        { id: "earlier", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } }, context] };
      writePlan(restricted);
      const denied = await launch(runArgs(), grants).done;
      expect(JSON.parse(denied.stdout).error.code).toBe("FORBIDDEN");
      expect(snapshot(restricted.id).journal.steps.lookup.status).toBe("succeeded");
      expect(snapshot(restricted.id).journal.steps.earlier).toBeUndefined();
    }
    const resumedPlan = { id: "changed-practice-source", steps: [lookup(1),
      { id: "earlier", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } }, context] };
    writePlan(resumedPlan);
    const paused = await launch([...runArgs(), "--pause-after", "lookup"], grants).done;
    expect(paused.code, paused.stdout + paused.stderr).toBe(0);
    const edit = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
    try { edit.prepare("UPDATE drills SET source='project',project_id=? WHERE id=1").run(projectId); }
    finally { edit.close(); }
    const deniedResume = await launch(["resume", resumedPlan.id, "--store", storePath], grants).done;
    expect(JSON.parse(deniedResume.stdout).error.code).toBe("FORBIDDEN");
    expect(snapshot(resumedPlan.id).journal.steps.earlier).toBeUndefined();
    expect((await client.call("list_applications")).items).toHaveLength(0);
  } finally { await client.close(); }
}, 60_000);

it.each(["get_mcp_job", "get_mcp_job_result", "read_export_artifact"])("rejects an unavailable fixed resource before writes through %s", async tool => {
  const { variables, steps: [create] } = applicationPlan();
  const key = "later-export-key", resourceId = createHash("sha256").update(JSON.stringify(["export_resume", key])).digest("hex");
  const read = { id: "firstRead", kind: "read", tool, arguments: { [tool === "read_export_artifact" ? "artifactId" : "jobId"]: resourceId } };
  const exportWithKey = (id: string, idempotencyKey: string) => ({ id, kind: "job", tool: "export_resume", arguments: {
    source: { resumeId: 1 }, format: "markdown", expectedRevision: "b".repeat(64), idempotencyKey,
  } });
  const id = "missing-fixed-resource";
  writePlan({ id, variables, steps: [create, exportWithKey("unrelated", "another-key"), read,
    exportWithKey("tooLate", key), { ...read, id: "duplicateRead" }] });
  const result = await cli(...runArgs());
  expect(result.json, result.stdout + result.stderr).toMatchObject({ error: { code: "NOT_FOUND" } });
  expect(snapshot(id).journal.steps).toEqual({});
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 0 }); } finally { db.close(); }
}, 30_000);

it.each(["get_mcp_job", "get_mcp_job_result"])("preflights the actual source grants for a fixed job ID through %s", async tool => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  try {
    const upload = await client.uploadBytes({ bytes: Buffer.from("synthetic extraction fixture"), filename: "fixture.txt", purpose: "project", idempotencyKey: "fixed-job-upload" });
    const job = await client.call("start_mcp_job", { operation: "extract_uploaded_file", arguments: { uploadId: upload.uploadId, ocrMode: "off", idempotencyKey: "fixed-job-extraction" } });
    expect((await client.waitForJob(job.jobId, { intervalMs: 20 })).job.status).toBe("succeeded");
    const grants = ["get_mcp_status", tool, "get_mcp_upload", "get_file_extraction"];
    const plan = { id: "minimal-fixed-job-read", steps: [{ id: "read", kind: "read", tool, arguments: { jobId: job.jobId } }] };
    writePlan(plan);
    const result = await launch(runArgs("readonly"), { RESUME_LIFE_MCP_ALLOWED_TOOLS: grants.join(",") }).done;
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(snapshot(plan.id).journal.steps.read.status).toBe("succeeded");

    const restricted = { ...plan, id: "restricted-fixed-job-read", steps: [applicationPlan().steps[0], ...plan.steps], variables: applicationPlan().variables };
    writePlan(restricted);
    const rejected = await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: [...grants.filter(name => name !== "get_file_extraction"), "create_application"].join(",") }).done;
    expect(JSON.parse(rejected.stdout)).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(snapshot(restricted.id).journal.steps.created).toBeUndefined();
    expect((await client.call("list_applications")).items).toEqual([]);
  } finally { await client.close(); }
}, 40_000);

it.each(["expiredResult", "cleanedArtifact", "failedExport", "failedReceipt"])("rejects a terminal fixed resource even with a matching export (%s)", async mode => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  try {
    const resume = await client.call("create_resume_draft", { title: "fixed resource fixture", idempotencyKey: "terminal-fixture" });
    const source = { resumeId: resume.id };
    const context = await client.call("get_resume_export_context", { source });
    const args = { source, expectedRevision: mode === "failedExport" ? "a".repeat(64) : context.revision,
      format: "markdown", idempotencyKey: "terminal-export-key" };
    if (mode === "failedReceipt") {
      const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
      try {
        db.exec("CREATE TRIGGER fail_export_receipt BEFORE INSERT ON mcp_creation_receipts WHEN NEW.tool='export_resume' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
      } finally { db.close(); }
    }
    const job = await client.call("start_mcp_job", { operation: "export_resume", arguments: args });
    const completed = await client.waitForJob(job.jobId, { intervalMs: 20 });
    expect(completed.job.status).toBe(mode === "failedExport" || mode === "failedReceipt" ? "failed" : "succeeded");
    if (mode === "failedReceipt") {
      const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
      try {
        db.exec("DROP TRIGGER fail_export_receipt");
        expect(db.prepare("SELECT 1 FROM mcp_creation_receipts WHERE tool='export_resume' AND request_key=?").get(args.idempotencyKey)).toBeUndefined();
      } finally { db.close(); }
      for (const ext of ["json", "bin"]) expect(fs.existsSync(path.join(dataDirectory, "mcp-artifacts", job.jobId + "." + ext))).toBe(true);
    } else if (mode === "expiredResult") {
      const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
      try { db.prepare("UPDATE mcp_jobs SET updated_at=? WHERE job_id=?").run("2000-01-01T00:00:00.000Z", job.jobId); } finally { db.close(); }
    } else if (mode === "cleanedArtifact") {
      for (const ext of ["json", "bin"]) fs.unlinkSync(path.join(dataDirectory, "mcp-artifacts", completed.result.artifactId + "." + ext));
      const denied = await ResumeLifeClient.connect({ dataDirectory, preset: "readonly", allowedTools: ["read_export_artifact"] });
      try {
        await expect(denied.call("read_export_artifact", { artifactId: completed.result.artifactId })).rejects.toMatchObject({
          code: "NOT_FOUND", message: "产物尚未提交或已失效",
        });
        await expect(denied.call("read_export_artifact", { artifactId: "b".repeat(64) })).rejects.toMatchObject({
          code: "NOT_FOUND", message: "产物尚未提交或已失效",
        });
      } finally { await denied.close(); }
    }
    const { variables, steps: [create] } = applicationPlan(), id = "terminal-fixed-resource";
    writePlan({ id, variables, steps: [create, { id: "replayed", kind: "job", tool: "export_resume", arguments: args },
      mode === "expiredResult" ? { id: "read", kind: "read", tool: "get_mcp_job_result", arguments: { jobId: job.jobId } }
        : { id: "read", kind: "read", tool: "read_export_artifact", arguments: { artifactId: job.jobId } }] });
    const rejected = await cli(...runArgs());
    expect(rejected.json, rejected.stdout + rejected.stderr).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(snapshot(id).journal.steps).toEqual({});
    expect((await client.call("list_applications")).items).toEqual([]);
  } finally { await client.close(); }
}, 40_000);

it.each([
  { shape: "array input", variables: ["legacy company", "developer"], next: [
    { id: "next", kind: "write", tool: "create_application", arguments: { company: "$input.0", role: "$input.1" } },
  ], applications: 2 },
  { shape: "null input", variables: null, next: [{ id: "next", kind: "read", tool: "get_mcp_status" }], applications: 1 },
  { shape: "scalar input", variables: "legacy company", next: [
    { id: "next", kind: "write", tool: "create_application", arguments: { company: "$input", role: "developer" } },
  ], applications: 2 },
  { shape: "null arguments", variables: {}, next: [{ id: "next", kind: "read", tool: "get_mcp_status", arguments: null }], applications: 1 },
  { shape: "whole input arguments", variables: { company: "legacy company", role: "developer" }, next: [
    { id: "next", kind: "write", tool: "create_application", arguments: "$input" },
  ], applications: 2 },
  { shape: "whole later result arguments", variables: {}, next: [
    { id: "next", kind: "write", tool: "create_application", arguments: { company: "legacy company", role: "developer" } },
    { id: "read", kind: "read", tool: "get_application", arguments: "$steps.next" },
  ], applications: 2 },
  { shape: "upload tool annotation", variables: {}, next: [
    { id: "next", kind: "upload", tool: "capture_project_repository", arguments: {
      filename: "legacy.txt", purpose: "resume", base64: Buffer.from("legacy upload").toString("base64"),
    } },
  ], applications: 1 },
  { shape: "optional input annotation", variables: {}, next: [
    { id: "next", kind: "read", tool: "get_application", arguments: { id: "$steps.created.id" }, optionalInputs: { description: "legacy annotation" } },
  ], applications: 1 },
])("resumes legacy $shape through the CLI without replaying a committed write", async legacy => {
  const plan = { id: "legacy-shape-workflow", steps: [
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "original company", role: "developer" } },
    { id: "next", kind: "read", tool: "get_mcp_status" },
  ] };
  writePlan(plan);
  const paused = await cli(...runArgs(), "--pause-after", "created");
  expect(paused.code, paused.stdout + paused.stderr).toBe(0);
  const flow = { ...plan, variables: legacy.variables, steps: [plan.steps[0], ...legacy.next] };
  const store = openWorkflowStore(storePath);
  try {
    const owner = store.acquire(plan.id);
    try {
      owner.save({ ...owner.load(), plan: flow, fingerprint: createHash("sha256").update(JSON.stringify(flow)).digest("hex") });
    } finally { owner.release(); }
  } finally { store.close(); }
  const original = snapshot(plan.id).journal;
  const resumed = await cli("resume", plan.id, "--store", storePath);
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(plan.id).journal).toMatchObject({ status: "succeeded", plan: flow, fingerprint: original.fingerprint,
    steps: { created: original.steps.created, next: { status: "succeeded" } } });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: legacy.applications }); } finally { db.close(); }
}, 30_000);

it("pauses startup from a separate CLI before the MCP connection starts, then resumes the original write", async () => {
  const plan = applicationPlan();
  writePlan(plan);
  const release = path.join(directory, "connect-ready"), waiting = path.join(directory, "connect-waiting");
  const wrapper = path.join(directory, "delayed-connection.mjs");
  fs.writeFileSync(wrapper, `import fs from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    import {ResumeLifeClient} from ${JSON.stringify(pathToFileURL(path.resolve("examples/mcp/client.mjs")).href)};
    import {main} from ${JSON.stringify(pathToFileURL(entry).href)};
    const connect=ResumeLifeClient.connect;
    ResumeLifeClient.connect=async function(options) {
      fs.writeFileSync(${JSON.stringify(waiting)}, 'waiting');
      while(!fs.existsSync(${JSON.stringify(release)})) await delay(10);
      return connect.call(this,options);
    };
    process.exitCode=await main();`);
  const { child, done } = launch(runArgs(), {}, wrapper);
  try {
    await expect.poll(() => fs.existsSync(waiting), { timeout: 15_000 }).toBe(true);
    expect((await cli("status", plan.id, "--store", storePath)).json.workflow).toMatchObject({ status: "starting", active: true, binding: null });
    expect((await cli("list", "--store", storePath)).json.workflows).toMatchObject([{ id: plan.id, status: "starting" }]);
    expect((await cli("pause", plan.id, "--store", storePath)).json.workflow.pauseRequested).toBe(true);
    fs.writeFileSync(release, "connect");
    const stopped = await done;
    expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
    expect(snapshot(plan.id)).toMatchObject({ active: false, pauseRequested: true, journal: { status: "paused", steps: {}, plan } });
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
    try { expect(db.prepare("SELECT count(*) AS n FROM applications").get()).toEqual({ n: 0 }); }
    finally { db.close(); }
    const resumed = await cli("resume", plan.id, "--store", storePath);
    expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
    expect(resumed.json.workflow.status).toBe("succeeded");
    expect(snapshot(plan.id).journal.steps.created.result).toEqual({ id: 1 });
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await done; }
}, 35_000);

it.skipIf(process.platform === "win32")("pauses a live paged read on a foreground process group SIGINT", async () => {
  const id = "terminal-interrupt-workflow";
  writePlan({ id, steps: [
    { id: "catalog", kind: "context", tool: "get_workflow_catalog", arguments: { length: 100 } },
    { id: "next", kind: "read", tool: "list_projects" },
  ] });
  const { child, done } = launch(runArgs("readonly"), {}, entry, true);
  const file = path.join(dataDirectory, "resume-life.db");
  let db: DatabaseSync | undefined;
  try {
    await expect.poll(() => {
      if (!fs.existsSync(file)) return false;
      db ??= new DatabaseSync(file, { readOnly: true });
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='mcp_operation_logs'").get()) return false;
      return !!db.prepare("SELECT 1 FROM mcp_operation_logs WHERE tool='get_workflow_catalog' LIMIT 1").get();
    }, { interval: 10, timeout: 15_000 }).toBe(true);
    process.kill(-child.pid!, "SIGINT");
    const result = await done;
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(snapshot(id).journal).toMatchObject({ status: "paused", steps: { catalog: { status: "succeeded" } } });
    expect(snapshot(id).journal.steps.next).toBeUndefined();
    expect((await cli("resume", id, "--store", storePath)).json.workflow.status).toBe("succeeded");
  } finally { db?.close(); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await done; }
}, 35_000);

it.each([
  { kind: "job", roots: false, index: "$steps.created.id" },
  { kind: "write", roots: true, index: 1 },
])("rejects unreachable repository captures before any earlier write ($kind)", async ({ kind, roots, index }) => {
  writePlan({ id: "unreachable-capture", steps: [applicationPlan().steps[0], {
    id: "capture", kind, tool: "capture_project_repository", arguments: { projectId: 1, repositoryIndex: index,
      expectedCatalogRevision: "a".repeat(64), expectedProjectRevision: "b".repeat(64) },
  }], variables: applicationPlan().variables });
  const configured = roots ? [directory] : [];
  const result = await launch([...runArgs(), ...configured.flatMap(root => ["--repo-root", root])],
    { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify(configured) }).done;
  expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("capture") } });
  expect(fs.existsSync(storePath)).toBe(false);
  expect(fs.existsSync(dataDirectory)).toBe(false);
}, 30_000);

it("permits a deferred repository index while the configured index mapping is intact", async () => {
  const id = "deferred-root-index";
  writePlan({ id, steps: [{ id: "catalog", kind: "context", tool: "get_repository_catalog" },
    { id: "capture", kind: "write", tool: "capture_project_repository", arguments: { projectId: 1,
      repositoryIndex: "$steps.catalog.value.repositories.0.index", expectedCatalogRevision: "$steps.catalog.revision",
      expectedProjectRevision: "a".repeat(64) } }] });
  const result = await launch([...runArgs(), "--repo-root", directory, "--pause-after", "catalog"],
    { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([directory]) }).done;
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(snapshot(id).journal.steps.catalog.result.value.repositories[0].index).toBe(0);
}, 30_000);

it.each(["run", "resume"])("checks each configured catalog directory before pending writes on %s", async command => {
  const id = "unavailable-catalog-directory";
  const first = path.join(directory, "first"), second = path.join(directory, "second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  const env = { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first, second]) };
  writePlan({ id, steps: [
    { id: "before", kind: "read", tool: "list_projects" },
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "root preflight fixture" } },
    { id: "catalog", kind: "context", tool: "get_repository_catalog" },
  ] });
  const args = [...runArgs(), "--repo-root", first, "--repo-root", second];
  if (command === "resume") {
    const run = await launch([...args, "--pause-after", "before"], env).done;
    expect(run.code, run.stdout + run.stderr).toBe(0);
  }
  fs.rmdirSync(second);
  if (command === "resume") fs.writeFileSync(second, "no longer a directory");
  const result = await launch(command === "run" ? args : ["resume", id, "--store", storePath], env).done;
  expect(result.code, result.stdout + result.stderr).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: "CONFIGURATION", message: expect.stringContaining("catalog") });
  if (command === "run") {
    expect(fs.existsSync(storePath)).toBe(false);
    expect(fs.existsSync(dataDirectory)).toBe(false);
  } else {
    expect(Object.keys(snapshot(id).journal.steps)).toEqual(["before"]);
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
    try { expect(db.prepare("SELECT count(*) AS count FROM projects").get()?.count).toBe(0); } finally { db.close(); }
  }
}, 30_000);

it("reports a missing executable and closes when the server exits before the handshake", async () => {
  const env = {};
  await expect(openWorkflowTransport({ command: path.join(directory, "missing"), args: [], cwd: directory, env }))
    .rejects.toMatchObject({ code: "ENOENT" });
  const transport = await openWorkflowTransport({ command: process.execPath, args: ["-e", "process.exit(0)"], cwd: directory, env });
  const closed = new Promise<void>(resolve => { transport.onclose = resolve; });
  await transport.start();
  await closed;
  await Promise.all([transport.close(), transport.close()]);
});

function copyLaunchers() {
  const project = path.join(directory, "project");
  // An isolated launcher tests file resolution without changing the user's .env.local.
  for (const folder of ["scripts", "src/mcp", "src/lib", "examples/mcp"]) {
    fs.mkdirSync(path.join(project, folder), { recursive: true });
    for (const name of fs.readdirSync(path.resolve(folder)).filter(name => name.endsWith(".mjs"))) {
      fs.copyFileSync(path.resolve(folder, name), path.join(project, folder, name));
    }
  }
  return project;
}

it.each([
  ["run", "RESUME_LIFE_MCP_WRITE_ENABLED=false"],
  ["run", "RESUME_LIFE_MCP_ALLOWED_TOOLS=get_mcp_status,get_application"],
  ["resume", "RESUME_LIFE_MCP_WRITE_ENABLED=false"],
  ["resume", "RESUME_LIFE_MCP_ALLOWED_TOOLS=get_mcp_status,get_application"],
])("honors project dotenv restrictions before connecting on %s (%s)", async (command, dotenv) => {
  const project = copyLaunchers();
  fs.writeFileSync(path.join(project, ".env.local"), dotenv + "\n");
  const plan = applicationPlan(); writePlan(plan);
  if (command === "resume") {
    const store = openWorkflowStore(storePath);
    try {
      await runWorkflow(async () => ({ workspaceBinding: "a".repeat(64), workflowBindingVersion: 1, requestBindingVerified: true }), plan, {
        store, connection: { dataDirectory, preset: "collaboration", repositoryRoots: [], cwd: project },
        onCheckpoint: () => { store.requestPause(plan.id); },
      });
    } finally { store.close(); }
  }
  const result = await launch(command === "run" ? runArgs() : ["resume", plan.id, "--store", storePath], {
    RESUME_LIFE_MCP_WRITE_ENABLED: undefined, RESUME_LIFE_MCP_ALLOWED_TOOLS: undefined,
  }, path.join(project, "scripts/mcp-workflow.mjs")).done;
  expect(result.stdout, result.stderr).not.toBe("");
  expect(JSON.parse(result.stdout).error.code, result.stderr).toBe("FORBIDDEN");
  expect(fs.existsSync(dataDirectory)).toBe(false);
});

it("passes the calling process's effective cache policy to stdio on run and resume", async () => {
  const plan = { id: "cache-policy-stdio", steps: ["before", "after"].map(id => ({ id, kind: "read", tool: "get_mcp_status" })) };
  writePlan(plan);
  const command = await launch([...runArgs("readonly"), "--pause-after", "before"], {
    RESUME_LIFE_MCP_CACHE_TTL_HOURS: "1", RESUME_LIFE_MCP_CACHE_MAX_BYTES: "1048576",
  }).done;
  expect(command.code, command.stderr + command.stdout).toBe(0);
  const resumed = await launch(["resume", plan.id, "--store", storePath], {
    RESUME_LIFE_MCP_CACHE_TTL_HOURS: "2", RESUME_LIFE_MCP_CACHE_MAX_BYTES: "2097152",
  }).done;
  expect(resumed.code, resumed.stderr + resumed.stdout).toBe(0);
  const steps = snapshot(plan.id).journal.steps;
  expect([steps.before.result.cache, steps.after.result.cache]).toMatchObject([
    { ttlHours: 1, maxBytes: 1048576 }, { ttlHours: 2, maxBytes: 2097152 },
  ]);
}, 30_000);

it("returns needs-attention exit code for cache BUSY and resumes the original upload after increasing capacity", async () => {
  const plan = { id: "cache-capacity-workflow", steps: [{ id: "uploaded", kind: "upload", arguments: {
    filename: "capacity.txt", purpose: "resume", base64: Buffer.alloc(1024 * 1024, "x").toString("base64"),
  } }] };
  writePlan(plan);
  const full = await launch(runArgs(), { RESUME_LIFE_MCP_CACHE_MAX_BYTES: "1048576" }).done;
  expect(full.code, full.stdout + full.stderr).toBe(3);
  expect(JSON.parse(full.stdout)).toMatchObject({ error: { code: "BUSY" }, workflow: { status: "needs_attention", active: false } });
  const original = snapshot(plan.id).journal.steps.uploaded.arguments;
  const resumed = await launch(["resume", plan.id, "--store", storePath, "--retry"], { RESUME_LIFE_MCP_CACHE_MAX_BYTES: "2097152" }).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(plan.id).journal.steps.uploaded.arguments).toEqual(original);
  expect(snapshot(plan.id).journal.steps.uploaded.result.status).toBe("complete");
}, 30_000);

it("passes the current OCR and browser paths to the real stdio child on run and resume", async () => {
  const project = copyLaunchers();
  fs.symlinkSync(path.resolve("node_modules"), path.join(project, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const trace = path.join(directory, "child-env.jsonl");
  fs.writeFileSync(path.join(project, "scripts/mcp.mjs"), `import fs from "node:fs";
    fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify([process.env.RESUME_LIFE_OCR_DATA_DIR, process.env.PLAYWRIGHT_BROWSERS_PATH]) + "\\n");
    await import(${JSON.stringify(pathToFileURL(path.resolve("scripts/mcp.mjs")).href)});`);
  const runPaths = [path.join(directory, "OCR run"), "0"];
  const resumePaths = [path.join(directory, "OCR resume"), path.join(directory, "browsers resume")];
  fs.writeFileSync(path.join(project, ".env.local"), `RESUME_LIFE_OCR_DATA_DIR='${runPaths[0]}'\nPLAYWRIGHT_BROWSERS_PATH='${runPaths[1]}'\n`);
  const plan = { id: "local-resource-paths", steps: ["before", "after"].map(id => ({ id, kind: "read", tool: "get_mcp_status" })) };
  writePlan(plan);
  const cliPath = path.join(project, "scripts/mcp-workflow.mjs");
  const first = await launch([...runArgs("readonly"), "--pause-after", "before"], {
    RESUME_LIFE_OCR_DATA_DIR: undefined, PLAYWRIGHT_BROWSERS_PATH: undefined,
  }, cliPath).done;
  expect(first.code, first.stderr + first.stdout).toBe(0);
  const second = await launch(["resume", plan.id, "--store", storePath], {
    RESUME_LIFE_OCR_DATA_DIR: resumePaths[0], PLAYWRIGHT_BROWSERS_PATH: resumePaths[1],
  }, cliPath).done;
  expect(second.code, second.stderr + second.stdout).toBe(0);
  expect(fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([runPaths, resumePaths]);
  const connection = snapshot(plan.id).journal.connection;
  expect(connection).not.toHaveProperty("ocrDataDirectory");
  expect(connection).not.toHaveProperty("playwrightBrowsersPath");
}, 30_000);

it.each(["run", "resume"])("validates the cache policy before changing the journal on %s", async command => {
  const plan = { id: "invalid-cache-policy", steps: ["before", "after"].map(id => ({ id, kind: "read", tool: "get_mcp_status" })) };
  writePlan(plan);
  if (command === "resume") expect((await cli(...runArgs("readonly"), "--pause-after", "before")).code).toBe(0);
  const before = command === "resume" ? snapshot(plan.id).journal : undefined;
  const args = command === "run" ? runArgs("readonly") : ["resume", plan.id, "--store", storePath];
  const setting = command === "run" ? "RESUME_LIFE_MCP_CACHE_TTL_HOURS" : "RESUME_LIFE_MCP_CACHE_MAX_BYTES";
  const result = await launch(args, { [setting]: "0" }).done;
  expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "INVALID_ARGUMENT", message: expect.stringContaining(setting) } });
  expect(result.code).toBe(2);
  if (before) expect(snapshot(plan.id).journal).toEqual(before);
  else {
    expect(fs.existsSync(storePath)).toBe(false);
    expect(fs.existsSync(dataDirectory)).toBe(false);
  }
}, 30_000);

it("uses a completed step's actual search domain during resume preflight", async () => {
  const plan = { id: "durable-search-domain", steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "search fixture" } },
    { id: "source", kind: "read", tool: "search_records_page", arguments: { query: "fixture", domains: ["project"] } },
    { id: "matched", kind: "read", tool: "search_records_page", arguments: { query: "fixture", domains: ["$steps.source.items.0.domain"] } },
  ] };
  writePlan(plan);
  expect((await cli(...runArgs(), "--pause-after", "source")).code).toBe(0);
  const resume = ["resume", plan.id, "--store", storePath];
  const denied = await launch(resume, { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,search_records_page,get_project" }).done;
  expect(JSON.parse(denied.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("list_projects") } });
  const resumed = await launch(resume, { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,search_records_page,list_projects,get_project" }).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(plan.id).journal.steps.matched.result.items).toMatchObject([{ domain: "project", title: "search fixture" }]);
}, 30_000);

it("uses initial read results for search domains with a project-only allowlist", async () => {
  const plan = { id: "cold-search-domain", steps: [
    { id: "first", kind: "read", tool: "search_records_page", arguments: { query: "fixture", domains: ["project"] } },
    { id: "second", kind: "read", tool: "search_records_page", arguments: { query: "fixture", domains: "$steps.first.domains" } },
    { id: "third", kind: "read", tool: "search_records_page", arguments: { query: "fixture", domains: ["$steps.second.domains.0"] } },
  ] };
  writePlan(plan);
  const result = await launch(runArgs("readonly"), {
    RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,search_records_page,list_projects,get_project",
  }).done;
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const { second, third } = snapshot(plan.id).journal.steps;
  for (const step of [second, third]) expect(step).toMatchObject({ status: "succeeded", result: { domains: ["project"] } });
}, 30_000);

it("checks search domains revealed by an initial read before an intervening write", async () => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  try {
    await client.call("create_project", { name: "bank_entry", idempotencyKey: "search-domain-fixture" });
    const plan = { id: "resolved-search-before-write", steps: [
      { id: "source", kind: "read", tool: "list_projects" },
      { id: "created", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } },
      { id: "matched", kind: "read", tool: "search_records_page", arguments: { query: "fixture", domains: ["$steps.source.items.0.name"] } },
    ] };
    writePlan(plan);
    const result = await launch(runArgs(), {
      RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,list_projects,create_application,search_records_page",
    }).done;
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("list_bank_entries") } });
    const { source, created } = snapshot(plan.id).journal.steps;
    expect(source).toMatchObject({ status: "succeeded", result: { items: [{ name: "bank_entry" }] } });
    expect(created?.status).not.toBe("succeeded");
    expect((await client.call("list_applications")).items).toHaveLength(0);
  } finally { await client.close(); }
}, 30_000);

it("still checks fixed domains beside a pending read selector at startup", async () => {
  writePlan({ id: "mixed-search-domains", steps: [
    { id: "source", kind: "read", tool: "search_records_page", arguments: { query: "fixture", domains: ["project"] } },
    { id: "matched", kind: "read", tool: "search_records_page", arguments: {
      query: "fixture", domains: ["bank_entry", "$steps.source.domains.0"],
    } },
  ] });
  const result = await launch(runArgs("readonly"), {
    RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,search_records_page,list_projects,get_project",
  }).done;
  const error = JSON.parse(result.stdout).error;
  expect(error).toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("list_bank_entries") });
  expect(error.message).not.toContain("list_resumes");
  expect(fs.existsSync(storePath)).toBe(false);
}, 30_000);

it("removes revoked repository roots from the resumed stdio catalog", async () => {
  const first = path.join(directory, "first"), second = path.join(directory, "second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  const plan = { id: "restricted-repository-catalog", steps: ["before", "after"].map(id => ({ id, kind: "context", tool: "get_repository_catalog" })) };
  writePlan(plan);
  const run = await launch([...runArgs("readonly"), "--repo-root", first, "--repo-root", second, "--pause-after", "before"], {
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first, second]),
  }).done;
  expect(run.code, run.stdout + run.stderr).toBe(0);
  const resumed = await launch(["resume", plan.id, "--store", storePath], { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([second]) }).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  const { before, after } = snapshot(plan.id).journal.steps;
  expect(before.result.value.repositories.map((r: { name: string }) => r.name)).toEqual(["first", "second"]);
  expect(after.result.value.repositories.map((r: { name: string }) => r.name)).toEqual(["second"]);
}, 30_000);

function writeCapturePlan(consume = true) {
  const first = path.join(directory, "first"), second = path.join(directory, "second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  fs.writeFileSync(path.join(first, "package.json"), '{"name":"capture-permission-fixture"}');
  fs.writeFileSync(path.join(first, "index.js"), 'export const sample = "synthetic";');
  const id = "saved-capture-permission";
  const steps: Array<{ id: string; kind: string; tool: string; arguments?: Record<string, unknown> }> = [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "capture source" } },
    { id: "catalog", kind: "context", tool: "get_repository_catalog" },
    { id: "context", kind: "context", tool: "get_project_material_context", arguments: { projectId: "$steps.created.id" } },
    { id: "captured", kind: "job", tool: "capture_project_repository", arguments: { projectId: "$steps.created.id", repositoryIndex: 0,
      expectedCatalogRevision: "$steps.catalog.revision", expectedProjectRevision: "$steps.context.revision" } },
  ];
  if (consume) steps.push(
    { id: "pendingCreate", kind: "write", tool: "create_project", arguments: { name: "pending write" } },
    { id: "readCapture", kind: "context", tool: "get_repository_capture", arguments: { idempotencyKey: "$steps.captured.capture.idempotencyKey" } },
  );
  writePlan({ id, steps });
  return { id, first, second };
}

function writeEvidenceReceiptPlan(tool: "save_repository_evidence" | "save_repository_evidence_update", laterSource = false) {
  const fixture = writeCapturePlan(false);
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  plan.steps.push({ id: "captureBody", kind: "context", tool: "get_repository_capture", arguments: { idempotencyKey: "$steps.captured.capture.idempotencyKey" } });
  let args: Record<string, unknown> = { projectId: "$steps.created.id", captureKey: "$steps.captured.capture.idempotencyKey", fileIndexes: [0],
    expectedCaptureRevision: "$steps.captureBody.revision", expectedProjectRevision: "$steps.context.revision" };
  if (tool === "save_repository_evidence_update") {
    const source = { projectId: "$steps.created.id", baseCaptureKey: "$steps.captured.capture.idempotencyKey", nextCaptureKey: "$steps.nextCaptured.capture.idempotencyKey" };
    args = { ...source, expectedRevision: "$steps.diff.revision", selections: [{ locator: "$steps.captureBody.value.files.0.locator", action: "upsert" }] };
    plan.steps.push(
      { id: "nextCaptured", kind: "job", tool: "capture_project_repository", arguments: { ...plan.steps[3].arguments } },
      { id: "diff", kind: "context", tool: "get_repository_evidence_diff", arguments: source },
      { id: "preview", kind: "preview", tool: "preview_repository_evidence_update", arguments: args },
    );
    args = { ...args, previewToken: "$steps.preview.previewToken" };
  }
  plan.steps.push({ id: "saved", kind: "write", tool, arguments: args });
  if (laterSource) plan.steps.push(
    { id: "pendingCreate", kind: "write", tool: "create_project", arguments: { name: "must wait for source validation" } },
    { id: "readCapture", kind: "context", tool: "get_repository_capture", arguments: { idempotencyKey: "$steps.captured.capture.idempotencyKey" } },
  );
  writePlan(plan);
  return fixture;
}

async function interruptEvidenceSave(tool: "save_repository_evidence" | "save_repository_evidence_update", committed = true, laterSource = false) {
  const fixture = writeEvidenceReceiptPlan(tool, laterSource);
  const worker = path.join(directory, "drop-evidence-reply.mjs");
  fs.writeFileSync(worker, `import {ResumeLifeClient} from ${JSON.stringify(pathToFileURL(path.resolve("examples/mcp/client.mjs")).href)};
    import {main} from ${JSON.stringify(pathToFileURL(entry).href)};
    const originalCall = ResumeLifeClient.prototype.call;
    ResumeLifeClient.prototype.call = async function(name, args, options) {
      if (name === ${JSON.stringify(tool)}) {
        ${committed ? "await originalCall.call(this, name, args, options);" : ""}
        throw Object.assign(new Error("Simulated lost write response"), {code: "TRANSPORT"});
      }
      return originalCall.call(this, name, args, options);
    };
    process.exitCode = await main();`);
  const interrupted = await launch([...runArgs(), "--repo-root", fixture.first], {
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([fixture.first]),
  }, worker).done;
  expect(interrupted.code, interrupted.stdout + interrupted.stderr).toBe(3);
  expect(JSON.parse(interrupted.stdout).error.code).toBe("TRANSPORT");
  const saved = snapshot(fixture.id).journal.steps.saved;
  expect(saved).toMatchObject({ status: "pending", arguments: { idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(saved.result).toBeUndefined();
  expect(saved.terminal).toBe(false);
  return { ...fixture, arguments: saved.arguments };
}

function invalidateEvidenceSource(first: string, mode: string) {
  if (mode === "expired") {
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
    try { db.exec("UPDATE mcp_creation_receipts SET created_at='2000-01-01 00:00:00' WHERE tool='capture_project_repository'"); }
    finally { db.close(); }
  }
  if (mode === "removed") fs.renameSync(first, first + "-removed");
  return { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify(mode === "revoked" ? [] : [first]) };
}

it.each([
  { committed: false, mode: "expired" }, { committed: false, mode: "revoked" }, { committed: false, mode: "removed" },
  { committed: true, mode: "expired" }, { committed: true, mode: "revoked" }, { committed: true, mode: "removed" },
])("preflights later sources before the pending project's first write ($mode, committed=$committed)", async ({ committed, mode }) => {
  const { id, first } = writeCapturePlan();
  const worker = path.join(directory, "interrupt-pending-project.mjs");
  fs.writeFileSync(worker, `import {ResumeLifeClient} from ${JSON.stringify(pathToFileURL(path.resolve("examples/mcp/client.mjs")).href)};
    import {main} from ${JSON.stringify(pathToFileURL(entry).href)};
    const originalCall = ResumeLifeClient.prototype.call;
    ResumeLifeClient.prototype.call = async function(name,args,options) {
      if(name === 'create_project' && args.name === 'pending write') {
        ${committed ? "await originalCall.call(this,name,args,options);" : ""}
        throw Object.assign(new Error('Interrupted before checkpoint'),{code:'TRANSPORT'});
      }
      return originalCall.call(this,name,args,options);
    };
    process.exitCode = await main();`);
  const initial = await launch([...runArgs(), "--repo-root", first], { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first]) }, worker).done;
  expect(initial.code, initial.stdout + initial.stderr).toBe(3);
  const original = snapshot(id).journal.steps.pendingCreate;
  expect(original).toMatchObject({ status: "pending", terminal: false });
  const resumed = await launch(["resume", id, "--store", storePath, "--retry"], invalidateEvidenceSource(first, mode)).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(3);
  expect(JSON.parse(resumed.stdout).error.code).toBe(mode === "expired" ? "NOT_FOUND" : mode === "removed" ? "CONFIGURATION" : "FORBIDDEN");
  const pending = snapshot(id).journal.steps.pendingCreate;
  expect(pending.arguments).toEqual(original.arguments);
  expect(pending.status).toBe(committed ? "succeeded" : "pending");
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: committed ? 2 : 1 });
    expect(Boolean(db.prepare("SELECT 1 FROM mcp_creation_receipts WHERE tool='create_project' AND request_key=?").get(original.arguments.idempotencyKey))).toBe(committed);
  } finally { db.close(); }
}, 40_000);

it.each([
  ["save_repository_evidence", "expired"], ["save_repository_evidence", "revoked"], ["save_repository_evidence", "removed"],
  ["save_repository_evidence_update", "expired"], ["save_repository_evidence_update", "revoked"], ["save_repository_evidence_update", "removed"],
] as const)("recovers a committed %s receipt after its source is %s", async (tool, mode) => {
  const { id, first, arguments: originalArgs } = await interruptEvidenceSave(tool);
  const env = invalidateEvidenceSource(first, mode);
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  let result;
  try {
    const receipt = db.prepare("SELECT result_json FROM mcp_operation_results WHERE tool=? AND request_key=?").get(tool, originalArgs.idempotencyKey) as { result_json: string };
    result = JSON.parse(receipt.result_json);
    expect(db.prepare("SELECT count(*) AS n FROM project_repository_evidence").get()).toEqual({ n: 1 });
  } finally { db.close(); }
  const resumed = await launch(["resume", id, "--store", storePath, "--retry"], env).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(id).journal).toMatchObject({ status: "succeeded", steps: { saved: { status: "succeeded", arguments: originalArgs, result } } });
  const verified = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(verified.prepare("SELECT count(*) AS n FROM project_repository_evidence").get()).toEqual({ n: 1 }); }
  finally { verified.close(); }
}, 40_000);

it.each([
  ["save_repository_evidence", "expired"], ["save_repository_evidence", "revoked"],
  ["save_repository_evidence_update", "expired"], ["save_repository_evidence_update", "revoked"],
] as const)("rejects uncommitted %s recovery when its source is %s", async (tool, mode) => {
  const { id, first, arguments: originalArgs } = await interruptEvidenceSave(tool, false);
  const resumed = await launch(["resume", id, "--store", storePath, "--retry"], invalidateEvidenceSource(first, mode)).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(3);
  const code = mode === "expired" ? "NOT_FOUND" : "FORBIDDEN";
  expect(JSON.parse(resumed.stdout)).toMatchObject({ error: { code } });
  expect(snapshot(id).journal.steps.saved).toMatchObject({ status: "pending", arguments: originalArgs, error: { code } });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) AS n FROM project_repository_evidence").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT 1 FROM mcp_creation_receipts WHERE tool=?").get(tool)).toBeUndefined();
  } finally { db.close(); }
}, 40_000);

it.each([
  { mode: "expired", pause: false }, { mode: "revoked", pause: false },
  { mode: "expired", pause: true }, { mode: "revoked", pause: true },
])("persists the recovered receipt before checking later sources ($mode, pause=$pause)", async ({ mode, pause }) => {
  const { id, first, arguments: originalArgs } = await interruptEvidenceSave("save_repository_evidence", true, true);
  const env = invalidateEvidenceSource(first, mode);
  const resumed = await launch(["resume", id, "--store", storePath, "--retry", ...(pause ? ["--pause-after", "saved"] : [])], env).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(pause ? 0 : 3);
  const journal = snapshot(id).journal;
  expect(journal.steps.saved).toMatchObject({ status: "succeeded", arguments: originalArgs, result: { id: 1, materialIds: [1] } });
  expect(journal.steps.pendingCreate).toBeUndefined();
  if (pause) {
    expect(journal.status).toBe("paused");
    const continued = await launch(["resume", id, "--store", storePath], env).done;
    expect(JSON.parse(continued.stdout)).toMatchObject({ error: { code: mode === "expired" ? "NOT_FOUND" : "FORBIDDEN" } });
    expect(snapshot(id).journal.steps.pendingCreate).toBeUndefined();
  } else {
    expect(journal).toMatchObject({ status: "needs_attention", error: { code: mode === "expired" ? "NOT_FOUND" : "FORBIDDEN", stepId: "pendingCreate" } });
  }
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM project_repository_evidence").get()).toEqual({ n: 1 });
  } finally { db.close(); }
}, 40_000);

it.each(["none", "unrelated", "source"])("checks saved capture roots before resumed writes when remaining authorization is %s", async remaining => {
  const { id, first, second } = writeCapturePlan();
  const initial = await launch([...runArgs(), "--repo-root", first, "--repo-root", second, "--pause-after", "captured"], {
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first, second]),
  }).done;
  expect(initial.code, initial.stdout + initial.stderr).toBe(0);
  const roots = remaining === "none" ? [] : remaining === "source" ? [first] : [second];
  const resumed = await launch(["resume", id, "--store", storePath], { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify(roots) }).done;
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try {
    if (remaining === "source") {
      expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
      expect(snapshot(id).journal.status).toBe("succeeded");
      expect(db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 2 });
    } else {
      expect(JSON.parse(resumed.stdout)).toMatchObject({ error: { code: "FORBIDDEN" } });
      expect(snapshot(id).journal.steps.pendingCreate).toBeUndefined();
      expect(db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 1 });
    }
  } finally { db.close(); }
}, 40_000);

it.each([false, true])("checks capture consumers without requiring roots for job polling itself (consume=%s)", async consume => {
  const { id, first, second } = writeCapturePlan(consume);
  const worker = path.join(directory, "disconnect-capture-poll.mjs");
  fs.writeFileSync(worker, `import {ResumeLifeClient} from ${JSON.stringify(pathToFileURL(path.resolve("examples/mcp/client.mjs")).href)};
    import {main} from ${JSON.stringify(pathToFileURL(entry).href)};
    const originalCall = ResumeLifeClient.prototype.call;
    ResumeLifeClient.prototype.call = async function(name, args, options) {
      if (name === "get_mcp_job") {
        ResumeLifeClient.prototype.call = originalCall;
        await this.waitForJob(args.jobId, {intervalMs: 20});
        await this.close();
      }
      return originalCall.call(this, name, args, options);
    };
    process.exitCode = await main();`);
  const interrupted = await launch([...runArgs(), "--repo-root", first, "--repo-root", second], {
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first, second]),
  }, worker).done;
  expect(interrupted.code, interrupted.stdout + interrupted.stderr).toBe(3);
  const pending = snapshot(id).journal.steps.captured;
  expect(pending).toMatchObject({ status: "pending", jobId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const resumed = await launch(["resume", id, "--store", storePath, "--retry"], {
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify(consume ? [second] : []),
  }).done;
  if (consume) {
    expect(JSON.parse(resumed.stdout)).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(snapshot(id).journal.steps.pendingCreate).toBeUndefined();
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
    try { expect(db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 1 }); } finally { db.close(); }
  } else {
    expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
    expect(snapshot(id).journal.steps.captured).toMatchObject({ status: "succeeded", jobId: pending.jobId });
  }
}, 40_000);

it("allows an empty repository catalog after revoking the last directory", async () => {
  const id = "empty-catalog-resume";
  writePlan({ id, steps: ["before", "after"].map(id => ({ id, kind: "context", tool: "get_repository_catalog" })) });
  const initial = await launch([...runArgs("readonly"), "--repo-root", directory, "--pause-after", "before"], {
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([directory]),
  }).done;
  expect(initial.code, initial.stdout + initial.stderr).toBe(0);
  const resumed = await launch(["resume", id, "--store", storePath], { RESUME_LIFE_MCP_REPO_ROOTS: "[]" }).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(id).journal.steps.after.result.value.repositories).toEqual([]);
}, 30_000);

it("rejects deferred stored capture sources after a partial root revocation before writes", async () => {
  const { id, first, second } = writeCapturePlan(false);
  const env = { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first, second]) };
  const captured = await launch([...runArgs(), "--repo-root", first, "--repo-root", second], env).done;
  expect(captured.code, captured.stdout + captured.stderr).toBe(0);
  const jobId = snapshot(id).journal.steps.captured.jobId;
  const deferredId = "deferred-capture-origin";
  writePlan({ id: deferredId, steps: [
    { id: "before", kind: "read", tool: "list_projects" },
    { id: "pendingCreate", kind: "write", tool: "create_project", arguments: { name: "pending write" } },
    { id: "descriptor", kind: "read", tool: "get_mcp_job_result", arguments: { jobId } },
    { id: "readCapture", kind: "context", tool: "get_repository_capture", arguments: { idempotencyKey: "$steps.descriptor.capture.idempotencyKey" } },
  ] });
  const initial = await launch([...runArgs(), "--repo-root", first, "--repo-root", second, "--pause-after", "before"], env).done;
  expect(initial.code, initial.stdout + initial.stderr).toBe(0);
  const resumed = await launch(["resume", deferredId, "--store", storePath], { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([second]) }).done;
  expect(JSON.parse(resumed.stdout)).toMatchObject({ error: { code: "FORBIDDEN" } });
  expect(snapshot(deferredId).journal.steps.pendingCreate).toBeUndefined();
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: 1 }); } finally { db.close(); }
}, 40_000);

it.each([
  { command: "run", expired: true }, { command: "resume", expired: true },
  { command: "run", expired: false }, { command: "resume", expired: false },
])("checks newly resolved capture keys before writes on $command (expired=$expired)", async ({ command, expired }) => {
  const { id, first } = writeCapturePlan(false);
  const env = { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first]) };
  const captured = await launch([...runArgs(), "--repo-root", first], env).done;
  expect(captured.code, captured.stdout + captured.stderr).toBe(0);
  const jobId = snapshot(id).journal.steps.captured.jobId;
  if (expired) invalidateEvidenceSource(first, "expired");
  const deferredId = "resolved-capture-before-write";
  writePlan({ id: deferredId, steps: [
    { id: "descriptor", kind: "read", tool: "get_mcp_job", arguments: { jobId } },
    { id: "pendingCreate", kind: "write", tool: "create_project", arguments: { name: "requires usable capture" } },
    { id: "readCapture", kind: "context", tool: "get_repository_capture", arguments: { idempotencyKey: "$steps.descriptor.idempotencyKey" } },
  ] });
  let result = await launch([...runArgs(), "--repo-root", first, ...(command === "resume" ? ["--pause-after", "descriptor"] : [])], env).done;
  if (command === "resume") {
    expect(result.code, result.stdout + result.stderr).toBe(0);
    result = await launch(["resume", deferredId, "--store", storePath], env).done;
  }
  const journal = snapshot(deferredId).journal;
  expect(journal.steps.descriptor.status).toBe("succeeded");
  if (expired) {
    expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(journal.steps.pendingCreate).toBeUndefined();
  } else {
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(journal.status).toBe("succeeded");
  }
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT count(*) AS n FROM projects").get()).toEqual({ n: expired ? 1 : 2 }); }
  finally { db.close(); }
}, 40_000);

it("preflights the server's repository root limit before executing earlier writes", async () => {
  writePlan({ id: "too-many-repo-roots", steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "root limit fixture" } },
    { id: "catalog", kind: "context", tool: "get_repository_catalog" },
  ] });
  const roots = Array.from({ length: 33 }, (_, i) => path.join(directory, String(i)));
  const run = await launch([...runArgs(), ...roots.flatMap(root => ["--repo-root", root])], { RESUME_LIFE_MCP_REPO_ROOTS: undefined }).done;
  expect(JSON.parse(run.stdout)).toMatchObject({ error: { code: "INVALID_ARGUMENT", message: expect.stringContaining("32") } });
  expect(run.code).toBe(2);
  expect(fs.existsSync(storePath)).toBe(false);
  expect(fs.existsSync(dataDirectory)).toBe(false);
}, 30_000);

it("stops before pending writes when a removed repository root would redirect a capture index", async () => {
  const first = path.join(directory, "first"), second = path.join(directory, "second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  const plan = { id: "changed-capture-index", steps: [
    { id: "catalog", kind: "context", tool: "get_repository_catalog" },
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "index fixture" } },
    { id: "capture", kind: "job", tool: "capture_project_repository", arguments: { projectId: "$steps.created.id", repositoryIndex: 0,
      expectedCatalogRevision: "a".repeat(64), expectedProjectRevision: "b".repeat(64) } },
  ] };
  writePlan(plan);
  const run = await launch([...runArgs(), "--repo-root", first, "--repo-root", second, "--pause-after", "catalog"], {
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([first, second]),
  }).done;
  expect(run.code, run.stdout + run.stderr).toBe(0);
  const resumed = await launch(["resume", plan.id, "--store", storePath], { RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([second]) }).done;
  expect(JSON.parse(resumed.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("capture") } });
  expect(Object.keys(snapshot(plan.id).journal.steps)).toEqual(["catalog"]);
}, 30_000);

it("resumes from the current installation after the journal's original cwd has moved", async () => {
  const cwd = path.join(directory, "previous-install");
  fs.mkdirSync(cwd);
  const plan = applicationPlan();
  const connection = { dataDirectory, preset: "collaboration" as const, cwd, repositoryRoots: [],
    allowedTools: ["get_mcp_status", "create_application", "get_application"] };
  const client = await ResumeLifeClient.connect(connection), store = openWorkflowStore(storePath);
  try {
    expect((await client.runWorkflow(plan, { store, connection, pauseAfter: "created" })).status).toBe("paused");
  } finally { await client.close(); store.close(); }
  const original = snapshot(plan.id).journal;
  fs.renameSync(cwd, path.join(directory, "renamed-install"));
  const resumed = await cli("resume", plan.id, "--store", storePath);
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  const completed = snapshot(plan.id).journal;
  expect(completed.status).toBe("succeeded");
  expect(completed.binding).toBe(original.binding);
  expect(completed.connection).toEqual(connection);
  expect(completed.steps.created).toEqual(original.steps.created);
  expect(completed.steps.read.result.application.company).toBe(plan.variables.company);
}, 30_000);

it("runs a real stdio workflow from another cwd, persists original inputs and keys, and resumes without replay", async () => {
  const plan = applicationPlan(); writePlan(plan);
  const first = await cli(...runArgs(), "--pause-after", "created");
  expect(first.code, first.stderr).toBe(0);
  expect(first.json.workflow).toMatchObject({ status: "paused", active: false, pendingSteps: [{ id: "read" }] });
  expect(first.json.workflow).not.toHaveProperty("journal");
  const original = snapshot(plan.id).journal;
  expect(original.steps.created.arguments).toMatchObject({ company: plan.variables.company, idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(original.binding).toMatch(/^[a-f0-9]{64}$/);
  expect(original.connection).toMatchObject({ dataDirectory, preset: "collaboration", repositoryRoots: [] });
  // run cannot overwrite an existing plan; resume never rereads this changed file.
  writePlan({ ...plan, variables: { company: "篡改公司", role: "其他职位" } });
  expect((await cli(...runArgs())).code).toBe(3);
  expect((await cli("pause", plan.id, "--store", storePath)).json.workflow.pauseRequested).toBe(true);
  expect((await cli("list", "--store", storePath)).json.workflows).toHaveLength(1);
  const listed = await cli("status", plan.id, "--store", storePath, "--include-data");
  expect(listed.json.workflow.journal.plan).toEqual(plan);
  expect((await cli("resume", plan.id, "--store", storePath, "--preset", "authoring")).code).toBe(2);
  fs.unlinkSync(planPath);
  const resumed = await cli("resume", plan.id, "--store", storePath);
  expect(resumed.code, resumed.stderr).toBe(0);
  expect(resumed.json.workflow).toMatchObject({ status: "succeeded", pendingSteps: [], pauseRequested: false });
  const completed = snapshot(plan.id).journal;
  expect(completed.binding).toBe(original.binding);
  expect(completed.plan).toEqual(original.plan);
  expect(completed.steps.created).toEqual(original.steps.created);
  expect(completed.steps.read.result.application.company).toBe(plan.variables.company);
  expect((await cli("resume", plan.id, "--store", storePath)).code).toBe(0);
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 1 }); } finally { db.close(); }
}, 60_000);

it("retains an active owner's pause request across checkpoints and refuses simultaneous resume", async () => {
  const plan = applicationPlan(); writePlan(plan);
  expect((await cli(...runArgs(), "--pause-after", "created")).code).toBe(0);
  const store = openWorkflowStore(storePath), owner = store.acquire(plan.id);
  try {
    owner.clearPause();
    const journal = owner.load(); journal.status = "running"; owner.save(journal);
    const paused = await cli("pause", plan.id, "--store", storePath);
    expect(paused.json.workflow).toMatchObject({ active: true, status: "running", pauseRequested: true });
    owner.save(journal); // Stale state cannot drop the separately persisted pause.
    expect(owner.pauseRequested()).toBe(true);
    expect((await cli("resume", plan.id, "--store", storePath)).code).toBe(4);
    owner.save({ ...journal, status: "needs_attention", error: { code: "BUSY", message: "resource busy" } });
    expect((await cli("resume", plan.id, "--store", storePath, "--retry")).code).toBe(4);
    owner.save(journal);
  } finally { owner.release(); store.close(); }
  expect((await cli("status", plan.id, "--store", storePath)).json.workflow.status).toBe("interrupted");
  expect((await cli("pause", plan.id, "--store", storePath)).json.workflow.status).toBe("paused");
  expect((await cli("resume", plan.id, "--store", storePath)).json.workflow.status).toBe("succeeded");
}, 40_000);

it("pauses a running CLI from an independent process without losing an in-flight write", async () => {
  const plan = applicationPlan();
  plan.steps.push({ id: "createdAgain", kind: "write", tool: "create_application", arguments: { company: "$input.company", role: "$input.role" } });
  writePlan(plan);
  expect((await cli(...runArgs(), "--pause-after", "created")).code).toBe(0);
  // Hold the business DB writer lock while a real CLI starts. Pause only touches the
  // separate journal, so it can be accepted while that CLI waits for an MCP operation.
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
  db.exec("BEGIN IMMEDIATE");
  const running = launch(["resume", plan.id, "--store", storePath]);
  try {
    let active = false;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (snapshot(plan.id).active) { active = true; break; }
      await delay(25);
    }
    expect(active).toBe(true);
    const pause = await cli("pause", plan.id, "--store", storePath);
    expect(pause.code).toBe(0);
    expect(pause.json.workflow.pauseRequested).toBe(true);
  } finally { db.exec("ROLLBACK"); db.close(); }
  const stopped = await running.done;
  expect(stopped.code, stopped.stderr).toBe(0);
  expect(JSON.parse(stopped.stdout).workflow.status).toBe("paused");
  expect((await cli("resume", plan.id, "--store", storePath)).json.workflow.status).toBe("succeeded");
  const verify = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
  try { expect(verify.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 2 }); } finally { verify.close(); }
}, 60_000);

it("retains the requested review across a CLI retry and a repeated pause on the same completed preview", async () => {
  const plan = { id: "cli-durable-preview", steps: [
    { id: "created", kind: "write", tool: "create_resume_draft", arguments: { title: "Original title" } },
    { id: "source", kind: "context", tool: "get_resume_draft_context", arguments: { resumeId: "$steps.created.id" } },
    { id: "preview", kind: "preview", tool: "preview_resume_draft_edit", arguments: { resumeId: "$steps.created.id", expectedRevision: "$steps.source.revision", title: "Reviewed title", modules: [] } },
    { id: "saved", kind: "write", tool: "save_resume_draft_edit", arguments: { resumeId: "$steps.created.id", expectedRevision: "$steps.source.revision", title: "Reviewed title", modules: [], previewToken: "$steps.preview.previewToken" } },
  ] };
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "authoring" });
  try { await client.call("get_mcp_status"); } finally { await client.close(); }
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
  try {
    writePlan(plan);
    db.exec("BEGIN IMMEDIATE");
    const failed = await launch([...runArgs("authoring"), "--pause-after", "preview"], { RESUME_LIFE_MCP_TIMEOUT_MS: "1000" }).done;
    expect(failed.code, failed.stdout + failed.stderr).toBe(3);
    expect(snapshot(plan.id).journal).toMatchObject({ status: "needs_attention", pauseAfterSteps: ["preview"] });
    db.exec("ROLLBACK");
    for (const options of [["--retry"], ["--pause-after", "preview"]]) {
      const paused = await cli("resume", plan.id, "--store", storePath, ...options);
      expect(paused.code, paused.stdout + paused.stderr).toBe(0);
      expect(paused.json.workflow).toMatchObject({ status: "paused", pauseRequested: true, pendingSteps: [{ id: "saved" }] });
      expect(db.prepare("SELECT title FROM resumes").all()).toEqual([{ title: "Original title" }]);
    }
    const continued = await cli("resume", plan.id, "--store", storePath);
    expect(continued.json.workflow.status).toBe("succeeded");
    expect(db.prepare("SELECT title FROM resumes").all()).toEqual([{ title: "Reviewed title" }]);
  } finally { db.close(); }
}, 60_000);

it("shows stale-preview conflicts and requires explicit retry without regenerating previews or keys", async () => {
  const plan = { id: "cli-conflict-workflow", steps: [
    { id: "created", kind: "write", tool: "create_resume_draft", arguments: { title: "原草稿" } },
    { id: "source", kind: "context", tool: "get_resume_draft_context", arguments: { resumeId: "$steps.created.id" } },
    { id: "preview", kind: "preview", tool: "preview_resume_draft_edit", arguments: { resumeId: "$steps.created.id", expectedRevision: "$steps.source.revision", title: "流程提案", modules: [] } },
    { id: "saved", kind: "write", tool: "save_resume_draft_edit", arguments: { resumeId: "$steps.created.id", expectedRevision: "$steps.source.revision", title: "流程提案", modules: [], previewToken: "$steps.preview.previewToken" } },
  ] };
  writePlan(plan);
  expect((await cli(...runArgs("authoring"), "--pause-after", "preview")).code).toBe(0);
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "authoring" });
  try {
    const source = await client.readContext("get_resume_draft_context", { resumeId: 1 });
    const args = { resumeId: 1, expectedRevision: source.revision, title: "另一进程修改", modules: [] };
    const preview = await client.readContext("preview_resume_draft_edit", args, true);
    await client.call("save_resume_draft_edit", { ...args, previewToken: preview.previewToken, idempotencyKey: "cli-peer-update" });
    const resumed = await cli("resume", plan.id, "--store", storePath);
    expect(resumed.code).toBe(3);
    expect(resumed.json.workflow).toMatchObject({ status: "needs_attention", reason: { code: "CONFLICT", stepId: "saved", message: expect.any(String) }, pendingSteps: [{ id: "saved", error: { code: "CONFLICT" } }] });
    const original = snapshot(plan.id).journal;
    const blocked = await cli("resume", plan.id, "--store", storePath);
    expect(blocked.code).toBe(3); expect(blocked.json.error.code).toBe("NEEDS_ATTENTION");
    expect(snapshot(plan.id).journal).toEqual(original);
    const retried = await cli("resume", plan.id, "--store", storePath, "--retry");
    expect(retried.code).toBe(3); expect(retried.json.error.code).toBe("CONFLICT");
    const retriedJournal = snapshot(plan.id).journal;
    expect(retriedJournal.steps.saved.arguments).toEqual(original.steps.saved.arguments);
    expect(retriedJournal.steps.preview).toEqual(original.steps.preview);
    expect((await client.call("get_resume", { id: 1 })).resume.title).toBe("另一进程修改");
  } finally { await client.close(); }
}, 60_000);

it("rejects a changed workspace binding without submitting the pending write", async () => {
  const plan = applicationPlan();
  plan.steps[1] = { id: "second", kind: "write", tool: "create_application", arguments: { company: "$input.company", role: "$input.role" } };
  writePlan(plan);
  expect((await cli(...runArgs(), "--pause-after", "created")).code).toBe(0);
  const original = snapshot(plan.id).journal;
  fs.renameSync(dataDirectory, path.join(directory, "original-data"));
  const result = await cli("resume", plan.id, "--store", storePath);
  expect(result.code).toBe(3); expect(result.json.error.code).toBe("CONFLICT");
  expect(snapshot(plan.id).journal).toEqual(original);
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 0 }); } finally { db.close(); }
}, 40_000);

it("recovers a committed write after process death using the original pending receipt via CLI", async () => {
  const plan = applicationPlan(), worker = path.join(directory, "crash-before-checkpoint.mjs");
  const connection = { dataDirectory, preset: "collaboration", repositoryRoots: [], cwd: path.resolve(".") + path.sep };
  const moduleUrl = (filename: string) => JSON.stringify(pathToFileURL(path.resolve(filename)).href);
  fs.writeFileSync(worker, `import {ResumeLifeClient} from ${moduleUrl("examples/mcp/client.mjs")};
    import {openWorkflowStore} from ${moduleUrl("examples/mcp/workflow-store.mjs")};
    import {runWorkflow} from ${moduleUrl("examples/mcp/workflow-runner.mjs")};
    const connection=${JSON.stringify(connection)};
    const client=await ResumeLifeClient.connect(connection),store=openWorkflowStore(${JSON.stringify(storePath)});
    await runWorkflow(async(name,args,options)=>{const result=await client.call(name,args,options);if(name==='create_application')process.exit(73);return result;},${JSON.stringify(plan)},{store,connection});`);
  const crashed = spawn(process.execPath, [worker], { cwd: directory, windowsHide: true, stdio: "ignore" });
  expect(await new Promise(resolve => crashed.once("close", resolve))).toBe(73);
  const original = snapshot(plan.id).journal;
  expect(original.steps.created.status).toBe("pending");
  expect(original.steps.created.result).toBeUndefined();
  expect((await cli("status", plan.id, "--store", storePath)).json.workflow.status).toBe("interrupted");
  // The business receipt exists, but recovering it still needs permission to submit the write.
  const denied = await launch(["resume", plan.id, "--store", storePath], { RESUME_LIFE_MCP_WRITE_ENABLED: "false" }).done;
  expect(JSON.parse(denied.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("create_application") } });
  expect(snapshot(plan.id).journal).toEqual(original);
  const recovered = await cli("resume", plan.id, "--store", storePath);
  expect(recovered.code, recovered.stderr).toBe(0);
  const completed = snapshot(plan.id).journal;
  expect(completed.steps.created.arguments).toEqual(original.steps.created.arguments);
  expect(completed.binding).toBe(original.binding);
  expect(completed.steps.created.result).toEqual({ id: 1 });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 1 }); } finally { db.close(); }
}, 40_000);

it.each(["job", "artifact", "tool"].flatMap(source => [false, true].map(committed => ({ source, committed }))))(
  "recovers a committed receipt before checking a later $source (committed=$committed)", async ({ source, committed }) => {
    const connection = { dataDirectory, preset: "collaboration" as const, repositoryRoots: [], cwd: path.resolve(".") + path.sep };
    const client = await ResumeLifeClient.connect(connection);
    const id = "pending-project-with-export", store = openWorkflowStore(storePath);
    let artifactId: string;
    try {
      const resume = await client.call("create_resume_draft", { title: "recovery fixture", idempotencyKey: "recovery-resume" });
      const exportSource = { resumeId: resume.id };
      const context = await client.call("get_resume_export_context", { source: exportSource });
      const job = await client.call("start_mcp_job", { operation: "export_resume", arguments: { source: exportSource,
        format: "markdown", expectedRevision: context.revision, idempotencyKey: "recovery-export" } });
      const completed = await client.waitForJob(job.jobId, { intervalMs: 20 });
      expect(completed.job.status).toBe("succeeded");
      artifactId = completed.result.artifactId;
      const plan = { id, steps: [
        { id: "created", kind: "write", tool: "create_project", arguments: { name: "pending receipt fixture" } },
        source === "artifact"
          ? { id: "source", kind: "read", tool: "read_export_artifact", arguments: { artifactId } }
          : { id: "source", kind: "read", tool: "get_mcp_job", arguments: { jobId: job.jobId } },
      ] };
      await expect(runWorkflow(async (name, args, options) => {
        if (name === "create_project") {
          if (committed) await client.call(name, args, options);
          throw Object.assign(new Error("lost acknowledgement"), { code: "INTERRUPTED_TEST" });
        }
        return client.call(name, args, options);
      }, plan, { store, connection })).rejects.toMatchObject({ code: "INTERRUPTED_TEST" });
    } finally { store.close(); await client.close(); }
    const original = snapshot(id).journal.steps.created;
    expect(original.status).toBe("pending");
    if (source === "artifact") fs.writeFileSync(path.join(dataDirectory, "mcp-artifacts", artifactId! + ".bin"), "changed export");
    const revokedTool = source === "tool" ? "get_mcp_job" : "get_resume";
    const env = source === "artifact" ? {} : { RESUME_LIFE_MCP_ALLOWED_TOOLS: mcpPresets.collaboration.tools.filter((name: string) => name !== revokedTool).join(",") };
    const resumed = await launch(["resume", id, "--store", storePath, "--retry"], env).done;
    expect(JSON.parse(resumed.stdout).error.code).toBe(source === "artifact" ? "CONFLICT" : "FORBIDDEN");
    const journal = snapshot(id).journal;
    expect(journal.steps.created).toMatchObject({ status: committed ? "succeeded" : "pending", arguments: original.arguments });
    expect(journal.error.stepId).toBe(committed ? "source" : "created");
    expect(journal.steps.source).toBeUndefined();
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
    try { expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: committed ? 1 : 0 }); }
    finally { db.close(); }
  }, 40_000);

it("records binding failures with the pending step and preserves earlier completed writes", async () => {
  const plan = applicationPlan();
  plan.steps[1] = { id: "missing", kind: "read", tool: "get_application", arguments: { id: "$steps.created.missing" } };
  writePlan(plan);
  const result = await cli(...runArgs());
  expect(result.code).toBe(3);
  expect(result.json.error.code).toBe("INVALID_ARGUMENT");
  expect(result.json.workflow).toMatchObject({ status: "needs_attention", reason: { code: "INVALID_ARGUMENT", stepId: "missing", message: expect.stringContaining("变量未提供") }, pendingSteps: [{ id: "missing", status: "not_started" }] });
  expect((await cli("show", plan.id, "--store", storePath)).json.workflow.reason.code).toBe("INVALID_ARGUMENT");
  const original = snapshot(plan.id).journal;
  expect((await cli("resume", plan.id, "--store", storePath)).json.error.code).toBe("NEEDS_ATTENTION");
  expect(snapshot(plan.id).journal).toEqual(original);
}, 30_000);

it.each(["run", "resume"])("blocks intermediate writes on %s when a required result field is already missing", async mode => {
  const missingId = "$steps.projects.items.0.id";
  const plan = { id: "known-missing-project", steps: [
    { id: "projects", kind: "read", tool: "list_projects" },
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "Fixture", role: "Developer" } },
    { id: "detail", kind: "read", tool: "get_project", arguments: { id: missingId } },
  ] };
  writePlan(plan);
  if (mode === "resume") expect((await cli(...runArgs(), "--pause-after", "projects")).code).toBe(0);
  const result = await cli(...(mode === "run" ? runArgs() : ["resume", plan.id, "--store", storePath]));
  expect(result.json.error).toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining(missingId) });
  const { steps } = snapshot(plan.id).journal;
  expect(steps.projects).toMatchObject({ status: "succeeded", result: { items: [] } });
  expect(steps.created).toBeUndefined();
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 0 }); } finally { db.close(); }
}, 30_000);

it.each(["run", "resume"])("rejects a resolved null cursor before an intermediate write on %s", async mode => {
  const plan = { id: "resolved-null-project-cursor", steps: [
    { id: "projects", kind: "read", tool: "list_projects" },
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "Fixture", role: "Developer" } },
    { id: "page", kind: "read", tool: "list_projects", arguments: { cursor: "$steps.projects.nextCursor" } },
  ] };
  writePlan(plan);
  if (mode === "resume") expect((await cli(...runArgs(), "--pause-after", "projects")).code).toBe(0);
  const result = await cli(...(mode === "run" ? runArgs() : ["resume", plan.id, "--store", storePath]));
  expect(result.json.error).toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining("cursor") });
  const { steps } = snapshot(plan.id).journal;
  expect(steps.projects.result.nextCursor).toBeNull();
  expect(steps.created).toBeUndefined();
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()?.n).toBe(0); } finally { db.close(); }
}, 30_000);

it.each([
  { tool: "search_records_page", arguments: { query: "Fixture", stages: ["$steps.projects.items", "$steps.created.id"] }, field: "stages.0" },
  { tool: "get_application", arguments: { id: "$steps" }, field: "id" },
])("rejects a wrong bound type with a pending result before an intermediate write ($field)", async ({ tool, arguments: inputs, field }) => {
  const plan = { id: "invalid-nested-bound-stage", steps: [
    { id: "projects", kind: "read", tool: "list_projects" },
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "Fixture", role: "Developer" } },
    { id: "consumer", kind: "read", tool, arguments: inputs },
  ] };
  writePlan(plan);
  const result = await cli(...runArgs());
  expect(result.json.error).toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringContaining(field) });
  expect(snapshot(plan.id).journal.steps.created).toBeUndefined();
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()?.n).toBe(0); } finally { db.close(); }
}, 30_000);

it("preserves a bound company name normalized by the server before its length check", async () => {
  const plan = { id: "normalized-bound-company", variables: { company: " ".repeat(201) + "Fixture" }, steps: [
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "$input.company", role: "Developer" } },
  ] };
  writePlan(plan);
  const result = await cli(...runArgs());
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT company FROM applications").get()?.company).toBe("Fixture"); } finally { db.close(); }
}, 30_000);

it.each(["$steps.projects.absent", "$input.invalid"])("checks a known upload payload before an intermediate write (%s)", async reference => {
  const plan = { id: "invalid-bound-upload", variables: { invalid: "invalid base64" }, steps: [
    { id: "projects", kind: "read", tool: "list_projects" },
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "Fixture", role: "Developer" } },
    { id: "upload", kind: "upload", arguments: { filename: "fixture.txt", purpose: "resume", base64: reference }, optionalInputs: ["base64"] },
  ] };
  writePlan(plan);
  const result = await cli(...runArgs());
  expect(result.json.error).toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(snapshot(plan.id).journal.steps.created).toBeUndefined();
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()?.n).toBe(0); } finally { db.close(); }
}, 30_000);

it("accepts a nullable binding before a write and omits an absent optional binding", async () => {
  const connection = await ResumeLifeClient.connect({ dataDirectory, preset: "authoring" });
  try { await connection.call("create_resume_draft", { title: "fixture", idempotencyKey: "nullable-avatar-fixture" }); }
  finally { await connection.close(); }
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  let resumeId, moduleKey;
  try {
    const row = db.prepare("SELECT resume_id,module_key FROM resume_modules WHERE type='basic' ORDER BY id LIMIT 1").get()!;
    resumeId = row.resume_id; moduleKey = row.module_key;
  } finally { db.close(); }
  const plan = { id: "nullable-avatar-binding", steps: [
    { id: "projects", kind: "read", tool: "list_projects" },
    { id: "avatar", kind: "context", tool: "get_resume_avatar_context", arguments: { resumeId } },
    { id: "clear", kind: "write", tool: "set_resume_avatar", arguments: {
      uploadId: "$steps.projects.nextCursor", idempotencyKey: "$steps.projects.nextCursor", resumeId, moduleKey, expectedRevision: "$steps.avatar.revision",
    } },
    { id: "page", kind: "read", tool: "list_projects", arguments: { cursor: "$steps.projects.absent" }, optionalInputs: ["cursor"] },
  ] };
  writePlan(plan);
  const result = await cli(...runArgs("authoring"));
  expect(result.code, result.stdout + result.stderr).toBe(0);
  const { steps } = snapshot(plan.id).journal;
  expect(steps.clear).toMatchObject({ status: "succeeded", arguments: { uploadId: null, idempotencyKey: expect.any(String) } });
  expect(steps.page).toMatchObject({ status: "succeeded", arguments: {} });
  expect(Object.hasOwn(steps.page.arguments, "cursor")).toBe(false);
}, 30_000);

it("honors a second CLI's pause while the resumed transport is connecting", async () => {
  const plan = { id: "pause-during-connect", steps: [
    { id: "read", kind: "read", tool: "list_projects" },
    { id: "write", kind: "write", tool: "create_project", arguments: { name: "after-pause" } },
  ] };
  writePlan(plan);
  const initial = await cli(...runArgs(), "--pause-after", "read");
  expect(initial.code, initial.stdout + initial.stderr).toBe(0);
  const originalConnect = ResumeLifeClient.connect;
  const resume = ["resume", plan.id, "--store", storePath];
  let pause;
  try {
    ResumeLifeClient.connect = async options => {
      pause = await cli("pause", plan.id, "--store", storePath);
      return originalConnect(options);
    };
    const { main } = await import("../../scripts/mcp-workflow.mjs");
    expect(await main(resume)).toBe(0);
  } finally { ResumeLifeClient.connect = originalConnect; }
  expect(pause).toMatchObject({ code: 0, json: { workflow: { active: true, pauseRequested: true } } });
  expect(snapshot(plan.id)).toMatchObject({ active: false, pauseRequested: true, journal: { status: "paused" } });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 0 });
    expect((await cli(...resume)).json.workflow.status).toBe("succeeded");
    expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 1 });
  } finally { db.close(); }
}, 30_000);

it.each([
  "$steps.creat.id", "$steps.read.id", "$steps.later.id", "$unknown.created.id",
  "$steps.created[0]", "$steps.created.__proto__.id", "$input.missing",
])("rejects an invalid binding before any earlier write (%s)", async reference => {
  const plan = applicationPlan();
  plan.steps[1] = { id: "read", kind: "read", tool: "get_application", arguments: { id: reference } };
  plan.steps.push({ id: "later", kind: "read", tool: "get_application", arguments: { id: "$steps.created.id" } });
  writePlan(plan);
  const result = await cli(...runArgs());
  expect(result.json.error.code, result.stderr).toBe("INVALID_ARGUMENT");
  expect(result.code).toBe(2);
  expect(fs.existsSync(dataDirectory)).toBe(false);
  expect(fs.existsSync(storePath)).toBe(false);
});

it("applies the current configured timeout to jobs on run and resume", async () => {
  const plan = { id: "cli-configured-timeout", steps: [
    { id: "upload", kind: "upload", arguments: { filename: "fixture.txt", purpose: "project", base64: Buffer.from("Synthetic review note.").toString("base64") } },
    { id: "first", kind: "job", tool: "extract_uploaded_file", arguments: { uploadId: "$steps.upload.uploadId", ocrMode: "off" } },
    { id: "second", kind: "job", tool: "extract_uploaded_file", arguments: { uploadId: "$steps.upload.uploadId", ocrMode: "off" } },
  ] };
  writePlan(plan);
  const first = await launch([...runArgs(), "--pause-after", "first"], { RESUME_LIFE_MCP_TIMEOUT_MS: "9000" }).done;
  expect(first.code, first.stderr).toBe(0);
  const resumed = await launch(["resume", plan.id, "--store", storePath], { RESUME_LIFE_MCP_TIMEOUT_MS: "180000" }).done;
  expect(resumed.code, resumed.stderr).toBe(0);
  const journal = snapshot(plan.id).journal;
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try {
    for (const [step, expected] of [["first", 9000], ["second", 180000]] as const) {
      const job = db.prepare("SELECT created_at,deadline_at,status FROM mcp_jobs WHERE job_id=?").get(journal.steps[step].jobId)!;
      expect(job.status).toBe("succeeded");
      const duration = Date.parse(String(job.deadline_at)) - Date.parse(String(job.created_at));
      expect(duration).toBeGreaterThanOrEqual(expected);
      expect(duration).toBeLessThan(expected + 1000);
    }
  } finally { db.close(); }
}, 40_000);

it("preserves the original terminal error and request ID when retry is refused", async () => {
  const plan = { id: "cli-terminal-evidence", steps: [{ id: "lookup", kind: "read", tool: "get_project", arguments: { id: 4321 } }] };
  writePlan(plan);
  expect((await cli(...runArgs())).code).toBe(3);
  const original = snapshot(plan.id).journal;
  expect(original.steps.lookup).toMatchObject({ terminal: true, error: { code: "NOT_FOUND", requestId: expect.stringMatching(/^[a-f0-9-]{36}$/) } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await cli("resume", plan.id, "--store", storePath, "--retry");
    expect(result.code).toBe(3);
    expect(result.json.error.message).toContain("原步骤为终态错误");
    expect(snapshot(plan.id).journal).toEqual(original);
  }
}, 40_000);

it("defaults to readonly and preflights the whole plan without automatic permission escalation", async () => {
  writePlan(applicationPlan());
  const args = runArgs(); args.splice(-2);
  expect((await cli(...args)).json.error.code).toBe("FORBIDDEN");
  expect(fs.existsSync(dataDirectory)).toBe(false);
  expect(fs.existsSync(storePath)).toBe(false);
  writePlan({ id: "readonly-workflow", steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] });
  expect((await cli(...args)).json.workflow.status).toBe("succeeded");
  expect(snapshot("readonly-workflow").journal.steps.status.result.enabledTools).toEqual([...mcpPresets.readonly.tools]);
}, 30_000);

it("resolves the whole input object when checking conditional source permissions", async () => {
  writePlan({ id: "whole-input-permissions", variables: { kind: "job", direction: "backend", jd: "SQLite", count: 1 }, steps: [
    { id: "source", kind: "context", tool: "get_practice_generation_context", arguments: { source: "$input" } },
  ] });
  const result = await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_practice_generation_context" }).done;
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).workflow.status).toBe("succeeded");
}, 30_000);

it("intersects the saved and current allowlists before running or resuming", async () => {
  const plan = { id: "restricted-workflow", steps: [{ id: "first", kind: "read", tool: "get_mcp_status" }, { id: "second", kind: "read", tool: "list_resumes" }] };
  writePlan(plan);
  expect((await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: "" }).done).code).toBe(1);
  expect(fs.existsSync(dataDirectory)).toBe(false);
  const first = await launch([...runArgs(), "--pause-after", "first"], { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,list_resumes" }).done;
  expect(first.code, first.stderr).toBe(0);
  const before = snapshot(plan.id).journal;
  expect([...before.steps.first.result.enabledTools].sort()).toEqual(["get_mcp_status", "list_resumes"]);
  expect((await launch(["resume",plan.id,"--store",storePath], { RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status" }).done).code).toBe(1);
  expect(snapshot(plan.id).journal).toEqual(before);
  expect((await cli("resume",plan.id,"--store",storePath)).code).toBe(0);
}, 30_000);

it("resumes completed writes with only the remaining read permissions", async () => {
  const plan = applicationPlan(); writePlan(plan);
  expect((await cli(...runArgs(), "--pause-after", "created")).code).toBe(0);
  const created = snapshot(plan.id).journal.steps.created;
  const resume = ["resume", plan.id, "--store", storePath];
  const readonly = { RESUME_LIFE_MCP_WRITE_ENABLED: "false", RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_application" };
  const resumed = await launch(resume, readonly).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(plan.id).journal.steps).toMatchObject({ created, read: { status: "succeeded", result: { application: { company: plan.variables.company } } } });
  const confirmed = await launch(resume, { ...readonly, RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status" }).done;
  expect(confirmed.code, confirmed.stdout + confirmed.stderr).toBe(0);
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM applications").get()).toEqual({ n: 1 }); } finally { db.close(); }
}, 30_000);

it("requires a job start grant until the job ID is durable, then resumes only authorized polling", async () => {
  const plan = { id: "resume-known-job-id", steps: [
    { id: "upload", kind: "upload", arguments: { filename: "fixture.txt", purpose: "project", base64: Buffer.from("review note").toString("base64") } },
    { id: "extract", kind: "job", tool: "extract_uploaded_file", arguments: { uploadId: "$steps.upload.uploadId", ocrMode: "off" } },
  ] };
  writePlan(plan);
  expect((await cli(...runArgs(), "--pause-after", "upload")).code).toBe(0);
  const resume = ["resume", plan.id, "--store", storePath];
  const readonly = { RESUME_LIFE_MCP_WRITE_ENABLED: "false", RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_mcp_job,get_mcp_job_result,get_mcp_upload,get_file_extraction" };
  const beforeStart = await launch(resume, readonly).done;
  expect(JSON.parse(beforeStart.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("start_mcp_job") } });
  const worker = path.join(directory, "disconnect-job-poll.mjs");
  fs.writeFileSync(worker, `import {ResumeLifeClient} from ${JSON.stringify(pathToFileURL(path.resolve("examples/mcp/client.mjs")).href)};
    import {main} from ${JSON.stringify(pathToFileURL(entry).href)};
    const originalCall = ResumeLifeClient.prototype.call;
    ResumeLifeClient.prototype.call = async function(name, args, options) {
      if (name === "get_mcp_job") {
        ResumeLifeClient.prototype.call = originalCall;
        await this.waitForJob(args.jobId, {intervalMs: 20});
        await this.close();
      }
      return originalCall.call(this, name, args, options);
    };
    process.exitCode = await main();`);
  const interrupted = await launch(resume, {}, worker).done;
  expect(interrupted.code, interrupted.stdout + interrupted.stderr).toBe(3);
  const pending = snapshot(plan.id).journal;
  expect(pending.steps.extract).toMatchObject({ status: "pending", jobId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const missingSource = await launch([...resume, "--retry"], { ...readonly, RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_mcp_job,get_mcp_job_result,get_mcp_upload" }).done;
  expect(JSON.parse(missingSource.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("get_file_extraction") } });
  const resumed = await launch([...resume, "--retry"], readonly).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  expect(snapshot(plan.id).journal.steps.extract).toMatchObject({ status: "succeeded", jobId: pending.steps.extract.jobId, result: { filename: "fixture.txt" } });
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(*) AS n FROM mcp_jobs").get()).toEqual({ n: 1 }); } finally { db.close(); }
}, 40_000);

it.each(["initial", "final", "resume", "resume-discovery"])("reports a real disconnected stdio %s handshake as TRANSPORT", async when => {
  const plan = applicationPlan(); writePlan(plan);
  const resuming = when.startsWith("resume");
  if (resuming) {
    const paused = await cli(...runArgs(), "--pause-after", "created");
    expect(paused.code, paused.stdout + paused.stderr).toBe(0);
  }
  const worker = path.join(directory, "disconnect.mjs");
  const clientUrl = pathToFileURL(path.resolve("examples/mcp/client.mjs")).href;
  fs.writeFileSync(worker, `import {ResumeLifeClient} from ${JSON.stringify(clientUrl)};
    import {main} from ${JSON.stringify(pathToFileURL(entry).href)};
    const originalCall = ResumeLifeClient.prototype.call;
    let statusCalls = 0;
    ResumeLifeClient.prototype.call = async function(name, args, options) {
      if (name === "get_mcp_status" && ++statusCalls === ${when === "final" ? 3 : when === "resume" ? 2 : 1}) await this.close();
      return originalCall.call(this, name, args, options);
    };
    process.exitCode = await main();`);
  const result = await launch(resuming ? ["resume", plan.id, "--store", storePath] : runArgs(), {}, worker).done;
  const json = JSON.parse(result.stdout);
  expect(json.error).toMatchObject({ code: "TRANSPORT" });
  expect(result.code).toBe(3);
  expect(json.workflow).toMatchObject({ status: "needs_attention", reason: { code: "TRANSPORT", stepId: null } });
  if (when === "initial") {
    expect(json.workflow.binding).toBeNull();
    expect(json.workflow.pendingSteps).toHaveLength(plan.steps.length);
    expect(snapshot(plan.id).journal.steps).toEqual({});
  } else if (when === "final") {
    expect(json.workflow.pendingSteps).toEqual([]);
  } else {
    expect(snapshot(plan.id).journal.steps.created.status).toBe("succeeded");
    expect(snapshot(plan.id).journal.steps.read).toBeUndefined();
    const retryRequired = await cli("resume", plan.id, "--store", storePath);
    expect(retryRequired.json.error.code).toBe("NEEDS_ATTENTION");
  }
  const resumed = await cli("resume", plan.id, "--store", storePath, "--retry");
  expect(resumed.json.workflow.status).toBe("succeeded");
}, 30_000);

it.each(["job", "write"])("preflights export source permissions before an earlier write (%s)", async kind => {
  writePlan({ id: "missing-export-source", variables: applicationPlan().variables, steps: [applicationPlan().steps[0],
    { id: "exported", kind, tool: "export_resume", arguments: { source: { resumeId: 1 }, format: "markdown", expectedRevision: "a".repeat(64) } },
  ] });
  const allowed = ["get_mcp_status", "create_application", "start_mcp_job", "export_resume", "get_mcp_job", "get_mcp_job_result"];
  const result = await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed.join(",") }).done;
  expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN" } });
  expect(fs.existsSync(dataDirectory)).toBe(false);
  expect(fs.existsSync(storePath)).toBe(false);
}, 30_000);

it.each(["resume", "portfolio"])("reads an existing %s artifact using only its actual source permissions", async kind => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  try {
    const resume = await client.call("create_resume_draft", { title: "已有导出权限", idempotencyKey: "existing-artifact-resume" });
    const contextArgs = kind === "resume" ? { source: { resumeId: resume.id } } : { options: { resumeId: resume.id, selectedProjects: [] } };
    const contextTool = kind === "resume" ? "get_resume_export_context" : "get_portfolio_context";
    const context = await client.call(contextTool, contextArgs);
    const artifact = await client.call(kind === "resume" ? "export_resume" : "export_portfolio", {
      ...contextArgs, ...(kind === "resume" ? { format: "markdown" } : {}), expectedRevision: context.revision, idempotencyKey: "existing-artifact-export",
    });

    const grants = ["get_mcp_status", "get_resume", "read_export_artifact", contextTool, ...(kind === "portfolio" ? ["get_project"] : [])];
    const plan = { id: "existing-artifact-read", variables: { artifactId: artifact.artifactId }, steps: [
      { id: "status", kind: "read", tool: "get_mcp_status" },
      { id: "download", kind: "read", tool: "read_export_artifact", arguments: { artifactId: "$input.artifactId", length: 8 } },
    ] };
    writePlan(plan);
    const env = { RESUME_LIFE_MCP_ALLOWED_TOOLS: grants.join(",") };
    const paused = await launch([...runArgs("readonly"), "--pause-after", "status"], env).done;
    expect(paused.code, paused.stdout + paused.stderr).toBe(0);
    const resumed = await launch(["resume", plan.id, "--store", storePath], env).done;
    expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
    const downloaded = snapshot(plan.id).journal.steps.download.result;
    expect(downloaded.artifactId).toBe(artifact.artifactId);
    expect(Buffer.from(downloaded.data, "base64")).toHaveLength(8);

    const restricted = { ...plan, id: "restricted-artifact-read", steps: [applicationPlan().steps[0], plan.steps[1]],
      variables: { ...plan.variables, ...applicationPlan().variables } };
    writePlan(restricted);
    const rejected = await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: [...grants.filter(name => name !== contextTool), "create_application"].join(",") }).done;
    expect(JSON.parse(rejected.stdout)).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(snapshot(restricted.id).journal.steps.created).toBeUndefined();
    expect((await client.call("list_applications")).items).toEqual([]);
  } finally { await client.close(); }
}, 40_000);

it("reuses job practice sources from initial reads with only the job-context grant", async () => {
  const source = { kind: "job", direction: "sample", jd: "fixture", count: 1 };
  const read = (id: string, input: unknown) => ({ id, kind: "context", tool: "get_practice_generation_context", arguments: { source: input } });
  const plan = { id: "practice-read-selectors", steps: [read("first", source),
    read("second", "$steps.first.value.source"), read("third", { ...source, kind: "$steps.second.value.source.kind" })] };
  writePlan(plan);
  const result = await launch(runArgs("training"), {
    RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_practice_generation_context",
  }).done;
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(snapshot(plan.id).journal.steps.third.result.value.source).toEqual(source);
}, 30_000);

it("checks newly resolved practice sources before an intervening write", async () => {
  const plan = { id: "practice-source-before-write", steps: [
    { id: "first", kind: "context", tool: "get_practice_generation_context", arguments: {
      source: { kind: "job", direction: "project", jd: "fixture", count: 1 },
    } },
    { id: "create", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "sample" } },
    { id: "last", kind: "context", tool: "get_practice_generation_context", arguments: {
      source: { kind: "$steps.first.value.source.direction", projectId: 1, count: 1 },
    } },
  ] };
  writePlan(plan);
  const result = await launch(runArgs(), {
    RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,get_practice_generation_context,create_application",
  }).done;
  expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("get_project") } });
  const journal = snapshot(plan.id).journal;
  expect(journal.steps.first.status).toBe("succeeded");
  expect(journal.steps.create).toBeUndefined();
  const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"), { readOnly: true });
  try { expect(db.prepare("SELECT count(*) AS n FROM applications").get()).toEqual({ n: 0 }); }
  finally { db.close(); }
}, 30_000);

it.each(["job", "write"])("downloads a known resume export with only resume permissions (%s)", async kind => {
  const id = `resume-download-${kind}`;
  const key = kind === "job" ? "fixed-export-key" : createHash("sha256").update(JSON.stringify([id, "exported"])).digest("hex");
  const resourceId = createHash("sha256").update(JSON.stringify(["export_resume", key])).digest("hex");
  writePlan({ id, variables: { key, resourceId }, steps: [
    { id: "created", kind: "write", tool: "create_resume_draft", arguments: { title: "简历导出权限" } },
    { id: "context", kind: "context", tool: "get_resume_export_context", arguments: { source: { resumeId: "$steps.created.id" } } },
    { id: "exported", kind, tool: "export_resume", arguments: { source: { resumeId: "$steps.created.id" }, format: "markdown", expectedRevision: "$steps.context.revision",
      ...(kind === "job" ? { idempotencyKey: "$input.key" } : {}) } },
    ...(kind === "job" ? ["get_mcp_job", "get_mcp_job_result"].map((tool, i) => ({ id: "fixedJob" + i, kind: "read", tool, arguments: { jobId: "$input.resourceId" } })) : []),
    { id: "fixedArtifact", kind: "read", tool: "read_export_artifact", arguments: { artifactId: resourceId } },
    { id: "downloaded", kind: "read", tool: "read_export_artifact", arguments: { artifactId: "$steps.exported.artifactId" } },
  ] });
  const env = { RESUME_LIFE_MCP_ALLOWED_TOOLS: ["get_mcp_status", "create_resume_draft", "get_resume", "get_resume_export_context", "export_resume",
    "read_export_artifact", ...(kind === "job" ? ["start_mcp_job", "get_mcp_job", "get_mcp_job_result"] : [])].join(",") };
  const paused = await launch([...runArgs(), "--pause-after", "exported"], env).done;
  expect(paused.code, paused.stdout + paused.stderr).toBe(0);
  expect(snapshot(id).journal.status).toBe("paused");
  const resumed = await launch(["resume", id, "--store", storePath], { ...env, RESUME_LIFE_MCP_WRITE_ENABLED: "false" }).done;
  expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
  const journal = snapshot(id).journal;
  expect(journal.status).toBe("succeeded");
  expect(journal.steps.downloaded.result.artifactId).toBe(journal.steps.exported.result.artifactId);
  expect(Buffer.from(journal.steps.downloaded.result.data, "base64").length).toBeGreaterThan(0);
}, 30_000);

it("preflights the conditional baseline capture permission", async () => {
  writePlan({ id: "missing-capture-baseline", variables: { ...applicationPlan().variables, baseline: "saved-capture-key" }, steps: [applicationPlan().steps[0],
    { id: "captured", kind: "job", tool: "capture_project_repository", arguments: { projectId: 1, repositoryIndex: 0,
      baselineCaptureKey: "$input.baseline", expectedCatalogRevision: "a".repeat(64), expectedProjectRevision: "b".repeat(64) } },
  ] });
  const allowed = mcpPresets.collaboration.tools.filter((name: string) => name !== "get_repository_capture");
  const result = await launch([...runArgs(), "--repo-root", directory], { RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed.join(","),
    RESUME_LIFE_MCP_REPO_ROOTS: JSON.stringify([directory]) }).done;
  expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("get_repository_capture") } });
  expect(fs.existsSync(dataDirectory)).toBe(false);
  expect(fs.existsSync(storePath)).toBe(false);
}, 30_000);

it("checks intro completion permissions only for preview steps", async () => {
  const client = await ResumeLifeClient.connect({ dataDirectory, preset: "collaboration" });
  const original = "long legacy sentence ".repeat(700) + "original ending";
  try {
    await client.call("get_mcp_status");
    const db = new DatabaseSync(path.join(dataDirectory, "resume-life.db"));
    try {
      db.exec("INSERT INTO resumes(id,title,created_at,updated_at) VALUES(1,'fixture','',''); INSERT INTO intros(id,resume_id,created_at) VALUES(1,1,'')");
      db.prepare("INSERT INTO intro_versions(intro_id,kind,sentences,updated_at) VALUES(1,'30s',?,'')")
        .run(JSON.stringify([{ text: original, comment: "" }]));
    } finally { db.close(); }
    const record = await client.call("get_intro", { id: 1 });
    const input = { introId: 1, kind: "30s", expectedRevision: record.versions[0].revision, texts: ["New sentence."] };
    const allowed = "get_mcp_status,get_intro,preview_intro_edit";
    const raw = { id: "intro-raw-read", steps: [{ id: "preview", kind: "read", tool: "preview_intro_edit", arguments: input }] };
    writePlan(raw);
    const read = await launch(runArgs("readonly"), { RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed }).done;
    expect(read.code, read.stdout + read.stderr).toBe(0);
    expect(snapshot(raw.id).journal.steps.preview.result).toMatchObject({ changeCount: 1, changes: [{ truncated: true }] });

    const complete = { id: "intro-complete-preview", steps: [{ ...raw.steps[0], kind: "preview" }] };
    writePlan(complete);
    const rejected = await launch(runArgs("readonly"), { RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed }).done;
    expect(JSON.parse(rejected.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("read_record_section") } });
    const completed = await launch(runArgs("readonly"), { RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed + ",read_record_section" }).done;
    expect(completed.code, completed.stdout + completed.stderr).toBe(0);
    expect(snapshot(complete.id).journal.steps.preview.result.value.changes).toEqual([{ line: 1, before: original, after: "New sentence." }]);
  } finally { await client.close(); }
}, 30_000);

it.each([
  { tool: "save_intro_edit", kind: "write", args: { introId: 1, kind: "30s", texts: ["A"], expectedRevision: "a".repeat(64), previewToken: "b".repeat(64) }, missing: "get_intro" },
  { tool: "save_project_material_edit", kind: "write", args: { projectId: 1, materialId: 1, title: "edit", expectedRevision: "a".repeat(64), previewToken: "b".repeat(64) }, missing: "get_project" },
  { tool: "read_record_section", kind: "read", args: { kind: "resume", id: 1 }, missing: "get_resume" },
  { tool: "save_generated_intro", kind: "write", args: { source: "$input.source" }, missing: "get_intro" },
])("preflights ordinary source reads for $tool", async ({ tool, kind, args, missing }) => {
  writePlan({ id: "missing-ordinary-source", variables: { ...applicationPlan().variables, source: { mode: "regenerate" } }, steps: [applicationPlan().steps[0],
    { id: "restricted", kind, tool, arguments: args },
  ] });
  const allowed = mcpPresets.collaboration.tools.filter((name: string) => name !== missing);
  const result = await launch(runArgs(), { RESUME_LIFE_MCP_ALLOWED_TOOLS: allowed.join(",") }).done;
  expect(JSON.parse(result.stdout)).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining(missing) } });
  expect(fs.existsSync(dataDirectory)).toBe(false);
  expect(fs.existsSync(storePath)).toBe(false);
}, 30_000);

it("rejects vision OCR before writing even when its mode is supplied through an input binding", async () => {
  writePlan({ id: "vision-is-not-enabled", variables: { ...applicationPlan().variables, mode: "vision" }, steps: [applicationPlan().steps[0],
    { id: "extract", kind: "job", tool: "extract_uploaded_file", arguments: { uploadId: "a".repeat(64), ocrMode: "$input.mode" } },
  ] });
  expect((await cli(...runArgs())).json).toMatchObject({ error: { code: "FORBIDDEN" } });
  expect(fs.existsSync(dataDirectory)).toBe(false);
  expect(fs.existsSync(storePath)).toBe(false);
}, 30_000);

it.each([ ["bank_entry"], "$input.domains", "$steps.created.domains" ])("preflights explicit or deferred search domains before creating records: %j", async domains => {
  writePlan({ id: "search-domain-preflight", variables: { domains: ["bank_entry"] }, steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "catalog" } },
    { id: "searched", kind: "read", tool: "search_records_page", arguments: { query: "catalog", domains } },
  ] });
  const result = await cli(...runArgs("authoring"));
  expect(result.json).toMatchObject({ error: { code: "FORBIDDEN", message: expect.stringContaining("list_bank_entries") } });
  expect(fs.existsSync(dataDirectory)).toBe(false);
  expect(fs.existsSync(storePath)).toBe(false);
}, 30_000);

it.each([undefined, ["project"]])("keeps allowed or permission-filtered searches usable: %j", async domains => {
  writePlan({ id: "allowed-search-workflow", steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "catalog" } },
    { id: "searched", kind: "read", tool: "search_records_page", arguments: { query: "catalog", domains } },
  ] });
  const result = await cli(...runArgs("authoring"));
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(snapshot("allowed-search-workflow").journal.steps.searched.result.items).toMatchObject([{ domain: "project", title: "catalog" }]);
}, 30_000);

it("rejects malformed, malicious, model and unreceipted steps before starting the server", async () => {
  const invalidPlans = [null, [], { id: "tooSmall", steps: [] },
    { ...applicationPlan(), command: "echo do-not-execute" },
    { ...applicationPlan(), steps: [...applicationPlan().steps, { id: "unsafe", kind: "read", tool: "create_application" }] },
    { ...applicationPlan(), steps: [...applicationPlan().steps, { id: "unsafe", kind: "write", tool: "update_application" }] },
    { ...applicationPlan(), steps: [{ id: "model", kind: "read", tool: "analyze_application_jd" }] },
    { ...applicationPlan(), steps: [{ id: "file", kind: "upload", tool: "analyze_application_jd" }] },
    { ...applicationPlan(), steps: [{ id: "constructor", kind: "read", tool: "get_mcp_status" }] },
    JSON.parse('{"id":"prototype-attack","variables":{"__proto__":{"polluted":true}},"steps":[{"id":"status","kind":"read","tool":"get_mcp_status"}]}'),
  ];
  for (const plan of invalidPlans) {
    fs.writeFileSync(planPath, JSON.stringify(plan));
    const result = await cli(...runArgs());
    expect(result.code, JSON.stringify(plan)).toBe(2);
    expect(fs.existsSync(dataDirectory)).toBe(false);
    expect(fs.existsSync(storePath)).toBe(false);
  }
  fs.writeFileSync(planPath, "{ broken JSON"); expect((await cli(...runArgs())).code).toBe(2);
}, 30_000);

it("rejects unsafe arguments, missing journals, symlinks and oversized plans", async () => {
  writePlan(applicationPlan());
  for (const args of [
    ["run", "--store", "relative.db"], ["show", "../escape", "--store", storePath],
    [...runArgs(), "--preset", "authoring"], [...runArgs(), "--url", "http://localhost:3000"],
    [...runArgs(), "--repo-root", "relative"], [...runArgs(), "--pause-after", "missing"],
    ["resume", applicationPlan().id, "--store", storePath, "--data-dir", dataDirectory],
    ["run", "--plan", planPath, "--store"], ["constructor", "--store", storePath],
  ]) expect((await cli(...args)).code, args.join(" ")).toBe(2);
  expect((await cli("show", applicationPlan().id, "--store", storePath)).json.error.code).toBe("NOT_FOUND");
  expect(fs.existsSync(dataDirectory)).toBe(false);
  fs.writeFileSync(planPath, " ".repeat(16 * 1024 * 1024 + 1));
  expect((await cli(...runArgs())).code).toBe(2);
  writePlan(applicationPlan());
  const target = path.join(directory, "target"); fs.mkdirSync(target);
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const linked = path.join(directory, "link"); fs.symlinkSync(target, linked, process.platform === "win32" ? "junction" : "dir");
  const args = runArgs(); args[args.indexOf("--store") + 1] = path.join(linked, "journal.db");
  expect((await cli(...args)).code).toBe(2);
  expect(fs.existsSync(path.join(target, "journal.db"))).toBe(false);
}, 30_000);
