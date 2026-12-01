import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { CURRENT_DB_VERSION } from "../lib/db-schema";
import { MCP_STDIO_BUFFER_BYTES } from "../lib/mcp-input-budget";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

it("starts stdio with the read buffer budgeted for valid resume comparisons", async () => {
  const StdioServerTransport = vi.fn(class {}), serveStdio = vi.fn();
  vi.doMock("@modelcontextprotocol/server/stdio", () => ({ StdioServerTransport, serveStdio }));
  vi.doMock("./server", () => ({ createResumeLifeMcpServer: vi.fn() }));
  const previousConsole = globalThis.console;
  try {
    await import("./stdio");
    await vi.dynamicImportSettled();
    expect(StdioServerTransport).toHaveBeenCalledWith(process.stdin, process.stdout, { maxBufferSize: MCP_STDIO_BUFFER_BYTES });
    expect(serveStdio).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ transport: StdioServerTransport.mock.instances[0] }));
  } finally {
    globalThis.console = previousConsole;
    vi.doUnmock("@modelcontextprotocol/server/stdio");
    vi.doUnmock("./server");
  }
});

it.each([
  { mode: "legacy" as const, version: "2025-11-25" },
  { mode: { pin: "2026-07-28" }, version: "2026-07-28" },
])("discovers the production stdio entry using $version and validates structured results", async ({ mode, version }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-protocol-"));
  const client = new Client({ name: "protocol-regression", version: "1" }, { versionNegotiation: { mode } });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("scripts/mcp.mjs")], cwd: directory, stderr: "pipe",
      env: { RESUME_LIFE_DATA_DIR: path.join(directory, "data"), RESUME_LIFE_MCP_ALLOWED_TOOLS: "get_mcp_status,preview_application_rebase,get_application",
        RESUME_LIFE_MCP_WRITE_ENABLED: "false", RESUME_LIFE_MCP_LLM_ENABLED: "false" } }));
    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    const tools = (await client.listTools()).tools;
    expect(tools.map(tool => tool.name).sort()).toEqual(["get_application", "get_mcp_status", "preview_application_rebase"]);
    expect(tools.find(tool => tool.name === "preview_application_rebase")?.inputSchema.properties).toHaveProperty("mode");
    const result = await client.callTool({ name: "get_mcp_status", arguments: {} });
    expect(result.structuredContent).toMatchObject({ ok: true, data: { databaseVersion: CURRENT_DB_VERSION, workspaceBinding: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    const binding = (result.structuredContent as { data: { workspaceBinding: string } }).data.workspaceBinding;
    const guarded = await client.callTool({ name: "get_mcp_status", arguments: {}, _meta: { "resume-life/workspaceBinding": binding } });
    expect(guarded.structuredContent).toMatchObject({ ok: true, meta: { workspaceBinding: binding }, data: { workflowBindingVersion: 1 } });
    const stale = await client.callTool({ name: "get_mcp_status", arguments: {}, _meta: { "resume-life/workspaceBinding": "0".repeat(64) } });
    expect(stale.structuredContent).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    const malformed = await client.callTool({ name: "get_mcp_status", arguments: {}, _meta: { "resume-life/workspaceBinding": null } });
    expect(malformed.structuredContent).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
    const invalid = await client.callTool({ name: "preview_application_rebase", arguments: { mode: "capture", applicationId: 1 } });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" }, meta: { requestId: expect.any(String) } });
  } finally {
    await client.close();
    if (path.dirname(directory) !== os.tmpdir() || !path.basename(directory).startsWith("resume-life-protocol-")) throw new Error("Unsafe protocol fixture cleanup");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 20_000);
