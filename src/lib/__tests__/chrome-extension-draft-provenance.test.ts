import fs from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); });

type Field = { id: string; fingerprint: string };
type Source = { resume: number; version: number; label: string };
type Snapshot = { values: { value: string; source?: Source }[]; skipped: string[] };
const source = { resume: 1, version: 11, label: "测试简历 · V1" };

async function formPage(html: string) {
  const page = await browser.newPage();
  await page.setContent(html);
  await page.evaluate(() => Object.assign(window, { chrome: { runtime: {
    id: "fixture", getURL: (file: string) => "https://extension.test/" + file,
    onMessage: { addListener: (listener: unknown) => Reflect.set(window, "formListener", listener) },
  } } }));
  await page.addScriptTag({ content: fs.readFileSync("chrome-extension/form.js", "utf8") });
  const send = (message: object) => page.evaluate(message => new Promise<unknown>(resolve => {
    Reflect.get(window, "formListener")({ channel: "resume-life:form", ticket: "fixture", ...message }, { id: "fixture" }, resolve);
  }), message);
  await send({ action: "open", href: "about:blank", sidePanel: true });
  const fill = async (value: string, selectedSource = source) => {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    expect(await send({ action: "fill", source: selectedSource, entries: [{ ...fields[0], value }] }))
      .toMatchObject({ results: [{ reason: "" }] });
  };
  return { page, send, fill };
}

it.each(["label", "heading", "password", "username"])("敏感字段 %s 从历史移除明文，保留来源直到手动清空后撤销", async change => {
  const { page, send, fill } = await formPage('<section><h3>补充信息</h3><label><span>附加信息</span><input id="extra"></label></section>');
  try {
    await fill("需要移除的私密内容");
    const previous = await send({ action: "scan" }) as { history: object[] };
    await page.evaluate(change => {
      const input = document.querySelector<HTMLInputElement>("input")!;
      if (change === "label") document.querySelector("label span")!.textContent = "身份证";
      else if (change === "heading") document.querySelector("h3")!.textContent = "证件信息";
      else if (change === "password") input.type = "password";
      else input.autocomplete = "username";
    }, change);
    const protectedPage = await send({ action: "scan" });
    expect(JSON.stringify(protectedPage)).not.toContain("需要移除的私密内容");
    expect(protectedPage).toMatchObject({ history: [{ source, entries: [{ redacted: true }] }] });
    // A stale recovered checkpoint must not bring the deleted text back.
    expect(JSON.stringify(await send({ action: "scan", history: previous.history, preserveHistory: true })))
      .not.toContain("需要移除的私密内容");
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }], results: [{ reason: expect.stringContaining("手动清空") }] });
    expect(await page.locator("input").inputValue()).toBe("需要移除的私密内容");
    await page.locator("input").evaluate((input: HTMLInputElement) => { input.value = ""; input.hidden = true; });
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }], results: [{ reason: expect.stringContaining("手动清空") }] });
    await page.locator("input").evaluate((input: HTMLInputElement) => { input.hidden = false; });
    expect(await send({ action: "undo" })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it("填写事件改变字段用途时，下一字段的历史检查点不含敏感明文", async () => {
  const { page, send } = await formPage('<label>附加信息<input id="extra"></label><label>学校<input id="school"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    await page.evaluate(() => {
      const checkpoints: string[] = [];
      Reflect.set(window, "checkpoints", checkpoints);
      Reflect.get(window, "chrome").runtime.sendMessage = async (message: { history: unknown }) => {
        checkpoints.push(JSON.stringify(message.history)); return { value: true };
      };
      const input = document.querySelector<HTMLInputElement>("#extra")!;
      input.oninput = () => { input.autocomplete = "username"; };
    });
    const result = await send({ action: "fill", source, checkpoint: true,
      entries: fields.map((field, index) => ({ ...field, value: index ? "示例大学" : "需要移除的私密内容" })) });
    expect(result).toMatchObject({ history: [{ source, entries: [{ redacted: true }, { value: "示例大学" }] }] });
    const checkpoints = await page.evaluate(() => Reflect.get(window, "checkpoints")) as string[];
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints.join("\n")).not.toContain("需要移除的私密内容");
  } finally { await page.close(); }
});

it("填写事件跳转到登录页时，不用新页面用途清除上一页的历史", async () => {
  const { page, send } = await formPage('<label>附加信息<input id="extra"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>("input")!;
      input.oninput = () => { history.pushState(null, "", "#login"); input.autocomplete = "username"; };
    });
    const result = await send({ action: "fill", source, entries: [{ ...fields[0], value: "普通申请信息" }] });
    expect(result).toMatchObject({ history: [{ source, entries: [{ value: "普通申请信息" }] }], sensitive: [] });
  } finally { await page.close(); }
});

it.each([false, true])("恢复持久历史保留本页新来源，并补回尚未绑定的旧字段：%s", async sameField => {
  const { page, send } = await formPage('<label>姓名<input id="name"></label><label>申请原因<textarea id="reason"></textarea></label>');
  try {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    const older = { source, entries: [{ fingerprint: fields[0]!.fingerprint, unique: true, label: "姓名", before: "", value: "旧名字" }] };
    const newer = { ...source, version: 12, label: "V2" };
    if (!sameField) await page.locator("#name").fill("旧名字");
    await send({ action: "fill", source: newer, entries: [{ ...fields[sameField ? 0 : 1], value: "新内容" }] });
    for (let i = 0; i < 2; i++) {
      const result = await send({ action: "scan", history: [older] }) as { history: { source: Source }[] };
      expect(result.history.map(batch => batch.source)).toEqual(sameField ? [newer] : [source, newer]);
    }
    expect(await page.locator(sameField ? "#name" : "#reason").inputValue()).toBe("新内容");
    await send({ action: "undo" });
    expect(await page.locator(sameField ? "#name" : "#reason").inputValue()).toBe("");
    if (!sameField) expect(await page.locator("#name").inputValue()).toBe("旧名字");
  } finally { await page.close(); }
});

it.each([false, true])("持久历史失效会撤回旧会话的恢复绑定，保留原 DOM 绑定：%s", async restored => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    if (restored) {
      const { fields } = await send({ action: "scan" }) as { fields: Field[] };
      await page.locator("input").fill("示例");
      await send({ action: "scan", history: [{ source, entries: [{ fingerprint: fields[0]!.fingerprint,
        unique: true, label: "姓名", before: "", value: "示例" }] }] });
    } else await fill("示例");
    const { history } = await send({ action: "scan" }) as { history: { source: Source; entries: { unique: boolean }[] }[] };
    history[0]!.entries[0]!.unique = false;
    await send({ action: "scan", history });
    await send({ action: "undo" });
    expect(await page.locator("input").inputValue()).toBe(restored ? "示例" : "");
  } finally { await page.close(); }
});

it("接管其他文档的历史不能丢弃同字段的不同简历来源，撤销后才解除", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    const otherSource = { ...source, version: 12, label: "V2" };
    await fill("新名字", otherSource);
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    const saved = [{ source, entries: [{ fingerprint: fields[0]!.fingerprint, unique: true, label: "姓名", before: "", value: "旧名字" }] }];
    for (let index = 0; index < 2; index++) {
      expect(await send({ action: "scan", history: saved, preserveHistory: true }))
        .toMatchObject({ history: [{ source }, { source: otherSource }] });
    }
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }] });
    expect(await page.locator("input").inputValue()).toBe("");
    expect(await send({ action: "undo" })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it.each([false, true])("多个文档的同字段历史不能按文本猜测来源，手改值与其他版本相同：%s", async edited => {
  const { page, send } = await formPage('<label>姓名<input id="name" value="V1姓名"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    const history = [source, { ...source, version: 12, label: "V2" }].map((savedSource, index) => ({ source: savedSource,
      entries: [{ fingerprint: fields[0]!.fingerprint, unique: true, label: "姓名", before: "", value: `V${index + 1}姓名` }] }));
    if (edited) await page.locator("input").fill("V2姓名");
    const value = edited ? "V2姓名" : "V1姓名";
    await send({ action: "scan", history, preserveHistory: true,
      draftValues: edited ? [{ fingerprint: fields[0]!.fingerprint, value, source }] : [] });
    expect(await send({ action: "snapshot" })).toMatchObject({ error: expect.stringContaining("来源不唯一") });
    await page.locator("input").fill("修改后的姓名");
    expect(await send({ action: "snapshot" })).toMatchObject({ error: expect.stringContaining("来源不唯一") });
    await page.locator("input").fill("");
    await send({ action: "undo" }); await send({ action: "undo" });
    await send({ action: "fill", source, entries: [{ ...fields[0], value: "重新核对的姓名" }] });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "重新核对的姓名", source }] });
  } finally { await page.close(); }
});

it.each([false, true])("同值的多个恢复来源不能按历史顺序猜测，已有保存来源：%s", async saved => {
  const { page, send } = await formPage('<label>姓名<input id="name" value="示例"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    const history = [source, { ...source, version: 12, label: "V2" }].map(savedSource => ({ source: savedSource,
      entries: [{ fingerprint: fields[0]!.fingerprint, unique: true, label: "姓名", before: "", value: "示例" }] }));
    await send({ action: "scan", history, preserveHistory: true,
      draftValues: saved ? [{ fingerprint: fields[0]!.fingerprint, value: "示例", source }] : [] });
    expect(await send({ action: "snapshot" })).toMatchObject({ error: expect.stringContaining("来源不唯一") });
    expect(await send({ action: "fill", restore: true, source, entries: [{ ...fields[0], value: "示例" }] }))
      .toMatchObject({ results: [{ reason: expect.stringContaining("多个填写来源") }] });
  } finally { await page.close(); }
});

it.each([
  { html: '<label>姓名<input value="示例"></label>', selector: "input", value: "示例" },
  { html: '<label>学历<select><option value="">请选择</option><option value="bachelor" selected>本科</option></select></label>', selector: "select", value: "本科" },
])("扫描网页保留的 $selector 内容时恢复来源，不派发输入事件或重复记录", async ({ html, selector, value }) => {
  const { page, send } = await formPage(html);
  try {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    const draftValues = [{ fingerprint: fields[0]!.fingerprint, value, source }];
    await page.evaluate(() => {
      Reflect.set(window, "inputEvents", 0);
      for (const name of ["input", "change"]) document.addEventListener(name, () => Reflect.set(window, "inputEvents", Reflect.get(window, "inputEvents") + 1));
    });
    for (let index = 0; index < 2; index++) {
      expect(await send({ action: "scan", draftValues })).toMatchObject({ history: [{ source, entries: [{ before: "" }] }] });
    }
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value, source }] });
    expect(await page.evaluate(() => Reflect.get(window, "inputEvents"))).toBe(0);
    expect(await send({ action: "undo" })).toMatchObject({ history: [], results: [{ reason: "" }] });
    expect(await page.locator(selector).inputValue()).toBe("");
    expect(await send({ action: "scan", draftValues })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it.each(["readOnly", "disabled"])("保留内容变为 %s 后仍恢复版本约束，但撤销不能改写字段", async property => {
  const { page, send } = await formPage('<label>姓名<input value="示例"></label>');
  try {
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    await page.locator("input").evaluate((el, property) => Reflect.set(el, property, true), property);
    expect(await send({ action: "scan", draftValues: [{ fingerprint: fields[0]!.fingerprint, value: "示例", source }] }))
      .toMatchObject({ history: [{ source }] });
    expect(await send({ action: "undo" })).toMatchObject({ history: [{ source }], results: [{ reason: "字段已修改或不可用，保留当前内容" }] });
    expect(await page.locator("input").inputValue()).toBe("示例");
    await page.locator("input").evaluate((el, property) => Reflect.set(el, property, false), property);
    await page.locator("input").fill("");
    expect(await send({ action: "undo" })).toMatchObject({ history: [] });
  } finally { await page.close(); }
});

it.each(["empty", "changed", "duplicate", "observed-duplicate", "protected", "hidden", "blocked"])(
  "网页保留内容为 %s 时不能从草稿认领来源", async change => {
    const { page, send } = await formPage('<label>姓名<input value="示例"></label>');
    try {
      const { fields } = await send({ action: "scan" }) as { fields: Field[] };
      const draftValues = [{ fingerprint: fields[0]!.fingerprint, value: "示例", source, blocked: change === "blocked" }];
      await page.locator("input").evaluate((el, change) => {
        if (change === "empty" || change === "changed") (el as HTMLInputElement).value = change === "empty" ? "" : "其他内容";
        if (change === "duplicate" || change === "observed-duplicate") el.closest("label")!.after(el.closest("label")!.cloneNode(true));
        if (change === "protected") el.setAttribute("autocomplete", "username");
        if (change === "hidden") (el as HTMLElement).hidden = true;
      }, change);
      if (change === "observed-duplicate") { await send({ action: "scan" }); await page.locator("label").last().evaluate(el => el.remove()); }
      const before = await page.locator("input").evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value));
      expect(await send({ action: "scan", draftValues })).toMatchObject({ history: [] });
      expect(await page.locator("input").evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value))).toEqual(before);
    } finally { await page.close(); }
  },
);

it("扫描持久草稿不能替换当前网页的较新填写来源", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input></label>');
  try {
    const newer = { ...source, version: 12, label: "V2" };
    await fill("示例", newer);
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    expect(await send({ action: "scan", draftValues: [{ fingerprint: fields[0]!.fingerprint, value: "示例", source }] }))
      .toMatchObject({ history: [{ source: newer }] });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ source: newer }] });
  } finally { await page.close(); }
});

it.each([
  { html: '<label>姓名<input id="name"></label>', selector: "input", value: "示例" },
  { html: '<label>学历<select id="degree"><option value="">请选择</option><option value="bachelor">本科</option></select></label>', selector: "select", value: "本科" },
])("唯一 $selector 重挂载且值不变时草稿保留原来源", async ({ html, selector, value }) => {
  const { page, send, fill } = await formPage(html);
  try {
    await fill(value);
    await page.locator(selector).evaluate(el => {
      const replacement = el.cloneNode(true) as HTMLInputElement | HTMLSelectElement;
      replacement.value = (el as HTMLInputElement | HTMLSelectElement).value;
      el.replaceWith(replacement);
    });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value, source }] });
  } finally { await page.close(); }
});

it("重挂载后不同值不能冒用旧字段来源", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("原名字");
    await page.locator("input").evaluate(el => {
      const replacement = el.cloneNode(true) as HTMLInputElement;
      replacement.value = "新名字";
      el.replaceWith(replacement);
    });
    const { values } = await send({ action: "snapshot" }) as Snapshot;
    expect(values).toHaveLength(1);
    expect(values[0]!.value).toBe("新名字");
    expect(values[0]!.source).toBeUndefined();
  } finally { await page.close(); }
});

it("手动修改原字段后重挂载仍保留原填写来源", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("原名字");
    await page.locator("input").fill("修改名字");
    await page.locator("input").evaluate(el => el.replaceWith(el.cloneNode(true)));
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "修改名字", source }] });
  } finally { await page.close(); }
});

it.each([false, true])("恢复相同内容的旧手填草稿不能覆盖当前简历填写来源，重挂载：%s", async remounted => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("示例");
    if (remounted) await page.locator("input").evaluate(el => el.replaceWith(el.cloneNode(true)));
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    await send({ action: "fill", restore: true, source: { kind: "manual", label: "手动填写的草稿" },
      entries: [{ ...fields[0], value: "示例" }] });
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "示例", source }] });
    expect(await page.locator("input").inputValue()).toBe("示例");
  } finally { await page.close(); }
});

it("反复恢复同来源草稿不会追加重复撤销记录", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("示例");
    const { fields } = await send({ action: "scan" }) as { fields: Field[] };
    for (let index = 0; index < 3; index++) {
      expect(await send({ action: "fill", restore: true, source, entries: [{ ...fields[0], value: "示例" }] }))
        .toMatchObject({ results: [{ reason: "" }] });
    }
    expect(await send({ action: "undo" })).toMatchObject({ results: [{ reason: "" }], history: [] });
    expect(await page.locator("input").inputValue()).toBe("");
  } finally { await page.close(); }
});

it("重挂载后的字段身份改变时不继承同值旧来源", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("示例");
    await page.locator("input").evaluate(el => {
      const replacement = el.cloneNode(true) as HTMLInputElement;
      replacement.id = "other-name";
      el.replaceWith(replacement);
    });
    const { values } = await send({ action: "snapshot" }) as Snapshot;
    expect(values).toHaveLength(1);
    expect(values[0]!.value).toBe("示例");
    expect(values[0]!.source).toBeUndefined();
  } finally { await page.close(); }
});

it("原 DOM 仍在页面中时同指纹同值的新控件不能冒用其来源", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("示例");
    await page.locator("label").evaluate(el => {
      const replacement = el.cloneNode(true);
      el.querySelector("input")!.id = "old-name";
      el.after(replacement);
    });
    const { values } = await send({ action: "snapshot" }) as Snapshot;
    expect(values).toHaveLength(2);
    expect(values[0]!.source).toEqual(source);
    expect(values[1]!.value).toBe("示例");
    expect(values[1]!.source).toBeUndefined();
  } finally { await page.close(); }
});

it("原 DOM 的来源优先于较新同指纹同值记录", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("示例");
    await page.locator("input").evaluate(el => {
      Reflect.set(window, "originalInput", el);
      const replacement = el.cloneNode(true) as HTMLInputElement;
      replacement.value = "";
      el.replaceWith(replacement);
    });
    await fill("示例", { resume: 1, version: 12, label: "测试简历 · V2" });
    await page.locator("input").evaluate(el => el.replaceWith(Reflect.get(window, "originalInput")));
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "示例", source }] });
  } finally { await page.close(); }
});

it("原来重复的字段即使只剩一个同值副本也不推断来源", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input></label><label>姓名<input></label>');
  try {
    await fill("示例");
    await page.locator("input").last().evaluate(el => el.closest("label")!.remove());
    await page.locator("input").evaluate(el => el.replaceWith(el.cloneNode(true)));
    const { values } = await send({ action: "snapshot" }) as Snapshot;
    expect(values).toHaveLength(1);
    expect(values[0]!.value).toBe("示例");
    expect(values[0]!.source).toBeUndefined();
  } finally { await page.close(); }
});

it("重挂载后出现重复字段时跳过草稿来源推断", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input></label>');
  try {
    await fill("示例");
    await page.locator("label").evaluate(el => el.replaceWith(el.cloneNode(true), el.cloneNode(true)));
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [], skipped: ["姓名", "姓名"] });
  } finally { await page.close(); }
});

it.each(["scan", "snapshot"])("%s 观察到重复后，剩余同值经历不继承已删除经历的来源", async action => {
  const { page, send, fill } = await formPage('<label>公司<input></label>');
  try {
    await fill("甲公司");
    await page.locator("label").evaluate(el => el.after(el.cloneNode(true)));
    await send({ action });
    await page.locator("label").first().evaluate(el => el.remove());
    const { values } = await send({ action: "snapshot" }) as Snapshot;
    expect(values).toHaveLength(1);
    expect(values[0]!.value).toBe("甲公司");
    expect(values[0]!.source).toBeUndefined();
    await send({ action: "undo" });
    expect(await page.locator("input").inputValue()).toBe("甲公司");
  } finally { await page.close(); }
});

it("重复字段消失后仍保留原 DOM 的填写来源和撤销能力", async () => {
  const { page, send, fill } = await formPage('<label>公司<input></label>');
  try {
    await fill("甲公司");
    await page.locator("label").evaluate(el => el.after(el.cloneNode(true)));
    await send({ action: "scan" });
    await page.locator("label").last().evaluate(el => el.remove());
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "甲公司", source }] });
    expect(await send({ action: "undo" })).toMatchObject({ results: [{ reason: "" }], history: [] });
    expect(await page.locator("input").inputValue()).toBe("");
  } finally { await page.close(); }
});

it("快照保留重挂载字段来源后撤销仍不操作替换控件", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("示例");
    await page.locator("input").evaluate(el => el.replaceWith(el.cloneNode(true)));
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "示例", source }] });
    expect(await send({ action: "undo" })).toMatchObject({
      results: [{ reason: "字段已修改或不可用，保留当前内容" }], history: [{ source }],
    });
    expect(await page.locator("input").inputValue()).toBe("示例");
  } finally { await page.close(); }
});

it("确认重挂载后持续手改和再次重挂载仍保留原来源", async () => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("原名字");
    await page.locator("input").evaluate(el => el.replaceWith(el.cloneNode(true)));
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "原名字", source }] });
    await page.locator("input").fill("第一次修改");
    for (let scan = 0; scan < 2; scan++) {
      expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "第一次修改", source }] });
    }
    await page.locator("input").evaluate(el => el.replaceWith(el.cloneNode(true)));
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "第一次修改", source }] });
    await page.locator("input").fill("第二次修改");
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "第二次修改", source }] });
    expect(await send({ action: "undo" })).toMatchObject({
      results: [{ reason: "字段已修改或不可用，保留当前内容" }], history: [{ source }],
    });
    expect(await page.locator("input").inputValue()).toBe("第二次修改");
  } finally { await page.close(); }
});

it.each(["identity", "duplicate", "duplicate-remount", "hidden-duplicate-remount"])("已确认重挂载的字段发生 %s 变化后不再认领来源", async change => {
  const { page, send, fill } = await formPage('<label>姓名<input id="name"></label>');
  try {
    await fill("示例");
    await page.locator("input").evaluate(el => el.replaceWith(el.cloneNode(true)));
    expect(await send({ action: "snapshot" })).toMatchObject({ values: [{ value: "示例", source }] });
    await page.locator("label").evaluate((el, change) => {
      if (change === "identity") el.querySelector("input")!.id = "other-name";
      else if (change === "duplicate-remount") el.replaceWith(el.cloneNode(true), el.cloneNode(true));
      else if (change === "hidden-duplicate-remount") {
        const hidden = el.cloneNode(true) as HTMLElement;
        hidden.hidden = true;
        el.replaceWith(hidden, el.cloneNode(true));
      }
      else el.after(el.cloneNode(true));
    }, change);
    const changed = await send({ action: "snapshot" }) as Snapshot;
    if (change === "identity") expect(changed.values[0]!.source).toBeUndefined();
    else expect(changed.values).toEqual([]);
    if (change === "identity") await page.locator("input").evaluate(el => { el.id = "name"; });
    else if (change === "hidden-duplicate-remount") await page.locator("label").first().evaluate(el => el.remove());
    else await page.locator("label").last().evaluate(el => el.remove());
    const restoredIdentity = await send({ action: "snapshot" }) as Snapshot;
    expect(restoredIdentity.values).toHaveLength(1);
    expect(restoredIdentity.values[0]!.source).toBeUndefined();
  } finally { await page.close(); }
});
