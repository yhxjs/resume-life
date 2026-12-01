import { expect, it, vi } from "vitest";
import { prepareResumeReport } from "../mcp-rebase-report";

vi.mock("../mcp-revision", () => ({ mcpRevision: () => "report-test" }));

it("reads tail pages and numeric paths without enumerating or reading unrelated array entries", () => {
  const rows = Array.from({ length: 10_000 }, (_, index) => String(index));
  rows[9999] = "x".repeat(5000);
  let tracking = false;
  const reads = new Set<number>();
  const tracked = new Proxy(rows, {
    ownKeys(target) {
      if (tracking) throw new Error("enumerated the entire detail array");
      return Reflect.ownKeys(target);
    },
    get(target, key, receiver) {
      if (tracking && typeof key === "string" && /^\d+$/u.test(key)) reads.add(Number(key));
      return Reflect.get(target, key, receiver);
    },
  });
  const report = prepareResumeReport({ currentRevision: "revision", changes: tracked });
  tracking = true;
  const page = (path: (string | number)[], offset = 0) => JSON.parse(report.page({ detail: { path, offset } }).text);
  const first = page(["changes"], 9949);
  expect(first).toMatchObject({ type: "array", offset: 9949, nextOffset: 9999, totalLength: 10_000 });
  expect(first.items).toHaveLength(50);
  expect(first.items[0]).toEqual({ key: "9949", value: "9949" });
  const last = page(["changes"], first.nextOffset);
  expect(last).toMatchObject({ items: [{ key: "9999", detail: { path: ["changes", 9999] } }], nextOffset: null });
  expect(page(last.items[0].detail.path, 4998)).toMatchObject({ type: "string", text: "xx", nextOffset: null });
  expect(page(["changes", "9998"])).toMatchObject({ value: "9998" });
  expect(page(["changes"], 10_000)).toMatchObject({ items: [], nextOffset: null });
  expect(() => page(["changes", 10_000])).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  expect(() => page(["changes"], 10_001)).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  expect([...reads]).toEqual(Array.from({ length: 51 }, (_, index) => 9949 + index));
});

it("keeps literal object keys distinct from numeric entry positions", () => {
  const report = prepareResumeReport({ sourceRevision: "revision", original: { "7": "first", field: "x".repeat(5000) } });
  const page = (path: (string | number)[], offset = 0) => JSON.parse(report.page({ detail: { path, offset } }).text);
  expect(page(["original"], 1)).toMatchObject({ type: "object", items: [{ key: "field", detail: { path: ["original", 1] } }] });
  expect(page(["original", 1], 4999)).toMatchObject({ type: "string", text: "x" });
  expect(page(["original", 0])).toMatchObject({ value: "first" });
  expect(page(["original", "7"])).toMatchObject({ value: "first" });
  expect(() => page(["original", 7])).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
});
