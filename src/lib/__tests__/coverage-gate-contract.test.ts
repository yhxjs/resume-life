import { globSync } from "node:fs";
import { describe, expect, it } from "vitest";
import baseConfig from "../../../vitest.config.mjs";
import shardConfig from "../../../vitest.shard.config.mjs";

function coveredFiles(config: typeof baseConfig): string[] {
  const coverage = config.test?.coverage;
  return globSync(coverage?.include ?? [], { exclude: coverage?.exclude }).sort();
}

describe("覆盖率门禁", () => {
  it.each([
    ["lines", 85],
    ["functions", 78],
    ["branches", 77],
  ] as const)("%s 保持最低门槛 %i%%，允许提高", (metric, minimum) => {
    const value = baseConfig.test?.coverage?.thresholds?.[metric];
    expect(value).toBeGreaterThanOrEqual(minimum);
    expect(value).toBeLessThanOrEqual(100);
  });

  it("统计实际页面与布局，同时排除测试代码", () => {
    const covered = new Set(coveredFiles(baseConfig));
    const pages = globSync(["src/app/**/page.tsx", "src/app/**/layout.tsx"]);
    expect(pages.length).toBeGreaterThan(0);
    expect(pages.filter(file => !covered.has(file))).toEqual([]);
    expect([...covered].filter(file => /(?:__tests__|\.(?:test|spec)\.)/u.test(file))).toEqual([]);
  });

  it("分片保持用例与覆盖范围，仅在合并报告时执行总门槛", () => {
    const testFiles = (config: typeof baseConfig) => globSync(config.test?.include ?? [], {
      exclude: config.test?.exclude,
    }).sort();
    expect(testFiles(shardConfig)).toEqual(testFiles(baseConfig));
    expect(coveredFiles(shardConfig)).toEqual(coveredFiles(baseConfig));
    expect(shardConfig.test?.coverage?.thresholds).toBeUndefined();
    expect(baseConfig.test?.coverage?.thresholds).toBeDefined();
  });
});
