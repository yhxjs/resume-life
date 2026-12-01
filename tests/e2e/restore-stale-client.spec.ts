import { expect, test } from "@playwright/test";
import { exportEncryptedBackup, postEncryptedBackup } from "./backup-helpers";
import { WORKSPACE_BINDING_CONFLICT_CODE, WORKSPACE_BINDING_CONFLICT_MESSAGE } from "../../src/lib/data-generation-contract";

test("简历目录遇到工作区冲突可整页重新打开当前目录", async ({ page, request }) => {
  const { response, bytes } = await exportEncryptedBackup(request);
  expect(response.status()).toBe(200);
  await page.route("**/api/resumes", async route => {
    const restored = await postEncryptedBackup(request, "/api/backup/restore", bytes, { preserveAiConfig: true });
    expect(restored.status()).toBe(200);
    await route.continue();
  }, { times: 1 });
  const firstRead = page.waitForResponse(res => new URL(res.url()).pathname === "/api/resumes");
  await page.goto("/resumes");
  expect((await firstRead).status()).toBe(409);
  const recovery = page.getByRole("link", { name: "重新打开简历目录" });
  await expect(recovery).toHaveAttribute("href", "/resumes");
  await expect(page.getByRole("link", { name: "返回任务列表" })).toHaveCount(0);
  const nextDocument = page.waitForRequest(req => req.isNavigationRequest() && new URL(req.url()).pathname === "/resumes");
  const nextRead = page.waitForResponse(res => new URL(res.url()).pathname === "/api/resumes");
  await recovery.click();
  await nextDocument;
  expect((await nextRead).status()).toBe(200);
  await expect(recovery).toHaveCount(0);
});

test("真实恢复后旧页面删除被拒绝，整页刷新后可操作", async ({ page, request }) => {
  const name = `E2E旧页面世代-${Date.now()}`;
  const created = await request.post("/api/projects", { data: { name } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await page.goto("/knowledge");
  const card = () => page.locator("div.group").filter({ has: page.getByRole("link", { name, exact: true }) });
  await expect(card().getByRole("button", { name: "删除档案" })).toBeVisible();
  const oldGeneration = await page.locator('meta[name="resume-life-data-generation"]').getAttribute("content");
  expect(oldGeneration).toBeTruthy();
  const deleteGenerations: (string | undefined)[] = [];
  page.on("request", (incoming) => {
    if (incoming.method() === "DELETE" && new URL(incoming.url()).pathname === `/api/projects/${id}`) {
      deleteGenerations.push(incoming.headers()["x-resume-life-data-generation"]);
    }
  });
  const { response, bytes } = await exportEncryptedBackup(request);
  expect(response.status()).toBe(200);
  const otherPage = await page.context().newPage();
  try {
    await otherPage.goto("/settings");
    expect((await postEncryptedBackup(otherPage.request, "/api/backup/restore", bytes, { preserveAiConfig: true })).status()).toBe(200);
    const deletion = page.waitForResponse((res) => res.url().endsWith(`/api/projects/${id}`) && res.request().method() === "DELETE");
    await card().getByRole("button", { name: "删除档案" }).click();
    await page.getByRole("dialog", { name: "删除项目" }).getByRole("button", { name: "删除", exact: true }).click();
    const rejected = await deletion;
    expect(rejected.status()).toBe(409);
    expect(rejected.request().headers()["x-resume-life-data-generation"]).toBe(oldGeneration);
    expect(await rejected.json()).toMatchObject({ code: WORKSPACE_BINDING_CONFLICT_CODE });
    await expect(page.getByRole("main").getByRole("alert")).toContainText(WORKSPACE_BINDING_CONFLICT_MESSAGE);
    await expect(card().getByRole("button", { name: "删除档案" })).toBeEnabled();
    expect(deleteGenerations).toEqual([oldGeneration]);
    expect((await request.get(`/api/projects/${id}`)).status()).toBe(200);
    await page.reload();
    const newGeneration = await page.locator('meta[name="resume-life-data-generation"]').getAttribute("content");
    expect(newGeneration).toBeTruthy();
    expect(newGeneration).not.toBe(oldGeneration);
    await card().getByRole("button", { name: "删除档案" }).click();
    const accepted = page.waitForResponse((res) => res.url().endsWith(`/api/projects/${id}`) && res.request().method() === "DELETE");
    await page.getByRole("dialog", { name: "删除项目" }).getByRole("button", { name: "删除", exact: true }).click();
    expect((await accepted).status()).toBe(200);
    await expect(card()).toHaveCount(0);
    expect(deleteGenerations).toEqual([oldGeneration, newGeneration]);
    expect((await request.get(`/api/projects/${id}`)).status()).toBe(404);
  } finally {
    await otherPage.close();
    await request.delete(`/api/projects/${id}`);
  }
});
