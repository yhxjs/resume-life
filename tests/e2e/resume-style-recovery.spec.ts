import { mockApi } from "./synthetic-api";
import { expect, test } from "@playwright/test";

test("损坏排版可显式修复，保存成功后移除完整性警告", async ({ page }) => {
  const api = await mockApi(page);
  const data = Object.assign(api.resume(), { warnings: ["排版数据损坏：当前仅显示默认样式预览"] });
  const resume = Object.assign(data.resume, { styleCorrupted: true });
  api.beforePatch = async (body) => {
    if (Object.hasOwn(body, "styleOverrides")) {
      resume.styleCorrupted = false;
      data.warnings = [];
    }
  };
  await page.goto("/resumes/9001");
  await expect(page.getByText(/排版数据损坏/)).toBeVisible();
  await page.getByRole("button", { name: "使用模板默认排版修复" }).click();
  await expect.poll(() => api.writes.some((body) => Object.hasOwn(body, "styleOverrides") && body.styleOverrides === null)).toBe(true);
  await expect(page.getByText(/排版数据损坏/)).toBeHidden();
  await expect(page.getByRole("button", { name: "使用模板默认排版修复" })).toBeHidden();
});

test("两个真实标签页排版冲突时保留本页设置，数据库保留已保存字号", async ({ page, context, request }) => {
  const created = await request.post("/api/resumes", { data: { title: "排版并发回归" } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const other = await context.newPage();
  try {
    for (const tab of [page, other]) {
      await tab.goto(`/resumes/${id}`);
      await tab.getByRole("button", { name: /排版微调/ }).click();
      await expect(tab.getByRole("slider", { name: "正文字号", exact: true })).toBeVisible();
    }
    const saved = page.waitForResponse((response) => response.url().endsWith(`/api/resumes/${id}`) && response.request().method() === "PATCH");
    await page.getByRole("slider", { name: "正文字号", exact: true }).fill("14");
    expect((await saved).status()).toBe(200);
    const conflict = other.waitForResponse((response) => response.url().endsWith(`/api/resumes/${id}`) && response.request().method() === "PATCH");
    const margin = other.getByRole("slider", { name: "页面边距 (上下左右)", exact: true });
    await margin.fill("20");
    expect((await conflict).status()).toBe(409);
    await expect(other.getByRole("dialog", { name: "排版微调保存失败" })).toBeVisible();
    await expect(margin).toHaveValue("20");
    const data = await (await request.get(`/api/resumes/${id}`)).json();
    expect(data.resume.style_overrides).toEqual({ baseSize: 14 });
  } finally {
    await other.close();
    expect((await request.delete(`/api/resumes/${id}`)).ok()).toBe(true);
  }
});
