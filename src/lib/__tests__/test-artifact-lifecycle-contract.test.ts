import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { cleanupPreviousPlaywrightResults } from "../../../tests/support/test-artifacts";

it("清理旧 Playwright 结果不影响相邻文件，重复清理也安全", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-artifact-test-"));
  try {
    const results = path.join(root, "test-results");
    const sibling = path.join(root, "keep.txt");
    fs.mkdirSync(results);
    fs.writeFileSync(path.join(results, "stale-trace.zip"), "stale");
    fs.writeFileSync(sibling, "keep");

    cleanupPreviousPlaywrightResults(root);
    expect(fs.existsSync(results)).toBe(false);
    expect(fs.readFileSync(sibling, "utf8")).toBe("keep");
    expect(() => cleanupPreviousPlaywrightResults(root)).not.toThrow();
  } finally {
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("resume-life-artifact-test-")) {
      throw new Error("Unsafe test cleanup path");
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
