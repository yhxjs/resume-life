import fs from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { resumeAutofillGroups } from "../resume-autofill";
import type { ModuleData } from "../modules";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

async function formPage(html: string, history?: unknown) {
  const page = await browser.newPage();
  await page.setContent(html);
  await page.evaluate(() => Object.assign(window, { chrome: { runtime: {
    id: "fixture", getURL: (file: string) => "https://extension.test/" + file,
    onMessage: { addListener: (listener: unknown) => Reflect.set(window, "formListener", listener) },
  } } }));
  await page.addScriptTag({ content: fs.readFileSync("chrome-extension/form.js", "utf8") });
  const send = (message: object, ticket = "fixture") => page.evaluate(({ message, ticket }) => new Promise<unknown>(resolve => {
    Reflect.get(window, "formListener")({ channel: "resume-life:form", ...message, ticket }, { id: "fixture" }, resolve);
  }), { message, ticket });
  await send({ action: "open", href: "about:blank", history });
  return { page, send };
}
type Scan = { fields: { id: string; fingerprint: string; label: string; key: string; reason: string }[] };
const source = { resume: 1, version: 11, label: "测试简历 · V1" };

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
      expect(result).toMatchObject({ history: filled.history });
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
    expect(await restored.send({ action })).toMatchObject({ history: filled.history });
    expect(await restored.page.locator("input").evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value)))
      .toEqual(["同一家公司", "同一家公司"]);
    if (action === "scan") await restored.page.locator("fieldset").last().evaluate(el => el.remove());
    expect(await restored.send({ action: "undo" })).toMatchObject({
      results: [{ reason: "字段已修改或不可用，保留当前内容" }], history: filled.history,
    });
    if (action === "undo") await restored.page.locator("fieldset").last().evaluate(el => el.remove());
    expect(await restored.send({ action: "undo" })).toMatchObject({ history: filled.history });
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
  html?: string; groups?: ReturnType<typeof resumeAutofillGroups>; preferences?: object; sourceScope?: string;
} = {}) {
  const form = await formPage(fixture.html ?? '<label>姓名<input id="name"></label>');
  let preferences = fixture.preferences;
  const panel = await browser.newPage();
  await panel.exposeFunction("fixtureCommand", async (message: { action: string; state?: object }) => {
    if (["scan", "fill", "current", "undo"].includes(message.action)) return { value: await form.send(message) };
    if (message.action === "preferences") preferences = message.state;
    if (message.action === "catalog") return { value: {
      resumes: [{ id: 1, title: "测试简历", versions: [{ id: 11, version: 1, name: "旧版" }, { id: 12, version: 2, name: "新版" }] }],
      app: { id: 9, company: "公司", role: "开发", stage: "interested", resume_id: 1, resume_version_id: 11 },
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
  return { panel, form: form.page, savedPreferences: () => preferences };
}
async function waitForStatus(page: Page, text: string) {
  await page.waitForFunction(text => document.querySelector("#status")!.textContent!.includes(text), text);
}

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
    expect(await panel.locator("#fill").isEnabled()).toBe(true);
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
    expect(await panel.locator("#fill").isEnabled()).toBe(true);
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
    expect(await panel.locator("#fill").isDisabled()).toBe(legacy);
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
    expect(await panel.locator("#fill").isDisabled()).toBe(!confirmed);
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
