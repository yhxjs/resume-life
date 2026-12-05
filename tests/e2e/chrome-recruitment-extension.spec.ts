import { chromium, expect, test, type Page, type Worker } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createServer } from "node:http";
import { listenForFetch } from "../support/http-server";
import { bossEducationHtml, installBossEducationControls } from "../support/boss-education";
import { bossExperienceHtml, bossIndustryHtml, bossProjectEditHtml, installBossExperienceControls } from "../support/boss-experience";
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
  await page.bringToFront();
  await worker.evaluate(async ({ url, save }) => {
    const api = globalThis as unknown as {
      chrome: {
        tabs: { query: (q: object) => Promise<{ id: number; url: string }[]> };
        contextMenus: { onClicked: { hasListener: (listener: (info: object, tab: object) => Promise<void>) => boolean } };
      };
      onContextMenuClick: (info: object, tab: object) => Promise<void>;
    };
    const target = (await api.chrome.tabs.query({ active: true, lastFocusedWindow: true })).find(tab => tab.url === url)!;
    if (!api.chrome.contextMenus.onClicked.hasListener(api.onContextMenuClick)) throw new Error("右键菜单事件未注册");
    await api.onContextMenuClick({ menuItemId: save === "job" ? "save-job" : save ? "save-jd" : "open-resume-assistant",
      selectionText: save ? "原生菜单简写" : undefined, frameId: 0, pageUrl: url }, target);
  }, { url, save });
}
async function selectJD(page: Page) {
  await page.locator("pre").evaluate(el => { const range = document.createRange(); range.selectNodeContents(el);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); });
}

async function draftRegressionFixture(html: string, versions = [{ id: 11, version: 1, name: "V1" }]) {
  let linked = false;
  const server = createServer((req, res) => {
    res.setHeader("X-Resume-Life-Workspace-Binding", "d".repeat(64));
    res.setHeader("X-Resume-Life-Data-Generation", "draft-regression");
    const url = new URL(req.url!, "http://localhost");
    let data;
    if (url.pathname === "/api/resumes") data = [{ id: 1, title: "草稿回归简历", versions }];
    else if (url.pathname === "/api/resumes/1") data = { groups: [{ id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: "测试姓名" }] }] };
    else if (url.pathname === "/api/applications") data = { application: linked ? { id: 9 } : null };
    else if (url.pathname === "/api/applications/9") data = { id: 9, company: "草稿公司", role: "开发", stage: "interested" };
    else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><meta charset="utf-8"><main style="width:400px">' + html + '</main>'); return;
    }
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data));
  });
  await listenForFetch(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试看板未启动");
  const origin = "http://127.0.0.1:" + address.port, extension = path.resolve("chrome-extension");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-draft-regression-"));
  const launch = () => chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  let context = await launch();
  let worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await worker.evaluate(async origin => {
    const api = globalThis as unknown as { chrome: { storage: { local: { set: (values: object) => Promise<void> } } } };
    await api.chrome.storage.local.set({ origin });
  }, origin);
  return {
    link: (value = true) => { linked = value; },
    open: async (pathname = "/apply") => {
      const page = await context.newPage(); await page.goto(origin + pathname); await invoke(worker, page, false);
      await expect.poll(() => page.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = page.frames().find(frame => frame.url().includes("/panel.html#"))!;
      await expect(panel.locator("#draft-status")).not.toHaveText("正在读取草稿…");
      await panel.locator("#draft-tools summary").click();
      return { page, panel };
    },
    values: () => worker.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: null) => Promise<Record<string, { values?: { value: string }[] }>> } } } };
      return Object.entries(await api.chrome.storage.local.get(null)).filter(([key]) => key.startsWith("draft:"))
        .flatMap(([, draft]) => draft.values?.map(entry => entry.value) || []);
    }),
    stored: () => worker.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: null) => Promise<object> }; session: { get: (key: null) => Promise<object> } } } };
      return JSON.stringify([await api.chrome.storage.local.get(null), await api.chrome.storage.session.get(null)]);
    }),
    restart: async () => {
      await context.close(); context = await launch();
      worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    },
    close: async () => {
      await context.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      const resolved = path.resolve(profile);
      if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("resume-life-draft-regression-")) throw new Error("Unsafe cleanup");
      fs.rmSync(resolved, { recursive: true, force: true });
    },
  };
}

test("同址空标签不能清除已关闭文档的来源，跨重启恢复后显式撤销才能切换版本", async () => {
  const fixture = await draftRegressionFixture('<label>姓名<input id="name"></label>',
    [{ id: 11, version: 1, name: "V1" }, { id: 12, version: 2, name: "V2" }]);
  try {
    fixture.link();
    const empty = await fixture.open(), filled = await fixture.open();
    await filled.panel.locator("#version").selectOption("11");
    await expect(filled.panel.locator("#library")).toContainText("测试姓名");
    await filled.panel.locator("#fill").click(); await expect(filled.page.locator("#name")).toHaveValue("测试姓名");
    await filled.panel.locator("#draft-auto").uncheck(); await filled.panel.locator("#draft-save").click();
    await expect(filled.panel.locator("#status")).toContainText("草稿已保存");
    const next = await fixture.open("/step2");
    await next.panel.locator("#draft-auto").uncheck(); await next.panel.locator("#draft-save").click();
    await expect(next.panel.locator("#status")).toContainText("草稿已保存");
    await filled.page.close(); await next.page.close();
    await empty.panel.locator("#scan").click(); await expect(empty.panel.locator("#status")).toHaveText("已重新识别当前页");
    await fixture.restart();
    const restored = await fixture.open("/step2");
    await restored.panel.locator("#draft-restore").click(); await expect(restored.panel.locator("#status")).toContainText("已恢复");
    await restored.panel.locator("#version").selectOption("12"); await expect(restored.panel.locator("#library")).toContainText("测试姓名");
    await expect(restored.panel.locator("#provenance")).toContainText("V1");
    await expect(restored.panel.locator("#mark")).toBeDisabled();
    const original = await fixture.open();
    await expect(original.panel.locator("#undo")).toBeEnabled();
    await original.panel.locator("#undo").click(); await expect(original.panel.locator("#undo")).toBeDisabled();
    await restored.panel.locator("#scan").click(); await expect(restored.panel.locator("#mark")).toBeEnabled();
    await fixture.restart();
    const checked = await fixture.open("/step2");
    await expect(checked.panel.locator("#provenance")).toBeHidden();
    await expect(checked.panel.locator("#mark")).toBeEnabled();
  } finally { await fixture.close(); }
});

for (const change of ["label", "heading", "password"]) test(`字段变为敏感项后清除旧身份草稿，保留隐藏步骤：${change}`, async () => {
  const fixture = await draftRegressionFixture('<section><h3 id="heading">补充信息</h3><label><span id="caption">附加信息</span><input id="extra"></label></section>' +
    '<label id="other-step">其他步骤<textarea id="other"></textarea></label>');
  try {
    let { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck();
    await page.locator("#extra").fill("需要移除的私密内容"); await page.locator("#other").fill("保留隐藏步骤内容");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 2 项");
    await page.locator("#extra").fill("");
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 2 项");
    await page.evaluate(change => {
      document.getElementById("other-step")!.hidden = true;
      if (change === "label") document.getElementById("caption")!.textContent = "身份证";
      else if (change === "heading") document.getElementById("heading")!.textContent = "证件信息";
      else (document.getElementById("extra") as HTMLInputElement).type = "password";
    }, change);
    // Multiple scans must not forget the earlier identity before the next save.
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toHaveText("已重新识别当前页");
    await panel.locator("#draft-save").click();
    await expect.poll(fixture.values).toEqual(["保留隐藏步骤内容"]);
    expect(await fixture.stored()).not.toContain("需要移除的私密内容");
    await fixture.restart(); ({ page, panel } = await fixture.open());
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复");
    await expect(page.locator("#extra")).toHaveValue("");
    await expect(page.locator("#other")).toHaveValue("保留隐藏步骤内容");
  } finally { await fixture.close(); }
});

test("重复字段消失后手动确认的映射只需保存一次，重启仍可恢复", async () => {
  const fixture = await draftRegressionFixture('<label>自定义姓名<input id="custom"></label>');
  try {
    let { page, panel } = await fixture.open();
    await page.locator("label").evaluate(el => el.after(el.cloneNode(true)));
    await panel.locator("#scan").click(); await expect(panel.locator("#fields summary")).toHaveCount(2);
    await page.locator("label").last().evaluate(el => el.remove());
    await panel.locator("#scan").click(); await expect(panel.locator("#fields summary")).toHaveCount(1);
    await panel.locator("#fields summary").click();
    await panel.getByRole("combobox", { name: "自定义姓名对应的简历字段" }).selectOption({ label: "基本信息 · 姓名" });
    await panel.getByRole("checkbox", { name: "自定义姓名", exact: true }).uncheck();
    await panel.locator("#draft-auto").uncheck(); await panel.locator("#draft-save").click();
    await expect(panel.locator("#status")).toContainText("草稿已保存");
    await fixture.restart(); ({ page, panel } = await fixture.open());
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复");
    await expect(panel.locator("#fields select")).toHaveValue(JSON.stringify(["basic", "name"]));
    await expect(panel.getByRole("checkbox", { name: "自定义姓名", exact: true })).not.toBeChecked();
    await expect(page.locator("input")).toHaveValue("");
    await panel.getByRole("checkbox", { name: "自定义姓名", exact: true }).check();
    await panel.locator("#fill").click(); await expect(page.locator("input")).toHaveValue("测试姓名");
  } finally { await fixture.close(); }
});

test("同表单登录区域出现后自动保存仍保留申请草稿，重启可恢复", async () => {
  const fixture = await draftRegressionFixture('<form><label>姓名<input id="name"></label>' +
    '<label>联系邮箱<input id="contact"></label><label>申请原因<textarea id="reason"></textarea></label></form>');
  try {
    let { page, panel } = await fixture.open();
    await page.locator("#name").fill("原姓名"); await page.locator("#contact").fill("contact@test.invalid");
    await page.locator("#reason").fill("原申请原因");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 3 项");
    await page.locator("main form").evaluate(form => {
      const login = document.createElement("div"); login.className = "sign-form"; login.hidden = true;
      login.innerHTML = '<label>邮箱<input id="account" value="account@test.invalid"></label><label>密码<input type="password" value="secret"></label>';
      form.append(login);
    });
    await page.locator("#name").fill("更新姓名");
    await expect.poll(fixture.values).toEqual(expect.arrayContaining(["更新姓名", "contact@test.invalid", "原申请原因"]));
    await page.locator(".sign-form").evaluate((el: HTMLElement) => { el.hidden = false; });
    await page.locator("#reason").fill("更新申请原因");
    await expect.poll(fixture.values).toEqual(expect.arrayContaining(["更新姓名", "contact@test.invalid", "更新申请原因"]));
    expect(await fixture.values()).toHaveLength(3);
    await fixture.restart(); ({ page, panel } = await fixture.open());
    await expect(panel.locator("#draft-status")).toContainText("已保存 3 项");
    await panel.locator("#draft-restore").click();
    await expect(page.locator("#name")).toHaveValue("更新姓名");
    await expect(page.locator("#contact")).toHaveValue("contact@test.invalid");
    await expect(page.locator("#reason")).toHaveValue("更新申请原因");
  } finally { await fixture.close(); }
});

for (const observedBy of ["scan", "automatic", "resave"]) test(`空值草稿经 ${observedBy} 观察重复后，重启不能恢复旧字段对应`, async () => {
  test.setTimeout(60_000);
  const fixture = await draftRegressionFixture('<section><label>附加信息<textarea></textarea></label></section>');
  try {
    let { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck();
    await panel.locator("#fields summary").click();
    await panel.getByRole("combobox", { name: "附加信息对应的简历字段" }).selectOption({ label: "基本信息 · 姓名" });
    await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    await page.locator("main > section").evaluate(el => el.after(el.cloneNode(true)));
    if (observedBy === "scan") {
      await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    } else {
      await panel.locator("#draft-auto").check(); await expect(panel.locator("#draft-status")).toContainText("重复");
    }
    if (observedBy === "resave") {
      await page.locator("main > section").first().evaluate(el => el.remove());
      await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
      await panel.locator("#version").selectOption("");
      await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    }
    await fixture.restart(); ({ page, panel } = await fixture.open());
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 0 项");
    await panel.locator("#fields summary").click();
    await expect(panel.getByRole("combobox", { name: "附加信息对应的简历字段" })).toHaveValue("");
    await expect(panel.locator("#fill")).toBeDisabled(); await expect(page.locator("textarea")).toHaveValue("");
    // A fresh explicit mapping must still be usable after old bindings expire.
    await panel.getByRole("combobox", { name: "附加信息对应的简历字段" }).selectOption({ label: "基本信息 · 姓名" });
    await panel.locator("#fill").click(); await expect(page.locator("textarea")).toHaveValue("测试姓名");
  } finally { await fixture.close(); }
});

test("旧手填草稿不能把当前简历来源洗成手填并跨重启丢失", async () => {
  test.setTimeout(60_000);
  const fixture = await draftRegressionFixture('<label>姓名<input></label>');
  try {
    let { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck(); await page.locator("input").fill("测试姓名");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    await page.locator("input").fill("");
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    await panel.locator("#fill").click(); await expect(panel.locator("#provenance")).toContainText("V1");
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 0 项");
    await expect(panel.locator("#fill-results")).toContainText("已有填写来源");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    await fixture.restart(); ({ page, panel } = await fixture.open());
    await panel.locator("#draft-restore").click(); await expect(page.locator("input")).toHaveValue("测试姓名");
    await expect(panel.locator("#provenance")).toContainText("V1");
    await expect(panel.locator("#provenance")).not.toContainText("手动填写");
  } finally { await fixture.close(); }
});

for (const delayed of [false, true]) test(`重启读取网页保留内容即可恢复版本约束，延迟加载只读内容 ${delayed}`, async () => {
  const fixture = await draftRegressionFixture('<label>姓名<input id="name"></label>' +
    '<script>document.getElementById("name").value = localStorage.getItem("retained-name") || ""</script>',
  [{ id: 11, version: 1, name: "V1" }, { id: 12, version: 2, name: "V2" }]);
  try {
    fixture.link();
    let { page, panel } = await fixture.open();
    await panel.locator("#version").selectOption("11");
    await panel.locator("#fill").click(); await expect(page.locator("#name")).toHaveValue("测试姓名");
    await panel.locator("#draft-auto").uncheck(); await panel.locator("#draft-save").click();
    await expect(panel.locator("#draft-save")).toBeEnabled();
    if (!delayed) await page.evaluate(() => localStorage.setItem("retained-name", "测试姓名"));
    await fixture.restart(); ({ page, panel } = await fixture.open());
    if (delayed) {
      await page.locator("#name").fill("测试姓名");
      await page.locator("#name").evaluate(el => { (el as HTMLInputElement).readOnly = true; });
      const rejected = await panel.evaluate(async () => {
        const api = globalThis as unknown as { chrome: { runtime: { sendMessage: (message: object) => Promise<{ error?: string }> } } };
        return api.chrome.runtime.sendMessage({ type: "panel", ticket: location.hash.slice(1), action: "mark", id: 9, resume: 1, version: 12 });
      });
      expect(rejected.error).toContain("与所选发布版不一致");
      await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    }
    await expect(page.locator("#name")).toHaveValue("测试姓名");
    await expect(panel.locator("#provenance")).toContainText("V1");
    await expect(panel.locator("#version")).toHaveValue("12");
    await expect(panel.locator("#mark")).toBeDisabled();
    if (delayed) await page.locator("#name").evaluate(el => { (el as HTMLInputElement).readOnly = false; });
    await panel.locator("#undo").click(); await expect(page.locator("#name")).toHaveValue("");
    await expect(panel.locator("#mark")).toBeEnabled();
    await panel.locator("#fill").click(); await expect(page.locator("#name")).toHaveValue("测试姓名");
    await expect(panel.locator("#provenance")).toContainText("V2");
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    await expect(panel.locator("#mark")).toBeEnabled();
  } finally { await fixture.close(); }
});

test("关联岗位后显式认领未关联草稿，重启可恢复且保留原稿", async () => {
  test.setTimeout(60_000);
  const fixture = await draftRegressionFixture('<label>申请原因<textarea></textarea></label>');
  try {
    let { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck(); await page.locator("textarea").fill("建档前填写的重要内容");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    fixture.link(); await fixture.restart(); ({ page, panel } = await fixture.open());
    await expect(panel.locator("#job")).toContainText("草稿公司");
    await expect(panel.locator("#draft-restore")).toBeDisabled();
    await panel.locator("#draft-application").selectOption("null");
    page.once("dialog", dialog => dialog.dismiss()); await panel.locator("#draft-resume").click();
    await expect(panel.locator("#draft-restore")).toBeDisabled();
    page.once("dialog", dialog => dialog.accept()); await panel.locator("#draft-resume").click();
    await expect(panel.locator("#status")).toContainText("已认领草稿");
    await expect(page.locator("textarea")).toHaveValue("");
    await fixture.restart(); ({ page, panel } = await fixture.open());
    await panel.locator("#draft-restore").click(); await expect(page.locator("textarea")).toHaveValue("建档前填写的重要内容");
    expect(await fixture.values()).toEqual(["建档前填写的重要内容", "建档前填写的重要内容"]);
    await panel.locator("#draft-application").selectOption("null");
    page.once("dialog", dialog => dialog.accept()); await panel.locator("#draft-resume").click();
    await expect(panel.locator("#status")).toContainText("当前岗位已有草稿");
    expect(await fixture.values()).toEqual(["建档前填写的重要内容", "建档前填写的重要内容"]);
  } finally { await fixture.close(); }
});

for (const clearsEarlier of [false, true]) test(`草稿按表单顺序恢复并核对联动后的最终值，后字段清空前字段 ${clearsEarlier}`, async () => {
  test.setTimeout(60_000);
  const fixture = await draftRegressionFixture(
    '<label>国家<select id="zcountry"><option value="">请选择</option><option value="CN">中国</option></select></label>' +
    '<label>城市<input id="acity"></label>');
  try {
    const { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck();
    await page.locator("#zcountry").selectOption("CN"); await page.locator("#acity").fill("上海");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 2 项");
    await page.evaluate(clearsEarlier => {
      const country = document.querySelector<HTMLSelectElement>("#zcountry")!, city = document.querySelector<HTMLInputElement>("#acity")!;
      country.value = ""; city.value = "";
      if (clearsEarlier) city.onchange = () => { country.value = ""; };
      else country.onchange = () => { city.value = ""; };
    }, clearsEarlier);
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复");
    await panel.locator("#draft-auto").check();
    await expect(page.locator("#acity")).toHaveValue("上海");
    if (clearsEarlier) {
      await expect(page.locator("#zcountry")).toHaveValue("");
      await expect(panel.locator("#fill-results")).toContainText("国家");
      await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已暂停");
      await expect(panel.locator("#status")).toContainText("已恢复 1 项");
    } else {
      await expect(page.locator("#zcountry")).toHaveValue("CN");
      await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已开启");
      await expect(panel.locator("#status")).toContainText("已恢复 2 项");
    }
    // Let an automatic-save interval elapse before checking durable values.
    await page.waitForTimeout(2300);
    expect(await fixture.values()).toEqual(expect.arrayContaining(["中国", "上海"]));
  } finally { await fixture.close(); }
});

test("恢复内部扫描见过的重复字段不能在下一次恢复时认领旧草稿", async () => {
  test.setTimeout(60_000);
  const fixture = await draftRegressionFixture('<label>公司<input id="company"></label><label>邮箱<input id="email"></label>');
  try {
    const { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck();
    await page.locator("#company").fill("原经历的公司"); await page.locator("#email").fill("contact@test.invalid");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 2 项");
    await page.evaluate(() => {
      const company = document.querySelector<HTMLInputElement>("#company")!, email = document.querySelector<HTMLInputElement>("#email")!;
      company.value = ""; email.value = "";
      let replacement: HTMLElement;
      company.oninput = () => {
        replacement = company.closest("label")!.cloneNode(true) as HTMLElement;
        replacement.querySelector("input")!.value = ""; replacement.hidden = true;
        company.closest("label")!.after(replacement);
      };
      email.oninput = () => { company.closest("label")!.remove(); replacement.hidden = false; };
    });
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 1 项");
    await panel.locator("#draft-auto").check();
    await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已暂停");
    await expect(page.locator("#company")).toHaveValue("");
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 1 项");
    await expect(page.locator("#company")).toHaveValue("");
    await expect(panel.locator("#fill-results")).toContainText(/唯一|重复|歧义|冲突/);
    await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已暂停");
    expect(await fixture.values()).toContain("原经历的公司");
  } finally { await fixture.close(); }
});

for (const observedBy of ["saveDraft", "scan"]) test(`重复字段旧草稿隔离跨浏览器重启，主动保存后才接受新的唯一字段，观察方式 ${observedBy}`, async () => {
  test.setTimeout(60_000);
  const fixture = await draftRegressionFixture('<section><label>公司<input name="company"></label></section>');
  try {
    let { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck(); await page.locator("input").fill("第一条经历的公司");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 1 项");
    await page.locator("main > section").evaluate(el => {
      const copy = el.cloneNode(true) as HTMLElement; copy.querySelector("input")!.value = ""; el.after(copy);
    });
    if (observedBy === "saveDraft") {
      await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("重复");
      await expect(panel.locator("#draft-save")).toBeEnabled();
    } else {
      await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    }
    await page.locator("main > section").first().evaluate(el => el.remove());
    if (observedBy === "scan") {
      // Prove the scan itself persists ambiguity, without a save or restore checkpoint.
      await fixture.restart(); ({ page, panel } = await fixture.open());
      await panel.locator("#draft-auto").uncheck();
    }
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 0 项");
    await expect(page.locator("input")).toHaveValue("");
    await expect(panel.locator("#fill-results")).toContainText(/唯一|重复|歧义|冲突/);
    expect(await fixture.values()).toContain("第一条经历的公司");
    await fixture.restart(); ({ page, panel } = await fixture.open());
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 0 项");
    await expect(page.locator("input")).toHaveValue("");
    await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已暂停");
    await expect(panel.locator("#fill-results")).toContainText(/唯一|重复|歧义|冲突/);
    await page.waitForTimeout(2300); expect(await fixture.values()).toContain("第一条经历的公司");
    await page.locator("input").fill("核对后的第二家公司");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已开启");
    expect(await fixture.values()).toEqual(["核对后的第二家公司"]);
    await panel.locator("#draft-auto").uncheck(); await page.locator("input").fill("");
    await panel.locator("#draft-restore").click(); await expect(page.locator("input")).toHaveValue("核对后的第二家公司");
  } finally { await fixture.close(); }
});

test("未关联页面见过重复字段后，重启关联岗位不能用旧历史撤销替代字段", async () => {
  const fixture = await draftRegressionFixture('<section><label>姓名<input id="name"></label></section>' +
    '<script>const input=document.getElementById("name");input.value=localStorage.getItem("name")||"";input.oninput=()=>localStorage.setItem("name",input.value);</script>');
  try {
    fixture.link();
    let { page, panel } = await fixture.open();
    await panel.locator("#draft-auto").uncheck();
    await panel.locator("#fill").click(); await expect(page.locator("#name")).toHaveValue("测试姓名");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 1 项");
    fixture.link(false); await fixture.restart(); ({ page, panel } = await fixture.open());
    await page.locator("main > section").evaluate(el => { el.after(el.cloneNode(true)); });
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    fixture.link(); await fixture.restart(); ({ page, panel } = await fixture.open());
    await panel.locator("#undo").click();
    await expect(panel.locator("#status")).toContainText("字段已修改或不可用，保留当前内容");
    await expect(page.locator("#name")).toHaveValue("测试姓名");
  } finally { await fixture.close(); }
});

for (const recovery of ["unsaved-first", "saved-first", "newer-first-tab"]) test(`跨页草稿重启保留版本约束，返回撤销并重填后持久更新：${recovery}`, async () => {
  test.setTimeout(60_000);
  const submissions: { resume_version_id: number }[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader("X-Resume-Life-Workspace-Binding", "e".repeat(64));
    res.setHeader("X-Resume-Life-Data-Generation", "draft-page-history");
    const url = new URL(req.url!, "http://localhost");
    let data;
    if (url.pathname === "/api/resumes") data = [{ id: 1, title: "跨页来源简历", versions: [{ id: 11, version: 1, name: "V1" }, { id: 12, version: 2, name: "V2" }] }];
    else if (url.pathname === "/api/resumes/1") data = { groups: [{ id: "basic", type: "basic", title: "基本信息",
      fields: [{ key: "name", label: "姓名", value: url.searchParams.get("version") === "12" ? "第二版姓名" : "第一版姓名" }] }] };
    else if (url.pathname === "/api/applications") data = { application: url.searchParams.get("sourceUrl")?.endsWith("/job") ? { id: 9 } : null };
    else if (url.pathname === "/api/applications/9") {
      if (req.method === "PATCH") {
        let body = ""; for await (const chunk of req) body += chunk;
        submissions.push(JSON.parse(body));
      }
      data = { id: 9, company: "跨页公司", role: "开发", updated_at: "original", resume_id: 1, resume_version_id: 11,
        stage: submissions.length ? "applied" : "interested", submitted_at: submissions.length ? "2026-12-04" : null };
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><meta charset="utf-8"><main style="width:400px">' + (url.pathname === "/job"
        ? '<label>姓名<input id="name"></label><script>const input=document.getElementById("name");input.value=localStorage.getItem("name")||"";input.oninput=()=>localStorage.setItem("name",input.value);</script>'
        : '<p>前页姓名：<span id="previous"></span></p><label>申请原因<textarea id="reason"></textarea></label><script>document.getElementById("previous").textContent=localStorage.getItem("name")||"";</script>') + '</main>'); return;
    }
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data));
  });
  await listenForFetch(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试看板未启动");
  const origin = "http://127.0.0.1:" + address.port, extension = path.resolve("chrome-extension");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-draft-pages-"));
  const launch = () => chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  let context = await launch();
  try {
    let worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    await worker.evaluate(async origin => {
      const api = globalThis as unknown as { chrome: { storage: { local: { set: (values: object) => Promise<void> } } } };
      await api.chrome.storage.local.set({ origin });
    }, origin);
    let page = await context.newPage();
    const open = async (suffix: string) => {
      await page.goto(origin + suffix); await invoke(worker, page, false);
      await expect.poll(() => page.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = page.frames().find(frame => frame.url().includes("/panel.html#"))!;
      await expect(panel.locator("#draft-status")).not.toHaveText("正在读取草稿…");
      return panel;
    };
    const restart = async () => {
      await context.close(); context = await launch();
      worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
      page = await context.newPage();
    };
    let panel = await open("/job");
    await panel.locator("#fill").click(); await expect(page.locator("#name")).toHaveValue("第一版姓名");
    if (recovery !== "unsaved-first") {
      await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-auto").uncheck();
      await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    }
    panel = await open("/step2"); await panel.locator("#continue").click();
    await expect(panel.locator("#job")).toContainText("跨页公司");
    await page.locator("#reason").fill("第二页手填原因");
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-auto").uncheck();
    await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    await restart(); panel = await open("/step2");
    if (recovery === "newer-first-tab") {
      const step2 = page;
      page = await context.newPage(); const firstPanel = await open("/job");
      await firstPanel.locator("#undo").click(); await expect(page.locator("#name")).toHaveValue("");
      await firstPanel.locator("#version").selectOption("12"); await firstPanel.locator("#fill").click();
      await expect(page.locator("#name")).toHaveValue("第二版姓名");
      page = step2;
    }
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-auto").uncheck();
    await panel.locator("#draft-application").selectOption("9"); await panel.locator("#draft-resume").click();
    await expect(panel.locator("#status")).toContainText("已关联所选岗位");
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复");
    const blockedVersion = recovery === "newer-first-tab" ? 11 : 12;
    await panel.locator("#version").selectOption(String(blockedVersion)); await expect(panel.locator("#mark")).toBeDisabled();
    await expect(page.locator("#previous")).toHaveText("第一版姓名");
    const blocked = await panel.evaluate(async version => {
      const api = globalThis as unknown as { chrome: { runtime: { sendMessage: (message: object) => Promise<{ error?: string }> } } };
      return api.chrome.runtime.sendMessage({ type: "panel", ticket: location.hash.slice(1), action: "mark", id: 9, resume: 1, version, updated: "original" });
    }, blockedVersion);
    expect(blocked.error).toContain("与所选发布版不一致"); expect(submissions).toEqual([]);
    if (recovery !== "newer-first-tab") {
      panel = await open("/job");
      await expect(panel.locator("#undo")).toBeEnabled(); await panel.locator("#undo").click();
      await expect(page.locator("#name")).toHaveValue("");
      await panel.locator("#version").selectOption("12"); await panel.locator("#fill").click();
      await expect(page.locator("#name")).toHaveValue("第二版姓名");
    }
    // The actual fill checkpoint must supersede an old saved V1 draft without resaving its values.
    await restart(); panel = await open("/step2");
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-auto").uncheck();
    await panel.locator("#draft-application").selectOption("9"); await panel.locator("#draft-resume").click();
    await expect(panel.locator("#status")).toContainText("已关联所选岗位");
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复");
    await expect(panel.locator("#mark")).toBeDisabled();
    await panel.locator("#version").selectOption("12"); await expect(panel.locator("#mark")).toBeEnabled();
    await expect(page.locator("#previous")).toHaveText("第二版姓名");
    await panel.locator("#mark").click(); await panel.locator("#commit").click();
    await expect(panel.locator("#status")).toContainText("已标记为已投递");
    expect(submissions).toEqual([expect.objectContaining({ resume_version_id: 12 })]);
  } finally {
    await context.close(); await new Promise<void>(resolve => server.close(() => resolve()));
    const resolved = path.resolve(profile);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("resume-life-draft-pages-")) throw new Error("Unsafe cleanup");
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

test("跨步骤草稿重启后确认岗位，部分恢复明确暂停并可继续自动更新", async () => {
  test.setTimeout(60_000);
  const server = createServer((req, res) => {
    res.setHeader("X-Resume-Life-Workspace-Binding", "c".repeat(64));
    res.setHeader("X-Resume-Life-Data-Generation", "cross-step-generation");
    const url = new URL(req.url!, "http://localhost");
    let data;
    if (url.pathname === "/api/resumes") data = [{ id: 1, title: "跨步骤简历", versions: [{ id: 11, version: 1, name: "V1" }] }];
    else if (url.pathname === "/api/resumes/1") data = { groups: [{ id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: "林示例" }] }] };
    else if (url.pathname === "/api/applications") data = { application: url.searchParams.get("sourceUrl")?.endsWith("/job") ? { id: 9 } : null };
    else if (url.pathname === "/api/applications/9") data = { id: 9, company: "草稿公司", role: "前端开发", stage: "interested", updated_at: "original", resume_id: 1, resume_version_id: 11 };
    else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><meta charset="utf-8"><main style="width:400px">' +
        '<section id="first"><label>姓名<input id="name"></label></section>' +
        '<section id="second" hidden><label>申请原因<textarea id="reason"></textarea></label></section></main>'); return;
    }
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data));
  });
  await listenForFetch(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试看板未启动");
  const origin = "http://127.0.0.1:" + address.port, extension = path.resolve("chrome-extension");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-draft-flow-"));
  const launch = () => chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  let context = await launch();
  try {
    let worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    await worker.evaluate(async origin => {
      const api = globalThis as unknown as { chrome: { storage: { local: { set: (values: object) => Promise<void> } } } };
      await api.chrome.storage.local.set({ origin });
    }, origin);
    const open = async (page: Page) => {
      await invoke(worker, page, false);
      await expect.poll(() => page.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = page.frames().find(frame => frame.url().includes("/panel.html#"))!;
      await expect(panel.locator("#draft-status")).not.toHaveText("正在读取草稿…");
      return panel;
    };
    const storedValues = () => worker.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: null) => Promise<Record<string, { values?: { value: string }[] }>> } } } };
      return Object.entries(await api.chrome.storage.local.get(null)).filter(([key]) => key.startsWith("draft:"))
        .flatMap(([, draft]) => draft.values?.map(entry => entry.value) || []);
    });
    let page = await context.newPage(); await page.goto(origin + "/job"); await open(page);
    await page.goto(origin + "/apply/step2"); let panel = await open(page);
    await panel.locator("#continue").click(); await expect(panel.locator("#job")).toContainText("草稿公司");
    await panel.locator("#fill").click(); await expect(page.locator("#name")).toHaveValue("林示例");
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-auto").uncheck();
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 1 项");
    await page.evaluate(() => { document.getElementById("first")!.hidden = true; document.getElementById("second")!.hidden = false; });
    await page.locator("#reason").fill("第二步手填原因");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 2 项");
    await context.close(); context = await launch();
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    page = await context.newPage(); await page.goto(origin + "/apply/step2"); panel = await open(page);
    await expect(panel.locator("#application")).toBeHidden();
    await panel.locator("#draft-tools summary").click();
    await expect(panel.locator("#draft-application option")).toContainText(["选择岗位", "草稿公司 · 前端开发"]);
    await panel.locator("#draft-application").selectOption("9"); await panel.locator("#draft-resume").click();
    await expect(panel.locator("#job")).toContainText("草稿公司");
    await expect(panel.locator("#draft-status")).toContainText("已保存 2 项");
    await expect(page.locator("#name")).toHaveValue("");
    await panel.locator("#draft-restore").click(); await expect(page.locator("#name")).toHaveValue("林示例");
    await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已暂停");
    await expect(panel.locator("#draft-auto-status")).toContainText("保存本页草稿");
    await expect(panel.locator("#provenance")).toContainText("V1");
    await page.locator("#name").fill("核对后的姓名");
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已开启");
    await page.locator("#name").fill("继续自动更新的姓名");
    await expect.poll(storedValues).toContain("继续自动更新的姓名");
    expect(await storedValues()).toContain("第二步手填原因");
    await panel.locator("#draft-auto").uncheck(); await expect(panel.locator("#draft-auto-status")).toContainText("自动更新已关闭");
    await page.evaluate(() => { document.getElementById("first")!.hidden = true; document.getElementById("second")!.hidden = false; });
    await panel.locator("#draft-restore").click(); await expect(page.locator("#reason")).toHaveValue("第二步手填原因");
  } finally {
    await context.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    const resolved = path.resolve(profile);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("resume-life-draft-flow-")) throw new Error("Unsafe cleanup");
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

test("空值草稿跨浏览器重启恢复设置，自动保存不能放行旧字段对应", async () => {
  test.setTimeout(60_000);
  const pendingResume = Promise.withResolvers<void>();
  let holdResume = false;
  const server = createServer((req, res) => {
    res.setHeader("X-Resume-Life-Workspace-Binding", "b".repeat(64));
    res.setHeader("X-Resume-Life-Data-Generation", "preferences-generation");
    const url = new URL(req.url!, "http://localhost");
    let data;
    if (url.pathname === "/api/resumes") data = [{ id: 1, title: "字段核对简历", versions: [{ id: 11, version: 1, name: "旧版" }, { id: 12, version: 2, name: "新版" }] }];
    else if (url.pathname === "/api/resumes/1") data = { groups: [
      { id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: "林示例" }] },
      { id: "work", type: "work", title: "工作经历", fields: [{ key: "company", label: "公司", value: "示例科技有限公司" }] },
    ] };
    else if (url.pathname === "/api/applications") data = { application: null };
    else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><main style="width:450px">' +
        '<label><span id="caption">公司</span><input id="entry"></label><label>姓名<input id="name"></label>' +
        '<label>附加信息<textarea id="extra"></textarea></label></main></html>'); return;
    }
    res.setHeader("Content-Type", "application/json");
    if (holdResume && url.pathname === "/api/resumes/1") {
      holdResume = false; void pendingResume.promise.then(() => res.end(JSON.stringify(data)));
    } else res.end(JSON.stringify(data));
  });
  await listenForFetch(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试看板未启动");
  const origin = "http://127.0.0.1:" + address.port, extension = path.resolve("chrome-extension");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-preferences-"));
  const launch = () => chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  let context = await launch();
  try {
    let worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    await worker.evaluate(async origin => {
      const api = globalThis as unknown as { chrome: { storage: { local: { set: (values: object) => Promise<void> } } } };
      await api.chrome.storage.local.set({ origin });
    }, origin);
    const open = async () => {
      const page = await context.newPage(); await page.goto(origin + "/apply"); await invoke(worker, page, false);
      await expect.poll(() => page.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = page.frames().find(frame => frame.url().includes("/panel.html#"))!;
      await expect(panel.locator("#library")).toContainText("示例科技有限公司");
      await expect(panel.locator("#draft-status")).not.toHaveText("正在读取草稿…");
      await panel.locator("#draft-tools summary").click();
      return { page, panel };
    };
    let { page, panel } = await open();
    await panel.locator("#draft-auto").uncheck();
    holdResume = true;
    await panel.locator("#version").selectOption("11");
    await expect(panel.getByRole("checkbox", { name: "姓名", exact: true })).toBeDisabled();
    pendingResume.resolve();
    // uncheck() is a no-op while loading has already cleared and disabled the field.
    await expect(panel.getByRole("checkbox", { name: "姓名", exact: true })).toBeEnabled();
    await panel.getByRole("checkbox", { name: "姓名", exact: true }).uncheck();
    const row = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "附加信息", exact: true }) });
    await row.locator("summary").click();
    await row.getByRole("combobox").selectOption({ label: "基本信息 · 姓名" });
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 0 项");
    await context.close(); context = await launch();
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    ({ page, panel } = await open());
    await expect(panel.locator("#version")).toHaveValue("12");
    await expect(panel.locator("#draft-restore")).toBeEnabled();
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 0 项");
    await expect(panel.locator("#version")).toHaveValue("11");
    await expect(panel.getByRole("checkbox", { name: "姓名", exact: true })).not.toBeChecked();
    await expect(panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "附加信息", exact: true }) }).locator("select"))
      .toHaveValue(JSON.stringify(["basic", "name"]));
    // Change the page after preflight to exercise the independent write-time identity check.
    await expect(panel.locator("#preflight-status")).not.toContainText("正在");
    await page.locator("#caption").evaluate(el => { el.textContent = "学校"; });
    await page.locator("#extra").fill("触发自动保存");
    await expect.poll(() => worker.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: null) => Promise<Record<string, { values?: { value: string }[] }>> } } } };
      return Object.entries(await api.chrome.storage.local.get(null)).filter(([key]) => key.startsWith("draft:"))
        .flatMap(([, draft]) => draft.values?.map(entry => entry.value) || []);
    })).toContain("触发自动保存");
    await panel.locator("#fill").click();
    await expect(panel.locator("#fill-results")).toContainText("重新识别");
    await expect(page.locator("#entry")).toHaveValue("");
    await expect(page.locator("#name")).toHaveValue("");
  } finally {
    pendingResume.resolve();
    await context.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    const resolved = path.resolve(profile);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("resume-life-preferences-")) throw new Error("Unsafe cleanup");
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

for (const retainedValues of [false, true]) test(`草稿重启恢复、自动更新和公司岗位回答在真实扩展中闭环，网页保留内容 ${retainedValues}`, async () => {
  test.setTimeout(100_000);
  let restarted = false;
  const server = createServer((req, res) => {
    res.setHeader("X-Resume-Life-Workspace-Binding", "a".repeat(64));
    res.setHeader("X-Resume-Life-Data-Generation", "draft-generation");
    const url = new URL(req.url!, "http://localhost");
    let data;
    if (url.pathname === "/api/resumes") data = [{ id: 1, title: "恢复测试简历", versions: [{ id: 11, version: 1, name: "V1" }, { id: 12, version: 2, name: "V2" }] }];
    else if (url.pathname === "/api/resumes/1") data = { groups: [{ id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: "林示例" }] }] };
    else if (url.pathname === "/api/applications") data = { application: { id: url.searchParams.get("sourceUrl")?.endsWith("/other") ? 10 : 9 } };
    else if (url.pathname.startsWith("/api/applications/")) data = { id: Number(url.pathname.split("/").at(-1)), company: "示例公司", role: "前端开发", stage: "interested", updated_at: "original", resume_id: 1, resume_version_id: 11 };
    else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>main{width:520px}label{display:block;margin:12px 0}</style><main>' + (restarted ? '<label>额外字段<input id="extra"></label>' : '') +
        '<label>姓名<input id="name"></label><label>学历<select id="degree"><option value="">请选择</option><option value="bachelor">本科</option></select></label>' +
        '<label>入职原因<textarea id="reason"></textarea></label><label>简短回答<textarea id="short" maxlength="3"></textarea></label>' +
        '<div class="sign-form"><label>手机<input id="loginPhone" value="13800000000"></label></div></main></html>'); return;
    }
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data));
  });
  await listenForFetch(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试看板未启动");
  const origin = "http://127.0.0.1:" + address.port, extension = path.resolve("chrome-extension");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-extension-"));
  const launch = () => chromium.launchPersistentContext(profile, { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  let context = await launch();
  try {
    let worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    await worker.evaluate(async origin => {
      const api = globalThis as unknown as { chrome: { storage: { local: { set: (values: object) => Promise<void> } } } };
      await api.chrome.storage.local.set({ origin });
    }, origin);
    const open = async (suffix = "job") => {
      const page = await context.newPage(); await page.goto(origin + "/" + suffix); await invoke(worker, page, false);
      await expect.poll(() => page.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
      const panel = page.frames().find(frame => frame.url().includes("/panel.html#"))!;
      await expect(panel.locator("#library")).toContainText("林示例");
      await expect(panel.locator("#draft-status")).not.toHaveText("正在读取草稿…");
      return { page, panel };
    };
    let { page, panel } = await open();
    await panel.locator("#fill").click(); await expect(page.locator("#name")).toHaveValue("林示例");
    await page.locator("#name").fill("林示例（手动修改）"); await page.locator("#reason").fill("原始手填原因");
    // Controlled forms can remount the input without changing its identity or value.
    await page.locator("#name").evaluate(el => { el.replaceWith(el.cloneNode(true)); });
    await page.locator("#degree").selectOption("bachelor");
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-save").click();
    await expect(panel.locator("#draft-status")).toContainText("已保存 3 项");
    await page.locator("#name").fill("林示例（再次修改）");
    await panel.locator("#draft-save").click();
    await expect.poll(() => worker.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: null) => Promise<Record<string, { values?: { value: string; source?: { version: number } }[] }>> } } } };
      return Object.entries(await api.chrome.storage.local.get(null)).filter(([key]) => key.startsWith("draft:"))
        .flatMap(([, draft]) => draft.values || []).find(entry => entry.value === "林示例（再次修改）");
    })).toMatchObject({ value: "林示例（再次修改）", source: { version: 11 } });
    await panel.locator("#mark").click(); await expect(panel.locator("#confirm")).toBeVisible();
    await page.locator("#reason").fill("自动更新的手填原因");
    await expect.poll(() => worker.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: null) => Promise<Record<string, { values?: { value: string }[] }>> } } } };
      const entries = await api.chrome.storage.local.get(null);
      return Object.entries(entries).filter(([key]) => key.startsWith("draft:")).flatMap(([, entry]) => entry.values?.map(value => value.value) || []);
    })).toContain("自动更新的手填原因");
    await expect(panel.locator("#confirm")).toBeVisible(); await panel.locator("#cancel").click();
    await panel.locator("#answer-tab").click();
    for (const target of ["global", "company", "application"]) {
      await panel.locator("#answer-new").click();
      await panel.locator("#answer-question").fill(target + "回答"); await panel.locator("#answer-text").fill("这是" + target + "范围的回答");
      await panel.locator("#answer-target").selectOption(target); await panel.locator("#answer-save").click();
      await expect(panel.locator("#answers")).toContainText(target + "回答");
    }
    await context.close(); restarted = true; context = await launch();
    worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    ({ page, panel } = await open());
    await expect(page.locator("#name")).toHaveValue("");
    await panel.locator("#draft-tools summary").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 3 项");
    if (retainedValues) {
      await page.locator("#name").fill("林示例（再次修改）");
      await page.locator("#degree").selectOption("bachelor");
      await page.locator("#reason").fill("自动更新的手填原因");
      await panel.locator("#draft-save").click();
      await expect(panel.locator("#status")).toContainText("草稿已保存");
      // Saving browser-retained content must restore its constraint before an
      // explicit restore, including when confirmation bypasses the disabled UI.
      await expect(panel.locator("#provenance")).toContainText("V1");
      await panel.locator("#version").selectOption("12");
      await expect(panel.locator("#mark")).toBeDisabled();
      const rejected = await panel.evaluate(async () => {
        const api = globalThis as unknown as { chrome: { runtime: { sendMessage: (message: object) => Promise<{ error?: string }> } } };
        return api.chrome.runtime.sendMessage({ type: "panel", ticket: location.hash.slice(1), action: "mark", id: 9, resume: 1, version: 12, updated: "original" });
      });
      expect(rejected.error).toContain("与所选发布版不一致");
      await panel.locator("#version").selectOption("11");
    }
    await panel.locator("#draft-restore").click();
    await expect(page.locator("#name")).toHaveValue("林示例（再次修改）");
    await expect(page.locator("#degree")).toHaveValue("bachelor");
    await expect(page.locator("#reason")).toHaveValue("自动更新的手填原因");
    await expect(page.locator("#extra")).toHaveValue("");
    await expect(panel.locator("#provenance")).toContainText("V1");
    await panel.locator("#version").selectOption("12"); await expect(panel.locator("#mark")).toBeDisabled();
    await panel.locator("#draft-auto").uncheck();
    await panel.locator("#answer-tab").click(); await expect(panel.locator("#answers .copy-field")).toHaveCount(3);
    await page.screenshot({ path: test.info().outputPath("persistent-answers.png") });
    await page.locator("#short").click();
    await panel.locator("#answers .copy-field").filter({ hasText: "global回答" }).getByRole("button", { name: "填到当前框", exact: true }).click();
    await expect(panel.locator("#fill-results")).toContainText("超过字数限制");
    await panel.locator("#fill-results").getByRole("button", { name: "定位字段" }).click();
    await expect(page.locator("#short")).toBeFocused();
    await expect(page.locator("#short")).toHaveValue("");
    await panel.locator("#answer-tab").click(); await page.locator("#reason").fill("");
    await panel.locator("#answers .copy-field").filter({ hasText: "application回答" }).getByRole("button", { name: "填到当前框", exact: true }).click();
    await expect(page.locator("#reason")).toHaveValue("这是application范围的回答");
    const other = await open("other"); await other.panel.locator("#answer-tab").click();
    await expect(other.panel.locator("#answers .copy-field")).toHaveCount(2);
    await expect(other.panel.locator("#answers")).not.toContainText("application回答");
  } finally {
    await context.close();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (path.resolve(profile).startsWith(path.join(path.resolve(os.tmpdir()), "resume-life-extension-"))) fs.rmSync(profile, { recursive: true, force: true });
  }
});

test("草稿恢复拒绝改变用途的字段，重新保存移除已识别的登录信息", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "草稿字段保护", modules: { basic: { name: "测试姓名" } } } });
  expect(created.status()).toBe(201);
  const { id } = await created.json(), extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    const page = await context.newPage();
    await page.route("**/draft-field-protection", route => route.fulfill({ contentType: "text/html; charset=utf-8",
      body: '<!doctype html><main style="width:400px"><label>申请类型<input id="a"></label><label>姓名<input id="b"></label>' +
        '<label><span id="school-label">学校</span><input id="c"></label><label>邮箱<input id="d"></label></main>' }));
    await page.goto(base + "/draft-field-protection"); await invoke(worker, page, false);
    await expect.poll(() => page.frames().find(frame => frame.url().includes("/panel.html#"))?.url()).toBeTruthy();
    const panel = page.frames().find(frame => frame.url().includes("/panel.html#"))!;
    await expect(panel.locator(`#resume option[value="${id}"]`)).toHaveCount(1);
    await panel.locator("#resume").selectOption(String(id));
    await expect(panel.locator("#library")).toContainText("测试姓名");
    for (const [field, value] of [["a", "正式工作"], ["b", "测试姓名"], ["c", "示例大学"], ["d", "account@test.invalid"]]) {
      await page.locator("#" + field).fill(value!);
    }
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-auto").uncheck();
    await panel.locator("#draft-save").click(); await expect(panel.locator("#draft-status")).toContainText("已保存 4 项");
    for (const field of ["a", "b", "c"]) await page.locator("#" + field).fill("");
    await page.evaluate(() => {
      document.getElementById("a")!.oninput = () => { document.getElementById("school-label")!.textContent = "公司"; };
      document.getElementById("d")!.setAttribute("autocomplete", "username");
    });
    await panel.locator("#draft-restore").click();
    await expect(panel.locator("#status")).toContainText("已恢复 2 项");
    await expect(panel.locator("#fill-results")).toContainText("学校 · 字段不能唯一匹配");
    await expect(panel.locator("#fill-results")).toContainText("邮箱 · 本人填写");
    await expect(page.locator("#c")).toHaveValue("");
    await panel.locator("#draft-save").click();
    await expect(panel.locator("#status")).toContainText("草稿已保存");
    const storedValues = await worker.evaluate(async () => {
      const api = globalThis as unknown as { chrome: { storage: { local: { get: (key: null) => Promise<Record<string, { values?: { value: string }[] }>> } } } };
      const data = await api.chrome.storage.local.get(null);
      return Object.entries(data).filter(([key]) => key.startsWith("draft:")).flatMap(([, draft]) => draft.values?.map(entry => entry.value) || []);
    });
    expect(storedValues).not.toContain("account@test.invalid");
    expect(storedValues).toContain("测试姓名");
  } finally { await context.close(); }
});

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
  await listenForFetch(server);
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
    const phoneRow = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "手机", exact: true }) });
    await expect(phoneRow.locator(".field-check")).toContainText("网页校验未通过");
    await expect(phoneRow.getByRole("checkbox")).toBeDisabled();
    await panel.getByRole("button", { name: "填入本页" }).click();
    await expect(panel.getByRole("status")).toHaveText("已填入 2 项；邮箱 · 网页校验未通过");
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

test("真实扩展预检修正与岗位待办同步到看板，重新打开仍可读取", async ({ request }) => {
  const response = await request.post("/api/resumes", { data: { title: "预检跟进简历", modules: {
    basic: { name: "预检用户", email: "workflow@example.test" }, summary: { text: "需要缩短的自我评价内容" },
  } } });
  const { id } = await response.json(); const version = await publishResume(request, id);
  const sourceUrl = base + "/preflight-followup-job";
  const created = await request.post("/api/applications", { data: { company: "跟进公司", role: "开发", source_url: sourceUrl,
    jd, resume_id: id, resume_version_id: version.id } });
  expect(created.status()).toBe(201); const application = await created.json();
  const another = await request.post("/api/applications", { data: { company: "其他公司", role: "开发", source_url: sourceUrl + "-other" } });
  const otherApplication = await another.json();
  const interview = await request.post(`/api/applications/${application.id}/interviews`, { data: { round_name: "技术一面", interview_time: "2027-01-08T10:00:00+08:00" } });
  expect(interview.ok()).toBe(true);
  const extension = path.resolve("chrome-extension");
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    await context.route("**/preflight-followup-job*", route => route.fulfill({ contentType: "text/html; charset=utf-8",
      body: '<label>姓名<input id="name"></label><label>邮箱<input type="email" id="email" value="existing@example.test"></label>' +
        '<label>自我评价<textarea id="summary" maxlength="6"></textarea></label>' }));
    const job = await context.newPage(); await job.goto(sourceUrl); await invoke(worker, job, false);
    const getPanel = () => job.frames().find(frame => frame.url().includes("/panel.html#"));
    await expect.poll(() => Boolean(getPanel())).toBe(true); let panel = getPanel()!;
    await expect(panel.locator("#fields")).toContainText("超过字数限制");
    await expect(panel.locator("#followup-interviews")).toContainText("技术一面");
    const summary = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "自我评价", exact: true }) });
    await summary.getByRole("button", { name: "修改本次填写" }).click();
    await summary.getByLabel("自我评价本次填写内容").fill("表单开发经验");
    await expect(summary.locator(".field-check")).not.toContainText("正在");
    await expect(summary.locator(".field-check")).not.toContainText("超过");
    await panel.locator("#fill").click(); await expect(job.locator("#summary")).toHaveValue("表单开发经验");
    await expect(job.locator("#name")).toHaveValue("预检用户");
    await expect(job.locator("#email")).toHaveValue("existing@example.test");
    await panel.locator("#task-title").fill("跟进技术面结果"); await panel.locator("#task-due").fill("2027-01-09T09:30");
    const expectedDue = await panel.locator("#task-due").evaluate((el: HTMLInputElement) => new Date(el.value).toISOString());
    await panel.locator("#task-create").click(); await expect(panel.locator("#followup-status")).toHaveText("已保存到看板待办");
    const state = await (await request.get(`/api/applications/${application.id}/preparation`)).json();
    expect(state.tasks).toHaveLength(1); expect(state.tasks[0]).toMatchObject({ title: "跟进技术面结果", due_time: expectedDue, done: false });
    await panel.getByRole("checkbox", { name: "跟进技术面结果" }).click();
    await expect(panel.getByRole("checkbox", { name: "跟进技术面结果" })).toBeChecked();
    const reread = await (await request.get(`/api/applications/${application.id}/preparation`)).json();
    expect(reread.tasks[0].done).toBe(true);
    await job.screenshot({ path: test.info().outputPath("preflight-followup.png") });
    await invoke(worker, job, false); await expect.poll(() => Boolean(getPanel())).toBe(true); panel = getPanel()!;
    await expect(panel.getByRole("checkbox", { name: "跟进技术面结果" })).toBeChecked();
    await job.goto(sourceUrl + "-other"); await invoke(worker, job, false);
    await expect.poll(() => Boolean(getPanel())).toBe(true); panel = getPanel()!;
    await expect(panel.locator("#followup-context")).toContainText("其他公司");
    await expect(panel.locator("#followup-tasks")).toContainText("暂无待办");
    expect((await (await request.get(`/api/applications/${otherApplication.id}/preparation`)).json()).tasks).toEqual([]);
  } finally { await context.close(); }
});

test("BOSS 教育编辑在真实扩展中完成学制修正、候选选择与草稿恢复", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "教育编辑简历", modules: {
    basic: { name: "教育示例" }, education: [{ id: "school1", school: "示例大学", degree: "本科", field: "计算机科学与技术",
      start: "2020-09", end: "2024-06", description: "在校项目实践" }],
  } } });
  expect(created.status()).toBe(201); const { id } = await created.json(); const version = await publishResume(request, id);
  // Native menu invocation grants activeTab. The headless fixture grants only its
  // intercepted BOSS origin in a temporary manifest, keeping the shipped scope unchanged.
  const extension = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-boss-extension-"));
  fs.cpSync(path.resolve("chrome-extension"), extension, { recursive: true });
  const manifestPath = path.join(extension, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.host_permissions.push("https://www.zhipin.com/*");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    const url = "https://www.zhipin.com/web/geek/resume";
    await context.route(url, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: bossEducationHtml }));
    const job = await context.newPage(); await job.goto(url); await job.evaluate(installBossEducationControls);
    const showEducationList = () => job.locator("#education").evaluate(root => {
      root.classList.remove("resume-education");
      root.querySelector<HTMLElement>(".item-primary")!.style.display = "";
      root.querySelector<HTMLElement>(".item-form")!.hidden = true;
    });
    await showEducationList();
    await invoke(worker, job, false);
    const getPanel = () => job.frames().find(frame => frame.url().includes("/panel.html#"));
    await expect.poll(() => Boolean(getPanel())).toBe(true); let panel = getPanel()!;
    await panel.locator("#resume").selectOption(String(id));
    await expect(panel.locator("#library")).toContainText("示例大学");
    await job.locator("#education .link-edit").click();
    await panel.locator("#form-tab").click();
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    await expect(panel.locator("#version")).toHaveValue(String(version.id));
    const degree = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "学历", exact: true }) });
    await expect(degree.locator(".field-check")).toContainText("请补充学制");
    await expect(job.locator(".ui-cascader .ui-select-dropdown")).toBeHidden();
    await degree.getByRole("button", { name: "修改本次填写" }).click();
    await degree.getByLabel("学历本次填写内容").fill("本科 / 全日制");
    await expect(panel.locator("#preflight-status")).toContainText("可填写 6 项，需修正 0 项");
    const school = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "学校名称", exact: true }) });
    await job.locator(".school-name-select").evaluate(root => { (root as HTMLElement).dataset.matches = "0"; });
    await school.getByRole("button", { name: "修改本次填写" }).click();
    await school.getByRole("button", { name: "填入此项" }).click();
    await expect(panel.locator("#status")).toContainText("下拉选项不匹配");
    await expect(job.locator(".school-name-select input")).toHaveValue("");
    await school.getByRole("button", { name: "修改本次填写" }).click();
    await school.getByRole("button", { name: "重试此项" }).click();
    await expect(job.locator(".school-name-select input")).toHaveValue("示例大学");
    await job.locator(".school-name-select input").fill("");
    await expect(panel.locator("#status")).toContainText("字段已修改，请核对后重试");
    await expect(panel.locator("#undo")).toBeDisabled();
    await school.getByRole("button", { name: "修改本次填写" }).click();
    await school.getByLabel("学校名称本次填写内容").fill("另一所大学");
    await job.locator(".school-name-select").evaluate(root => { (root as HTMLElement).dataset.matches = "1"; });
    await school.getByRole("button", { name: "重试此项" }).click();
    await expect(panel.locator("#status")).toHaveText("已填入 1 项");
    await expect(job.locator(".school-name-select input")).toHaveValue("另一所大学");
    await panel.locator("#fill").click();
    await expect(panel.locator("#status")).toHaveText("已填入 5 项");
    await expect(job.locator(".ui-cascader-label")).toHaveText("本科 / 全日制");
    await expect(job.locator(".ui-suggest")).toHaveCount(2);
    for (const suggest of await job.locator(".ui-suggest").all()) await expect(suggest).toHaveAttribute("data-selected", "true");
    await expect(job.locator(".scope-select .ui-select-selected-value")).toHaveText(["2020", "2024"]);
    await expect(job.locator(".form-item-eduDescription textarea")).toHaveValue("在校项目实践");
    await expect(job.locator("body")).not.toHaveAttribute("data-submitted", "true");
    const saved = await (await request.get("/api/resumes/" + id + "?format=autofill&version=" + version.id)).json();
    expect(saved.groups.find((group: { type: string }) => group.type === "education").fields)
      .toContainEqual(expect.objectContaining({ key: "degree", value: "本科" }));
    await panel.locator("#draft-tools summary").click();
    await panel.locator("#draft-save").click();
    await expect(panel.locator("#draft-restore")).toBeEnabled();
    await job.reload(); await job.evaluate(installBossEducationControls); await showEducationList(); await invoke(worker, job, false);
    await expect.poll(() => Boolean(getPanel())).toBe(true); panel = getPanel()!;
    await expect(panel.locator("#library")).toContainText("示例大学");
    await job.locator("#education .link-edit").click();
    await panel.locator("#form-tab").click();
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    await panel.locator("#draft-tools summary").click();
    await expect(panel.locator("#draft-restore")).toBeEnabled();
    await panel.locator("#draft-restore").click();
    await expect(job.locator(".school-name-select input")).toHaveValue("另一所大学");
    await expect(job.locator(".ui-cascader-label")).toHaveText("本科 / 全日制");
    await expect(job.locator(".scope-select .ui-select-selected-value")).toHaveText(["2020", "2024"]);
    await expect(panel.locator("#version")).toHaveValue(String(version.id));
    await panel.locator("#undo").click();
    await expect(job.locator(".form-item-eduDescription textarea")).toHaveValue("");
    await expect(panel.locator("#status")).toHaveText("已撤销 1 项");
    await panel.locator("#undo").click();
    await expect(panel.locator("#status")).toContainText("手动清空");
    await expect(job.locator(".school-name-select input")).toHaveValue("另一所大学");
    await expect(job.locator("body")).not.toHaveAttribute("data-submitted", "true");
  } finally {
    await context.close();
    if (path.dirname(extension) !== path.resolve(os.tmpdir()) || !path.basename(extension).startsWith("resume-life-boss-extension-")) throw new Error("Unsafe cleanup");
    fs.rmSync(extension, { recursive: true, force: true });
  }
});

test("BOSS 工作行业与项目在真实扩展中填写和恢复草稿，编辑项目保留原有内容", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "工作项目适配简历", modules: {
    basic: { name: "经历示例" }, work: [
      { id: "earlier", company: "第一家公司", title: "助理", start: "2010-01", end: "2013-12", description: "早期工作内容" },
      { id: "current", company: "示例科技有限公司", title: "开发工程师", start: "2014-03", end: "至今", description: "负责示例系统开发" },
    ], projects: [
      { id: "project1", name: "示例平台", role: "负责人", start: "2024-06", end: "2025-02", description: "实现平台功能" },
      { id: "project2", name: "另一个项目", role: "开发", start: "2025-03", end: "2026-01", description: "其他项目内容" },
    ],
  } } });
  expect(created.status()).toBe(201); const { id } = await created.json(); const version = await publishResume(request, id);
  // Only the intercepted fixture origin is granted to this temporary extension copy.
  const extension = fs.mkdtempSync(path.join(os.tmpdir(), "resume-life-boss-extension-"));
  fs.cpSync(path.resolve("chrome-extension"), extension, { recursive: true });
  const manifestPath = path.join(extension, "manifest.json"), manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.host_permissions.push("https://www.zhipin.com/*"); fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension] });
  try {
    await context.addCookies((await request.storageState()).cookies);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const settings = await context.newPage(); await settings.goto(new URL("options.html", worker.url()).href);
    await settings.locator("input").fill(base); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
    const url = "https://www.zhipin.com/web/geek/resume";
    let formHtml = bossExperienceHtml + bossIndustryHtml;
    await context.route(url, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: formHtml }));
    const job = await context.newPage(); await job.goto(url); await job.evaluate(installBossExperienceControls); await invoke(worker, job, false);
    const getPanel = () => job.frames().find(frame => frame.url().includes("/panel.html#"));
    await expect.poll(() => Boolean(getPanel())).toBe(true); let panel = getPanel()!;
    await panel.locator("#resume").selectOption(String(id));
    await expect(panel.locator("#version")).toHaveValue(String(version.id));
    await panel.getByLabel("添加工作经历对应的简历条目").selectOption({ label: "示例科技有限公司" });
    await panel.getByLabel("添加项目经历对应的简历条目").selectOption({ label: "示例平台" });
    const industry = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "所属行业", exact: true }) });
    await industry.getByRole("button", { name: "修改本次填写" }).click();
    await industry.getByLabel("所属行业本次填写内容").fill("计算机软件");
    await expect(panel.locator("#preflight-status")).toContainText("可填写 10 项，需修正 0 项");
    await expect(job.locator(".datepicker-pannel:visible")).toHaveCount(0);
    await expect(job.locator(".industry-dialog")).toBeHidden();
    await panel.locator("#fill").click();
    await expect(panel.locator("#status")).toHaveText("已填入 10 项");
    await expect(job.locator(".industry-container input")).toHaveValue("计算机软件");
    await expect(job.locator(".industry-dialog")).toHaveAttribute("data-selected-category", "互联网/AI");
    await expect(job.locator(".industry-dialog")).toBeHidden();
    await expect(job.locator("#history .ui-suggest")).toHaveAttribute("data-selected", "true");
    await expect(job.locator("#history .ui-suggest input")).toHaveValue("示例科技有限公司");
    await expect(job.locator("#history .datepicker-wrap input").first()).toHaveValue("2014-03");
    await expect(job.locator("#history .prefix-totoday")).toBeVisible();
    await expect(job.locator("#project .datepicker-wrap input").first()).toHaveValue("2024-06");
    await expect(job.locator("#project .datepicker-wrap input").last()).toHaveValue("2025-02");
    await expect(job.locator("#history textarea").first()).toHaveValue("负责示例系统开发");
    await expect(job.locator("#project textarea").first()).toHaveValue("实现平台功能");
    await expect(job.locator("#history textarea").last()).toHaveValue("");
    await expect(job.locator("#project textarea").last()).toHaveValue("");
    await expect(job.locator("input[placeholder='选择职位名称']")).toHaveValue("");
    await expect(job.locator("body")).not.toHaveAttribute("data-submitted", "true");
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-save").click();
    await expect(panel.locator("#draft-restore")).toBeEnabled();
    await job.reload(); await job.evaluate(installBossExperienceControls); await invoke(worker, job, false);
    await expect.poll(() => Boolean(getPanel())).toBe(true); panel = getPanel()!;
    await panel.locator("#draft-tools summary").click(); await expect(panel.locator("#draft-restore")).toBeEnabled();
    await panel.locator("#draft-restore").click();
    await expect(job.locator(".industry-container input")).toHaveValue("计算机软件");
    await expect(job.locator("#history .datepicker-wrap input").first()).toHaveValue("2014-03");
    await expect(job.locator("#history .prefix-totoday")).toBeVisible();
    await expect(job.locator("#project .datepicker-wrap input").last()).toHaveValue("2025-02");
    await expect(job.locator("#project textarea").first()).toHaveValue("实现平台功能");
    await expect(panel.locator("#version")).toHaveValue(String(version.id));
    await expect(job.locator("body")).not.toHaveAttribute("data-submitted", "true");
    formHtml = bossProjectEditHtml;
    await job.reload(); await job.evaluate(installBossExperienceControls);
    await job.locator("#project").evaluate(root => {
      const inputs = root.querySelectorAll<HTMLInputElement>(".form-item input");
      inputs[0]!.value = "原有项目"; inputs[1]!.value = "原有角色"; inputs[3]!.value = "2023-03"; inputs[4]!.value = "2026-12";
      root.querySelector<HTMLTextAreaElement>("textarea")!.value = "原有项目描述";
      for (const link of root.querySelectorAll<HTMLAnchorElement>(".item-primary .link-edit")) link.onclick = () => {
        const first = link.closest("li")!.getAttribute("data-scroll") === "example-project-a";
        inputs[0]!.value = first ? "原有项目" : "另一个项目";
        root.querySelector<HTMLTextAreaElement>("textarea")!.value = first ? "原有项目描述" : "";
        root.querySelectorAll<HTMLTextAreaElement>("textarea")[1]!.value = "";
        root.querySelector<HTMLElement>(".item-primary")!.style.display = "none";
        root.querySelector<HTMLElement>(".item-form")!.hidden = false;
      };
    });
    await invoke(worker, job, false); await expect.poll(() => Boolean(getPanel())).toBe(true); panel = getPanel()!;
    const showProjects = () => job.locator("#project").evaluate(root => {
      root.querySelector<HTMLElement>(".item-primary")!.style.display = "";
      root.querySelector<HTMLElement>(".item-form")!.hidden = true;
    });
    await showProjects(); await job.locator('[data-scroll="example-project-a"] .link-edit').click();
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    await panel.getByLabel("编辑项目经历对应的简历条目").selectOption({ label: "示例平台" });
    const achievement = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "项目业绩（选填）", exact: true }) });
    await achievement.getByRole("button", { name: "修改本次填写" }).click();
    await achievement.getByLabel("项目业绩（选填）本次填写内容").fill("独立补充项目业绩");
    await panel.locator("#fill").click(); await expect(panel.locator("#status")).toHaveText("已填入 1 项");
    await expect(job.locator("#project .form-item input").first()).toHaveValue("原有项目");
    await expect(job.locator("#project textarea").first()).toHaveValue("原有项目描述");
    await expect(job.locator("#project textarea").last()).toHaveValue("独立补充项目业绩");
    await expect(job.locator("#project .prefix-totoday")).toBeVisible();
    await expect(job.locator("body")).not.toHaveAttribute("data-submitted", "true");
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-auto").uncheck();
    await panel.locator("#draft-save").click(); await expect(panel.locator("#status")).toContainText("草稿已保存");
    await showProjects(); await job.locator('[data-scroll="example-project-b"] .link-edit').click();
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    await expect(panel.getByLabel("编辑项目经历对应的简历条目")).toHaveValue("");
    await panel.locator("#draft-restore").click(); await expect(panel.locator("#status")).toContainText("已恢复 0 项");
    await expect(job.locator("#project textarea").first()).toHaveValue("");
    await expect(job.locator("#project textarea").last()).toHaveValue("");
    await job.locator("#project textarea").last().fill("独立补充项目业绩");
    await panel.locator("#undo").click(); await expect(panel.locator("#status")).toContainText("已撤销");
    await expect(job.locator("#project textarea").last()).toHaveValue("独立补充项目业绩");
    await panel.getByLabel("编辑项目经历对应的简历条目").selectOption({ label: "另一个项目" });
    await panel.locator("#fill").click(); await expect(panel.locator("#status")).toHaveText("已填入 1 项");
    await expect(job.locator("#project textarea").first()).toHaveValue("其他项目内容");
    await showProjects(); await job.locator('[data-scroll="example-project-a"] .link-edit').click();
    await panel.locator("#scan").click(); await expect(panel.locator("#status")).toContainText("已重新识别");
    await panel.locator("#draft-restore").click();
    await expect(job.locator("#project textarea").last()).toHaveValue("独立补充项目业绩");
    await expect(job.locator("#project textarea").first()).toHaveValue("原有项目描述");
    await panel.locator("#undo").click(); await expect(panel.locator("#status")).toContainText("已撤销 1 项");
    await expect(job.locator("#project textarea").last()).toHaveValue("");
    await expect(job.locator("#project textarea").first()).toHaveValue("原有项目描述");
    await expect(job.locator("body")).not.toHaveAttribute("data-submitted", "true");
  } finally {
    await context.close();
    if (path.dirname(extension) !== path.resolve(os.tmpdir()) || !path.basename(extension).startsWith("resume-life-boss-extension-")) throw new Error("Unsafe cleanup");
    fs.rmSync(extension, { recursive: true, force: true });
  }
});

test("原生侧栏从浮窗打开并绑定目标标签，切换标签不会误填", async ({ request }) => {
  const created = await request.post("/api/resumes", { data: { title: "侧栏简历", modules: { basic: { name: "侧栏用户" } } } });
  const { id } = await created.json(); const version = await publishResume(request, id);
  const application = await (await request.post("/api/applications", { data: { company: "侧栏公司", role: "开发",
    source_url: base + "/sidebar-job", resume_id: id, resume_version_id: version.id } })).json();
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
    await expect.poll(() => sideEvaluate('document.querySelector("#followup-form").inert')).toBe(false);
    await sideEvaluate('document.querySelector("#task-title").value = "侧栏跟进"; document.querySelector("#followup-form").requestSubmit()');
    await expect.poll(() => sideEvaluate('document.querySelector("#followup-status").textContent')).toBe("已保存到看板待办");
    const preparation = await (await request.get(`/api/applications/${application.id}/preparation`)).json();
    expect(preparation.tasks).toMatchObject([{ title: "侧栏跟进", done: false }]);
    const next = await context.newPage(); await next.goto(base + "/sidebar-job-next"); await next.bringToFront();
    await sideEvaluate('document.querySelector("#scan").click()');
    await expect.poll(() => sideEvaluate('document.querySelector("#status").textContent')).toContain("上一网页");
    await expect(next.locator("#name")).toHaveValue("");
    await sideEvaluate('document.querySelector("#followup-tasks input").click()');
    await expect.poll(() => sideEvaluate('document.querySelector("#followup-status").textContent')).toContain("上一网页");
    expect((await (await request.get(`/api/applications/${application.id}/preparation`)).json()).tasks[0].done).toBe(false);
    await settings.locator('select[name="mode"]').selectOption("side"); await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings.locator("output")).toHaveText("已保存");
  } finally { await context.close(); }
});
