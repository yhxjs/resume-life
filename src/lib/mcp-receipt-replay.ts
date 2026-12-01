import { AsyncLocalStorage } from "node:async_hooks";
import { dataGeneration, getDb, withReadOnlyDbScope } from "./db";
import { McpOperationError } from "./mcp-errors";
import { WORKFLOW_RECEIPT_MISSING } from "@/mcp/workflow-binding.mjs";
import { assertOperationActive } from "./operation-deadline";

const receiptOnly = new AsyncLocalStorage<boolean>();
const missingReceipt = () => new McpOperationError("NOT_FOUND", WORKFLOW_RECEIPT_MISSING, { retryable: false });

/** A replay may validate and return a receipt, but cannot create its first mutation. */
export function assertMcpReceiptCreationAllowed() {
  if (receiptOnly.getStore()) throw missingReceipt();
}

export async function withMcpReceiptReplay<T>(tool: string, args: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  assertOperationActive();
  const key = args.idempotencyKey ?? args.requestId;
  if (typeof key !== "string") throw new McpOperationError("INVALID_ARGUMENT", "回执恢复需要原请求幂等键");
  return withReadOnlyDbScope(async () => {
    const db = getDb();
    const receipt = (tool === "submit_ai_draft"
      ? db.prepare("SELECT generation FROM mcp_generation_requests WHERE request_key=?").get(key)
      : db.prepare("SELECT generation FROM mcp_creation_receipts WHERE tool=? AND request_key=?").get(tool, key)) as { generation: string } | undefined;
    assertOperationActive();
    if (!receipt) throw missingReceipt();
    if (receipt.generation !== (dataGeneration(db) ?? "initial")) throw new McpOperationError("CONFLICT", "数据已恢复，旧请求回执失效");
    return receiptOnly.run(true, run);
  });
}
