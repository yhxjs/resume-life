import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("Git 忽略本地私有数据和检查产物，保留公开源码与配置示例", () => {
  const privatePaths = [
    "public/uploads/example.png",
    "data/resume-life.db",
    ".env.local",
    ".impeccable/screenshot.png",
    ".claude/draft.md",
    "server.log",
    "chi_sim.traineddata",
    ".test-artifacts/report.json",
    ".codex-example-results/preview.png",
    "audit-report-example.html",
    "test-results/trace.zip",
  ];
  const publicPaths = ["README.md", ".env.example", "src/lib/__tests__/fixtures/single-paragraph.docx"];
  const ignored = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], {
    cwd: process.cwd(),
    input: [...privatePaths, ...publicPaths].join("\n") + "\n",
    encoding: "utf8",
    windowsHide: true,
  }).trim().split(/\r?\n/u);

  expect(ignored.sort()).toEqual(privatePaths.sort());
});
