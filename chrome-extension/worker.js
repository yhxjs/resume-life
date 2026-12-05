const session = chrome.storage.session;
const boardOrigin = async () => (await chrome.storage.local.get({ origin: "http://127.0.0.1:3714" })).origin;
const read = async key => (await session.get(key))[key];
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const workspaceHeader = "X-Resume-Life-Workspace-Binding";
const generationHeader = "X-Resume-Life-Data-Generation";
const historyWriters = new Map();
const localScope = panel => JSON.stringify([panel.origin, panel.workspace, panel.generation]);
const draftKey = panel => "draft:" + JSON.stringify([localScope(panel), panel.href, panel.link?.id || null]);
const pageKey = page => JSON.stringify([localScope(page), page.href]);
const historyPageKey = page => JSON.stringify([pageKey(page), page.documentId || null]);
const hasPageHistory = page => Array.isArray(page.history) && (page.history.length || page.historyContext);
const historyKeys = pages => new Set(pages.flatMap(page => [historyPageKey(page), ...(page.supersededHistory || [])]));
function relatedDrafts(panel, data) {
  return Object.entries(data).filter(([key]) => {
    if (!key.startsWith("draft:")) return false;
    const [scope, href, id] = JSON.parse(key.slice(6));
    return scope === localScope(panel) && id === (panel.link?.id || null) && (panel.link || href === panel.href);
  });
}
function draftPages(panel, data) {
  return relatedDrafts(panel, data).flatMap(([key, draft]) => draft.pages || [{
    origin: panel.origin, workspace: panel.workspace, generation: panel.generation, href: JSON.parse(key.slice(6))[1],
    // Older drafts have no undo checkpoint; their saved sources still constrain other pages.
    history: draft.values.filter(entry => entry.source).map(entry => ({ source: entry.source, entries: [] })),
  }]);
}
const redactEntry = entry => ({ fingerprint: entry.fingerprint, unique: entry.unique, label: entry.label, redacted: true });
const redactHistory = (history, sensitive) => history.map(batch => ({ ...batch, entries: batch.entries.map(entry =>
  entry.redacted || sensitive.includes(entry.fingerprint) ? redactEntry(entry) : entry) }));
function mergePageHistory(pages, bindingHistory = pages) {
  const sensitive = new Map();
  for (const page of bindingHistory) {
    const key = pageKey(page), fields = sensitive.get(key) || new Set();
    for (const fingerprint of [...(page.sensitive || []), ...(page.history || []).flatMap(batch => batch.entries.filter(entry => entry.redacted).map(entry => entry.fingerprint))]) fields.add(fingerprint);
    sensitive.set(key, fields);
  }
  const entryKey = (page, batch, entry) => JSON.stringify([pageKey(page), batch.source,
    { ...(sensitive.get(pageKey(page))?.has(entry.fingerprint) ? redactEntry(entry) : entry), unique: false }]);
  // An older tab must not make an invalidated undo binding usable after a reload.
  const invalid = new Set(bindingHistory.flatMap(page => (page.history || []).flatMap(batch =>
    batch.entries.filter(entry => entry.unique === false).map(entry => entryKey(page, batch, entry)))));
  const merged = new Map();
  for (const page of pages) {
    const key = historyPageKey(page), previous = merged.get(key);
    const protectedFields = [...(sensitive.get(pageKey(page)) || [])];
    const batches = redactHistory((page.history || []).map(batch => ({ ...batch, entries: batch.entries.map(entry =>
      entry.unique && invalid.has(entryKey(page, batch, entry)) ? { ...entry, unique: false } : entry) })), protectedFields);
    const history = [...new Map([...(previous?.history || []), ...batches].map(batch => [JSON.stringify(batch), batch])).values()];
    merged.set(key, { origin: page.origin, workspace: page.workspace, generation: page.generation, href: page.href,
      documentId: page.documentId, history, ...(protectedFields.length ? { sensitive: protectedFields } : {}) });
  }
  return [...merged.values()];
}
async function checkpointPages(panel, tabId, data) {
  const saved = await session.get(null);
  const current = saved["panel:" + tabId] || panel;
  const live = [current, ...relatedPages(current, tabId, saved)].filter(hasPageHistory);
  // Only a document that owns or recovered a checkpoint may replace it.
  // A second tab at the same URL can have an older (including empty) history.
  const keys = historyKeys(live);
  const persisted = draftPages(panel, data);
  return mergePageHistory([...persisted.filter(page => !keys.has(historyPageKey(page))), ...live], [...persisted, ...live]);
}
const draftSummary = draft => draft ? { savedAt: draft.savedAt, count: draft.values.length, skipped: draft.skipped, revision: draft.revision,
  blocked: draft.values.filter(entry => entry.blocked).map(entry => entry.label) } : null;
const blockAmbiguousDraftValues = (values, ambiguous = []) => values.map(entry =>
  ambiguous.includes(entry.fingerprint) && !entry.blocked ? { ...entry, blocked: true } : entry);
const blockAmbiguousHistory = (history, ambiguous) => history.map(batch => ({ ...batch, entries: batch.entries.map(entry =>
  entry.unique && ambiguous.includes(entry.fingerprint) ? { ...entry, unique: false } : entry) }));
function blockAmbiguousPreferences(preferences, ambiguous = []) {
  if (!preferences || !ambiguous.length) return preferences;
  const affected = (preferences.fields || []).filter(field => ambiguous.includes(field.identity + ":0"));
  const pending = Object.fromEntries(Object.entries(preferences.pending || {}).filter(([identity]) => !ambiguous.includes(identity + ":0")));
  if (!affected.length && Object.keys(pending).length === Object.keys(preferences.pending || {}).length) return preferences;
  // Original DOM bindings may still be used on this document, but must never
  // rebind after a reload. Tentative reload bindings and unseen fields expire now.
  const next = { ...preferences, pending, fields: (preferences.fields || []).map(field =>
    affected.includes(field) && field.unique ? { ...field, unique: false } : field) };
  for (const key of ["checks", "choices", "mappings"]) {
    for (const field of affected) if (preferences.restoredBindings?.[key]?.[field.id] && Object.hasOwn(preferences[key] || {}, field.id)) {
      next[key] = { ...next[key] }; delete next[key][field.id];
    }
  }
  return JSON.stringify(next) === JSON.stringify(preferences) ? preferences : next;
}
async function draftApplications(panel) {
  const candidates = [];
  for (const [key, draft] of Object.entries(await chrome.storage.local.get(null))) {
    if (!key.startsWith("draft:")) continue;
    const [scope, href, id] = JSON.parse(key.slice(6));
    if (scope === localScope(panel) && href === panel.href && (panel.link ? id === null : positiveId(id))) {
      candidates.push({ id, company: draft.application?.company || "", role: draft.application?.role || "", ...draftSummary(draft) });
    }
  }
  return candidates;
}
const applicableAnswer = (answer, panel) => answer.target === "global" ||
  (answer.target === "company" && panel.company && answer.company === panel.company) ||
  (answer.target === "application" && panel.link && answer.application === panel.link.id);

async function writeLocal(key, value) {
  await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  try { await chrome.storage.local.set({ [key]: value }); }
  catch { throw new Error("本机存储失败，请清理不需要的草稿或回答后重试"); }
}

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
    return [...document.querySelectorAll(selector)].map(el => (el.getAttribute("content") || el.textContent || "").trim()).find(Boolean) || "";
  }
  const boss = /(^|\.)zhipin\.com$/.test(location.hostname), liepin = /(^|\.)liepin\.com$/.test(location.hostname);
  const platform = boss ? "BOSS 直聘" : liepin ? "猎聘" : "";
  const headhunter = liepin && /^\/a\//.test(location.pathname);
  const platformCompany = boss ? text('.sider-company .company-info a')
    : liepin && !headhunter ? text('.title-box a[href*="/company/"]').replace(/^\s*·\s*/, "") : "";
  const company = job?.hiringOrganization?.name || platformCompany || (!headhunter && text('[itemprop="hiringOrganization"] [itemprop="name"], .job-company-info .company-name, .tCompany_center .cname a'));
  const role = job?.title || (liepin && text('.job-apply-content .job-title')) || text('[itemtype$="JobPosting"] [itemprop="title"], .job-primary .name h1, .job-banner h1, .tCompany_center .cn h1, [data-testid="job-title"]');
  if (fullPage) {
    // Parse metadata in an inert document; never insert employer HTML into the page.
    const description = typeof job?.description === "string" ? new DOMParser().parseFromString(job.description, "text/html") : null;
    if (description) {
      description.querySelectorAll("script,style").forEach(node => node.remove());
      description.querySelectorAll("br,p,div,li,h1,h2,h3").forEach(node => node.append("\n"));
    }
    const liepinDescription = liepin && [...document.querySelectorAll('dl.paragraph')].find(el => el.querySelector('dt')?.textContent.trim() === "职位介绍")?.querySelector('dd')?.textContent.trim();
    jd = description?.body.textContent?.trim() || liepinDescription || text('[itemprop="description"], .job-detail-section .job-sec-text, .job-sec-text, .job-detail .text, .bmsg.job_msg, [data-testid="job-description"], #job-description');
  }
  const salary = job?.baseSalary, amount = salary?.value;
  const salaryAmount = typeof amount === "number" ? String(amount) : typeof amount?.value === "number" ? String(amount.value)
    : [amount?.minValue, amount?.maxValue].filter(value => typeof value === "number").join("–");
  const salary_range = salaryAmount && salaryAmount + (amount?.unitText ? " / " + String(amount.unitText) : "");
  const address = [job?.jobLocation].flat()[0]?.address;
  const locationText = typeof address === "string" ? address : [address?.addressRegion, address?.addressLocality, address?.streetAddress].filter(value => typeof value === "string").join(" ");
  const displayedSalary = liepin ? text('.job-apply-content .salary') : boss ? text('.job-banner .salary') : text('[itemprop="baseSalary"], .salary');
  const partial = boss && /登录查看完整内容/.test(document.querySelector('.job-detail-section .job-sec-text')?.textContent || "");
  return { jd, platform, warning: partial ? "当前 JD 仅展示部分内容，请登录招聘网站后重新采集，或在看板补全。" : headhunter && !company ? "此猎头职位未明确披露雇主，请在看板手动核对公司。" : "",
    company: typeof company === "string" ? company.slice(0, 200) : "", role: typeof role === "string" ? role.slice(0, 200) : "",
    salary_range: (salary_range ? [salary?.currency, salary_range].filter(Boolean).join(" ") : /^(元|薪资保密|登录.*)$/.test(displayedSalary) ? "" : displayedSalary).slice(0, 100),
    location: (locationText || (liepin && text('.job-apply-content .job-properties span')) || text('[itemprop="jobLocation"], .text-city, .job-area, [data-testid="job-location"]')).slice(0, 200) };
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
  await session.set({ ["clip:" + board.id]: { capture, origin, tabId: tab.id, source, jd, company: job.company || "", role: job.role || "", salary_range: job.salary_range || "", location: job.location || "", warning: job.warning || "" } });
  await chrome.tabs.update(board.id, { url: origin + "/applications?jdCapture=" + capture });
  await setPageError(tab.id);
  return { warning: job.warning || "", platform: job.platform || "" };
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
  const [{ result: href, documentId }] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.href });
  if (link && href !== link.href) throw new Error("原标签页已切换职位，请在目标网页点插件重新打开");
  const panel = await queueOperations(["session-data"], async () => {
    const old = await read("panel:" + tabId);
    const pages = (old?.pages || []).map(page => ({ origin: old.origin, ...page }));
    const savedPage = old?.href === href ? old : pages.find(page => page.href === href);
    const retained = savedPage?.origin === origin ? savedPage : pages.find(page => page.href === href && page.origin === origin) || {};
    const previous = old && (old.href !== href || old.origin !== origin) ? old : null;
    const { origin: previousOrigin, href: previousHref, history, historyContext, documentId: previousDocumentId, supersededHistory, sensitive,
      preferences, workspace, generation, flow, link: previousLink } = previous || {};
    const panel = { ...retained, ticket, origin, href, documentId, sidePanel, flow: savedPage?.flow || ticket, link: link ?? retained.link ?? null,
      // Filled values and their flow belong to the webpage, even across board switches.
      history: savedPage?.history, sensitive: savedPage?.sensitive,
      pages: previous ? [...pages.filter(page => !(page.href === href && page.origin === origin) && !(page.href === previous.href && page.origin === previous.origin)),
        { origin: previousOrigin, href: previousHref, history, historyContext, documentId: previousDocumentId, supersededHistory, sensitive,
          preferences, workspace, generation, flow, link: previousLink }] : pages,
      continuation: previous && previous.origin === origin ? { href: previous.href, link: previous.link, workspace: previous.workspace, generation: previous.generation,
        flow: previous.flow, preferences: retained.preferences || { resume: previous.preferences?.resume, version: previous.preferences?.version } } : retained.continuation };
    await session.set({ ["panel:" + tabId]: panel });
    return panel;
  });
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
chrome.tabs.onRemoved.addListener(id => queuePanelOperation(id, () => queueOperations(["session-data"], () => session.remove(["clip:" + id, "panel:" + id]))));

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
    return { jd: clip.jd, company: clip.company, role: clip.role, salary_range: clip.salary_range, location: clip.location, source_url: clip.source, warning: clip.warning };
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
  const live = relatedPages(panel, tabId, await session.get(null));
  const keys = historyKeys([panel, ...live.filter(hasPageHistory)]);
  const persisted = draftPages(panel, await chrome.storage.local.get(null)).filter(page => !keys.has(historyPageKey(page)));
  return [...live, ...persisted].flatMap(page => (page.history || []).map(batch => batch.source)).filter(Boolean);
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
  const update = changes => queueOperations(["session-data"], async () => {
    const current = await read("panel:" + tabId);
    if (current?.ticket !== m.ticket) throw new Error("助手已重新打开");
    const sensitive = [...new Set([...(current.sensitive || []), ...(changes.sensitive || [])])];
    if (sensitive.length) changes = { ...changes, sensitive,
      ...(changes.history ? { history: redactHistory(changes.history, sensitive) } : {}) };
    // Board contexts share one physical page; undo must clear every saved copy.
    const pages = changes.history ? (current.pages || []).map(page => page.href === current.href ? {
      ...page, history: changes.history, documentId: current.documentId,
      historyContext: changes.historyContext || current.historyContext,
      ...(changes.sensitive?.length ? { sensitive: [...new Set([...(page.sensitive || []), ...changes.sensitive])] } : {}),
      supersededHistory: [...new Set([...(page.supersededHistory || []), historyPageKey(page)])],
    } : page) : current.pages;
    await session.set({ ["panel:" + tabId]: { ...current, ...changes, pages } });
  });
  let localDataLocked = false;
  const persistHistory = async () => {
    if (!panel.workspace) return;
    const persist = async () => {
      const data = await chrome.storage.local.get(null);
      const contexts = [panel, ...relatedPages(panel, tabId, await session.get(null))];
      const written = new Set();
      for (const context of contexts) {
        const drafts = relatedDrafts(context, data).filter(([key]) => !written.has(key));
        if (!drafts.length) continue;
        const pages = await checkpointPages(context, tabId, data);
        for (const [key, draft] of drafts) {
          written.add(key);
          // This checkpoint tracks actual fills/undo, independently of the saved draft values.
          if (JSON.stringify(draft.pages) !== JSON.stringify(pages)) await writeLocal(key, { ...draft, pages });
        }
      }
    };
    if (localDataLocked) await persist();
    else await queueOperations(["local-data"], persist);
  };
  const observePage = async result => {
    if (result?.ambiguous?.length || result?.sensitive?.length) {
      const persist = async () => {
        const current = await read("panel:" + tabId);
        const ambiguous = result.ambiguous || [];
        const sensitive = [...new Set([...(current.sensitive || []), ...(result.sensitive || [])])];
        if (sensitive.length) await queueOperations(["session-data"], async () => {
          const redactPage = page => page.href === current.href ? { ...page,
            sensitive: [...new Set([...(page.sensitive || []), ...sensitive])],
            history: redactHistory(page.history || [], sensitive) } : page;
          for (const [key, saved] of Object.entries(await session.get(null))) {
            if (!key.startsWith("panel:")) continue;
            const next = { ...redactPage(saved), pages: (saved.pages || []).map(redactPage) };
            if (JSON.stringify(next) !== JSON.stringify(saved)) await session.set({ [key]: next });
          }
          panel.sensitive = sensitive;
        });
        const history = redactHistory(blockAmbiguousHistory(result.history || current.history || [], ambiguous), sensitive);
        if (JSON.stringify(history) !== JSON.stringify(current.history) || result.history || JSON.stringify(sensitive) !== JSON.stringify(current.sensitive || [])) {
          await update({ history, sensitive });
          if (result.history) result.history = history;
        }
        const preferences = blockAmbiguousPreferences(current.preferences, ambiguous);
        if (preferences !== current.preferences) { await update({ preferences }); panel.preferences = preferences; }
        if (!current.workspace && !sensitive.length) return;
        // Field ambiguity belongs to this board; sensitive text must be removed
        // from every saved copy of this webpage, including earlier boards.
        for (const [key, draft] of Object.entries(await chrome.storage.local.get(null))) {
          if (!key.startsWith("draft:")) continue;
          const [scope, href] = JSON.parse(key.slice(6));
          const samePage = scope === localScope(current) && href === current.href;
          const protectedFields = [...new Set([...(draft.sensitive || []), ...(href === current.href ? sensitive : [])])];
          const values = (samePage ? blockAmbiguousDraftValues(draft.values, ambiguous) : draft.values).filter(entry => !protectedFields.includes(entry.fingerprint));
          const preferences = samePage ? blockAmbiguousPreferences(draft.preferences, ambiguous) : draft.preferences;
          const pages = draft.pages?.map(page => page.href === current.href
            ? { ...page, history: redactHistory(blockAmbiguousHistory(page.history, pageKey(page) === pageKey(current) ? ambiguous : []), sensitive),
              ...(sensitive.length ? { sensitive: [...new Set([...(page.sensitive || []), ...sensitive])] } : {}) } : page);
          const contentChanged = values.length !== draft.values.length || values.some((entry, i) => entry !== draft.values[i]) || preferences !== draft.preferences ||
            JSON.stringify(protectedFields) !== JSON.stringify(draft.sensitive || []);
          let next = draft;
          if (contentChanged || JSON.stringify(pages) !== JSON.stringify(draft.pages)) {
            next = { ...draft, values, preferences, pages, ...(protectedFields.length ? { sensitive: protectedFields } : {}), revision: contentChanged ? crypto.randomUUID() : draft.revision };
            await writeLocal(key, next);
            // Observing ambiguity must not acknowledge another tab's newer draft.
            if (key === draftKey(current) && current.draftRevision === draft.revision) {
              await update({ draftRevision: next.revision }); panel.draftRevision = next.revision;
            }
          }
          if (key === draftKey(current)) result.draft = draftSummary(next);
        }
      };
      if (localDataLocked) await persist();
      else await queueOperations(["local-data"], persist);
    }
    if (result?.error) throw new Error(result.error);
    return result;
  };
  const sendToPage = async (action, payload) => observePage(await chrome.tabs.sendMessage(tabId,
    { channel: "resume-life:form", ticket: panel.ticket, action, ...payload,
      sensitive: [...new Set([...(panel.sensitive || []), ...(payload?.sensitive || [])])] }, { documentId }));
  const checked = await sendToPage("check");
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
    await update({ link: bound, company: app?.company || "", role: app?.role || "", workspace: result.workspace, generation: result.generation });
    return { resumes: result.data.filter(r => positiveId(r.id)), app: brief(app), preferences: panel.preferences, tabId, href: panel.href,
      sourceScope: JSON.stringify([origin, result.workspace, result.generation]),
      previousSources: await previousSources({ ...panel, link: bound, workspace: result.workspace, generation: result.generation }, tabId),
      continuation: panel.continuation && panel.continuation.workspace === result.workspace && panel.continuation.generation === result.generation ? panel.continuation.href : null };
  }
  if (m.action === "focus") return sendToPage("focus", { id: m.id });
  if (m.action === "preflight") return sendToPage("preflight", { entries: m.entries });
  if (m.action === "scan") {
    const result = await scanWithDraft();
    return { ...result, previousSources: await previousSources(panel, tabId) };
  }
  if (m.action === "continue" && panel.continuation && panel.workspace === panel.continuation.workspace && panel.generation === panel.continuation.generation) {
    const previous = panel.continuation;
    if (link && link.id !== previous.link?.id) throw new Error("本页已关联其他职位，不能继续上次申请");
    await update({ continuation: null, link: previous.link ? { ...previous.link, href: panel.href } : null,
      flow: previous.flow, preferences: previous.preferences });
    return true;
  }
  if (m.action === "capture") return saveSelection({ pageUrl: panel.href }, { id: tabId, url: panel.href }, true);
  if (m.action === "preferences") { await update({ preferences: blockAmbiguousPreferences(m.state, checked?.ambiguous) }); return true; }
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
  if (["followup", "createTask", "toggleTask"].includes(m.action)) {
    if (!link || m.applicationId !== link.id) throw new Error("岗位已变化，请重新读取待办");
    const path = "/api/applications/" + link.id + "/preparation";
    if (m.action === "followup") {
      const result = await boardGet(origin, path, panel.workspace);
      if (result.generation !== panel.generation) throw new Error("看板数据已恢复，请重新打开助手");
      return { application: brief(result.data.application), tasks: result.data.tasks, interviews: result.data.application.interviews || [] };
    }
    if (m.action === "toggleTask" && (!positiveId(m.id) || typeof m.done !== "boolean")) throw new Error("待办参数无效");
    const body = m.action === "createTask" ? { title: m.title, due_time: m.due_time } : { id: m.id, done: m.done };
    const boardId = await boardTab(origin, link.boardId);
    const [result] = await chrome.scripting.executeScript({ target: { tabId: boardId },
      args: [origin, path + "/tasks", panel.workspace, panel.generation, m.action === "createTask" ? "POST" : "PATCH", body],
      func: async (origin, path, workspace, generation, method, body) => {
        if (location.origin !== origin || location.pathname !== "/applications") return { error: "请先登录本机看板" };
        try {
          const response = await fetch(path, { method, credentials: "same-origin", redirect: "error",
            headers: { "Content-Type": "application/json", "X-Resume-Life-Workspace-Binding": workspace, "X-Resume-Life-Data-Generation": generation },
            body: JSON.stringify(body) });
          const data = await response.json();
          if (!response.ok) return { error: data.error || "保存失败" };
          if (response.headers.get("X-Resume-Life-Data-Generation") !== generation) return { error: "看板数据已变化，请刷新核对" };
          return { ok: method === "POST" ? Number.isSafeInteger(data.id) && data.id > 0 : data.ok === true };
        } catch { return { error: "保存结果待核对，请刷新待办，确认是否已保存" }; }
      } });
    if (!result.result?.ok) throw new Error(result.result?.error || "保存结果待核对，请刷新待办");
    return true;
  }
  if (["draftApplications", "resumeDraft"].includes(m.action)) {
    return queueOperations(["local-data"], async () => {
      if (m.action === "draftApplications") return draftApplications(panel);
      const adopting = m.id === null && link && m.applicationId === link.id;
      if (!adopting && (link || !positiveId(m.id))) throw new Error("当前页面已关联职位或草稿岗位无效，请重新读取");
      const draft = (await draftApplications(panel)).find(candidate => candidate.id === m.id);
      if (!draft || draft.revision !== m.revision) throw new Error("草稿已更新或清除，请重新读取后核对岗位");
      const id = adopting ? link.id : m.id;
      const result = await boardGet(origin, "/api/applications/" + id, panel.workspace);
      if (result.workspace !== panel.workspace || result.generation !== panel.generation) throw new Error("看板数据已切换或恢复，请关闭此职位标签后重新打开");
      if (result.data.id !== id) throw new Error("草稿关联的岗位已不可用，请重新核对");
      if (adopting) {
        const key = draftKey(panel);
        if ((await chrome.storage.local.get(key))[key]) throw new Error("当前岗位已有草稿，请先恢复或清除后再认领");
        const originalKey = draftKey({ ...panel, link: null });
        const original = (await chrome.storage.local.get(originalKey))[originalKey];
        const adopted = { ...original, application: { company: result.data.company, role: result.data.role }, revision: crypto.randomUUID() };
        await writeLocal(key, adopted);
        await update({ draftRevision: adopted.revision });
        return true;
      }
      await update({ link: { id: m.id, workspace: panel.workspace, href: panel.href }, company: result.data.company,
        role: result.data.role, continuation: null, draftRevision: draft.revision });
      return true;
    });
  }
  async function fill(action, payload) {
    let saving = Promise.resolve();
    const saveHistory = async history => {
      // A later field may navigate away before the final fill response arrives.
      // Apply redactions from each checkpoint to saved values as well as history.
      const result = await observePage({ history, sensitive: history.flatMap(batch =>
        batch.entries.filter(entry => entry.redacted).map(entry => entry.fingerprint)) });
      await update({ history: result.history,
        historyContext: JSON.stringify([documentId, localScope(panel), panel.link?.id || null]) });
      await persistHistory();
    };
    if (action !== "undo") historyWriters.set(tabId, { ticket: panel.ticket, documentId,
      save: history => { saving = saveHistory(history).then(() => true); return saving; } });
    try {
      const result = await sendToPage(action, { ...payload, checkpoint: true });
      await saveHistory(result.history);
      return result;
    } finally {
      await saving.catch(() => {});
      historyWriters.delete(tabId);
    }
  }
  async function scanWithDraft() {
    const scan = async () => {
      const key = draftKey(panel);
      const data = panel.workspace ? await chrome.storage.local.get(null) : {};
      const draft = data[key];
      const historyContext = JSON.stringify([documentId, localScope(panel), panel.link?.id || null]);
      const others = historyKeys(relatedPages(panel, tabId, await session.get(null)).filter(hasPageHistory));
      const recovered = panel.workspace && panel.historyContext !== historyContext
        ? mergePageHistory(draftPages(panel, data)).filter(page => pageKey(page) === pageKey(panel) && !others.has(historyPageKey(page))) : [];
      const supersededHistory = [...new Set([...(panel.supersededHistory || []), ...recovered.map(historyPageKey)])];
      const result = await sendToPage("scan", { draftValues: draft?.values,
        history: recovered.flatMap(page => page.history).filter(batch => batch.entries.length), preserveHistory: true,
        sensitive: [...new Set([...(draft?.sensitive || []), ...recovered.flatMap(page => page.sensitive || [])])] });
      await update({ history: result.history, ...(panel.workspace ? { historyContext, supersededHistory } : {}) });
      if (panel.workspace) { panel.historyContext = historyContext; panel.supersededHistory = supersededHistory; }
      await persistHistory();
      return result;
    };
    if (localDataLocked) return scan();
    return queueOperations(["local-data"], async () => {
      localDataLocked = true;
      try { return await scan(); }
      finally { localDataLocked = false; }
    });
  }
  if (["draft", "saveDraft", "deleteDraft", "restoreDraft"].includes(m.action)) {
    const key = draftKey(panel);
    return queueOperations(["local-data"], async () => {
      localDataLocked = true;
      if (m.action === "draft") await scanWithDraft();
      let draft = (await chrome.storage.local.get(key))[key];
      if (m.action === "draft") {
        await update({ draftRevision: draft?.revision || null });
        return draftSummary(draft);
      }
      if ((draft?.revision || null) !== (panel.draftRevision || null)) throw new Error("草稿已在其他标签页更新，请重新读取后核对");
      if (m.action === "deleteDraft") {
        await chrome.storage.local.remove(key); await update({ draftRevision: null }); return null;
      }
      if (m.action === "saveDraft") {
        if (m.automatic && draft?.values.some(entry => entry.blocked)) throw new Error("草稿字段曾出现重复，请核对后手动保存本页草稿");
        const { fields = [], documentToken, ...snapshot } = await sendToPage("snapshot");
        delete snapshot.draft;
        draft = (await chrome.storage.local.get(key))[key];
        if (m.automatic && draft?.values.some(entry => entry.blocked)) return draftSummary(draft);
        const savedValues = new Map(blockAmbiguousDraftValues(draft?.values || [], snapshot.ambiguous).map(entry => [entry.fingerprint, entry]));
        // Browsers can retain form values after session history has been lost.
        for (const entry of snapshot.values) {
          const saved = savedValues.get(entry.fingerprint);
          if (!entry.source && !saved?.blocked && saved?.value === entry.value && saved.source) entry.source = saved.source;
        }
        // Hidden steps keep their saved values; visible empty or protected
        // controls remove their old values from the next snapshot.
        snapshot.values = [...savedValues.values()].filter(entry => !snapshot.seen.includes(entry.fingerprint)).concat(snapshot.values);
        snapshot.values.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
        snapshot.pages = await checkpointPages(panel, tabId, await chrome.storage.local.get(null));
        snapshot.sensitive = [...new Set([...(draft?.sensitive || []), ...(snapshot.sensitive || []),
          ...snapshot.pages.filter(page => pageKey(page) === pageKey(panel)).flatMap(page => page.sensitive || [])])];
        snapshot.values = snapshot.values.filter(entry => !snapshot.sensitive.includes(entry.fingerprint));
        if (JSON.stringify(snapshot).length > 200000) throw new Error("本页草稿过大，请减少内容后保存");
        const application = panel.link ? { company: panel.company, role: panel.role } : null;
        let preferences = blockAmbiguousPreferences(panel.preferences, snapshot.ambiguous);
        if (!m.automatic && documentToken && preferences?.documentToken === documentToken) {
          // Explicit saving confirms current DOM bindings, after stale reload
          // mappings have been removed. Hidden or replaced fields stay invalid.
          preferences = { ...preferences, fields: (preferences.fields || []).map(saved =>
            fields.some(field => field.id === saved.id && field.identity === saved.identity && field.unique && snapshot.seen.includes(field.identity + ":0"))
              ? { ...saved, unique: true } : saved) };
        }
        if (!draft || JSON.stringify([snapshot.values, snapshot.skipped, preferences, application, snapshot.pages]) !==
          JSON.stringify([draft.values, draft.skipped, draft.preferences, draft.application, draft.pages])) {
          draft = { ...snapshot, application, preferences, savedAt: new Date().toISOString(), revision: crypto.randomUUID() };
          await writeLocal(key, draft); await update({ draftRevision: draft.revision, preferences });
        }
        if (!m.automatic) {
          const acknowledged = await sendToPage("acknowledgeDraft", { fingerprints: snapshot.seen });
          if (acknowledged?.draft) return acknowledged.draft;
        }
        return draftSummary(draft);
      }
      if (!draft) throw new Error("本页还没有保存草稿");
      if (draft.values.some(entry => entry.source && entry.source.scope !== sourceScope)) throw new Error("草稿中含其他看板的填写来源，请切回原看板核对");
      const savedFields = draft.values.map(({ fingerprint, label }) => ({ fingerprint, label }));
      const { fields, sensitive = [] } = await sendToPage("scan"), results = [], restored = [];
      draft = (await chrome.storage.local.get(key))[key];
      for (const entry of savedFields) if (sensitive.includes(entry.fingerprint)) {
        results.push({ id: fields.find(field => field.fingerprint === entry.fingerprint)?.id, label: entry.label, reason: "本人填写" });
      }
      const order = new Map(fields.map((field, index) => [field.fingerprint, index]));
      const entries = [...draft.values].sort((a, b) => (order.get(a.fingerprint) ?? fields.length) - (order.get(b.fingerprint) ?? fields.length));
      let history = panel.history || [];
      for (const entry of entries) {
        const matches = fields.filter(field => field.fingerprint === entry.fingerprint && field.unique);
        const field = matches.length === 1 ? matches[0] : null;
        if (draft.values.find(value => value.fingerprint === entry.fingerprint)?.blocked) {
          results.push({ id: field?.id, label: entry.label, reason: "字段曾重复，不能唯一匹配，请手动核对后保存本页草稿" }); continue;
        }
        if (!field || (field.reason && field.reason !== "已有内容")) {
          results.push({ id: field?.id, label: entry.label, reason: field?.reason || "字段缺失或不能唯一匹配，请手动填写" }); continue;
        }
        const source = entry.source || { kind: "manual", scope: sourceScope, label: "手动填写的草稿" };
        const result = await fill("fill", { entries: [{ id: field.id, fingerprint: entry.fingerprint, value: entry.value }], source, restore: true });
        draft = (await chrome.storage.local.get(key))[key];
        history = result.history;
        for (const item of result.results) {
          const outcome = { ...item, label: entry.label }; results.push(outcome);
          if (!item.reason) restored.push({ entry, outcome });
        }
      }
      // Later input/change handlers may clear an earlier successful field.
      const verified = await sendToPage("snapshot");
      draft = (await chrome.storage.local.get(key))[key];
      const actual = new Map(verified.values.map(entry => [entry.fingerprint, entry.value]));
      for (const { entry, outcome } of restored) {
        if (actual.get(entry.fingerprint) !== entry.value) outcome.reason = "恢复后字段内容已变化，请核对网页后手动保存草稿";
      }
      await update({ preferences: draft.preferences });
      return { results, history, preferences: draft.preferences, draft: draftSummary(draft) };
    });
  }
  if (["answers", "saveAnswer", "deleteAnswer", "useAnswer"].includes(m.action)) {
    const key = "answers:" + sourceScope;
    return queueOperations(["local-data"], async () => {
      localDataLocked = true;
      const answers = (await chrome.storage.local.get(key))[key] || [];
      const visible = () => answers.filter(answer => applicableAnswer(answer, panel));
      if (m.action === "answers") return visible();
      const existing = answers.find(answer => answer.id === m.id);
      if (m.id && (!existing || !applicableAnswer(existing, panel))) throw new Error("此回答不属于当前公司或岗位，请重新读取");
      if (existing && m.revision !== existing.revision) throw new Error("回答已更新，请重新读取后使用或编辑");
      if (m.action === "useAnswer") {
        if (!existing) throw new Error("回答已删除，请重新读取");
        return fill("current", { value: existing.text, source: { kind: "answer", scope: sourceScope, answer: existing.id, label: "常用回答 · " + existing.question } });
      }
      if (m.action === "deleteAnswer") {
        if (!existing) throw new Error("回答已删除，请重新读取");
        answers.splice(answers.indexOf(existing), 1);
      } else {
        const question = typeof m.question === "string" ? m.question.trim() : "";
        const text = typeof m.text === "string" ? m.text.trim() : "";
        if (!question || question.length > 200 || !text || text.length > 10000) throw new Error("问题需为 1–200 字，回答需为 1–10000 字");
        if (!["global", "company", "application"].includes(m.target) || (m.target !== "global" && !panel.link) || (m.target === "company" && !panel.company)) throw new Error("请先保存并关联当前职位，再使用公司或岗位回答");
        if (!existing && answers.length >= 200) throw new Error("最多保存 200 条回答，请先清理不需要的回答");
        const answer = { id: existing?.id || crypto.randomUUID(), revision: crypto.randomUUID(), question, text, target: m.target,
          company: m.target === "company" ? panel.company : null, application: m.target === "application" ? panel.link.id : null };
        if (existing) answers[answers.indexOf(existing)] = answer; else answers.push(answer);
      }
      await writeLocal(key, answers); return visible();
    });
  }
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
    const source = m.source && { resume: m.source.resume, version: m.source.version, label: m.source.label, scope: sourceScope };
    return fill(m.action, { entries: m.entries, value: m.value, source });
  }
  if (m.action === "mark" && link && positiveId(m.resume) && positiveId(m.version) && m.id === link.id) {
    const { history } = await scanWithDraft();
    const sources = [...history.map(batch => batch.source), ...await previousSources(panel, tabId)].filter(Boolean);
    if (sources.some(source => source.scope !== sourceScope)) {
      throw new Error("已填写内容与当前看板不一致，请先撤销重新填写或切回原看板");
    }
    if (sources.some(source => !["answer", "manual"].includes(source.kind) && (source.resume !== m.resume || source.version !== m.version))) {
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
  if (sender.id !== chrome.runtime.id || !["panel", "board", "side", "history", "clearLocal"].includes(message?.type)) return;
  let operation;
  if (message.type === "clearLocal") {
    operation = sender.url === chrome.runtime.getURL("options.html") ? queueOperations(["local-data"], async () => {
      const data = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(data).filter(key => key.startsWith("draft:") || key.startsWith("answers:")));
      return true;
    }) : Promise.reject(new Error("清理入口无效"));
  } else if (message.type === "history") {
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
