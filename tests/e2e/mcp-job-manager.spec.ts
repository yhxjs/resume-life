import { test, expect, type Request } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { readContext, waitForJob } from "../../examples/mcp/helpers.mjs";
import * as z from "zod/v4";
import { exportEncryptedBackup, postEncryptedBackup, rewriteEncryptedBackup } from "./backup-helpers";
import { WORKSPACE_BINDING_HEADER } from "../../src/lib/data-generation-contract";

for (const restoreTiming of ["redirect", "document"] as const) {
test(`opens a real export at both widths and rejects a restore during ${restoreTiming}`, async ({ page }, info) => {
  test.setTimeout(60_000);
  const runKey = `e2e-manager-${restoreTiming}-${randomUUID()}`;
  const report = await (await page.request.get("/api/settings/mcp")).json();
  expect(path.dirname(report.dataDirectory)).toBe(os.tmpdir());
  expect(path.basename(report.dataDirectory)).toMatch(/^resume-life-e2e-/);
  const generated = await (await page.request.post("/api/settings/mcp", { data: { preset: "collaboration", format: "json" } })).json();
  const config = JSON.parse(generated.text).mcpServers["resume-life"];
  expect(path.resolve(config.env.RESUME_LIFE_DATA_DIR)).toBe(path.resolve(report.dataDirectory));
  const client = new Client({ name: "job-manager-e2e", version: "1" });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
    return z.object({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }).parse(result.structuredContent).data;
  };
  try {
    await client.connect(new StdioClientTransport({ ...config, stderr: "ignore" }));
    const { id } = await call("create_resume_draft", { title: "任务下载验收", idempotencyKey: `${runKey}-resume` });
    const source = { resumeId: id };
    const basis = await readContext(call, "get_resume_draft_context", source);
    const edit = { ...source, expectedRevision: basis.revision, modules: [
      { key: "basic", type: "basic", label: "基本信息", content: { name: "Local Agent", phone: "13800138000", email: "local@example.com", location: "Test City", birthday: "", links: "" } },
      { key: "summary", type: "summary", label: "简介", content: { text: "本地任务下载端到端验收" } },
    ] };
    const checked = await readContext(call, "preview_resume_draft_edit", edit, true);
    await call("save_resume_draft_edit", { ...edit, previewToken: checked.previewToken, idempotencyKey: `${runKey}-save` });
    const context = await readContext(call, "get_resume_export_context", { source });
    const job = await call("start_mcp_job", { operation: "export_resume", arguments: { source, expectedRevision: context.revision, format: "markdown", idempotencyKey: `${runKey}-download` } });
    const done = await waitForJob(call, job.jobId);
    expect(done.job.status).toBe("succeeded");
    const panel = page.getByRole("region", { name: "本地 Agent 任务与缓存" });
    if (restoreTiming === "document") {
      await page.route("**/api/settings", route => route.fulfill({
        status: 500, json: { error: "未配置 RESUME_LIFE_SETTINGS_KEY" },
      }));
      await page.goto("/settings?view=mcp-jobs");
      await expect(page.getByText(/加载设置失败：未配置 RESUME_LIFE_SETTINGS_KEY/)).toBeVisible();
      await expect(panel.getByRole("button", { name: "收起任务管理" })).toBeInViewport();
      await page.unroute("**/api/settings");
    } else {
      await page.goto("/settings");
      await panel.getByRole("button", { name: "打开任务管理" }).click();
    }
    await panel.getByLabel("筛选任务状态").selectOption("succeeded");
    await panel.getByRole("button", { name: "查看任务详情" }).first().click();
    await expect(panel.getByText(`任务编号：${job.jobId}`)).toBeVisible();
    const formalLink = panel.getByRole("link", { name: `查看简历 #${id}` });
    await expect(formalLink).toHaveAttribute("href", /\/api\/settings\/mcp\/manage\?view=record&/);
    const formalTarget = new URL((await formalLink.getAttribute("href"))!, page.url());
    expect(formalTarget.searchParams.get("target")).toBe(`/resumes/${id}`);
    expect(formalTarget.searchParams.get("record")).toBe(`resume:${id}`);
    expect(formalTarget.searchParams.get("jobId")).toBe(job.jobId);
    const downloaded = page.waitForEvent("download");
    await panel.getByRole("link", { name: /^下载 / }).click();
    const file = await downloaded;
    expect(createHash("sha256").update(await readFile((await file.path())!)).digest("hex")).toBe(done.result.sha256);
    const cacheRead = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/settings/mcp/manage" && url.searchParams.get("view") === "cache";
    });
    await panel.getByRole("button", { name: "预览缓存清理" }).click();
    const cache = z.object({ candidates: z.array(z.object({ kind: z.string(), id: z.string(), reason: z.string() })) }).parse(await (await cacheRead).json());
    // Prior restore scenarios can leave invalidated artifacts in the shared test workspace.
    expect(cache.candidates.every(candidate => candidate.reason === "restored")).toBe(true);
    expect(cache.candidates).not.toContainEqual(expect.objectContaining({ kind: "artifact", id: done.result.artifactId }));
    expect(cache.candidates).not.toContainEqual(expect.objectContaining({ kind: "job", id: job.jobId }));
    const cleanup = panel.getByRole("button", { name: "确认清理这批缓存" });
    if (cache.candidates.length === 0) await expect(cleanup).toBeDisabled();
    else await expect(cleanup).toBeEnabled();
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 860 });
      await expect(panel.getByRole("link", { name: /^下载 / })).toBeVisible();
      expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      // Frame the whole panel below the sticky navigation for a component-only screenshot.
      const height = await panel.evaluate(el => Math.ceil(el.getBoundingClientRect().height));
      await page.setViewportSize({ width, height: Math.max(860, height + 112) });
      await panel.evaluate(el => window.scrollTo({ top: window.scrollY + el.getBoundingClientRect().top - 80, behavior: "instant" }));
      await panel.screenshot({ path: info.outputPath(`local-jobs-${width}.png`), animations: "disabled" });
    }
    const binding = z.string().regex(/^[a-f0-9]{64}$/).parse(formalTarget.searchParams.get("binding"));
    const foreignBinding = (binding[0] === "a" ? "b" : "a") + binding.slice(1);
    const foreignKeys = [`resume-life:draft:v2:${foreignBinding}:${id}`, `resume-life:draft:${id}`];
    const endpoint = `/api/resumes/${id}`;
    const { resume } = await (await page.request.get(endpoint)).json();
    expect(resume.titleRevision).toMatch(/^[a-f0-9]{64}$/);
    const foreignTitle = "来自其他工作区的未提交标题";
    await page.evaluate(({ keys, draft }) => {
      for (const key of keys) sessionStorage.setItem(key, JSON.stringify(draft));
    }, { keys: foreignKeys, draft: { title: foreignTitle, baseTitleRevision: resume.titleRevision } });
    const saves: Request[] = [];
    page.on("request", req => {
      if (req.method() === "PATCH" && new URL(req.url()).pathname === endpoint) saves.push(req);
    });
    await formalLink.click();
    await expect(page).toHaveURL(`/resumes/${id}?mcpWorkspaceBinding=${binding}`);
    const editorTitle = page.getByLabel("简历标题", { exact: true });
    await expect(editorTitle).toHaveValue(resume.title);
    const title = "当前工作区内已保存的标题";
    const saved = page.waitForResponse(res => res.request().method() === "PATCH" && new URL(res.url()).pathname === endpoint);
    await editorTitle.fill(title);
    await editorTitle.press("Enter");
    expect((await saved).status()).toBe(200);
    expect((await (await page.request.get(endpoint)).json()).resume.title).toBe(title);
    expect(saves.map(req => req.postDataJSON().title)).toEqual([title]);
    expect(await saves[0]!.headerValue(WORKSPACE_BINDING_HEADER)).toBe(binding);
    expect(await page.evaluate(keys => keys.every(key => sessionStorage.getItem(key) !== null), foreignKeys)).toBe(true);
    const backup = await exportEncryptedBackup(page.request);
    expect(backup.response.status()).toBe(200);
    try {
      const restoredTitle = "恢复后复用编号的另一份简历";
      const replacement = await rewriteEncryptedBackup(backup.bytes, records => {
        const resume = records.find(record => record.kind === "row" && record.table === "resumes" && record.data.id === id);
        if (!resume || resume.kind !== "row") throw new Error("Missing synthetic resume");
        resume.data.title = restoredTitle;
      });
      await page.goto("/settings");
      await panel.getByRole("button", { name: "打开任务管理" }).click();
      await panel.getByRole("button", { name: "查看任务详情" }).first().click();
      const staleLink = panel.getByRole("link", { name: `查看简历 #${id}` });
      await expect(staleLink).toBeVisible();
      // Hold the real redirect after its check succeeds. Playwright routes only
      // the first request in a redirect chain, so intercept the task link itself.
      const recordRedirect = (url: URL) => url.pathname === "/api/settings/mcp/manage" && url.searchParams.get("view") === "record";
      const restoreTarget = restoreTiming === "redirect" ? recordRedirect
        : (url: URL) => url.pathname === `/api/resumes/${id}`;
      await page.route(restoreTarget, async route => {
        if (restoreTiming === "document") {
          // The document and request both carry the original generation and binding.
          expect((await postEncryptedBackup(page.request, "/api/backup/restore", replacement)).status()).toBe(200);
          await route.continue();
          return;
        }
        const response = await route.fetch({ maxRedirects: 0 });
        expect(response.status()).toBe(303);
        expect((await postEncryptedBackup(page.request, "/api/backup/restore", replacement)).status()).toBe(200);
        await route.fulfill({ response });
      });
      const redirected = page.waitForResponse(response => new URL(response.url()).searchParams.get("view") === "record");
      const reads: Request[] = [];
      page.on("request", req => { if (new URL(req.url()).pathname === endpoint) reads.push(req); });
      const staleRead = restoreTiming === "document"
        ? page.waitForResponse(response => new URL(response.url()).pathname === endpoint)
        : undefined;
      await staleLink.click();
      expect((await redirected).status()).toBe(303);
      if (staleRead) expect((await staleRead).status()).toBe(409);
      await expect(page.getByText(/数据已恢复/)).toBeVisible();
      if (restoreTiming === "redirect") expect(reads).toHaveLength(0);
      await expect(editorTitle).toHaveCount(0);
      await expect(page.getByText(restoredTitle)).toHaveCount(0);
      // Keep interception enabled until the redirect has completed. Removing a
      // one-shot handler while Chromium follows the 303 can strand navigation.
      await page.unroute(restoreTarget);
      const recovery = page.getByRole("link", { name: "返回任务列表" });
      await expect(recovery).toHaveAttribute("href", "/settings?view=mcp-jobs");
      // A new document drops the stale task binding while preserving the refusal
      // to load a same-ID record from the restored workspace.
      const settingsRead = page.waitForResponse(response => new URL(response.url()).pathname === "/api/settings");
      const jobsRead = page.waitForResponse(response => new URL(response.url()).pathname === "/api/settings/mcp/manage");
      await recovery.click();
      expect((await settingsRead).status()).toBe(200);
      await expect(page).toHaveURL(/\/settings\?view=mcp-jobs$/);
      expect((await jobsRead).status()).toBe(200);
      await expect(panel.getByRole("button", { name: "收起任务管理" })).toBeInViewport();
      // A saved link followed after restore also remains invalid.
      const rejected = page.waitForResponse(response => new URL(response.url()).searchParams.get("view") === "record");
      await page.goto(formalTarget.toString());
      expect((await rejected).status()).toBe(409);
      await expect(page).toHaveURL(/\/api\/settings\/mcp\/manage\?view=record&/);
      await expect(page.getByText(/数据已恢复/)).toBeVisible();
    } finally {
      expect((await postEncryptedBackup(page.request, "/api/backup/restore", backup.bytes)).status()).toBe(200);
    }
  } finally { await client.close(); }
});
}
