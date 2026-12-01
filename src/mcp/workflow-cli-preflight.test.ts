import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../../scripts/mcp-workflow.mjs";
import { ResumeLifeClient } from "../../examples/mcp/client.mjs";
import { pendingRead, workflowToolDependencies } from "./workflow-permissions.mjs";
import { JOB_RUNNING } from "./job-policy.mjs";

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-preflight-"));
  vi.stubEnv("RESUME_LIFE_MCP_ALLOWED_TOOLS", "get_mcp_status,get_repository_capture,get_project,list_project_materials,get_project_material_context,get_repository_catalog");
  vi.stubEnv("RESUME_LIFE_MCP_REPO_ROOTS", JSON.stringify([directory]));
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("workflow-preflight-")) throw new Error("Unsafe cleanup");
  fs.rmSync(directory, { recursive: true, force: true });
});

it.each([
  ["save_generated_intro", { source: pendingRead }, ["get_intro_generation_context", "get_resume"]],
  ["get_interview_series_context", { source: pendingRead }, ["get_resume"]],
  ["get_career_workflow_context", { source: { kind: "defense", material: pendingRead } }, []],
  ["get_file_import_context", { source: { target: pendingRead } }, ["get_mcp_upload", "get_file_extraction"]],
  ["submit_ai_draft", { kind: pendingRead }, ["get_application"]],
  ["read_record_section", { kind: "ai_workflow_context", workflowKind: pendingRead }, ["get_ai_workflow_context", "get_application"]],
  ["get_notebook_organization_context", pendingRead, ["list_notebook_categories"]],
  ["set_resume_avatar", { uploadId: pendingRead }, ["get_resume", "get_resume_avatar_context"]],
  ["capture_project_repository", { baselineCaptureKey: pendingRead }, ["get_project", "list_project_materials", "get_project_material_context", "get_repository_catalog"]],
] as const)("keeps unconditional reads when %s awaits a selector", (tool, args, expected) => {
  expect(new Set(workflowToolDependencies(tool, args, undefined, undefined))).toEqual(new Set(expected));
});

it.each([20, 40])("preflights %i known captures once per connection and checks again on resume", async count => {
  const planPath = path.join(directory, "plan.json"), storePath = path.join(directory, "workflow.db");
  const plan = { id: "linear-capture-preflight", steps: Array.from({ length: count }, (_, index) => ({
    id: `read${index}`, kind: "read", tool: "get_repository_capture", arguments: { idempotencyKey: `capture-key-${index}`, length: 10 },
  })) };
  fs.writeFileSync(planPath, JSON.stringify(plan));
  const call = vi.fn(async (name: string, args?: { length?: number }) => name === "get_mcp_status"
    ? { workspaceBinding: "a".repeat(64), workflowBindingVersion: 1, requestBindingVerified: true } : { length: args?.length });
  vi.spyOn(ResumeLifeClient, "connect").mockResolvedValue({ call, close: async () => {} } as unknown as ResumeLifeClient);
  const probes = () => call.mock.calls.filter(([name, args]) => name === "get_repository_capture" && args?.length === 1);
  const reads = () => call.mock.calls.filter(([name, args]) => name === "get_repository_capture" && args?.length === 10);
  expect(await main(["run", "--plan", planPath, "--store", storePath, "--data-dir", path.join(directory, "data"),
    "--repo-root", directory, "--pause-after", "read0"])).toBe(0);
  expect(probes()).toHaveLength(count);
  expect(reads()).toHaveLength(1);

  call.mockClear();
  expect(await main(["resume", plan.id, "--store", storePath])).toBe(0);
  expect(probes()).toHaveLength(count - 1);
  expect(reads()).toHaveLength(count - 1);
});

it.each([JOB_RUNNING, "数据库正忙，请稍后重试"])("distinguishes a running result from an unavailable database (%s)", async message => {
  vi.stubEnv("RESUME_LIFE_MCP_ALLOWED_TOOLS", "get_mcp_status,create_project,get_mcp_job_result");
  const planPath = path.join(directory, "plan.json"), storePath = path.join(directory, "workflow.db");
  fs.writeFileSync(planPath, JSON.stringify({ id: "running-job-result", steps: [
    { id: "created", kind: "write", tool: "create_project", arguments: { name: "pending-job fixture" } },
    { id: "read", kind: "read", tool: "get_mcp_job_result", arguments: { jobId: "a".repeat(64) } },
  ] }));
  let created = false;
  const call = vi.fn(async (tool: string) => {
    if (tool === "get_mcp_status") return { workspaceBinding: "a".repeat(64), workflowBindingVersion: 1, requestBindingVerified: true };
    if (tool === "get_mcp_job_result" && !created) throw Object.assign(new Error(message), { code: "BUSY" });
    if (tool === "create_project") created = true;
    return {};
  });
  vi.spyOn(ResumeLifeClient, "connect").mockResolvedValue({ call, close: async () => {} } as unknown as ResumeLifeClient);
  const result = await main(["run", "--plan", planPath, "--store", storePath, "--data-dir", path.join(directory, "data"), "--preset", "collaboration"]);
  expect(created).toBe(message === JOB_RUNNING);
  expect(result === 0).toBe(message === JOB_RUNNING);
});

it.each(["unmatched", "later", "mixed", "afterWrite"])("checks file import sources before dispatching a write (%s)", async mode => {
  vi.stubEnv("RESUME_LIFE_MCP_ALLOWED_TOOLS", "get_mcp_status,get_mcp_upload,get_file_extraction,get_file_import_context,submit_file_import,preview_file_import");
  const planPath = path.join(directory, "plan.json"), storePath = path.join(directory, "workflow.db");
  const submit = { id: "proposal", kind: "write", tool: "submit_file_import", arguments: {
    source: { extractionKey: "fixture-extraction", target: { kind: "resume" } },
    expectedRevision: "b".repeat(64), result: {}, idempotencyKey: "known-proposal-key",
  } };
  const preview = { id: "preview", kind: "context", tool: "preview_file_import", arguments: {
    proposalKey: mode === "unmatched" ? "other-proposal-key" : "known-proposal-key",
  } };
  const projectSubmit = { ...submit, id: "project", arguments: { ...submit.arguments,
    source: { ...submit.arguments.source, target: { kind: "project", projectId: 1 } } } };
  const unknownPreview = { ...preview, arguments: { proposalKey: "$steps.proposal.id" } };
  const steps = mode === "later" ? [preview, submit] : mode === "mixed" ? [submit, projectSubmit, preview]
    : [submit, mode === "afterWrite" ? unknownPreview : preview];
  fs.writeFileSync(planPath, JSON.stringify({ id: "uncertain-import", steps }));
  const binding = "a".repeat(64);
  const call = vi.fn(async (tool: string) => {
    if (tool === "get_mcp_status") return { workspaceBinding: binding, workflowBindingVersion: 1, requestBindingVerified: true };
    throw Object.assign(new Error("Stored source requires get_project"), { code: "FORBIDDEN" });
  });
  const connect = vi.spyOn(ResumeLifeClient, "connect").mockResolvedValue({ call, close: async () => {} } as unknown as ResumeLifeClient);
  expect(await main(["run", "--plan", planPath, "--store", storePath, "--data-dir", path.join(directory, "data"), "--preset", "collaboration"])).not.toBe(0);
  if (mode === "mixed" || mode === "afterWrite") {
    expect(connect).not.toHaveBeenCalled();
    expect(fs.existsSync(storePath)).toBe(false);
  } else {
    expect(call).toHaveBeenCalledWith("preview_file_import", { proposalKey: preview.arguments.proposalKey, length: 1 }, expect.objectContaining({ workspaceBinding: binding }));
    expect(call.mock.calls.map(([tool]) => tool)).not.toContain("submit_file_import");
  }
  expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining("get_project"));
});
