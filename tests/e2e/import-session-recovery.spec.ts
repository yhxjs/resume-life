import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { DATA_GENERATION_META, WORKSPACE_BINDING_HEADER } from "../../src/lib/data-generation-contract";
import { MODULE_KEYS, normalizeContent } from "../../src/lib/modules";
import { importStorageKey } from "./import-storage";
import { getWorkspaceBinding } from "./workspace-binding";
import { exportEncryptedBackup, postEncryptedBackup } from "./backup-helpers";

test("恢复备份后在原标签页只读找回旧工作区导入稿和编辑稿", async ({ page, request }) => {
  const binding = await getWorkspaceBinding(request);
  await page.goto("/resumes/import");
  await page.getByLabel("简历原文", { exact: true }).fill("尚未提交的导入原文");
  const editKey = `resume-life:draft:v2:${binding}:7`;
  const importKey = await importStorageKey(request);
  await page.evaluate(key => sessionStorage.setItem(key, JSON.stringify({ title: "未同步的编辑标题" })), editKey);
  await expect.poll(() => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? "null")?.editor.text, importKey)).toBe("尚未提交的导入原文");
  const requests: string[] = [];
  page.on("request", req => {
    if (/^\/api\/(resumes|import)/.test(new URL(req.url()).pathname) && !["HEAD", "GET"].includes(req.method())) requests.push(req.method());
  });
  const backup = await exportEncryptedBackup(request);
  expect(backup.response.status()).toBe(200);
  expect((await postEncryptedBackup(request, "/api/backup/restore", backup.bytes, { preserveAiConfig: true })).status()).toBe(200);
  expect(await getWorkspaceBinding(request)).not.toBe(binding);
  await page.reload();
  await expect(page.getByLabel("简历原文", { exact: true })).toHaveValue("");
  await page.getByRole("link", { name: "查看暂存草稿" }).click();
  await page.getByRole("button", { name: "查看暂存草稿" }).click();
  await page.getByRole("button", { name: `工作区 ${binding.slice(0, 8)} · 导入暂存` }).click();
  const original = page.getByRole("textbox", { name: "导入原文", exact: true });
  await expect(original).toHaveValue("尚未提交的导入原文");
  await expect(original).not.toBeEditable();
  await page.getByRole("button", { name: `工作区 ${binding.slice(0, 8)} · 简历 #7 编辑草稿` }).click();
  const edited = page.getByRole("textbox", { name: "编辑草稿", exact: true });
  expect(JSON.parse(await edited.inputValue())).toEqual({ title: "未同步的编辑标题" });
  await expect(edited).not.toBeEditable();
  expect(requests).toEqual([]);
});

test("从旧版导入暂存取回校对稿并按原编号核对回执", async ({ page, request }) => {
  const binding = await getWorkspaceBinding(request);
  const token = randomUUID();
  const draft = { title: "升级前的校对稿", modules: Object.fromEntries(MODULE_KEYS.map(key => [key, normalizeContent(key, undefined)])) };
  const created = await request.post("/api/resumes", { headers: { "Idempotency-Key": token, [WORKSPACE_BINDING_HEADER]: binding }, data: draft });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  try {
    const writes: string[] = [];
    page.on("request", req => {
      if (new URL(req.url()).pathname.startsWith("/api/resumes") && !["GET", "HEAD"].includes(req.method())) writes.push(req.method());
    });
    await page.goto("/resumes/import");
    const generation = await page.locator(`meta[name="${DATA_GENERATION_META}"]`).getAttribute("content");
    const raw = JSON.stringify({ version: 1, generation, editor: { source: "paste", text: "旧版原稿", recoveredText: null,
      ocrInfo: null, manualDraft: false, draft }, pending: { token, snapshot: draft } });
    const key = "resume-life:resume-import:v1";
    await page.evaluate(({ key, raw }) => sessionStorage.setItem(key, raw), { key, raw });
    await page.reload();
    await expect(page.getByLabel("简历原文", { exact: true })).toHaveValue("");
    await page.getByRole("link", { name: "查看暂存草稿" }).click();
    await page.getByRole("button", { name: "查看暂存草稿" }).click();
    await page.getByRole("button", { name: "旧版导入暂存" }).click();
    await expect(page.getByRole("textbox", { name: "导入原文", exact: true })).toHaveValue("旧版原稿");
    const proofread = page.getByRole("textbox", { name: "导入校对稿", exact: true });
    await expect(proofread).not.toBeEditable();
    expect(JSON.parse(await proofread.inputValue())).toEqual(draft);
    const receiptRead = page.waitForResponse(res => new URL(res.url()).pathname === `/api/resumes/requests/${token}`);
    await page.getByRole("button", { name: "在当前工作区核对原请求" }).click();
    const receipt = await receiptRead;
    expect(receipt.status()).toBe(200);
    expect(receipt.request().method()).toBe("GET");
    expect(await receipt.request().headerValue(WORKSPACE_BINDING_HEADER)).toBe(binding);
    await expect(page.getByRole("status").filter({ hasText: `原请求创建了简历 #${id}` })).toBeVisible();
    expect(await page.evaluate(key => sessionStorage.getItem(key), key)).toBe(raw);
    expect(writes).toEqual([]);
  } finally {
    await request.delete(`/api/resumes/${id}`, { headers: { [WORKSPACE_BINDING_HEADER]: binding } });
  }
});

for (const width of [390, 1280]) {
  test(`导入草稿暂存 ${width}px：刷新保留原文和校对富文本，主动清除不删除存档`, async ({ page, request }, testInfo) => {
    const storageKey = await importStorageKey(request);
    const before = await (await request.get("/api/resumes")).json();
    let parses = 0; let creates = 0;
    const text = String.raw`原文 Array<T> &amp; C:\new\resume
未上线，收益尚未统计。`;
    const edited = "已修改的原文，限定仍然保留。";
    const modules = Object.fromEntries(MODULE_KEYS.map(key => [key, normalizeContent(key, undefined)]));
    await page.route("**/api/import/parse", route => { parses++; return route.fulfill({ json: { title: "原始草稿", modules } }); });
    await page.route("**/api/resumes", route => { if (route.request().method() === "POST") creates++; return route.continue(); });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/resumes/import");
    await page.getByLabel("简历原文", { exact: true }).fill(text);
    await page.reload();
    await expect(page.getByLabel("简历原文", { exact: true })).toHaveValue(text);
    expect(parses).toBe(0); expect(creates).toBe(0);
    await page.getByRole("button", { name: "开始智能解析 →", exact: true }).click();
    const title = page.getByLabel("简历标题", { exact: true });
    await expect(title).toHaveValue("原始草稿");
    await title.fill("  已核对标题 &amp; Array<T>  ");
    const summary = page.getByRole("textbox", { name: "自我评价第 1 行", exact: true });
    await summary.fill(text);
    await summary.press("Control+a");
    await summary.press("Control+b");
    // 实际富文本保存在浏览器编辑事件中，暂存与刷新均不能再次转义。
    const html = await summary.innerHTML();
    expect(html).toMatch(/<(b|strong)>/);
    const savedSummary = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).editor.draft.modules.summary, storageKey);
    expect(savedSummary.descriptionItems).toEqual([html]);
    await page.reload();
    await expect(title).toHaveValue("  已核对标题 &amp; Array<T>  ");
    await expect(summary).toHaveText(text, { useInnerText: true });
    // 渲染器会把浏览器生成的 div 行转换为 br；核对已存富文本本身不变及可见换行/加粗仍在。
    expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!).editor.draft.modules.summary, storageKey)).toEqual(savedSummary);
    await expect(summary.locator("b,strong").first()).toBeVisible();
    await expect(page.getByLabel("导入原文", { exact: true })).toHaveText(text);
    expect(parses).toBe(1); expect(creates).toBe(0);
    await page.getByRole("button", { name: "返回重新解析", exact: true }).click();
    const recovered = page.getByLabel("已保留的原文，可直接修改", { exact: true });
    await recovered.fill(edited);
    await page.reload();
    await expect(recovered).toHaveValue(edited);
    await recovered.fill("");
    await page.reload();
    await expect(recovered).toHaveValue("");
    await expect(page.getByRole("button", { name: "开始智能解析 →", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "清除导入暂存", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "清除导入暂存", exact: true });
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    expect(await page.evaluate(key => sessionStorage.getItem(key), storageKey)).not.toBeNull();
    await expect(recovered).toHaveValue("");
    await recovered.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`import-restored-${width}.png`) });
    await page.getByRole("button", { name: "清除导入暂存", exact: true }).click();
    await dialog.getByRole("button", { name: "清除暂存", exact: true }).click();
    await expect(page.getByLabel("简历原文", { exact: true })).toHaveValue("");
    await expect(recovered).toHaveCount(0);
    expect(await page.evaluate(key => sessionStorage.getItem(key), storageKey)).toBeNull();
    await page.reload();
    await expect(page.getByLabel("简历原文", { exact: true })).toHaveValue("");
    expect(parses).toBe(1); expect(creates).toBe(0);
    expect(await (await request.get("/api/resumes")).json()).toEqual(before);
  });

  test(`坏导入暂存 ${width}px：保留原始数据，读取存档后显式确认才重新开始`, async ({ page, request }, testInfo) => {
    const storageKey = await importStorageKey(request);
    const before = await (await request.get("/api/resumes")).json();
    let creates = 0; let parses = 0;
    await page.route("**/api/import/parse", route => { parses++; return route.abort(); });
    await page.route("**/api/resumes", route => { if (route.request().method() === "POST") creates++; return route.continue(); });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/resumes/import");
    const raw = '{损坏的 JSON Array<T> &amp; C:\\new\\resume，末尾原文保留';
    await page.evaluate(({ key, raw }) => sessionStorage.setItem(key, raw), { key: storageKey, raw });
    await page.reload();
    const recovery = page.getByRole("region", { name: "导入结果核对" });
    await expect(recovery).toContainText("恢复信息读取失败");
    await expect(page.getByLabel("简历原文", { exact: true })).toBeDisabled();
    await recovery.getByText("查看原始恢复数据", { exact: true }).click();
    await expect(page.getByLabel("原始导入恢复数据", { exact: true })).toHaveValue(raw);
    const allow = recovery.getByRole("button", { name: "已核对，允许再次创建", exact: true });
    await expect(allow).toBeDisabled();
    await recovery.getByRole("button", { name: "重新读取导入结果", exact: true }).click();
    await expect(allow).toBeEnabled();
    await allow.click();
    const dialog = page.getByRole("dialog", { name: "允许再次创建简历", exact: true });
    await expect(dialog).toContainText("清除本页损坏的恢复信息");
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    expect(await page.evaluate(key => sessionStorage.getItem(key), storageKey)).toBe(raw);
    await recovery.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`import-corrupt-session-${width}.png`) });
    await allow.click();
    await dialog.getByRole("button", { name: "允许再次创建", exact: true }).click();
    await expect(page.getByLabel("简历原文", { exact: true })).toBeEnabled();
    expect(creates).toBe(0); expect(parses).toBe(0);
    expect(await (await request.get("/api/resumes")).json()).toEqual(before);
    await page.reload();
    await expect(recovery).toHaveCount(0);
  });
}
