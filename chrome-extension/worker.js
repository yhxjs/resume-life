const session = chrome.storage.session;
const boardOrigin = async () => (await chrome.storage.local.get({ origin: "http://127.0.0.1:3714" })).origin;
const read = async key => (await session.get(key))[key];
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const workspaceHeader = "X-Resume-Life-Workspace-Binding";
const generationHeader = "X-Resume-Life-Data-Generation";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "save-jd", title: "保存 JD", contexts: ["selection"], documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
    chrome.contextMenus.create({
      id: "open-resume-assistant", title: "唤醒简历助手", contexts: ["page"], documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
  });
});

// Runs in the recruitment document, including the frame in which the menu opened.
function selectedJob() {
  let jd = window.getSelection()?.toString() || "";
  const input = document.activeElement;
  if (input instanceof HTMLTextAreaElement || (input instanceof HTMLInputElement && ["text", "search"].includes(input.type))) {
    if (input.selectionEnd > input.selectionStart) jd = input.value.slice(input.selectionStart, input.selectionEnd);
  }
  const jobs = [];
  function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    if ([node["@type"]].flat().includes("JobPosting")) jobs.push(node);
    if (node["@graph"]) visit(node["@graph"]);
  }
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { visit(JSON.parse(script.textContent)); } catch { /* Some sites mix invalid and valid metadata. */ }
  }
  const job = jobs.length === 1 ? jobs[0] : jobs.find(item => item.url === location.href);
  function text(selector) {
    const el = document.querySelector(selector);
    return (el?.getAttribute("content") || el?.textContent || "").trim();
  }
  const company = job?.hiringOrganization?.name || text('[itemprop="hiringOrganization"] [itemprop="name"], .job-company-info .company-name, .tCompany_center .cname a');
  const role = job?.title || text('[itemtype$="JobPosting"] [itemprop="title"], .job-primary .name h1, .job-banner h1, .tCompany_center .cn h1, [data-testid="job-title"]');
  return { jd, company: typeof company === "string" ? company.slice(0, 200) : "", role: typeof role === "string" ? role.slice(0, 200) : "" };
}

async function saveSelection(info, tab) {
  const source = info.pageUrl || tab.url;
  if (!/^https?:\/\//.test(source)) throw new Error("请在网页中选择职位描述");
  let job = {};
  try {
    const [selection] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [info.frameId ?? 0] }, func: selectedJob });
    job = selection.result;
  } catch { /* The context menu still supplies selected text in a cross-origin frame. */ }
  const jd = job.jd?.trim() ? job.jd : info.selectionText;
  if (!jd?.trim()) throw new Error("没有选中职位描述");
  const origin = await boardOrigin();
  const capture = crypto.randomUUID();
  const board = await chrome.tabs.create({ url: "about:blank" });
  await session.set({ ["clip:" + board.id]: { capture, origin, tabId: tab.id, source, jd, company: job.company || "", role: job.role || "" } });
  await chrome.tabs.update(board.id, { url: origin + "/applications?jdCapture=" + capture });
}

async function showError(tabId, error) {
  if (!tabId) return;
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#963c2b" });
  await chrome.action.setBadgeText({ tabId, text: "!" });
  await chrome.action.setTitle({ tabId, title: error.message || "无法打开求职助手" });
}

async function openPanel(tabId, link) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["form.js"] });
  const ticket = crypto.randomUUID();
  const origin = await boardOrigin();
  const old = await read("panel:" + tabId);
  const [{ result: href, documentId }] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.href });
  if (link && href !== link.href) throw new Error("原标签页已切换职位，请在目标网页点插件重新打开");
  const panel = { ticket, origin, href, documentId, link: link ?? (old?.href === href && old.origin === origin ? old.link : null) };
  await session.set({ ["panel:" + tabId]: panel });
  const opened = await chrome.tabs.sendMessage(tabId, { channel: "resume-life:form", action: "open", ticket, href }, { documentId });
  if (opened?.error) throw new Error(opened.error);
  await chrome.action.setBadgeText({ tabId, text: "" });
  await chrome.action.setTitle({ tabId, title: "打开简历浮窗" });
}

chrome.action.onClicked.addListener(tab => openPanel(tab.id).catch(error => showError(tab.id, error)));
function onContextMenuClick(info, tab) {
  if (info.menuItemId === "save-jd") return saveSelection(info, tab).catch(error => showError(tab.id, error));
  if (info.menuItemId === "open-resume-assistant") return openPanel(tab.id).catch(error => showError(tab.id, error));
}
chrome.contextMenus.onClicked.addListener(onContextMenuClick);
chrome.tabs.onRemoved.addListener(id => session.remove(["clip:" + id, "panel:" + id]));

async function boardMessage(m, sender) {
  const boardId = sender.tab?.id;
  const clip = await read("clip:" + boardId);
  const current = new URL(sender.url);
  if (sender.frameId !== 0 || !clip || current.origin !== clip.origin || current.pathname !== "/applications" ||
      current.searchParams.get("jdCapture") !== clip.capture || m.capture !== clip.capture || clip.origin !== await boardOrigin()) {
    throw new Error("此采集已过期，请在职位页重新选择 JD");
  }
  if (!m.workspace || (clip.workspace && m.workspace !== clip.workspace)) throw new Error("工作区已切换，请重新采集职位");
  if (m.action === "read") {
    if (!clip.workspace) await session.set({ ["clip:" + boardId]: { ...clip, workspace: m.workspace } });
    return { jd: clip.jd, company: clip.company, role: clip.role, source_url: clip.source };
  }
  if (m.action === "return" && positiveId(m.applicationId)) {
    await openPanel(clip.tabId, { id: m.applicationId, workspace: m.workspace, href: clip.source, boardId });
    const tab = await chrome.tabs.update(clip.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return true;
  }
  throw new Error("采集操作无效");
}

async function boardGet(origin, path, workspace) {
  const headers = workspace ? { [workspaceHeader]: workspace } : {};
  const response = await fetch(origin + path, { credentials: "include", cache: "no-store", headers, redirect: "error" });
  if (response.status === 401) throw new Error("请先登录本机看板，再重新读取");
  if (!response.ok) throw Object.assign(new Error((await response.json()).error || "读取看板失败"), { status: response.status });
  return { data: await response.json(), workspace: response.headers.get(workspaceHeader), generation: response.headers.get(generationHeader) };
}
function brief(app) {
  return app && { id: app.id, company: app.company, role: app.role, stage: app.stage, updated_at: app.updated_at,
    submitted_at: app.submitted_at, resume_id: app.resume_id, resume_version_id: app.resume_version_id };
}

// Use a first-party board document for the mutation so the normal origin, cookie
// and workspace checks are identical to a manual board edit.
async function boardTab(origin, preferred) {
  const tabs = await chrome.tabs.query({ url: new URL(origin).protocol + "//" + new URL(origin).hostname + "/applications*" });
  const matches = tabs.filter(tab => tab.url && new URL(tab.url).origin === origin && new URL(tab.url).pathname === "/applications");
  const existing = matches.find(tab => tab.id === preferred) ?? matches[0];
  if (existing) return existing.id;
  const tab = await chrome.tabs.create({ url: origin + "/applications", active: false });
  await new Promise((resolve, reject) => {
    function done(error) {
      chrome.tabs.onUpdated.removeListener(changed); clearTimeout(timer);
      if (error) reject(error); else resolve();
    }
    function changed(id, info) { if (id === tab.id && info.status === "complete") done(); }
    const timer = setTimeout(() => done(new Error("看板加载超时，请重试")), 15000);
    chrome.tabs.onUpdated.addListener(changed);
    chrome.tabs.get(tab.id).then(t => { if (t.status === "complete") done(); }, done);
  });
  return tab.id;
}

async function panelMessage(m, sender) {
  const tabId = sender.tab?.id;
  const panel = await read("panel:" + tabId);
  if (!panel || sender.frameId === 0 || sender.url?.split("#")[0] !== chrome.runtime.getURL("panel.html") ||
      m.ticket !== panel.ticket || panel.origin !== await boardOrigin()) throw new Error("请从工具栏重新打开简历浮窗");
  const { origin, link, documentId } = panel;
  const sendToPage = async (action, payload) => {
    const result = await chrome.tabs.sendMessage(tabId,
      { channel: "resume-life:form", ticket: panel.ticket, action, ...payload }, { documentId });
    if (result?.error) throw new Error(result.error);
    return result;
  };
  await sendToPage("check");
  if (m.action === "login") { await chrome.tabs.create({ url: origin + "/applications" }); return true; }
  if (m.action === "catalog") {
    const result = await boardGet(origin, "/api/resumes", link?.workspace || panel.workspace);
    if (!result.workspace || !result.generation) throw new Error("请更新并重新打开本机看板");
    const match = link || (await boardGet(origin, "/api/applications?sourceUrl=" + encodeURIComponent(panel.href), result.workspace)).data.application;
    let app = null;
    if (match) {
      try { app = (await boardGet(origin, "/api/applications/" + match.id, result.workspace)).data; }
      catch (error) { if (error.status !== 404) throw error; }
    }
    const bound = app ? { ...link, id: app.id, workspace: result.workspace, href: panel.href } : null;
    if ((await read("panel:" + tabId))?.ticket !== m.ticket) throw new Error("浮窗已重新打开");
    await session.set({ ["panel:" + tabId]: { ...panel, link: bound, workspace: result.workspace, generation: result.generation } });
    return { resumes: result.data.filter(r => positiveId(r.id)), app: brief(app) };
  }
  if (m.action === "scan") return sendToPage("scan");
  if (m.action === "openFrame") {
    const { frames } = await sendToPage("scan");
    if (!frames.includes(m.url)) throw new Error("申请页地址已变化，请重新识别");
    const tab = await chrome.tabs.create({ url: "about:blank" });
    if (link) await session.set({ ["panel:" + tab.id]: { origin, href: m.url, link: { ...link, href: m.url } } });
    await chrome.tabs.update(tab.id, { url: m.url });
    return true;
  }
  if (!panel.workspace) throw new Error("请先读取看板简历");
  if (m.action === "resume" && positiveId(m.id) && (m.version === null || positiveId(m.version))) {
    return (await boardGet(origin, "/api/resumes/" + m.id + "?format=autofill" + (m.version ? "&version=" + m.version : ""), panel.workspace)).data;
  }
  if (m.action === "fill") return sendToPage("fill", { entries: m.entries });
  if (m.action === "current") return sendToPage("current", { value: m.value });
  if (m.action === "mark" && link && positiveId(m.resume) && positiveId(m.version) && m.id === link.id) {
    const boardId = await boardTab(origin, link.boardId);
    const [result] = await chrome.scripting.executeScript({ target: { tabId: boardId }, args: [origin, link.id, panel.workspace,
      panel.generation, { confirm_submission: m.updated, resume_id: m.resume, resume_version_id: m.version }],
      func: async (origin, id, workspace, generation, body) => {
        if (location.origin !== origin || location.pathname !== "/applications") return { error: "请先登录看板" };
        try {
          const res = await fetch("/api/applications/" + id, { method: "PATCH", credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Resume-Life-Workspace-Binding": workspace, "X-Resume-Life-Data-Generation": generation },
            body: JSON.stringify(body) });
          const app = await res.json();
          return res.ok ? { id: app.id, stage: app.stage, submitted_at: app.submitted_at } : { error: app.error };
        } catch { return { error: "保存结果待核对，请重新读取看板" }; }
      } });
    if (result.result?.id !== link.id || result.result.stage !== "applied" || !result.result.submitted_at) throw new Error(result.result?.error || "请重新核对保存状态");
    return true;
  }
  throw new Error("操作无效，请重新打开浮窗");
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !["panel", "board"].includes(message?.type)) return;
  const operation = message.type === "board" ? boardMessage(message, sender) : panelMessage(message, sender);
  operation.then(value => respond({ value }), error => respond({ error: error.message || "操作失败，请重试" }));
  return true;
});
