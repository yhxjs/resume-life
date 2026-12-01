import { mcpContextPage, mcpContextRevision, mcpContextTextPage, splitsSurrogatePair, type ContextPageInput } from "./mcp-context";
import { McpOperationError } from "./mcp-errors";

export type ResumeReportDetail = { path: (string | number)[]; offset?: number };
type ResumeReport = Record<string, unknown> & ({ currentRevision: string } | { sourceRevision: string });
type Page = { detail?: ResumeReportDetail; page?: ContextPageInput };
const invalid = (): never => { throw new McpOperationError("INVALID_ARGUMENT", "比较详情路径或偏移无效"); };

/** Large snapshots and conflict values are read in bounded sections. Every
 * section uses the same currentRevision as its parent comparison. */
function detailSection(report: ResumeReport, detail: ResumeReportDetail) {
  let value: unknown = report;
  for (const key of detail.path) {
    if (value === null || typeof value !== "object") return invalid();
    const property = typeof key === "number" && !Array.isArray(value) ? Object.keys(value)[key] : key;
    if (property === undefined || !Object.hasOwn(value, property)) return invalid();
    value = (value as Record<string, unknown>)[property];
  }
  const offset = detail.offset ?? 0;
  const header = { mode: "detail", currentRevision: report.currentRevision ?? report.sourceRevision, path: detail.path };
  if (fitsInline(value)) {
    if (offset !== 0) return invalid();
    return { ...header, value };
  }
  if (typeof value === "string") {
    if (offset > value.length || splitsSurrogatePair(value, offset)) return invalid();
    // These offsets, like the outer JSON pages, count UTF-16 code units.
    let end = Math.min(value.length, offset + 4000);
    if (splitsSurrogatePair(value, end)) end--;
    return { ...header, type: "string", offset, totalLength: value.length, text: value.slice(offset, end),
      nextOffset: end < value.length ? end : null };
  }
  if (value === null || typeof value !== "object") return invalid();
  const keys = Array.isArray(value) ? undefined : Object.keys(value);
  const totalLength = keys?.length ?? (value as unknown[]).length;
  if (offset > totalLength) return invalid();
  const end = Math.min(totalLength, offset + 50);
  // Numeric entry positions keep pointers bounded even for unknown historical field names.
  const items = [];
  for (let index = offset; index < end; index++) {
    const key = keys?.[index] ?? String(index);
    const child = (value as Record<string, unknown>)[key];
    items.push(fitsInline(child) ? { key, value: child } : { key, detail: { path: [...detail.path, index] } });
  }
  return { ...header, type: Array.isArray(value) ? "array" : "object", offset, totalLength, items,
    nextOffset: end < totalLength ? end : null };
}

// Count JSON syntax only until the inline budget is exhausted. Expanding one
// detail in a large array must not serialize every sibling and descendant.
function fitsInline(value: unknown): boolean {
  let remaining = 4096;
  function visit(item: unknown): void {
    if (item === null || typeof item !== "object") {
      remaining -= typeof item === "string" && item.length > remaining ? remaining + 1 : JSON.stringify(item).length;
      return;
    }
    remaining -= 2;
    if (Array.isArray(item)) {
      remaining -= Math.max(0, item.length - 1);
      // Each JSON element needs at least one character, even before visiting its contents.
      if (remaining < item.length) {
        remaining = -1;
        return;
      }
      for (let i = 0; i < item.length && remaining >= 0; i++) visit(item[i]);
      return;
    }
    let first = true;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      if (!first) remaining--;
      first = false;
      remaining -= key.length > remaining ? remaining + 1 : JSON.stringify(key).length + 1;
      if (remaining < 0) break;
      visit((item as Record<string, unknown>)[key]);
      if (remaining < 0) break;
    }
  }
  visit(value);
  return remaining >= 0;
}

function rootSection(report: ResumeReport, text: string) {
  if (text.length <= 8 * 1024 * 1024) return { text, revision: mcpContextRevision(report) };
  const summary: Record<string, unknown> = { ...report };
  for (const field of ["original", "proposed", "current", "changes", "titleBefore", "modules"]) {
    if (Object.hasOwn(report, field)) summary[field] = { detail: { path: [field] } };
  }
  if (Array.isArray(report.conflicts)) summary.conflicts = { count: report.conflicts.length, detail: { path: ["conflicts"] } };
  const section = { ...summary, representation: "references",
    detailInstructions: "保留原请求参数，附加返回的 detail 读取详情；capture/rebase 还需 expectedRevision=currentRevision，正式预览沿用 sourceRevision。对象/数组每段最多 50 项，长文本每段最多 4000 UTF-16 单元；用 detail.offset=nextOffset 继续，外层 page 仍需读全。" };
  return { text: JSON.stringify(section), revision: mcpContextRevision(section) };
}

export function prepareResumeReport(report: ResumeReport) {
  const text = JSON.stringify(report), root = rootSection(report, text);
  return { byteLength: Buffer.byteLength(text), page: (input: Page) => input.detail
    ? mcpContextPage(detailSection(report, input.detail), input.page ?? {})
    : mcpContextTextPage(root.text, root.revision, input.page ?? {}) };
}
