import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../../scripts/mcp-workflow.mjs";
import { ResumeLifeClient } from "../../examples/mcp/client.mjs";
import { openWorkflowStore } from "../../examples/mcp/workflow-store.mjs";

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-signals-"));
  vi.stubEnv("RESUME_LIFE_MCP_WRITE_ENABLED", "true");
  vi.stubEnv("RESUME_LIFE_MCP_ALLOWED_TOOLS", "get_mcp_status,list_resumes,create_application");
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("workflow-signals-")) throw new Error("Unsafe cleanup");
  fs.rmSync(directory, { recursive: true, force: true });
});

it.each(["run", "resume"].flatMap(command => ["connect", "handshake"].map(phase => ({ command, phase }))))(
  "retains SIGINT during $command $phase before any pending write", async ({ command, phase }) => {
    const storePath = path.join(directory, "workflow.db"), planPath = path.join(directory, "plan.json");
    const plan = { id: "early-signal-workflow", steps: [
      { id: "read", kind: "read", tool: "list_resumes" },
      { id: "write", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } },
    ] };
    fs.writeFileSync(planPath, JSON.stringify(plan));
    let interrupt = false;
    const pause = () => { if (interrupt) { interrupt = false; process.emit("SIGINT"); } };
    const call = vi.fn(async (name: string) => {
      if (name === "get_mcp_status") {
        if (phase === "handshake") pause();
        return { workspaceBinding: "a".repeat(64), workflowBindingVersion: 1, requestBindingVerified: true };
      }
      return { id: 1 };
    });
    const close = vi.fn(async () => {});
    vi.spyOn(ResumeLifeClient, "connect").mockImplementation(async () => {
      if (phase === "connect") pause();
      return { call, close } as unknown as ResumeLifeClient;
    });
    const args = ["run", "--plan", planPath, "--store", storePath, "--data-dir", path.join(directory, "data"), "--preset", "collaboration"];
    if (command === "resume") expect(await main([...args, "--pause-after", "read"])).toBe(0);
    call.mockClear(); interrupt = true;
    const listeners = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    expect(await main(command === "run" ? args : ["resume", plan.id, "--store", storePath])).toBe(0);
    expect(call.mock.calls.every(([name]) => name === "get_mcp_status")).toBe(true);
    const store = openWorkflowStore(storePath);
    try { expect(store.get(plan.id)).toMatchObject({ active: false, pauseRequested: true, journal: { status: "paused" } }); }
    finally { store.close(); }
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(listeners);
  },
);

it.each(["run", "resume"].flatMap(command => ["connect", "handshake", "confirmation"].map(phase => ({ command, phase }))))(
  "accepts a peer CLI pause during $command $phase", async ({ command, phase }) => {
    const storePath = path.join(directory, "workflow.db"), planPath = path.join(directory, "plan.json");
    const plan = { id: "early-peer-workflow", steps: [
      { id: "read", kind: "read", tool: "list_resumes" },
      { id: "write", kind: "write", tool: "create_application", arguments: { company: "fixture", role: "developer" } },
    ] };
    fs.writeFileSync(planPath, JSON.stringify(plan));
    let pending = false;
    const pause = async () => {
      if (!pending) return;
      pending = false;
      expect(await main(["pause", plan.id, "--store", storePath])).toBe(0);
    };
    const call = vi.fn(async (name: string, args?: Record<string, unknown>) => {
      if (name === "get_mcp_status") {
        if (phase === (args?.requireWorkspaceBinding ? "confirmation" : "handshake")) await pause();
        return { workspaceBinding: "a".repeat(64), workflowBindingVersion: 1, requestBindingVerified: true };
      }
      return { id: 1 };
    });
    vi.spyOn(ResumeLifeClient, "connect").mockImplementation(async () => {
      if (phase === "connect") await pause();
      return { call, close: async () => {} } as unknown as ResumeLifeClient;
    });
    const args = ["run", "--plan", planPath, "--store", storePath, "--data-dir", path.join(directory, "data"), "--preset", "collaboration"];
    if (command === "resume") expect(await main([...args, "--pause-after", "read"])).toBe(0);
    call.mockClear(); pending = true;
    expect(await main(command === "run" ? args : ["resume", plan.id, "--store", storePath])).toBe(0);
    expect(pending).toBe(false);
    expect(call.mock.calls.every(([name]) => name === "get_mcp_status")).toBe(true);
    const store = openWorkflowStore(storePath);
    try { expect(store.get(plan.id)).toMatchObject({ active: false, pauseRequested: true, journal: { status: "paused" } }); }
    finally { store.close(); }
  },
);
