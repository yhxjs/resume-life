import { createHash } from "node:crypto";

export function mcpInputHash(input: object): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

// Receipts hash the operation arguments; older jobs also hashed idempotencyKey.
const prefix = "operation:";
export function jobInputFingerprint(payload: object): string {
  const args = { ...payload } as Record<string, unknown>;
  delete args.idempotencyKey;
  return prefix + mcpInputHash(args);
}

export function jobMatchesReceipt(job: { input_hash: string; payload_json: string | null }, receiptHash: string): boolean {
  const fingerprint = job.input_hash.startsWith(prefix) ? job.input_hash
    : job.payload_json ? jobInputFingerprint(JSON.parse(job.payload_json)) : null;
  return fingerprint === prefix + receiptHash;
}

export function jobMatchesArguments(job: { input_hash: string; payload_json: string | null }, args: object, key: string): boolean {
  // MCP schemas normalize the argument order and put idempotencyKey last.
  return jobMatchesReceipt(job, mcpInputHash(args)) || job.input_hash === mcpInputHash({ ...args, idempotencyKey: key });
}
