import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { jobSourceUrl } from "../job-source-url";

function extensionFixture(local: Record<string, unknown> = {}) {
  const origin = "http://127.0.0.1:3714", href = "https://jobs.test/apply";
  const scope = JSON.stringify([origin, "workspace", "generation"]);
  const source = { resume: 1, version: 11, label: "V1", scope };
  const panels = Object.fromEntries([7, 8].map(id => ["panel:" + id, { ticket: String(id), origin, href, documentId: "doc-" + id,
    workspace: "workspace", generation: "generation", company: "公司甲", role: "开发", link: { id: 9 },
    preferences: { resume: 1, version: 11 }, history: [] as object[] }]));
  let receive!: (m: object, s: object, reply: (value: { value?: unknown; error?: string }) => void) => void;
  const snapshot = { values: [{ fingerprint: "name:0", label: "姓名", value: "名字", source },
    { fingerprint: "answer:0", label: "入职原因", value: "手写的原因" }], skipped: [], seen: ["name:0", "answer:0"], ambiguous: [] as string[] };
  const fields = [{ id: "name", fingerprint: "name:0", unique: true, reason: "" },
    { id: "answer", fingerprint: "answer:0", unique: true, reason: "" }];
  const history: { source: object; entries: object[] }[] = [];
  const sendPage = vi.fn(async (_id: number, m: { action: string; entries?: object[]; source?: object; history?: typeof history }) => {
    if (m.action === "snapshot") return structuredClone(snapshot);
    if (m.action === "scan") {
      if (!history.length && m.history?.length) history.push(...structuredClone(m.history));
      return { fields, history, ambiguous: snapshot.ambiguous };
    }
    if (m.action === "undo") { history.pop(); return { history, results: [] }; }
    if (m.action === "fill" || m.action === "current") {
      const field = fields.find(field => field.id === Reflect.get(m.entries?.[0] || {}, "id"));
      if (field?.reason) return { history, results: [{ id: field.id, reason: field.reason }] };
      history.push({ source: m.source!, entries: m.entries || [] });
      return { history, results: [{ id: Reflect.get(m.entries?.[0] || {}, "id"), reason: "" }] };
    }
    return true;
  });
  const event = { addListener: () => {} };
  const storage = { get: async (key: string | null) => structuredClone(key === null ? local : { [key]: local[key], origin }),
    set: vi.fn(async (values: object) => { Object.assign(local, structuredClone(values)); }),
    setAccessLevel: vi.fn(async () => {}), remove: async (keys: string | string[]) => { for (const key of [keys].flat()) delete local[key]; } };
  const chrome = { storage: { local: storage, session: {
    get: async (key: string | null) => structuredClone(key === null ? panels : { [key]: panels[key] }),
    set: async (values: object) => { Object.assign(panels, structuredClone(values)); },
  } }, runtime: { id: "fixture", getURL: (file: string) => "https://extension.test/" + file,
    onInstalled: event, onMessage: { addListener: (listener: typeof receive) => { receive = listener; } } },
  action: { onClicked: event }, contextMenus: { onClicked: event }, tabs: { onRemoved: event, sendMessage: sendPage } };
  const board = { generation: "generation", deleted: false };
  const fetchBoard = vi.fn(async () => Response.json(board.deleted ? { error: "投递不存在" } : { id: 9, company: "公司甲", role: "开发" }, {
    status: board.deleted ? 404 : 200,
    headers: { "X-Resume-Life-Workspace-Binding": "workspace", "X-Resume-Life-Data-Generation": board.generation },
  }));
  runInNewContext(fs.readFileSync("chrome-extension/worker.js", "utf8"), { chrome, URL, crypto: { randomUUID }, fetch: fetchBoard });
  const send = (action: string, data: object = {}, id = 7) => new Promise<{ value?: unknown; error?: string }>(resolve =>
    receive({ type: "panel", ticket: String(id), action, ...data }, { id: "fixture", url: "https://extension.test/panel.html#" + id,
      tab: { id }, frameId: 1 }, resolve));
  const clear = (url = "https://extension.test/options.html") => new Promise<{ value?: unknown; error?: string }>(resolve =>
    receive({ type: "clearLocal" }, { id: "fixture", url }, resolve));
  const checkpoint = (history: object[]) => new Promise<{ value?: unknown; error?: string }>(resolve =>
    receive({ type: "history", ticket: "7", history }, { id: "fixture", tab: { id: 7 }, frameId: 0, documentId: "doc-7" }, resolve));
  return { local, panels, source, scope, send, sendPage, snapshot, fields, storage, history, clear, checkpoint, board, fetchBoard };
}

it("敏感字段历史检查点清除草稿旧值，即使填写因页面跳转而中断", async () => {
  const fixture = extensionFixture();
  fixture.snapshot.values[0]!.value = "需要移除的私密内容";
  await fixture.send("saveDraft");
  const sendPage = fixture.sendPage.getMockImplementation()!;
  fixture.sendPage.mockImplementation(async (id, message) => {
    if (message.action !== "fill") return sendPage(id, message);
    const saved = await fixture.checkpoint([{ source: fixture.source,
      entries: [{ fingerprint: "name:0", unique: true, label: "姓名", redacted: true }] }]);
    expect(saved).toEqual({ value: true });
    throw new Error("页面已跳转");
  });
  expect(await fixture.send("fill", { source: fixture.source, entries: [] })).toMatchObject({ error: "页面已跳转" });
  expect(JSON.stringify(fixture.local)).not.toContain("需要移除的私密内容");
  expect(Object.values(fixture.local)[0]).toMatchObject({ pages: [{
    history: [{ source: fixture.source, entries: [{ redacted: true }] }],
  }] });
});

it.each(["same", "switched", "unbound"])("敏感字段清理所有草稿历史副本，旧标签不能重新持久化明文，看板状态：%s", async board => {
  const fixture = extensionFixture();
  const entry = { fingerprint: "name:0", unique: true, label: "姓名", before: "", value: "需要移除的私密内容" };
  fixture.snapshot.values[0]!.value = entry.value;
  fixture.history.push({ source: fixture.source, entries: [entry] });
  await fixture.send("scan"); await fixture.send("saveDraft");
  fixture.panels["panel:8"]!.href += "/step2";
  await fixture.send("scan", {}, 8); await fixture.send("saveDraft", {}, 8);
  const original = structuredClone(fixture.panels["panel:7"]!);
  if (board === "switched") {
    fixture.panels["panel:7"]!.workspace = "other-workspace";
    Reflect.set(fixture.panels["panel:7"]!, "pages", [original]);
    await fixture.send("draft"); await fixture.send("saveDraft");
  }
  if (board === "unbound") Reflect.deleteProperty(fixture.panels["panel:7"]!, "workspace");
  fixture.panels["panel:8"] = { ...original, ticket: "8", documentId: "doc-8" };
  const sendPage = fixture.sendPage.getMockImplementation()!;
  fixture.sendPage.mockImplementation(async (id, message) => {
    const result = await sendPage(id, message);
    return id === 7 && typeof result === "object" ? { ...result, sensitive: ["name:0"] } : result;
  });
  await fixture.send("scan");
  const pages = Object.values(fixture.local).flatMap(draft => Reflect.get(draft as object, "pages")) as { href: string; history: object[] }[];
  expect(JSON.stringify(pages.filter(page => page.href === original.href))).not.toContain(entry.value);
  expect(JSON.stringify(fixture.panels)).not.toContain(entry.value);
  expect(pages.find(page => page.href === original.href)).toMatchObject({ history: [{ source: fixture.source, entries: [{ redacted: true }] }] });
  // Another document still owns its original in-memory history.
  fixture.panels["panel:8"] = { ...original, ticket: "8", documentId: "doc-8" };
  fixture.history.splice(0, fixture.history.length, { source: fixture.source, entries: [entry] });
  await fixture.send("scan", {}, 8);
  const storedPages = Object.values(fixture.local).flatMap(draft => Reflect.get(draft as object, "pages")) as { href: string }[];
  expect(JSON.stringify(storedPages.filter(page => page.href === original.href))).not.toContain(entry.value);
  const reopened = extensionFixture(fixture.local);
  reopened.panels["panel:7"]!.href += "/step2";
  expect((await reopened.send("mark", { id: 9, resume: 1, version: 12 })).error).toContain("与所选发布版不一致");
});

it("跨步骤页面重启后显式选择草稿岗位，保留原键、填写来源和岗位回答", async () => {
  const first = extensionFixture();
  await first.send("saveDraft");
  await first.send("saveAnswer", { target: "application", question: "动机", text: "岗位专属回答" });
  const reopened = extensionFixture(first.local);
  Reflect.set(reopened.panels["panel:7"]!, "link", null);
  expect(await reopened.send("draft")).toEqual({ value: null });
  const candidates = (await reopened.send("draftApplications")).value as { id: number; revision: string }[];
  expect(candidates).toEqual([expect.objectContaining({ id: 9, company: "公司甲", role: "开发", count: 2 })]);
  expect(await reopened.send("answers")).toEqual({ value: [] });
  expect(await reopened.send("resumeDraft", candidates[0])).toEqual({ value: true });
  expect(reopened.fetchBoard).toHaveBeenCalledWith("http://127.0.0.1:3714/api/applications/9", expect.objectContaining({
    headers: { "X-Resume-Life-Workspace-Binding": "workspace" },
  }));
  expect(await reopened.send("draft")).toMatchObject({ value: { count: 2 } });
  expect((await reopened.send("restoreDraft")).error).toBeUndefined();
  expect(reopened.history.map(batch => batch.source)).toContainEqual(first.source);
  expect(await reopened.send("answers")).toMatchObject({ value: [{ text: "岗位专属回答" }] });
});

it.each([false, true])("跨页草稿重启后保留前页版本约束，前页单独保存：%s", async saveFirst => {
  const first = extensionFixture();
  await first.send("fill", { source: first.source, entries: [{ id: "name", fingerprint: "name:0", value: "名字" }] });
  if (saveFirst) await first.send("saveDraft");
  const previous = structuredClone(first.panels["panel:7"]!);
  first.panels["panel:7"]!.href += "/step2";
  first.panels["panel:7"]!.history = [];
  Reflect.set(first.panels["panel:7"]!, "pages", [previous]);
  first.history.length = 0;
  first.snapshot.values = first.snapshot.values.slice(1);
  await first.send("draft");
  await first.send("saveDraft");
  const reopened = extensionFixture(first.local);
  reopened.panels["panel:7"]!.href += "/step2";
  reopened.snapshot.values = reopened.snapshot.values.slice(1);
  await reopened.send("draft");
  await reopened.send("restoreDraft");
  expect(await reopened.send("scan")).toMatchObject({ value: { previousSources: expect.arrayContaining([first.source]) } });
  expect((await reopened.send("mark", { id: 9, resume: 1, version: 12 })).error).toContain("与所选发布版不一致");
});

it.each([false, true])("前页撤销后的来源修正跨重启生效，其他标签仍有填写：%s", async anotherTab => {
  const first = extensionFixture();
  await first.send("fill", { source: first.source, entries: [{ id: "name", fingerprint: "name:0", value: "名字" }] });
  await first.send("saveDraft");
  const otherSource = { ...first.source, version: 12, label: "V2" };
  if (anotherTab) first.panels["panel:8"]!.history = [{ source: otherSource, entries: [{ fingerprint: "name:0", value: "另一页姓名" }] }];
  await first.send("undo");
  const reopened = extensionFixture(first.local);
  reopened.panels["panel:7"]!.href += "/step2";
  expect(await reopened.send("scan")).toMatchObject({ value: { previousSources: anotherTab ? [otherSource] : [] } });
  // The saved draft still restores V1 when explicitly requested; undo only changes actual usage.
  expect(Object.values(first.local)[0]).toMatchObject({ values: expect.arrayContaining([expect.objectContaining({ source: first.source })]) });
});

it.each([false, true])("同地址旧标签的扫描不能覆盖已关闭文档的持久来源，旧标签有填写：%s", async filled => {
  const fixture = extensionFixture();
  const otherSource = { ...fixture.source, version: 12, label: "V2" };
  if (filled) await fixture.send("fill", { source: otherSource, entries: [{ id: "name", fingerprint: "name:0", value: "另一份姓名" }] }, 8);
  else await fixture.send("scan", {}, 8);
  const previousHistory = structuredClone(fixture.history);
  fixture.history.length = 0;
  await fixture.send("fill", { source: fixture.source, entries: [{ id: "name", fingerprint: "name:0", value: "名字" }] });
  await fixture.send("saveDraft");
  Reflect.deleteProperty(fixture.panels, "panel:7");
  fixture.history.splice(0, fixture.history.length, ...previousHistory);
  expect(await fixture.send("scan", {}, 8)).toMatchObject({ value: { previousSources: expect.arrayContaining([fixture.source]) } });
  const reopened = extensionFixture(fixture.local);
  reopened.panels["panel:7"]!.href += "/step2";
  expect(await reopened.send("scan")).toMatchObject({ value: { previousSources: expect.arrayContaining([fixture.source]) } });
  expect((await reopened.send("mark", { id: 9, resume: 1, version: 12 })).error).toContain("与所选发布版不一致");
});

it.each(["workspace", "generation", "application"])("跨页持久来源不跨越 %s", async boundary => {
  const first = extensionFixture();
  await first.send("fill", { source: first.source, entries: [{ id: "name", fingerprint: "name:0", value: "名字" }] });
  await first.send("saveDraft");
  const reopened = extensionFixture(first.local);
  reopened.panels["panel:7"]!.href += "/step2";
  if (boundary === "application") reopened.panels["panel:7"]!.link.id = 10;
  else Reflect.set(reopened.panels["panel:7"]!, boundary, "other");
  expect(await reopened.send("scan")).toMatchObject({ value: { previousSources: [] } });
});

it("没有历史检查点的旧草稿仍约束其他页面，清除所有草稿后解除", async () => {
  const first = extensionFixture(); await first.send("saveDraft");
  Reflect.deleteProperty(Object.values(first.local)[0] as object, "pages");
  const reopened = extensionFixture(first.local);
  reopened.panels["panel:7"]!.href += "/step2";
  expect(await reopened.send("scan")).toMatchObject({ value: { previousSources: [first.source] } });
  await reopened.clear();
  expect(await reopened.send("scan")).toMatchObject({ value: { previousSources: [] } });
});

it.each([false, true])("同一网页切换看板后，撤销同步清理两边草稿中的旧来源，刷新文档：%s", async reload => {
  const first = extensionFixture();
  Reflect.set(first.panels["panel:7"]!, "flow", "same-webpage");
  await first.send("fill", { source: first.source, entries: [{ id: "name", fingerprint: "name:0", value: "名字" }] });
  await first.send("saveDraft");
  const original = structuredClone(first.panels["panel:7"]!);
  first.panels["panel:7"]!.workspace = "other";
  Reflect.set(first.panels["panel:7"]!, "pages", [original]);
  await first.send("draft"); await first.send("saveDraft");
  const other = structuredClone(first.panels["panel:7"]!);
  first.panels["panel:7"]!.workspace = "workspace";
  Reflect.set(first.panels["panel:7"]!, "pages", [other]);
  if (reload) {
    first.panels["panel:7"]!.documentId = "reloaded";
    await first.send("scan");
  }
  await first.send("undo");
  for (const workspace of ["workspace", "other"]) {
    const reopened = extensionFixture(first.local);
    reopened.panels["panel:7"]!.workspace = workspace;
    reopened.panels["panel:7"]!.href += "/step2";
    expect(await reopened.send("scan")).toMatchObject({ value: { previousSources: [] } });
  }
});

it.each([false, true])("未关联页面观察重复后，所有岗位草稿中的跨页撤销绑定同时失效，另有旧标签：%s", async anotherTab => {
  const first = extensionFixture();
  first.history.push({ source: first.source, entries: [{ fingerprint: "name:0", unique: true, label: "姓名", before: "", value: "名字" }] });
  await first.send("scan"); await first.send("saveDraft");
  const previous = structuredClone(first.panels["panel:7"]!);
  first.panels["panel:7"]!.href += "/step2";
  Reflect.set(first.panels["panel:7"]!, "pages", [previous]);
  first.history.length = 0; first.panels["panel:7"]!.history = [];
  await first.send("draft"); await first.send("saveDraft");
  const reopened = extensionFixture(first.local);
  Reflect.set(reopened.panels["panel:7"]!, "link", null);
  reopened.snapshot.ambiguous = ["name:0"]; reopened.fields[0]!.unique = false;
  await reopened.send("scan");
  if (anotherTab) {
    reopened.panels["panel:8"]!.history = previous.history;
    Reflect.set(reopened.panels["panel:7"]!, "link", { id: 9 });
    reopened.panels["panel:7"]!.href += "/step2";
    reopened.snapshot.ambiguous = [];
    await reopened.send("draft");
  }
  for (const draft of Object.values(first.local) as { pages: { href: string; history: { entries: { unique: boolean }[] }[] }[] }[]) {
    expect(draft.pages.find(page => page.href === previous.href)?.history[0]?.entries[0]?.unique).toBe(false);
  }
});

it.each(["workspace", "generation", "href"])("恢复岗位候选不跨越 %s 边界", async key => {
  const first = extensionFixture(); await first.send("saveDraft");
  const reopened = extensionFixture(first.local);
  Reflect.set(reopened.panels["panel:7"]!, "link", null);
  Reflect.set(reopened.panels["panel:7"]!, key, "different");
  expect(await reopened.send("draftApplications")).toEqual({ value: [] });
  expect((await reopened.send("resumeDraft", { id: 9 })).error).toBeTruthy();
  expect(reopened.fetchBoard).not.toHaveBeenCalled();
});

it.each(["deleted", "generation", "revision", "cleared", "linked"])("恢复草稿岗位拒绝失效或冲突状态：%s", async state => {
  const first = extensionFixture(); await first.send("saveDraft");
  const reopened = extensionFixture(first.local);
  Reflect.set(reopened.panels["panel:7"]!, "link", null);
  const candidate = ((await reopened.send("draftApplications")).value as object[])[0]!;
  if (state === "deleted") reopened.board.deleted = true;
  if (state === "generation") reopened.board.generation = "restored";
  if (state === "revision") {
    first.snapshot.values[0]!.value = "另一标签页的新值"; await first.send("saveDraft");
  }
  if (state === "cleared") await first.clear();
  if (state === "linked") Reflect.set(reopened.panels["panel:7"]!, "link", { id: 10 });
  expect((await reopened.send("resumeDraft", candidate)).error).toBeTruthy();
  expect(Reflect.get(reopened.panels["panel:7"]!, "link")).toEqual(state === "linked" ? { id: 10 } : null);
  expect(reopened.history).toEqual([]);
});

it("同一申请页的多个岗位草稿必须显式选择，旧草稿缺少岗位文案仍可找回", async () => {
  const first = extensionFixture(); await first.send("saveDraft");
  const old = Object.values(first.local)[0] as object; Reflect.deleteProperty(old, "application");
  first.panels["panel:8"]!.link.id = 10; first.panels["panel:8"]!.company = "公司乙";
  first.snapshot.values[0]!.value = "另一岗位内容";
  await first.send("saveDraft", {}, 8);
  const reopened = extensionFixture(first.local); Reflect.set(reopened.panels["panel:7"]!, "link", null);
  expect(await reopened.send("draftApplications")).toMatchObject({ value: [
    { id: 9, company: "", role: "" }, { id: 10, company: "公司乙", role: "开发" },
  ] });
  expect(await reopened.send("draft")).toEqual({ value: null });
  expect(reopened.fetchBoard).not.toHaveBeenCalled();
});

it("关联岗位后可显式认领未关联草稿，保留原稿、偏好和来源", async () => {
  const first = extensionFixture();
  Reflect.set(first.panels["panel:7"]!, "link", null);
  await first.send("saveDraft");
  const original = structuredClone(first.local);
  const linked = extensionFixture(first.local);
  expect(await linked.send("draft")).toEqual({ value: null });
  const candidates = (await linked.send("draftApplications")).value as object[];
  expect(candidates).toEqual([expect.objectContaining({ id: null, count: 2 })]);
  expect(await linked.send("resumeDraft", { ...candidates[0], applicationId: 9 })).toEqual({ value: true });
  expect(await linked.send("draft")).toMatchObject({ value: { count: 2 } });
  expect(await linked.send("restoreDraft")).toMatchObject({ value: { preferences: { resume: 1, version: 11 } } });
  expect(linked.history.map(batch => batch.source)).toContainEqual(first.source);
  for (const [key, value] of Object.entries(original)) expect(linked.local[key]).toEqual(value);
  expect(Object.keys(linked.local)).toHaveLength(2);
});

it.each(["workspace", "generation", "href", "revision", "cleared", "deleted", "restored", "existing", "storage", "application"])(
  "未关联草稿认领拒绝失效、覆盖和写入失败：%s", async state => {
    const first = extensionFixture();
    Reflect.set(first.panels["panel:7"]!, "link", null); await first.send("saveDraft");
    const linked = extensionFixture(first.local);
    const candidate = ((await linked.send("draftApplications")).value as object[])[0]!;
    expect(candidate).toMatchObject({ id: null });
    if (["workspace", "generation", "href"].includes(state)) Reflect.set(linked.panels["panel:7"]!, state, "different");
    if (state === "revision") { first.snapshot.values[0]!.value = "新值"; await first.send("saveDraft"); }
    if (state === "cleared") await first.clear();
    if (state === "deleted") linked.board.deleted = true;
    if (state === "restored") linked.board.generation = "restored";
    if (state === "existing") await linked.send("saveDraft");
    if (state === "storage") linked.storage.set.mockRejectedValueOnce(new Error("quota"));
    const before = structuredClone(linked.local);
    expect((await linked.send("resumeDraft", { ...candidate, applicationId: state === "application" ? 10 : 9 })).error).toBeTruthy();
    expect(linked.local).toEqual(before);
    expect(linked.history).toEqual([]);
  },
);

it.each(["scan", "saveDraft"])("%s 发现重复时废弃空值草稿的旧字段偏好，后续旧面板保存不能复活", async action => {
  const fixture = extensionFixture();
  const preferences = { resume: 1, version: 11, documentToken: "old", fields: [{ id: "name", identity: "name", unique: true }],
    checks: { name: false }, choices: { name: "experience-b" }, mappings: { name: "custom-field" }, pending: { name: { choices: "experience-b" } } };
  fixture.panels["panel:7"]!.preferences = preferences;
  fixture.snapshot.values = []; await fixture.send("saveDraft");
  fixture.snapshot.ambiguous = ["name:0"]; fixture.snapshot.seen = []; fixture.fields[0]!.unique = false;
  await fixture.send(action, { automatic: true });
  // A preference request may already be queued by the panel when the background scan observes ambiguity.
  fixture.sendPage.mockImplementationOnce(async () => ({ fields: fixture.fields, history: fixture.history, ambiguous: ["name:0"] }));
  await fixture.send("preferences", { state: preferences });
  await fixture.send("saveDraft", { automatic: true });
  const reopened = extensionFixture(fixture.local);
  await reopened.send("draft");
  const result = await reopened.send("restoreDraft");
  expect(result).toMatchObject({ value: { preferences: { fields: [{ unique: false }] } } });
  expect(Reflect.get(Reflect.get(result.value as object, "preferences"), "pending")).toEqual({});
  expect(fixture.panels["panel:7"]!.preferences).toMatchObject({ fields: [{ unique: false }] });
});

it("空值草稿的重复偏好阻断不接受另一标签页的新修订", async () => {
  const fixture = extensionFixture();
  const preferences = { resume: 1, version: 11,
    fields: [{ id: "name", identity: "name", unique: true }], choices: { name: "experience-b" } };
  fixture.panels["panel:7"]!.preferences = preferences;
  fixture.snapshot.values = []; await fixture.send("saveDraft"); await fixture.send("draft", {}, 8);
  fixture.panels["panel:7"]!.preferences.version = 12; await fixture.send("saveDraft");
  fixture.snapshot.ambiguous = ["name:0"]; await fixture.send("scan", {}, 8);
  expect((await fixture.send("saveDraft", {}, 8)).error).toContain("其他标签页更新");
  expect(Object.values(fixture.local)[0]).toMatchObject({ preferences: { version: 12, fields: [{ unique: false }] } });
});

it("后台观察重复会清理待恢复与暂绑定偏好，保留本页明确选择", async () => {
  const fixture = extensionFixture();
  const preferences = { resume: 1, version: 11, fields: [{ id: "name", identity: "name", unique: true }],
    mappings: { name: "old-mapping" }, choices: { name: "confirmed-choice" }, pending: { name: { mappings: "unseen" } },
    restoredBindings: { mappings: { name: true } } };
  fixture.panels["panel:7"]!.preferences = preferences;
  fixture.snapshot.values = []; await fixture.send("saveDraft");
  fixture.snapshot.ambiguous = ["name:0"]; await fixture.send("scan");
  expect(Object.values(fixture.local)[0]).toMatchObject({ preferences: {
    fields: [{ unique: false }], mappings: {}, pending: {}, choices: { name: "confirmed-choice" },
  } });
});

it("浏览器会话重建后草稿仍可恢复，并保留简历来源和手填来源", async () => {
  const first = extensionFixture();
  expect(await first.send("draft")).toEqual({ value: null });
  expect(await first.send("saveDraft")).toMatchObject({ value: { count: 2 } });
  expect(first.storage.setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
  const reopened = extensionFixture(first.local);
  expect(await reopened.send("draft")).toMatchObject({ value: { count: 2 } });
  expect(await reopened.send("restoreDraft")).toMatchObject({ value: { preferences: { resume: 1, version: 11 },
    results: [{ reason: "" }, { reason: "" }] } });
  expect(reopened.history.map(batch => batch.source)).toEqual([
    first.source, { kind: "manual", scope: first.scope, label: "手动填写的草稿" }]);
  expect(reopened.history.flatMap(batch => batch.entries)).toEqual([
    { id: "name", fingerprint: "name:0", value: "名字" }, { id: "answer", fingerprint: "answer:0", value: "手写的原因" },
  ]);
});

it("重启后先保存网页保留的内容再恢复，仍保留原简历来源", async () => {
  const first = extensionFixture(); await first.send("saveDraft");
  const reopened = extensionFixture(first.local);
  Reflect.deleteProperty(reopened.snapshot.values[0]!, "source");
  await reopened.send("draft");
  expect((await reopened.send("saveDraft")).error).toBeUndefined();
  expect((await reopened.send("restoreDraft")).error).toBeUndefined();
  expect(reopened.history.map(batch => batch.source)).toContainEqual(first.source);
  expect((await reopened.send("mark", { id: 9, resume: 1, version: 12 })).error).toContain("与所选发布版不一致");
});

it("草稿中的新填写来源优先于旧值来源，新的手填值不冒用旧简历", async () => {
  const fixture = extensionFixture(); await fixture.send("saveDraft");
  fixture.snapshot.values[0]!.source = { ...fixture.source, version: 12, label: "V2" };
  expect((await fixture.send("saveDraft")).error).toBeUndefined();
  await fixture.send("restoreDraft");
  expect(fixture.history.map(batch => batch.source)).toContainEqual(fixture.snapshot.values[0]!.source);
  fixture.snapshot.values[0]!.value = "重新手填的姓名";
  Reflect.deleteProperty(fixture.snapshot.values[0]!, "source");
  expect((await fixture.send("saveDraft")).error).toBeUndefined();
  const stored = Object.values(fixture.local)[0] as { values: { fingerprint: string; source?: object }[] };
  expect(stored.values.find(entry => entry.fingerprint === "name:0")?.source).toBeUndefined();
});

it.each(["workspace", "generation", "href", "application"])("草稿在 %s 不同时不可读取或恢复", async key => {
  const first = extensionFixture(); await first.send("saveDraft");
  const next = extensionFixture(first.local), panel = next.panels["panel:7"]!;
  if (key === "application") panel.link.id = 10;
  else Reflect.set(panel, key, "different");
  expect(await next.send("draft")).toEqual({ value: null });
  expect((await next.send("restoreDraft")).error).toContain("还没有保存草稿");
  expect(next.history).toHaveLength(0);
});

it("恢复跳过已有内容及重名字段，并返回可定位的原因", async () => {
  const fixture = extensionFixture(); await fixture.send("saveDraft");
  fixture.fields[0]!.reason = "已有内容"; fixture.fields[1]!.unique = false;
  expect(await fixture.send("restoreDraft")).toMatchObject({ value: { results: [
    { id: "name", label: "姓名", reason: "已有内容" }, { label: "入职原因", reason: expect.stringContaining("唯一匹配") },
  ] } });
  expect(fixture.history).toHaveLength(0);
});

it("其他标签更新后旧草稿不能覆盖或清除，读取后才允许保存", async () => {
  const fixture = extensionFixture(); await fixture.send("draft"); await fixture.send("draft", {}, 8);
  await fixture.send("saveDraft");
  expect((await fixture.send("saveDraft", {}, 8)).error).toContain("其他标签页更新");
  expect((await fixture.send("deleteDraft", {}, 8)).error).toContain("其他标签页更新");
  await fixture.send("draft", {}, 8); expect((await fixture.send("saveDraft", {}, 8)).error).toBeUndefined();
});

it("扫描阻断重复字段时不接受其他标签的新修订，也不覆盖其内容", async () => {
  const fixture = extensionFixture();
  await fixture.send("saveDraft"); await fixture.send("draft", {}, 8);
  fixture.snapshot.values[0]!.value = "其他标签的新名字";
  await fixture.send("saveDraft");
  fixture.snapshot.ambiguous = ["name:0"]; fixture.fields[0]!.unique = false;
  expect((await fixture.send("scan", {}, 8)).error).toBeUndefined();
  expect(Object.values(fixture.local)[0]).toMatchObject({ values: expect.arrayContaining([
    expect.objectContaining({ value: "其他标签的新名字", blocked: true }),
  ]) });
  expect((await fixture.send("saveDraft", {}, 8)).error).toContain("其他标签页更新");
});

it("自动快照观察重复时同步使来源历史失效，刷新不能重新认领其他经历", async () => {
  const fixture = extensionFixture(); await fixture.send("saveDraft");
  const history = [{ source: fixture.source, entries: [{ fingerprint: "name:0", unique: true, value: "名字" }] }];
  fixture.panels["panel:7"]!.history = history;
  Reflect.set(fixture.panels["panel:7"]!, "pages", [{ href: fixture.panels["panel:7"]!.href, history }]);
  fixture.snapshot.ambiguous = ["name:0"]; fixture.fields[0]!.unique = false;
  expect(await fixture.send("saveDraft", { automatic: true })).toMatchObject({ value: { blocked: ["姓名"] } });
  expect(fixture.panels["panel:7"]).toMatchObject({
    history: [{ source: fixture.source, entries: [{ fingerprint: "name:0", unique: false, value: "名字" }] }],
    pages: [{ history: [{ entries: [{ unique: false }] }] }],
  });
});

it("草稿写入失败时也先保存扫描返回的来源失效标记", async () => {
  const fixture = extensionFixture(); await fixture.send("saveDraft");
  fixture.panels["panel:7"]!.history = [{ source: fixture.source, entries: [{ fingerprint: "name:0", unique: true }] }];
  fixture.history.push({ source: fixture.source, entries: [{ fingerprint: "name:0", unique: false }] });
  fixture.snapshot.ambiguous = ["name:0"]; fixture.fields[0]!.unique = false;
  fixture.storage.set.mockRejectedValueOnce(new Error("quota"));
  expect((await fixture.send("scan")).error).toContain("本机存储失败");
  expect(fixture.panels["panel:7"]!.history).toEqual(fixture.history);
});

it("读取未关联岗位页面时，重复身份会阻断同页各岗位草稿但不跨页面", async () => {
  const first = extensionFixture(); await first.send("saveDraft");
  first.panels["panel:8"]!.link.id = 10; await first.send("saveDraft", {}, 8);
  first.panels["panel:8"]!.href += "?step=other";
  await first.send("draft", {}, 8); await first.send("saveDraft", {}, 8);
  const reopened = extensionFixture(first.local);
  Reflect.set(reopened.panels["panel:7"]!, "link", null);
  reopened.snapshot.ambiguous = ["name:0"]; reopened.fields[0]!.unique = false;
  expect(await reopened.send("draft")).toEqual({ value: null });
  const drafts = Object.entries(reopened.local) as [string, { values: { fingerprint: string; blocked?: boolean }[] }][];
  for (const [key, draft] of drafts) {
    expect(Boolean(draft.values.find(entry => entry.fingerprint === "name:0")?.blocked)).toBe(!key.includes("?step=other"));
  }
});

it("存储失败保留原草稿并明确报错", async () => {
  const fixture = extensionFixture(); await fixture.send("saveDraft");
  const before = structuredClone(fixture.local);
  fixture.storage.set.mockRejectedValueOnce(new Error("quota"));
  fixture.snapshot.values[0]!.value = "新值";
  expect((await fixture.send("saveDraft")).error).toContain("本机存储失败");
  expect(fixture.local).toEqual(before);
});

it("同页分步表单保留隐藏字段，明确清空的可见字段才移除", async () => {
  const fixture = extensionFixture(); await fixture.send("saveDraft");
  fixture.snapshot.values = []; fixture.snapshot.seen = ["answer:0"];
  expect(await fixture.send("saveDraft")).toMatchObject({ value: { count: 1 } });
  const stored = Object.values(fixture.local)[0] as { values: { label: string }[] };
  expect(stored.values.map(field => field.label)).toEqual(["姓名"]);
});

it("草稿按当前网页顺序恢复，全部填写后重新核对联动清空的值", async () => {
  const fixture = extensionFixture(); await fixture.send("saveDraft");
  const sendPage = fixture.sendPage.getMockImplementation()!;
  fixture.sendPage.mockImplementation(async (id, message) => {
    const result = await sendPage(id, message);
    if (message.action === "fill" && Reflect.get(message.entries![0]!, "id") === "answer") {
      fixture.snapshot.values = fixture.snapshot.values.filter(entry => entry.fingerprint !== "name:0");
    }
    return result;
  });
  expect(await fixture.send("restoreDraft")).toMatchObject({ value: { results: [
    { id: "name", reason: expect.stringContaining("恢复后") }, { id: "answer", reason: "" },
  ] } });
  expect(fixture.history.flatMap(batch => batch.entries).map(entry => Reflect.get(entry, "id"))).toEqual(["name", "answer"]);
  expect(Object.values(fixture.local)[0]).toMatchObject({ values: expect.arrayContaining([expect.objectContaining({ value: "名字" })]) });
});

it.each(["saveDraft", "restoreDraft", "scan"])("%s 发现重复身份后持久阻止旧草稿，主动保存唯一字段才解除", async action => {
  const first = extensionFixture(); await first.send("saveDraft");
  first.snapshot.values = []; first.snapshot.seen = []; first.snapshot.ambiguous = ["name:0"];
  first.fields[0]!.unique = false;
  await first.send(action);
  expect(Object.values(first.local)[0]).toMatchObject({ values: expect.arrayContaining([expect.objectContaining({ value: "名字", blocked: true })]) });
  const reopened = extensionFixture(first.local);
  await reopened.send("draft");
  expect(await reopened.send("restoreDraft")).toMatchObject({ value: { results: expect.arrayContaining([
    expect.objectContaining({ id: "name", reason: expect.stringContaining("唯一匹配") }),
  ]) } });
  expect(reopened.history.flatMap(batch => batch.entries).some(entry => Reflect.get(entry, "id") === "name")).toBe(false);
  expect((await reopened.send("saveDraft", { automatic: true })).error).toContain("核对");
  Reflect.deleteProperty(reopened.snapshot.values[0]!, "source");
  await reopened.send("saveDraft");
  const values = Reflect.get(Object.values(reopened.local)[0] as object, "values") as { fingerprint: string; source?: object; blocked?: boolean }[];
  expect(values.find(entry => entry.fingerprint === "name:0")?.blocked).toBeUndefined();
  expect(values.find(entry => entry.fingerprint === "name:0")?.source).toBeUndefined();
  expect((await reopened.send("restoreDraft")).error).toBeUndefined();
  expect(reopened.history.flatMap(batch => batch.entries).some(entry => Reflect.get(entry, "id") === "name")).toBe(true);
});

it("清理入口校验来源，等待已开始的写入完成后清除，不改变连接设置", async () => {
  const fixture = extensionFixture({ origin: "http://127.0.0.1:3714", mode: "side" });
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  fixture.storage.set.mockImplementationOnce(async values => { started.resolve(); await finish.promise; Object.assign(fixture.local, values); });
  const saving = fixture.send("saveDraft"); await started.promise;
  expect((await fixture.clear("https://jobs.test/options.html")).error).toContain("入口无效");
  const clearing = fixture.clear(); finish.resolve();
  expect((await saving).error).toBeUndefined(); expect(await clearing).toEqual({ value: true });
  expect(fixture.local).toEqual({ origin: "http://127.0.0.1:3714", mode: "side" });
});

type Answer = { id: string; revision: string; question: string; text: string; target: string };
it("回答按公司和岗位隔离，修改需要最新版本，重启后仍可用", async () => {
  const fixture = extensionFixture();
  for (const target of ["global", "company", "application"]) {
    expect((await fixture.send("saveAnswer", { target, question: target, text: "回答" })).error).toBeUndefined();
  }
  const list = (await fixture.send("answers")).value as Answer[];
  expect(list).toHaveLength(3);
  const next = extensionFixture(fixture.local);
  next.panels["panel:7"]!.link.id = 10;
  expect(((await next.send("answers")).value as Answer[]).map(a => a.target)).toEqual(["global", "company"]);
  expect((await next.send("useAnswer", { id: list[2]!.id })).error).toContain("不属于当前公司或岗位");
  next.panels["panel:7"]!.company = "公司乙";
  expect(((await next.send("answers")).value as Answer[]).map(a => a.target)).toEqual(["global"]);
  expect((await next.send("useAnswer", { id: list[0]!.id, revision: list[0]!.revision })).error).toBeUndefined();
  expect(next.history[0]!.source).toMatchObject({ kind: "answer", answer: list[0]!.id });
  expect((await fixture.send("saveAnswer", { ...list[0], text: "修改" })).error).toBeUndefined();
  expect((await next.send("useAnswer", { id: list[0]!.id, revision: list[0]!.revision })).error).toContain("回答已更新");
  expect((await next.send("saveAnswer", { ...list[0], text: "旧页面的修改" })).error).toContain("回答已更新");
  expect((await next.send("deleteAnswer", list[0]!)).error).toContain("回答已更新");
});

it("新增回答校验范围和长度，不能伪造简历来源类型绕过版本检查", async () => {
  const fixture = extensionFixture();
  for (const data of [{ question: "", text: "回答", target: "global" }, { question: "问题", text: "字".repeat(10001), target: "global" }]) {
    expect((await fixture.send("saveAnswer", data)).error).toBeTruthy();
  }
  const result = await fixture.send("fill", { source: { ...fixture.source, kind: "manual" }, entries: [] });
  expect(result.error).toBeUndefined();
  expect(fixture.history[0]!.source).toEqual(fixture.source);
});

it.each([
  ["https://www.zhipin.com/job_detail/abc123.html?_security_check=1&lid=xx#apply", "https://www.zhipin.com/job_detail/abc123.html"],
  ["https://www.liepin.com/a/123.shtml?ckId=aa&mscid=bb", "https://www.liepin.com/a/123.shtml"],
  ["https://www.liepin.com/job/123.shtml?dq=01", "https://www.liepin.com/job/123.shtml"],
  ["https://www.zhipin.com/web/geek/jobs?jobId=123", "https://www.zhipin.com/web/geek/jobs?jobId=123"],
  ["https://jobs.test/apply?jobId=123", "https://jobs.test/apply?jobId=123"],
])("职位链接去重保留职位身份：%s", (input, expected) => { expect(jobSourceUrl(input)).toBe(expected); });
