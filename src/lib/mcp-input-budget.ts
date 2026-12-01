export const MCP_INPUT_MAX_CHARS = 128_000;
export const RESUME_REBASE_MAX_RESOLUTION_CHARS = 16 * 1024 * 1024;

// Serialized JSON uses at most three UTF-8 bytes per UTF-16 code unit.
// A resume rebase can send a resolution, a proposal and a detail selector together.
// The remaining MiB covers paging, the JSON-RPC envelope, metadata and framing.
export const MCP_STDIO_BUFFER_BYTES =
  3 * (RESUME_REBASE_MAX_RESOLUTION_CHARS + 2 * MCP_INPUT_MAX_CHARS) + 1024 * 1024;

/** Shared argument budget, including JSON escaping and nested values. */
export function inputWithinBudget(input: unknown, maxNodes = 1_000, maxChars = MCP_INPUT_MAX_CHARS): boolean {
  const pending: unknown[] = [input];
  let count = 0;
  while (pending.length) {
    const value = pending.pop();
    if (++count > maxNodes) return false;
    if (value && typeof value === "object") {
      for (const item of Object.values(value)) {
        pending.push(item);
        if (pending.length + count > maxNodes) return false;
      }
    }
  }
  return JSON.stringify(input).length <= maxChars;
}

/** Rebase results must fit the formal save, including any supported idempotency key. */
export function saveInputWithinBudget(edit: object, paged = false): boolean {
  const revision = "0".repeat(64);
  return inputWithinBudget({ ...edit, previewToken: revision, idempotencyKey: "0".repeat(128) })
    && (!paged || inputWithinBudget({ ...edit, page: { offset: Number.MAX_SAFE_INTEGER, length: 4000, expectedRevision: revision } }));
}
