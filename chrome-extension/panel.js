const byId = id => document.getElementById(id);
const ticket = location.hash.slice(1);
let resumes = [], app = null, groups = [], fields = [], frames = [], selection = new Map(), loading = 0;
let writing = false;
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
document.addEventListener("scroll", event => { if (!preview.contains(event.target)) hidePreview(); }, true);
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
  byId("form-pane").hidden = !form; byId("copy-pane").hidden = form;
  byId("form-tab").setAttribute("aria-selected", String(form)); byId("copy-tab").setAttribute("aria-selected", String(!form));
}
function renderApplication() {
  byId("application").hidden = !app;
  byId("confirm").hidden = true;
  if (!app) return;
  const done = Boolean(app.submitted_at || app.stage !== "interested");
  byId("job").textContent = app.company + " · " + app.role + (app.submitted_at ? " · 已记录投递" : "");
  byId("mark").hidden = done;
  byId("mark").disabled = !groups.length || !Number(byId("version").value);
  byId("mark").title = byId("mark").disabled ? "请选择本次投递使用的发布版" : "";
}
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
  const insert = async value => { const reason = await command("current", { value }); notice(reason || "已填入当前输入框", Boolean(reason)); };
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
function renderFields() {
  hidePreview();
  const container = byId("fields"); container.replaceChildren(); selection = new Map();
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
  const update = () => { byId("fill").disabled = writing || ![...selection.values()].some(item => item.check.checked && item.value); };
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
        const value = selected?.fields.find(f => f.key === field.key)?.value || "";
        const exact = text => text.toLowerCase().replace(/\s+/g, "");
        const optionMissing = field.kind === "select" && value && field.options.filter(o => exact(o) === exact(value)).length !== 1;
        const reason = field.reason || (optionMissing ? "选项不匹配" : "") ||
          (!value ? (needsChoice && !selected && field.key ? "待选择简历条目" : "待手填") : "");
        check.checked = Boolean(value && !reason); check.disabled = Boolean(reason);
        check.onchange = update; label.append(check, document.createTextNode(field.label));
        row.append(label, reason ? element("div", reason, "muted") : fieldValue(field.label, value));
        selection.set(field.id, { check, value, label: field.label }); rows.append(row);
      }
      update();
    }
    choice.onchange = draw; draw(); box.append(rows); container.append(box);
  }
  update();
  const links = byId("frames"); links.replaceChildren();
  for (const url of frames) links.append(button("打开嵌入页 · " + new URL(url).hostname, () => command("openFrame", { url })));
}
async function scan() {
  const result = await command("scan");
  fields = result.fields; frames = result.frames; renderFields();
}
async function loadResume() {
  const seq = ++loading;
  groups = []; renderLibrary(); renderFields(); renderApplication(); notice();
  const id = Number(byId("resume").value), version = Number(byId("version").value) || null;
  if (!id) return;
  try {
    const result = await command("resume", { id, version });
    if (loading !== seq) return;
    groups = result.groups; renderLibrary(); renderFields(); renderApplication();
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
  try {
    notice("正在读取本机看板…"); await scan();
    const result = await command("catalog");
    const priorId = Number(byId("resume").value), priorVersion = byId("version").value;
    resumes = result.resumes; app = result.app;
    const select = byId("resume"); select.replaceChildren(option("", "选择简历"));
    for (const r of resumes) select.add(option(String(r.id), r.title));
    const preferred = app?.resume_id || priorId;
    select.value = String(preferred || (resumes.length === 1 ? resumes[0].id : ""));
    byId("connection").hidden = true;
    await versions(app?.resume_id ? app.resume_version_id : priorId ? priorVersion : undefined);
    if (!resumes.length) { notice("看板中还没有简历"); byId("connection").hidden = false; }
  } catch (error) { byId("connection").hidden = false; notice(error.message, true); }
}
byId("resume").onchange = () => versions();
byId("version").onchange = loadResume;
byId("form-tab").onclick = () => tab(true);
byId("copy-tab").onclick = () => tab(false);
byId("retry").onclick = start;
byId("login").onclick = () => command("login").catch(e => notice(e.message, true));
byId("scan").onclick = () => scan().then(() => notice("已重新识别当前页"), e => notice(e.message, true));
byId("fill").onclick = async () => {
  if (writing) return;
  const entries = [...selection].filter(([, item]) => item.check.checked && item.value).map(([id, item]) => ({ id, value: item.value }));
  if (!entries.length) return;
  writing = true; byId("fill").disabled = true;
  try {
    const result = await command("fill", { entries });
    const issues = result.filter(r => r.reason);
    const summary = issues.map(r => selection.get(r.id)?.label + " · " + r.reason).join("，");
    await scan(); notice(`已填入 ${result.length - issues.length} 项` + (summary ? "；" + summary : ""));
  } catch (error) { notice(error.message, true); }
  finally { writing = false; renderFields(); }
};
byId("mark").onclick = () => {
  byId("confirm-text").textContent = app.company + " · " + app.role + "\n" + byId("resume").selectedOptions[0].text + " · " + byId("version").selectedOptions[0].text;
  byId("confirm").hidden = false; byId("mark").hidden = true;
};
byId("cancel").onclick = renderApplication;
byId("commit").onclick = async () => {
  byId("commit").disabled = true;
  try {
    await command("mark", { id: app.id, updated: app.updated_at, resume: Number(byId("resume").value), version: Number(byId("version").value) });
    await start(); notice("已标记为已投递");
  } catch (error) { byId("connection").hidden = false; byId("confirm").hidden = true; notice(error.message, true); }
  finally { byId("commit").disabled = false; }
};
void start();
