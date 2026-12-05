const byId = id => document.getElementById(id);
const ticket = location.hash.slice(1);
let resumes = [], app = null, groups = [], fields = [], frames = [], selection = new Map(), loading = 0;
let writing = false, resumeReady = false;
const fieldEdits = new Map(), fillFailures = new Map();
let preflightSequence = 0, preflightTimer;
let downloading = false, pendingDownload;
let targetTabId, documentToken, sourceScope;
const sidePanel = new URLSearchParams(location.search).has("tabId");
byId("side-connect").hidden = !sidePanel;
byId("side-connect").onclick = () => location.replace("sidepanel.html");
let history = [], previousSources = [], preferences = { checks: {}, choices: {}, mappings: {} }, ready = false, confirmation;
let saveQueue = Promise.resolve();
const currentSource = () => ({ scope: sourceScope, resume: Number(byId("resume").value), version: Number(byId("version").value) || null,
  label: byId("resume").selectedOptions[0]?.text + " · " + byId("version").selectedOptions[0]?.text });
const sameSource = (a, b) => a?.scope === b?.scope && a?.resume === b?.resume && a?.version === b?.version;
const usedSources = () => [...previousSources, ...history.map(batch => batch.source)].filter(Boolean);
const sourceConflict = () => usedSources().some(source => source.scope !== sourceScope ||
  (!["answer", "manual"].includes(source.kind) && !sameSource(source, currentSource())));
const groupId = group => group.id || JSON.stringify([group.type, group.title]);
const fieldRef = (group, field) => JSON.stringify([groupId(group), field.id || field.key]);
function reconcilePreferences(ambiguous = []) {
  const savedFields = preferences.fields || [];
  const sameDocument = preferences.documentToken === documentToken;
  const retainedFields = sameDocument ? savedFields.filter(saved => !fields.some(field => field.id === saved.id)) : [];
  const knownFields = [...fields, ...retainedFields];
  const restored = { checks: {}, choices: {}, mappings: {} };
  const restoredBindings = { checks: {}, choices: {}, mappings: {} };
  const savedValues = id => Object.fromEntries(Object.keys(restored).filter(key => Object.hasOwn(preferences[key], id))
    .map(key => [key, preferences[key][id]]));
  const pending = { ...preferences.pending };
  if (!sameDocument) for (const saved of savedFields) {
    if (saved.unique && !fields.some(field => field.identity === saved.identity)) pending[saved.identity] = savedValues(saved.id);
  }
  for (const field of knownFields) {
    // DOM order is not identity; only unique fields may rebind after a reload.
    const matches = savedFields.filter(saved => saved.identity === field.identity &&
      (sameDocument ? saved.id === field.id : saved.unique && field.unique));
    const values = matches.length === 1 ? savedValues(matches[0].id) : field.unique ? pending[field.identity] : undefined;
    for (const key of Object.keys(restored)) {
      if (!values || !Object.hasOwn(values, key)) continue;
      const rebound = !sameDocument || !matches.length || preferences.restoredBindings?.[key]?.[field.id];
      // A reload binding is tentative until the user confirms it on this page.
      if (rebound && (!field.unique || ambiguous.includes(field.identity + ":0"))) continue;
      restored[key][field.id] = values[key];
      if (rebound) restoredBindings[key][field.id] = true;
    }
  }
  // Once an identity appears, consume it even if ambiguous; never retry a replacement.
  for (const field of fields) delete pending[field.identity];
  preferences = { ...preferences, ...restored, restoredBindings, pending, documentToken,
    fields: knownFields.map(({ id, identity, unique }) => ({ id, identity, unique })) };
}
function setPreference(key, id, value) {
  preferences[key][id] = value;
  delete preferences.restoredBindings?.[key]?.[id];
}
function remember() {
  if (!ready) return;
  const state = { ...preferences, resume: Number(byId("resume").value), version: Number(byId("version").value) || null };
  saveQueue = saveQueue.catch(() => {}).then(() => command("preferences", { state })).catch(error => notice(error.message, true));
}
const titles = { basic: "基本信息", education: "教育经历", work: "工作经历", projects: "项目经历", skills: "技能", summary: "自我评价", custom: "其他资料" };
const element = (tag, text, css) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (css) el.className = css;
  return el;
};
const preview = byId("field-preview");
let previewTarget = null, previewTimer;
function hidePreview() {
  clearTimeout(previewTimer);
  preview.hidden = true;
  previewTarget?.removeAttribute("aria-describedby");
  previewTarget = null;
}
function hidePreviewLater() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(hidePreview, 150);
}
function showPreview(target, label, value) {
  hidePreview();
  previewTarget = target;
  target.setAttribute("aria-describedby", preview.id);
  byId("field-preview-label").textContent = label;
  byId("field-preview-text").textContent = value;
  const rect = target.closest(".field,.copy-field").getBoundingClientRect();
  const below = innerHeight - rect.bottom - 14, above = rect.top - 14;
  const placeBelow = below >= Math.min(320, innerHeight * .65) || below >= above;
  preview.style.maxHeight = Math.max(0, Math.min(innerHeight * .65, placeBelow ? below : above)) + "px";
  preview.hidden = false;
  preview.style.top = (placeBelow ? rect.bottom + 6 : Math.max(8, rect.top - preview.offsetHeight - 6)) + "px";
  preview.scrollTop = 0;
}
function fieldValue(label, value) {
  const content = element("p", value, "value");
  content.tabIndex = 0;
  content.setAttribute("aria-label", label);
  content.onpointerenter = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => showPreview(content, label, value), 250);
  };
  content.onpointerleave = hidePreviewLater;
  content.onfocus = () => showPreview(content, label, value);
  content.onblur = hidePreviewLater;
  return content;
}
preview.onpointerenter = () => clearTimeout(previewTimer);
preview.onpointerleave = hidePreviewLater;
document.addEventListener("keydown", event => { if (event.key === "Escape") hidePreview(); });
window.addEventListener("message", event => {
  if (event.source === parent && event.data?.channel === "resume-life:preview" && event.data.ticket === ticket && event.data.action === "dismiss") hidePreview();
});
document.addEventListener("scroll", event => { if (!preview.hidden && !preview.contains(event.target)) hidePreview(); }, true);
window.addEventListener("resize", hidePreview);
window.addEventListener("blur", hidePreview);
function option(value, text) { return new Option(text, value); }
function button(text, action) {
  const btn = element("button", text);
  btn.onclick = () => Promise.resolve().then(action).catch(error => notice(error.message, true));
  return btn;
}
function notice(text = "", error = false) { byId("status").textContent = text; byId("status").dataset.error = String(error); }
async function command(action, params = {}) {
  const res = await chrome.runtime.sendMessage({ type: "panel", ticket, action, ...params });
  if (!res || res.error || res.value?.error) throw new Error(res?.error || res?.value?.error || "请重新打开简历浮窗");
  return res.value;
}
function tab(form) {
  hidePreview();
  const selected = form === "answer" ? "answer" : form ? "form" : "copy";
  for (const name of ["form", "copy", "answer"]) {
    byId(name + "-pane").hidden = name !== selected;
    byId(name + "-tab").setAttribute("aria-selected", String(name === selected));
  }
}
function showResults(results) {
  const box = byId("fill-results"); box.replaceChildren();
  const issues = results.filter(item => item.reason); box.hidden = !issues.length;
  if (!issues.length) return;
  box.append(element("strong", "以下字段需要核对"));
  for (const issue of issues) {
    const row = element("div", undefined, "field");
    row.append(element("p", (issue.label || fields.find(field => field.id === issue.id)?.label || "当前输入框") + " · " + issue.reason));
    if (issue.id) row.append(button("定位字段", () => command("focus", { id: issue.id })));
    box.append(row);
  }
}
let draft = null, answers = [], editingAnswer = null, draftWatching = false, draftSaving = false;
let draftApplications = [], draftPaused = "";
let answerLocks = 0;
function lockAnswers(locked) {
  answerLocks += locked ? 1 : -1;
  byId("answer-pane").inert = answerLocks > 0;
}
function renderDraft() {
  byId("draft-status").textContent = draft ? `已保存 ${draft.count} 项 · ${new Date(draft.savedAt).toLocaleString()}` +
    (draft.skipped?.length ? "；同名重复字段未保存：" + draft.skipped.join("、") : "") +
    (draft.blocked?.length ? "；旧草稿字段曾重复，需手动核对：" + draft.blocked.join("、") : "") : "本页还没有保存草稿";
  byId("draft-restore").disabled = writing || !draft;
  byId("draft-delete").disabled = writing || !draft;
  byId("draft-resume").disabled = writing || !byId("draft-application").value;
  byId("draft-auto-status").textContent = !byId("draft-auto").checked ? "自动更新已关闭。" : draftPaused
    ? "自动更新已暂停：" + draftPaused + "。核对网页后点击「保存本页草稿」可继续自动更新。"
    : draftWatching ? "自动更新已开启（助手打开期间）。" : "自动更新尚未开启；先恢复或保存本页草稿。";
}
async function loadDraft() {
  const result = await Promise.all([command("draft"), command("draftApplications")]);
  draft = result[0]; draftApplications = Array.isArray(result[1]) ? result[1] : [];
  const select = byId("draft-application"); select.replaceChildren(option("", "选择岗位"));
  for (const candidate of draftApplications) select.add(option(String(candidate.id),
    candidate.id === null ? "未关联岗位的本页草稿" : [candidate.company, candidate.role].filter(Boolean).join(" · ") || "已保存岗位 #" + candidate.id));
  byId("draft-candidate-hint").textContent = app ? "本页还有未关联岗位的草稿，可确认认领到当前岗位；原草稿会保留，已有岗位草稿不会被覆盖。" : "本页保存过以下岗位的草稿，请确认本次申请的岗位后继续。";
  byId("draft-resume").textContent = app ? "认领到当前岗位并读取" : "确认岗位并读取草稿";
  byId("draft-applications").hidden = !draftApplications.length;
  renderDraft();
}
function resetAnswer() {
  byId("answer-editor").hidden = true;
  editingAnswer = null; byId("answer-question").value = ""; byId("answer-text").value = "";
  byId("answer-target").value = app ? "application" : "global";
  byId("answer-length").textContent = "0 / 10000 字";
}
function renderAnswers() {
  const box = byId("answers"); box.replaceChildren();
  byId("answer-context").textContent = app ? app.company + " · " + app.role + "（仅显示通用及本公司、本岗位回答）" : "先保存并关联职位，即可使用公司和岗位专属回答。";
  for (const choice of byId("answer-target").options) choice.disabled = choice.value !== "global" && !app;
  if (!answers.length) box.append(element("p", "暂无适用于当前岗位的回答", "muted"));
  for (const answer of answers) {
    const row = element("div", undefined, "copy-field");
    const scope = answer.target === "global" ? "通用" : answer.target === "company" ? "公司 · " + answer.company : "当前岗位";
    row.append(element("strong", answer.question), element("p", scope, "muted"), fieldValue(answer.question, answer.text));
    row.append(button("复制回答", async () => { await navigator.clipboard.writeText(answer.text); notice("已复制回答"); }),
      button("填到当前框", async () => {
        if (writing) return;
        writing = true; lockSource(true);
        try {
          const result = await command("useAnswer", { id: answer.id, revision: answer.revision }); history = result.history;
          showResults(result.results);
          const reason = result.results[0]?.reason;
          notice(reason || "已填入回答", Boolean(reason));
          if (reason) tab(true);
        } finally { writing = false; lockSource(false); renderApplication(); }
      }), button("编辑回答", () => {
        byId("answer-editor").hidden = false;
        editingAnswer = answer; byId("answer-question").value = answer.question; byId("answer-text").value = answer.text;
        byId("answer-target").value = answer.target; byId("answer-text").oninput(); byId("answer-question").focus();
      }), button("删除回答", async () => {
        if (!confirm("删除这条本机回答？")) return;
        answers = await command("deleteAnswer", { id: answer.id, revision: answer.revision });
        if (editingAnswer?.id === answer.id) resetAnswer(); renderAnswers();
      }));
    box.append(row);
  }
}
async function loadLocal() {
  draftWatching = false; draftPaused = "";
  const result = await Promise.all([loadDraft(), command("answers")]);
  answers = Array.isArray(result[1]) ? result[1] : [];
  renderDraft(); resetAnswer(); renderAnswers();
  await scan();
}
function renderApplication() {
  byId("application").hidden = !app;
  byId("followup").hidden = !app;
  byId("analysis").hidden = !app;
  for (const kind of ["pdf", "docx"]) byId(kind).disabled = writing || downloading || !groups.length || !Number(byId("version").value);
  byId("confirm").hidden = true;
  confirmation = null;
  const conflict = sourceConflict();
  const labels = [...new Set(usedSources().map(source => source.label))];
  byId("provenance").hidden = !labels.length;
  byId("provenance").textContent = "已使用：" + labels.join("、") + (conflict ? "。与当前看板或所选版本不一致，请撤销后重新填写，或切回原看板及版本。" : "");
  byId("provenance").dataset.error = String(conflict);
  byId("undo").disabled = writing || !history.length;
  if (!app) return;
  const done = Boolean(app.submitted_at || app.stage !== "interested");
  byId("job").textContent = app.company + " · " + app.role + (app.submitted_at ? " · 已记录投递" : "");
  byId("mark").hidden = done;
  byId("mark").disabled = writing || downloading || conflict || !groups.length || !Number(byId("version").value);
  byId("mark").title = byId("mark").disabled ? "请选择本次投递使用的发布版" : "";
}
let followupSequence = 0, followupBusy = false, followupNeedsRefresh = true;
const followupKey = () => JSON.stringify([sourceScope, app?.id]);
const stageLabels = { interested: "意向", applied: "已投递", interviewing: "约面", interview: "面试中", reviewing: "待复盘", offer: "Offer", rejected: "流程终止" };
function followupNotice(text, error = false) {
  byId("followup-status").textContent = text; byId("followup-status").dataset.error = String(error);
}
function lockFollowup() {
  byId("followup-form").inert = followupBusy || followupNeedsRefresh;
  byId("followup-tasks").inert = followupBusy || followupNeedsRefresh;
  byId("followup-reload").disabled = followupBusy;
}
async function loadFollowup() {
  const key = followupKey(), seq = ++followupSequence;
  if (!app) return false;
  followupNotice("正在读取岗位待办…");
  followupNeedsRefresh = true; lockFollowup();
  try {
    const result = await command("followup", { applicationId: app.id });
    if (key !== followupKey() || seq !== followupSequence) return false;
    if (result.application?.id !== app.id || !Array.isArray(result.tasks) || !Array.isArray(result.interviews)) throw new Error("待办读取未完成，请刷新重试");
    const current = result.application;
    byId("followup-context").textContent = current.company + " · " + current.role + " · " + (stageLabels[current.stage] || current.stage) +
      (current.updated_at ? " · 最近更新 " + new Date(current.updated_at).toLocaleString() : "");
    const tasks = byId("followup-tasks"); tasks.replaceChildren();
    const ordered = [...result.tasks].sort((a, b) => Number(a.done) - Number(b.done) ||
      (a.due_time ? Date.parse(a.due_time) : Infinity) - (b.due_time ? Date.parse(b.due_time) : Infinity) || b.id - a.id);
    for (const task of ordered) {
      const row = element("div", undefined, "field"), label = element("label"), check = element("input");
      check.type = "checkbox"; check.checked = task.done;
      check.onchange = () => { const done = check.checked; check.checked = task.done; void changeTask("toggleTask", { id: task.id, done }); };
      label.append(check, document.createTextNode(task.title)); row.append(label);
      if (task.due_time) row.append(element("p", (!task.done && Date.parse(task.due_time) < Date.now() ? "已逾期 · " : "截止 · ") +
        new Date(task.due_time).toLocaleString(), !task.done && Date.parse(task.due_time) < Date.now() ? "overdue" : "muted"));
      tasks.append(row);
    }
    if (!ordered.length) tasks.append(element("p", "暂无待办，可以记录下一次跟进或笔试截止时间。", "muted"));
    const interviews = byId("followup-interviews"); interviews.replaceChildren();
    for (const interview of result.interviews.filter(item => item.status === "scheduled" && item.interview_time)
      .sort((a, b) => Date.parse(a.interview_time) - Date.parse(b.interview_time))) {
      interviews.append(element("p", "面试 · " + interview.round_name + " · " + new Date(interview.interview_time).toLocaleString()));
    }
    followupNeedsRefresh = false; followupNotice(`待完成 ${ordered.filter(task => !task.done).length} 项`);
    return true;
  } catch (error) {
    if (key === followupKey() && seq === followupSequence) {
      byId("followup-tasks").replaceChildren(); byId("followup-interviews").replaceChildren(); followupNotice(error.message, true);
    }
    return false;
  } finally { if (key === followupKey() && seq === followupSequence) lockFollowup(); }
}
async function changeTask(action, body) {
  if (followupBusy || followupNeedsRefresh || !app) return;
  const key = followupKey(); followupBusy = true; lockFollowup(); followupNotice("正在保存待办…");
  try {
    await command(action, { applicationId: app.id, ...body });
    if (key !== followupKey()) return;
    if (action === "createTask") { byId("task-title").value = ""; byId("task-due").value = ""; }
    if (await loadFollowup()) followupNotice("已保存到看板待办");
  } catch (error) {
    if (key === followupKey()) { followupNeedsRefresh = true; followupNotice(error.message + "；请刷新核对后再操作。", true); }
  } finally { followupBusy = false; lockFollowup(); }
}
byId("followup-reload").onclick = () => loadFollowup();
byId("followup-form").onsubmit = event => {
  event.preventDefault();
  const title = byId("task-title").value.trim(), date = byId("task-due").value;
  if (!title || title.length > 200) { followupNotice("请填写有效的待办内容和截止时间", true); return; }
  const parsed = date ? new Date(date) : null, pad = part => String(part).padStart(2, "0");
  const local = parsed && `${String(parsed.getFullYear()).padStart(4, "0")}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
  if (parsed && (!Number.isFinite(parsed.getTime()) || local !== date)) {
    followupNotice("截止时间无效，请选择存在的本地日期和时间", true); return;
  }
  void changeTask("createTask", { title, due_time: parsed ? parsed.toISOString() : "" });
};
function renderLibrary() {
  hidePreview();
  const library = byId("library"); library.replaceChildren();
  if (!groups.length) { library.append(element("p", "暂无可复制的简历资料", "muted")); return; }
  const copy = async text => {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const box = element("textarea"); box.value = text; document.body.append(box); box.select();
      const ok = document.execCommand("copy"); box.remove();
      if (!ok) throw new Error("浏览器未允许复制，可选中字段文字后复制");
    }
    notice("已复制");
  };
  const insert = async value => {
    if (writing) return;
    writing = true; lockSource(true);
    try {
      const result = await command("current", { value, source: currentSource() });
      history = result.history; const reason = result.results[0]?.reason;
      notice(reason || "已填入当前输入框", Boolean(reason));
    } finally { writing = false; lockSource(false); renderApplication(); }
  };
  for (const [i, group] of groups.entries()) {
    const details = element("details"); details.open = i === 0;
    details.append(element("summary", group.title === titles[group.type] ? group.title : titles[group.type] + " · " + group.title));
    const entire = group.fields.map(field => field.label + "：" + field.value).join("\n");
    details.append(button("复制整条", () => copy(entire)), button("整条填到当前框", () => insert(entire)));
    for (const field of group.fields) {
      const row = element("div", undefined, "copy-field");
      row.append(element("strong", field.label), fieldValue(field.label, field.value),
        button("复制", () => copy(field.value)), button("填到当前框", () => insert(field.value)));
      details.append(row);
    }
    library.append(details);
  }
}
function updateFillState() {
  const items = [...selection.values()];
  const available = item => resumeReady && item.value && !item.blocked && !item.issue && !item.pending;
  byId("fill").disabled = writing || !items.some(item => item.check.checked && available(item));
  for (const item of items) {
    item.check.disabled = writing || !available(item);
    if (item.retry) item.retry.disabled = writing || !available(item);
    const reason = item.blocked || (item.pending ? "正在预检…" : item.issue);
    item.status.textContent = [item.value ? item.value.length + (item.maxLength !== null ? " / " + item.maxLength : "") + " 字" : "", item.hint, reason].filter(Boolean).join(" · ");
    item.status.dataset.error = String(Boolean(item.issue));
  }
  byId("preflight-status").textContent = items.some(item => item.pending) ? "正在检查填写内容…"
    : items.length ? `可填写 ${items.filter(available).length} 项，需修正 ${items.filter(item => item.issue).length} 项。网站动态校验以填写结果为准。` : "";
}
function queuePreflight() {
  const seq = ++preflightSequence; clearTimeout(preflightTimer);
  for (const item of selection.values()) { item.pending = Boolean(resumeReady && item.value && !item.blocked); item.issue = ""; }
  updateFillState();
  preflightTimer = setTimeout(async () => {
    const entries = [...selection].filter(([, item]) => item.pending).map(([id, item]) =>
      ({ id, value: item.value, fingerprint: item.fingerprint, requireUnique: item.requireUnique }));
    if (!entries.length) return;
    try {
      const result = await command("preflight", { entries });
      if (seq !== preflightSequence) return;
      for (const entry of entries) {
        const item = selection.get(entry.id);
        item.pending = false; item.issue = result.results.find(result => result.id === entry.id)?.reason ?? "预检未完成，请重新识别";
      }
    } catch (error) {
      if (seq !== preflightSequence) return;
      for (const item of selection.values()) if (item.pending) { item.pending = false; item.issue = error.message; }
    }
    updateFillState();
  }, 120);
}
function renderFields() {
  hidePreview();
  const container = byId("fields"); container.replaceChildren(); selection = new Map();
  const mappingFields = new Map();
  for (const group of groups) for (const field of group.fields) {
    const ref = fieldRef(group, field);
    mappingFields.set(ref, mappingFields.has(ref) ? null : { group, field });
  }
  for (const [id, ref] of Object.entries(preferences.mappings)) {
    // An ambiguous legacy reference must not revive when one duplicate disappears.
    if (mappingFields.has(ref) && !mappingFields.get(ref)) setPreference("mappings", id, "unavailable");
  }
  if ([...mappingFields.values()].some(value => !value)) {
    container.append(element("p", "部分资料无法唯一识别，请从「简历资料」复制。", "muted"));
  }
  const sections = new Map(), sectionCounts = new Map();
  for (const field of fields) {
    const key = field.section + "|" + field.type;
    if (!sections.has(key)) {
      sections.set(key, []);
      sectionCounts.set(field.type, (sectionCounts.get(field.type) || 0) + 1);
    }
    sections.get(key).push(field);
  }
  if (!fields.length) container.append(element("p", "本页没有可识别的输入框", "muted"));
  const fieldGroups = [...sections.values()].flatMap(list => {
    const keys = list.map(field => field.key).filter(Boolean);
    const repeated = new Set(keys).size !== keys.length;
    return repeated
      ? list.map(field => ({ list: [field], individual: true }))
      : [{ list, individual: false }];
  });
  for (const { list, individual } of fieldGroups) {
    const first = list[0], box = element("fieldset"), rows = element("div");
    const heading = first.heading || titles[first.type] || "其他字段";
    const caption = individual ? heading + " · " + first.label : heading;
    box.append(element("legend", caption));
    const candidates = groups.filter(group => group.type === first.type);
    const repeatedSections = ["education", "work", "projects", "custom"].includes(first.type) && sectionCounts.get(first.type) > 1;
    const needsChoice = candidates.length > 1 || ((individual || repeatedSections) && candidates.length > 0);
    const choice = element("select"); choice.setAttribute("aria-label", caption + "对应的简历条目");
    if (needsChoice) {
      choice.add(option("", "选择对应的简历条目"));
      candidates.forEach((g, index) => choice.add(option(String(index), g.title)));
      const matches = candidates.filter(g => groupId(g) === preferences.choices[first.id]);
      choice.value = matches.length === 1 ? String(candidates.indexOf(matches[0])) : "";
      if (matches.length > 1) setPreference("choices", first.id, "");
      box.append(choice);
    }
    function draw() {
      hidePreview();
      const selectedIndex = needsChoice ? choice.value : "0";
      const selected = selectedIndex === "" ? undefined : candidates[Number(selectedIndex)];
      rows.replaceChildren();
      for (const field of list) {
        const row = element("div", undefined, "field"), label = element("label"), check = element("input");
        check.type = "checkbox";
        const mapping = preferences.mappings[field.id];
        const mapped = mappingFields.get(mapping);
        const original = (mapping ? mapped?.field.value : selected?.fields.find(f => f.key === field.key)?.value) || "";
        const signature = JSON.stringify([currentSource(), documentToken, field.fingerprint, mapping, selected && groupId(selected), original]);
        const edit = fieldEdits.get(field.id);
        const value = edit?.signature === signature ? edit.value : original;
        const choiceReason = needsChoice && !selected && field.key && !mapped ? "待选择简历条目" : "";
        const reason = field.reason || choiceReason || (!value ? "待手填" : "");
        check.checked = Boolean(value && !reason && preferences.checks[field.id] !== false); check.disabled = Boolean(reason);
        check.onchange = () => { setPreference("checks", field.id, check.checked); updateFillState(); remember(); };
        label.append(check, document.createTextNode(field.label));
        let preview = fieldValue(field.label, value);
        const status = element("p", "", "field-check muted"); status.setAttribute("aria-live", "polite");
        row.append(label, preview, status);
        if (!["本人填写", "只读", "已有内容"].includes(field.reason)) {
          const mappingSelect = element("select"); mappingSelect.setAttribute("aria-label", field.label + "对应的简历字段");
          mappingSelect.add(option("", "自动匹配"));
          for (const [ref, item] of mappingFields) {
            if (item) mappingSelect.add(option(ref, item.group.title + " · " + item.field.label));
          }
          if (mapping && !mapped) {
            const missing = option(mapping, "原对应字段不可用，请重新选择"); missing.disabled = true; mappingSelect.add(missing);
          }
          mappingSelect.value = mapping || "";
          mappingSelect.onchange = () => { setPreference("mappings", field.id, mappingSelect.value); draw(); remember(); };
          const details = element("details"); details.append(element("summary", "调整字段对应"), mappingSelect); row.append(details);
        }
        const requireUnique = ["checks", "choices", "mappings"].some(key => preferences.restoredBindings?.[key]?.[field.id] ||
          (key === "choices" && preferences.restoredBindings?.choices?.[first.id]));
        const item = { check, value, label: field.label, fingerprint: field.fingerprint, requireUnique, status, blocked: reason,
          maxLength: field.constraints?.maxLength ?? null, hint: [field.constraints?.required ? "必填" : "", field.constraints?.hint].filter(Boolean).join(" · ") };
        if (!field.reason && !choiceReason && resumeReady) {
          const details = element("div"), editor = element("textarea"); editor.rows = 4; editor.value = value;
          details.hidden = true; details.id = "edit-field-" + field.id;
          const editButton = button("修改本次填写", () => {
            details.hidden = !details.hidden; editButton.setAttribute("aria-expanded", String(!details.hidden));
            if (!details.hidden) editor.focus();
          });
          editButton.setAttribute("aria-expanded", "false"); editButton.setAttribute("aria-controls", details.id);
          editor.setAttribute("aria-label", field.label + "本次填写内容");
          item.retry = button(fillFailures.has(field.id) ? "重试此项" : "填入此项", () => fillFields([field.id]));
          editor.oninput = () => {
            item.value = editor.value; item.blocked = editor.value ? "" : "待手填";
            fieldEdits.set(field.id, { signature, value: editor.value });
            const next = fieldValue(field.label, editor.value); preview.replaceWith(next); preview = next;
            check.checked = preferences.checks[field.id] !== false && Boolean(editor.value); queuePreflight();
          };
          details.append(element("p", "仅调整本页填写内容，保留所选简历版本作为来源。", "muted"), editor, item.retry); row.append(editButton, details);
        }
        selection.set(field.id, item); rows.append(row);
      }
      queuePreflight();
    }
    choice.onchange = () => {
      const selected = choice.value === "" ? undefined : candidates[Number(choice.value)];
      const id = selected ? groupId(selected) : "";
      setPreference("choices", first.id, candidates.filter(g => groupId(g) === id).length === 1 ? id : "");
      draw(); remember();
    };
    draw(); box.append(rows); container.append(box);
  }
  queuePreflight();
  const links = byId("frames"); links.replaceChildren();
  for (const url of frames) links.append(button("打开嵌入页 · " + new URL(url).hostname, () => command("openFrame", { url })));
}
async function scan() {
  const result = await command("scan");
  fields = result.fields; frames = result.frames; history = result.history || [];
  documentToken = result.documentToken; reconcilePreferences(result.ambiguous); remember();
  previousSources = result.previousSources || previousSources;
  if (result.draft) {
    draft = result.draft;
    if (draft.blocked?.length) { draftWatching = false; draftPaused = "草稿字段曾出现重复，请手动核对"; }
    renderDraft();
  }
  renderFields(); renderApplication();
}
async function loadResume() {
  const seq = ++loading;
  resumeReady = false;
  pendingDownload = null; byId("export-review").hidden = true;
  groups = []; renderLibrary(); renderFields(); renderApplication(); notice();
  const id = Number(byId("resume").value), version = Number(byId("version").value) || null;
  remember();
  if (!id) return;
  try {
    await saveQueue;
    if (loading !== seq) return;
    const result = await command("resume", { id, version });
    if (loading !== seq) return;
    groups = result.groups; resumeReady = true; renderLibrary(); renderFields(); renderApplication();
    if (groups.length && !fields.length) tab(false);
  } catch (error) { if (seq === loading) notice(error.message, true); }
}
function versions(preferred) {
  const resume = resumes.find(r => r.id === Number(byId("resume").value));
  const select = byId("version"); select.replaceChildren(option("", resume ? "已保存草稿" : "请选择简历")); select.disabled = !resume;
  const published = (resume?.versions || []).filter(v => v.id > 0).sort((a, b) => b.version - a.version);
  for (const v of published) select.add(option(String(v.id), "V" + v.version + " · " + v.name));
  select.value = preferred !== undefined ? String(preferred ?? "") : String(published[0]?.id ?? "");
  return loadResume();
}
async function start() {
  const priorFollowup = followupKey();
  ++followupSequence; followupNeedsRefresh = true; lockFollowup();
  followupNotice("");
  byId("followup-context").textContent = ""; byId("followup-tasks").replaceChildren(); byId("followup-interviews").replaceChildren();
  lockAnswers(true);
  try {
    notice("正在读取本机看板…"); await scan();
    const result = await command("catalog");
    const priorId = Number(byId("resume").value), priorVersion = byId("version").value;
    resumes = result.resumes; app = result.app;
    sourceScope = result.sourceScope;
    if (priorFollowup !== followupKey()) { byId("task-title").value = ""; byId("task-due").value = ""; }
    previousSources = result.previousSources || [];
    byId("analysis-content").replaceChildren();
    targetTabId = result.tabId;
    byId("side-open").hidden = sidePanel || !targetTabId;
    byId("page-context").hidden = !sidePanel;
    byId("page-context").textContent = result.href || "";
    if (!ready && result.preferences) preferences = { checks: {}, choices: {}, mappings: {}, ...result.preferences };
    reconcilePreferences();
    ready = true;
    byId("continue").hidden = !result.continuation;
    byId("continue").title = result.continuation ? "继续来自 " + result.continuation + " 的申请及简历版本" : "";
    const select = byId("resume"); select.replaceChildren(option("", "选择简历"));
    for (const r of resumes) select.add(option(String(r.id), r.title));
    const preferred = priorId || preferences.resume || app?.resume_id;
    select.value = String(preferred || (resumes.length === 1 ? resumes[0].id : ""));
    byId("connection").hidden = true;
    await versions(priorId ? priorVersion : preferences.resume ? preferences.version : app?.resume_id ? app.resume_version_id : undefined);
    await loadLocal();
    if (app) void loadFollowup();
    if (!resumes.length) { notice("看板中还没有简历"); byId("connection").hidden = false; }
    return true;
  } catch (error) { byId("connection").hidden = false; notice(error.message, true); return false; }
  finally { lockAnswers(false); }
}
byId("resume").onchange = () => versions();
byId("version").onchange = loadResume;
byId("form-tab").onclick = () => tab(true);
byId("copy-tab").onclick = () => tab(false);
byId("answer-tab").onclick = () => tab("answer");
byId("draft-auto").onchange = renderDraft;
byId("draft-application").onchange = renderDraft;
byId("draft-resume").onclick = async () => {
  const candidate = draftApplications.find(item => String(item.id) === byId("draft-application").value);
  if (writing || !candidate) return;
  if (candidate.id === null && (!app || !confirm(`将这份未关联草稿认领到 ${app.company} · ${app.role}？原草稿会保留。`))) return;
  writing = true; draftWatching = false; lockSource(true); lockAnswers(true);
  try {
    await command("resumeDraft", { id: candidate.id, revision: candidate.revision, applicationId: app?.id });
    if (await start()) notice(candidate.id === null ? "已认领草稿，请核对后点击「恢复草稿」。" : "已关联所选岗位，请核对后点击「恢复草稿」。");
  } catch (error) { notice(error.message, true); }
  finally { writing = false; lockSource(false); lockAnswers(false); renderFields(); renderApplication(); }
};
byId("answer-cancel").onclick = resetAnswer;
byId("answer-new").onclick = () => { resetAnswer(); byId("answer-editor").hidden = false; byId("answer-question").focus(); };
byId("answer-text").oninput = () => { byId("answer-length").textContent = byId("answer-text").value.length + " / 10000 字"; };
byId("answer-save").onclick = async () => {
  byId("answer-save").disabled = true;
  byId("answer-save").textContent = "正在保存…";
  lockAnswers(true);
  try {
    answers = await command("saveAnswer", { id: editingAnswer?.id, revision: editingAnswer?.revision,
      question: byId("answer-question").value, text: byId("answer-text").value, target: byId("answer-target").value });
    resetAnswer(); renderAnswers(); notice("已保存回答");
  } catch (error) { notice(error.message, true); }
  finally {
    lockAnswers(false);
    byId("answer-save").disabled = false; byId("answer-save").textContent = "保存回答";
  }
};
byId("answer-reload").onclick = async () => {
  byId("answer-reload").disabled = true; byId("answer-reload").textContent = "正在读取…";
  lockAnswers(true);
  try { answers = await command("answers"); resetAnswer(); renderAnswers(); notice("已重新读取回答"); }
  catch (error) { notice(error.message, true); }
  finally {
    lockAnswers(false);
    byId("answer-reload").disabled = false; byId("answer-reload").textContent = "重新读取回答";
  }
};
for (const [id, action] of [["draft-save", "saveDraft"], ["draft-load", "draft"], ["draft-delete", "deleteDraft"], ["draft-restore", "restoreDraft"]]) {
  byId(id).onclick = async () => {
    if (writing || (action === "deleteDraft" && !confirm("清除本页保存的草稿？"))) return;
    writing = true; draftWatching = false; lockSource(true);
    try {
      // A background snapshot may have observed fields the panel has never seen.
      // Reconcile before acknowledging ambiguity so stale mappings cannot return.
      if (action === "saveDraft") await scan();
      await saveQueue;
      const result = await command(action);
      if (action === "restoreDraft") {
        history = result.history;
        draft = result.draft || draft;
        if (result.preferences) {
          preferences = { checks: {}, choices: {}, mappings: {}, ...result.preferences }; reconcilePreferences();
          byId("resume").value = String(preferences.resume || ""); await versions(preferences.version);
        }
        await scan(); showResults(result.results);
        draftWatching = !draft?.blocked?.length && result.results.every(item => !item.reason);
        draftPaused = draftWatching ? "" : "部分字段尚未恢复";
        notice(`已恢复 ${result.results.filter(item => !item.reason).length} 项，请核对网页内容。`);
      } else {
        draft = result;
        draftWatching = action === "saveDraft" && !draft?.blocked?.length;
        draftPaused = draft?.blocked?.length ? "草稿字段曾出现重复，请手动核对" : "";
        if (action === "draft") await loadDraft();
        notice(action === "saveDraft" ? "草稿已保存，关闭浏览器后仍可恢复。" : action === "deleteDraft" ? "草稿已清除" : "已重新读取草稿");
      }
      renderDraft();
    } catch (error) { draftPaused = error.message; notice(error.message, true); }
    finally { writing = false; lockSource(false); renderDraft(); renderFields(); renderApplication(); }
  };
}
setInterval(async () => {
  if (!draftWatching || !byId("draft-auto").checked || !ready || writing || downloading || draftSaving) return;
  draftSaving = true;
  try {
    await saveQueue;
    if (!draftWatching || !byId("draft-auto").checked || !ready || writing || downloading) return;
    draft = await command("saveDraft", { automatic: true });
    if (draft.blocked?.length) { draftWatching = false; draftPaused = "草稿字段曾出现重复，请手动核对"; }
    renderDraft();
  }
  catch (error) { draftWatching = false; draftPaused = error.message; renderDraft(); notice("自动保存已暂停：" + error.message, true); }
  finally { draftSaving = false; }
}, 2000);
byId("retry").onclick = start;
byId("side-open").onclick = () => chrome.sidePanel.open({ tabId: targetTabId }).catch(error => notice(error.message, true));
byId("capture").onclick = async () => {
  const button = byId("capture"), status = byId("capture-status");
  if (button.disabled) return;
  button.disabled = true; status.hidden = false; status.dataset.error = "false"; status.removeAttribute("role");
  status.textContent = "正在读取职位信息…";
  try {
    const result = await command("capture");
    status.textContent = "已打开看板，请核对职位信息后保存。" + (result?.warning ? " " + result.warning : "");
  }
  catch (error) { status.dataset.error = "true"; status.setAttribute("role", "alert"); status.textContent = "保存失败：" + error.message; }
  finally { button.disabled = false; }
};
async function download(source, format, confirmedIssueIds) {
  if (downloading) return;
  downloading = true; lockSource(true); renderApplication();
  byId("export-review").hidden = true; pendingDownload = null;
  try {
    const result = await command("download", { id: source.resume, version: source.version, format, filename: source.label, confirmedIssueIds });
    if (result.review) {
      pendingDownload = { source, format };
      byId("export-source").textContent = source.label + " · " + format.toUpperCase();
      const container = byId("export-issues"); container.replaceChildren();
      const checks = [], hasPlaceholder = result.review.some(issue => issue.kind !== "unconfirmed_metric");
      const update = () => { byId("export-confirm").disabled = hasPlaceholder || !checks.length || checks.some(check => !check.checked); };
      for (const issue of result.review) {
        const row = element("div", undefined, "field");
        row.append(element("strong", [issue.moduleLabel, issue.entryLabel].filter(Boolean).join(" · ")),
          element("p", issue.context || issue.excerpt, "value"), element("p", issue.message, "muted"));
        if (issue.kind === "unconfirmed_metric") {
          const label = element("label"), check = element("input"); check.type = "checkbox"; check.value = issue.id;
          check.onchange = update; checks.push(check); label.append(check, "已核实数字：" + issue.excerpt); row.append(label);
        }
        container.append(row);
      }
      update(); byId("export-review").hidden = false;
      notice(hasPlaceholder ? "请回到简历修改占位内容并重新发布，再下载新版本。" : "请逐项核实数字后继续下载。", true);
    } else notice("已发起下载：" + source.label + "." + format);
  }
  catch (error) { notice(error.message, true); }
  finally { downloading = false; lockSource(false); renderApplication(); }
}
for (const format of ["pdf", "docx"]) byId(format).onclick = () => download(currentSource(), format);
byId("export-cancel").onclick = () => { pendingDownload = null; byId("export-review").hidden = true; notice(); };
byId("export-confirm").onclick = () => {
  if (!pendingDownload || !sameSource(pendingDownload.source, currentSource())) return;
  const ids = [...byId("export-issues").querySelectorAll("input:checked")].map(input => input.value);
  void download(pendingDownload.source, pendingDownload.format, ids);
};
byId("preparation").onclick = () => command("preparation").catch(error => notice(error.message, true));
byId("analysis-load").onclick = async () => {
  byId("analysis-load").disabled = true;
  try {
    const result = await command("analysis"); const content = byId("analysis-content"); content.replaceChildren();
    content.append(element("p", "以下分析采用看板中关联的 JD 和简历发布版，可在投递准备页更新。", "muted"));
    if (result.portrait) {
      content.append(element("h3", "岗位要求"));
      for (const skill of result.portrait.mustSkills || []) content.append(element("p", skill.name + "：" + skill.why));
    }
    if (result.diagnosis) {
      content.append(element("h3", "简历匹配度 " + result.diagnosis.match + "/10"), element("p", result.diagnosis.summary));
      for (const section of result.diagnosis.modules || []) {
        if (section.gaps) content.append(element("p", section.label + "：" + section.gaps));
        for (const suggestion of section.suggestions || []) content.append(element("p", suggestion.reason));
      }
    }
    if (!result.portrait && !result.diagnosis) content.append(element("p", "暂无与当前 JD 和发布版一致的分析，可在投递准备页生成。", "muted"));
    notice("已读取当前投递的分析");
  } catch (error) { notice(error.message, true); }
  finally { byId("analysis-load").disabled = false; }
};
byId("continue").onclick = async () => {
  lockAnswers(true);
  try { await command("continue"); ready = false; byId("resume").value = ""; await start(); }
  catch (error) { notice(error.message, true); }
  finally { lockAnswers(false); }
};
byId("login").onclick = () => command("login").catch(e => notice(e.message, true));
byId("scan").onclick = () => scan().then(() => notice("已重新识别当前页"), e => notice(e.message, true));
async function fillFields(ids) {
  if (writing || !resumeReady) return;
  const entries = [...selection].filter(([id, item]) => (ids ? ids.includes(id) : item.check.checked) && item.value && !item.blocked && !item.issue && !item.pending)
    .map(([id, item]) => ({ id, value: item.value, fingerprint: item.fingerprint, requireUnique: item.requireUnique }));
  if (!entries.length) return;
  writing = true; byId("fill").disabled = true; lockSource(true);
  try {
    const result = await command("fill", { entries, source: currentSource() });
    history = result.history;
    for (const resultItem of result.results) {
      if (resultItem.reason) fillFailures.set(resultItem.id, { ...resultItem, label: selection.get(resultItem.id)?.label });
      else fillFailures.delete(resultItem.id);
    }
    const issues = result.results.filter(r => r.reason);
    const summary = issues.map(r => selection.get(r.id)?.label + " · " + r.reason).join("，");
    await scan();
    for (const id of fillFailures.keys()) if (!fields.some(field => field.id === id)) fillFailures.delete(id);
    showResults([...fillFailures.values()]); notice(`已填入 ${result.results.length - issues.length} 项` + (summary ? "；" + summary : ""));
  } catch (error) { notice(error.message, true); }
  finally { writing = false; lockSource(false); renderFields(); renderApplication(); }
}
byId("fill").onclick = () => fillFields();
function lockSource(locked) {
  locked = locked || writing || downloading;
  byId("resume").disabled = locked;
  byId("version").disabled = locked || !byId("resume").value;
  byId("scan").disabled = locked;
  byId("fields").inert = locked;
  for (const id of ["draft-save", "draft-load"]) byId(id).disabled = locked;
  renderDraft();
}
byId("undo").onclick = async () => {
  if (writing) return;
  writing = true; renderApplication();
  try {
    const result = await command("undo"); history = result.history;
    await scan();
    const issues = result.results.filter(r => r.reason);
    notice(`已撤销 ${result.results.length - issues.length} 项` + (issues.length ? "；" + issues.map(r => r.label + " · " + r.reason).join("，") : ""));
  } catch (error) { notice(error.message, true); }
  finally { writing = false; renderFields(); renderApplication(); }
};
byId("mark").onclick = () => {
  if (sourceConflict()) return;
  confirmation = { id: app.id, updated: app.updated_at, resume: Number(byId("resume").value), version: Number(byId("version").value) };
  byId("confirm-text").textContent = app.company + " · " + app.role + "\n" + byId("resume").selectedOptions[0].text + " · " + byId("version").selectedOptions[0].text;
  byId("confirm").hidden = false; byId("mark").hidden = true;
};
byId("cancel").onclick = renderApplication;
byId("commit").onclick = async () => {
  if (!confirmation) return;
  const selected = confirmation;
  byId("commit").disabled = true;
  lockSource(true); lockAnswers(true);
  try {
    await command("mark", selected);
    await start(); notice("已标记为已投递");
  } catch (error) { byId("connection").hidden = false; byId("confirm").hidden = true; notice(error.message, true); }
  finally { byId("commit").disabled = false; lockSource(false); lockAnswers(false); }
};
void start();
