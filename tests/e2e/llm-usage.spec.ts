import { expect, test } from "@playwright/test";
import { mockApi } from "./synthetic-api";

const SUMMARY = {
  calls: 42, failed: 2, cancelled: 1,
  inputTokens: 128400, outputTokens: 36200, cachedTokens: 60800,
  usageReportedCalls: 40, cacheReportedCalls: 38,
};

const LOGS = {
  items: [
    {
      id: 2, createdAt: "2026-09-19T06:02:11.412Z", feature: "简历润色",
      entityType: "resume", entityId: 12, entityLabel: "前端开发工程师",
      model: "deepseek-chat", status: "ok", errorCode: "", attempts: 0, durationMs: 3120,
      inputTokens: 1240, outputTokens: 380, cachedTokens: null,
    },
    {
      id: 1, createdAt: "2026-09-19T06:00:00.000Z", feature: "黑话解码",
      entityType: "jargon_decoding", entityId: 9, entityLabel: "",
      model: "deepseek-chat", status: "cancelled", errorCode: "cancelled", attempts: 0, durationMs: 900,
      inputTokens: null, outputTokens: null, cachedTokens: null,
    },
  ],
  nextCursor: null,
};

async function mockUsage(page: import("@playwright/test").Page, summary = SUMMARY) {
  const seen: string[] = [];
  // 复用公共夹具处理设置页的诊断等请求，未列出的 API 仍不会落到真实服务。
  await mockApi(page);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/settings/llm-usage") {
      seen.push(url.toString());
      await route.fulfill({ json: summary });
      return;
    }
    if (path === "/api/settings/llm-logs") {
      seen.push(url.toString());
      await route.fulfill({ json: LOGS });
      return;
    }
    if (path === "/api/settings") {
      await route.fulfill({
        json: {
          base_url: "", api_key: "", api_format: "openai_chat",
          model_parse: "", model_summary: "", model_question: "", model_evaluate: "",
        },
      });
      return;
    }
    await route.fallback();
  });
  return seen;
}

test("看板渲染四张卡片与日志表", async ({ page }) => {
  await mockUsage(page);
  await page.goto("/settings/usage");

  await expect(page.locator("span").filter({ hasText: /^调用次数$/ })).toBeVisible();
  await expect(page.getByText("42", { exact: true })).toBeVisible();
  await expect(page.getByText("失败 3（中断 1）")).toBeVisible();
  await expect(page.getByText("128,400")).toBeVisible();
  await expect(page.getByText("47.4%")).toBeVisible();

  await expect(page.getByRole("cell", { name: "简历润色" })).toBeVisible();
  await expect(page.getByText("简历 #12 前端开发工程师")).toBeVisible();
  await expect(page.getByText("黑话解码 #9", { exact: true })).toBeVisible();
  await expect(page.getByText("已中断")).toBeVisible();
});

test("缓存未上报时显示 — 而不是 0%", async ({ page }) => {
  await mockUsage(page, { ...SUMMARY, cacheReportedCalls: 0, cachedTokens: 0 });
  await page.goto("/settings/usage");

  await expect(page.getByText("上游未返回缓存数据")).toBeVisible();
  await expect(page.getByText("0.0%")).toHaveCount(0);
});

test("切换时间档位重新请求，且「全部」不带时间参数", async ({ page }) => {
  const seen = await mockUsage(page);
  await page.goto("/settings/usage");
  await expect(page.getByRole("button", { name: "本月" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => seen.some((url) => url.includes("from="))).toBe(true);

  seen.length = 0;
  await page.getByRole("button", { name: "全部" }).click();
  await expect.poll(() => seen.length).toBeGreaterThan(0);
  expect(seen.every((url) => !url.includes("from=") && !url.includes("to="))).toBe(true);
});

test("设置页入口卡片显示本月调用次数并可跳转到用量统计", async ({ page }) => {
  await mockUsage(page);
  await page.goto("/settings");
  const entry = page.getByRole("link", { name: /用量统计/ });
  await expect(entry).toContainText("本月调用 42 次");
  await entry.click();
  await expect(page).toHaveURL(/\/settings\/usage$/);
});

test.describe("用量统计时区", () => {
  test.use({ timezoneId: "Asia/Shanghai" });

  test("浏览器时区随用量请求发送，单日和七天趋势日期正确", async ({ page }) => {
    await page.clock.install({ time: new Date("2026-10-18T02:00:00.000Z") });
    await page.goto("/settings/usage");
    const weekResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/settings/llm-usage" && url.searchParams.get("from") === "2026-10-11T16:00:00.000Z";
    });
    await page.getByRole("button", { name: "近 7 天", exact: true }).click();
    const response = await weekResponse;
    expect(response.status()).toBe(200);
    expect(new URL(response.url()).searchParams.get("timeZone")).toBe("Asia/Shanghai");
    const week = await response.json();
    expect(week.daily.map((row: { date: string }) => row.date)).toEqual([
      "2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16", "2026-10-17", "2026-10-18",
    ]);
    await page.getByRole("button", { name: "自定义", exact: true }).click();
    await page.getByLabel("起始日期").fill("2026-10-18");
    const dayResponse = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/settings/llm-usage"
      && new URL(res.url()).searchParams.get("from") === "2026-10-17T16:00:00.000Z");
    await page.getByLabel("结束日期").fill("2026-10-18");
    const day = await (await dayResponse).json();
    expect(day.daily).toHaveLength(1);
    expect(day.daily[0].date).toBe("2026-10-18");
  });
});
