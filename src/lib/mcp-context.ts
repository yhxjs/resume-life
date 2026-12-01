import type { DatabaseSync } from "node:sqlite";
import { McpOperationError } from "./mcp-errors";
import { mcpRevision } from "./mcp-revision";

export type ContextPageInput = { offset?: number; length?: number; expectedRevision?: string };

/** Full workflow inputs, including rules, are paged without losing text or surrogate pairs. */
export function mcpContextRevision(context: object, db?: DatabaseSync) {
  return mcpRevision("content-context", context, db);
}

export function assertMcpContext(context: object, expected: string, db?: DatabaseSync) {
  if (mcpContextRevision(context, db) !== expected) throw new McpOperationError("CONFLICT", "来源或规则已变化，请重新读取完整上下文");
}

export function mcpContextPage(context: object, input: ContextPageInput, db?: DatabaseSync) {
  const revision = mcpContextRevision(context, db), text = JSON.stringify(context);
  return mcpContextTextPage(text, revision, input);
}

export function splitsSurrogatePair(text: string, offset: number) {
  const high = text.charCodeAt(offset - 1), low = text.charCodeAt(offset);
  return high >= 0xD800 && high <= 0xDBFF && low >= 0xDC00 && low <= 0xDFFF;
}

/** Page an immutable serialized context using its original revision. */
export function mcpContextTextPage(text: string, revision: string, input: ContextPageInput) {
  const offset = input.offset ?? 0, length = input.length ?? 4000;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1 || length > 4000) {
    throw new McpOperationError("INVALID_ARGUMENT", "分段参数无效，请使用返回的 nextOffset");
  }
  if ((offset > 0 && !input.expectedRevision) || (input.expectedRevision && input.expectedRevision !== revision)) {
    throw new McpOperationError("CONFLICT", "上下文已变化或缺少修订令牌，请从 offset=0 重新读取");
  }
  // A cursor can exceed the new length or split a surrogate only because the
  // source changed. Check its revision before validating content boundaries.
  if (offset > text.length || splitsSurrogatePair(text, offset)) {
    throw new McpOperationError("INVALID_ARGUMENT", "分段参数无效，请使用返回的 nextOffset");
  }
  let end = Math.min(text.length, offset + length);
  if (splitsSurrogatePair(text, end)) end++;
  return { revision, encoding: "json/utf-16" as const, offset, text: text.slice(offset, end), totalLength: text.length, nextOffset: end < text.length ? end : null };
}
