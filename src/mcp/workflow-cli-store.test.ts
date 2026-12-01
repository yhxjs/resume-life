import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { openWorkflowStore } from "../../examples/mcp/workflow-store.mjs";
import { runWorkflow, validateWorkflowPlan } from "../../examples/mcp/workflow-runner.mjs";
import { describeWorkflow } from "../../scripts/mcp-workflow.mjs";

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-cli-store-")); });
afterEach(() => { fs.rmSync(directory, { force: true, recursive: true }); });
const plan = { id: "pause-race-workflow", steps: [{ id: "status", kind: "read", tool: "get_mcp_status" }] };
const journal = () => ({ version: 1, id: plan.id, plan, status: "paused", steps: {}, updatedAt: new Date().toISOString() });
const mockStatus = (args?: Record<string, unknown>) => ({ workspaceBinding: "a".repeat(64), workflowBindingVersion: 1,
  ...(args?.requireWorkspaceBinding === true && { requestBindingVerified: true }) });

it.each([["status"], true, null, {}, 42].map(id => ({ id })))("rejects non-string step IDs before any execution: $id", ({ id }) => {
  expect(() => validateWorkflowPlan({ ...plan, steps: [...plan.steps, { id, kind: "read", tool: "list_projects" }] })).toThrow();
});

it("preserves root bindings and treats strings obtained from inputs as literal data", async () => {
  const store = openWorkflowStore(path.join(directory, "root-bindings.db"));
  const flow = { id: "root-bindings-workflow", variables: { literal: "$steps.future.value" }, steps: [
    { id: "first", kind: "read", tool: "list_projects", arguments: { input: "$input", literal: "$input.literal", previous: "$steps" } },
    { id: "second", kind: "read", tool: "list_projects", arguments: { previous: "$steps", first: "$steps.first" } },
  ] };
  const call = vi.fn(async (name: string, args?: Record<string, unknown>) => name === "get_mcp_status" ? mockStatus(args) : { items: [] });
  try {
    expect((await runWorkflow(call, flow, { store })).status).toBe("succeeded");
    expect(call).toHaveBeenCalledWith("list_projects", { input: flow.variables, literal: flow.variables.literal, previous: {} }, expect.anything());
    expect(call).toHaveBeenCalledWith("list_projects", { previous: { first: { items: [] } }, first: { items: [] } }, expect.anything());
  } finally { store.close(); }
});

it.each(["title", [42], ["missing"], ["title", "title"], ["__proto__"]].map(optionalInputs => ({ optionalInputs })))("rejects malformed optional input declarations: $optionalInputs", ({ optionalInputs }) => {
  expect(() => validateWorkflowPlan({ ...plan, steps: [{ ...plan.steps[0], arguments: { title: "$input.missing" }, optionalInputs }] }))
    .toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
});

it("only permits omitted bindings for explicitly optional top-level fields", () => {
  const step = { ...plan.steps[0], arguments: { title: "$input.missing" }, optionalInputs: ["title"] };
  for (const argumentsValue of [step.arguments, { title: { nested: "$input.missing" } }, { title: ["$input.missing"] }]) {
    const optionalStep = { ...step, arguments: argumentsValue };
    expect(validateWorkflowPlan({ ...plan, steps: [optionalStep] }).steps[0]).toEqual(optionalStep);
    expect(() => validateWorkflowPlan({ ...plan, steps: [{ ...optionalStep, optionalInputs: [] }] })).toThrow();
  }
  for (const argumentsValue of [{ title: "$steps.future.title" }, { title: "$input.__proto__.title" }]) {
    expect(() => validateWorkflowPlan({ ...plan, steps: [{ ...step, arguments: argumentsValue }] })).toThrow();
  }
});

it.each(["pauseAfter", "peer"])("finishes the last step with no pending pause from %s", async source => {
  const store = openWorkflowStore(path.join(directory, "last-step.db"));
  const call = async (_: string, args?: Record<string, unknown>) => mockStatus(args);
  try {
    const result = await runWorkflow(call, plan, { store, ...(source === "pauseAfter" ? { pauseAfter: "status" } : {}),
      onCheckpoint: j => { if (source === "peer" && j.steps.status?.status === "succeeded") store.requestPause(plan.id); } });
    expect(result.status).toBe("succeeded");
    expect(store.get(plan.id)).toMatchObject({ pauseRequested: false, journal: { status: "succeeded" } });
  } finally { store.close(); }
});

it("persists each requested review and stops atomically when its successful checkpoint is observed", async () => {
  const store = openWorkflowStore(path.join(directory, "durable-review.db"));
  const flow = { id: "durable-review-workflow", steps: [
    { id: "first", kind: "read", tool: "list_resumes" },
    { id: "second", kind: "read", tool: "list_projects" },
    { id: "write", kind: "write", tool: "create_project", arguments: { name: "reviewed" } },
  ] };
  const call = vi.fn(async (name: string, args?: Record<string, unknown>) => name === "get_mcp_status" ? mockStatus(args) : { id: 1 });
  try {
    await expect(runWorkflow(async () => { throw new Error("startup offline"); }, flow, { store, pauseAfter: "first" })).rejects.toThrow("startup offline");
    await expect(runWorkflow(call, flow, { store, resume: true, pauseAfter: "second", onCheckpoint: snapshot => {
      if (snapshot.steps.first?.status === "succeeded") throw new Error("lost pause response");
    } })).rejects.toThrow("lost pause response");
    expect(store.get(flow.id)).toMatchObject({ pauseRequested: true, journal: { status: "paused", pauseAfterSteps: ["second"] } });
    expect(store.listPage().items.map(describe => describeWorkflow(describe).pauseAfterSteps)).toEqual([["second"]]);
    expect((await runWorkflow(call, flow, { store, resume: true })).status).toBe("paused");
    expect(call.mock.calls.filter(([name]) => name === "create_project")).toEqual([]);
    expect((await runWorkflow(call, flow, { store, resume: true })).status).toBe("succeeded");
    expect(call.mock.calls.filter(([name]) => name === "create_project")).toHaveLength(1);
  } finally { store.close(); }
});

it("refuses servers without per-request binding before starting any workflow step", async () => {
  const store = openWorkflowStore(path.join(directory, "old-server.db"));
  const call = vi.fn(async () => ({ workspaceBinding: "a".repeat(64) }));
  try {
    await expect(runWorkflow(call, plan, { store })).rejects.toMatchObject({ code: "CONFIGURATION" });
    expect(call).toHaveBeenCalledTimes(1);
    expect(store.get(plan.id)).toMatchObject({ active: false, journal: { status: "needs_attention", binding: "a".repeat(64), steps: {}, error: { code: "CONFIGURATION" } } });
  } finally { store.close(); }
});

it("keeps the discovered binding across a protocol upgrade and refuses writes to a restored workspace", async () => {
  const filename = path.join(directory, "upgrade-workspace.db");
  let store = openWorkflowStore(filename);
  const flow = { id: "upgrade-workspace-binding", steps: [{ id: "saved", kind: "write", tool: "create_project", arguments: { name: "original workspace" } }] };
  try {
    await expect(runWorkflow(async () => ({ workspaceBinding: "a".repeat(64) }), flow, { store })).rejects.toMatchObject({ code: "CONFIGURATION" });
    const original = store.get(flow.id)!.journal;
    expect(original.binding).toBe("a".repeat(64));
    store.close();
    store = openWorkflowStore(filename);
    const restored = vi.fn(async () => ({ ...mockStatus(), workspaceBinding: "b".repeat(64) }));
    await expect(runWorkflow(restored, flow, { store, resume: true, requireExplicitRetry: true, retryAttention: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(restored.mock.calls).toEqual([["get_mcp_status"]]);
    expect(store.get(flow.id)!.journal).toEqual(original);
    const upgraded = vi.fn(async (name: string, args?: Record<string, unknown>) => name === "get_mcp_status" ? mockStatus(args) : { id: 1 });
    expect((await runWorkflow(upgraded, flow, { store, resume: true, requireExplicitRetry: true, retryAttention: true })).status).toBe("succeeded");
    expect(upgraded.mock.calls.filter(([name]) => name === "create_project")).toHaveLength(1);
  } finally { store.close(); }
});

it("explains when an older server advertises binding but cannot confirm the request", async () => {
  const store = openWorkflowStore(path.join(directory, "old-status.db"));
  const call = vi.fn(async (_: string, args?: Record<string, unknown>) => {
    if (args?.requireWorkspaceBinding) throw Object.assign(new Error("unknown field"), { code: "INVALID_ARGUMENT", requestId: "unsupported-status" });
    return mockStatus();
  });
  try {
    await expect(runWorkflow(call, plan, { store })).rejects.toMatchObject({ code: "CONFIGURATION", requestId: "unsupported-status" });
    expect(call).toHaveBeenCalledTimes(2);
    expect(store.get(plan.id)).toMatchObject({ active: false, journal: { status: "needs_attention", binding: "a".repeat(64), steps: {}, error: { code: "CONFIGURATION", requestId: "unsupported-status" } } });
  } finally { store.close(); }
});

it("keeps startup failures resumable with the original plan and explicit retry", async () => {
  const store = openWorkflowStore(path.join(directory, "failed-start.db"));
  const connection = { dataDirectory: directory };
  const failed = vi.fn(async () => { throw Object.assign(new Error("connection refused"), { code: "TRANSPORT" }); });
  const recovered = vi.fn(async (_: string, args?: Record<string, unknown>) => mockStatus(args));
  try {
    await expect(runWorkflow(failed, plan, { store, connection, newOnly: true })).rejects.toThrow("connection refused");
    expect(store.get(plan.id)).toMatchObject({ active: false, journal: { status: "needs_attention", binding: null, plan, connection, steps: {} } });
    await expect(runWorkflow(recovered, plan, { store, connection, newOnly: true })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(runWorkflow(recovered, plan, { store, connection, resume: true, requireExplicitRetry: true })).rejects.toMatchObject({ code: "NEEDS_ATTENTION" });
    expect(recovered).not.toHaveBeenCalled();
    expect((await runWorkflow(recovered, plan, { store, connection, resume: true, requireExplicitRetry: true, retryAttention: true })).status).toBe("succeeded");
    expect(store.get(plan.id)?.journal.binding).toBe("a".repeat(64));
  } finally { store.close(); }
});

it("never rebinds startup after a confirmed discovery response", async () => {
  const store = openWorkflowStore(path.join(directory, "bound-start.db"));
  const failed = async (_: string, args?: Record<string, unknown>) => {
    if (args?.requireWorkspaceBinding) throw new Error("connection lost");
    return mockStatus();
  };
  try {
    await expect(runWorkflow(failed, plan, { store })).rejects.toThrow("connection lost");
    const original = store.get(plan.id)!.journal;
    await expect(runWorkflow(async () => ({ ...mockStatus(), workspaceBinding: "b".repeat(64) }), plan, { store, resume: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.get(plan.id)?.journal).toEqual(original);
  } finally { store.close(); }
});

it.each(["TRANSPORT", "BUSY", "CONFIGURATION", "old-version"])("records a bound resume handshake failure without changing pending requests (%s)", async code => {
  const store = openWorkflowStore(path.join(directory, "resume-handshake.db"));
  const flow = { id: "bound-resume-handshake", steps: [
    { id: "saved", kind: "write", tool: "create_application", arguments: { company: "original", role: "developer" } },
    { id: "read", kind: "read", tool: "get_application", arguments: { id: "$steps.saved.id" } },
  ] };
  const original = { ...journal(), id: flow.id, plan: flow, binding: "a".repeat(64), currentStep: "read",
    fingerprint: createHash("sha256").update(JSON.stringify(flow)).digest("hex"), steps: {
      saved: { status: "succeeded", arguments: { ...flow.steps[0]!.arguments, idempotencyKey: "original-write-key" }, result: { id: 1 } },
      read: { status: "pending", arguments: { id: 1 }, terminal: false, error: { code: "TRANSPORT", requestId: "previous-read" } },
    } };
  store.acquire(flow.id, original).release();
  const failed = vi.fn(async (_: string, args?: Record<string, unknown>) => {
    if (code === "old-version") return { ...mockStatus(), workflowBindingVersion: 0 };
    if (args?.requireWorkspaceBinding) throw Object.assign(new Error("handshake unavailable"), { code, retryable: false, requestId: "resume-handshake" });
    return mockStatus();
  });
  const recovered = vi.fn(async (name: string, args?: Record<string, unknown>) => name === "get_mcp_status" ? mockStatus(args) : { application: { id: 1 } });
  try {
    await expect(runWorkflow(failed, flow, { store, resume: true, requireExplicitRetry: true, pauseAfter: "read" })).rejects.toMatchObject({ code: code === "old-version" ? "CONFIGURATION" : code });
    const state = store.get(flow.id)!.journal;
    expect(state).toMatchObject({ status: "needs_attention", currentStep: null, binding: original.binding, pauseAfterSteps: ["read"],
      error: { code: code === "old-version" ? "CONFIGURATION" : code, stepId: null }, steps: original.steps });
    expect(describeWorkflow(store.get(flow.id)).reason).toEqual(state.error);
    await expect(runWorkflow(recovered, flow, { store, resume: true, requireExplicitRetry: true })).rejects.toMatchObject({ code: "NEEDS_ATTENTION" });
    expect(recovered).not.toHaveBeenCalled();
    expect((await runWorkflow(recovered, flow, { store, resume: true, requireExplicitRetry: true, retryAttention: true })).status).toBe("succeeded");
    expect(recovered.mock.calls.some(([name]) => name === "create_application")).toBe(false);
  } finally { store.close(); }
});

it.each(["discovery", "confirmation", "server-conflict"])("preserves a bound journal when %s identifies another workspace", async when => {
  const store = openWorkflowStore(path.join(directory, "different-workspace.db"));
  const original = { ...journal(), binding: "a".repeat(64), currentStep: "status",
    fingerprint: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
    steps: { status: { status: "pending", arguments: {} } } };
  store.acquire(plan.id, original).release();
  const call = vi.fn(async (_: string, args?: Record<string, unknown>) => {
    if (when === "server-conflict" && args?.requireWorkspaceBinding) throw Object.assign(new Error("workspace restored"), { code: "CONFLICT" });
    return { ...mockStatus(args), ...(when === "discovery" || args?.requireWorkspaceBinding ? { workspaceBinding: "b".repeat(64) } : {}) };
  });
  try {
    const before = store.get(plan.id);
    await expect(runWorkflow(call, plan, { store, resume: true, pauseAfter: "status" })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.get(plan.id)).toEqual(before);
  } finally { store.close(); }
});

it("records a pause acknowledgement failure after the workspace handshake", async () => {
  const store = openWorkflowStore(path.join(directory, "pause-acknowledgement.db"));
  const original = { ...journal(), binding: "a".repeat(64),
    fingerprint: createHash("sha256").update(JSON.stringify(plan)).digest("hex") };
  store.acquire(plan.id, original).release();
  const acquire = store.acquire.bind(store);
  const spy = vi.spyOn(store, "acquire").mockImplementation((...args) => {
    const owner = acquire(...args);
    return { ...owner, clearPause: () => { throw Object.assign(new Error("journal busy"), { code: "BUSY" }); } };
  });
  const call = vi.fn(async (_: string, args?: Record<string, unknown>) => mockStatus(args));
  try {
    await expect(runWorkflow(call, plan, { store, resume: true })).rejects.toMatchObject({ code: "BUSY" });
    expect(store.get(plan.id)?.journal).toMatchObject({ status: "needs_attention", error: { code: "BUSY", stepId: null }, steps: {} });
    expect(call).toHaveBeenCalledTimes(2);
  } finally { spy.mockRestore(); store.close(); }
});

it("refuses an unrelated existing database without changing its schema or journal mode", () => {
  const file = path.join(directory, "resume-life.db"), db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE resumes(id INTEGER PRIMARY KEY)");
    expect(() => openWorkflowStore(file)).toThrow("不是工作流日志");
    expect(db.prepare("SELECT name FROM sqlite_master").all()).toEqual([{ name: "resumes" }]);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
  } finally { db.close(); }
});

it.each([false, true])("waits for a schema writer before the first journal query (readOnly=%s)", async readOnly => {
  const filename = path.join(directory, "locked-schema.db"), db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE workflows(id TEXT PRIMARY KEY,document TEXT NOT NULL CHECK(json_valid(document)),revision INTEGER NOT NULL);
    CREATE TABLE ownership(id TEXT PRIMARY KEY,token TEXT NOT NULL,pid INTEGER NOT NULL,expires INTEGER NOT NULL)`);
  db.close();
  const writer = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData);
    db.exec('BEGIN EXCLUSIVE');
    parentPort.postMessage('locked');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, 200);
  `, { eval: true, workerData: filename });
  const exited = once(writer, "exit");
  try {
    await once(writer, "message");
    const store = openWorkflowStore(filename, { readOnly });
    try { expect(store.listPage().items).toEqual([]); }
    finally { store.close(); }
    expect(await exited).toEqual([0]);
  } finally { await writer.terminate(); }
});

it("initializes a shared new journal atomically across concurrent connections", async () => {
  const moduleUrl = pathToFileURL(path.resolve("examples/mcp/workflow-store.mjs")).href;
  for (let round = 0; round < 8; round++) {
    const filename = path.join(directory, `concurrent-${round}.db`);
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const peers = Array.from({ length: 8 }, (_, id) => new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const { openWorkflowStore } = await import(workerData.moduleUrl);
        parentPort.postMessage('ready');
        Atomics.wait(workerData.gate, 0, 0);
        const store = openWorkflowStore(workerData.filename);
        try {
          const id = 'concurrent-flow-' + workerData.id;
          const owner = store.acquire(id, { id, status: 'starting', updatedAt: new Date().toISOString() });
          owner.release();
        } finally { store.close(); }
      })().catch(error => { throw error; });
    `, { eval: true, workerData: { filename, moduleUrl, gate, id } }));
    const finished = Promise.all(peers.map(peer => once(peer, "exit")));
    // Attach rejection handling before waiting for readiness to avoid unhandled failures.
    void finished.catch(() => {});
    try {
      await Promise.all(peers.map(peer => once(peer, "message")));
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      expect(await finished).toEqual(peers.map(() => [0]));
      const store = openWorkflowStore(filename, { readOnly: true });
      try { expect(store.listPage().items).toHaveLength(peers.length); }
      finally { store.close(); }
    } finally { await Promise.all(peers.map(peer => peer.terminate())); }
  }
}, 20_000);

it.each([200, 6000])("bounds WAL conversion retries when a writer takes over after migration for %s ms", async holdMs => {
  const filename = path.join(directory, "wal-handoff.db");
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const writer = new Worker(`
    const { DatabaseSync } = require('node:sqlite');
    const { parentPort, workerData } = require('node:worker_threads');
    const db = new DatabaseSync(workerData.filename);
    // WAL conversion briefly takes a read lock while this writer commits.
    db.exec('PRAGMA busy_timeout=5000');
    parentPort.postMessage('ready');
    Atomics.wait(workerData.gate, 0, 0);
    db.exec('BEGIN IMMEDIATE');
    Atomics.store(workerData.gate, 0, 2);
    Atomics.notify(workerData.gate, 0);
    Atomics.wait(workerData.gate, 0, 2, workerData.holdMs);
    db.exec('COMMIT');
    db.close();
  `, { eval: true, workerData: { filename, gate, holdMs } });
  const exited = once(writer, "exit");
  void exited.catch(() => {});
  const execute = DatabaseSync.prototype.exec;
  let transferred = false, attempts = 0;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (sql.startsWith("PRAGMA journal_mode=WAL")) attempts++;
    const result = execute.call(this, sql);
    if (sql === "COMMIT" && !transferred) {
      transferred = true;
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      expect(Atomics.wait(gate, 0, 1, 5000)).not.toBe("timed-out");
    }
    return result;
  });
  try {
    await once(writer, "message");
    const started = performance.now();
    if (holdMs < 5000) {
      const store = openWorkflowStore(filename);
      try { expect(store.listPage().items).toEqual([]); }
      finally { store.close(); }
      const db = new DatabaseSync(filename, { readOnly: true });
      try { expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" }); }
      finally { db.close(); }
    } else {
      expect(() => openWorkflowStore(filename)).toThrow(expect.objectContaining({ errcode: 5 }));
      expect(performance.now() - started).toBeGreaterThanOrEqual(4900);
      expect(performance.now() - started).toBeLessThan(holdMs);
    }
    expect(attempts).toBeGreaterThan(1);
    expect(await exited).toEqual([0]);
  } finally { spy.mockRestore(); await writer.terminate(); }
}, 10_000);

it("only clears the pause observed at ownership acquisition, never a newer request", () => {
  const filename = path.join(directory, "journal.db"), store = openWorkflowStore(filename), peer = openWorkflowStore(filename);
  let owner = store.acquire(plan.id);
  try {
    owner.save(journal()); owner.release();
    peer.requestPause(plan.id);
    owner = store.acquire(plan.id);
    peer.requestPause(plan.id);
    owner.clearPause();
    expect(owner.pauseRequested()).toBe(true);
    owner.save({ ...journal(), status: "running" });
    expect(peer.get(plan.id)?.pauseRequested).toBe(true);
    owner.release();
    owner = store.acquire(plan.id); owner.clearPause();
    expect(owner.pauseRequested()).toBe(false);
  } finally { owner.release(); peer.close(); store.close(); }
});

it("opens legacy journals without changing their immutable plan or checkpoints", () => {
  const filename = path.join(directory, "legacy.db"), legacy = new DatabaseSync(filename), original = journal();
  legacy.exec(`CREATE TABLE workflows(id TEXT PRIMARY KEY,document TEXT NOT NULL CHECK(json_valid(document)),revision INTEGER NOT NULL);
    CREATE TABLE ownership(id TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, expires INTEGER NOT NULL)`);
  legacy.prepare("INSERT INTO workflows VALUES(?,?,1)").run(plan.id, JSON.stringify(original)); legacy.close();
  const bytes = fs.readFileSync(filename), mode = fs.statSync(filename).mode;
  const reader = openWorkflowStore(filename, { readOnly: true });
  try {
    expect(reader.get(plan.id)).toMatchObject({ journal: original, revision: 1, active: false, pauseRequested: false });
    expect(describeWorkflow(reader.listPage().items[0])).toEqual(describeWorkflow(reader.get(plan.id)));
    expect(() => reader.requestPause(plan.id)).toThrow();
  } finally { reader.close(); }
  expect(fs.readFileSync(filename)).toEqual(bytes);
  expect(fs.statSync(filename).mode).toBe(mode);
  const store = openWorkflowStore(filename);
  try {
    expect(store.get(plan.id)).toMatchObject({ journal: original, revision: 1, active: false, pauseRequested: false });
    expect(describeWorkflow(store.listPage().items[0])).toEqual(describeWorkflow(store.get(plan.id)));
    expect(store.requestPause(plan.id).pauseRequested).toBe(true);
  } finally { store.close(); }
});

it("resumes a legacy plan above 16 MiB only when its durable fingerprint matches", async () => {
  const store = openWorkflowStore(path.join(directory, "legacy-large.db"));
  const flow = { ...plan, variables: { text: "x".repeat(17 * 1024 * 1024) } };
  const call = vi.fn(async (_: string, args?: Record<string, unknown>) => mockStatus(args));
  try {
    await expect(runWorkflow(call, flow, { store })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(store.get(flow.id)).toBeNull();
    const original = { ...journal(), plan: flow, status: "running", binding: "a".repeat(64),
      fingerprint: createHash("sha256").update(JSON.stringify(flow)).digest("hex") };
    const owner = store.acquire(flow.id, original);
    owner.release();
    await expect(runWorkflow(call, { ...flow, variables: { text: flow.variables.text + "changed" } }, { store })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(store.get(flow.id)?.journal).toEqual(original);
    expect(call).not.toHaveBeenCalled();
    expect((await runWorkflow(call, flow, { store, resume: true })).status).toBe("succeeded");
    expect(store.get(flow.id)?.journal.plan).toEqual(flow);
  } finally { store.close(); }
});

it("only accepts legacy annotation fields for the exact durable plan and still validates executable fields", () => {
  const flow = { ...plan, description: "Caller-reviewed legacy flow", steps: [{ ...plan.steps[0], purpose: { text: "Inspect current status" } }] };
  const persistedFingerprint = createHash("sha256").update(JSON.stringify(flow)).digest("hex");
  expect(() => validateWorkflowPlan(flow)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  expect(validateWorkflowPlan(flow, { persistedFingerprint })).toEqual(flow);
  expect(() => validateWorkflowPlan({ ...flow, description: "changed annotation" }, { persistedFingerprint })).toThrow();
  for (const step of [{ ...flow.steps[0], kind: "write", tool: "get_mcp_status" },
    { ...flow.steps[0], arguments: { limit: "$steps.future.value" } }, { ...flow.steps[0], arguments: [] }]) {
    const invalid = { ...flow, steps: [step] };
    expect(() => validateWorkflowPlan(invalid, { persistedFingerprint: createHash("sha256").update(JSON.stringify(invalid)).digest("hex") })).toThrow();
  }
});

it("resumes a legacy journal with unused input fields and deep annotations", async () => {
  const store = openWorkflowStore(path.join(directory, "legacy-metadata.db"));
  const annotation = Array.from({ length: 35 }).reduce<object>(child => ({ child }), {});
  const flow = { ...plan, variables: { pageSize: 3, certificate: { constructor: "builder" } }, steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "example" }, annotation },
    { id: "listed", kind: "read", tool: "list_projects", arguments: { limit: "$input.pageSize" } },
  ] };
  const call = vi.fn(async (name: string, args?: Record<string, unknown>) => name === "get_mcp_status" ? mockStatus(args) : { items: [] });
  const fingerprint = createHash("sha256").update(JSON.stringify(flow)).digest("hex");
  try {
    await expect(runWorkflow(call, flow, { store })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(call).not.toHaveBeenCalled();
    const completed = { status: "succeeded", result: { id: 7 } };
    store.acquire(flow.id, { ...journal(), plan: flow, binding: mockStatus().workspaceBinding, fingerprint, steps: { created: completed } }).release();
    const resumed = await runWorkflow(call, flow, { store, resume: true });
    expect(resumed).toMatchObject({ status: "succeeded", results: { created: { id: 7 }, listed: { items: [] } } });
    expect(call.mock.calls.filter(([name]) => name !== "get_mcp_status")).toEqual([["list_projects", { limit: 3 }, expect.anything()]]);
    expect(store.get(flow.id)?.journal).toMatchObject({ fingerprint, plan: flow, steps: { created: completed } });
  } finally { store.close(); }
});

it("checks literal and bound arguments even for an exact legacy journal", () => {
  const variables = { certificate: { constructor: "builder" } };
  for (const args of [{ value: variables.certificate }, { value: "$input.certificate" }, "$input"]) {
    const flow = { ...plan, variables, steps: [{ ...plan.steps[0], arguments: args }] };
    const persistedFingerprint = createHash("sha256").update(JSON.stringify(flow)).digest("hex");
    expect(() => validateWorkflowPlan(flow, { persistedFingerprint })).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  }
});

it.each([
  { variables: ["company", "role"] }, { variables: null }, { variables: "company" },
  { steps: [{ ...plan.steps[0], arguments: null }] },
  { variables: {}, steps: [{ ...plan.steps[0], arguments: "$input" }] },
  { steps: [{ id: "upload", kind: "upload", tool: "legacy annotation" }] },
  { steps: [{ ...plan.steps[0], optionalInputs: "legacy annotation" }] },
  { steps: [{ ...plan.steps[0], optionalInputs: { description: "legacy annotation" } }] },
])("preserves supported legacy JSON shapes only for the original durable plan: %j", legacy => {
  const flow = { ...plan, ...legacy };
  const persistedFingerprint = createHash("sha256").update(JSON.stringify(flow)).digest("hex");
  expect(() => validateWorkflowPlan(flow)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  expect(validateWorkflowPlan(flow, { persistedFingerprint })).toEqual(flow);
  expect(() => validateWorkflowPlan({ ...flow, id: "changed-legacy-plan" }, { persistedFingerprint })).toThrow();
});

it.each([
  { status: "succeeded", keyMatches: true, reason: "original_arguments_required" },
  { status: "succeeded", keyMatches: false, reason: "original_arguments_required" },
  { status: "succeeded", keyMatches: true, reason: "expired" },
  { status: "succeeded", keyMatches: true },
  { status: "failed", keyMatches: true }, { status: "cancelled", keyMatches: true },
  { status: "interrupted", keyMatches: true }, { status: "invalidated", keyMatches: true },
])("keeps an unavailable $status job pending without relaunching its operation (keyMatches=$keyMatches, reason=$reason)", async ({ status, keyMatches, reason }) => {
  const store = openWorkflowStore(path.join(directory, "unavailable-job.db"));
  const flow = { id: "unavailable-job-workflow", steps: [{ id: "exported", kind: "job", tool: "export_resume",
    arguments: { source: { resumeId: 1 }, format: "markdown", expectedRevision: "b".repeat(64), idempotencyKey: "original-export-key" } }] };
  const job = { jobId: createHash("sha256").update(JSON.stringify(["export_resume", keyMatches ? "original-export-key" : "other-export-key"])).digest("hex"), status, resultAvailable: false, resultUnavailableReason: reason };
  const owner = store.acquire(flow.id, { version: 1, id: flow.id, plan: flow, binding: "a".repeat(64), status: "running",
    fingerprint: createHash("sha256").update(JSON.stringify(flow)).digest("hex"), updatedAt: new Date().toISOString(),
    steps: { exported: { status: "pending", jobId: job.jobId, arguments: flow.steps[0]!.arguments } } });
  owner.release();
  const call = vi.fn(async (name: string, args?: Record<string, unknown>) => {
    if (reason === "expired" && name === "start_mcp_job") throw Object.assign(new Error("只读连接"), { code: "FORBIDDEN" });
    return name === "get_mcp_status" ? mockStatus(args) : job;
  });
  try {
    await expect(runWorkflow(call, flow, { store, resume: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(call.mock.calls.filter(([name]) => name === "start_mcp_job")).toHaveLength(reason === "original_arguments_required" && keyMatches ? 1 : 0);
    if (reason === "expired") expect(store.get(flow.id)?.journal.error?.message).toContain("已过期");
    expect(call.mock.calls.some(([name]) => name === "export_resume")).toBe(false);
    expect(store.get(flow.id)?.journal.steps.exported).toMatchObject({ status: "pending", jobId: job.jobId, arguments: flow.steps[0]!.arguments });
  } finally { store.close(); }
});

it("resumes the saved job across a temporarily busy result read", async () => {
  const store = openWorkflowStore(path.join(directory, "busy-result.db"));
  const args = { source: { resumeId: 1 }, expectedRevision: "b".repeat(64), format: "markdown", idempotencyKey: "saved-export-key" };
  const flow = { id: "busy-result-workflow", steps: [{ id: "exported", kind: "job", tool: "export_resume", arguments: args }] };
  const jobId = createHash("sha256").update(JSON.stringify(["export_resume", args.idempotencyKey])).digest("hex");
  const owner = store.acquire(flow.id, { ...journal(), id: flow.id, plan: flow, binding: "a".repeat(64),
    fingerprint: createHash("sha256").update(JSON.stringify(flow)).digest("hex"),
    steps: { exported: { status: "pending", jobId, arguments: args } } });
  owner.release();
  let reads = 0;
  const descriptor = { artifactId: "d".repeat(64) }, text = JSON.stringify(descriptor);
  const call = vi.fn(async (name: string, input?: Record<string, unknown>) => {
    if (name === "get_mcp_status") return mockStatus(input);
    expect(input?.jobId).toBe(jobId);
    if (name === "get_mcp_job") return { jobId, status: "succeeded", resultAvailable: true };
    expect(name).toBe("get_mcp_job_result");
    if (++reads === 1) throw Object.assign(new Error("busy"), { code: "BUSY", retryable: true });
    return { encoding: "json/utf-16", revision: "c".repeat(64), text, offset: 0, totalLength: text.length, nextOffset: null };
  });
  try {
    await expect(runWorkflow(call, flow, { store, resume: true, pollMs: 1 })).resolves.toMatchObject({ status: "succeeded", results: { exported: descriptor } });
    expect(reads).toBe(2);
    expect(store.get(flow.id)?.journal.steps.exported).toMatchObject({ jobId, result: descriptor });
  } finally { store.close(); }
});

it("pages complete workflow summaries without passing private inputs or results to JSON.parse", () => {
  const filename = path.join(directory, "summary-pages.db"), store = openWorkflowStore(filename);
  const privateText = "private-upload-body".repeat(60_000);
  const owners = [];
  try {
    for (const id of ["summary-a", "summary-b", "summary-c"]) {
      const owner = store.acquire(id);
      owners.push(owner);
      owner.save({ ...journal(), id, binding: null, connection: { dataDirectory: directory },
        error: { code: "TRANSPORT", message: "retry", stepId: "status" },
        plan: { ...plan, id, variables: { privateText } },
        steps: { status: { status: "pending", terminal: true, jobId: "a".repeat(64),
          error: { code: "TRANSPORT", message: "retry" }, arguments: { privateText }, result: { privateText } } },
        updatedAt: "2026-11-28T01:00:00.000Z" });
    }
    store.requestPause("summary-b");
    const expected = ["summary-c", "summary-b", "summary-a"].map(id => describeWorkflow(store.get(id)));
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      expect(text).not.toContain("private-upload-body");
      return parse(text, reviver);
    });
    try {
      const first = store.listPage({ limit: 2 });
      expect(first.items.map(item => describeWorkflow(item))).toEqual(expected.slice(0, 2));
      expect(first.nextCursor).toEqual(expect.any(String));
      const second = store.listPage({ limit: 2, cursor: first.nextCursor! });
      expect(second.items.map(item => describeWorkflow(item))).toEqual(expected.slice(2));
      expect(second.nextCursor).toBeNull();
      for (const limit of [0, 101, 1.5, NaN]) expect(() => store.listPage({ limit })).toThrow("分页参数无效");
      for (const cursor of ["", "!!!", "e30", first.nextCursor + "="]) expect(() => store.listPage({ cursor })).toThrow("分页参数无效");
    } finally { spy.mockRestore(); }
  } finally { owners.forEach(owner => owner.release()); store.close(); }
  const reopened = openWorkflowStore(filename);
  try { expect(reopened.listPage().items).toHaveLength(3); } finally { reopened.close(); }
});

it("does not skip a persisted pause via the compatible example API", async () => {
  const filename = path.join(directory, "journal.db"), store = openWorkflowStore(filename);
  const call = vi.fn(async (_: string, args?: Record<string, unknown>) => mockStatus(args));
  const flow = { ...plan, steps: [...plan.steps, { id: "again", kind: "read", tool: "get_mcp_status" }] };
  try {
    const first = await runWorkflow(call, flow, { store, pauseAfter: "status" });
    expect(first.status).toBe("paused");
    expect(first.results.status).toEqual({ workspaceBinding: "a".repeat(64), workflowBindingVersion: 1 });
    call.mockClear();
    expect(await runWorkflow(call, flow, { store })).toEqual(first);
    expect(call).toHaveBeenCalledTimes(2); // Initial discovery and bound confirmation only.
    expect(store.get(flow.id)?.journal.steps.again).toBeUndefined();
    expect((await runWorkflow(call, flow, { store, resume: true })).status).toBe("succeeded");
  } finally { store.close(); }
});

it("blocks deeper symlink ancestors and journal WAL links, not only immediate parents", () => {
  const target = path.join(directory, "target"), linked = path.join(directory, "linked");
  fs.mkdirSync(target); fs.symlinkSync(target, linked, process.platform === "win32" ? "junction" : "dir");
  expect(() => openWorkflowStore(path.join(linked, "nested", "journal.db"))).toThrow("符号链接");
  expect(fs.existsSync(path.join(target, "nested"))).toBe(false);
  // Windows file symlinks need developer mode; a directory junction is sufficient to
  // prove the sidecar guard, and must be rejected before SQLite can touch it.
  const filename = path.join(directory, "journal.db");
  fs.symlinkSync(target, filename + "-wal", process.platform === "win32" ? "junction" : "dir");
  expect(() => openWorkflowStore(filename)).toThrow("符号链接");
  expect(fs.existsSync(filename)).toBe(false);
});

it("resumes two large uploads with identical original bytes and keys within the checkpoint budget", async () => {
  const store = openWorkflowStore(path.join(directory, "uploads.db"));
  const bytes = Buffer.alloc(9 * 1024 * 1024, 73), base64 = bytes.toString("base64");
  const flow = { id: "large-upload-workflow", variables: { base64 }, steps: [
    { id: "first", kind: "upload", arguments: { base64: "$input.base64", filename: "first.txt", purpose: "resume" } },
    { id: "second", kind: "upload", arguments: { base64: "$input.base64", filename: "second.txt", purpose: "resume", idempotencyKey: "fixed-second-upload" } },
  ] };
  type UploadState = { uploadId: string; byteLength: number; sha256: string; purpose: string; filename: string; maxChunkBytes: number; receivedBytes: number; status: string };
  const uploads = new Map<string, UploadState>();
  const requests: Record<string, unknown>[] = [];
  let disconnect = true;
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    if (name === "get_mcp_status") return mockStatus(args);
    if (name === "begin_mcp_upload") {
      requests.push(structuredClone(args));
      const uploadId = createHash("sha256").update(String(args.idempotencyKey)).digest("hex");
      if (!uploads.has(uploadId)) uploads.set(uploadId, { uploadId, byteLength: Number(args.byteLength), sha256: String(args.sha256),
        purpose: String(args.purpose), filename: String(args.filename), maxChunkBytes: 49152, receivedBytes: 0, status: "uploading" });
      return uploads.get(uploadId)!;
    }
    const upload = uploads.get(String(args.uploadId))!;
    if (name === "append_mcp_upload") {
      const chunk = Buffer.from(String(args.data), "base64");
      expect(args.offset).toBe(upload.receivedBytes);
      expect(chunk.equals(bytes.subarray(upload.receivedBytes, upload.receivedBytes + chunk.length))).toBe(true);
      upload.receivedBytes += chunk.length;
      if (upload.filename === "second.txt" && disconnect) { disconnect = false; throw new Error("upload disconnected"); }
    }
    if (name === "complete_mcp_upload") upload.status = "complete";
    return { ...upload };
  };
  try {
    await expect(runWorkflow(call, flow, { store })).rejects.toThrow("upload disconnected");
    const interrupted = store.get(flow.id)!.journal;
    expect(interrupted).toMatchObject({ status: "needs_attention", steps: { first: { status: "succeeded" }, second: { status: "pending" } } });
    expect(Buffer.byteLength(JSON.stringify(interrupted))).toBeLessThan(16 * 1024 * 1024);
    expect((await runWorkflow(call, flow, { store, resume: true })).status).toBe("succeeded");
    expect(requests).toHaveLength(3);
    expect(requests[2]).toEqual(requests[1]);
    expect(requests[2]!.idempotencyKey).toBe("fixed-second-upload");
    expect(store.get(flow.id)!.journal.plan).toEqual(flow);
  } finally { store.close(); }
});

it("recovers existing inline upload checkpoints without changing their original key or contents", async () => {
  const store = openWorkflowStore(path.join(directory, "inline-upload.db"));
  const bytes = Buffer.from("legacy upload 原文"), args = { filename: "legacy.txt", purpose: "resume", base64: bytes.toString("base64"), idempotencyKey: "legacy-upload-key" };
  const flow = { id: "legacy-inline-upload", steps: [{ id: "upload", kind: "upload", arguments: args }] };
  try {
    await expect(runWorkflow(async (_, input) => mockStatus(input), flow, { store, onCheckpoint: journal => {
      if (journal.steps.upload) throw new Error("interrupted before upload");
    } })).rejects.toThrow("interrupted before upload");
    const owner = store.acquire(flow.id);
    try {
      const saved = owner.load();
      saved.steps.upload = { status: "pending", arguments: args };
      owner.save(saved);
    } finally { owner.release(); }
    const descriptor = { uploadId: "b".repeat(64), filename: args.filename, purpose: args.purpose, byteLength: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), receivedBytes: bytes.length, maxChunkBytes: 49152, status: "complete" };
    const call = vi.fn(async (name: string, input?: Record<string, unknown>) => name === "get_mcp_status" ? mockStatus(input) : descriptor);
    expect((await runWorkflow(call, flow, { store, resume: true })).status).toBe("succeeded");
    expect(call).toHaveBeenCalledWith("begin_mcp_upload", expect.objectContaining({ idempotencyKey: args.idempotencyKey, sha256: descriptor.sha256 }), expect.anything());
  } finally { store.close(); }
});

it.each([32, 33])("durably reports a %s MiB result and retains completed writes for recovery", async sizeMiB => {
  const store = openWorkflowStore(path.join(directory, "oversized.db"));
  const flow = { id: "oversized-result-workflow", steps: [
    { id: "created", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } },
    { id: "read", kind: "read", tool: "get_application", arguments: { id: "$steps.created.id" } },
  ] };
  let oversized = true, writes = 0;
  const call = async (name: string, args?: Record<string, unknown>) => {
    if (name === "get_mcp_status") return mockStatus(args);
    if (name === "create_application") { writes++; return { id: 1 }; }
    return { text: oversized ? "x".repeat(sizeMiB * 1024 * 1024) : "bounded result" };
  };
  try {
    await expect(runWorkflow(call, flow, { store })).rejects.toMatchObject({ code: "CHECKPOINT_TOO_LARGE" });
    const saved = store.get(flow.id)!;
    expect(saved).toMatchObject({ active: false, journal: { status: "needs_attention", error: { code: "CHECKPOINT_TOO_LARGE", stepId: "read" },
      steps: { created: { status: "succeeded", result: { id: 1 } }, read: { status: "pending" } } } });
    expect(saved.journal.steps.read.result).toBeUndefined();
    oversized = false;
    expect((await runWorkflow(call, flow, { store, resume: true })).status).toBe("succeeded");
    expect(writes).toBe(1);
  } finally { store.close(); }
});

it("reserves enough diagnostic space for escaped errors beside a full checkpoint", async () => {
  const store = openWorkflowStore(path.join(directory, "escaped-error.db"));
  const flow = { id: "escaped-error-workflow", steps: [
    { id: "read", kind: "read", tool: "list_resumes" },
    { id: "fail", kind: "read", tool: "list_projects" },
  ] };
  const failure = Object.assign(new Error("\u0001".repeat(2000)), { code: "\u0001".repeat(128), requestId: "\u0001".repeat(128) });
  const call = async (name: string, args?: Record<string, unknown>) => {
    if (name === "get_mcp_status") return mockStatus(args);
    if (name === "list_resumes") return { text: "x".repeat(32 * 1024 * 1024 - 1024) };
    throw failure;
  };
  try {
    await expect(runWorkflow(call, flow, { store })).rejects.toBe(failure);
    expect(store.get(flow.id)).toMatchObject({ active: false, journal: { status: "needs_attention",
      error: { code: failure.code, message: failure.message, requestId: failure.requestId, stepId: "fail" },
      steps: { read: { status: "succeeded" }, fail: { status: "pending" } } } });
    const retry = vi.fn(async (name: string, args?: Record<string, unknown>) => name === "get_mcp_status" ? mockStatus(args) : { items: [] });
    expect((await runWorkflow(retry, flow, { store, resume: true })).status).toBe("succeeded");
    expect(retry.mock.calls.map(([name]) => name)).toEqual(["get_mcp_status", "get_mcp_status", "list_projects", "get_mcp_status"]);
  } finally { store.close(); }
});
