import { randomUUID } from "node:crypto";
import { expect, test, type Locator } from "@playwright/test";
import { gate, mockApi } from "./synthetic-api";

async function chooseModern(page: import("@playwright/test").Page) {
  const trigger = page.getByRole("button", { name: /模板/ });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "选择简历模板" });
  await dialog.getByRole("button").filter({ hasText: "现代简约" }).first().click();
  await dialog.getByRole("button", { name: "完成" }).click();
  return trigger;
}

async function openWorkspaceLinkInNewTab(link: Locator, apiPath: string) {
  const href = await link.getAttribute("href");
  if (!href) throw new Error("工作区链接缺少 href");
  const tab = await link.page().context().newPage();
  const [response] = await Promise.all([
    tab.waitForResponse(response => new URL(response.url()).pathname === apiPath && response.request().method() === "GET"),
    tab.goto(href),
  ]);
  return { tab, response };
}

test("目录导出 Markdown 与打印新标签使用同一工作区", async ({ page, request }) => {
  const title = `目录工作区导出-${randomUUID()}.md`;
  const created = await request.post("/api/resumes", {
    data: { title, modules: { summary: { text: "设计仓库调度流程并维护数据质量报告。" } } },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const detailPath = `/api/resumes/${id}`;
  const header = "x-resume-life-workspace-binding";
  try {
    const listing = page.waitForResponse(response => new URL(response.url()).pathname === "/api/resumes");
    await page.goto("/resumes");
    const binding = (await listing).headers()[header];
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    const card = page.getByRole("article", { name: title, exact: true });
    const [markdown, download] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === `${detailPath}/export`),
      page.waitForEvent("download"),
      card.getByRole("button", { name: "导出 MD" }).click(),
    ]);
    expect(markdown.status()).toBe(200);
    expect(markdown.request().headers()[header]).toBe(binding);
    expect(download.suggestedFilename()).toBe(title);
    const [popup, detail] = await Promise.all([
      page.waitForEvent("popup"),
      page.context().waitForEvent("response", {
        predicate: response => new URL(response.url()).pathname === detailPath && response.request().method() === "GET",
      }),
      card.getByRole("link", { name: "导出 PDF" }).click(),
    ]);
    expect(new URL(popup.url()).searchParams.get("mcpWorkspaceBinding")).toBe(binding);
    expect(detail.status()).toBe(200);
    expect(detail.request().headers()[header]).toBe(binding);
    await expect(popup.getByRole("button", { name: /直接下载 PDF/ })).toBeVisible();
    const editorUrl = `/resumes/${id}?mcpWorkspaceBinding=${binding}`;
    await expect(popup.getByRole("link", { name: /返回编辑/ })).toHaveAttribute("href", editorUrl);
    await popup.close();
    const editorLink = card.getByRole("link", { name: title, exact: true });
    await expect(editorLink).toHaveAttribute("href", editorUrl);
    const { tab: editor, response: editorDetail } = await openWorkspaceLinkInNewTab(editorLink, detailPath);
    expect(editorDetail.status()).toBe(200);
    expect(editorDetail.request().headers()[header]).toBe(binding);
    const { tab: versions, response: versionList } = await openWorkspaceLinkInNewTab(
      editor.getByRole("link", { name: "查看版本树" }), `${detailPath}/versions`,
    );
    expect(versionList.status()).toBe(200);
    expect(versionList.request().headers()[header]).toBe(binding);
    await expect(versions.getByRole("link", { name: /返回简历草稿/ })).toHaveAttribute("href", editorUrl);
    await versions.close();
    await editor.close();
  } finally {
    expect((await request.delete(detailPath)).ok()).toBe(true);
  }
});

test("真实打印页模板切换携带加载世代并持久保存", async ({ page, request }) => {
  const created = await request.post("/api/resumes", { data: { title: "E2E 打印模板世代" } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  try {
    const loaded = await (await request.get(`/api/resumes/${id}`)).json();
    await page.goto(`/resumes/${id}/print`);
    const saving = page.waitForResponse((response) =>
      response.url().endsWith(`/api/resumes/${id}`) && response.request().method() === "PATCH");
    await chooseModern(page);
    const saved = await saving;
    expect(saved.request().postDataJSON()).toEqual({ template: "modern", dataGeneration: loaded.resume.dataGeneration });
    expect(saved.status()).toBe(200);
    expect((await (await request.get(`/api/resumes/${id}`)).json()).resume.template).toBe("modern");
  } finally {
    expect((await request.delete(`/api/resumes/${id}`)).ok()).toBe(true);
  }
});

test("模板保存完成后才请求 PDF，并使用已保存的模板", async ({ page }) => {
  const controls = await mockApi(page);
  const pending = gate();
  let exports = 0;
  let exportedTemplate = "";
  controls.beforePatch = async (body) => {
    if (body.template) await pending.promise;
  };
  await page.route("**/api/resumes/9001/export/pdf", async (route) => {
    exports += 1;
    exportedTemplate = controls.resume().resume.template;
    await route.fulfill({ contentType: "application/pdf", body: "%PDF-1.4\n" });
  });

  try {
    await page.goto("/resumes/9001/print");
    await chooseModern(page);
    await expect.poll(() => controls.writes.length).toBe(1);
    await page.getByRole("button", { name: /直接下载 PDF/ }).click();
    await page.getByRole("dialog", { name: "导出前检查" }).getByRole("button", { name: "继续导出" }).click();
    await expect(page.getByRole("button", { name: /正在生成 PDF/ })).toBeVisible();
    const overlay = page.getByRole("status").filter({ hasText: "正在编译渲染高保真 PDF" });
    await expect(overlay).toHaveCSS("position", "fixed");
    expect(await overlay.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return rect.x === 0 && rect.y === 0 && rect.width === innerWidth && rect.height === innerHeight;
    })).toBe(true);
    expect(exports).toBe(0);
    pending.release();
    await expect.poll(() => exports).toBe(1);
    expect(exportedTemplate).toBe("modern");
  } finally {
    pending.release();
  }
});

test("模板保存失败时恢复预览、提示错误且不导出错版 PDF", async ({ page }) => {
  const controls = await mockApi(page);
  const pending = gate();
  controls.failSaves = true;
  controls.beforePatch = async (body) => {
    if (body.template) await pending.promise;
  };
  let exports = 0;
  await page.route("**/api/resumes/9001/export/pdf", async (route) => {
    exports += 1;
    await route.fulfill({ contentType: "application/pdf", body: "%PDF-1.4\n" });
  });

  try {
    await page.goto("/resumes/9001/print");
    const trigger = await chooseModern(page);
    await expect.poll(() => controls.writes.length).toBe(1);
    await page.getByRole("button", { name: /直接下载 PDF/ }).click();
    await page.getByRole("dialog", { name: "导出前检查" }).getByRole("button", { name: "继续导出" }).click();
    pending.release();
    await expect(page.getByRole("dialog", { name: "导出前检查" }).getByRole("alert").filter({ hasText: "合成保存失败" })).toBeVisible();
    await expect(trigger).toContainText("经典单栏");
    expect(exports).toBe(0);
  } finally {
    pending.release();
  }
});
