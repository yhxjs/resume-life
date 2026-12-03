import { chromium, expect, test, type Page, type Worker } from "@playwright/test";
import path from "node:path";
import { createServer } from "node:http";
import { publishResume } from "./resume-version-helpers";
import { exportEncryptedBackup, postEncryptedBackup } from "./backup-helpers";

const base = "http://127.0.0.1:3319";
const jd = "开发招聘系统\n维护申请表单";
const longWorkDescription = Array.from({ length: 24 }, (_, index) => `第 ${index + 1} 项工作内容，维护招聘表单并核对简历字段。`).join("\n");
function sample(role: string) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${role}</title>
  <script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", title: role, hiringOrganization: { name: "示例公司" } })}</script>
  <h1>${role}</h1><pre>${jd}</pre>
  <form><fieldset><legend>基本信息</legend><label>姓名<input id="name"></label><label>手机<input id="phone" readonly></label>
  <label>邮箱<input type="email" value="already@example.test"></label><label>居住地<input id="city"></label>
  <label>期望工作地点<input id="desired"></label><label>验证码<input id="code"></label><input type="hidden" id="hidden"></fieldset>
  <fieldset><legend>教育经历</legend><label>学校名称<input id="school"></label><label>专业<input id="major"></label>
  <label>学历<select><option value="">请选择</option><option>博士</option></select></label></fieldset>
  <fieldset><legend>工作经历</legend><label>公司名称<input id="employer"></label><label>开始时间<input type="month" id="start"></label>
  <label>工作描述<textarea id="duties"></textarea></label></fieldset>
  <fieldset><legend>项目经历</legend><label>项目名称<input id="project"></label><label>项目描述<textarea id="description"></textarea></label></fieldset>
  <label>企业自定义问题<textarea id="custom"></textarea></label><button>提交申请</button></form>
  <iframe src="http://localhost:3319/embedded-apply" title="企业独立网申"></iframe></html>`;
}

// Playwright cannot operate Chrome's native context menu. Dispatch its registered
// handler in the actual MV3 worker, keeping the browser selection and frame real.
async function invoke(worker: Worker, page: Page, save: boolean | "job") {
  const url = page.url();
  await worker.evaluate(async ({ url, save }) => {
    const api = globalThis as unknown as {
      chrome: {
        tabs: { query: (q: object) => Promise<{ id: number; url: string }[]> };
        contextMenus: { onClicked: { hasListener: (listener: (info: object, tab: object) => Promise<void>) => boolean } };
      };
      onContextMenuClick: (info: object, tab: object) => Promise<void>;
    };
    const target = (await api.chrome.tabs.query({})).find(tab => tab.url === url)!;
    if (!api.chrome.contextMenus.onClicked.hasListener(api.onContextMenuClick)) throw new Error("右键菜单事件未注册");
    await api.onContextMenuClick({ menuItemId: save === "job" ? "save-job" : save ? "save-jd" : "open-resume-assistant",
      selectionText: save ? "原生菜单简写" : undefined, frameId: 0, pageUrl: url }, target);
  }, { url, save });
}
async function selectJD(page: Page) {
  await page.locator("pre").evaluate(el => { const range = document.createRange(); range.selectNodeContents(el);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); });
}

for (const crossStep of [false, true]) test(`切换看板后同编号版本不能认领原填写，撤销并重填后才可提交，跨步骤 ${crossStep}`, async () => {
  const submissions: string[] = [];
  const server = createServer((req, res) => {
    const name = req.headers.host?.startsWith("localhost:") ? "Bob" : "Alice";
    res.setHeader("X-Resume-Life-Workspace-Binding", (name === "Alice" ? "a" : "b").repeat(64));
    res.setHeader("X-Resume-Life-Data-Generation", name);
    const url = new URL(req.url!, "http://localhost");
    let data;
    if (url.pathname === "/api/resumes") data = [{ id: 1, title: "简历-" + name, versions: [{ id: 11, version: 1, name: "V1" }, { id: 12, version: 2, name: "V2" }] }];
    else if (url.pathname === "/api/resumes/1") data = { groups: [{ id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: name }] }] };
    else if (url.pathname === "/api/applications") data = { application: { id: 9 } };
    else if (url.pathname === "/api/applications/9") {
      if (req.method === "PATCH") submissions.push(name);
      data = { id: 9, company: "公司-" + name, role: "开发", updated_at: "original", resume_id: 1, resume_version_id: 11,
        stage: submissions.includes(name) ? "applied" : "interested", submitted_at: submissions.includes(name) ? "2026-12-03" : null };
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><main></main><script>' +
        'function render(){document.querySelector("main").innerHTML=location.hash==="#apply"?"<p>确认申请</p>":\'<label>姓名<input id="name"></label>\';' +
        'const input=document.getElementById("name");if(input){input.value=sessionStorage.getItem("name")||"";' +
        'input.addEventListener("input",()=>sessionStorage.setItem("name",input.value));}}' +
        'window.addEventListener("hashchange",render);render();</script>'); return;
    }
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试看板未启动");
  const firstOrigin = "http://127.0.0.1:" + address.port, secondOrigin = "http://localhost:" + address.port;
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    async function changeOrigin(origin: string) {
      await settings.locator("input").fill(origin); await settings.getByRole("button", { name: "保存" }).click();
      await expect.poll(() => worker.evaluate(async () => {
        const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: string) => Promise<{ origin: string }> } } } };
        return (await api.chrome.storage.local.get("origin")).origin;
      })).toBe(origin);
    }
    await changeOrigin(firstOrigin);
    const job = await context.newPage(); await job.goto(firstOrigin + "/job");
    async function reopen(name: string) {
      await invoke(worker, job, false);
      await expect.poll(() => job.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = job.frames().find(frame => frame.url().includes("/panel.html#"))!;
      await expect(panel.locator("#library")).toContainText(name);
      return panel;
    }
    let panel = await reopen("Alice");
    await panel.locator("#fill").click(); await expect(job.locator("#name")).toHaveValue("Alice");
    if (crossStep) { await job.goto(firstOrigin + "/job#apply"); panel = await reopen("Alice"); }
    await changeOrigin(secondOrigin); panel = await reopen("Bob");
    expect(await job.evaluate(() => sessionStorage.getItem("name"))).toBe("Alice");
    await expect(panel.locator("#mark")).toBeDisabled();
    // The worker must reject a direct command as well as disabling the UI.
    const blocked = await panel.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { runtime: { sendMessage: (message: object) => Promise<{ error?: string }> } } };
      return api.chrome.runtime.sendMessage({ type: "panel", ticket: location.hash.slice(1), action: "mark", id: 9, updated: "original", resume: 1, version: 11 });
    });
    expect(blocked.error).toContain("不一致"); expect(submissions).toEqual([]);
    await changeOrigin(firstOrigin); panel = await reopen("Alice"); await expect(panel.locator("#mark")).toBeEnabled();
    await panel.locator("#version").selectOption("12"); await expect(panel.locator("#library")).toContainText("Alice");
    await expect(panel.locator("#mark")).toBeDisabled();
    await panel.locator("#version").selectOption("11"); await expect(panel.locator("#mark")).toBeEnabled();
    if (crossStep) await job.goto(firstOrigin + "/job");
    await changeOrigin(secondOrigin); await job.reload(); panel = await reopen("Bob");
    await expect(job.locator("#name")).toHaveValue("Alice"); await expect(panel.locator("#mark")).toBeDisabled();
    await panel.locator("#undo").click(); await expect(job.locator("#name")).toHaveValue("");
    await panel.locator("#fill").click(); await expect(job.locator("#name")).toHaveValue("Bob");
    await expect(panel.locator("#mark")).toBeEnabled();
    await panel.locator("#mark").click(); await panel.locator("#commit").click();
    await expect(panel.locator("#job")).toContainText("已记录投递"); expect(submissions).toEqual(["Bob"]);
  } finally {
    await context.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("扩展在真实浏览器中完成采集、归档、分段填表、手动复制与确认投递", async ({ request }) => {
  test.setTimeout(100_000);
  const resume = await request.post("/api/resumes", { data: { title: "网页填表示例", modules: {
    basic: { name: "林示例", phone: "12345678901", email: "sample@example.test", location: "深圳" },
    education: [{ id: "school1", school: "示例大学", degree: "本科", field: "计算机", start: "2015-09", end: "2019-06", description: "" }],
    work: ["第一公司", "第二公司"].map((company, i) => ({ id: "w" + i, company, title: "开发", start: "2020.08", end: "至今", description: i === 1 ? longWorkDescription : "工作" + i })),
    projects: [{ id: "p", name: "表单项目", role: "开发", start: "", end: "", descriptionItems: ["第一行", "<strong>第二行</strong>"] }],
  } } });
  expect(resume.status()).toBe(201);
  const { id } = await resume.json();
  const pinned = await publishResume(request, id, "指定投递版本");
  const later = await publishResume(request, id, "后来发布");
  const ext = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true, viewport: { width: 1200, height: 850 },
    args: ["--disable-extensions-except=" + ext, "--load-extension=" + ext] });
  context.setDefaultTimeout(10_000);
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage();
    await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    await context.route("**/sample-vacancy/**", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: sample(new URL(route.request().url()).pathname.endsWith("/2") ? "产品工程师" : "前端工程师") }));
    await context.route("**/embedded-apply", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: '<label>姓名<input id="applicant"></label>' }));
    const job = await context.newPage(); await job.goto(base + "/sample-vacancy/1?job=abc%20def~ghi&utm_source=demo"); await selectJD(job);
    const capture = async (p: Page) => {
      const next = context.waitForEvent("page");
      await invoke(worker, p, true);
      const captured = await next;
      await captured.waitForURL(/\/applications\?jdCapture=|\/login\?next=/);
      return captured;
    };
    const board = await capture(job);
    await expect(board).toHaveURL(/\/login\?next=/);
    await board.getByLabel("用户名").fill("e2e"); await board.getByLabel("密码", { exact: true }).fill("e2e-password-123");
    await board.getByRole("button", { name: "登录", exact: true }).click();
    const dialog = board.getByRole("dialog", { name: "新建求职投递" });
    await expect(dialog.getByLabel("岗位 JD / 职位要求")).toHaveValue(jd);
    const other = await context.newPage(); await other.goto(base + "/sample-vacancy/2"); await selectJD(other);
    const second = await capture(other);
    await expect(second.getByLabel("目标岗位")).toHaveValue("产品工程师");
    await expect(dialog.getByLabel("目标岗位")).toHaveValue("前端工程师");
    await expect(dialog.getByLabel("公司名称")).toHaveValue("示例公司");
    await dialog.getByLabel("关联简历").selectOption(String(id));
    await dialog.getByLabel("已发布版本").selectOption(String(pinned.id));
    await dialog.getByRole("button", { name: "立即创建" }).click();
    await board.getByRole("button", { name: "返回原网页填写" }).click();
    const panelFrame = () => job.frames().find(frame => frame.url().includes("/panel.html#"));
    await expect.poll(() => Boolean(panelFrame())).toBe(true);
    const panel = panelFrame()!;
    await expect(panel.locator("#version")).toHaveValue(String(pinned.id));
    await expect(panel.locator("#fields")).toContainText("选项不匹配");
    await panel.getByLabel("工作经历对应的简历条目").selectOption({ label: "第二公司" });
    const preview = panel.getByRole("tooltip");
    const workValue = panel.locator("#fields .value").filter({ hasText: longWorkDescription });
    await workValue.hover();
    await expect(preview).toBeVisible();
    await expect(panel.locator("#field-preview-text")).toHaveText(longWorkDescription, { useInnerText: true });
    await expect(panel.locator("#field-preview-text")).toHaveCSS("white-space", "pre-wrap");
    expect(await preview.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight && el.scrollHeight > el.clientHeight;
    })).toBe(true);
    await preview.hover(); await job.mouse.wheel(0, 1200);
    await expect.poll(() => preview.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await job.screenshot({ path: test.info().outputPath("resume-field-preview.png") });
    await job.keyboard.press("Escape"); await expect(preview).toBeHidden();
    await workValue.focus(); await expect(preview).toBeVisible();
    await job.keyboard.press("Escape"); await expect(preview).toBeHidden();
    await job.screenshot({ path: test.info().outputPath("resume-panel.png") });
    await panel.getByRole("button", { name: "填入本页" }).click();
    await expect(job.locator("#name")).toHaveValue("林示例"); await expect(job.locator("#school")).toHaveValue("示例大学");
    await expect(job.locator("#employer")).toHaveValue("第二公司"); await expect(job.locator("#start")).toHaveValue("2020-08");
    await expect(job.locator("#duties")).toHaveValue(longWorkDescription);
    await expect(job.locator("#description")).toHaveValue("第一行\n第二行");
    await expect(job.getByLabel("邮箱")).toHaveValue("already@example.test");
    for (const field of ["desired", "code", "phone", "hidden"]) await expect(job.locator("#" + field)).toHaveValue("");
    await job.locator("#custom").focus(); await panel.getByRole("tab", { name: "简历资料" }).click();
    const nameField = panel.locator(".copy-field").filter({ has: panel.getByText("姓名", { exact: true }) });
    await nameField.locator(".value").hover(); await expect(preview).toBeVisible();
    await expect(panel.locator("#field-preview-text")).toHaveText("林示例");
    await nameField.getByRole("button", { name: "复制", exact: true }).click();
    await expect(panel.getByRole("status")).toHaveText("已复制");
    const workEntry = panel.locator("details").filter({ has: panel.locator("summary", { hasText: "第二公司" }) });
    await workEntry.locator("summary").click();
    await workEntry.locator(".value").filter({ hasText: longWorkDescription }).hover();
    await expect(preview).toBeVisible();
    expect(await panel.locator("#field-preview-text").textContent()).toBe(longWorkDescription);
    await preview.hover(); await expect(preview).toBeVisible();
    await job.bringToFront(); await job.locator("h1").hover();
    await expect(preview).toBeHidden();
    const entry = panel.locator("details").filter({ has: panel.locator("summary", { hasText: "表单项目" }) });
    await entry.locator("summary").click(); const description = entry.locator(".copy-field").filter({ hasText: "第一行" });
    await description.getByRole("button", { name: "填到当前框" }).click();
    await expect(job.locator("#custom")).toHaveValue("第一行\n第二行");
    await entry.getByRole("button", { name: "复制整条" }).click();
    await expect(panel.getByRole("status")).toHaveText("已复制");
    await panel.getByRole("tab", { name: "填写网页" }).click();
    const embeddedTab = context.waitForEvent("page"); await panel.getByRole("button", { name: /打开嵌入页/ }).click();
    const standalone = await embeddedTab; await standalone.waitForURL("**/embedded-apply"); await invoke(worker, standalone, false);
    await expect.poll(() => standalone.frames().find(f => f.url().includes("/panel.html#"))?.url()).toBeTruthy();
    const embedded = standalone.frames().find(f => f.url().includes("/panel.html#"))!;
    await expect(embedded.locator("#version")).toHaveValue(String(pinned.id));
    await embedded.locator("#version").selectOption(String(later.id));
    await embedded.getByRole("button", { name: "填入本页" }).click(); await expect(standalone.locator("input")).toHaveValue("林示例");
    await panel.locator("#mark").click(); await panel.locator("#commit").click();
    await expect(panel.getByRole("status")).toContainText("与所选发布版不一致");
    await panel.locator("#scan").click(); await expect(panel.locator("#mark")).toBeDisabled();
    await embedded.locator("#undo").click(); await expect(standalone.locator("input")).toHaveValue("");
    await embedded.locator("#version").selectOption(String(pinned.id)); await embedded.locator("#fill").click();
    await expect(standalone.locator("input")).toHaveValue("林示例"); await panel.locator("#scan").click();
    await job.bringToFront();
    await panel.getByRole("button", { name: "在看板标记已投递" }).click(); await expect(panel.locator("#confirm-text")).toContainText("指定投递版本");
    await panel.getByRole("button", { name: "确认标记已投递" }).click();
    await expect(panel.locator("#job")).toContainText("已记录投递");
    const { application } = await (await request.get("/api/applications", { params: { sourceUrl: job.url() } })).json();
    const snapshot = await (await request.get("/api/applications/" + application.id + "/versions")).json();
    expect(snapshot.submitted.jd).toBe(jd); expect(snapshot.submitted.resume.id).toBe(id);
    const stored = await (await request.get("/api/applications/" + application.id)).json();
    expect(stored.resume_version_id).toBe(pinned.id); expect(stored.source_url).toBe(base + "/sample-vacancy/1?job=abc+def%7Eghi");
    await job.evaluate(() => history.replaceState(null, "", "/sample-vacancy/1?job=abc%20def~ghi"));
    await selectJD(job); const duplicate = await capture(job);
    await duplicate.route(`**/api/applications/${application.id}`, async route => {
      const response = await route.fetch();
      const existing = await response.json();
      await route.fulfill({ response, json: { ...existing, source_url: base + "/sample-vacancy/1?job=abc%20def~ghi" } });
    });
    await duplicate.getByRole("button", { name: "打开已有投递" }).click();
    await expect(duplicate.getByRole("dialog", { name: "编辑求职投递卡片" })).toBeVisible();
    const host = job.locator("[data-resume-life-assistant]");
    const before = (await host.boundingBox())!;
    await job.mouse.move(before.x + 70, before.y + 18); await job.mouse.down(); await job.mouse.move(380, 100, { steps: 8 }); await job.mouse.up();
    const after = (await host.boundingBox())!; expect(after.x).toBeLessThan(before.x - 50);
    await job.mouse.click(after.x + after.width - 20, after.y + 18); await expect(host).toHaveCount(0);
    await invoke(worker, job, false); await expect(host).toHaveCount(1);
    await invoke(worker, other, false);
    await expect.poll(() => Boolean(other.frames().find(f => f.url().includes("/panel.html#")))).toBe(true);
    const independent = other.frames().find(f => f.url().includes("/panel.html#"))!;
    await independent.locator("#resume").selectOption(String(id)); await independent.locator("#version").selectOption("");
    await independent.getByRole("button", { name: "填入本页" }).click(); await expect(other.locator("#name")).toHaveValue("林示例");
    await other.evaluate(() => history.pushState(null, "", "/sample-vacancy/3"));
    await independent.getByRole("button", { name: "重新识别" }).click();
    await expect(independent.getByRole("status")).toContainText("网页地址已变化");
  } finally { await context.close(); }
});

for (const [layout, experienceCount] of [["同一分区", 1], ["同一分区", 2], ["独立分区", 1], ["独立分区", 2]] as const) {
  const separateSections = layout === "独立分区";
  test(`${layout}的重复经历字段逐项选择，简历有 ${experienceCount} 段经历`, async ({ request }) => {
    const work = Array.from({ length: experienceCount }, (_, index) => ({
      id: `work-${index}`, company: `公司${index + 1}`, title: `职位${index + 1}`,
      start: "2020-01", end: "2021-01", description: "工作描述",
    }));
    const created = await request.post("/api/resumes", { data: { title: "重复字段回归", modules: { work } } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    await publishResume(request, id);
    const extension = path.resolve("chrome-extension");
    const context = await chromium.launchPersistentContext("", {
      channel: "chromium", headless: true, viewport: { width: 1200, height: 850 },
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
    });
    try {
      await context.addCookies((await request.storageState()).cookies);
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
      const settings = await context.newPage();
      await settings.goto(new URL("options.html", worker.url()).href);
      await settings.locator("input").fill(base);
      await settings.getByRole("button", { name: "保存" }).click();
      await expect(settings.locator("output")).toHaveText("已保存");
      const job = await context.newPage();
      await job.route("**/repeated-experience", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><section><h2>工作经历</h2>
          <div><label>公司名称<input id="company1"></label><label>职位<input id="title1"></label></div>
          ${separateSections ? "</section><section><h2>工作经历</h2>" : ""}
          <div><label>公司名称<input id="company2"></label><label>职位<input id="title2"></label></div>
          </section></html>`,
      }));
      await job.goto(base + "/repeated-experience");
      await invoke(worker, job, false);
      await expect.poll(() => job.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = job.frames().find(frame => frame.url().includes("/panel.html#"))!;
      await expect(panel.locator(`#resume option[value="${id}"]`)).toHaveCount(1);
      await panel.locator("#resume").selectOption(String(id));
      const companies = panel.getByLabel(separateSections ? "工作经历对应的简历条目" : "工作经历 · 公司名称对应的简历条目");
      const roles = panel.getByLabel("工作经历 · 职位对应的简历条目");
      await expect(companies).toHaveCount(2);
      await expect(roles).toHaveCount(separateSections ? 0 : 2);
      await expect(panel.locator('#fields input:checked')).toHaveCount(0);
      await expect(panel.locator("#fill")).toBeDisabled();

      await companies.nth(0).selectOption({ label: work[0]!.company });
      if (!separateSections) await roles.nth(0).selectOption({ label: work[0]!.company });
      await panel.locator("#fill").click();
      await expect(panel.getByRole("status")).toHaveText("已填入 2 项");
      await expect(job.locator("#company1")).toHaveValue(work[0]!.company);
      await expect(job.locator("#title1")).toHaveValue(work[0]!.title);
      await expect(job.locator("#company2")).toHaveValue("");
      await expect(job.locator("#title2")).toHaveValue("");
      await expect(panel.locator("#fill")).toBeDisabled();

      const second = work.at(-1)!;
      await companies.nth(1).selectOption({ label: second.company });
      if (!separateSections) await roles.nth(1).selectOption({ label: second.company });
      await panel.locator("#fill").click();
      await expect(job.locator("#company2")).toHaveValue(second.company);
      await expect(job.locator("#title2")).toHaveValue(second.title);
      await expect(job.locator("#company1")).toHaveValue(work[0]!.company);
      await expect(job.locator("#title1")).toHaveValue(work[0]!.title);
    } finally { await context.close(); }
  });
}

test("删除关联投递后重开浮窗仍能填表，并可重新关联同一职位", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "删除投递回归", modules: { basic: { name: "林示例" } } } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const version = await publishResume(request, id);
  const source_url = base + "/deleted-application";
  const input = { company: "旧投递公司", role: "开发", source_url, resume_id: id, resume_version_id: version.id };
  const saved = await request.post("/api/applications", { data: input });
  expect(saved.status()).toBe(201);
  const application = await saved.json();
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage();
    await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base);
    await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    const job = await context.newPage();
    await job.route("**/deleted-application", route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: '<!doctype html><label>姓名<input id="name"></label>',
    }));
    await job.goto(source_url);
    async function reopen() {
      const previous = job.frames().find(frame => frame.url().includes("/panel.html#"))?.url();
      await invoke(worker, job, false);
      const current = () => job.frames().find(frame => frame.url().includes("/panel.html#") && frame.url() !== previous);
      await expect.poll(() => current()?.url()).toBeTruthy();
      return current()!;
    }
    let panel = await reopen();
    await expect(panel.locator("#job")).toContainText("旧投递公司");
    expect((await request.delete("/api/applications/" + application.id)).status()).toBe(200);
    panel = await reopen();
    await expect(panel.locator(`#resume option[value="${id}"]`)).toHaveCount(1);
    await panel.locator("#resume").selectOption(String(id));
    await expect(panel.locator("#application")).toBeHidden();
    await panel.getByRole("button", { name: "填入本页" }).click();
    await expect(job.locator("#name")).toHaveValue("林示例");
    const replacement = await request.post("/api/applications", { data: { ...input, company: "新投递公司" } });
    expect(replacement.status()).toBe(201);
    panel = await reopen();
    await expect(panel.locator("#job")).toContainText("新投递公司");
  } finally { await context.close(); }
});

test("自定义校验随输入更新，原生约束和拒绝后的网页状态仍一致", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "网页校验回归", modules: {
    basic: { name: "林示例", phone: "12345678901", email: "sample@example.test" }, summary: { text: "表单开发经验" },
  } } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  await publishResume(request, id);
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage();
    await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base);
    await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    const job = await context.newPage();
    await job.route("**/custom-validity", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
        <label>姓名<input id="name" required></label><label>手机<input id="phone" pattern="[0-9]{3}"></label>
        <label>邮箱<input id="email" type="email"></label><label>自我评价<textarea id="summary"></textarea></label></html>`,
    }));
    await job.goto(base + "/custom-validity");
    await job.evaluate(() => {
      const name = document.querySelector<HTMLInputElement>("#name")!;
      const phone = document.querySelector<HTMLInputElement>("#phone")!;
      const email = document.querySelector<HTMLInputElement>("#email")!;
      const summary = document.querySelector<HTMLTextAreaElement>("#summary")!;
      for (const field of [name, phone, email, summary]) field.setCustomValidity("请填写内容");
      name.oninput = () => name.setCustomValidity(name.value ? "" : "请填写姓名");
      summary.onchange = () => summary.setCustomValidity(summary.value ? "" : "请填写自我评价");
      phone.oninput = () => { phone.dataset.inputReceived = "true"; phone.setCustomValidity(""); };
      email.onchange = () => {
        email.dataset.observed = email.value;
        email.setCustomValidity(email.value ? "暂不接受此邮箱" : "请填写邮箱");
      };
    });
    await invoke(worker, job, false);
    await expect.poll(() => job.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
    const panel = job.frames().find(frame => frame.url().includes("/panel.html#"))!;
    await expect(panel.locator(`#resume option[value="${id}"]`)).toHaveCount(1);
    await panel.locator("#resume").selectOption(String(id));
    await panel.getByRole("button", { name: "填入本页" }).click();
    await expect(panel.getByRole("status")).toHaveText("已填入 2 项；手机 · 网页校验未通过，邮箱 · 网页校验未通过");
    await expect(job.locator("#name")).toHaveValue("林示例");
    await expect(job.locator("#summary")).toHaveValue("表单开发经验");
    await expect(job.locator("#phone")).toHaveValue("");
    expect(await job.locator("#phone").getAttribute("data-input-received")).toBeNull();
    await expect(job.locator("#email")).toHaveValue("");
    await expect(job.locator("#email")).toHaveAttribute("data-observed", "");
  } finally { await context.close(); }
});

test("完整职位采集、映射恢复、版本纠错、附件下载与跨步骤申请", async ({ request }) => {
  test.setTimeout(120_000);
  const created = await request.post("/api/resumes", { data: { title: "增强功能简历", modules: {
    basic: { name: "林示例", birthday: "1998-02-03", gender: "女", email: "sample@example.test" },
    summary: { text: "优化应用启动速度，耗时降低 30%。" },
  } } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const first = await publishResume(request, id, "第一版"), second = await publishResume(request, id, "第二版");
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true, acceptDownloads: true,
    viewport: { width: 1280, height: 1000 }, args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  context.setDefaultTimeout(10_000);
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    const metadata = { "@type": "JobPosting", title: "测试工程师", hiringOrganization: { name: "示例企业" }, description: "<p>负责应用开发</p><p>要求 TypeScript</p>",
      baseSalary: { currency: "CNY", value: { minValue: 20000, maxValue: 30000, unitText: "MONTH" } }, jobLocation: { address: { addressLocality: "深圳" } } };
    await context.route("**/enhanced-job/*", route => route.fulfill({ contentType: "text/html; charset=utf-8",
      body: '<!doctype html><script type="application/ld+json">' + JSON.stringify(metadata) + '</script><label>应聘者称呼<input id="nickname"></label><label>姓名<input id="name"></label><label>出生日期<input type="date" id="birthday"></label><label>性别<select id="gender"><option value="">请选择</option><option>女</option></select></label><label>邮箱<input id="email"></label>' }));
    const job = await context.newPage(); await job.goto(base + "/enhanced-job/start");
    const captured = context.waitForEvent("page"); await invoke(worker, job, "job"); const board = await captured;
    const dialog = board.getByRole("dialog", { name: "新建求职投递" });
    await expect(dialog.getByLabel("目标岗位")).toHaveValue("测试工程师");
    await expect(dialog.getByLabel("岗位 JD / 职位要求")).toHaveValue("负责应用开发\n要求 TypeScript");
    await expect(dialog.getByLabel("薪资范围 / 待遇待遇期望")).toHaveValue(/20000.*30000/);
    await expect(dialog.getByLabel("投递备注 / 面试要点手记")).toHaveValue("工作地点：深圳");
    await dialog.getByLabel("关联简历").selectOption(String(id)); await dialog.getByLabel("已发布版本").selectOption(String(first.id));
    await dialog.getByRole("button", { name: "立即创建" }).click(); await board.getByRole("button", { name: "返回原网页填写" }).click();
    const frame = () => job.frames().find(f => f.url().includes("/panel.html#"));
    await expect.poll(() => Boolean(frame())).toBe(true); let panel = frame()!;
    await expect(panel.locator("#fill")).toBeEnabled();
    await panel.getByRole("checkbox", { name: "姓名", exact: true }).uncheck(); await panel.locator("#scan").click();
    await expect(panel.getByRole("checkbox", { name: "姓名", exact: true })).not.toBeChecked();
    const nickname = panel.locator(".field").filter({ has: panel.getByText("应聘者称呼", { exact: true }) });
    await nickname.locator("summary").click(); await nickname.getByRole("combobox").selectOption({ label: "基本信息 · 姓名" });
    await panel.locator("#fill").click(); await expect(job.locator("#nickname")).toHaveValue("林示例");
    await expect(job.locator("#birthday")).toHaveValue("1998-02-03"); await expect(job.locator("#gender")).toHaveValue("女");
    await expect(job.locator("#name")).toHaveValue("");
    await panel.locator("#version").selectOption(String(second.id)); await expect(panel.locator("#mark")).toBeDisabled();
    await expect(panel.locator("#provenance")).toContainText("不一致");
    await panel.locator("#undo").click(); await expect(job.locator("#nickname")).toHaveValue("");
    await panel.locator("#fill").click(); await expect(panel.locator("#provenance")).toContainText("第二版");
    await job.reload(); await invoke(worker, job, false); await expect.poll(() => Boolean(frame())).toBe(true); panel = frame()!;
    await expect(panel.locator("#version")).toHaveValue(String(second.id));
    await expect(panel.getByRole("checkbox", { name: "姓名", exact: true })).not.toBeChecked();
    await panel.locator("#fill").click(); await expect(job.locator("#nickname")).toHaveValue("林示例");
    await panel.locator("#analysis-load").click(); await expect(panel.locator("#analysis-content")).toContainText("暂无与当前 JD");
    const prepPage = context.waitForEvent("page"); await panel.locator("#preparation").click(); const preparation = await prepPage;
    await expect(preparation).toHaveURL(/\/applications\/\d+\/prepare\?mcpWorkspaceBinding=[a-f0-9]{64}$/);
    await expect(preparation.getByText("投递准备 · 把这次机会的资料与下一步行动放在一起。", { exact: false })).toBeVisible();
    await panel.locator("#docx").click();
    await expect(panel.locator("#export-review")).toContainText("耗时降低 30%");
    await expect(panel.locator("#export-confirm")).toBeDisabled();
    await panel.locator("#version").selectOption(String(first.id)); await expect(panel.locator("#export-review")).toBeHidden();
    await panel.locator("#version").selectOption(String(second.id)); await panel.locator("#docx").click();
    await panel.locator("#export-review").getByRole("checkbox", { name: /已核实数字：.*30%/ }).check();
    const download = board.waitForEvent("download"); await panel.locator("#export-confirm").click();
    const file = await download; expect(file.suggestedFilename()).toContain("第二版.docx"); expect(await file.failure()).toBeNull();
    await job.goto(base + "/enhanced-job/next"); await invoke(worker, job, false);
    await expect.poll(() => Boolean(frame())).toBe(true); panel = frame()!;
    await expect(panel.locator("#continue")).toBeVisible(); await panel.locator("#continue").click();
    await expect(panel.locator("#version")).toHaveValue(String(second.id)); await expect(panel.locator("#job")).toContainText("示例企业");
    await panel.locator("#version").selectOption(String(first.id)); await expect(panel.locator("#mark")).toBeDisabled();
    await panel.locator("#version").selectOption(String(second.id)); await expect(panel.locator("#mark")).toBeEnabled();
    await panel.locator("#mark").click(); await panel.locator("#commit").click(); await expect(panel.locator("#job")).toContainText("已记录投递");
    await job.screenshot({ path: test.info().outputPath("enhanced-extension.png") });
    const backup = await exportEncryptedBackup(request); expect(backup.response.status()).toBe(200);
    expect((await postEncryptedBackup(request, "/api/backup/restore", backup.bytes, { preserveAiConfig: true })).status()).toBe(200);
    const staleEntry = context.waitForEvent("page"); await panel.locator("#preparation").click();
    const stalePreparation = await staleEntry;
    await expect(stalePreparation.getByRole("main").getByRole("alert")).toContainText("工作区已切换或数据已恢复");
    await expect(stalePreparation.getByRole("button", { name: "生成简历诊断" })).toHaveCount(0);
  } finally { await context.close(); }
});

test("跨步骤返回可逐页撤销，全部撤销后可更换发布版确认投递", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "跨步骤纠错", modules: {
    basic: { name: "林示例", email: "sample@example.test" },
  } } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const first = await publishResume(request, id, "第一版"), second = await publishResume(request, id, "第二版");
  const saved = await request.post("/api/applications", { data: {
    company: "纠错公司", role: "开发", source_url: base + "/undo-steps/one", resume_id: id, resume_version_id: first.id,
  } });
  expect(saved.status()).toBe(201);
  const application = await saved.json();
  const unrelated = await request.post("/api/applications", { data: {
    company: "其他公司", role: "开发", source_url: base + "/undo-steps/unrelated", resume_id: id, resume_version_id: second.id,
  } });
  expect(unrelated.status()).toBe(201);
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    await context.route("**/undo-steps/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body:
      `<label>${route.request().url().endsWith("/one") ? "姓名" : "邮箱"}<input id="value"></label>
      <script>const input=document.getElementById("value");input.value=sessionStorage.getItem(location.pathname)||"";
      input.addEventListener("input",()=>sessionStorage.setItem(location.pathname,input.value));</script>` }));
    const job = await context.newPage();
    async function open(continueApplication = false, company = "纠错公司") {
      await invoke(worker, job, false);
      await expect.poll(() => job.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = job.frames().find(frame => frame.url().includes("/panel.html#"))!;
      if (continueApplication) {
        await panel.locator("#continue").click();
        await expect(panel.locator("#continue")).toBeHidden();
      }
      await expect(panel.locator("#job")).toContainText(company);
      return panel;
    }
    await job.goto(base + "/undo-steps/one"); let panel = await open();
    await panel.locator("#fill").click(); await expect(job.locator("input")).toHaveValue("林示例");
    await job.goto(base + "/undo-steps/unrelated"); panel = await open(false, "其他公司");
    await expect(panel.locator("#version")).toHaveValue(String(second.id));
    await panel.locator("#fill").click(); await expect(job.locator("input")).toHaveValue("sample@example.test");
    await expect(panel.locator("#mark")).toBeEnabled();
    await panel.locator("#continue").click(); await expect(panel.locator("#status")).toContainText("本页已关联其他职位");
    await job.goBack(); panel = await open();
    await expect(panel.locator("#version")).toHaveValue(String(first.id));
    await expect(panel.locator("#mark")).toBeEnabled();
    await job.goto(base + "/undo-steps/two"); panel = await open(true);
    await panel.locator("#fill").click(); await expect(job.locator("input")).toHaveValue("sample@example.test");
    await job.goBack(); panel = await open(true);
    await expect(job.locator("input")).toHaveValue("林示例");
    await expect(panel.locator("#undo")).toBeEnabled();
    await panel.locator("#undo").click(); await expect(job.locator("input")).toHaveValue("");
    await panel.locator("#version").selectOption(String(second.id));
    await expect(panel.locator("#mark")).toBeDisabled();
    await job.goForward(); panel = await open(true);
    await expect(job.locator("input")).toHaveValue("sample@example.test");
    await panel.locator("#undo").click(); await expect(job.locator("input")).toHaveValue("");
    await panel.locator("#version").selectOption(String(second.id));
    await expect(panel.locator("#mark")).toBeEnabled();
    await panel.locator("#fill").click(); await expect(job.locator("input")).toHaveValue("sample@example.test");
    await job.goBack(); panel = await open(true);
    await expect(job.locator("input")).toHaveValue("");
    await expect(panel.locator("#undo")).toBeDisabled();
    await expect(panel.locator("#version")).toHaveValue(String(second.id));
    await panel.locator("#fill").click(); await expect(job.locator("input")).toHaveValue("林示例");
    await panel.locator("#mark").click(); await panel.locator("#commit").click();
    await expect(panel.locator("#job")).toContainText("已记录投递");
    const stored = await (await request.get("/api/applications/" + application.id)).json();
    expect(stored.resume_version_id).toBe(second.id);
  } finally { await context.close(); }
});

for (const navigation of ["reload", "next"] as const) {
  test(`填写中途 ${navigation} 后保留来源，撤销后才允许更换版本`, async ({ request }) => {
    const created = await request.post("/api/resumes", { data: { title: "填写中断回归", modules: {
      basic: { name: "中断前姓名" }, education: [{ school: "示例大学", degree: "本科" }],
    } } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const first = await publishResume(request, id, "中断前版本"), second = await publishResume(request, id, "其他版本");
    const startUrl = base + "/interrupted-fill/" + navigation + "/start";
    const saved = await request.post("/api/applications", { data: {
      company: "中断回归公司", role: "开发", source_url: startUrl, resume_id: id, resume_version_id: first.id,
    } });
    expect(saved.status()).toBe(201);
    const application = await saved.json();
    const extension = path.resolve("chrome-extension");
    const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
      args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
    try {
      await context.addCookies((await request.storageState()).cookies);
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
      const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
      await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
      await expect(settings.locator("output")).toHaveText("已保存");
      await context.route("**/interrupted-fill/**", route => route.fulfill({ contentType: "text/html; charset=utf-8", body:
        '<label>姓名<input id="name"></label><label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>' +
        '<script>const input=document.getElementById("name");input.value=sessionStorage.getItem(location.pathname)||"";' +
        'input.addEventListener("input",()=>sessionStorage.setItem(location.pathname,input.value));' +
        'document.querySelector("[role=combobox]").onclick=e=>e.currentTarget.dataset.opened="true";</script>' }));
      const job = await context.newPage(); await job.goto(startUrl);
      async function open(continueApplication = false) {
        await invoke(worker, job, false);
        await expect.poll(() => job.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
        const panel = job.frames().find(frame => frame.url().includes("/panel.html#"))!;
        if (continueApplication) {
          await panel.locator("#continue").click();
          await expect(panel.locator("#job")).toContainText("中断回归公司");
        }
        await expect(panel.locator("#library")).toContainText("中断前姓名");
        return panel;
      }
      let panel = await open();
      await panel.locator("#fill").click();
      await job.locator("[data-opened=true]").waitFor();
      await expect(job.locator("#name")).toHaveValue("中断前姓名");
      if (navigation === "reload") await job.reload();
      else await job.goto(startUrl + "/next");
      panel = await open(navigation === "next");
      await panel.locator("#version").selectOption(String(second.id));
      await expect(panel.locator("#mark")).toBeDisabled();
      await expect(panel.locator("#provenance")).toContainText("中断前版本");
      const blocked = await panel.evaluate(async ({ id, updated, version }) => {
        const api = globalThis as unknown as { chrome: { runtime: { sendMessage: (message: object) => Promise<{ error?: string }> } } };
        return api.chrome.runtime.sendMessage({ type: "panel", ticket: location.hash.slice(1), action: "mark",
          id, updated, resume: Number((document.querySelector("#resume") as HTMLSelectElement).value), version });
      }, { id: application.id, updated: application.updated_at, version: second.id });
      expect(blocked.error).toContain("与所选发布版不一致");
      if (navigation === "next") { await job.goBack(); panel = await open(); }
      await panel.locator("#undo").click();
      await expect(job.locator("#name")).toHaveValue("");
      await panel.locator("#version").selectOption(String(second.id));
      await expect(panel.locator("#mark")).toBeEnabled();
      expect((await (await request.get("/api/applications/" + application.id)).json()).resume_version_id).toBe(first.id);
    } finally { await context.close(); }
  });
}

test("右键采集失败在网页显示原因，重试成功清除旧提示", async () => {
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    const job = await context.newPage();
    await job.route("**/capture-failure", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<h1>职位列表</h1>" }));
    await job.goto(base + "/capture-failure");
    const count = context.pages().length;
    await invoke(worker, job, "job");
    const alert = job.getByRole("alert");
    await expect(alert).toContainText("未找到明确的职位正文");
    await expect(alert).toContainText("保存 JD");
    await expect(alert).toBeInViewport();
    expect(context.pages()).toHaveLength(count);
    await invoke(worker, job, "job"); await expect(alert).toHaveCount(1);
    await alert.getByRole("button", { name: "关闭提示" }).click(); await expect(alert).toHaveCount(0);
    await invoke(worker, job, "job"); await expect(alert).toBeVisible();
    await job.screenshot({ path: test.info().outputPath("capture-error.png") });
    await job.evaluate(() => {
      const description = document.createElement("div"); description.id = "job-description";
      description.textContent = "维护招聘系统"; document.body.append(description);
    });
    const board = context.waitForEvent("page"); await invoke(worker, job, "job"); await board;
    await expect(alert).toHaveCount(0);
  } finally { await context.close(); }
});

test("网页禁止读取时显示独立错误页，提示可关闭", async () => {
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const job = await context.newPage(); await job.goto("chrome://version/"); await job.bringToFront();
    // Restricted tab URLs are hidden without the tabs permission; its active tab ID remains available.
    const [errorPage] = await Promise.all([context.waitForEvent("page"), worker.evaluate(async () => {
      const api = globalThis as unknown as {
        chrome: { tabs: { query: (q: object) => Promise<{ id: number }[]> } };
        onContextMenuClick: (info: object, tab: object) => Promise<void>;
      };
      const [tab] = await api.chrome.tabs.query({ active: true, lastFocusedWindow: true });
      await api.onContextMenuClick({ menuItemId: "save-job", pageUrl: "chrome://version/" }, tab!);
    })]);
    await expect(errorPage).toHaveURL(/\/error\.html\?message=/);
    await expect(errorPage.getByRole("alert")).toContainText("请在网页中选择职位描述");
    const closed = errorPage.waitForEvent("close"); await errorPage.getByRole("button", { name: "关闭提示" }).click(); await closed;
  } finally { await context.close(); }
});

test("助手内采集失败在按钮旁保留提示，重新识别不覆盖且允许重试", async ({ request }) => {
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    const job = await context.newPage();
    await job.route("**/panel-capture-failure", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<label>姓名<input></label>" }));
    await job.goto(base + "/panel-capture-failure"); await invoke(worker, job, false);
    await expect.poll(() => job.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
    const panel = job.frames().find(frame => frame.url().includes("/panel.html#"))!;
    await panel.locator("#capture").click();
    await expect(panel.getByRole("alert")).toContainText("未找到明确的职位正文");
    await expect(panel.getByRole("alert")).toBeInViewport();
    await panel.locator("#scan").click();
    await expect(panel.getByRole("alert")).toContainText("未找到明确的职位正文");
    await expect(panel.locator("#capture")).toBeEnabled();
    await job.screenshot({ path: test.info().outputPath("panel-capture-error.png") });
    await job.evaluate(() => {
      const description = document.createElement("div"); description.id = "job-description";
      description.textContent = "维护招聘系统"; document.body.append(description);
    });
    const board = context.waitForEvent("page"); await panel.locator("#capture").click(); const captured = await board;
    await expect(captured.getByLabel("岗位 JD / 职位要求")).toHaveValue("维护招聘系统");
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(panel.locator("#capture-status")).toHaveText("已打开看板，请核对职位信息后保存。");
    await expect(panel.locator("#capture")).toBeEnabled();
  } finally { await context.close(); }
});

test("原生侧栏从浮窗打开并绑定目标标签，切换标签不会误填", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "侧栏简历", modules: { basic: { name: "侧栏用户" } } } });
  const { id } = await created.json(); await publishResume(request, id);
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await context.route("**/sidebar-job*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: '<label>姓名<input id="name"></label>' }));
    const job = await context.newPage(); await job.goto(base + "/sidebar-job"); await invoke(worker, job, false);
    await expect.poll(() => job.frames().find(f => f.url().includes("/panel.html#"))?.url()).toBeTruthy();
    const floating = job.frames().find(f => f.url().includes("/panel.html#"))!;
    await floating.locator("#resume").selectOption(String(id));
    await job.bringToFront(); await floating.locator("#side-open").click();
    // Chrome exposes its native side panel as an "other" CDP target, not a Playwright Page.
    const cdp = await context.newCDPSession(job);
    const sideTarget = async () => (await cdp.send("Target.getTargets")).targetInfos.find(target => target.url.includes("panel.html?tabId="));
    await expect.poll(async () => (await sideTarget())?.url).toBeTruthy();
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: (await sideTarget())!.targetId, flatten: false });
    let commandId = 0;
    async function sideEvaluate(expression: string): Promise<unknown> {
      const id = ++commandId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cdp.off("Target.receivedMessageFromTarget", receive); reject(new Error("侧栏响应超时")); }, 5000);
        function receive(event: { sessionId: string; message: string }) {
          if (event.sessionId !== sessionId) return;
          const reply = JSON.parse(event.message);
          if (reply.id !== id) return;
          clearTimeout(timer); cdp.off("Target.receivedMessageFromTarget", receive);
          if (reply.error || reply.result?.exceptionDetails) reject(new Error(JSON.stringify(reply)));
          else resolve(reply.result.result.value);
        }
        cdp.on("Target.receivedMessageFromTarget", receive);
        void cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }) }).catch(reject);
      });
    }
    await expect.poll(() => sideEvaluate('document.querySelector("#resume").value')).toBe(String(id));
    await expect.poll(() => sideEvaluate('document.querySelector("#fill").disabled')).toBe(false);
    await sideEvaluate('document.querySelector("#fill").click()'); await expect(job.locator("#name")).toHaveValue("侧栏用户");
    const next = await context.newPage(); await next.goto(base + "/sidebar-job-next"); await next.bringToFront();
    await sideEvaluate('document.querySelector("#scan").click()');
    await expect.poll(() => sideEvaluate('document.querySelector("#status").textContent')).toContain("上一网页");
    await expect(next.locator("#name")).toHaveValue("");
    await settings.locator('select[name="mode"]').selectOption("side"); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
  } finally { await context.close(); }
});
