import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { describe, expect, it } from "vitest";

const packageJson = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
) as {
  scripts: { dev: string; start: string; "pretest:coverage"?: string };
};

describe("运行时脚本契约", () => {
  it("覆盖率测试先执行 Node 版本门禁", () => {
    expect(packageJson.scripts["pretest:coverage"]).toBe("node scripts/check-runtime.mjs");
  });

  it.each(["dev", "start"] as const)("%s 服务器只监听约定的本机地址和端口", script => {
    const tokens = packageJson.scripts[script].trim().split(/\s+/u);
    const next = tokens.indexOf("next");
    expect(next).toBeGreaterThanOrEqual(0);
    expect(tokens[next + 1]).toBe(script);
    const { values } = parseArgs({
      args: tokens.slice(next + 2),
      options: { hostname: { type: "string", short: "H" }, port: { type: "string", short: "p" } },
      strict: false,
    });
    expect(values).toMatchObject({ hostname: "127.0.0.1", port: "3714" });
  });
});
