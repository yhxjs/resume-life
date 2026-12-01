import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readResumeDraftPreview } from "../../examples/mcp/resume-preview.mjs";

const revision = "a".repeat(64), token = "b".repeat(64);
const args = { resumeId: 1, expectedRevision: revision, modules: [] };
type Detail = { path: (string | number)[]; offset: number };
const pointer = (field: string) => ({ detail: { path: [field] } });
const summary = { sourceRevision: revision, previewToken: token, title: "New", titleBefore: pointer("titleBefore"),
  modules: pointer("modules"), changes: pointer("changes"), representation: "references", detailInstructions: "read details" };
const oldText = "旧段落😀\n".repeat(1000);
function fixture(change?: (value: Record<string, unknown>, detail: Detail) => void, { titleBefore = "Old", emptyChanges = false } = {}) {
  return vi.fn(async (_tool: string, input: typeof args & { detail?: Detail; page?: { offset?: number; expectedRevision?: string } }) => {
    const detail = input.detail;
    let value: Record<string, unknown> = { ...summary };
    if (detail) {
      value = { mode: "detail", currentRevision: revision, path: detail.path };
      if (detail.path[0] === "titleBefore") value.value = titleBefore;
      else if (detail.path[0] === "modules" || emptyChanges && detail.path[0] === "changes") value.value = [];
      else if (detail.path.length === 1) Object.assign(value, { type: "array", offset: 0, totalLength: 1,
        items: [{ key: "0", detail: { path: ["changes", 0] } }], nextOffset: null });
      else if (detail.path.length === 2) Object.assign(value, { type: "object", offset: 0, totalLength: 2,
        items: [{ key: "before", detail: { path: ["changes", 0, 0] } }, { key: "after", value: "" }], nextOffset: null });
      else {
        const end = Math.min(oldText.length, detail.offset + 1200);
        Object.assign(value, { type: "string", offset: detail.offset, totalLength: oldText.length,
          text: oldText.slice(detail.offset, end), nextOffset: end < oldText.length ? end : null });
      }
      change?.(value, detail);
    }
    const text = JSON.stringify(value), offset = input.page?.offset ?? 0, end = Math.min(text.length, offset + 300);
    const pageRevision = createHash("sha256").update(text).digest("hex");
    if (offset) expect(input.page?.expectedRevision).toBe(pageRevision);
    return { revision: pageRevision, previewToken: token, encoding: "json/utf-16", offset, text: text.slice(offset, end),
      totalLength: text.length, nextOffset: end < text.length ? end : null };
  });
}

it("assembles nested preview details and Unicode text before returning the save token", async () => {
  const call = fixture();
  const result = await readResumeDraftPreview(call, args, { maxBytes: 100_000 });
  expect(result.previewToken).toBe(token);
  expect(result.value).toEqual({ sourceRevision: revision, previewToken: token, title: "New", titleBefore: "Old",
    modules: [], changes: [{ before: oldText, after: "" }] });
  expect(call.mock.calls.every(([, input]) => input.expectedRevision === revision)).toBe(true);
  expect(call.mock.calls.some(([, input]) => input.detail?.offset === 1200)).toBe(true);
});

it.each([
  (value: Record<string, unknown>) => { value.currentRevision = "c".repeat(64); },
  (value: Record<string, unknown>) => { value.path = ["other"]; },
  (value: Record<string, unknown>) => { value.nextOffset = 0; },
  (value: Record<string, unknown>) => { value.totalLength = -1; },
  (value: Record<string, unknown>) => { value.items = [{ key: "1", value: "skipped" }]; },
  (value: Record<string, unknown>) => { value.items = [{ key: "0", detail: { path: ["changes"] } }]; },
])("rejects inconsistent details without exposing a save token (%#)", async mutate => {
  const call = fixture((value, detail) => { if (detail.path[0] === "changes" && detail.path.length === 1) mutate(value); });
  await expect(readResumeDraftPreview(call, args, { maxBytes: 100_000 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("rejects preview token changes between the summary and detail requests", async () => {
  const source = fixture();
  const call = async (...input: Parameters<typeof source>) => {
    const result = await source(...input);
    return input[1].detail ? { ...result, previewToken: "c".repeat(64) } : result;
  };
  await expect(readResumeDraftPreview(call, args, { maxBytes: 100_000 })).rejects.toThrow(/变化/);
});

it("bounds the assembled bytes even when every individual response fits", async () => {
  await expect(readResumeDraftPreview(fixture(), args, { maxBytes: 8000 })).rejects.toThrow(/检查点空间/);
});

it.each(["titleBefore", "changes"])("accepts the exact byte size of a preview with a large %s", async field => {
  const call = fixture(undefined, field === "titleBefore" ? { titleBefore: "旧标题😀".repeat(200), emptyChanges: true } : {});
  const expected = await readResumeDraftPreview(call, args, { maxBytes: 100_000 });
  const exactBytes = Buffer.byteLength(JSON.stringify(expected));
  await expect(readResumeDraftPreview(call, args, { maxBytes: exactBytes })).resolves.toEqual(expected);
  await expect(readResumeDraftPreview(call, args, { maxBytes: exactBytes - 1 })).rejects.toThrow(/检查点空间/);
});

it("stops reading details when cancellation is requested", async () => {
  const controller = new AbortController();
  const call = fixture((_value, detail) => { if (detail.path.length === 3) controller.abort(); });
  await expect(readResumeDraftPreview(call, args, { maxBytes: 100_000, signal: controller.signal })).rejects.toThrow();
  expect(call.mock.calls.filter(([, input]) => input.detail?.path.length === 3)).toHaveLength(1);
});
