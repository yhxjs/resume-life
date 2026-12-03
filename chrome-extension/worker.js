const session = chrome.storage.session;
const boardOrigin = async () => (await chrome.storage.local.get({ origin: "http://127.0.0.1:3714" })).origin;
const read = async key => (await session.get(key))[key];
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const workspaceHeader = "X-Resume-Life-Workspace-Binding";
const generationHeader = "X-Resume-Life-Data-Generation";
const historyWriters = new Map();

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get({ mode: "floating" }).then(({ mode }) => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: mode === "side" }));
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "save-jd", title: "保存 JD", contexts: ["selection"], documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
    chrome.contextMenus.create({
      id: "open-resume-assistant", title: "唤醒简历助手", contexts: ["page"], documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
    chrome.contextMenus.create({
      id: "save-job", title: "保存当前职位", contexts: ["page"], documentUrlPatterns: ["http://*/*", "https://*/*"],
    });
  });
});

// Runs in the recruitment document, including the frame in which the menu opened.
function selectedJob(fullPage = false) {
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
  if (fullPage) {
    // Parse metadata in an inert document; never insert employer HTML into the page.
    const description = typeof job?.description === "string" ? new DOMParser().parseFromString(job.description, "text/html") : null;
    if (description) {
      description.querySelectorAll("script,style").forEach(node => node.remove());
      description.querySelectorAll("br,p,div,li,h1,h2,h3").forEach(node => node.append("\n"));
    }
    jd = description?.body.textContent?.trim() || text('[itemprop="description"], .job-sec-text, .job-detail .text, .bmsg.job_msg, [data-testid="job-description"], #job-description');
  }
  const salary = job?.baseSalary, amount = salary?.value;
  const salaryAmount = typeof amount === "number" ? String(amount) : typeof amount?.value === "number" ? String(amount.value)
    : [amount?.minValue, amount?.maxValue].filter(value => typeof value === "number").join("–");
  const salary_range = salaryAmount && salaryAmount + (amount?.unitText ? " / " + String(amount.unitText) : "");
  const address = [job?.jobLocation].flat()[0]?.address;
  const locationText = typeof address === "string" ? address : [address?.addressRegion, address?.addressLocality, address?.streetAddress].filter(value => typeof value === "string").join(" ");
  return { jd, company: typeof company === "string" ? company.slice(0, 200) : "", role: typeof role === "string" ? role.slice(0, 200) : "",
    salary_range: (salary_range ? [salary?.currency, salary_range].filter(Boolean).join(" ") : text('.job-banner .salary, [itemprop="baseSalary"], .salary')).slice(0, 100),
    location: (locationText || text('[itemprop="jobLocation"], .job-area, [data-testid="job-location"]')).slice(0, 200) };
}

async function saveSelection(info, tab, fullPage = false) {
  const source = info.pageUrl || tab.url;
  if (!/^https?:\/\//.test(source)) throw new Error("请在网页中选择职位描述");
  let job = {};
  try {
    const [selection] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [info.frameId ?? 0] }, func: selectedJob, args: [fullPage] });
    job = selection?.result || {};
  } catch {
    if (fullPage || !info.selectionText?.trim()) throw new Error("无法读取当前网页，请刷新页面后重试，或选中职位正文后右键「保存 JD」。");
    // The context menu still supplies selected text in a cross-origin frame.
  }
  const jd = job.jd?.trim() ? job.jd : fullPage ? "" : info.selectionText;
  if (!jd?.trim()) throw new Error(fullPage ? "未找到明确的职位正文，请打开职位详情页，或选中职位描述后右键「保存 JD」。" : "没有选中职位描述，请选中文字后右键「保存 JD」。");
  const origin = await boardOrigin();
  const capture = crypto.randomUUID();
  const board = await chrome.tabs.create({ url: "about:blank" });
  await session.set({ ["clip:" + board.id]: { capture, origin, tabId: tab.id, source, jd, company: job.company || "", role: job.role || "", salary_range: job.salary_range || "", location: job.location || "" } });
  await chrome.tabs.update(board.id, { url: origin + "/applications?jdCapture=" + capture });
  await setPageError(tab.id);
}

function renderPageError(message) {
  document.querySelector("[data-resume-life-error]")?.remove();
  if (!message) return;
  const host = document.createElement("div"); host.setAttribute("data-resume-life-error", "");
  host.style.cssText = "all:initial!important;position:fixed!important;display:block!important;top:16px!important;left:50%!important;transform:translateX(-50%)!important;width:min(460px,calc(100vw - 32px))!important;z-index:2147483647!important";
  const shadow = host.attachShadow({ mode: "open" }), sheet = new CSSStyleSheet();
  sheet.replaceSync(":host{color-scheme:light}section{font:14px/1.5 system-ui,sans-serif;color:#7e3225;background:#fff0eb;border:1px solid #d8a799;border-radius:8px;padding:14px;box-shadow:0 4px 20px #18291f30;max-height:calc(100vh - 64px);overflow:auto;overflow-wrap:anywhere}p{margin:8px 0}button{font:inherit;cursor:pointer;color:#7e3225;background:white;border:1px solid #b8897b;border-radius:4px;padding:4px 10px}button:focus-visible{outline:2px solid #2778a1;outline-offset:2px}");
  shadow.adoptedStyleSheets = [sheet];
  const box = document.createElement("section"), title = document.createElement("strong"), text = document.createElement("p"), close = document.createElement("button");
  box.setAttribute("role", "alert"); title.textContent = "简历助手：操作失败"; text.textContent = message;
  close.textContent = "关闭提示"; close.onclick = () => host.remove();
  box.append(title, text, close); shadow.append(box); document.documentElement.append(host);
}

async function setPageError(tabId, error) {
  if (!tabId) return;
  const message = error ? error.message || "操作失败，请刷新网页后重试。" : "";
  await Promise.allSettled([
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#963c2b" }),
    chrome.action.setBadgeText({ tabId, text: message ? "!" : "" }),
    chrome.action.setTitle({ tabId, title: message || "打开简历浮窗" }),
  ]);
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: renderPageError, args: [message] });
  } catch {
    // Restricted pages cannot host the notice; keep the error visible in an extension page.
    if (message) await chrome.tabs.create({ url: chrome.runtime.getURL("error.html") + "?message=" + encodeURIComponent(message) });
  }
}

function openPanel(tabId, link, sidePanel = false) {
  return queuePanelOperation(tabId, () => openPanelCore(tabId, link, sidePanel));
}

async function openPanelCore(tabId, link, sidePanel) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["form.js"] });
  const ticket = crypto.randomUUID();
  const origin = await boardOrigin();
  const old = await read("panel:" + tabId);
  const [{ result: href, documentId }] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.href });
  if (link && href !== link.href) throw new Error("原标签页已切换职位，请在目标网页点插件重新打开");
  const pages = (old?.pages || []).map(page => ({ origin: old.origin, ...page }));
  const savedPage = old?.href === href ? old : pages.find(page => page.href === href);
  const retained = savedPage?.origin === origin ? savedPage : pages.find(page => page.href === href && page.origin === origin) || {};
  const previous = old && (old.href !== href || old.origin !== origin) ? old : null;
  const { origin: previousOrigin, href: previousHref, history, preferences, workspace, generation, flow, link: previousLink } = previous || {};
  const panel = { ...retained, ticket, origin, href, documentId, sidePanel, flow: savedPage?.flow || ticket, link: link ?? retained.link ?? null,
    // Filled values and their flow belong to the webpage, even across board switches.
    history: savedPage?.history,
    pages: previous ? [...pages.filter(page => !(page.href === href && page.origin === origin) && !(page.href === previous.href && page.origin === previous.origin)),
      { origin: previousOrigin, href: previousHref, history, preferences, workspace, generation, flow, link: previousLink }] : pages,
    continuation: previous && previous.origin === origin ? { href: previous.href, link: previous.link, workspace: previous.workspace, generation: previous.generation,
      flow: previous.flow, preferences: retained.preferences || { resume: previous.preferences?.resume, version: previous.preferences?.version } } : retained.continuation };
  await session.set({ ["panel:" + tabId]: panel });
  const opened = await chrome.tabs.sendMessage(tabId, { channel: "resume-life:form", action: "open", ticket, href, history: panel.history, sidePanel }, { documentId });
  if (opened?.error) throw new Error(opened.error);
  await setPageError(tabId);
  return { ticket, href };
}

chrome.action.onClicked.addListener(tab => chrome.storage.local.get({ mode: "floating" }).then(({ mode }) => {
  if (mode !== "side") return openPanel(tab.id);
}).catch(error => setPageError(tab.id, error)));
function onContextMenuClick(info, tab) {
  if (info.menuItemId === "save-jd") return saveSelection(info, tab).catch(error => setPageError(tab.id, error));
  if (info.menuItemId === "save-job") return saveSelection(info, tab, true).catch(error => setPageError(tab.id, error));
  if (info.menuItemId === "open-resume-assistant") return openPanel(tab.id).catch(error => setPageError(tab.id, error));
}
chrome.contextMenus.onClicked.addListener(onContextMenuClick);
chrome.tabs.onRemoved.addListener(id => queuePanelOperation(id, () => session.remove(["clip:" + id, "panel:" + id])));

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
    return { jd: clip.jd, company: clip.company, role: clip.role, salary_range: clip.salary_range, location: clip.location, source_url: clip.source };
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

function relatedPages(panel, tabId, saved) {
  const pages = [...(panel.pages || []).map(page => ({ origin: panel.origin, ...page })), ...Object.entries(saved)
    .filter(([key]) => key.startsWith("panel:") && key !== "panel:" + tabId)
    .flatMap(([, value]) => [value, ...(value.pages || []).map(page => ({ origin: value.origin, ...page }))])];
  // Follow both explicit continuations and application links, including archived
  // board contexts that bridge a flow to its original application's other pages.
  const related = new Set([panel]);
  for (const current of related) for (const page of pages) {
    if ((current.flow && page.flow === current.flow) || (current.link && page.origin === current.origin &&
        page.workspace === current.workspace && page.generation === current.generation && page.link?.id === current.link.id)) related.add(page);
  }
  related.delete(panel);
  return [...related];
}

async function previousSources(panel, tabId) {
  return relatedPages(panel, tabId, await session.get(null))
    .flatMap(page => (page.history || []).map(batch => batch.source)).filter(Boolean);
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
  const sideTab = Number(new URL(sender.url).searchParams.get("tabId"));
  const tabId = sender.tab?.id ?? sideTab;
  const panel = await read("panel:" + tabId);
  const panelUrl = new URL(sender.url);
  if (!panel || (panel.sidePanel ? sideTab !== tabId : sender.frameId === 0 || !sender.tab) ||
      panelUrl.origin + panelUrl.pathname !== chrome.runtime.getURL("panel.html") ||
      m.ticket !== panel.ticket || panel.origin !== await boardOrigin()) throw new Error("请从工具栏重新打开简历浮窗");
  if (panel.sidePanel) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active?.id !== tabId) throw new Error("侧栏仍绑定上一网页，请点击「连接当前网页」或切回原标签");
  }
  const { origin, link, documentId } = panel;
  const update = async changes => {
    const current = await read("panel:" + tabId);
    if (current?.ticket !== m.ticket) throw new Error("助手已重新打开");
    // Board contexts share one physical page; undo must clear every saved copy.
    const pages = changes.history ? (current.pages || []).map(page => page.href === current.href ? { ...page, history: changes.history } : page) : current.pages;
    await session.set({ ["panel:" + tabId]: { ...current, ...changes, pages } });
  };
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
    if (panel.generation && result.generation !== panel.generation) throw new Error("看板数据已恢复，请关闭此职位标签后重新打开，重新核对简历版本");
    const match = link || (await boardGet(origin, "/api/applications?sourceUrl=" + encodeURIComponent(panel.href), result.workspace)).data.application;
    let app = null;
    if (match) {
      try { app = (await boardGet(origin, "/api/applications/" + match.id, result.workspace)).data; }
      catch (error) { if (error.status !== 404) throw error; }
    }
    const bound = app ? { ...link, id: app.id, workspace: result.workspace, href: panel.href } : null;
    if ((await read("panel:" + tabId))?.ticket !== m.ticket) throw new Error("浮窗已重新打开");
    await update({ link: bound, workspace: result.workspace, generation: result.generation });
    return { resumes: result.data.filter(r => positiveId(r.id)), app: brief(app), preferences: panel.preferences, tabId, href: panel.href,
      sourceScope: JSON.stringify([origin, result.workspace, result.generation]),
      previousSources: await previousSources({ ...panel, link: bound, workspace: result.workspace, generation: result.generation }, tabId),
      continuation: panel.continuation && panel.continuation.workspace === result.workspace && panel.continuation.generation === result.generation ? panel.continuation.href : null };
  }
  if (m.action === "scan") {
    const result = await sendToPage("scan"); await update({ history: result.history });
    return { ...result, previousSources: await previousSources(panel, tabId) };
  }
  if (m.action === "continue" && panel.continuation && panel.workspace === panel.continuation.workspace && panel.generation === panel.continuation.generation) {
    const previous = panel.continuation;
    if (link && link.id !== previous.link?.id) throw new Error("本页已关联其他职位，不能继续上次申请");
    await update({ continuation: null, link: previous.link ? { ...previous.link, href: panel.href } : null,
      flow: previous.flow, preferences: previous.preferences });
    return true;
  }
  if (m.action === "capture") { await saveSelection({ pageUrl: panel.href }, { id: tabId, url: panel.href }, true); return true; }
  if (m.action === "preferences") { await update({ preferences: m.state }); return true; }
  if (m.action === "openFrame") {
    const { frames } = await sendToPage("scan");
    if (!frames.includes(m.url)) throw new Error("申请页地址已变化，请重新识别");
    const tab = await chrome.tabs.create({ url: "about:blank" });
    if (link) await session.set({ ["panel:" + tab.id]: { origin, href: m.url, link: { ...link, href: m.url },
      preferences: { resume: panel.preferences?.resume, version: panel.preferences?.version }, workspace: panel.workspace, generation: panel.generation } });
    await chrome.tabs.update(tab.id, { url: m.url });
    return true;
  }
  if (!panel.workspace) throw new Error("请先读取看板简历");
  const sourceScope = JSON.stringify([origin, panel.workspace, panel.generation]);
  if (m.action === "preparation" && link) {
    const url = new URL("/applications/" + link.id + "/prepare", origin);
    url.searchParams.set("mcpWorkspaceBinding", panel.workspace);
    await chrome.tabs.create({ url: url.href }); return true;
  }
  if (m.action === "analysis" && link) return (await boardGet(origin, "/api/applications/" + link.id + "/browser-analysis", panel.workspace)).data;
  if (m.action === "download" && positiveId(m.id) && positiveId(m.version) && ["pdf", "docx"].includes(m.format)) {
    const boardId = await boardTab(origin, link?.boardId);
    const filename = String(m.filename || "简历").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 140) + "." + m.format;
    const [result] = await chrome.scripting.executeScript({ target: { tabId: boardId },
      args: [origin, "/api/resumes/" + m.id + "/export/" + m.format + "?version=" + m.version, panel.workspace, panel.generation, filename, m.confirmedIssueIds || null],
      func: async (origin, path, workspace, generation, filename, confirmedIssueIds) => {
        if (location.origin !== origin || location.pathname !== "/applications") return { error: "请先登录看板" };
        try {
          const response = await fetch(path, { method: confirmedIssueIds ? "POST" : "GET", credentials: "same-origin", cache: "no-store",
            headers: { "Content-Type": "application/json", "X-Resume-Life-Workspace-Binding": workspace, "X-Resume-Life-Data-Generation": generation },
            ...(confirmedIssueIds ? { body: JSON.stringify({ confirmedIssueIds }) } : {}) });
          let issues;
          if (!response.ok) {
            const data = await response.json();
            if (response.status !== 409 || !Array.isArray(data.issues) || !data.issues.length) return { error: data.error || "导出失败" };
            issues = data.issues;
          }
          if (response.headers.get("X-Resume-Life-Data-Generation") !== generation) return { error: "看板数据已恢复，请重新核对发布版后下载" };
          if (issues) return { review: issues };
          const url = URL.createObjectURL(await response.blob()), link = document.createElement("a");
          link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000); return { ok: true };
        } catch { return { error: "导出失败，请核对连接后重试" }; }
      } });
    if (!result.result?.ok && !result.result?.review) throw new Error(result.result?.error || "请重新核对下载状态");
    return result.result;
  }
  if (m.action === "resume" && positiveId(m.id) && (m.version === null || positiveId(m.version))) {
    const result = await boardGet(origin, "/api/resumes/" + m.id + "?format=autofill" + (m.version ? "&version=" + m.version : ""), panel.workspace);
    if (result.generation !== panel.generation) throw new Error("看板数据已恢复，请重新开始填写");
    return result.data;
  }
  if (["fill", "current", "undo"].includes(m.action)) {
    if (m.action !== "undo" && (!positiveId(m.source?.resume) || (m.source.version !== null && !positiveId(m.source.version)))) throw new Error("请选择有效的简历版本");
    // Bind provenance here; the panel cannot relabel values from another board.
    const source = m.source && { ...m.source, scope: sourceScope };
    let saving = Promise.resolve();
    if (m.action !== "undo") historyWriters.set(tabId, { ticket: panel.ticket, documentId,
      save: history => { saving = update({ history }).then(() => true); return saving; } });
    try {
      const result = await sendToPage(m.action, { entries: m.entries, value: m.value, source, checkpoint: true });
      await update({ history: result.history });
      return result;
    } finally {
      // A document can unload before its checkpoint receives the storage reply.
      await saving.catch(() => {});
      historyWriters.delete(tabId);
    }
  }
  if (m.action === "mark" && link && positiveId(m.resume) && positiveId(m.version) && m.id === link.id) {
    const { history } = await sendToPage("scan");
    const sources = [...history.map(batch => batch.source), ...await previousSources(panel, tabId)].filter(Boolean);
    if (sources.some(source => source.scope !== sourceScope)) {
      throw new Error("已填写内容与当前看板不一致，请先撤销重新填写或切回原看板");
    }
    if (sources.some(source => source.resume !== m.resume || source.version !== m.version)) {
      throw new Error("已填写内容与所选发布版不一致，请先撤销重新填写或切回已使用的版本");
    }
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

const panelOperations = new Map();
function queueOperations(keys, run) {
  const operation = Promise.all(keys.map(key => (panelOperations.get(key) || Promise.resolve()).catch(() => {}))).then(run);
  for (const key of keys) panelOperations.set(key, operation);
  operation.finally(() => {
    for (const key of keys) if (panelOperations.get(key) === operation) panelOperations.delete(key);
  }).catch(() => {});
  return operation;
}
function queuePanelOperation(tabId, run) {
  // Floating frames use a number; native side panels receive the ID in their URL.
  tabId = Number(tabId);
  return queueOperations([tabId], async () => {
    const saved = await session.get(null), panel = saved["panel:" + tabId];
    if (!panel) return run();
    // Reserve all shared identities together, so confirmation waits for writes and
    // their saved provenance across tabs, including flows linked by earlier pages.
    const keys = new Set();
    for (const page of [panel, ...relatedPages(panel, tabId, saved)]) {
      const scope = [page.origin, page.workspace, page.generation];
      if (page.flow) keys.add(JSON.stringify(["flow", page.flow]));
      if (page.link) keys.add(JSON.stringify([...scope, "application", page.link.id]));
    }
    return queueOperations([...keys], run);
  });
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !["panel", "board", "side", "history"].includes(message?.type)) return;
  let operation;
  if (message.type === "history") {
    // The active fill already holds the tab/flow locks and awaits this checkpoint.
    const writer = historyWriters.get(sender.tab?.id);
    operation = writer && sender.frameId === 0 && sender.documentId === writer.documentId && message.ticket === writer.ticket
      ? writer.save(message.history) : Promise.reject(new Error("填写来源记录已失效"));
  } else if (message.type === "panel") {
    const key = sender.tab?.id ?? new URL(sender.url).searchParams.get("tabId");
    operation = queuePanelOperation(key, () => panelMessage(message, sender));
  } else operation = message.type === "side"
    ? sender.url === chrome.runtime.getURL("sidepanel.html") && positiveId(message.tabId)
      ? openPanel(message.tabId, undefined, true) : Promise.reject(new Error("侧栏入口无效"))
    : boardMessage(message, sender);
  operation.then(value => respond({ value }), error => respond({ error: error.message || "操作失败，请重试" }));
  return true;
});
