import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it.each([false, true])("填写未完成时切换助手须等待来源记录，初始侧栏：%s", async sidePanel => {
  const tabId = 7, origin = "http://127.0.0.1:3714", href = "https://jobs.test/apply";
  const extension = "https://extension.test/";
  const source = { resume: 1, version: 11, label: "V1", scope: JSON.stringify([origin, "workspace", "generation"]) };
  const filled = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  let history: { source: typeof source; entries: object[] }[] = [];
  type Sender = { id: string; url: string; tab?: { id: number }; frameId?: number };
  type Reply = { value?: { ticket: string }; error?: string };
  let receive!: (message: object, sender: Sender, reply: (value: Reply) => void) => void;
  let menu!: (info: object, tab: { id: number }) => Promise<{ ticket: string }>;
  const saved: Record<string, Record<string, unknown>> = { ["panel:" + tabId]: {
    ticket: "original", origin, href, documentId: "document", sidePanel,
    workspace: "workspace", generation: "generation", link: { id: 9 },
  } };
  const opened = vi.fn(), submitted = vi.fn();
  const event = { addListener: () => {} };
  const chrome = {
    storage: {
      session: {
        get: async (key: string | null) => structuredClone(key === null ? saved : { [key]: saved[key] }),
        set: async (data: typeof saved) => { Object.assign(saved, structuredClone(data)); },
      },
      local: { get: async () => ({ origin }) },
    },
    runtime: { id: "fixture", getURL: (file: string) => extension + file, onInstalled: event,
      onMessage: { addListener: (listener: typeof receive) => { receive = listener; } } },
    action: { onClicked: event, setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
    contextMenus: { onClicked: { addListener: (listener: typeof menu) => { menu = listener; } } },
    tabs: {
      onRemoved: event,
      query: async (query: { active?: boolean }) => query.active ? [{ id: tabId }] : [{ id: 20, url: origin + "/applications" }],
      sendMessage: async (_tabId: number, message: { action: string }) => {
        if (message.action === "fill") {
          started.resolve(); await filled.promise;
          history = [{ source, entries: [{ value: "本科" }] }];
          return { history, results: [{ reason: "" }] };
        }
        if (message.action === "scan") return { history };
        if (message.action === "open") opened();
        return true;
      },
    },
    scripting: { executeScript: async (request: { args?: unknown[] }) => {
      if (request.args?.length === 5) {
        submitted(request.args[4]);
        return [{ result: { id: 9, stage: "applied", submitted_at: "2026-12-03" } }];
      }
      return [{ result: href, documentId: "document" }];
    } },
  };
  runInNewContext(fs.readFileSync("chrome-extension/worker.js", "utf8"), { chrome, URL, crypto: { randomUUID } });
  const sender = (side: boolean, ticket: string): Sender => ({ id: "fixture",
    url: extension + "panel.html" + (side ? "?tabId=" + tabId : "") + "#" + ticket,
    ...(side ? {} : { tab: { id: tabId }, frameId: 1 }),
  });
  const send = (message: object, from: Sender) => new Promise<Reply>(resolve => receive(message, from, resolve));
  const pendingFill = send({ type: "panel", action: "fill", ticket: "original", source }, sender(sidePanel, "original"));
  await started.promise;
  const switching = sidePanel
    ? menu({ menuItemId: "open-resume-assistant" }, { id: tabId }).then(value => ({ value }))
    : send({ type: "side", tabId }, { id: "fixture", url: extension + "sidepanel.html" });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(opened).not.toHaveBeenCalled();
    filled.resolve();
    expect((await pendingFill).error).toBeUndefined();
    const next = await switching;
    expect(next.value?.ticket).toBeTruthy();
    expect(saved["panel:" + tabId]!.history).toEqual(history);
    const marked = await send({ type: "panel", action: "mark", ticket: next.value!.ticket,
      id: 9, updated: "original", resume: 1, version: 12 }, sender(!sidePanel, next.value!.ticket));
    expect(marked.error).toContain("与所选发布版不一致");
    expect(submitted).not.toHaveBeenCalled();
  } finally {
    filled.resolve(); await Promise.allSettled([pendingFill, switching]);
  }
});

function linkedPanels() {
  const origin = "http://127.0.0.1:3714", extension = "https://extension.test/";
  const source = { resume: 1, version: 11, label: "V1", scope: JSON.stringify([origin, "workspace", "generation"]) };
  type History = { source: typeof source; entries: object[] }[];
  type Panel = { ticket: string; origin: string; href: string; documentId: string; flow: string;
    workspace: string; generation: string; link: { id: number } | null; history: History; pages?: Panel[] };
  type Sender = { id: string; url: string; tab: { id: number }; frameId: number; documentId?: string };
  type Reply = { value?: unknown; error?: string };
  let receive!: (message: object, sender: Sender, reply: (value: Reply) => void) => void;
  let closed!: (tabId: number) => Promise<void>;
  const saved: Record<string, Panel> = Object.fromEntries([7, 8].map(id => ["panel:" + id, {
    ticket: String(id), origin, href: "https://jobs.test/apply/" + id, documentId: "document:" + id,
    flow: "flow:" + id, workspace: "workspace", generation: "generation", link: { id: 9 }, history: [],
  }]));
  const histories: Record<number, History> = { 7: [], 8: [] };
  const change = vi.fn(async (tabId: number, action: string): Promise<{ history?: History; error?: string }> => {
    histories[tabId] = action === "undo" ? [] : [{ source, entries: [{ value: "本科" }] }];
    return { history: histories[tabId] };
  });
  const submitted = vi.fn(async (id: number) => ({ id, stage: "applied", submitted_at: "2026-12-03" }));
  const save = vi.fn(async (data: typeof saved) => { Object.assign(saved, structuredClone(data)); });
  const event = { addListener: () => {} };
  const chrome = {
    storage: {
      session: {
        get: async (key: string | null) => structuredClone(key === null ? saved : { [key]: saved[key] }),
        set: save,
        remove: async (keys: string[]) => { for (const key of keys) delete saved[key]; },
      },
      local: { get: async () => ({ origin }) },
    },
    runtime: { id: "fixture", getURL: (file: string) => extension + file, onInstalled: event,
      onMessage: { addListener: (listener: typeof receive) => { receive = listener; } } },
    action: { onClicked: event }, contextMenus: { onClicked: event },
    tabs: {
      onRemoved: { addListener: (listener: typeof closed) => { closed = listener; } },
      create: vi.fn(async ({ url }: { url: string }) => ({ id: 21, url })),
      query: async () => [{ id: 20, url: origin + "/applications" }],
      sendMessage: async (tabId: number, message: { action: string }) => {
        if (["fill", "current", "undo"].includes(message.action)) return change(tabId, message.action);
        if (message.action === "scan") return { history: histories[tabId] };
        return true;
      },
    },
    scripting: { executeScript: async (request: { args: [string, number] }) => [{ result: await submitted(request.args[1]) }] },
  };
  runInNewContext(fs.readFileSync("chrome-extension/worker.js", "utf8"), { chrome, URL, crypto: { randomUUID } });
  const send = (tabId: number, message: object) => new Promise<Reply>(resolve => receive({ type: "panel", ticket: String(tabId), ...message },
    { id: "fixture", url: extension + "panel.html#" + tabId, tab: { id: tabId }, frameId: 1 }, resolve));
  const checkpoint = (tabId: number, history: History, sender: Partial<Sender> = {}, ticket = String(tabId)) => new Promise<Reply>(resolve =>
    receive({ type: "history", ticket, history }, { id: "fixture", url: saved["panel:" + tabId]!.href,
      tab: { id: tabId }, frameId: 0, documentId: "document:" + tabId, ...sender }, resolve));
  return { saved, histories, source, change, submitted, send, checkpoint, save, chrome, close: (tabId: number) => closed(tabId) };
}

it("打开投递准备页携带原工作区绑定，防止恢复后认领同号投递", async () => {
  const { chrome, saved, send } = linkedPanels();
  expect(await send(7, { action: "preparation" })).toEqual({ value: true });
  const url = new URL(chrome.tabs.create.mock.calls[0]![0].url);
  expect(url.pathname).toBe("/applications/9/prepare");
  expect(url.searchParams.get("mcpWorkspaceBinding")).toBe(saved["panel:7"]!.workspace);
});

it("待办操作只针对当前关联岗位，拒绝无关联或其他岗位", async () => {
  const { send, submitted, saved } = linkedPanels();
  expect((await send(7, { action: "createTask", applicationId: 10, title: "测试" })).error).toContain("岗位已变化");
  saved["panel:7"]!.link = null;
  expect((await send(7, { action: "createTask", applicationId: 9, title: "测试" })).error).toContain("岗位已变化");
  expect(submitted).not.toHaveBeenCalled();
});

it.each(["createTask", "toggleTask"])("待办 %s 经看板页面发送并携带工作区和数据世代约束", async action => {
  const { chrome, send } = linkedPanels();
  let written: { path: string; method: string; headers: Record<string, string>; body: string } | undefined;
  vi.spyOn(chrome.scripting, "executeScript").mockImplementation(async request => {
    const { func, args } = request as unknown as { func: (...args: unknown[]) => Promise<unknown>; args: unknown[] };
    const result = await runInNewContext("(" + func.toString() + ")(...args)", {
      args, location: { origin: "http://127.0.0.1:3714", pathname: "/applications" },
      fetch: async (path: string, options: Omit<NonNullable<typeof written>, "path">) => {
        written = { path, ...options };
        return Response.json(action === "createTask" ? { id: 2 } : { ok: true }, { headers: { "X-Resume-Life-Data-Generation": "generation" } });
      },
    });
    return [{ result }];
  });
  expect(await send(7, { action, applicationId: 9, id: 2, done: true, title: "跟进", due_time: "2026-12-05T02:00:00Z" })).toEqual({ value: true });
  expect(written!.path).toBe("/api/applications/9/preparation/tasks");
  expect(written!.method).toBe(action === "createTask" ? "POST" : "PATCH");
  expect(written!.headers).toMatchObject({ "X-Resume-Life-Workspace-Binding": "workspace", "X-Resume-Life-Data-Generation": "generation" });
  expect(JSON.parse(written!.body)).toEqual(action === "createTask" ? { title: "跟进", due_time: "2026-12-05T02:00:00Z" } : { id: 2, done: true });
});

it.each([401, 404, 409, 500])("待办写入保留服务端失败状态 %s", async status => {
  const { chrome, send } = linkedPanels();
  vi.spyOn(chrome.scripting, "executeScript").mockImplementation(async request => {
    const { func, args } = request as unknown as { func: (...args: unknown[]) => Promise<unknown>; args: unknown[] };
    return [{ result: await runInNewContext("(" + func.toString() + ")(...args)", {
      args, location: { origin: "http://127.0.0.1:3714", pathname: "/applications" },
      fetch: async () => Response.json({ error: "失败 " + status }, { status }),
    }) }];
  });
  expect(await send(7, { action: "createTask", applicationId: 9, title: "跟进" })).toEqual({ error: "失败 " + status });
});

it.each([
  { status: 401, generation: null, data: { error: "未登录或登录已过期，请重新登录" }, expected: { error: "未登录或登录已过期，请重新登录" } },
  { status: 500, generation: null, data: { error: "服务器内部错误，请稍后重试" }, expected: { error: "服务器内部错误，请稍后重试" } },
  { status: 409, generation: "generation", data: { issues: [{ id: "metric", kind: "unconfirmed_metric" }] }, expected: { value: { review: [{ id: "metric", kind: "unconfirmed_metric" }] } } },
  { status: 409, generation: "restored", data: { issues: [{ id: "metric", kind: "unconfirmed_metric" }] }, expected: { error: "看板数据已恢复，请重新核对发布版后下载" } },
  { status: 200, generation: "restored", data: {}, expected: { error: "看板数据已恢复，请重新核对发布版后下载" } },
])("下载响应保留 HTTP 错误并检查成功响应的数据代次：$status / $generation", async ({ status, generation, data, expected }) => {
  const { chrome, send } = linkedPanels();
  vi.spyOn(chrome.scripting, "executeScript").mockImplementation(async request => {
    const { func, args } = request as unknown as { func: (...args: unknown[]) => Promise<unknown>; args: unknown[] };
    const result = await runInNewContext("(" + func.toString() + ")(...args)", {
      args, location: { origin: "http://127.0.0.1:3714", pathname: "/applications" },
      fetch: async () => Response.json(data, { status, headers: generation ? { "X-Resume-Life-Data-Generation": generation } : {} }),
    });
    return [{ result }];
  });
  expect(await send(7, { action: "download", id: 1, version: 11, format: "pdf" })).toEqual(expected);
});

it.each([false, true])("切换看板再返回后，填写仍约束当前页及其他关联标签的投递版本，跨页 %s", async crossStep => {
  let origin = "http://127.0.0.1:3714";
  const original = origin, href = "https://jobs.test/job#apply", extension = "https://extension.test/";
  const source = { resume: 1, version: 11, label: "V1", scope: JSON.stringify([origin, "workspace", "generation"]) };
  type Panel = { origin: string; href: string; ticket: string; documentId: string; flow: string; workspace?: string; generation?: string;
    link?: { id: number } | null; history: object[]; pages?: object[] };
  const history = [{ source, entries: [{ value: "V1 name" }] }];
  const saved: Record<string, Panel> = { "panel:7": { origin, href, ticket: "old", documentId: "doc", flow: "flow",
    workspace: "workspace", generation: "generation", link: { id: 9 }, history: crossStep ? [] : history,
    pages: crossStep ? [{ href: "https://jobs.test/job#details", flow: "previous-flow", workspace: "workspace", generation: "generation", link: { id: 9 }, history }] : [] } };
  const event = { addListener: () => {} }, submitted = vi.fn();
  type Reply = { value?: unknown; error?: string };
  let receive!: (message: object, sender: object, reply: (value: Reply) => void) => void;
  const chrome = {
    storage: { session: {
      get: async (key: string | null) => structuredClone(key === null ? saved : { [key]: saved[key] }),
      set: async (data: typeof saved) => { Object.assign(saved, structuredClone(data)); },
    }, local: { get: async () => ({ origin }) } },
    runtime: { id: "fixture", getURL: (file: string) => extension + file, onInstalled: event, onMessage: { addListener: (listener: typeof receive) => { receive = listener; } } },
    action: { onClicked: event, setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
    contextMenus: { onClicked: event },
    tabs: { onRemoved: event, query: async () => [{ id: 20, url: origin + "/applications" }],
      sendMessage: async (id: number, message: { action: string }) => message.action === "scan" ? { history: saved["panel:" + id]!.history } : true },
    scripting: { executeScript: async (request: { args?: unknown[] }) => {
      if (request.args?.length === 5) { submitted(request.args[4]); return [{ result: { id: 9, stage: "applied", submitted_at: "2026-12-03" } }]; }
      return [{ result: href, documentId: "doc" }];
    } },
  };
  const open = runInNewContext(fs.readFileSync("chrome-extension/worker.js", "utf8") + "\nopenPanel;", {
    chrome, URL, crypto: { randomUUID }, fetch: async (url: string) => Response.json(url.endsWith("/api/resumes") ? [{ id: 1 }]
      : url.includes("?sourceUrl=") ? { application: { id: 9 } } : { id: 9 },
    { headers: { "X-Resume-Life-Workspace-Binding": "workspace", "X-Resume-Life-Data-Generation": "generation" } }),
  }) as (tabId: number) => Promise<unknown>;
  const send = (tabId: number, message: object) => new Promise<Reply>(resolve => receive({ type: "panel", ticket: saved["panel:" + tabId]!.ticket, ...message },
    { id: "fixture", url: extension + "panel.html#" + saved["panel:" + tabId]!.ticket, tab: { id: tabId }, frameId: 1 }, resolve));
  const mark = (id: number, version: number) => send(id, { action: "mark", id: 9, resume: 1, version, updated: "original" });
  expect((await mark(7, 12)).error).toContain("与所选发布版不一致");
  origin = "http://localhost:3714"; await open(7); await send(7, { action: "catalog" });
  expect((await mark(7, 11)).error).toContain("与当前看板不一致");
  // Another tab still on the original board must see provenance held by this tab.
  saved["panel:8"] = { origin: original, href, ticket: "other", documentId: "other", flow: "other", workspace: "workspace", generation: "generation", link: { id: 9 }, history: [] };
  origin = original;
  expect((await mark(8, 12)).error).toContain("与所选发布版不一致");
  await open(7); await send(7, { action: "catalog" });
  expect((await mark(7, 12)).error).toContain("与所选发布版不一致");
  expect(submitted).not.toHaveBeenCalled();
  expect(await mark(7, 11)).toEqual({ value: true });
});

it("关闭标签等待在途来源保存，避免清理后重新留下孤立记录", async () => {
  const { saved, source, change, send, checkpoint, save, close } = linkedPanels();
  const started = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const saving = Promise.withResolvers<void>(), stored = Promise.withResolvers<void>();
  change.mockImplementation(async () => { started.resolve(); await disconnected.promise; throw new Error("tab closed"); });
  const persist = save.getMockImplementation()!;
  save.mockImplementation(async data => { saving.resolve(); await stored.promise; await persist(data); });
  const filling = send(7, { action: "fill", source });
  await started.promise;
  const pendingSave = checkpoint(7, [{ source, entries: [{ before: "", pending: true }] }]);
  await saving.promise;
  const closing = close(7);
  disconnected.resolve(); stored.resolve();
  await Promise.all([filling, pendingSave, closing]);
  expect(saved).not.toHaveProperty("panel:7");
});

it("网页断连时仍等待进行中的来源保存，再允许其他标签确认", async () => {
  const { source, change, submitted, send, checkpoint, save } = linkedPanels();
  const started = Promise.withResolvers<void>(), disconnected = Promise.withResolvers<void>();
  const saving = Promise.withResolvers<void>(), stored = Promise.withResolvers<void>();
  change.mockImplementation(async () => { started.resolve(); await disconnected.promise; throw new Error("document unloaded"); });
  const persist = save.getMockImplementation()!;
  save.mockImplementation(async data => { saving.resolve(); await stored.promise; await persist(data); });
  const filling = send(7, { action: "fill", source });
  await started.promise;
  const pendingSave = checkpoint(7, [{ source, entries: [{ before: "", pending: true }] }]);
  await saving.promise;
  disconnected.resolve();
  const marking = send(8, { action: "mark", id: 9, resume: 1, version: 12, updated: "original" });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(submitted).not.toHaveBeenCalled();
    stored.resolve();
    expect(await pendingSave).toEqual({ value: true });
    expect((await filling).error).toBe("document unloaded");
    expect((await marking).error).toContain("与所选发布版不一致");
  } finally { stored.resolve(); disconnected.resolve(); await Promise.allSettled([filling, pendingSave, marking]); }
});

it.each(["fill", "current"])("%s 中断前保存来源，其他标签仍不能确认不同版本", async action => {
  const { saved, source, change, submitted, send, checkpoint } = linkedPanels();
  const started = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
  change.mockImplementation(async () => { started.resolve(); await finished.promise; throw new Error("document unloaded"); });
  const filling = send(7, { action, source });
  await started.promise;
  try {
    const history = [{ source, entries: [{ label: "姓名", before: "", pending: true }] }];
    for (const sender of [{ documentId: "other" }, { frameId: 1 }, { tab: { id: 8 } }]) {
      expect((await checkpoint(7, history, sender)).error).toBeTruthy();
    }
    expect((await checkpoint(7, history, {}, "old-ticket")).error).toBeTruthy();
    expect(saved["panel:7"]!.history).toEqual([]);
    expect(await checkpoint(7, history)).toEqual({ value: true });
    expect(saved["panel:7"]!.history).toEqual(history);
    finished.resolve();
    expect((await filling).error).toBe("document unloaded");
    expect((await checkpoint(7, [])).error).toBeTruthy();
    expect((await send(8, { action: "mark", id: 9, resume: 1, version: 12, updated: "original" })).error)
      .toContain("与所选发布版不一致");
    expect(submitted).not.toHaveBeenCalled();
    expect(saved["panel:7"]!.history).toEqual(history);
  } finally { finished.resolve(); await filling; }
});

it.each([
  { action: "fill", relation: "同一投递", waits: true, conflict: true },
  { action: "current", relation: "未关联页面的同一流程", waits: true, conflict: true },
  { action: "fill", relation: "历史页面关联的流程", waits: true, conflict: true },
  { action: "undo", relation: "同一投递", waits: true, conflict: false },
  { action: "fill", relation: "不同投递", waits: false, conflict: false },
  { action: "fill", relation: "不同工作区", waits: false, conflict: false },
  { action: "fill", relation: "跨工作区同一流程", waits: true, conflict: true },
  { action: "fill", relation: "不同数据代次", waits: false, conflict: false },
  { action: "fill", relation: "填写失败", waits: true, conflict: false },
])("跨标签页 $action 与确认协调：$relation", async ({ action, relation, waits, conflict }) => {
  const { saved, histories, source, change, submitted, send } = linkedPanels();
  const first = saved["panel:7"]!, second = saved["panel:8"]!;
  if (relation === "未关联页面的同一流程") { first.link = null; second.flow = first.flow; }
  if (relation === "历史页面关联的流程") {
    second.pages = [{ ...first, href: "https://jobs.test/previous" }]; first.link = null;
  }
  if (relation === "不同投递") second.link = { id: 10 };
  if (relation === "不同工作区") second.workspace = "other";
  if (relation === "跨工作区同一流程") { second.workspace = "other"; second.flow = first.flow; }
  if (relation === "不同数据代次") second.generation = "other";
  if (action === "undo") first.history = histories[7] = [{ source, entries: [{ value: "本科" }] }];
  const started = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
  const apply = change.getMockImplementation()!;
  change.mockImplementation(async (tabId, action) => {
    started.resolve(); await finished.promise;
    return relation === "填写失败" ? { error: "网页已切换" } : apply(tabId, action);
  });
  const pendingChange = send(7, { action, source });
  await started.promise;
  const pendingMark = send(8, { action: "mark", id: second.link!.id, resume: 1, version: 12, updated: "original" });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(submitted).toHaveBeenCalledTimes(waits ? 0 : 1);
    finished.resolve();
    const changed = await pendingChange;
    expect(changed.error).toBe(relation === "填写失败" ? "网页已切换" : undefined);
    const marked = await pendingMark;
    if (conflict) {
      expect(marked.error).toContain(relation === "跨工作区同一流程" ? "与当前看板不一致" : "与所选发布版不一致");
      expect(submitted).not.toHaveBeenCalled();
    } else {
      expect(marked).toEqual({ value: true });
      expect(submitted).toHaveBeenCalledTimes(1);
    }
    expect(saved["panel:7"]!.history).toEqual(histories[7]);
  } finally {
    finished.resolve(); await Promise.allSettled([pendingChange, pendingMark]);
  }
});

it("跨标签页确认保存期间，后续填写等待确认结束", async () => {
  const { source, change, submitted, send } = linkedPanels();
  const started = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
  const submit = submitted.getMockImplementation()!;
  submitted.mockImplementation(async id => { started.resolve(); await finished.promise; return submit(id); });
  const pendingMark = send(8, { action: "mark", id: 9, resume: 1, version: 11, updated: "original" });
  await started.promise;
  const pendingFill = send(7, { action: "fill", source });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(change).not.toHaveBeenCalled();
    finished.resolve();
    expect(await pendingMark).toEqual({ value: true });
    expect((await pendingFill).error).toBeUndefined();
    expect(change).toHaveBeenCalledTimes(1);
  } finally {
    finished.resolve(); await Promise.allSettled([pendingMark, pendingFill]);
  }
});
