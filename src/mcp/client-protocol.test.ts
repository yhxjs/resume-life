import { expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ResumeLifeClient } from "../../examples/mcp/client.mjs";
import { createReceipt, recoverReceipt } from "../../examples/mcp/helpers.mjs";
import { WORKFLOW_BINDING_META, WORKFLOW_RECEIPT_MISSING, WORKFLOW_RECEIPT_ONLY_META } from "./workflow-binding.mjs";

it.each([false, true])("fails closed when receipt recovery support is missing (advertised=%s)", async advertised => {
  const binding = "a".repeat(64);
  const server = new McpServer({ name: "legacy-receipt-fixture", version: "1" });
  server.registerTool("get_mcp_status", { inputSchema: z.object({ requireWorkspaceBinding: z.boolean() }) }, async () => ({ content: [],
    structuredContent: { ok: true, data: advertised ? { receiptReplayVersion: 1 } : {}, meta: { workspaceBinding: binding } } }));
  const save = vi.fn(async (_args, ctx) => {
    expect(ctx.mcpReq._meta?.[WORKFLOW_RECEIPT_ONLY_META]).toBe(true);
    return { content: [], structuredContent: { ok: true, data: { id: 1 }, meta: { workspaceBinding: binding } } };
  });
  server.registerTool("save", { inputSchema: z.object({ idempotencyKey: z.string() }) }, save);
  const sdk = new Client({ name: "receipt-compatibility-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await sdk.connect(a);
  try {
    await expect(new ResumeLifeClient(sdk).call("save", { idempotencyKey: "original-key" }, { workspaceBinding: binding, receiptOnly: true }))
      .rejects.toMatchObject({ code: "CONFIGURATION", retryable: false });
    expect(save).not.toHaveBeenCalled();
  } finally { await sdk.close(); await server.close(); }
});

it("only accepts a bound status lookup for the original tool, including a missing receipt", async () => {
  const binding = "a".repeat(64), args = { idempotencyKey: "original-key", title: "original title" };
  const server = new McpServer({ name: "receipt-lookup-fixture", version: "1" });
  const save = vi.fn(async () => ({ content: [] }));
  server.registerTool("save", { inputSchema: z.object({}) }, save);
  const verified = { workspaceBinding: binding, requestBindingVerified: true, requestReceiptReplayVerified: true,
    receiptReplayVersion: 1, receiptTool: "save", receiptKey: args.idempotencyKey, receiptResult: { id: 3 } };
  let response: Record<string, unknown> = verified;
  let legacyError = false;
  server.registerTool("get_mcp_status", { inputSchema: z.strictObject({ requireWorkspaceBinding: z.literal(true), requireReceiptReplay: z.literal(true),
    receiptLookup: z.strictObject({ tool: z.literal("save"), arguments: z.record(z.string(), z.json()) }) }) }, async (input, ctx) => {
    expect(input.receiptLookup.arguments).toEqual(args);
    expect(ctx.mcpReq._meta).toMatchObject({ [WORKFLOW_BINDING_META]: binding, [WORKFLOW_RECEIPT_ONLY_META]: true });
    return { content: [], _meta: { [WORKFLOW_RECEIPT_ONLY_META]: true }, isError: legacyError,
      structuredContent: { ok: !legacyError, data: response, meta: { workspaceBinding: binding },
        ...(legacyError && { error: { code: "NOT_FOUND", message: WORKFLOW_RECEIPT_MISSING } }) } };
  });
  const sdk = new Client({ name: "receipt-lookup-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await sdk.connect(a);
  const client = new ResumeLifeClient(sdk), read = () => client.call("save", args, { workspaceBinding: binding, receiptOnly: true });
  try {
    await expect(read()).resolves.toEqual({ id: 3 });
    response = { ...verified, receiptResult: null };
    await expect(read()).rejects.toMatchObject({ code: "NOT_FOUND", message: WORKFLOW_RECEIPT_MISSING });
    for (const invalid of [{ receiptTool: "different" }, { receiptKey: "another-key" }, { workspaceBinding: "b".repeat(64) }, { requestBindingVerified: false },
      { requestReceiptReplayVerified: false }, { receiptReplayVersion: 0 }, { receiptResult: [] }]) {
      response = { ...verified, ...invalid };
      await expect(read()).rejects.toMatchObject({ code: "CONFIGURATION", retryable: false });
    }
    legacyError = true;
    await expect(read()).rejects.toMatchObject({ code: "CONFIGURATION", retryable: false });
    expect(save).not.toHaveBeenCalled();
  } finally { await sdk.close(); await server.close(); }
});

it("allows a configured long request to finish beyond the SDK default timeout", async () => {
  const server = new McpServer({ name: "slow-fixture", version: "1" });
  server.registerTool("slow", { inputSchema: z.object({}) }, async () => {
    await new Promise(resolve => setTimeout(resolve, 70_000));
    return { content: [], structuredContent: { ok: true, data: { finished: true } } };
  });
  const sdk = new Client({ name: "timeout-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await sdk.connect(a);
  try {
    vi.useFakeTimers();
    const client = new ResumeLifeClient(sdk, { timeoutMs: 90_000 });
    const pending = client.call("slow").then(value => ({ value }), error => ({ error }));
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await pending).toEqual({ value: { finished: true } });
  } finally { vi.useRealTimers(); await sdk.close(); await server.close(); }
});

it.each([undefined, "b".repeat(64)])("rejects a successful response without the requested binding confirmation: %s", async echoed => {
  const server = new McpServer({ name: "binding-fixture", version: "1" });
  server.registerTool("read", { inputSchema: z.object({}) }, async () => ({ content: [],
    structuredContent: { ok: true, data: {}, meta: echoed ? { workspaceBinding: echoed } : {} } }));
  const sdk = new Client({ name: "binding-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await sdk.connect(a);
  try {
    await expect(new ResumeLifeClient(sdk).call("read", {}, { workspaceBinding: "a".repeat(64) }))
      .rejects.toMatchObject({ code: "CONFIGURATION", retryable: false });
  } finally { await sdk.close(); await server.close(); }
});

it("recovers an actual SDK connection-close after commit using the original receipt", async () => {
  const connections: { server: McpServer; sdk: Client }[] = [];
  let client: ResumeLifeClient, commits = 0, savedKey: string | undefined;
  const connect = async () => {
    const server = new McpServer({ name: "replay-fixture", version: "1" });
    server.registerTool("save", { inputSchema: z.object({ idempotencyKey: z.string() }) }, async input => {
      if (!savedKey) { savedKey = input.idempotencyKey; commits++; await server.close(); }
      expect(input.idempotencyKey).toBe(savedKey);
      return { content: [], structuredContent: { ok: true, data: { id: 1 } } };
    });
    const sdk = new Client({ name: "replay-test", version: "1" });
    connections.push({ server, sdk });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await sdk.connect(a); client = new ResumeLifeClient(sdk);
  };
  await connect();
  const failures: string[] = [];
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      try { return await client.call(name, args); }
      catch (error) { failures.push((error as { code: string }).code); throw error; }
    };
    await expect(recoverReceipt(call, createReceipt("save", { idempotencyKey: "connection-close-receipt" }), { reconnect: connect, backoffMs: 0 }))
      .resolves.toEqual({ id: 1 });
    expect(failures).toEqual(["CONNECTION_CLOSED"]);
    expect(commits).toBe(1);
  } finally { for (const { server, sdk } of connections) { await sdk.close(); await server.close(); } }
});
