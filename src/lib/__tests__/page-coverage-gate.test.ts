import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const script = path.resolve("scripts/check-page-coverage.mjs");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "page-coverage-gate-"));
const pageFiles = fs.globSync(["src/app/**/page.tsx", "src/app/**/layout.tsx"])
  .map(file => file.replaceAll("\\", "/"));
fs.mkdirSync(path.join(directory, "coverage"));
for (const file of pageFiles) {
  fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
  fs.writeFileSync(path.join(directory, file), "export default function Page() { return null; }");
}

afterAll(() => {
  const target = path.resolve(directory);
  if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith("page-coverage-gate-")) {
    throw new Error("Unsafe coverage fixture cleanup path");
  }
  fs.rmSync(target, { recursive: true, force: true });
});

function record(filename: string, covered = 80, lines = 100) {
  return `SF:${filename}\nLF:${lines}\nLH:${covered}\nend_of_record`;
}

function runGate(records = pageFiles.map(file => record(file))) {
  fs.writeFileSync(path.join(directory, "coverage/lcov.info"), records.join("\n"));
  return spawnSync(process.execPath, [script], { cwd: directory, encoding: "utf8" });
}

describe("页面覆盖门禁", () => {
  it.each([10, 100, 1000])("完整报告在 80%% 行覆盖边界通过，与文件行数 %i 无关", lines => {
    expect(pageFiles.length).toBeGreaterThan(0);
    expect(runGate(pageFiles.map(file => record(file, lines * 0.8, lines))).status).toBe(0);
  });

  it("拒绝低于 80% 的行覆盖", () => {
    const result = runGate(pageFiles.map(file => record(file, 79)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("页面/布局单测覆盖未达基线");
  });

  it.each(["omit", "duplicate", "stale"] as const)("拒绝 %s 页面记录，即使其余页面全覆盖", kind => {
    const records = pageFiles.map(file => record(file, 100));
    if (kind === "omit") records.pop();
    if (kind === "duplicate") records[records.length - 1] = records[0]!;
    if (kind === "stale") records.push(record("src/app/deleted/page.tsx", 100));
    expect(runGate(records).status).toBe(1);
  });

  it.each(["src/app/page.tsx", "src/app/bank/page.tsx", "src/app/login/page.tsx"])("关键入口 %s 必须命中", critical => {
    expect(pageFiles).toContain(critical);
    expect(runGate(pageFiles.map(file => record(file, file === critical ? 0 : 100))).status).toBe(1);
  });

  it("文件命中率在 90% 边界通过，低于边界不能被高行覆盖掩盖", () => {
    const total = (Math.floor(pageFiles.length / 9) + 1) * 10;
    const extraFiles = Array.from({ length: total - pageFiles.length }, (_, i) => `src/app/extra-${i}/page.tsx`);
    try {
      for (const file of extraFiles) {
        fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
        fs.writeFileSync(path.join(directory, file), "export default function Page() { return null; }");
      }
      const records = [
        ...pageFiles.map(file => record(file, 100)),
        ...extraFiles.map((file, i) => record(file, i < total / 10 ? 0 : 1, 1)),
      ];
      expect(runGate(records).status).toBe(0);
      records[pageFiles.length + total / 10] = record(extraFiles[total / 10]!, 0, 1);
      expect(runGate(records).status).toBe(1);
    } finally {
      for (const file of extraFiles) {
        fs.unlinkSync(path.join(directory, file));
        fs.rmdirSync(path.dirname(path.join(directory, file)));
      }
    }
  });

  it("支持 Windows 分隔符与绝对路径", () => {
    expect(runGate(pageFiles.map(file => record(file.replaceAll("/", "\\")))).status).toBe(0);
    expect(runGate(pageFiles.map(file => record(path.join(directory, file)))).status).toBe(0);
  });

  it.each(["LF:0\nLH:0", "LF:100\nLH:101", "LF:100", "LF:100\nLH:NaN"])("拒绝无效计数 %s", counters => {
    const records = pageFiles.map(file => record(file, 100));
    records[0] = `SF:${pageFiles[0]}\n${counters}\nend_of_record`;
    expect(runGate(records).status).toBe(1);
  });

  it("API 命中不能代替页面命中", () => {
    expect(runGate([
      ...pageFiles.map(file => record(file, 0)),
      record("src/app/api/projects/route.ts", 10_000, 10_000),
    ]).status).toBe(1);
  });
});
