import fs from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { resumeAutofillGroups } from "../resume-autofill";
import type { ModuleData } from "../modules";
import { bossEducationHtml, installBossEducationControls } from "../../../tests/support/boss-education";
import { bossExperienceHtml, bossIndustryHtml, bossProjectEditHtml, installBossExperienceControls } from "../../../tests/support/boss-experience";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

async function formPage(html: string, history?: unknown, url = "about:blank") {
  const page = await browser.newPage();
  if (url === "about:blank") await page.setContent(html);
  else { await page.route(url, route => route.fulfill({ contentType: "text/html; charset=utf-8", body: html })); await page.goto(url); }
  await page.evaluate(() => Object.assign(window, { chrome: { runtime: {
    id: "fixture", getURL: (file: string) => "https://extension.test/" + file,
    onMessage: { addListener: (listener: unknown) => Reflect.set(window, "formListener", listener) },
  } } }));
  await page.addScriptTag({ content: fs.readFileSync("chrome-extension/form.js", "utf8") });
  const send = (message: object, ticket = "fixture") => page.evaluate(({ message, ticket }) => new Promise<unknown>(resolve => {
    Reflect.get(window, "formListener")({ channel: "resume-life:form", ...message, ticket }, { id: "fixture" }, resolve);
  }), { message, ticket });
  await send({ action: "open", href: url, history });
  return { page, send };
}
type Scan = { fields: { id: string; fingerprint: string; label: string; key: string; reason: string }[] };
const source = { resume: 1, version: 11, label: "测试简历 · V1" };

it("预检暴露长度、格式和日期问题，不触发网页输入或改变历史", async () => {
  const { page, send } = await formPage('<label>姓名<input maxlength="3" required></label>' +
    '<label>邮箱<input type="email"></label><label>工作内容<textarea minlength="4"></textarea></label>' +
    '<label>入职时间<input type="month"></label>');
  try {
    await page.evaluate(() => {
      Reflect.set(window, "inputEvents", 0);
      for (const name of ["input", "change"]) document.addEventListener(name, () => Reflect.set(window, "inputEvents", Reflect.get(window, "inputEvents") + 1));
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    const values = ["超过三个字", "bad-email", "短", "2026-13"];
    const result = await send({ action: "preflight", entries: fields.map((field, i) => ({ ...field, value: values[i] })) }) as { results: { reason: string }[] };
    expect(result.results[0]!.reason).toContain("5 / 3");
    expect(result.results[1]!.reason).toContain("网页校验未通过");
    expect(result.results[2]!.reason).toContain("至少需要 4 字");
    expect(result.results[3]!.reason).toContain("网页校验未通过");
    expect(await page.locator("input,textarea").evaluateAll(els => els.map(el => (el as HTMLInputElement).value))).toEqual(["", "", "", ""]);
    expect(await send({ action: "scan" })).toMatchObject({ history: [], fields: [{ constraints: { maxLength: 3, required: true } }, {}, {}, {}] });
    expect(await send({ action: "preflight", entries: [{ ...fields[3], value: "2026年12月" }] }))
      .toMatchObject({ results: [{ reason: "" }] });
    expect(await page.evaluate(() => Reflect.get(window, "inputEvents"))).toBe(0);
  } finally { await page.close(); }
});

it("下拉预检不展开选项，支持按钮组合框并检查原生选项匹配", async () => {
  const { page, send } = await formPage('<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>' +
    '<div id="degrees" hidden><div role="option">本科</div></div>' +
    '<label>性别<select><option value="">请选择</option><option value="male">男</option></select></label>');
  try {
    await page.locator("button").evaluate((button: HTMLButtonElement) => { button.onclick = () => { document.getElementById("degrees")!.hidden = false; }; });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(await send({ action: "preflight", entries: fields.map((field, i) => ({ ...field, value: i ? "男" : "本科" })) }))
      .toMatchObject({ results: [{ reason: "" }, { reason: "" }] });
    expect(await page.locator("#degrees").isHidden()).toBe(true);
    expect(await page.locator("select").inputValue()).toBe("");
    expect(await send({ action: "preflight", entries: [{ ...fields[1], value: "女" }] }))
      .toMatchObject({ results: [{ reason: "选项不匹配" }] });
  } finally { await page.close(); }
});

it("预检保持敏感字段和字段身份校验，不能靠编辑内容绕过", async () => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label><label>身份证<input></label>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await page.locator("#name").evaluate(el => { el.setAttribute("aria-label", "密码"); });
    const result = await send({ action: "preflight", entries: fields.map(field => ({ ...field, value: "测试" })) });
    expect(result).toMatchObject({ results: [{ reason: "本人填写" }, { reason: "本人填写" }] });
  } finally { await page.close(); }
});

it.each([false, true])("普通填入不会因草稿扫描而认领改变用途的字段，扫描发生在检查点：%s", async checkpoint => {
  const { page, send } = await formPage('<section id="work"><label><span id="caption">公司</span><input id="entry"></label></section>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await page.evaluate(checkpoint => {
      const change = () => {
        if (checkpoint) document.getElementById("work")!.id = "another-work";
        else document.getElementById("caption")!.textContent = "学校";
        Reflect.get(window, "formListener")({ channel: "resume-life:form", ticket: "fixture", action: "snapshot" }, { id: "fixture" }, () => {});
      };
      if (checkpoint) Reflect.get(window, "chrome").runtime.sendMessage = async () => { change(); return { value: true }; };
      else change();
    }, checkpoint);
    expect(await send({ action: "fill", checkpoint, source,
      entries: [{ id: fields[0]!.id, fingerprint: fields[0]!.fingerprint, value: "示例科技有限公司" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }], history: [] });
    expect(await page.locator("input").inputValue()).toBe("");
  } finally { await page.close(); }
});

it("普通填入等待下拉选项时重新校验原字段身份", async () => {
  const { page, send } = await formPage('<section id="work"><label>公司<input role="combobox" readonly aria-controls="choices"></label></section>' +
    '<div id="choices" role="listbox" hidden><div role="option">甲公司</div></div>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>("input")!, choices = document.getElementById("choices")!;
      input.onclick = () => { document.getElementById("work")!.id = "another-work"; choices.hidden = false; };
      choices.onclick = () => { input.value = "甲公司"; choices.hidden = true; };
    });
    expect(await send({ action: "fill", source, entries: [{ id: fields[0]!.id, fingerprint: fields[0]!.fingerprint, value: "甲公司" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }], history: [] });
    expect(await page.locator("input").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each([false, true])("栏目 ID 不变但用途改变时拒绝旧的描述字段，恢复草稿：%s", async restore => {
  const { page, send } = await formPage('<section id="experience"><h3>工作经历</h3><label>描述<textarea></textarea></label></section>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await page.locator("h3").evaluate(el => { el.textContent = "教育经历"; });
    await send({ action: "snapshot" });
    expect(await send({ action: "fill", restore, source, entries: [{ id: fields[0]!.id, fingerprint: fields[0]!.fingerprint, value: "旧工作内容" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }], history: [] });
    expect(await page.locator("textarea").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each([false, true])("嵌入页地址改变后不恢复其他岗位草稿，页面自行导航：%s", async selfNavigation => {
  const { page, send } = await formPage('<iframe id="application"></iframe>', undefined, "https://jobs.test/outer");
  try {
    await page.route("https://jobs.test/job-*", route => route.fulfill({ contentType: "text/html; charset=utf-8",
      body: '<label>申请原因<textarea id="reason"></textarea></label>' }));
    await page.locator("iframe").evaluate(el => { el.setAttribute("src", "/job-a"); });
    const frame = page.frames().find(frame => frame.parentFrame())!;
    await frame.waitForURL("https://jobs.test/job-a");
    await frame.locator("textarea").fill("只用于岗位 A 的原因");
    const draft = await send({ action: "snapshot" }) as { values: { fingerprint: string; value: string }[] };
    if (selfNavigation) await frame.goto("https://jobs.test/job-b");
    else await page.locator("iframe").evaluate(el => { el.setAttribute("src", "/job-b"); });
    await frame.waitForURL("https://jobs.test/job-b");
    const current = (await send({ action: "scan" }) as Scan).fields[0]!;
    expect(await send({ action: "fill", restore: true, source, entries: [{ ...draft.values[0], id: current.id }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }], history: [] });
    expect(await frame.locator("textarea").inputValue()).toBe("");
    await frame.goto("https://jobs.test/job-a");
    const original = (await send({ action: "scan" }) as Scan).fields[0]!;
    expect(await send({ action: "fill", restore: true, source, entries: [{ ...draft.values[0], id: original.id }] }))
      .toMatchObject({ results: [{ reason: "" }] });
    expect(await frame.locator("textarea").inputValue()).toBe("只用于岗位 A 的原因");
  } finally { await page.close(); }
});

it.each(["www.zhipin.com", "c.liepin.com"])("%s 编辑字段支持站内标签和只读输入式下拉，未关联选项保持手动", async host => {
  const { page, send } = await formPage('<div class="resume-item"><h3>工作经历</h3>' +
    '<div class="form-row"><div class="item-label">公司名称</div><input id="company"></div>' +
    '<div class="ant-c-form-item"><div class="ant-c-form-item-label">职位名称</div><input id="title"></div></div>' +
    '<div class="form-item"><div class="form-label">学历</div><div class="ant-c-select"><input id="degree" role="combobox" readonly aria-controls="choices"></div></div>' +
    '<div id="choices" role="listbox" hidden><div role="option">本科</div></div>' +
    '<div class="form-item"><div class="item-label">现居住地</div><div class="dropdown-select"><input id="city"></div></div>', undefined, 'https://' + host + '/resume');
  try {
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>("#degree")!, list = document.querySelector<HTMLElement>("#choices")!;
      input.onclick = () => { list.hidden = false; };
      list.onclick = () => { input.value = "本科"; list.hidden = true; };
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.map(field => [field.label, field.key])).toEqual([["公司名称", "company"], ["职位名称", "title"], ["学历", "degree"], ["现居住地", "location"]]);
    expect(fields[3]!.reason).toBe("请手动选择");
    await send({ action: "fill", source, entries: [{ id: fields[2]!.id, value: "本科" }] });
    expect(await page.locator("#degree").inputValue()).toBe("本科");
  } finally { await page.close(); }
});

it.each([
  { url: "https://www.zhipin.com/job_detail/example.html", body: '<div class="job-banner"><h1>前端工程师</h1><span class="salary">元</span><a class="text-city">西安</a></div><div class="sider-company"><div class="company-info"><a>甲公司</a></div></div><div class="job-detail-section"><div class="job-sec-text">维护前端。登录查看完整内容</div></div>', expected: { role: "前端工程师", company: "甲公司", location: "西安", salary_range: "", warning: expect.stringContaining("部分内容") } },
  { url: "https://www.liepin.com/a/123.shtml", body: '<div class="job-apply-content"><span class="job-title">前端开发</span><span class="salary">25-45k·15薪</span><div class="job-properties"><span>深圳</span></div></div><div class="title-box"><a href="/company/99">猎头机构</a></div><dl class="paragraph"><dt>职位介绍</dt><dd>维护前端</dd></dl>', expected: { role: "前端开发", company: "", location: "深圳", jd: "维护前端", salary_range: "25-45k·15薪", warning: expect.stringContaining("雇主") } },
  { url: "https://www.liepin.com/job/123.shtml", body: '<div class="job-apply-content"><span class="job-title">后端开发</span></div><div class="title-box"><a href="/company/99">· 乙公司</a></div><dl class="paragraph"><dt>职位介绍</dt><dd>维护后端</dd></dl><div class="job-detail-box"><a href="/company/100">推荐公司</a></div>', expected: { role: "后端开发", company: "乙公司", jd: "维护后端", warning: "" } },
])("两站职位采集不混入推荐职位或猎头机构：$url", async ({ url, body, expected }) => {
  const page = await browser.newPage();
  try {
    await page.route(url, route => route.fulfill({ contentType: "text/html; charset=utf-8", body })); await page.goto(url);
    await page.evaluate(() => {
      const event = { addListener: () => {} };
      Object.assign(window, { chrome: { storage: { session: {} }, runtime: { onInstalled: event, onMessage: event },
        action: { onClicked: event }, contextMenus: { onClicked: event }, tabs: { onRemoved: event } } });
    });
    await page.addScriptTag({ content: fs.readFileSync("chrome-extension/worker.js", "utf8") });
    expect(await page.evaluate(() => Reflect.get(window, "selectedJob")(true))).toMatchObject(expected);
  } finally { await page.close(); }
});

async function bossEducationPage() {
  const fixture = await formPage(bossEducationHtml, undefined, "https://www.zhipin.com/web/geek/resume");
  await fixture.page.evaluate(installBossEducationControls);
  return fixture;
}

it("BOSS 教育编辑存档识别年份、选填标签、必填与页面字数上限", async () => {
  const { page, send } = await bossEducationPage();
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.map(field => field.key)).toEqual(["degree", "school", "field", "start", "end", "description", "", ""]);
    expect(fields.map(field => field.reason)).toEqual(Array(8).fill(""));
    expect(fields[1]).toMatchObject({ constraints: { required: true } });
    expect(fields[3]).toMatchObject({ label: "入学年份", type: "education", kind: "combobox" });
    expect(fields[4]).toMatchObject({ label: "毕业年份", type: "education", kind: "combobox" });
    expect(fields[5]).toMatchObject({ constraints: { maxLength: 3000 } });
    expect(fields[7]).toMatchObject({ constraints: { maxLength: 600 } });
    expect(await send({ action: "preflight", entries: [
      { ...fields[0], value: "本科" }, { ...fields[3], value: "2020-13" }, { ...fields[5], value: "字".repeat(3001) },
    ] })).toMatchObject({ results: [{ reason: expect.stringContaining("学制") }, { reason: expect.stringContaining("年份") }, { reason: expect.stringContaining("3001 / 3000") }] });
    expect(await page.locator(".ui-cascader .ui-select-dropdown").isVisible()).toBe(false);
    expect(await page.locator(".school-name-select input").inputValue()).toBe("");
    expect(await send({ action: "scan" })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it("BOSS 教育填写学校候选、学历学制及年份，不提交且保留撤销来源", async () => {
  const { page, send } = await bossEducationPage();
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    const values = ["本科 / 非全日制", "示例大学", "计算机科学与技术", "2020-09", "2024年6月", "在校经历内容"];
    expect(await send({ action: "fill", source, entries: fields.slice(0, 6).map((field, i) => ({ ...field, value: values[i] })) }))
      .toMatchObject({ results: Array.from({ length: 6 }, () => ({ reason: "" })) });
    expect(await page.locator(".ui-cascader-label").textContent()).toBe("本科 / 非全日制");
    expect(await page.locator(".school-name-select").getAttribute("data-selected")).toBe("true");
    expect(await page.locator(".scope-select .ui-select-selected-value").allTextContents()).toEqual(["2020", "2024"]);
    expect(await page.locator("body").getAttribute("data-submitted")).toBeNull();
    expect(await send({ action: "snapshot" })).toMatchObject({ values: expect.arrayContaining([
      expect.objectContaining({ value: "示例大学", source }), expect.objectContaining({ value: "2020", source }),
    ]) });
    expect(await send({ action: "undo" })).toMatchObject({ results: [
      ...Array.from({ length: 5 }, () => ({ reason: expect.stringContaining("手动清空") })), { reason: "" },
    ] });
    expect(await page.locator(".form-item-eduDescription textarea").inputValue()).toBe("");
  } finally { await page.close(); }
});

it("BOSS 教育从展示态进入编辑后，草稿可跨页面匹配原条目", async () => {
  const first = await bossEducationPage(), second = await bossEducationPage();
  try {
    for (const { page, send } of [first, second]) {
      await page.locator("#education").evaluate(root => {
        root.classList.remove("resume-education");
        root.querySelector<HTMLElement>(".item-primary")!.style.display = "";
        root.querySelector<HTMLElement>(".item-form")!.hidden = true;
      });
      await send({ action: "scan" });
      await page.locator("#education .link-edit").click();
    }
    const field = (await first.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await first.send({ action: "fill", source, entries: [{ ...field, value: "在校项目实践" }] });
    const draft = (await first.send({ action: "snapshot" }) as { values: object[] }).values[0]!;
    const current = (await second.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    expect(await second.send({ action: "fill", restore: true, source, entries: [{ ...draft, id: current.id }] }))
      .toMatchObject({ results: [{ reason: "" }] });
    expect(await second.page.locator(".form-item-eduDescription textarea").inputValue()).toBe("在校项目实践");
  } finally { await first.page.close(); await second.page.close(); }
});

it.each([0, 2])("BOSS 教育学校候选有 %s 项时清除未选择的查询，允许重试", async matches => {
  const { page, send } = await bossEducationPage();
  try {
    await page.locator(".school-name-select").evaluate((root, matches) => { (root as HTMLElement).dataset.matches = String(matches); }, matches);
    const school = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "school")!;
    expect(await send({ action: "fill", source, entries: [{ ...school, value: "示例大学" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("手动选择") }], history: [] });
    expect(await page.locator(".school-name-select").getAttribute("data-selected")).toBeNull();
    expect(await page.locator(".school-name-select input").inputValue()).toBe("");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [] });
  } finally { await page.close(); }
});

it("BOSS 教育已有学历与年份不覆盖，年份选择只使用自身列表", async () => {
  const { page, send } = await bossEducationPage();
  try {
    await page.locator(".ui-cascader-label").evaluate(el => { el.textContent = "硕士 / 全日制"; });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields[0]!.reason).toBe("已有内容");
    expect(await send({ action: "fill", source, entries: [{ ...fields[3], value: "2024" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("手动选择") }] });
    expect(await page.locator(".scope-select .ui-select-selected-value").allTextContents()).toEqual(["", ""]);
    expect(await page.locator(".scope-select input[type=hidden]").first().inputValue()).toBe("");
    await page.locator(".scope-select .ui-select-selected-value").first().evaluate(el => { el.textContent = "2019"; });
    expect(await send({ action: "fill", source, entries: [{ ...fields[3], value: "2020" }] }))
      .toMatchObject({ results: [{ reason: "已有内容" }] });
    expect(await page.locator(".scope-select .ui-select-selected-value").first().textContent()).toBe("2019");
  } finally { await page.close(); }
});

it("BOSS 教育联动清空先填的年份时报告失败", async () => {
  const { page, send } = await bossEducationPage();
  try {
    await page.locator(".scope-select").last().evaluate(root => root.addEventListener("click", event => {
      if ((event.target as Element).matches(".ui-select-item")) document.querySelector(".scope-select .ui-select-selected-value")!.textContent = "";
    }));
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(await send({ action: "fill", source, entries: [{ ...fields[3], value: "2020" }, { ...fields[4], value: "2024" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("联动") }, { reason: "" }] });
  } finally { await page.close(); }
});

it.each(["ready", "edited", "reopened"])("BOSS 教育异步学校候选校验当前字段与会话：%s", async mode => {
  const { page, send } = await bossEducationPage();
  try {
    await page.locator(".school-name-select").evaluate(root => { (root as HTMLElement).dataset.deferred = "true"; });
    const school = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "school")!;
    const pending = send({ action: "fill", source, entries: [{ ...school, value: "示例大学" }] });
    await page.locator(".school-name-select[data-queried=true]").waitFor();
    if (mode === "reopened") await send({ action: "open", href: page.url() }, "replacement");
    await page.locator(".school-name-select").evaluate((root, mode) => {
      Reflect.get(root, "showCandidates")();
      if (mode === "edited") root.querySelector<HTMLInputElement>("input")!.value = "用户修改";
    }, mode);
    expect(await pending).toMatchObject({ results: [{ reason: mode === "ready" ? "" : mode === "edited" ? "已有内容" : "网页或助手已切换" }] });
    expect(await page.locator(".school-name-select").getAttribute("data-selected")).toBe(mode === "ready" ? "true" : null);
    expect(await page.locator(".school-name-select input").inputValue()).toBe(mode === "edited" ? "用户修改" : "示例大学");
  } finally { await page.close(); }
});

it.each(["学校", "公司"])("BOSS %s 候选等待期间清空查询后可撤销并立即重试", async kind => {
  const { page, send } = await (kind === "学校" ? bossEducationPage() : bossExperiencePage());
  try {
    const root = page.locator(".ui-suggest").first(), input = root.locator("input");
    await input.evaluate((input: HTMLInputElement) => {
      input.oninput = () => { (input.closest(".ui-suggest") as HTMLElement).dataset.queried = "true"; };
    });
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === (kind === "学校" ? "school" : "company"))!;
    const value = kind === "学校" ? "示例大学" : "示例科技有限公司";
    const pending = send({ action: "fill", source, entries: [{ ...field, value }] });
    await page.locator(".ui-suggest[data-queried=true]").waitFor();
    await input.fill("");
    expect(await pending).toMatchObject({ results: [{ reason: "字段已修改，请核对后重试" }], history: [] });
    expect(await input.inputValue()).toBe("");
    expect(await root.getAttribute("data-selected")).toBeNull();
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [], skipped: [] });
    expect(await send({ action: "undo" })).toMatchObject({ history: [] });
    await page.evaluate(kind === "学校" ? installBossEducationControls : installBossExperienceControls);
    expect(await send({ action: "fill", source, entries: [{ ...field, value }] }))
      .toMatchObject({ results: [{ reason: "" }] });
    expect(await root.getAttribute("data-selected")).toBe("true");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [expect.objectContaining({ value, source })], skipped: [] });
  } finally { await page.close(); }
});

it("BOSS 教育学校候选点击后没有确认时保留失败与来源", async () => {
  const { page, send } = await bossEducationPage();
  try {
    await page.locator(".school-name-select input").evaluate(input => {
      input.addEventListener("input", () => {
        input.closest(".ui-suggest")!.querySelectorAll<HTMLElement>(".ui-dropmenu-list-item").forEach(option => { option.onclick = null; });
      }, { once: true });
    });
    const school = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "school")!;
    expect(await send({ action: "fill", source, entries: [{ ...school, value: "示例大学" }] }))
      .toMatchObject({ results: [{ reason: "网页未确认下拉选择，请手动核对" }], history: [{ source }] });
    expect(await page.locator(".school-name-select").getAttribute("data-selected")).toBeNull();
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [] });
    expect(await send({ action: "fill", restore: true, source, entries: [{ ...school, value: "示例大学" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("未确认") }] });
    await page.locator(".school-name-select input").fill("");
    await send({ action: "scan" });
    await page.evaluate(installBossEducationControls);
    expect(await send({ action: "fill", source, entries: [{ ...school, value: "另一所大学" }] }))
      .toMatchObject({ results: [{ reason: "" }] });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [expect.objectContaining({ value: "另一所大学", source })] });
  } finally { await page.close(); }
});

it("BOSS 教育控件规则不应用于其他域名", async () => {
  const { page, send } = await formPage(bossEducationHtml, undefined, "https://example.test/resume");
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.some(field => field.key === "start" || field.key === "end")).toBe(false);
    expect(fields[0]!.reason).toBe("只读");
  } finally { await page.close(); }
});

async function bossExperiencePage(html = bossExperienceHtml) {
  const fixture = await formPage(html, undefined, "https://www.zhipin.com/web/geek/resume");
  await fixture.page.evaluate(installBossExperienceControls);
  return fixture;
}

it("BOSS 工作和项目存档区分起止日期，业绩不重复映射描述，职位与技能保留手动", async () => {
  const { page, send } = await bossExperiencePage();
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.map(field => field.key)).toEqual(["company", "", "", "title", "start", "end", "description", "", "", "project", "role", "", "start", "end", "description", ""]);
    expect(fields[1]).toMatchObject({ reason: "", kind: "combobox" });
    expect(fields[3]!.reason).toBe("请手动选择");
    expect(fields[8]!.reason).toBe("请手动选择");
    expect(fields[4]).toMatchObject({ label: "入职时间", type: "work", kind: "combobox" });
    expect(fields[5]).toMatchObject({ label: "离职时间", type: "work", kind: "combobox" });
    expect(fields[12]).toMatchObject({ label: "开始时间", type: "projects", kind: "combobox" });
    expect(fields[13]).toMatchObject({ label: "结束时间", type: "projects", kind: "combobox" });
    expect(fields[6]).toMatchObject({ constraints: { maxLength: 3000, required: true } });
    expect(fields[7]).toMatchObject({ constraints: { maxLength: 1000 } });
    expect(await send({ action: "preflight", entries: [
      { ...fields[4], value: "2026-13" }, { ...fields[4], value: "至今" }, { ...fields[13], value: "至今" },
      { ...fields[6], value: "字".repeat(3001) }, { ...fields[15], value: "字".repeat(1001) },
    ] })).toMatchObject({ results: [{ reason: expect.stringContaining("年月") }, { reason: expect.stringContaining("结束") }, { reason: "" },
      { reason: expect.stringContaining("3001 / 3000") }, { reason: expect.stringContaining("1001 / 1000") }] });
    expect(await page.locator(".datepicker-pannel:visible").count()).toBe(0);
    expect(await send({ action: "scan" })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it.each(["添加工作经历", "编辑工作经历"])("BOSS %s 选择公司候选与跨十年的月份，结束至今保留来源", async heading => {
  const { page, send } = await bossExperiencePage();
  try {
    await page.locator("#history .item-form h3").evaluate((el, heading) => { el.textContent = heading; }, heading);
    const fields = (await send({ action: "scan" }) as Scan).fields.slice(0, 9);
    const values: Record<string, string> = { company: "示例科技有限公司", start: "2014年3月", end: "至今", description: "负责示例系统开发" };
    expect(await send({ action: "fill", source, entries: fields.filter(field => values[field.key]).map(field => ({ ...field, value: values[field.key] })) }))
      .toMatchObject({ results: Array.from({ length: 4 }, () => ({ reason: "" })) });
    expect(await page.locator("#history .ui-suggest").getAttribute("data-selected")).toBe("true");
    expect(await page.locator("#history .datepicker-wrap").first().getAttribute("data-selected")).toBe("2014-03");
    expect(await page.locator("#history .prefix-totoday").isVisible()).toBe(true);
    expect(await page.locator("#history textarea").last().inputValue()).toBe("");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: expect.arrayContaining([
      expect.objectContaining({ label: "入职时间", value: "2014-03", source }), expect.objectContaining({ label: "离职时间", value: "至今", source }),
    ]) });
    expect(await page.locator("body").getAttribute("data-submitted")).toBeNull();
    expect(await send({ action: "undo" })).toMatchObject({ results: [
      ...Array.from({ length: 3 }, () => ({ reason: expect.stringContaining("手动清空") })), { reason: "" },
    ] });
  } finally { await page.close(); }
});

it("BOSS 项目日期通过年月控件确认，项目链接与业绩不误填", async () => {
  const { page, send } = await bossExperiencePage();
  try {
    const fields = (await send({ action: "scan" }) as Scan).fields.slice(9);
    const values: Record<string, string> = { project: "示例平台", role: "开发工程师", start: "2024/6", end: "2025-02", description: "实现项目功能" };
    expect(await send({ action: "fill", source, entries: fields.filter(field => values[field.key]).map(field => ({ ...field, value: values[field.key] })) }))
      .toMatchObject({ results: Array.from({ length: 5 }, () => ({ reason: "" })) });
    expect(await page.locator("#project .datepicker-wrap input").evaluateAll(els => els.map(el => (el as HTMLInputElement).value))).toEqual(["2024-06", "2025-02"]);
    expect(await page.locator("#project .datepicker-wrap").evaluateAll(els => els.map(el => (el as HTMLElement).dataset.selected))).toEqual(["2024-06", "2025-02"]);
    expect(await page.locator("#project textarea").last().inputValue()).toBe("");
    expect(await page.locator("#project input[placeholder*='github.com']").inputValue()).toBe("");
    expect(await page.locator(".datepicker-pannel:visible").count()).toBe(0);
    expect(await page.locator("body").getAttribute("data-submitted")).toBeNull();
  } finally { await page.close(); }
});

it("BOSS 工作编辑保护已有日期和至今显示，不把存档未保存的 value 当成现场空值", async () => {
  const { page, send } = await bossExperiencePage();
  try {
    await page.locator("#history").evaluate(root => {
      root.querySelector(".item-form h3")!.textContent = "编辑工作经历";
      root.querySelector<HTMLInputElement>(".ui-suggest input")!.value = "原有公司";
      const inputs = root.querySelectorAll<HTMLInputElement>(".datepicker-wrap input");
      inputs[0]!.value = "2024-03"; inputs[1]!.value = "2026-12";
      root.querySelector<HTMLElement>(".prefix-totoday")!.style.display = "inline";
      root.querySelector<HTMLTextAreaElement>("textarea")!.value = "原有工作内容";
    });
    const fields = (await send({ action: "scan" }) as Scan).fields.slice(0, 9).filter(field => ["company", "start", "end", "description"].includes(field.key));
    expect(fields.map(field => field.reason)).toEqual(Array(4).fill("已有内容"));
    expect(await send({ action: "fill", source, entries: fields.map(field => ({ ...field, value: "2020-01" })) }))
      .toMatchObject({ results: Array.from({ length: 4 }, () => ({ reason: "已有内容" })), history: [] });
    expect(await page.locator(".datepicker-pannel:visible").count()).toBe(0);
    expect(await send({ action: "snapshot" })).toMatchObject({ values: expect.arrayContaining([expect.objectContaining({ label: "离职时间", value: "至今" })]) });
  } finally { await page.close(); }
});

it.each([0, 2])("BOSS 公司候选有 %s 项时清除未选择的查询，不误报公司选择完成", async matches => {
  const { page, send } = await bossExperiencePage();
  try {
    await page.locator("#history .ui-suggest").evaluate((root, matches) => { (root as HTMLElement).dataset.matches = String(matches); }, matches);
    const field = (await send({ action: "scan" }) as Scan).fields[0]!;
    expect(await send({ action: "fill", source, entries: [{ ...field, value: "示例科技有限公司" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("手动选择") }], history: [] });
    expect(await page.locator("#history .ui-suggest").getAttribute("data-selected")).toBeNull();
    expect(await page.locator("#history .ui-suggest input").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["future", "disabled-month", "disabled-navigation", "stalled", "missing-menu", "unconfirmed", "before-start"])("BOSS 日期不可用或未确认时不直接写输入框：%s", async mode => {
  const { page, send } = await bossExperiencePage();
  try {
    await page.locator("#project .date-scope").evaluate((scope, mode) => {
      const roots = scope.querySelectorAll<HTMLElement>(".datepicker-wrap"), root = roots[0]!;
      if (mode === "disabled-month") root.dataset.disabledMonth = "2024-03";
      if (mode === "disabled-navigation") root.querySelector(".datepicker-year .prev")!.classList.add("disabled");
      if (mode === "stalled") root.dataset.stalled = "true";
      if (mode === "missing-menu") { root.querySelector<HTMLInputElement>("input")!.onclick = null; root.querySelectorAll(".datepicker-pannel").forEach(el => el.remove()); }
      if (mode === "unconfirmed") root.dataset.unconfirmed = "true";
      if (mode === "before-start") root.querySelector<HTMLInputElement>("input")!.value = "2024-06";
    }, mode);
    const fields = (await send({ action: "scan" }) as Scan).fields.slice(9);
    const field = fields.find(field => field.key === (mode === "before-start" ? "end" : "start"))!;
    const value = mode === "future" ? "2027-01" : ["disabled-navigation", "stalled"].includes(mode) ? "2014-03" : "2024-03";
    const result = await send({ action: "fill", source, entries: [{ ...field, value }] });
    expect(result).toMatchObject({ results: [{ reason: expect.stringContaining(mode === "unconfirmed" ? "未确认" : "手动选择") }] });
    expect(result).toMatchObject({ history: mode === "unconfirmed" ? [{ source, entries: [expect.objectContaining({ unsettled: expect.any(String) })] }] : [] });
    expect(await page.locator("#project .datepicker-wrap input").nth(mode === "before-start" ? 1 : 0).inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["changed-value", "changed-heading", "remounted"])("BOSS 年份翻页期间经历发生变化时终止：%s", async mode => {
  const { page, send } = await bossExperiencePage();
  try {
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "start")!;
    await page.locator("#history .datepicker-wrap").first().evaluate((root, mode) => {
      root.querySelector(".datepicker-year .prev")!.addEventListener("click", () => {
        if (mode === "changed-value") root.querySelector<HTMLInputElement>("input")!.value = "2018-09";
        if (mode === "changed-heading") root.closest(".item-form")!.querySelector("h3")!.textContent = "编辑工作经历";
        if (mode === "remounted") root.closest(".item-form")!.replaceWith(root.closest(".item-form")!.cloneNode(true));
      });
    }, mode);
    const result = await send({ action: "fill", source, entries: [{ ...field, value: "2014-03" }] });
    expect(result).toMatchObject({ results: [{ reason: mode === "changed-value" ? "已有内容" : mode === "changed-heading" ? "字段已变化" : "输入框不可用" }], history: [] });
    expect(await page.locator("#history .datepicker-wrap input").first().inputValue()).toBe(mode === "changed-value" ? "2018-09" : "");
  } finally { await page.close(); }
});

it("BOSS 项目结束时间清空开始时间后报告联动失败", async () => {
  const { page, send } = await bossExperiencePage();
  try {
    await page.locator("#project .datepicker-wrap").last().evaluate(root => root.addEventListener("click", event => {
      if ((event.target as Element).matches(".cell.month")) document.querySelector<HTMLInputElement>("#project .datepicker-wrap input")!.value = "";
    }));
    const fields = (await send({ action: "scan" }) as Scan).fields.slice(9).filter(field => ["start", "end"].includes(field.key));
    expect(await send({ action: "fill", source, entries: fields.map((field, index) => ({ ...field, value: index ? "2025-02" : "2024-03" })) }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("联动") }, { reason: "" }] });
  } finally { await page.close(); }
});

it("BOSS 重复工作编辑区不能用原草稿串填另一个条目", async () => {
  const { page, send } = await bossExperiencePage();
  try {
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "start")!;
    await page.locator("#history .item-form").evaluate(form => form.after(form.cloneNode(true)));
    expect(await send({ action: "fill", restore: true, source, entries: [{ ...field, value: "2024-03" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }], history: [] });
    expect(await page.locator("#history .datepicker-wrap input").evaluateAll(els => els.map(el => (el as HTMLInputElement).value))).toEqual(["", "", "", ""]);
  } finally { await page.close(); }
});

it("BOSS 行业预检不展开弹窗，正式分类与推荐重复时选择正式分类并保留来源", async () => {
  const { page, send } = await bossExperiencePage(bossExperienceHtml + bossIndustryHtml);
  try {
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.label === "所属行业")!;
    expect(field).toMatchObject({ reason: "", key: "", type: "work", kind: "combobox", constraints: { required: true } });
    expect(await send({ action: "preflight", entries: [{ ...field, value: "计算机软件" }] })).toMatchObject({ results: [{ reason: "" }] });
    expect(await page.locator(".industry-dialog").isVisible()).toBe(false);
    expect(await send({ action: "fill", source, entries: [{ ...field, value: "计算机软件" }] }))
      .toMatchObject({ results: [{ reason: "" }], history: [{ source }] });
    expect(await page.locator(".industry-container input").inputValue()).toBe("计算机软件");
    expect(await page.locator(".industry-dialog").getAttribute("data-selected-category")).toBe("互联网/AI");
    expect(await page.locator(".industry-dialog").isVisible()).toBe(false);
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [expect.objectContaining({ label: "所属行业", value: "计算机软件", source })] });
    expect(await send({ action: "undo" })).toMatchObject({ results: [{ reason: expect.stringContaining("手动清空") }] });
    expect(await page.locator("body").getAttribute("data-submitted")).toBeNull();
  } finally { await page.close(); }
});

it.each(["互联网金融", "电子/硬件开发"])("BOSS 行业精确选择 %s，不把名称中的斜杠当成级联路径", async value => {
  const { page, send } = await bossExperiencePage(bossExperienceHtml + bossIndustryHtml);
  try {
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.label === "所属行业")!;
    expect(await send({ action: "fill", source, entries: [{ ...field, value }] })).toMatchObject({ results: [{ reason: "" }] });
    expect(await page.locator(".industry-container input").inputValue()).toBe(value);
  } finally { await page.close(); }
});

it.each(["missing", "duplicate", "disabled", "recommended-only", "multiple-dialogs", "multiple-select", "preopened"])("BOSS 行业选项或弹窗不明确时不点击：%s", async mode => {
  const { page, send } = await bossExperiencePage(bossExperienceHtml + bossIndustryHtml);
  try {
    await page.locator(".industry-dialog").evaluate((dialog, mode) => {
      const groups = [...dialog.querySelectorAll(".industry-item")];
      const group = groups.find(el => el.querySelector(".industry-category")!.textContent!.trim() === "互联网/AI")!;
      const target = [...group.querySelectorAll<HTMLElement>(".industry-category-item > span")].find(el => el.textContent === "计算机软件")!;
      if (mode === "missing") target.textContent = "计算机软件开发";
      if (mode === "duplicate") group.querySelector(".industry-category-item")!.append(target.cloneNode(true));
      if (mode === "disabled") target.setAttribute("aria-disabled", "true");
      if (mode === "recommended-only") groups.slice(1).forEach(el => el.remove());
      if (mode === "multiple-select") { const tip = document.createElement("div"); tip.className = "industry-tip"; dialog.append(tip); }
      if (mode === "preopened") (dialog as HTMLElement).style.display = "block";
      if (mode === "multiple-dialogs") document.querySelector(".industry-container input")!.addEventListener("click", () => dialog.after(dialog.cloneNode(true)));
    }, mode);
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.label === "所属行业")!;
    const reason = mode === "preopened" ? "请先关闭已打开的行业弹窗后重试" : ["multiple-dialogs", "multiple-select"].includes(mode) ? "行业弹窗无法确认，请手动选择" : "行业选项不匹配，请手动选择";
    expect(await send({ action: "fill", source, entries: [{ ...field, value: "计算机软件" }] })).toMatchObject({ results: [{ reason }], history: [] });
    expect(await page.locator(".industry-container input").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["unconfirmed", "keepOpen"])("BOSS 行业点击后未完成确认时保留失败记录：%s", async mode => {
  const { page, send } = await bossExperiencePage(bossExperienceHtml + bossIndustryHtml);
  try {
    await page.locator(".industry-dialog").evaluate((dialog, mode) => { (dialog as HTMLElement).dataset[mode] = "true"; }, mode);
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.label === "所属行业")!;
    expect(await send({ action: "fill", source, entries: [{ ...field, value: "计算机软件" }] }))
      .toMatchObject({ results: [{ reason: "网页未确认下拉选择，请手动核对" }], history: [{ source }] });
    expect(await page.locator(".industry-container input").inputValue()).toBe(mode === "keepOpen" ? "计算机软件" : "");
  } finally { await page.close(); }
});

it.each(["ready", "edited", "remounted", "reopened"])("BOSS 行业异步选项只用于原字段与原会话：%s", async mode => {
  const { page, send } = await bossExperiencePage(bossExperienceHtml + bossIndustryHtml);
  try {
    await page.locator(".industry-container input").evaluate(input => {
      input.addEventListener("click", () => {
        const dialog = document.querySelector<HTMLElement>(".industry-dialog")!, panel = dialog.querySelector(".industry-panel")!;
        panel.remove(); dialog.dataset.waiting = "true"; Reflect.set(dialog, "showOptions", () => dialog.querySelector(".industry-content")!.append(panel));
      });
    });
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.label === "所属行业")!;
    const pending = send({ action: "fill", source, entries: [{ ...field, value: "计算机软件" }] });
    await page.locator(".industry-dialog[data-waiting=true]").waitFor();
    if (mode === "reopened") await send({ action: "open", href: page.url() }, "replacement");
    await page.locator(".industry-dialog").evaluate((dialog, mode) => {
      if (mode === "edited") document.querySelector<HTMLInputElement>(".industry-container input")!.value = "银行";
      if (mode === "remounted") { const form = document.querySelector("#history .item-form")!; form.replaceWith(form.cloneNode(true)); }
      Reflect.get(dialog, "showOptions")();
    }, mode);
    expect(await pending).toMatchObject({ results: [{ reason: mode === "ready" ? "" : mode === "edited" ? "已有内容" : mode === "remounted" ? "输入框不可用" : "网页或助手已切换" }] });
    expect(await page.locator(".industry-container input").inputValue()).toBe(mode === "ready" ? "计算机软件" : mode === "edited" ? "银行" : "");
  } finally { await page.close(); }
});

it("BOSS 行业已有内容不覆盖，预检拒绝多个行业且不影响职位手动选择", async () => {
  const { page, send } = await bossExperiencePage(bossExperienceHtml + bossIndustryHtml);
  try {
    const { fields } = await send({ action: "scan" }) as Scan, field = fields.find(field => field.label === "所属行业")!;
    expect(fields.find(field => field.label === "职位名称")!.reason).toBe("请手动选择");
    expect(await send({ action: "preflight", entries: [{ ...field, value: "计算机软件\n银行" }] })).toMatchObject({ results: [{ reason: "请填写单个行业名称" }] });
    await page.locator(".industry-container input").evaluate((input: HTMLInputElement) => { input.value = "银行"; });
    expect(await send({ action: "fill", source, entries: [{ ...field, value: "计算机软件" }] })).toMatchObject({ results: [{ reason: "已有内容" }], history: [] });
    expect(await page.locator(".industry-dialog").getAttribute("data-opened")).toBeNull();
  } finally { await page.close(); }
});

it("BOSS 更新后的项目编辑存档保护可见至今和已有内容，空业绩仍可独立填写", async () => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  try {
    await page.locator("#project").evaluate(root => {
      const inputs = root.querySelectorAll<HTMLInputElement>(".form-item input");
      inputs[0]!.value = "原项目"; inputs[1]!.value = "原角色"; inputs[3]!.value = "2023-03"; inputs[4]!.value = "2026-12";
      root.querySelector<HTMLTextAreaElement>("textarea")!.value = "原项目描述";
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.map(field => field.key)).toEqual(["project", "role", "", "start", "end", "description", ""]);
    expect(fields.every(field => Reflect.get(field, "heading") === "编辑项目经历")).toBe(true);
    expect(await send({ action: "fill", source, entries: fields.filter(field => field.key).map(field => ({ ...field, value: "新内容" })) }))
      .toMatchObject({ results: Array.from({ length: 5 }, () => ({ reason: "已有内容" })), history: [] });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: expect.arrayContaining([expect.objectContaining({ label: "结束时间", value: "至今" })]) });
    expect(await send({ action: "fill", source, entries: [{ ...fields[6], value: "独立业绩" }] })).toMatchObject({ results: [{ reason: "" }] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("原项目描述");
    expect(await page.locator(".datepicker-pannel:visible").count()).toBe(0);
    expect(await page.locator("body").getAttribute("data-submitted")).toBeNull();
  } finally { await page.close(); }
});

it("BOSS 项目编辑补填空开始年月时保留结束至今", async () => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  try {
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "start")!;
    expect(await send({ action: "fill", source, entries: [{ ...field, value: "2023-03" }] })).toMatchObject({ results: [{ reason: "" }] });
    expect(await page.locator(".datepicker-wrap input").first().inputValue()).toBe("2023-03");
    expect(await page.locator(".prefix-totoday").isVisible()).toBe(true);
    expect(await send({ action: "scan" })).toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({ key: "end", reason: "已有内容" })]) });
  } finally { await page.close(); }
});

it.each([false, true])("BOSS 切换同标题项目编辑时旧草稿不写入另一条经历，重用控件：%s", async reuse => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  try {
    await page.locator("#project").evaluate(root => {
      const primary = root.querySelector<HTMLElement>(".item-primary")!;
      primary.innerHTML += '<ul><li data-scroll="project-a"><div class="primary-info"><span class="name">甲项目</span></div><div class="op"><a class="link-edit">编辑</a></div></li>' +
        '<li data-scroll="project-b"><div class="primary-info"><span class="name">乙项目</span></div><div class="op"><a class="link-edit">编辑</a></div></li></ul>';
      root.querySelector<HTMLInputElement>(".item-form input")!.value = "甲项目";
    });
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await send({ action: "fill", source, entries: [{ ...field, value: "只属于甲项目的描述" }] });
    const draft = (await send({ action: "snapshot" }) as { values: { fingerprint: string; label: string; value: string }[] }).values.find(value => value.label === "项目描述")!;
    await page.locator("#project").evaluate((root, reuse) => {
      const form = root.querySelector<HTMLElement>(".item-form")!;
      form.hidden = true; root.querySelector<HTMLElement>(".item-primary")!.style.display = "";
      const edit = root.querySelector<HTMLAnchorElement>('[data-scroll="project-b"] .link-edit')!;
      edit.addEventListener("click", () => {
        const next = reuse ? form : form.cloneNode(true) as HTMLElement;
        if (!reuse) form.replaceWith(next);
        next.hidden = false; next.querySelector<HTMLInputElement>("input")!.value = "乙项目";
        next.querySelector<HTMLTextAreaElement>("textarea")!.value = "";
        root.querySelector<HTMLElement>(".item-primary")!.style.display = "none";
      });
      edit.click();
    }, reuse);
    const current = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    expect(await send({ action: "fill", restore: true, source, entries: [{ ...draft, id: current.id }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("");
    expect(await send({ action: "fill", source, entries: [{ ...current, value: "只属于乙项目的描述" }] }))
      .toMatchObject({ results: [{ reason: "" }] });
  } finally { await page.close(); }
});

it.each(["history", "project", "education"])("BOSS %s 已有条目的唯一标识支持重开恢复，顺序变化不串段", async section => {
  const heading = section === "history" ? "编辑工作经历" : section === "project" ? "编辑项目经历" : "编辑教育经历";
  const type = section === "history" ? "workExpList" : section === "project" ? "projectExpList" : "education";
  const label = section === "history" ? "公司名称" : section === "project" ? "项目名称" : "学校名称";
  const row = (id: string, name: string) => '<li data-scroll="' + id + '"><div class="primary-info"><span class="name school-name">' + name + '</span></div><div class="op"><a class="link-edit">编辑</a></div></li>';
  const html = (name: string, reverse = false) => '<div id="' + section + '" class="resume-item resume-' + type + '"><div class="item-primary"><ul>' +
    (reverse ? row("b", "乙") + row("a", "甲") : row("a", "甲") + row("b", "乙")) + '</ul></div><div class="item-form"><h3 class="title">' + heading + '</h3>' +
    '<div class="form-item"><div class="item-label">' + label + '</div><div class="ui-suggest"><input value="' + name + '"></div></div><label>描述<textarea></textarea></label></div></div>';
  const first = await formPage(html("甲"), undefined, "https://www.zhipin.com/web/geek/resume");
  let reopened: Awaited<ReturnType<typeof formPage>> | undefined;
  try {
    await first.page.locator('li[data-scroll="a"] .link-edit').click();
    const field = (await first.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await first.send({ action: "fill", source, entries: [{ ...field, value: "甲的内容" }] });
    const draft = (await first.send({ action: "snapshot" }) as { values: { label: string; fingerprint: string; value: string }[] }).values.find(value => value.label === "描述")!;
    reopened = await formPage(html("甲", true), undefined, "https://www.zhipin.com/web/geek/resume");
    await reopened.page.locator('li[data-scroll="a"] .link-edit').click();
    const same = (await reopened.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    expect(await reopened.send({ action: "fill", restore: true, source, entries: [{ ...draft, id: same.id }] })).toMatchObject({ results: [{ reason: "" }] });
    await reopened.page.locator('li[data-scroll="b"] .link-edit').click();
    await reopened.page.locator("textarea").fill("");
    const other = (await reopened.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    expect(await reopened.send({ action: "fill", restore: true, source, entries: [{ ...draft, id: other.id }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }] });
    await reopened.page.locator('li[data-scroll="a"] .link-edit').click();
    const back = (await reopened.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    expect(await reopened.send({ action: "fill", restore: true, source, entries: [{ ...draft, id: back.id }] })).toMatchObject({ results: [{ reason: "" }] });
  } finally { await first.page.close(); await reopened?.page.close(); }
});

it.each(["same-text", "empty"])("BOSS 复用项目控件后不认领另一条经历的来源或撤销内容：%s", async value => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  try {
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await send({ action: "fill", source, entries: [{ ...field, value: "相同描述" }] });
    await page.locator("#project").evaluate((root, value) => {
      root.querySelector<HTMLAnchorElement>('[data-scroll="example-project-b"] .link-edit')!.click();
      root.querySelector<HTMLInputElement>(".item-form input")!.value = "另一个项目";
      root.querySelector<HTMLTextAreaElement>("textarea")!.value = value === "same-text" ? "相同描述" : "";
    }, value);
    const snapshot = await send({ action: "snapshot" }) as { values: { label: string; source?: unknown }[] };
    expect(snapshot.values.find(item => item.label === "项目描述")?.source).toBeUndefined();
    await send({ action: "undo" });
    expect(await page.locator("#project textarea").first().inputValue()).toBe(value === "same-text" ? "相同描述" : "");
  } finally { await page.close(); }
});

it("BOSS 填到当前框在来源保存期间切换项目时停止写入", async () => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  try {
    await page.locator('[data-scroll="example-project-a"] .link-edit').evaluate((el: HTMLElement) => el.click());
    await page.locator("#project textarea").first().focus();
    await page.evaluate(() => {
      Reflect.get(window, "chrome").runtime.sendMessage = async () => {
        document.querySelector<HTMLElement>('[data-scroll="example-project-b"] .link-edit')!.click();
        return { value: true };
      };
    });
    expect(await send({ action: "current", checkpoint: true, source, value: "只属于甲项目的描述" }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }], history: [] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each([false, true])("BOSS 切回原项目恢复来源与撤销，编辑框重建：%s", async remount => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  const edit = (id: string) => page.locator('[data-scroll="example-project-' + id + '"] .link-edit').evaluate((el: HTMLElement) => el.click());
  try {
    await edit("a");
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await send({ action: "fill", source, entries: [{ ...field, value: "甲项目描述" }] });
    await send({ action: "snapshot" });
    await edit("b");
    await page.locator("#project textarea").first().fill("甲项目描述");
    const other = await send({ action: "snapshot" }) as { values: { label: string; source?: unknown }[] };
    expect(other.values.find(item => item.label === "项目描述")?.source).toBeUndefined();
    await send({ action: "undo" });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("甲项目描述");
    await edit("a");
    if (remount) await page.locator("#project .item-form").evaluate(form => form.replaceWith(form.cloneNode(true)));
    await page.locator("#project textarea").first().fill("甲项目描述");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: expect.arrayContaining([
      expect.objectContaining({ label: "项目描述", value: "甲项目描述", source }),
    ]) });
    expect(await send({ action: "undo" })).toMatchObject({ history: [], results: [{ reason: "" }] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["hide", "remove"])("BOSS 复用编辑框清空并 %s 后撤销保留原项目来源", async action => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  const edit = (id: string) => page.locator('[data-scroll="example-project-' + id + '"] .link-edit').evaluate((el: HTMLElement) => el.click());
  try {
    await edit("a");
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await send({ action: "fill", source, entries: [{ ...field, value: "甲项目描述" }] });
    const editor = (await page.locator("#project .item-form").elementHandle())!;
    await edit("b");
    await editor.evaluate((form: HTMLElement, action) => {
      form.querySelector("textarea")!.value = "";
      if (action === "hide") form.hidden = true; else form.remove();
    }, action);
    expect(await send({ action: "undo" })).toMatchObject({
      history: [{ source, entries: [{ value: "甲项目描述" }] }],
      results: [{ reason: "字段已修改或不可用，保留当前内容" }],
    });
    await editor.evaluate((form: HTMLElement) => { form.hidden = false; document.getElementById("project")!.append(form); });
    await page.locator("#project textarea").first().fill("甲项目描述");
    const other = await send({ action: "snapshot" }) as { values: { label: string; source?: unknown }[] };
    expect(other.values.find(item => item.label === "项目描述")?.source).toBeUndefined();
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("甲项目描述");
    await edit("a");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: expect.arrayContaining([
      expect.objectContaining({ label: "项目描述", value: "甲项目描述", source }),
    ]) });
    expect(await send({ action: "undo" })).toMatchObject({ history: [], results: [{ reason: "" }] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("");
  } finally { await page.close(); }
});

it("BOSS 切回原项目保留后续手填，手动清空后解除旧来源", async () => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  const edit = (id: string) => page.locator('[data-scroll="example-project-' + id + '"] .link-edit').evaluate((el: HTMLElement) => el.click());
  try {
    await edit("a");
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await send({ action: "fill", source, entries: [{ ...field, value: "甲项目描述" }] });
    await edit("b"); await send({ action: "scan" });
    await edit("a");
    await page.locator("#project textarea").first().fill("用户后续修改");
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }], results: [{ reason: expect.any(String) }] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("用户后续修改");
    await page.locator("#project textarea").first().fill("");
    expect(await send({ action: "undo" })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it.each(["unobserved-edit", "missing", "same-name", "duplicate-id"])("BOSS 项目不能唯一绑定条目时，旧编辑框草稿不跨页面恢复：%s", async mode => {
  let html = bossProjectEditHtml.replace('placeholder="例如: 直聘网"', 'value="原有项目" placeholder="例如: 直聘网"');
  if (mode === "missing") html = html.replace(/data-scroll="[^"]+"/g, "");
  if (mode === "same-name") html = html.replace("另一个项目</span>", "原有项目</span>");
  if (mode === "duplicate-id") html = html.replace("example-project-b", "example-project-a");
  const first = await bossExperiencePage(html), second = await bossExperiencePage(html);
  try {
    if (["missing", "duplicate-id"].includes(mode)) {
      await first.page.locator(".item-primary .link-edit").first().evaluate((el: HTMLAnchorElement) => el.click());
      await second.page.locator(".item-primary .link-edit").first().evaluate((el: HTMLAnchorElement) => el.click());
    }
    const field = (await first.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await first.send({ action: "fill", source, entries: [{ ...field, value: "待核对的内容" }] });
    const draft = (await first.send({ action: "snapshot" }) as { values: { label: string; fingerprint: string; value: string }[] }).values.find(value => value.label === "项目描述")!;
    const current = (await second.send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    expect(await second.send({ action: "fill", restore: true, source, entries: [{ ...draft, id: current.id }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }] });
    expect(await second.page.locator("#project textarea").first().inputValue()).toBe("");
  } finally { await first.page.close(); await second.page.close(); }
});

it("BOSS 保存新项目后再次添加，旧新增草稿不恢复到下一条", async () => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml.replace("编辑项目经历</h3>", "添加项目经历</h3>"));
  try {
    const field = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    await send({ action: "fill", source, entries: [{ ...field, value: "已保存项目的描述" }] });
    const draft = (await send({ action: "snapshot" }) as { values: { label: string; fingerprint: string; value: string }[] }).values.find(value => value.label === "项目描述")!;
    await page.locator("#project").evaluate(root => {
      const row = document.createElement("li"); row.setAttribute("data-scroll", "new-saved-project");
      root.querySelector(".item-primary > ul")!.append(row);
      root.querySelector<HTMLTextAreaElement>("textarea")!.value = "";
    });
    const current = (await send({ action: "scan" }) as Scan).fields.find(field => field.key === "description")!;
    expect(await send({ action: "fill", restore: true, source, entries: [{ ...draft, id: current.id }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("重新识别") }] });
    expect(await page.locator("#project textarea").first().inputValue()).toBe("");
  } finally { await page.close(); }
});

it("BOSS 批次末切换同标题经历时，先填字段也报告联动变化", async () => {
  const { page, send } = await bossExperiencePage(bossProjectEditHtml);
  try {
    const fields = (await send({ action: "scan" }) as Scan).fields.filter(field => ["role", "description"].includes(field.key));
    await page.locator("#project textarea").first().evaluate(el => el.addEventListener("change", () => {
      document.querySelector<HTMLAnchorElement>('[data-scroll="example-project-b"] .link-edit')!.click();
    }));
    const result = await send({ action: "fill", source, entries: fields.map(field => ({ ...field, value: field.key === "role" ? "负责人" : "项目描述" })) });
    expect(result).toMatchObject({ results: [{ reason: expect.stringContaining("联动") }, { reason: expect.stringContaining("联动") }] });
  } finally { await page.close(); }
});

it("草稿记录手填和原生选项文案，跳过登录、验证码与重复字段", async () => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label><label>学历<select id="degree"><option value="">请选择</option><option value="bachelor">本科</option></select></label>' +
    '<label>原因<textarea id="reason"></textarea></label><label>验证码<input value="1234"></label>' +
    '<div class="sign-form"><label>手机<input value="13800000000"></label></div>' +
    '<section><label>公司<input value="甲"></label></section><section><label>公司<input value="乙"></label></section>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "示例" }] });
    await page.locator("#name").fill("修改名字"); await page.locator("#reason").fill("自己写的原因");
    await page.locator("#degree").selectOption("bachelor");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [
      { label: "姓名", value: "修改名字", source }, { label: "学历", value: "本科" }, { label: "原因", value: "自己写的原因" },
    ], skipped: ["公司", "公司"] });
    await page.locator("#reason").fill("");
    expect((await send({ action: "snapshot" }) as { values: object[] }).values).toHaveLength(2);
    await send({ action: "focus", id: fields[2]!.id });
    expect(await page.locator("#reason").evaluate(el => el === document.activeElement)).toBe(true);
  } finally { await page.close(); }
});

it.each(["username", "section-account username webauthn"])("草稿不保存标准登录账号 %s，也不向其填入资料", async autocomplete => {
  const { page, send } = await formPage(`<label>邮箱<input id="account" autocomplete="${autocomplete}" value="account@test.invalid"></label>` +
    '<label>联系邮箱<input id="contact" autocomplete="email" value="contact@test.invalid"></label>');
  try {
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ label: "联系邮箱", value: "contact@test.invalid" }] });
    await page.locator("#account").fill("");
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "resume@test.invalid" }] }))
      .toMatchObject({ results: [{ reason: "本人填写" }], history: [] });
    expect(await page.locator("#account").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["div", "section"])("密码表单的登录账号不进入草稿，共同外层 %s 不影响独立申请表", async wrapper => {
  const { page, send } = await formPage(`<${wrapper}><form id="account-form"><label>邮箱<input id="account" value="account@test.invalid"></label>` +
    '<label>密码<input type="password" value="secret"></label></form>' +
    `<form><label>联系邮箱<input value="contact@test.invalid"></label></form></${wrapper}>`);
  try {
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ label: "联系邮箱", value: "contact@test.invalid" }] });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields[0]!.reason).toBe("本人填写");
  } finally { await page.close(); }
});

it.each(["hidden", 'style="display:none"', 'aria-hidden="true"'])("同表单中 %s 的密码区域不阻止申请字段保存与填写", async hidden => {
  const { page, send } = await formPage('<form><label>姓名<input id="name" value="测试姓名"></label>' +
    '<label>联系邮箱<input id="contact" value="contact@test.invalid"></label>' +
    `<div ${hidden}><label>邮箱<input value="account@test.invalid"></label><label>密码<input type="password" value="secret"></label></div></form>`);
  try {
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [
      { label: "姓名", value: "测试姓名" }, { label: "联系邮箱", value: "contact@test.invalid" },
    ] });
    await page.locator("#name").fill("");
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(await send({ action: "fill", source, entries: [{ ...fields[0], value: "新姓名" }] }))
      .toMatchObject({ results: [{ reason: "" }] });
    expect(await page.locator("#name").inputValue()).toBe("新姓名");
  } finally { await page.close(); }
});

it.each([
  ["fieldset", ""], ["section", ""], ["div", 'role="group"'], ["div", 'role="dialog"'], ["div", 'class="sign-form"'],
])("同表单内独立的 %s %s 登录区域仅保护自身账号", async (tag, attributes) => {
  const { page, send } = await formPage('<form><label>联系邮箱<input id="contact" value="contact@test.invalid"></label>' +
    `<${tag} ${attributes}><label>邮箱<input id="account" value="account@test.invalid"></label>` +
    `<label>密码<input type="password" value="secret"></label></${tag}></form>`);
  try {
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ label: "联系邮箱", value: "contact@test.invalid" }] });
    await page.locator("#account").fill("");
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.find(field => field.label === "邮箱")?.reason).toBe("本人填写");
    expect(await send({ action: "fill", source, entries: [{ ...fields.find(field => field.label === "邮箱"), value: "resume@test.invalid" }] }))
      .toMatchObject({ results: [{ reason: "本人填写" }] });
    expect(await page.locator("#account").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["", "示例大学"])("连续恢复仍按草稿原始身份校验已改变用途的字段，现值 %s", async retained => {
  const { page, send } = await formPage('<label>申请类型<input id="a"></label><label>姓名<input id="b"></label>' +
    '<label><span id="last-label">学校</span><input id="c"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await page.locator("#c").fill(retained);
    await page.evaluate(() => {
      document.getElementById("a")!.oninput = () => { document.getElementById("last-label")!.textContent = "公司"; };
    });
    const values = ["正式工作", "测试姓名", "示例大学"];
    for (const [index, field] of fields.entries()) {
      const result = await send({ action: "fill", restore: true, source,
        entries: [{ id: field.id, fingerprint: field.fingerprint, value: values[index] }] });
      expect(result).toMatchObject({ results: [{ reason: index === 2 ? expect.stringContaining("唯一匹配") : "" }] });
    }
    expect(await page.locator("#c").inputValue()).toBe(retained);
    expect(await send({ action: "scan" })).toMatchObject({ history: [
      { entries: [{ label: "申请类型" }] }, { entries: [{ label: "姓名" }] },
    ] });
  } finally { await page.close(); }
});

it("草稿恢复遇到网页保留的相同值时恢复来源，不覆盖不同内容", async () => {
  const { page, send } = await formPage('<label>姓名<input value="示例"></label><label>邮箱<input value="manual@test.invalid"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    const result = await send({ action: "fill", restore: true, source,
      entries: [{ id: fields[0]!.id, fingerprint: fields[0]!.fingerprint, value: "示例" },
        { id: fields[1]!.id, fingerprint: fields[1]!.fingerprint, value: "saved@test.invalid" }] });
    expect(result).toMatchObject({ results: [{ reason: "" }, { reason: "已有内容" }], history: [{ source, entries: [{ value: "示例", before: "" }] }] });
    expect(await page.locator("input").nth(1).inputValue()).toBe("manual@test.invalid");
    await send({ action: "undo" });
    expect(await page.locator("input").nth(0).inputValue()).toBe("");
  } finally { await page.close(); }
});

it("同页分步的同名字段不能被当作唯一字段保存或清空旧草稿", async () => {
  const { page, send } = await formPage('<main><section><h3>工作经历</h3><label>公司<input name="company" value="甲公司"></label></section>' +
    '<section hidden><h3>工作经历</h3><label>公司<input name="company"></label></section></main>');
  try {
    expect(await send({ action: "scan" })).toMatchObject({ fields: [{ unique: false }] });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [], seen: [], skipped: ["公司"] });
    await page.evaluate(() => {
      const [first, second] = document.querySelectorAll("main > section");
      (first as HTMLElement).hidden = true; (second as HTMLElement).hidden = false;
    });
    expect(await send({ action: "scan" })).toMatchObject({ fields: [{ unique: false }] });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [], seen: [], skipped: ["公司"] });
    expect(await page.locator("input").nth(1).inputValue()).toBe("");
  } finally { await page.close(); }
});

it("有明确步骤标识的同名字段仍可分别保存", async () => {
  const { page, send } = await formPage('<section id="first"><label>公司<input name="company" value="甲公司"></label></section>' +
    '<section id="second" hidden><label>公司<input name="company" value="乙公司"></label></section>');
  try {
    const first = await send({ action: "snapshot" }) as { values: { fingerprint: string; value: string }[] };
    await page.evaluate(() => { document.getElementById("first")!.hidden = true; document.getElementById("second")!.hidden = false; });
    const second = await send({ action: "snapshot" }) as typeof first;
    expect(first.values.map(entry => entry.value)).toEqual(["甲公司"]);
    expect(second.values.map(entry => entry.value)).toEqual(["乙公司"]);
    expect(first.values[0]!.fingerprint).not.toBe(second.values[0]!.fingerprint);
  } finally { await page.close(); }
});

it.each([false, true])("恢复时新出现的同名控件阻止写入，发生在来源检查点：%s", async checkpoint => {
  const { page, send } = await formPage('<section><label>公司<input name="company"></label></section>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await page.evaluate(checkpoint => {
      const duplicate = () => {
        const copy = document.querySelector("section")!.cloneNode(true) as HTMLElement;
        copy.hidden = true; document.body.append(copy);
      };
      if (checkpoint) Reflect.get(window, "chrome").runtime.sendMessage = async () => { duplicate(); return { value: true }; };
      else duplicate();
    }, checkpoint);
    expect(await send({ action: "fill", restore: true, checkpoint, source, entries: [{ id: fields[0]!.id, fingerprint: fields[0]!.fingerprint, value: "甲公司" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("唯一匹配") }], history: [] });
    expect(await page.locator("input").first().inputValue()).toBe("");
  } finally { await page.close(); }
});

it("恢复下拉时等待选项期间出现重名控件，不选择选项", async () => {
  const { page, send } = await formPage('<section><label>公司<input name="company" role="combobox" readonly aria-controls="choices"></label></section>' +
    '<div id="choices" role="listbox" hidden><div role="option">甲公司</div></div>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>("input")!, choices = document.getElementById("choices")!;
      input.onclick = () => {
        const copy = document.querySelector("section")!.cloneNode(true) as HTMLElement;
        copy.hidden = true; document.body.append(copy); choices.hidden = false;
      };
      choices.onclick = () => { input.value = "甲公司"; choices.hidden = true; };
    });
    expect(await send({ action: "fill", restore: true, source, entries: [{ id: fields[0]!.id, fingerprint: fields[0]!.fingerprint, value: "甲公司" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("唯一匹配") }], history: [] });
    expect(await page.locator("input").first().inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["disabled", "readOnly"])("字段变为 %s 时保留旧草稿，重新可编辑后明确清空才移除", async property => {
  const { page, send } = await formPage('<label>姓名<input id="name" value="示例"></label>');
  try {
    const original = await send({ action: "snapshot" }) as { seen: string[] };
    expect(original.seen).toHaveLength(1);
    await page.locator("input").evaluate((el, property) => Reflect.set(el, property, true), property);
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [], seen: [] });
    await page.locator("input").evaluate((el, property) => Reflect.set(el, property, false), property);
    await page.locator("input").fill("");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [], seen: original.seen });
  } finally { await page.close(); }
});

it("未选择的原生和自定义下拉只清空旧草稿，不保存占位提示", async () => {
  const { page, send } = await formPage('<label>学历<select><option value="none">请选择学历</option><option>本科</option></select></label>' +
    '<label>公司<input role="combobox" readonly aria-controls="choices" value="请选择公司"></label>' +
    '<div id="choices" role="listbox" hidden><div role="option">甲公司</div></div>');
  try {
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [], skipped: [] });
    expect((await send({ action: "snapshot" }) as { seen: string[] }).seen).toHaveLength(2);
  } finally { await page.close(); }
});

it.each(["fill", "current"])("%s 来源保存失败时不写入网页", async action => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await page.evaluate(() => {
      Reflect.get(window, "chrome").runtime.sendMessage = async () => ({ error: "来源保存失败" });
      document.querySelector<HTMLInputElement>("input")!.focus();
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    const result = await send({ action, checkpoint: true, source, value: "示例", entries: [{ id: fields[0]!.id, value: "示例" }] });
    expect(await page.locator("input").inputValue()).toBe("");
    expect(result).toMatchObject({ error: expect.any(String) });
  } finally { await page.close(); }
});

it("刷新后未确认的写入保留当前值和来源，手动还原后才解除", async () => {
  const first = await formPage('<label>姓名<input id="name"></label>');
  let restored: Awaited<ReturnType<typeof formPage>> | undefined;
  try {
    const { fields } = await first.send({ action: "scan" }) as Scan;
    const history = [{ source, entries: [{ fingerprint: fields[0]!.fingerprint, unique: true,
      label: "姓名", before: "", value: "示例", pending: true }] }];
    restored = await formPage('<label>姓名<input id="name" value="示例"></label>', history);
    expect(await restored.send({ action: "undo" })).toMatchObject({ history, results: [{ reason: expect.stringContaining("中断") }] });
    expect(await restored.page.locator("input").inputValue()).toBe("示例");
    await restored.page.locator("input").fill("");
    expect(await restored.send({ action: "undo" })).toMatchObject({ history: [] });
  } finally { await first.page.close(); await restored?.page.close(); }
});

it.each([
  { amount: 20000, expected: "CNY 20000" },
  { amount: { value: 20000, unitText: "MONTH" }, expected: "CNY 20000 / MONTH" },
  { amount: { value: 0, unitText: "MONTH" }, expected: "CNY 0 / MONTH" },
  { amount: { minValue: 20000, maxValue: 30000, unitText: "MONTH" }, expected: "CNY 20000–30000 / MONTH" },
  { amount: { unitText: "MONTH" }, expected: "20000/月" },
])("职位薪资采集保留金额，金额缺失时使用网页文本：$expected", async ({ amount, expected }) => {
  const page = await browser.newPage();
  try {
    await page.setContent('<script type="application/ld+json">' + JSON.stringify({
      "@type": "JobPosting", description: "负责开发", baseSalary: { currency: "CNY", value: amount },
    }) + '</script><span class="salary">20000/月</span>');
    await page.evaluate(() => {
      const event = { addListener: () => {} };
      Object.assign(window, { chrome: { storage: { session: {} }, runtime: { onInstalled: event, onMessage: event },
        action: { onClicked: event }, contextMenus: { onClicked: event }, tabs: { onRemoved: event } } });
    });
    await page.addScriptTag({ content: fs.readFileSync("chrome-extension/worker.js", "utf8") });
    expect(await page.evaluate(() => Reflect.get(window, "selectedJob")(true))).toMatchObject({ salary_range: expected });
  } finally { await page.close(); }
});

it("重新识别保持字段身份，识别生日、性别并正确填写日期", async () => {
  const { page, send } = await formPage('<label>姓名<input></label><label>出生日期<input type="date"></label><label>性别<select><option value="">请选择</option><option>女</option></select></label>');
  try {
    const first = await send({ action: "scan" }) as Scan;
    const next = await send({ action: "scan" }) as Scan;
    expect(next.fields.map(f => f.fingerprint)).toEqual(first.fields.map(f => f.fingerprint));
    expect(first.fields.map(f => f.key)).toEqual(["name", "birthday", "gender"]);
    await send({ action: "fill", source, entries: [{ id: next.fields[1]!.id, value: "1998年2月3日" }] });
    expect(await page.locator('input[type="date"]').inputValue()).toBe("1998-02-03");
  } finally { await page.close(); }
});

it("撤销只恢复助手仍持有的填写结果，保留用户随后修改的内容", async () => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label><label>邮箱<input id="email"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await send({ action: "fill", source, entries: fields.map(f => ({ id: f.id, value: f.key === "name" ? "示例" : "example@test.invalid" })) });
    await page.locator("#email").fill("manual@test.invalid");
    await send({ action: "undo" });
    expect(await page.locator("#name").inputValue()).toBe("");
    expect(await page.locator("#email").inputValue()).toBe("manual@test.invalid");
  } finally { await page.close(); }
});

it.each(["remove", "hide", "edit"])("最后一批字段 %s 后仍能逐批撤销早期填写，并保留失败来源", async action => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label><label>联系电话<input id="phone"></label><label>邮箱<input id="email"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.map(field => field.key)).toEqual(["name", "phone", "email"]);
    for (const field of fields) await send({ action: "fill", source, entries: [{ id: field.id, value: field.key }] });
    await page.locator("#email").evaluate((el: HTMLInputElement, action) => {
      if (action === "remove") el.remove();
      else if (action === "hide") el.hidden = true;
      else el.value = "manual@test.invalid";
    }, action);
    expect(await send({ action: "undo" })).toMatchObject({
      results: [{ reason: "字段已修改或不可用，保留当前内容" }, { reason: "" }],
      history: [{ source, entries: [{ value: "name" }] }, { source, entries: [{ value: "email" }] }],
    });
    expect(await page.locator("#name").inputValue()).toBe("name");
    expect(await page.locator("#phone").inputValue()).toBe("");
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source, entries: [{ value: "email" }] }] });
    expect(await page.locator("#name").inputValue()).toBe("");
    if (action === "edit") expect(await page.locator("#email").inputValue()).toBe("manual@test.invalid");
    if (action === "hide") {
      await page.locator("#email").evaluate((el: HTMLInputElement) => { el.hidden = false; });
      expect(await send({ action: "undo" })).toMatchObject({ history: [], results: [{ reason: "" }] });
      expect(await page.locator("#email").inputValue()).toBe("");
    }
  } finally { await page.close(); }
});

it("完整撤销最后一批后停止，保留更早的批次", async () => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label><label>邮箱<input id="email"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    for (const field of fields) await send({ action: "fill", source, entries: [{ id: field.id, value: field.key }] });
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source, entries: [{ value: "name" }] }] });
    expect(await page.locator("#name").inputValue()).toBe("name");
    expect(await page.locator("#email").inputValue()).toBe("");
  } finally { await page.close(); }
});

it("跳过失败批次后，旧批次不会覆盖同一字段的后续手动修改", async () => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label><label>邮箱<input id="email"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await send({ action: "fill", source, entries: [{ id: fields[1]!.id, value: "alice@test.invalid" }] });
    await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "Alice" }] });
    await page.locator("#name").fill("");
    await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "Bob" }] });
    await page.locator("#name").fill("Alice");
    expect(await send({ action: "undo" })).toMatchObject({ history: [
      { source, entries: [{ value: "Alice" }] }, { source, entries: [{ value: "Bob" }] },
    ] });
    expect(await page.locator("#name").inputValue()).toBe("Alice");
    expect(await page.locator("#email").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["fill", "current"])("%s 记录网页格式化后的实际写入，仍可撤销", async action => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await page.locator("input").evaluate((input: HTMLInputElement) => {
      input.oninput = () => { input.value = input.value.toUpperCase(); };
      input.focus();
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(await send({ action, source, value: "alice", entries: [{ id: fields[0]!.id, value: "alice" }] })).toMatchObject({
      results: [{ reason: "网页未接受此值" }],
      history: [{ source, entries: [{ before: "", value: "ALICE" }] }],
    });
    expect(await page.locator("input").inputValue()).toBe("ALICE");
    expect(await send({ action: "undo" })).toMatchObject({ history: [], results: [{ reason: "" }] });
    expect(await page.locator("input").inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each(["remove", "hide"])("重复经历 %s 后撤销不会清空其他条目的同值手填内容", async action => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label></fieldset>';
  const { page, send } = await formPage(row.repeat(2));
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "同一家公司" }] });
    await page.locator("input").nth(1).fill("同一家公司");
    await page.locator("fieldset").first().evaluate((el, action) => {
      if (action === "remove") el.remove(); else el.setAttribute("hidden", "");
    }, action);
    expect(await send({ action: "undo" })).toMatchObject({ results: [{ reason: "字段已修改或不可用，保留当前内容" }] });
    expect(await page.locator("input:visible").inputValue()).toBe("同一家公司");
  } finally { await page.close(); }
});

it("重复经历重排后仍撤销最初填写的控件", async () => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label></fieldset>';
  const { page, send } = await formPage(row.repeat(2));
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "同一家公司" }] });
    await page.locator("input").nth(1).fill("同一家公司");
    await page.locator("fieldset").first().evaluate(el => document.body.append(el));
    expect(await send({ action: "undo" })).toMatchObject({ results: [{ reason: "" }], history: [] });
    expect(await page.locator("input").first().inputValue()).toBe("同一家公司");
    expect(await page.locator("input").last().inputValue()).toBe("");
  } finally { await page.close(); }
});

it.each([1, 2])("重新加载后恢复撤销只接受唯一字段，原有 %s 个同名字段", async count => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label></fieldset>';
  const original = await formPage(row.repeat(count));
  let restored: Awaited<ReturnType<typeof formPage>> | undefined;
  try {
    const { fields } = await original.send({ action: "scan" }) as Scan;
    const result = await original.send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "同一家公司" }] }) as { history: unknown };
    restored = await formPage(row.replace("<input>", '<input value="同一家公司">'), result.history);
    await restored.send({ action: "undo" });
    expect(await restored.page.locator("input").inputValue()).toBe(count === 1 ? "" : "同一家公司");
  } finally { await original.page.close(); await restored?.page.close(); }
});

it.each([1, 2])("刷新后等待异步字段恢复撤销，出现 %s 个同名字段", async count => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label></fieldset>';
  const original = await formPage(row);
  let restored: Awaited<ReturnType<typeof formPage>> | undefined;
  try {
    const { fields } = await original.send({ action: "scan" }) as Scan;
    const filled = await original.send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "同一家公司" }] }) as { history: unknown };
    restored = await formPage('<main id="loading"></main>', filled.history);
    expect(await restored.send({ action: "undo" })).toMatchObject({ history: filled.history });
    await restored.page.locator("#loading").evaluate((el, html) => { el.innerHTML = html; },
      row.replace("<input>", '<input value="同一家公司">').repeat(count));
    const result = await restored.send({ action: "undo" });
    if (count === 1) {
      expect(result).toMatchObject({ history: [], results: [{ reason: "" }] });
      expect(await restored.page.locator("input").inputValue()).toBe("");
    } else {
      const ambiguousHistory = structuredClone(filled.history) as { entries: { unique: boolean }[] }[];
      for (const batch of ambiguousHistory) for (const entry of batch.entries) entry.unique = false;
      expect(result).toMatchObject({ history: ambiguousHistory });
      await restored.page.locator("fieldset").last().evaluate(el => el.remove());
      await restored.send({ action: "undo" });
      expect(await restored.page.locator("input").inputValue()).toBe("同一家公司");
    }
  } finally { await original.page.close(); await restored?.page.close(); }
});

it.each(["scan", "undo"])("刷新后恢复的字段出现重名项，%s 后保留内容和历史且不再绑定", async action => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label></fieldset>';
  const original = await formPage(row);
  let restored: Awaited<ReturnType<typeof formPage>> | undefined;
  try {
    const { fields } = await original.send({ action: "scan" }) as Scan;
    const filled = await original.send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "同一家公司" }] }) as { history: unknown };
    const populated = row.replace("<input>", '<input value="同一家公司">');
    restored = await formPage(populated, filled.history);
    await restored.page.evaluate(html => document.body.insertAdjacentHTML("beforeend", html), populated);
    const ambiguousHistory = structuredClone(filled.history) as { entries: { unique: boolean }[] }[];
    for (const batch of ambiguousHistory) for (const entry of batch.entries) entry.unique = false;
    expect(await restored.send({ action })).toMatchObject({ history: ambiguousHistory });
    expect(await restored.page.locator("input").evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value)))
      .toEqual(["同一家公司", "同一家公司"]);
    if (action === "scan") await restored.page.locator("fieldset").last().evaluate(el => el.remove());
    expect(await restored.send({ action: "undo" })).toMatchObject({
      results: [{ reason: "字段已修改或不可用，保留当前内容" }], history: ambiguousHistory,
    });
    if (action === "undo") await restored.page.locator("fieldset").last().evaluate(el => el.remove());
    expect(await restored.send({ action: "undo" })).toMatchObject({ history: ambiguousHistory });
    expect(await restored.page.locator("input").inputValue()).toBe("同一家公司");
  } finally { await original.page.close(); await restored?.page.close(); }
});

it("同页填写后新增同名字段仍只撤销实际填写的控件", async () => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label></fieldset>';
  const { page, send } = await formPage(row);
  try {
    const { fields } = await send({ action: "scan" }) as Scan;
    await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "同一家公司" }] });
    await page.evaluate(html => document.body.insertAdjacentHTML("beforeend", html), row.replace("<input>", '<input value="同一家公司">'));
    expect(await send({ action: "undo" })).toMatchObject({ results: [{ reason: "" }], history: [] });
    expect(await page.locator("input").evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value)))
      .toEqual(["", "同一家公司"]);
  } finally { await page.close(); }
});

it.each([
  { label: "个人优势", value: "", readOnly: false, reason: "" },
  { label: "个人优势", value: "手填内容", readOnly: false, reason: "已有内容" },
  { label: "个人优势", value: "", readOnly: true, reason: "只读" },
  { label: "验证码", value: "", readOnly: false, reason: "本人填写" },
])("动态新增当前框可填写且保留保护：$label / $reason", async ({ label, value, readOnly, reason }) => {
  const { page, send } = await formPage('<label>姓名<input></label>');
  try {
    await page.evaluate(({ label, value, readOnly }) => {
      const wrapper = document.createElement("label"); wrapper.textContent = label;
      const input = document.createElement("textarea"); input.id = "dynamic"; input.value = value; input.readOnly = readOnly;
      wrapper.append(input); document.body.append(wrapper); input.focus();
    }, { label, value, readOnly });
    expect(await send({ action: "current", source, value: "擅长技术沟通" })).toMatchObject({ results: [{ reason }] });
    expect(await page.locator("#dynamic").inputValue()).toBe(reason ? value : "擅长技术沟通");
    if (!reason) {
      await send({ action: "undo" });
      expect(await page.locator("#dynamic").inputValue()).toBe("");
    }
  } finally { await page.close(); }
});

it("异步 ARIA 下拉按唯一选项填写，自定义年月输入保留控件格式", async () => {
  const { page, send } = await formPage('<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label><fieldset><legend>教育经历</legend><label>入学时间<span class="ant-picker"><input placeholder="YYYY/MM"></span></label></fieldset>');
  try {
    await page.evaluate(() => {
      const combo = document.querySelector("[role=combobox]")!;
      combo.addEventListener("click", () => setTimeout(() => {
        const list = document.createElement("div"); list.id = "degrees"; list.setAttribute("role", "listbox");
        for (const text of ["本科", "硕士"]) {
          const option = document.createElement("div"); option.setAttribute("role", "option"); option.textContent = text;
          option.onclick = () => { combo.textContent = text; list.remove(); }; list.append(option);
        }
        document.body.append(list);
      }, 20));
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(fields.map(field => field.key)).toEqual(["degree", "start"]);
    const result = await send({ action: "fill", source, entries: fields.map(field => ({ id: field.id, value: field.key === "degree" ? "本科" : "2020-09" })) });
    expect(result).toMatchObject({ results: [{ reason: "" }, { reason: "" }] });
    expect(await page.locator('[role="combobox"]').textContent()).toBe("本科");
    expect(await page.locator("input").inputValue()).toBe("2020/09");
  } finally { await page.close(); }
});

it.each(["unique", "duplicate", "disabled"])("列表先显示、选项后加载时等待并校验匹配：%s", async mode => {
  const { page, send } = await formPage('<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>');
  try {
    await page.evaluate(() => {
      const combo = document.querySelector<HTMLButtonElement>("[role=combobox]")!;
      combo.onclick = () => {
        const list = document.createElement("div"); list.id = "degrees"; list.setAttribute("role", "listbox");
        list.textContent = "加载中"; document.body.append(list);
      };
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    const pending = send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "本科" }] });
    await page.locator("#degrees").waitFor({ state: "visible" });
    await page.evaluate(mode => {
      const combo = document.querySelector("[role=combobox]")!, list = document.getElementById("degrees")!;
      list.replaceChildren();
      for (let index = 0; index < (mode === "duplicate" ? 2 : 1); index++) {
        const option = document.createElement("button"); option.setAttribute("role", "option"); option.textContent = "本科";
        if (mode === "disabled") option.setAttribute("aria-disabled", "true");
        option.onclick = () => { combo.textContent = "本科"; list.remove(); }; list.append(option);
      }
    }, mode);
    expect(await pending).toMatchObject({ results: [{ reason: mode === "unique" ? "" : "下拉选项不匹配，请手动选择" }] });
    expect(await page.locator("[role=combobox]").textContent()).toBe(mode === "unique" ? "本科" : "请选择");
  } finally { await page.close(); }
});

it("等待异步下拉时重开助手，不执行旧会话的选择", async () => {
  const { page, send } = await formPage('<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>');
  try {
    await page.evaluate(() => {
      const combo = document.querySelector<HTMLButtonElement>("[role=combobox]")!;
      combo.onclick = () => { combo.dataset.opened = "true"; };
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    const pending = send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "本科" }] });
    await page.waitForFunction(() => document.querySelector("[data-opened=true]"));
    await send({ action: "open", href: "about:blank" }, "replacement");
    await page.evaluate(() => {
      const list = document.createElement("div"); list.id = "degrees";
      const option = document.createElement("button"); option.setAttribute("role", "option"); option.textContent = "本科";
      option.onclick = () => { document.querySelector("[role=combobox]")!.textContent = "本科"; };
      list.append(option); document.body.append(list);
    });
    await pending;
    expect(await page.locator('[role="combobox"]').textContent()).toBe("请选择");
  } finally { await page.close(); }
});

it("下拉改写选中值后保留来源，手动清空后可撤销", async () => {
  const { page, send } = await formPage('<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>');
  try {
    await page.evaluate(() => {
      const combo = document.querySelector<HTMLButtonElement>("[role=combobox]")!;
      combo.onclick = () => {
        const list = document.createElement("div"); list.id = "degrees";
        const option = document.createElement("button"); option.setAttribute("role", "option"); option.textContent = "本科";
        option.onclick = () => { combo.textContent = "本科（学士）"; list.remove(); };
        list.append(option); document.body.append(list);
      };
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    expect(await send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "本科" }] })).toMatchObject({
      results: [{ reason: "网页未确认下拉选择，请手动核对" }],
      history: [{ source, entries: [{ before: "请选择", value: "本科（学士）" }] }],
    });
    expect(await send({ action: "undo" })).toMatchObject({ results: [{ reason: "请在网页手动清空此下拉项后再次撤销" }] });
    await page.locator("[role=combobox]").evaluate(combo => { combo.textContent = "请选择"; });
    expect(await send({ action: "undo" })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it.each(["fill", "current"])("%s 下拉选择超时后保留来源，提前撤销不能丢失延迟生效的填写", async action => {
  const html = '<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>';
  const { page, send } = await formPage(html);
  try {
    await page.evaluate(() => {
      const combo = document.querySelector<HTMLButtonElement>("[role=combobox]")!;
      combo.onclick = () => {
        const list = document.createElement("div"); list.id = "degrees";
        const option = document.createElement("button"); option.setAttribute("role", "option"); option.textContent = "本科";
        option.onclick = () => { Reflect.set(window, "finishSelection", () => { combo.textContent = "本科"; list.remove(); }); };
        list.append(option); document.body.append(list);
      };
      combo.focus();
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    const result = await send({ action, source, value: "本科", entries: [{ id: fields[0]!.id, value: "本科" }] }) as { history: unknown };
    expect(result).toMatchObject({ results: [{ reason: "网页未确认下拉选择，请手动核对" }],
      history: [{ source, entries: [{ before: "请选择", pending: true }] }] });
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }], results: [{ reason: expect.any(String) }] });
    // SPA navigation keeps the same pending callback alive, unlike a full reload.
    await page.evaluate(() => window.history.pushState(null, "", "#next"));
    await send({ action: "open", href: "about:blank#next", history: [] });
    await page.evaluate(() => window.history.back());
    await page.waitForFunction(() => location.href === "about:blank");
    await send({ action: "open", href: "about:blank", history: result.history });
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }] });
    await page.evaluate(() => Reflect.get(window, "finishSelection")());
    expect(await send({ action: "scan" })).toMatchObject({ history: [{ source }] });
    expect(await page.locator("[role=combobox]").textContent()).toBe("本科");
    await page.locator("[role=combobox]").evaluate(combo => { combo.textContent = "请选择"; });
    expect(await send({ action: "undo" })).toMatchObject({ history: [] });
    const reloaded = await formPage(html, result.history);
    try { expect(await reloaded.send({ action: "undo" })).toMatchObject({ history: [] }); }
    finally { await reloaded.page.close(); }
  } finally { await page.close(); }
});

it.each([false, true])("下拉中断后刷新并重试，成功值仍可保存草稿，历史仅有检查点：%s", async checkpointOnly => {
  const html = '<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>' +
    '<div id="degrees" hidden><button type="button" role="option">本科</button></div>';
  const first = await formPage(html);
  let reloaded: Awaited<ReturnType<typeof formPage>> | undefined;
  try {
    await first.page.locator("[role=combobox]").evaluate((combo: HTMLButtonElement) => {
      combo.onclick = () => { document.getElementById("degrees")!.hidden = false; };
    });
    const field = (await first.send({ action: "scan" }) as Scan).fields[0]!;
    let history: unknown = [{ source, entries: [{ fingerprint: field.fingerprint, unique: true, label: field.label, before: "请选择", pending: true }] }];
    if (!checkpointOnly) {
      const failed = await first.send({ action: "fill", source, entries: [{ ...field, value: "本科" }] }) as { history: unknown };
      expect(failed).toMatchObject({ results: [{ reason: expect.stringContaining("未确认") }], history: [{ entries: [{ pending: true }] }] });
      history = failed.history;
    }
    reloaded = await formPage(html, history);
    await reloaded.page.evaluate(() => {
      const combo = document.querySelector<HTMLButtonElement>("[role=combobox]")!;
      combo.onclick = () => { document.getElementById("degrees")!.hidden = false; };
      document.querySelector<HTMLButtonElement>("[role=option]")!.onclick = () => {
        combo.textContent = "本科"; document.getElementById("degrees")!.hidden = true;
      };
      Reflect.get(window, "chrome").runtime.sendMessage = async () => {
        const scan = await new Promise(resolve => Reflect.get(window, "formListener")({ channel: "resume-life:form", action: "scan", ticket: "fixture" }, { id: "fixture" }, resolve));
        Reflect.set(window, "checkpointHistory", structuredClone(Reflect.get(scan as object, "history")));
        return { value: true };
      };
    });
    const current = (await reloaded.send({ action: "scan" }) as Scan).fields[0]!;
    if (checkpointOnly) {
      expect(await reloaded.send({ action: "fill", source, entries: [{ ...current, value: "本科" }] }))
        .toMatchObject({ results: [{ reason: expect.stringContaining("先还原此项并撤销") }] });
      expect(await reloaded.page.locator("[role=combobox]").textContent()).toBe("请选择");
      expect(await reloaded.send({ action: "undo" })).toMatchObject({ history: [] });
    }
    expect(await reloaded.send({ action: "fill", checkpoint: true, source, entries: [{ ...current, value: "本科" }] }))
      .toMatchObject({ results: [{ reason: "" }] });
    expect(await reloaded.page.evaluate(() => Reflect.get(window, "checkpointHistory").at(-1)))
      .toMatchObject({ source, entries: [{ pending: true }] });
    expect(await reloaded.send({ action: "snapshot" })).toMatchObject({ values: [expect.objectContaining({ value: "本科", source })], skipped: [] });
    expect(await reloaded.send({ action: "scan" })).toMatchObject({ fields: [{ constraints: { hint: "" } }] });
  } finally { await first.page.close(); await reloaded?.page.close(); }
});

it("等待下拉期间用户选择的值不记成助手写入，也不能撤销", async () => {
  const { page, send } = await formPage('<label>学历<button type="button" role="combobox" aria-controls="degrees">请选择</button></label>');
  try {
    await page.locator("[role=combobox]").evaluate((combo: HTMLButtonElement) => {
      combo.onclick = () => { combo.dataset.opened = "true"; };
    });
    const { fields } = await send({ action: "scan" }) as Scan;
    const pending = send({ action: "fill", source, entries: [{ id: fields[0]!.id, value: "本科" }] });
    await page.waitForFunction(() => document.querySelector("[data-opened=true]"));
    await page.evaluate(() => {
      document.querySelector("[role=combobox]")!.textContent = "硕士";
      const list = document.createElement("div"); list.id = "degrees";
      const option = document.createElement("button"); option.setAttribute("role", "option"); option.textContent = "本科";
      list.append(option); document.body.append(list);
    });
    expect(await pending).toMatchObject({ results: [{ reason: "已有内容" }], history: [] });
    await send({ action: "undo" });
    expect(await page.locator("[role=combobox]").textContent()).toBe("硕士");
  } finally { await page.close(); }
});

async function panelPage(exportIssues: Record<string, string>[] = [], capture?: () => Promise<unknown>, fixture: {
  html?: string; groups?: ReturnType<typeof resumeAutofillGroups>; preferences?: object; sourceScope?: string; draftPreferences?: object; appId?: number;
  url?: string; setup?: (page: Page) => Promise<void>;
  saveAnswer?: () => Promise<unknown>;
  answers?: () => Promise<unknown>;
  command?: (message: { action: string; state?: object; applicationId?: number; id?: number; title?: string; due_time?: string; done?: boolean }) => Promise<unknown>;
} = {}) {
  const form = await formPage(fixture.html ?? '<label>姓名<input id="name"></label>', undefined, fixture.url);
  await fixture.setup?.(form.page);
  let preferences = fixture.preferences;
  const panel = await browser.newPage();
  await panel.exposeFunction("fixtureCommand", async (message: { action: string; state?: object; applicationId?: number; id?: number; title?: string; due_time?: string; done?: boolean }) => {
    const overridden = await fixture.command?.(message);
    if (overridden !== undefined) return overridden;
    if (["scan", "fill", "current", "undo", "preflight"].includes(message.action)) return { value: await form.send(message) };
    if (message.action === "preferences") preferences = message.state;
    if (message.action === "draft") return { value: fixture.draftPreferences ? { count: 0, savedAt: "2026-12-03T00:00:00Z" } : null };
    if (message.action === "restoreDraft") return { value: { results: [], history: [], preferences: fixture.draftPreferences } };
    if (message.action === "answers") return fixture.answers ? fixture.answers() : { value: [] };
    if (message.action === "followup") return { value: { application: { id: fixture.appId ?? 9, company: "公司", role: "开发", stage: "interested" }, tasks: [], interviews: [] } };
    if (message.action === "saveAnswer" && fixture.saveAnswer) return fixture.saveAnswer();
    if (message.action === "catalog") return { value: {
      resumes: [{ id: 1, title: "测试简历", versions: [{ id: 11, version: 1, name: "旧版" }, { id: 12, version: 2, name: "新版" }] }],
      app: { id: fixture.appId ?? 9, company: "公司", role: "开发", stage: "interested", resume_id: 1, resume_version_id: 11 },
      preferences, sourceScope: fixture.sourceScope,
    } };
    if (message.action === "resume") return { value: { groups: fixture.groups ?? [{ id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: "示例" }] }] } };
    if (message.action === "download") return { value: { review: exportIssues } };
    if (message.action === "capture" && capture) return capture();
    return { value: true };
  });
  await panel.setContent(fs.readFileSync("chrome-extension/panel.html", "utf8").replace(/<link[^>]*>/g, "").replace(/<script[^>]*>[\s\S]*?<\/script>/g, ""));
  await panel.evaluate(() => Object.assign(window, { chrome: { runtime: { sendMessage: (m: object) => Reflect.get(window, "fixtureCommand")(m) } } }));
  await panel.addScriptTag({ content: fs.readFileSync("chrome-extension/panel.js", "utf8") });
  await panel.waitForFunction(() => document.querySelector("#library .copy-field"));
  await panel.waitForFunction(() => !document.querySelector("#preflight-status")!.textContent!.includes("正在"));
  return { panel, form: form.page, send: form.send, savedPreferences: () => preferences };
}
async function waitForStatus(page: Page, text: string) {
  await page.waitForFunction(text => document.querySelector("#status")!.textContent!.includes(text), text);
}

it("填写前显示超限，修正后单项重试保留其他内容与版本约束", async () => {
  const { panel, form } = await panelPage([], undefined, {
    html: '<label>姓名<input id="name"></label><label>自我评价<textarea maxlength="4"></textarea></label>',
    groups: [
      { id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: "张三" }] },
      { id: "summary", type: "summary", title: "自我评价", fields: [{ key: "summary", label: "自我评价", value: "需要压缩的内容" }] },
    ],
  });
  try {
    const row = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "自我评价", exact: true }) });
    await expect.poll(() => row.locator(".field-check").textContent()).toContain("超过字数限制");
    expect(await form.locator("#name").inputValue()).toBe("");
    await row.getByText("修改本次填写", { exact: true }).click();
    await row.getByLabel("自我评价本次填写内容").fill("阻止");
    await form.locator("textarea").evaluate((el: HTMLTextAreaElement) => { el.oninput = () => el.setCustomValidity(el.value === "阻止" ? "需要修改" : ""); });
    await expect.poll(() => row.getByRole("button", { name: "填入此项" }).isEnabled()).toBe(true);
    await panel.locator("#fill").click(); await waitForStatus(panel, "网页校验未通过");
    expect(await form.locator("#name").inputValue()).toBe("张三");
    expect(await form.locator("textarea").inputValue()).toBe("");
    await form.locator("#name").fill("本人修改");
    await row.getByText("修改本次填写", { exact: true }).click();
    await row.getByLabel("自我评价本次填写内容").fill("合格");
    await expect.poll(() => row.getByRole("button", { name: "重试此项" }).isEnabled()).toBe(true);
    await row.getByRole("button", { name: "重试此项" }).click(); await waitForStatus(panel, "已填入 1 项");
    expect(await form.locator("textarea").inputValue()).toBe("合格");
    expect(await form.locator("#name").inputValue()).toBe("本人修改");
    await panel.locator("#version").selectOption("12");
    await expect.poll(() => panel.locator("#mark").isDisabled()).toBe(true);
  } finally { await panel.close(); await form.close(); }
});

it.each([0, 2])("BOSS 学校候选有 %s 项时面板可修改并重试单项", async matches => {
  const { panel, form } = await panelPage([], undefined, {
    html: bossEducationHtml, url: "https://www.zhipin.com/web/geek/resume",
    setup: async page => {
      await page.evaluate(installBossEducationControls);
      await page.locator(".school-name-select").evaluate((root, matches) => { (root as HTMLElement).dataset.matches = String(matches); }, matches);
    },
    groups: [{ id: "school", type: "education", title: "示例大学", fields: [{ key: "school", label: "学校", value: "示例大学" }] }],
  });
  try {
    await panel.locator("#fill").click(); await waitForStatus(panel, "下拉选项不匹配");
    expect(await form.locator(".school-name-select input").inputValue()).toBe("");
    const row = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "学校名称", exact: true }) });
    await row.getByRole("button", { name: "修改本次填写" }).click();
    await row.getByLabel("学校名称本次填写内容").fill("另一所大学");
    await form.locator(".school-name-select").evaluate(root => { (root as HTMLElement).dataset.matches = "1"; });
    await expect.poll(() => row.getByRole("button", { name: "重试此项" }).isEnabled()).toBe(true);
    await row.getByRole("button", { name: "重试此项" }).click(); await waitForStatus(panel, "已填入 1 项");
    expect(await form.locator(".school-name-select input").inputValue()).toBe("另一所大学");
    expect(await form.locator(".school-name-select").getAttribute("data-selected")).toBe("true");
    expect(await panel.locator("#version").inputValue()).toBe("11");
  } finally { await panel.close(); await form.close(); }
});

it("未填入的本页修改不会带入另一个简历版本", async () => {
  const { panel, form } = await panelPage();
  try {
    await panel.getByText("修改本次填写", { exact: true }).click();
    await panel.getByLabel("姓名本次填写内容").fill("旧版修改");
    await panel.locator("#scan").click(); await waitForStatus(panel, "已重新识别");
    expect(await panel.getByLabel("姓名本次填写内容").inputValue()).toBe("旧版修改");
    await panel.locator("#version").selectOption("12");
    await expect.poll(() => panel.getByLabel("姓名本次填写内容").inputValue()).toBe("示例");
  } finally { await panel.close(); await form.close(); }
});

it.each([false, true])("简历版本读取期间禁止本次修改与填写，读取失败：%s", async fail => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  let hold = false;
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (hold && message.action === "resume") {
      hold = false; started.resolve(); await pending.promise;
      if (fail) return { error: "简历读取失败" };
    }
  } });
  try {
    await panel.waitForFunction("ready && answerLocks === 0");
    hold = true;
    await panel.locator("#version").selectOption("12"); await started.promise;
    expect(await panel.getByRole("button", { name: "修改本次填写" }).count()).toBe(0);
    expect(await panel.locator("#fill").isDisabled()).toBe(true);
    pending.resolve();
    if (fail) {
      await waitForStatus(panel, "简历读取失败");
      expect(await panel.getByRole("button", { name: "修改本次填写" }).count()).toBe(0);
      expect(await panel.locator("#fill").isDisabled()).toBe(true);
      await panel.locator("#version").selectOption("11");
    }
    await panel.getByRole("button", { name: "修改本次填写" }).click();
    await panel.getByLabel("姓名本次填写内容").fill("保留的修改");
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入 1 项");
    expect(await form.locator("#name").inputValue()).toBe("保留的修改");
  } finally { pending.resolve(); await panel.close(); await form.close(); }
});

it("简历旧响应晚到不能提前开放当前版本的本次修改", async () => {
  const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const loads: Promise<unknown>[] = [];
  let hold = false, requests = 0;
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (hold && message.action === "resume") await pending[requests++]!.promise;
  } });
  try {
    await panel.waitForFunction("ready && answerLocks === 0");
    hold = true;
    const first = panel.evaluate("document.querySelector('#version').value = '12'; loadResume()");
    loads.push(first);
    await expect.poll(() => requests).toBe(1);
    const latest = panel.evaluate("document.querySelector('#version').value = '11'; loadResume()");
    loads.push(latest);
    await expect.poll(() => requests).toBe(2);
    pending[0]!.resolve(); await first;
    expect(await panel.getByRole("button", { name: "修改本次填写" }).count()).toBe(0);
    expect(await panel.locator("#fill").isDisabled()).toBe(true);
    pending[1]!.resolve(); await latest;
    expect(await panel.getByRole("button", { name: "修改本次填写" }).count()).toBe(1);
  } finally { pending.forEach(item => item.resolve()); await Promise.allSettled(loads); await panel.close(); await form.close(); }
});

it("岗位待办按期限排列，可新增和完成，失败时保留输入并先核对结果", async () => {
  const tasks = [{ id: 1, title: "较晚的任务", done: false, due_time: "2027-01-01T00:00:00Z" },
    { id: 2, title: "过期笔试", done: false, due_time: "2020-01-01T00:00:00Z" }];
  let fail = true, writes = 0;
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (message.action === "followup") return { value: { application: { id: 9, company: "公司", role: "开发", stage: "applied" }, tasks,
      interviews: [{ round_name: "技术面", status: "scheduled", interview_time: "2027-01-03T02:00:00Z" }] } };
    if (message.action === "createTask") {
      expect(message.applicationId).toBe(9); writes++;
      if (fail) return { error: "保存结果待核对" };
      expect(message.due_time).toMatch(/Z$/);
      tasks.push({ id: 3, title: message.title!, done: false, due_time: message.due_time! }); return { value: true };
    }
    if (message.action === "toggleTask") { tasks.find(task => task.id === message.id)!.done = message.done!; return { value: true }; }
  } });
  try {
    await expect.poll(() => panel.locator("#followup-status").textContent()).toContain("待完成 2 项");
    expect(await panel.locator("#followup-tasks label").first().textContent()).toBe("过期笔试");
    expect(await panel.locator("#followup-interviews").textContent()).toContain("技术面");
    await panel.locator("#task-title").fill("跟进面试结果"); await panel.locator("#task-due").fill("2026-12-15T10:30");
    await panel.locator("#task-create").click();
    await expect.poll(() => panel.locator("#followup-status").textContent()).toContain("保存结果待核对");
    expect(await panel.locator("#task-title").inputValue()).toBe("跟进面试结果");
    expect(await panel.locator("#followup-form").getAttribute("inert")).not.toBeNull();
    expect(writes).toBe(1); fail = false;
    await panel.locator("#followup-reload").click();
    await expect.poll(() => panel.locator("#followup-form").getAttribute("inert")).toBeNull();
    await panel.locator("#task-create").click();
    await expect.poll(() => panel.locator("#followup-status").textContent()).toBe("已保存到看板待办");
    expect(writes).toBe(2); expect(await panel.locator("#task-title").inputValue()).toBe("");
    await panel.getByRole("checkbox", { name: "跟进面试结果" }).click();
    await expect.poll(() => tasks[2]!.done).toBe(true);
    await expect.poll(() => panel.getByRole("checkbox", { name: "跟进面试结果" }).isChecked()).toBe(true);
  } finally { await panel.close(); await form.close(); }
});

it("待办拒绝夏令时跳过的本地时间，保留输入供修正", async () => {
  const writes: string[] = [];
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (message.action === "createTask") { writes.push(message.due_time!); return { value: true }; }
  } });
  try {
    const session = await panel.context().newCDPSession(panel);
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Paris" });
    await panel.waitForFunction(() => !document.getElementById("followup-form")!.inert);
    await panel.locator("#task-title").fill("跟进面试");
    await panel.locator("#task-due").fill("2027-03-28T02:30");
    await panel.locator("#task-create").click();
    await expect.poll(() => panel.locator("#followup-status").textContent()).toContain("请选择存在的本地日期和时间");
    expect(writes).toEqual([]);
    expect(await panel.locator("#task-title").inputValue()).toBe("跟进面试");
    expect(await panel.locator("#task-due").inputValue()).toBe("2027-03-28T02:30");
    await panel.locator("#task-due").fill("2027-03-28T03:30");
    await panel.locator("#task-create").click();
    await expect.poll(() => writes).toEqual(["2027-03-28T01:30:00.000Z"]);
  } finally { await panel.close(); await form.close(); }
});

it.each(["岗位", "工作区"])("待办刷新保留未提交内容，切换%s后清空且忽略旧响应", async change => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  let hold = false;
  const fixture = { appId: 9, sourceScope: "original", command: async (message: { action: string }) => {
    if (message.action === "followup" && hold) {
      hold = false; started.resolve(); await pending.promise;
      return { error: "旧岗位读取失败" };
    }
  } };
  const { panel, form } = await panelPage([], undefined, fixture);
  try {
    await expect.poll(() => panel.locator("#followup-form").getAttribute("inert")).toBeNull();
    await panel.locator("#task-title").fill("跟进原岗位"); await panel.locator("#task-due").fill("2027-01-09T09:30");
    await panel.locator("#followup-reload").click();
    await expect.poll(() => panel.locator("#followup-form").getAttribute("inert")).toBeNull();
    expect(await panel.locator("#task-title").inputValue()).toBe("跟进原岗位");
    hold = true; const stale = panel.evaluate("loadFollowup()"); await started.promise;
    if (change === "岗位") fixture.appId = 10; else fixture.sourceScope = "another-workspace";
    await panel.locator("#retry").evaluate((button: HTMLButtonElement) => button.click());
    await expect.poll(() => panel.locator("#task-title").inputValue()).toBe("");
    await expect.poll(() => panel.locator("#followup-status").textContent()).toBe("待完成 0 项");
    expect(await panel.locator("#task-due").inputValue()).toBe("");
    pending.resolve(); await stale;
    expect(await panel.locator("#followup-status").textContent()).toBe("待完成 0 项");
    expect(await panel.locator("#followup-form").getAttribute("inert")).toBeNull();
  } finally { pending.resolve(); await panel.close(); await form.close(); }
});

it("切换简历版本立即保存选择，读取未完成时导航不会丢失偏好", async () => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  let hold = false, storedVersion = 0, versionAtRequest = 0;
  const { panel, form, savedPreferences } = await panelPage([], undefined, { command: async message => {
    if (message.action === "preferences") storedVersion = Reflect.get(message.state!, "version");
    if (hold && message.action === "resume") { versionAtRequest = storedVersion; started.resolve(); await pending.promise; }
  } });
  try {
    await panel.waitForFunction("ready && answerLocks === 0");
    hold = true;
    await panel.locator("#version").selectOption("12"); await started.promise;
    await expect.poll(() => Reflect.get(savedPreferences()!, "version"), { timeout: 1000 }).toBe(12);
    expect(versionAtRequest).toBe(12);
  } finally { pending.resolve(); await panel.close(); await form.close(); }
});

it.each(["restoreDraft", "scan"])("草稿恢复在 %s 中断后暂停原有自动保存", async failingAction => {
  let restoring = false, saves = 0;
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (message.action === "saveDraft") { saves++; return { value: { count: 2, savedAt: "2026-12-03T00:00:00Z" } }; }
    if (message.action === "restoreDraft") restoring = true;
    if (restoring && message.action === failingAction) return { error: "模拟恢复中断" };
  } });
  try {
    await panel.clock.install();
    await panel.locator("#draft-tools summary").click(); await panel.locator("#draft-save").click();
    await waitForStatus(panel, "草稿已保存");
    await panel.locator("#draft-restore").click(); await waitForStatus(panel, "模拟恢复中断");
    expect(await panel.locator("#draft-auto-status").textContent()).toContain("自动更新已暂停");
    await panel.clock.runFor(4000);
    expect(saves).toBe(1);
  } finally { await panel.close(); await form.close(); }
});

it.each(["确认岗位", "清除草稿"])("等待偏好保存的自动更新在%s后不再写入草稿", async action => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  const stored = { unlinked: "", application: "原岗位草稿的重要内容" } as { unlinked: string | null; application: string | null };
  let linked = false, holdPreferences = false, saves = 0;
  const summary = () => stored[linked ? "application" : "unlinked"] === null ? null : { count: 1, savedAt: "2026-12-03T00:00:00Z" };
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (message.action === "preferences" && holdPreferences) {
      holdPreferences = false; started.resolve(); await pending.promise;
    }
    if (message.action === "catalog") return { value: {
      resumes: [{ id: 1, title: "测试简历", versions: [{ id: 11, version: 1, name: "发布版" }] }],
      app: linked ? { id: 9, company: "公司", role: "开发", stage: "interested" } : null,
    } };
    if (message.action === "draftApplications") return { value: linked ? [] : [{ id: 9, company: "公司", role: "开发", revision: "draft-revision" }] };
    if (message.action === "draft") return { value: summary() };
    if (message.action === "saveDraft") {
      saves++; stored[linked ? "application" : "unlinked"] = "当前网页内容";
      return { value: summary() };
    }
    if (message.action === "resumeDraft") { linked = true; return { value: true }; }
    if (message.action === "deleteDraft") { stored[linked ? "application" : "unlinked"] = null; return { value: null }; }
  } });
  try {
    await panel.locator("#draft-tools summary").click();
    await panel.locator("#draft-save").click(); await waitForStatus(panel, "草稿已保存");
    holdPreferences = true;
    await panel.locator("#scan").click(); await started.promise;
    await panel.waitForFunction("draftSaving");
    if (action === "确认岗位") {
      await panel.locator("#draft-application").selectOption("9");
      await panel.locator("#draft-resume").click();
    } else {
      panel.once("dialog", dialog => dialog.accept());
      await panel.locator("#draft-delete").click();
    }
    // A source reload now waits for preferences; finish the pending write only
    // after the user action has had a chance to stop the background snapshot.
    pending.resolve();
    await waitForStatus(panel, action === "清除草稿" ? "草稿已清除" : "已关联所选岗位");
    await panel.waitForFunction("!draftSaving");
    expect(stored.application).toBe("原岗位草稿的重要内容");
    if (action === "清除草稿") expect(stored.unlinked).toBeNull();
    expect(saves).toBe(1);
  } finally { pending.resolve(); await panel.close(); await form.close(); }
});

it.each([["保存", false], ["保存", true], ["重新读取", false], ["重新读取", true]] as const)("回答%s等待期间不能切换或覆盖编辑内容，请求失败：%s", async (action, failed) => {
  const started = Promise.withResolvers<void>(), saved = Promise.withResolvers<unknown>();
  let reads = 0;
  const pending = () => { started.resolve(); return saved.promise; };
  const { panel, form } = await panelPage([], undefined, { saveAnswer: pending,
    answers: () => ++reads === 1 ? Promise.resolve({ value: [] }) : pending() });
  try {
    await panel.locator("#answer-tab").click(); await panel.locator("#answer-new").click();
    await panel.locator("#answer-question").fill("原问题"); await panel.locator("#answer-text").fill("原回答");
    await panel.locator(action === "保存" ? "#answer-save" : "#answer-reload").click(); await started.promise;
    // Use real pointer/key events: a blocked action must not wait until the save finishes.
    for (const id of ["answer-new", "answer-text"]) {
      const target = panel.locator("#" + id); await target.scrollIntoViewIfNeeded();
      const box = (await target.boundingBox())!;
      await panel.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    await panel.keyboard.insertText("等待期间输入");
    expect(await panel.locator("#answer-question").inputValue()).toBe("原问题");
    expect(await panel.locator("#answer-text").inputValue()).toBe("原回答");
    saved.resolve(failed ? { error: "模拟存储失败" } : { value: [] });
    await waitForStatus(panel, failed ? "模拟存储失败" : action === "保存" ? "已保存回答" : "已重新读取回答");
    if (failed) expect(await panel.locator("#answer-text").inputValue()).toBe("原回答");
    await panel.locator("#answer-new").click();
    await panel.locator("#answer-text").fill("下一条回答");
    expect(await panel.locator("#answer-text").inputValue()).toBe("下一条回答");
  } finally { saved.resolve({ value: [] }); await panel.close(); await form.close(); }
});

it.each([["resumeDraft", false], ["resumeDraft", true], ["catalog", false], ["catalog", true]] as const)("确认岗位等待 %s 时锁定回答编辑，请求失败：%s", async (action, failed) => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  let resuming = false;
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (message.action === "resumeDraft") resuming = true;
    if (resuming && message.action === action) {
      started.resolve(); await pending.promise;
      if (failed) return { error: "模拟岗位读取失败" };
    }
    if (message.action === "draftApplications") return { value: [{ id: 9, company: "公司", role: "开发", revision: "draft-revision" }] };
    if (message.action === "catalog") return { value: {
      resumes: [{ id: 1, title: "测试简历", versions: [{ id: 11, version: 1, name: "发布版" }] }],
      app: resuming ? { id: 9, company: "公司", role: "开发", stage: "interested" } : null,
    } };
  } });
  try {
    await panel.locator("#answer-tab").click(); await panel.locator("#answer-new").click();
    await panel.locator("#answer-question").fill("原问题"); await panel.locator("#answer-text").fill("原回答");
    await panel.locator("#form-tab").click(); await panel.locator("#draft-tools summary").click();
    await panel.locator("#draft-application").selectOption("9"); await panel.locator("#draft-resume").click(); await started.promise;
    await panel.locator("#answer-tab").click();
    for (const id of ["answer-new", "answer-text"]) {
      const target = panel.locator("#" + id); await target.scrollIntoViewIfNeeded();
      const box = (await target.boundingBox())!;
      await panel.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    await panel.keyboard.insertText("等待期间新输入");
    expect(await panel.locator("#answer-question").inputValue()).toBe("原问题");
    expect(await panel.locator("#answer-text").inputValue()).toBe("原回答");
    pending.resolve();
    await panel.waitForFunction("!writing");
    if (failed) {
      expect(await panel.locator("#answer-text").inputValue()).toBe("原回答");
      expect(await panel.locator("#status").textContent()).toContain("模拟岗位读取失败");
    }
    await panel.locator("#answer-new").click(); await panel.locator("#answer-text").fill("下一条回答");
    expect(await panel.locator("#answer-text").inputValue()).toBe("下一条回答");
  } finally { pending.resolve(); await panel.close(); await form.close(); }
});

it.each(["saveAnswer", "answers"])("%s 完成不会提前解锁仍在确认岗位的回答编辑器", async action => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  const resumeStarted = Promise.withResolvers<void>(), resumePending = Promise.withResolvers<void>();
  let hold = false;
  const { panel, form } = await panelPage([], undefined, { command: async message => {
    if (message.action === action && hold) { hold = false; started.resolve(); await pending.promise; return { value: [] }; }
    if (message.action === "resumeDraft") { resumeStarted.resolve(); await resumePending.promise; return { value: true }; }
    if (message.action === "draftApplications") return { value: [{ id: 9, company: "公司", role: "开发", revision: "draft-revision" }] };
    if (message.action === "catalog") return { value: {
      resumes: [{ id: 1, title: "测试简历", versions: [{ id: 11, version: 1, name: "发布版" }] }], app: null,
    } };
  } });
  try {
    await panel.locator("#answer-tab").click(); await panel.locator("#answer-new").click();
    await panel.locator("#answer-question").fill("原问题"); await panel.locator("#answer-text").fill("原回答");
    hold = true;
    await panel.locator(action === "saveAnswer" ? "#answer-save" : "#answer-reload").click(); await started.promise;
    await panel.locator("#form-tab").click(); await panel.locator("#draft-tools summary").click();
    await panel.locator("#draft-application").selectOption("9"); await panel.locator("#draft-resume").click(); await resumeStarted.promise;
    pending.resolve(); await waitForStatus(panel, action === "saveAnswer" ? "已保存回答" : "已重新读取回答");
    expect(await panel.locator("#answer-pane").evaluate((el: HTMLElement) => el.inert)).toBe(true);
    resumePending.resolve(); await panel.waitForFunction("!writing");
    expect(await panel.locator("#answer-pane").evaluate((el: HTMLElement) => el.inert)).toBe(false);
    await panel.locator("#answer-tab").click(); await panel.locator("#answer-new").click();
    await panel.locator("#answer-text").fill("下一条回答");
    expect(await panel.locator("#answer-text").inputValue()).toBe("下一条回答");
  } finally { pending.resolve(); resumePending.resolve(); await panel.close(); await form.close(); }
});

it("面板填入使用选择时的字段身份，不受后台草稿扫描影响", async () => {
  const { panel, form, send } = await panelPage([], undefined, { html: '<label><span id="caption">姓名</span><input></label>' });
  try {
    await form.locator("#caption").evaluate(el => { el.textContent = "学校"; });
    await send({ action: "snapshot" });
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await form.locator("input").inputValue()).toBe("");
    expect(await panel.locator("#fill-results").textContent()).toContain("重新识别");
  } finally { await panel.close(); await form.close(); }
});

it("只有设置的草稿仍能恢复简历版本、字段映射与取消勾选", async () => {
  const fixture = { html: '<label>自定义姓名<input></label>' };
  const first = await panelPage([], undefined, fixture);
  let restored: Awaited<ReturnType<typeof panelPage>> | undefined;
  try {
    await first.panel.locator("#version").selectOption("12");
    await first.panel.locator("#fields summary").click();
    await first.panel.getByRole("combobox", { name: "自定义姓名对应的简历字段" }).selectOption({ label: "基本信息 · 姓名" });
    await first.panel.getByRole("checkbox", { name: "自定义姓名", exact: true }).uncheck();
    await first.panel.locator("#scan").click(); await waitForStatus(first.panel, "已重新识别");
    restored = await panelPage([], undefined, { ...fixture, draftPreferences: first.savedPreferences() });
    await restored.panel.locator("#draft-tools summary").click();
    await restored.panel.locator("#draft-auto").uncheck();
    expect(await restored.panel.locator("#draft-restore").isEnabled()).toBe(true);
    await restored.panel.locator("#draft-restore").click(); await waitForStatus(restored.panel, "已恢复");
    expect(await restored.panel.locator("#version").inputValue()).toBe("12");
    expect(await restored.panel.getByRole("checkbox", { name: "自定义姓名", exact: true }).isChecked()).toBe(false);
    expect(await restored.panel.locator("#fields select").inputValue()).toBe(JSON.stringify(["basic", "name"]));
    expect(await restored.form.locator("input").inputValue()).toBe("");
  } finally { await first.panel.close(); await first.form.close(); await restored?.panel.close(); await restored?.form.close(); }
});

it.each([false, true])("后台草稿扫描见过重复后不使用暂恢复的对应，手动保存：%s", async saveAgain => {
  const fixture = { html: '<section><label>自定义姓名<input></label></section>' };
  const first = await panelPage([], undefined, fixture);
  let restored: Awaited<ReturnType<typeof panelPage>> | undefined;
  try {
    await first.panel.locator("#fields summary").click();
    await first.panel.getByRole("combobox", { name: "自定义姓名对应的简历字段" }).selectOption({ label: "基本信息 · 姓名" });
    await first.panel.locator("#scan").click(); await waitForStatus(first.panel, "已重新识别");
    restored = await panelPage([], undefined, { ...fixture, preferences: first.savedPreferences(), command: async message => {
      if (message.action === "saveDraft") return { value: { count: 0, savedAt: "2026-12-04T00:00:00Z" } };
    } });
    await restored.form.locator("section").first().evaluate(el => el.after(el.cloneNode(true)));
    await restored.send({ action: "snapshot" });
    await restored.form.locator("section").first().evaluate(el => el.remove());
    if (saveAgain) {
      await restored.panel.locator("#draft-tools summary").click();
      await restored.panel.locator("#draft-save").click(); await waitForStatus(restored.panel, "草稿已保存");
      expect(await restored.panel.locator("#fill").isDisabled()).toBe(true);
    } else {
      await restored.panel.locator("#fill").click(); await waitForStatus(restored.panel, "已填入 0 项");
    }
    expect(await restored.form.locator("input").inputValue()).toBe("");
  } finally { await first.panel.close(); await first.form.close(); await restored?.panel.close(); await restored?.form.close(); }
});

it("取消勾选后重新识别不会自动勾选", async () => {
  const { panel, form } = await panelPage();
  try {
    await panel.locator('#fields input[type="checkbox"]').uncheck();
    await panel.locator("#scan").click(); await waitForStatus(panel, "已重新识别");
    expect(await panel.locator('#fields input[type="checkbox"]').isChecked()).toBe(false);
  } finally { await panel.close(); await form.close(); }
});

it.each(["补填", "清空"])("%s前面的简历字段后，邮箱映射仍指向原字段", async change => {
  const basic = { name: "示例", phone: change === "清空" ? "13800000000" : "", email: "sample@example.test" };
  const modules: ModuleData[] = [{ key: "basic", type: "basic", label: "基本信息", sort: 0, content: basic }];
  const fixture = { html: '<label>联络地址<input></label>', groups: resumeAutofillGroups(modules) };
  const { panel, form } = await panelPage([], undefined, fixture);
  try {
    await panel.locator("#fields summary").click();
    await panel.getByRole("combobox", { name: "联络地址对应的简历字段" }).selectOption({ label: "基本信息 · 邮箱" });
    basic.phone = change === "补填" ? "13800000000" : "";
    fixture.groups = resumeAutofillGroups(modules);
    await panel.locator("#version").selectOption("12");
    await panel.waitForFunction(() => document.querySelector("#library .copy-field"));
    await expect.poll(() => panel.locator("#fill").isEnabled()).toBe(true);
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await form.locator("input").inputValue()).toBe("sample@example.test");
  } finally { await panel.close(); await form.close(); }
});

it("同名补充字段重排、改名后仍填写选中的原条目", async () => {
  const first = { id: "first", label: "补充", value: "甲经历" }, second = { id: "second", label: "补充", value: "乙经历" };
  const row = { id: "work-one", company: "示例公司", subItems: [first, second] };
  const modules: ModuleData[] = [{ key: "work", type: "work", label: "工作经历", sort: 0, content: [row] }];
  const fixture = { html: '<label>自定义备注<textarea></textarea></label>', groups: resumeAutofillGroups(modules) };
  const { panel, form } = await panelPage([], undefined, fixture);
  try {
    await panel.locator("#fields summary").click();
    const mapping = panel.getByRole("combobox", { name: "自定义备注对应的简历字段" });
    const selected = await mapping.locator("option").filter({ hasText: "示例公司 · 补充" }).nth(1).getAttribute("value");
    await mapping.selectOption(selected!);
    row.subItems = [second, first]; second.label = "补充说明";
    fixture.groups = resumeAutofillGroups(modules);
    await panel.locator("#version").selectOption("12");
    await panel.waitForFunction(() => document.querySelector("#library .copy-field"));
    await expect.poll(() => panel.locator("#fill").isEnabled()).toBe(true);
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await form.locator("textarea").inputValue()).toBe("乙经历");
  } finally { await panel.close(); await form.close(); }
});

it.each(["补充字段", "同名经历"])("旧版%s出现重复标识时不恢复歧义映射，移除重复项后也需重选", async kind => {
  const second = { key: kind === "补充字段" ? "extra" : "description", label: "乙资料", value: "乙经历" };
  const group = { id: "legacy", type: "work", title: "示例公司", fields: [second] };
  if (kind === "同名经历") Reflect.deleteProperty(group, "id");
  const fixture = { html: '<label>自定义备注<textarea></textarea></label>', groups: [group] };
  const { panel, form } = await panelPage([], undefined, fixture);
  try {
    await panel.locator("#fields summary").click();
    await panel.getByRole("combobox", { name: "自定义备注对应的简历字段" }).selectOption({ label: "示例公司 · 乙资料" });
    const first = { ...second, label: "甲资料", value: "甲经历" };
    if (kind === "补充字段") group.fields.unshift(first);
    else fixture.groups.unshift({ ...group, fields: [first] });
    await panel.locator("#version").selectOption("12");
    await panel.waitForFunction(() => document.querySelector("#library .copy-field"));
    expect(await panel.locator("#fill").isDisabled()).toBe(true);
    expect(await panel.locator("#fields").textContent()).toContain("部分资料无法唯一识别");
    await panel.locator("#fields summary").click();
    expect(await panel.getByRole("combobox", { name: "自定义备注对应的简历字段" }).locator("option:enabled").count()).toBe(1);
    expect(await panel.locator("#library .copy-field").count()).toBe(2);
    group.fields = [second]; fixture.groups = [group];
    await panel.locator("#version").selectOption("11");
    await panel.waitForFunction(() => document.querySelector("#library .copy-field"));
    expect(await panel.locator("#fill").isDisabled()).toBe(true);
    expect(await form.locator("textarea").inputValue()).toBe("");
    await panel.locator("#fields summary").click();
    await panel.getByRole("combobox", { name: "自定义备注对应的简历字段" }).selectOption({ label: "示例公司 · 乙资料" });
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await form.locator("textarea").inputValue()).toBe("乙经历");
  } finally { await panel.close(); await form.close(); }
});

it.each([false, true])("同名经历仅在标识唯一时恢复选择，旧版响应：%s", async legacy => {
  const groups = ["甲", "乙"].map(name => ({ id: name, type: "work", title: "示例公司",
    fields: [{ key: "description", label: "描述", value: name + "经历" }] }));
  if (legacy) groups.forEach(group => Reflect.deleteProperty(group, "id"));
  const { panel, form } = await panelPage([], undefined, { html: '<label>工作内容<textarea></textarea></label>', groups });
  try {
    const choice = panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true });
    await choice.selectOption("1");
    expect(await panel.locator("#fields .value").textContent()).toBe("乙经历");
    await panel.locator("#scan").click(); await waitForStatus(panel, "已重新识别");
    expect(await choice.inputValue()).toBe(legacy ? "" : "1");
    await expect.poll(() => panel.locator("#fill").isDisabled()).toBe(legacy);
    if (legacy) await choice.selectOption("1");
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await form.locator("textarea").inputValue()).toBe("乙经历");
  } finally { await panel.close(); await form.close(); }
});

const experiences = {
  html: ["A", "B"].map(row => `<fieldset data-row="${row}"><legend>工作经历</legend><label>公司<input></label><label>补充说明<textarea></textarea></label></fieldset>`).join(""),
  groups: ["甲", "乙"].map(name => ({ id: name, type: "work", title: name + "公司", fields: [
    { key: "company", label: "公司", value: name + "公司" }, { key: "description", label: "描述", value: name + "经历" },
  ] })),
};

it.each([false, true])("隐藏后再次识别保留原控件偏好，但不继承给替换控件：%s", async replace => {
  const fixture = { ...experiences, html: '<fieldset id="work"><legend>工作经历</legend><label>公司<input></label><label>补充说明<textarea></textarea></label></fieldset>' };
  const { panel, form } = await panelPage([], undefined, fixture);
  try {
    const choice = panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true });
    await choice.selectOption({ label: "乙公司" });
    await panel.getByRole("checkbox", { name: "公司", exact: true }).uncheck();
    const row = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "补充说明", exact: true }) });
    await row.locator("summary").click();
    await row.getByRole("combobox").selectOption({ label: "乙公司 · 描述" });
    await form.locator("#work").evaluate((el: HTMLElement) => { el.hidden = true; });
    await panel.locator("#scan").click();
    await panel.waitForFunction(() => !document.querySelector("#fields input"));
    await form.locator("#work").evaluate((el: HTMLElement, replace) => {
      if (replace) { const next = el.cloneNode(true) as HTMLElement; el.replaceWith(next); next.hidden = false; }
      else el.hidden = false;
    }, replace);
    await panel.locator("#scan").click();
    await choice.waitFor();
    expect(await choice.inputValue()).toBe(replace ? "" : "1");
    expect(await panel.getByRole("checkbox", { name: "公司", exact: true }).isChecked()).toBe(false);
    if (replace) expect(await panel.locator("#fill").isDisabled()).toBe(true);
    else {
      await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
      expect(await form.locator("input").inputValue()).toBe("");
      expect(await form.locator("textarea").inputValue()).toBe("乙经历");
    }
  } finally { await panel.close(); await form.close(); }
});

it.each(["reorder", "remove", "hide"])("重复经历 %s 后对应、映射和取消勾选仍属于原控件", async action => {
  const { panel, form } = await panelPage([], undefined, experiences);
  try {
    const choices = panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true });
    await choices.nth(0).selectOption({ label: "甲公司" });
    await choices.nth(1).selectOption({ label: "乙公司" });
    await panel.getByRole("checkbox", { name: "公司", exact: true }).nth(1).uncheck();
    for (const [index, name] of ["甲", "乙"].entries()) {
      const row = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "补充说明", exact: true }) }).nth(index);
      await row.locator("summary").click();
      await row.getByRole("combobox").selectOption({ label: name + "公司 · 描述" });
    }
    await form.locator('[data-row="A"]').evaluate((row, action) => {
      if (action === "remove") row.remove();
      else if (action === "hide") row.setAttribute("hidden", "");
      else row.parentElement!.append(row);
    }, action);
    await panel.locator("#scan").click(); await waitForStatus(panel, "已重新识别");
    expect(await choices.first().evaluate((select: HTMLSelectElement) => select.selectedOptions[0]?.text)).toBe("乙公司");
    expect(await panel.getByRole("checkbox", { name: "公司", exact: true }).first().isChecked()).toBe(false);
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await form.locator('[data-row="B"] input').inputValue()).toBe("");
    expect(await form.locator('[data-row="B"] textarea').inputValue()).toBe("乙经历");
    if (action === "reorder") {
      expect(await form.locator('[data-row="A"] input').inputValue()).toBe("甲公司");
      expect(await form.locator('[data-row="A"] textarea').inputValue()).toBe("甲经历");
    }
  } finally { await panel.close(); await form.close(); }
});

it("刷新后无法唯一识别的经历需要重新选择", async () => {
  const first = await panelPage([], undefined, experiences);
  let restored: Awaited<ReturnType<typeof panelPage>> | undefined;
  try {
    const choices = first.panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true });
    await choices.nth(0).selectOption({ label: "甲公司" });
    await choices.nth(1).selectOption({ label: "乙公司" });
    await first.panel.locator("#scan").click(); await waitForStatus(first.panel, "已重新识别");
    restored = await panelPage([], undefined, { ...experiences, preferences: first.savedPreferences() });
    const restoredChoices = restored.panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true });
    expect(await restoredChoices.evaluateAll(selects => selects.map(select => (select as HTMLSelectElement).value))).toEqual(["", ""]);
    expect(await restored.panel.locator("#fill").isDisabled()).toBe(true);
  } finally { await first.panel.close(); await first.form.close(); await restored?.panel.close(); await restored?.form.close(); }
});

it.each([false, true])("刷新后唯一字段仍恢复经历对应、映射和取消勾选，延迟加载：%s", async delayed => {
  const fixture = { ...experiences, html: '<fieldset id="work"><legend>工作经历</legend><label>公司<input></label><label>补充说明<textarea></textarea></label></fieldset>' };
  const first = await panelPage([], undefined, fixture);
  let restored: Awaited<ReturnType<typeof panelPage>> | undefined;
  try {
    await first.panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true }).selectOption({ label: "乙公司" });
    await first.panel.getByRole("checkbox", { name: "公司", exact: true }).uncheck();
    const row = first.panel.locator(".field").filter({ has: first.panel.getByRole("checkbox", { name: "补充说明", exact: true }) });
    await row.locator("summary").click();
    await row.getByRole("combobox").selectOption({ label: "乙公司 · 描述" });
    await first.panel.locator("#scan").click(); await waitForStatus(first.panel, "已重新识别");
    restored = await panelPage([], undefined, { ...fixture,
      html: '<label>其他字段<input></label>' + (delayed ? '<main id="loading"></main>' : fixture.html), preferences: first.savedPreferences() });
    if (delayed) {
      await restored.panel.locator("#scan").click(); await waitForStatus(restored.panel, "已重新识别");
      const waiting = restored;
      restored = await panelPage([], undefined, { ...fixture, html: '<label>其他字段<input></label><main id="loading"></main>', preferences: waiting.savedPreferences() });
      await waiting.panel.close(); await waiting.form.close();
      await restored.form.locator("#loading").evaluate((el, html) => { el.innerHTML = html; }, fixture.html);
      await restored.panel.locator("#scan").click(); await waitForStatus(restored.panel, "已重新识别");
    }
    expect(await restored.panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true })
      .evaluate((select: HTMLSelectElement) => select.selectedOptions[0]?.text)).toBe("乙公司");
    expect(await restored.panel.getByRole("checkbox", { name: "公司", exact: true }).isChecked()).toBe(false);
    await restored.panel.locator("#fill").click(); await waitForStatus(restored.panel, "已填入");
    expect(await restored.form.locator("#work input").inputValue()).toBe("");
    expect(await restored.form.locator("textarea").inputValue()).toBe("乙经历");
  } finally { await first.panel.close(); await first.form.close(); await restored?.panel.close(); await restored?.form.close(); }
});

it("延迟出现的重复字段不恢复旧偏好，删除副本后也需重新选择", async () => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label></fieldset>';
  const first = await panelPage([], undefined, { ...experiences, html: row });
  let restored: Awaited<ReturnType<typeof panelPage>> | undefined;
  try {
    await first.panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true }).selectOption({ label: "乙公司" });
    await first.panel.locator("#scan").click(); await waitForStatus(first.panel, "已重新识别");
    restored = await panelPage([], undefined, { ...experiences, html: '<main id="loading"></main>', preferences: first.savedPreferences() });
    await restored.form.locator("#loading").evaluate((el, html) => { el.innerHTML = html; }, row.repeat(2));
    await restored.panel.locator("#form-tab").click();
    await restored.panel.locator("#scan").click(); await waitForStatus(restored.panel, "已重新识别");
    const choices = restored.panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true });
    expect(await choices.evaluateAll(selects => selects.map(select => (select as HTMLSelectElement).value))).toEqual(["", ""]);
    await restored.form.locator("fieldset").last().evaluate(el => el.remove());
    await restored.panel.locator("#scan").click(); await waitForStatus(restored.panel, "已重新识别");
    expect(await choices.inputValue()).toBe("");
    expect(await restored.panel.locator("#fill").isDisabled()).toBe(true);
  } finally { await first.panel.close(); await first.form.close(); await restored?.panel.close(); await restored?.form.close(); }
});

it.each([false, true])("刷新恢复后出现重名字段只保留本页重新确认的偏好：%s", async confirmed => {
  const row = '<fieldset><legend>工作经历</legend><label>公司<input></label><label>补充说明<textarea></textarea></label></fieldset>';
  const fixture = { ...experiences, html: row };
  const first = await panelPage([], undefined, fixture);
  let restored: Awaited<ReturnType<typeof panelPage>> | undefined;
  async function choose(panel: Page) {
    await panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true }).selectOption({ label: "乙公司" });
    await panel.getByRole("checkbox", { name: "公司", exact: true }).check();
    await panel.getByRole("checkbox", { name: "公司", exact: true }).uncheck();
    const mapping = panel.locator(".field").filter({ has: panel.getByRole("checkbox", { name: "补充说明", exact: true }) });
    await mapping.locator("summary").click();
    await mapping.getByRole("combobox").selectOption({ label: "乙公司 · 描述" });
  }
  try {
    await choose(first.panel);
    await first.panel.locator("#scan").click(); await waitForStatus(first.panel, "已重新识别");
    restored = await panelPage([], undefined, { ...fixture, preferences: first.savedPreferences() });
    const { panel, form } = restored;
    const choices = panel.getByRole("combobox", { name: "工作经历对应的简历条目", exact: true });
    expect(await choices.inputValue()).toBe("1");
    if (confirmed) await choose(panel);
    await form.evaluate(html => document.body.insertAdjacentHTML("afterbegin", html), row);
    await panel.locator("#scan").click(); await waitForStatus(panel, "已重新识别");
    expect(await choices.evaluateAll(selects => selects.map(select => (select as HTMLSelectElement).value)))
      .toEqual(["", confirmed ? "1" : ""]);
    const mappings = panel.locator('select[aria-label="补充说明对应的简历字段"]');
    expect(await mappings.last().inputValue()).toBe(confirmed ? JSON.stringify(["乙", "description"]) : "");
    await expect.poll(() => panel.locator("#fill").isDisabled()).toBe(!confirmed);
    await form.locator("fieldset").first().evaluate(el => el.remove());
    await panel.locator("#scan").click(); await waitForStatus(panel, "已重新识别");
    expect(await choices.inputValue()).toBe(confirmed ? "1" : "");
    if (!confirmed) await choices.selectOption({ label: "乙公司" });
    expect(await panel.getByRole("checkbox", { name: "公司", exact: true }).isChecked()).toBe(!confirmed);
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await form.locator("input").inputValue()).toBe(confirmed ? "" : "乙公司");
    expect(await form.locator("textarea").inputValue()).toBe(confirmed ? "乙经历" : "");
  } finally { await first.panel.close(); await first.form.close(); await restored?.panel.close(); await restored?.form.close(); }
});

it.each([0, 1, 2])("来源的地址、工作区或数据世代变化后，同编号版本不能确认投递：%s", async index => {
  const scope = ["http://127.0.0.1:3714", "workspace-a", "generation-a"];
  const fixture = { sourceScope: JSON.stringify(scope) };
  const { panel, form } = await panelPage([], undefined, fixture);
  try {
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await panel.locator("#mark").isDisabled()).toBe(false);
    scope[index] += "-changed"; fixture.sourceScope = JSON.stringify(scope);
    await panel.locator("#retry").evaluate((button: HTMLButtonElement) => button.click());
    await panel.waitForFunction(() => document.querySelector("#library .copy-field"));
    await expect.poll(() => panel.locator("#mark").isDisabled()).toBe(true);
    expect(await form.locator("#name").inputValue()).toBe("示例");
    await panel.locator("#undo").click(); await waitForStatus(panel, "已撤销");
    expect(await panel.locator("#mark").isDisabled()).toBe(false);
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    expect(await panel.locator("#mark").isDisabled()).toBe(false);
  } finally { await panel.close(); await form.close(); }
});

it("网页格式化后的值阻止切换版本确认，撤销后才解除", async () => {
  const { panel, form } = await panelPage([], undefined, { groups: [
    { id: "basic", type: "basic", title: "基本信息", fields: [{ key: "name", label: "姓名", value: "alice" }] },
  ] });
  try {
    await form.locator("input").evaluate((input: HTMLInputElement) => {
      input.oninput = () => { input.value = input.value.toUpperCase(); };
    });
    await panel.locator("#fill").click(); await waitForStatus(panel, "网页未接受此值");
    await panel.locator("#version").selectOption("12");
    await panel.waitForFunction(() => document.querySelector("#library .copy-field"));
    expect(await form.locator("input").inputValue()).toBe("ALICE");
    expect(await panel.locator("#mark").isDisabled()).toBe(true);
    expect(await panel.locator("#undo").isDisabled()).toBe(false);
    await panel.locator("#undo").click(); await waitForStatus(panel, "已撤销");
    expect(await form.locator("input").inputValue()).toBe("");
    expect(await panel.locator("#mark").isDisabled()).toBe(false);
  } finally { await panel.close(); await form.close(); }
});

it("填写后切换简历版本必须先处理已有填写，不能直接记录成另一个版本", async () => {
  const { panel, form } = await panelPage();
  try {
    await panel.locator("#fill").click(); await waitForStatus(panel, "已填入");
    await panel.locator("#version").selectOption("12");
    await panel.waitForFunction(() => document.querySelector("#library")!.textContent!.includes("示例"));
    expect(await panel.locator("#mark").isDisabled()).toBe(true);
    expect(await form.locator("#name").inputValue()).toBe("示例");
  } finally { await panel.close(); await form.close(); }
});

it("导出存在占位符时，核实全部数字也不能继续下载", async () => {
  const { panel, form } = await panelPage([
    { id: "metric", kind: "unconfirmed_metric", moduleLabel: "自我评价", excerpt: "30%", context: "耗时降低 30%", message: "请核实数字" },
    { id: "placeholder", kind: "placeholder", moduleLabel: "自我评价", excerpt: "[TBD: 项目名称]", message: "请修改占位符" },
  ]);
  try {
    await panel.locator("#docx").click(); await waitForStatus(panel, "修改占位内容并重新发布");
    await panel.locator("#export-review").getByRole("checkbox").check();
    expect(await panel.locator("#export-confirm").isDisabled()).toBe(true);
    expect(await panel.locator("#export-review").textContent()).toContain("[TBD: 项目名称]");
  } finally { await panel.close(); await form.close(); }
});

it("采集等待中显示进度并防止重复触发，成功后恢复按钮", async () => {
  let calls = 0;
  const pending = Promise.withResolvers<unknown>();
  const { panel, form } = await panelPage([], () => { calls++; return pending.promise; });
  try {
    await panel.locator("#capture").click();
    expect(await panel.locator("#capture").isDisabled()).toBe(true);
    expect(await panel.locator("#capture-status").textContent()).toBe("正在读取职位信息…");
    await panel.locator("#capture").evaluate((button: HTMLButtonElement) => button.click());
    expect(calls).toBe(1);
    pending.resolve({ value: true });
    await panel.waitForFunction(() => !(document.querySelector("#capture") as HTMLButtonElement).disabled);
    expect(await panel.locator("#capture-status").textContent()).toBe("已打开看板，请核对职位信息后保存。");
  } finally { pending.resolve({ value: true }); await panel.close(); await form.close(); }
});
