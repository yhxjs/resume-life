// All references to page controls stay in Chrome's isolated content-script world.
(() => {
  if (globalThis.resumeLifeFormInstalled) return;
  globalThis.resumeLifeFormInstalled = true;
  let host, ticket, lastFocused, pageUrl, panelFrame;
  function dismissPreview() {
    if (host?.isConnected) panelFrame.contentWindow.postMessage({ channel: "resume-life:preview", ticket, action: "dismiss" }, new URL(chrome.runtime.getURL("panel.html")).origin);
  }
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") dismissPreview();
  }, true);
  document.addEventListener("pointerover", event => {
    if (event.target !== host) dismissPreview();
  }, true);
  const controls = new Map();
  const elementIds = new WeakMap();
  const historyTargets = new WeakMap();
  const snapshotTargets = new WeakMap();
  const observedAmbiguous = new Set();
  let fieldFingerprints = new WeakMap();
  const sensitiveFingerprints = new Set();
  const documentToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
  let controlSequence = 0;
  let history = [];
  const listening = new WeakSet();
  const bossRecruitment = /(^|\.)zhipin\.com$/.test(location.hostname);
  const bossEducationSelector = "#education.resume-education .item-form";
  const bossFormSelector = bossEducationSelector + ",#history.resume-workExpList .item-form,#project.resume-projectExpList .item-form";
  const bossEntrySelections = new WeakMap(), bossFormEntries = new WeakMap();
  let bossFormSequence = 0;
  const selector = 'input,textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"],[role="combobox"]' +
    (bossRecruitment ? "," + bossEducationSelector + " .scope-selecter > .scope-select.ui-select-single > .ui-select-selection" : "");
  const domesticRecruitment = /(^|\.)(zhipin|liepin)\.com$/.test(location.hostname);
  const sectionsSelector = "fieldset,section,[role=group],.resume-section,.resume-block,.resume-item";
  const loginSelector = '[class*="login"],[class*="signin"],[class*="sign-in"],[id*="login"],form[action*="login"],.sign-form,.sign-content';
  const loginScopeSelector = sectionsSelector + ",form,dialog,[role=dialog]," + loginSelector;
  const clean = text => (text || "").replace(/[\s*＊:：()（）_-]+/g, "").toLowerCase();
  const rules = [
    ["basic", "name", /^(姓名|中文名|真实姓名|fullname|name|yourname)$/],
    ["basic", "phone", /^(手机|手机号|手机号码|联系电话|联系方式|移动电话|phone|mobile|tel|phonenumber|mobilephone)$/],
    ["basic", "email", /^(电子邮件|电子邮箱|联系邮箱|邮箱|邮箱地址|email|emailaddress)$/],
    ["basic", "location", /^(现居住地|居住地|现居地|现居城市|当前居住城市|所在城市|currentcity|currentlocation)$/],
    ["basic", "links", /^(个人网站|个人主页|个人链接|个人作品链接|website|portfolio)$/],
    ["basic", "birthday", /^(生日|出生日期|出生年月|出生年月日|birthday|dateofbirth|dob)$/],
    ["basic", "gender", /^(性别|gender|sex)$/],
    ["basic", "age", /^(年龄|age)$/],
    ["education", "school", /^(学校|学校名称|院校|院校名称|毕业院校|毕业学校|school|university|schoolname)$/],
    ["education", "field", /^(所学专业|专业|专业名称|major|fieldofstudy)$/],
    ["education", "degree", /^(学历|最高学历|degree|educationlevel)$/],
    ["work", "company", /^(公司|公司名|公司名称|工作单位|实习单位|雇主|company|companyname|employer)$/],
    ["work", "title", /^(职位|岗位|担任职务|职位名称|职务|岗位名称|jobtitle|position)$/],
    ["projects", "project", /^(项目名称|项目名|projectname)$/],
    ["projects", "role", /^(项目角色|项目职务|项目职责角色|projectrole)$/],
    ["skills", "skills", /^(技能|专业技能|技能特长|skills)$/],
    ["summary", "summary", /^(个人优势|自我评价|个人简介|自我介绍|summary|personalstatement)$/],
    ["education", "start", /^(入学时间|入学年月|入学日期|入学年份)$/],
    ["education", "end", /^(毕业时间|毕业年月|毕业日期|毕业年份)$/],
    ["work", "start", /^(入职时间|入职日期|入职年月)$/],
    ["work", "end", /^(离职时间|离职日期|离职年月)$/],
    ["education", "description", /^(在校经历|在校表现|教育描述|教育经历描述)$/],
    ["work", "description", /^(工作内容|工作职责|工作描述|职责描述|工作业绩|实习内容|实习描述|jobdescription)$/],
    ["projects", "description", /^(项目描述|项目介绍|项目职责|项目业绩|projectdescription)$/],
    ["", "start", /^(开始时间|开始日期|开始年月|起始时间|startdate|from)$/],
    ["", "end", /^(结束时间|结束日期|结束年月|截止时间|enddate|to)$/],
    ["", "description", /^(描述|经历描述|description|responsibilities)$/],
  ];
  const protect = /验证码|校验码|密码|证件|身份证|授权|隐私|同意|声明|紧急联系人|推荐人|captcha|password|verificationcode|onetimecode|smscode|consent|referee|emergencycontact/i;
  const nonText = /^(hidden|password|file|checkbox|radio|button|submit|reset|image|color|range|search)$/;
  function visible(el) {
    if (!el.isConnected || !el.getClientRects().length || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) return false;
    const frame = el.ownerDocument.defaultView.frameElement;
    return !frame || visible(frame);
  }
  function bossEntryScope(el) {
    const form = bossRecruitment && el.closest(bossFormSelector);
    if (!form) return null;
    const section = form.closest(sectionsSelector), selection = bossEntrySelections.get(section);
    const rows = [...section.querySelectorAll(":scope > .item-primary > ul > li")];
    const ids = rows.map(row => row.getAttribute("data-scroll") || "");
    const list = JSON.stringify(ids.slice().sort());
    const saved = bossFormEntries.get(form);
    if (saved && saved.selection === selection && saved.list === list) return saved.scope;
    let scope;
    if (selection?.id && ids.filter(id => id === selection.id).length === 1) scope = ["entry", selection.id];
    else if (selection?.adding || (!selection && /^添加/.test(form.querySelector("h3.title")?.textContent.trim()))) {
      // The same unfinished addition can recover after reload, until the saved list changes.
      if (ids.every(Boolean) && new Set(ids).size === ids.length) scope = ["adding", list];
    }
    // Without a unique record, never carry this editor's draft into another editor or reload.
    scope ||= ["unbound", documentToken, ++bossFormSequence];
    bossFormEntries.set(form, { selection, list, scope });
    return scope;
  }
  function bossControl(el) {
    if (!bossRecruitment || !el.closest(bossFormSelector)) return null;
    const root = el.closest(".ui-cascader,.ui-suggest,.scope-select,.datepicker-wrap,.skill-tag-selecter,.industry-container") || (el.readOnly && el.closest(".input-wrap"));
    if (!root) return null;
    if (el.tagName === "INPUT" && el.type === "text") {
      if (root.matches(".ui-cascader")) return { root, kind: "degree" };
      if (root.matches(".ui-suggest")) return { root, kind: "suggest" };
      if (root.matches(".industry-container")) return { root, kind: "industry" };
      if (root.matches(".datepicker-wrap")) {
        const siblings = [...root.parentElement.querySelectorAll(":scope > .datepicker-wrap")];
        return { root, kind: root.parentElement.matches(".date-scope") && siblings.length === 2 ? "month" : "unsupported", index: siblings.indexOf(root) };
      }
      if (root.matches(".skill-tag-selecter,.input-wrap")) return { root, kind: "unsupported" };
    }
    if (el.matches(".ui-select-selection") && root.matches(".scope-select")) {
      const siblings = [...root.parentElement.querySelectorAll(":scope > .scope-select")];
      return { root, kind: siblings.length === 2 ? "year" : "unsupported", index: siblings.indexOf(root) };
    }
    return null;
  }
  function fieldInfo(el) {
    const boss = bossControl(el), bossForm = bossRecruitment && el.closest(bossFormSelector);
    const root = el.getRootNode();
    const labelled = (el.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => root.getElementById?.(id)?.textContent || "").join(" ").trim();
    const item = el.closest(".ant-form-item,.el-form-item,.form-item,.form-group,[data-field]" + (domesticRecruitment ? ",.form-row,.ant-c-form-item" : ""));
    const caption = (el.labels?.[0] || el.closest("label") || item?.querySelector("label,.label,.ant-form-item-label" +
      (domesticRecruitment ? ",.item-label,.form-label,.ant-c-form-item-label" : "")))?.cloneNode(true);
    caption?.querySelectorAll(selector).forEach(control => control.remove());
    const dateLabel = boss?.kind === "year" ? boss.index ? "毕业年份" : "入学年份" : boss?.kind === "month"
      ? el.closest("#history") ? boss.index ? "离职时间" : "入职时间" : boss.index ? "结束时间" : "开始时间" : "";
    const label = (el.getAttribute("aria-label") || labelled || dateLabel || caption?.textContent ||
      el.placeholder || el.name || el.id || "未命名字段").trim().slice(0, 160);
    const section = el.closest(sectionsSelector);
    const heading = (bossForm && bossForm.querySelector("h3.title")?.textContent) || section?.querySelector("legend,h2,h3,h4,.section-title")?.textContent || section?.getAttribute("aria-label") || "";
    const scope = /教育|学历|education/i.test(heading) ? "education" : /项目|project/i.test(heading) ? "projects" : /工作|实习|work|employment/i.test(heading) ? "work" : "";
    const loginScope = el.closest(loginScopeSelector) || el.form;
    // A hidden or separately grouped login must not classify the entire application form as credentials.
    const login = /(?:^|\s)username(?:\s|$)/i.test(el.autocomplete || "") || el.closest(loginSelector) ||
      [...(loginScope?.querySelectorAll('input[type="password"],input[autocomplete~="current-password" i],input[autocomplete~="new-password" i]') || [])]
        .some(password => visible(password) && (password.closest(loginScopeSelector) || password.form) === loginScope);
    const denied = Boolean(login) || protect.test(clean([label, el.name, el.autocomplete, heading].join(" ")));
    const search = clean(bossForm ? label.replace(/[（(]选填[）)]\s*$/, "") : label).replace(/^(请输入|请填写|请选择|填写|选择)(您的|你的)?/, "");
    // BOSS has separate description and optional achievement fields. Do not copy one into both.
    const rule = bossForm && /^(工作业绩|项目业绩)$/.test(search) ? null : rules.find(([, , regex]) => regex.test(search));
    let type = rule?.[0] || scope, key = rule?.[1] || "";
    if (scope === "projects" && /^(角色|职位|职务|role)$/.test(search)) { type = scope; key = "role"; }
    const combo = Boolean(boss) || el.getAttribute("role") === "combobox" || Boolean(el.closest('.ant-select,.el-select,[aria-haspopup=listbox]' + (domesticRecruitment ? ',.ant-c-select,.dropdown-select' : '')));
    const custom = combo || Boolean(el.closest('.ant-picker,.el-date-editor' + (domesticRecruitment ? ',.ant-c-picker' : '')));
    const supportedCombo = boss ? boss.kind !== "unsupported" : combo && Boolean(el.getAttribute("aria-controls") || el.getAttribute("aria-owns"));
    const datePattern = el.placeholder?.match(/^(YYYY|yyyy)[-/.](MM|mm)(?:[-/.](DD|dd))?$/);
    const supportedDate = !combo && custom && datePattern && el.tagName === "INPUT" && !el.readOnly;
    const value = valueOf(el);
    const hasValue = el.tagName === "SELECT"
      ? Boolean(el.value && !/^(请选择|请选择.*|select|please select.*)$/i.test(el.selectedOptions[0]?.textContent?.trim() || ""))
      : Boolean(value?.trim() && !(combo && /^(请选择.*|select|please select.*)$/i.test(value.trim())));
    let reason = "";
    if (denied) reason = "本人填写";
    else if (el.disabled || el.matches(":disabled") || (el.readOnly && !supportedCombo && !boss) || el.closest('[aria-readonly=true],[aria-disabled=true]') ||
      (boss && boss.root.matches(".ui-select-disabled,.ui-cascader-disabled"))) reason = "只读";
    else if ((custom && !supportedCombo && !supportedDate) || (el.tagName === "SELECT" && el.multiple)) reason = "请手动选择";
    else if (hasValue) reason = "已有内容";
    const counter = bossForm && el.parentElement?.querySelector(":scope > .suffix-counter")?.textContent.match(/^\s*\d+\s*\/\s*(\d+)\s*$/);
    return { label, type, key, reason, heading: heading.trim().slice(0, 60), kind: supportedCombo ? "combobox" : supportedDate ? datePattern[3] ? "custom-date" : "custom-month" : el.tagName === "SELECT" ? "select" : el.type || "text",
      constraints: { maxLength: el.maxLength >= 0 ? el.maxLength : counter ? Number(counter[1]) : null, minLength: el.minLength > 0 ? el.minLength : null,
        required: Boolean(el.required || el.getAttribute("aria-required") === "true" || (bossForm && item?.classList.contains("form-item-required"))),
        hint: el.title || (boss?.kind === "degree" ? "请明确学制，例如：本科 / 全日制" : boss?.kind === "year" ? "此处只选年份，简历年月将取年份" :
          boss?.kind === "month" ? boss.index ? "填写年月或至今" : "填写年月，例如：2024-03" :
          boss?.kind === "industry" ? "填写行业名称，例如：计算机软件" : datePattern ? el.placeholder : "") },
      options: el.tagName === "SELECT" ? Array.from(el.options).filter(o => !o.disabled && !o.parentElement?.disabled).map(o => o.textContent.trim()) : [] };
  }
  const observations = () => ({ ambiguous: [...observedAmbiguous], sensitive: [...sensitiveFingerprints] });
  function redactHistory(batches) {
    for (const batch of batches) for (const entry of batch.entries) {
      if (!entry.redacted && !sensitiveFingerprints.has(entry.fingerprint)) continue;
      sensitiveFingerprints.add(entry.fingerprint);
      delete entry.before; delete entry.value; delete entry.pending; delete entry.unsettled; delete entry.unconfirmed;
      entry.redacted = true;
    }
  }
  function scan(draftValues = [], savedHistory, preserveHistory = false, sensitive = []) {
    for (const fingerprint of sensitive) sensitiveFingerprints.add(fingerprint);
    for (const batch of savedHistory || []) for (const entry of batch.entries) {
      if (entry.redacted) sensitiveFingerprints.add(entry.fingerprint);
    }
    redactHistory(history);
    if (savedHistory?.length) {
      redactHistory(savedHistory);
      const entryKey = (batch, entry) => JSON.stringify([batch.source, { ...entry, unique: false }]);
      const invalid = new Set(savedHistory.flatMap(batch => batch.entries.filter(entry => entry.unique === false)
        .map(entry => entryKey(batch, entry))));
      for (const batch of history) for (const entry of batch.entries) {
        if (invalid.has(entryKey(batch, entry))) entry.unique = false;
      }
      // Recovered documents may have used different versions for the same field.
      const key = (batch, entry) => preserveHistory ? entryKey(batch, entry) : entry.fingerprint;
      const current = new Set(history.flatMap(batch => batch.entries.map(entry => key(batch, entry))));
      const recovered = [];
      for (const batch of savedHistory) {
        const entries = batch.entries.filter(entry => !current.has(key(batch, entry)));
        if (entries.length) recovered.push({ ...batch, entries });
      }
      history = [...recovered, ...history];
    }
    const fields = [], frames = new Set(), sections = new Map(), occurrences = new Map();
    controls.clear();
    function walk(root, path = "") {
      if (!listening.has(root)) {
        listening.add(root);
        if (bossRecruitment) root.addEventListener("click", event => {
          const link = event.composedPath()[0]?.closest?.(".link-edit,.link-add");
          const section = link?.closest("#education.resume-education,#education.resume-educationExpList,#history.resume-workExpList,#project.resume-projectExpList");
          if (!section || !link.closest(".item-primary")) return;
          bossEntrySelections.set(section, { adding: link.matches(".link-add"), id: link.closest("li[data-scroll]")?.getAttribute("data-scroll") });
        }, true);
        root.addEventListener("focusin", event => {
          const el = event.composedPath()[0];
          if (el?.matches?.(selector)) lastFocused = el;
        }, true);
      }
      if (root.activeElement?.matches(selector)) lastFocused = root.activeElement;
      for (const el of root.querySelectorAll(selector)) {
        const info = fieldInfo(el);
        // Keep former identities only for deletion, never to rebind a changed field.
        if (el.type === "password" || info.reason === "本人填写") {
          for (const fingerprint of fieldFingerprints.get(el) || []) sensitiveFingerprints.add(fingerprint);
        }
        if ((nonText.test(el.type || "") && el.getAttribute("role") !== "combobox") || el.parentElement?.closest('[contenteditable=true],[contenteditable=plaintext-only],[role=combobox]')) continue;
        const section = el.closest(sectionsSelector) || root;
        const entryScope = bossEntryScope(el);
        if (entryScope?.[0] === "unbound") info.constraints.hint = [info.constraints.hint, "尚未确定对应经历，草稿仅限当前编辑框恢复；需要跨页面保存时，请先从该条目的「编辑」重新打开并重新识别"].filter(Boolean).join(" · ");
        const identity = JSON.stringify([path, section.id ? [section.id, info.heading] : info.heading, el.id, el.name, el.tagName, info.kind, info.label, ...(entryScope ? [entryScope] : [])]);
        // Hidden steps also count: visibility must not turn repeated fields into
        // a unique identity that can replace or receive another step's draft.
        const occurrence = occurrences.get(identity) || 0; occurrences.set(identity, occurrence + 1);
        if (!visible(el)) continue;
        if (!elementIds.has(el)) elementIds.set(el, String(++controlSequence));
        const id = elementIds.get(el);
        if (!sections.has(section)) sections.set(section, sections.size);
        const fingerprint = identity + ":" + occurrence;
        if (info.reason === "本人填写") sensitiveFingerprints.add(fingerprint);
        if (!fieldFingerprints.has(el)) fieldFingerprints.set(el, new Set());
        fieldFingerprints.get(el).add(fingerprint);
        controls.set(id, { el, info, identity, fingerprint }); fields.push({ id, identity, fingerprint, section: sections.get(section), ...info });
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot, path + "/shadow:" + (el.id || el.tagName));
        if (el.tagName !== "IFRAME") continue;
        // A stable iframe ID can host different jobs; src may also stay stale after in-frame navigation.
        if (el.contentDocument) walk(el.contentDocument, path + "/frame:" + JSON.stringify([el.id, el.contentDocument.URL]));
        else if (visible(el) && /^https?:\/\//.test(el.src)) frames.add(el.src);
      }
    }
    walk(document);
    redactHistory(history);
    for (const field of fields) field.unique = controls.get(field.id).unique = occurrences.get(field.identity) === 1;
    // Keep observations until an explicit save confirms a currently unique field.
    const ambiguous = [...occurrences].filter(([, count]) => count > 1).map(([identity]) => identity + ":0");
    for (const fingerprint of ambiguous) observedAmbiguous.add(fingerprint);
    // Wait for lazy fields; only a known BOSS entry may recover a replaced editor.
    for (const batch of history) for (const entry of batch.entries) {
      if (ambiguous.includes(entry.fingerprint)) { entry.unique = false; snapshotTargets.set(entry, undefined); }
      const snapshotBinding = snapshotTargets.get(entry);
      if (snapshotBinding) {
        const target = controls.get(elementIds.get(snapshotBinding.el));
        if (occurrences.get(snapshotBinding.identity) > 1 || (target && target.fingerprint !== entry.fingerprint)) snapshotTargets.set(entry, undefined);
      }
      let binding = historyTargets.get(entry);
      if (binding && bossRecruitment && binding.el.closest(bossFormSelector)) {
        const target = controls.get(elementIds.get(binding.el));
        if (target && target.fingerprint !== entry.fingerprint) { binding = undefined; historyTargets.set(entry, undefined); }
      }
      if (binding?.restored) {
        // Restored bindings must remain unique as more fields appear.
        const target = controls.get(elementIds.get(binding.el));
        if (!entry.unique || (target && (!target.unique || target.fingerprint !== entry.fingerprint))) { binding = undefined; historyTargets.set(entry, undefined); }
      }
      if (!binding || !binding.el.isConnected) {
        const target = [...controls.values()].find(c => c.fingerprint === entry.fingerprint);
        const returning = entry.unique && target?.unique && !observedAmbiguous.has(entry.fingerprint) && bossEntryScope(target.el)?.[0] === "entry";
        if (returning || (!historyTargets.has(entry) && (target || !entry.unique))) {
          binding = entry.unique && target?.unique ? { el: target.el, restored: true } : undefined;
          historyTargets.set(entry, binding);
        }
      }
      if (entry.unsettled && (entry.unsettled !== documentToken || (binding && valueOf(binding.el) !== entry.before))) delete entry.unsettled;
      if (entry.unconfirmed && !entry.unsettled && binding && controls.get(elementIds.get(binding.el))?.fingerprint === entry.fingerprint &&
          valueOf(binding.el) === entry.before) { delete entry.unconfirmed; delete entry.pending; }
    }
    // Browsers can retain form content after the extension session is lost.
    // Reattach known provenance without writing fields or replacing newer sources.
    for (const saved of draftValues) {
      if (!saved.source || saved.blocked || observedAmbiguous.has(saved.fingerprint) || sensitiveFingerprints.has(saved.fingerprint)) continue;
      const target = [...controls.values()].find(control => control.unique && control.fingerprint === saved.fingerprint);
      if (!target || !["已有内容", "只读"].includes(target.info.reason)) continue;
      const actual = valueOf(target.el);
      if ((target.el.tagName === "SELECT" ? target.el.selectedOptions[0]?.textContent.trim() : actual) !== saved.value) continue;
      if (sourceOf(target) !== undefined) continue;
      const entry = { fingerprint: saved.fingerprint, unique: true, label: target.info.label, before: "", value: actual };
      historyTargets.set(entry, { el: target.el, restored: true });
      snapshotTargets.set(entry, { el: target.el, identity: target.identity });
      history.push({ source: saved.source, entries: [entry] });
    }
    for (const field of fields) if (unconfirmedSelection(controls.get(field.id))) {
      field.constraints.hint = "下拉选择未确认，请先还原此项并撤销，再重试";
    }
    return { fields, frames: [...frames], history, documentToken, ...observations() };
  }
  function unconfirmedSelection(control) {
    return control.info.kind === "combobox" && history.some(batch => batch.entries.some(entry =>
      entry.fingerprint === control.fingerprint && (entry.unconfirmed || entry.pending || entry.unsettled)));
  }
  function snapshot() {
    const { fields, ambiguous } = scan(), values = [], skipped = [], seen = new Set(sensitiveFingerprints);
    const batches = [...history].reverse();
    for (const field of fields) {
      // Remove older saved values once a field is recognized as sensitive.
      if (field.reason === "本人填写" || sensitiveFingerprints.has(field.fingerprint)) { seen.add(field.fingerprint); continue; }
      if (field.reason && field.reason !== "已有内容") continue;
      if (!field.unique) { skipped.push(field.label); continue; }
      seen.add(field.fingerprint);
      if (unconfirmedSelection(controls.get(field.id))) { skipped.push(field.label); continue; }
      const el = controls.get(field.id).el, actual = valueOf(el);
      if (!actual.trim() || !field.reason) continue;
      const source = sourceOf(controls.get(field.id), batches);
      if (source === null) return { error: field.label + "的历史填写来源不唯一，请核对并撤销后重新填写", ...observations() };
      values.push({ fingerprint: field.fingerprint, label: field.label,
        value: el.tagName === "SELECT" ? el.selectedOptions[0]?.textContent.trim() : actual, source });
    }
    return { values, skipped, seen: [...seen], ambiguous, sensitive: [...sensitiveFingerprints], documentToken,
      fields: fields.map(({ id, identity, unique }) => ({ id, identity, unique })) };
  }
  function sourceOf({ el, fingerprint, identity }, batches = [...history].reverse()) {
    const actual = valueOf(el);
    const direct = batches.filter(batch => batch.entries.some(entry => historyTargets.get(entry)?.el === el &&
      (!(bossRecruitment && el.closest(bossFormSelector)) || entry.fingerprint === fingerprint)));
    const confirmed = direct.find(batch => batch.entries.some(entry => {
      const binding = historyTargets.get(entry);
      return binding?.el === el && (!binding.restored || snapshotTargets.get(entry)?.el === el);
    }));
    if (confirmed) return confirmed.source;
    const sourceKey = source => JSON.stringify([source?.scope, source?.kind, source?.resume, source?.version, source?.answer]);
    // Text (including a saved manual edit) cannot identify which document filled
    // a restored field. Keep conflicting sources until the user resolves them.
    if (new Set(direct.map(batch => sourceKey(batch.source))).size > 1) return null;
    if (direct.length) {
      const batch = direct[0];
      for (const entry of batch.entries) if (historyTargets.get(entry)?.el === el) snapshotTargets.set(entry, { el, identity });
      return batch.source;
    }
    return batches.find(batch => batch.entries.some(entry => {
        const previous = snapshotTargets.has(entry) ? snapshotTargets.get(entry)?.el : historyTargets.get(entry)?.el;
        // Preserve provenance across a remount, including manual edits, without rebinding undo.
        if (entry.unique && !entry.pending && entry.fingerprint === fingerprint && previous &&
            (previous === el || (!previous.isConnected && (entry.value === actual || valueOf(previous) === actual)))) {
          snapshotTargets.set(entry, { el, identity }); return true;
        }
        return false;
      }))?.source;
  }
  function valueOf(el) {
    const boss = bossControl(el);
    if (boss?.kind === "year") return boss.root.querySelector(".ui-select-selected-value")?.textContent || "";
    if (boss?.kind === "degree") return el.value || boss.root.querySelector(".ui-cascader-label")?.textContent || "";
    if (boss?.kind === "month") {
      const present = boss.root.querySelector(".prefix-totoday");
      if (present && visible(present) && present.textContent.trim() === "至今") return "至今";
    }
    return el.isContentEditable ? el.innerText : el.getAttribute("aria-valuetext") ||
      el.closest('.ant-select,.el-select,.ant-c-select')?.querySelector('.ant-select-selection-item,.el-select__selected-item,.ant-c-select-selection-item')?.textContent || el.value || (el.getAttribute("role") === "combobox" ? el.textContent : "") || "";
  }
  function setValue(el, value) {
    if (el.isContentEditable) el.innerText = value;
    else {
      const win = el.ownerDocument.defaultView;
      const proto = el.tagName === "INPUT" ? win.HTMLInputElement.prototype : el.tagName === "SELECT" ? win.HTMLSelectElement.prototype : win.HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
    }
  }
  function notify(el) {
    for (const name of ["input", "change"]) el.dispatchEvent(new el.ownerDocument.defaultView.Event(name, { bubbles: true, composed: true }));
  }
  function undo() {
    const results = [], blocked = new Set();
    for (let index = history.length - 1; index >= 0; index--) {
      const batch = history[index], batchResults = [];
      for (const entry of batch.entries) {
        const el = historyTargets.get(entry)?.el;
        // Hidden or detached editors may be cleared for reuse, not restored by the user.
        if (entry.redacted) {
          batchResults.push({ label: entry.label, reason: el && visible(el) && !valueOf(el)
            ? "" : "敏感字段内容已从历史清除，请手动清空原字段后再撤销" });
          continue;
        }
        if (entry.unsettled) { batchResults.push({ label: entry.label, reason: "下拉选择结果尚未确认，请刷新页面核对并还原此字段后再次撤销" }); continue; }
        if (el && visible(el) && valueOf(el) === entry.before) { batchResults.push({ label: entry.label, reason: "" }); continue; }
        if (entry.pending) { batchResults.push({ label: entry.label, reason: "填写曾中断或结果未确认，请在网页核对并还原此字段后再次撤销" }); continue; }
        if (!el || blocked.has(el) || !visible(el) || valueOf(el) !== entry.value || ["只读", "本人填写"].includes(fieldInfo(el).reason)) {
          batchResults.push({ label: entry.label, reason: "字段已修改或不可用，保留当前内容" }); continue;
        }
        if (fieldInfo(el).kind === "combobox") { batchResults.push({ label: entry.label, reason: "请在网页手动清空此下拉项后再次撤销" }); continue; }
        setValue(el, entry.before); notify(el);
        batchResults.push({ label: entry.label, reason: valueOf(el) === entry.before ? "" : "网页未接受撤销" });
      }
      // Keep failed provenance in place, but let older batches remain reachable.
      const retained = batch.entries.filter((_, entryIndex) => batchResults[entryIndex].reason);
      // A newer failed entry still owns its control, even if it matches an older value.
      for (const entry of retained) blocked.add(historyTargets.get(entry)?.el);
      if (retained.length) history[index] = { ...batch, entries: retained };
      else history.splice(index, 1);
      results.push(...batchResults);
      if (retained.length < batch.entries.length) break;
    }
    return { results, history };
  }
  function waitForPage(read, root = document) {
    return new Promise(resolve => {
      const initial = read(); if (initial) { resolve(initial); return; }
      const observer = new MutationObserver(() => { const value = read(); if (value) finish(value); });
      const timer = setTimeout(() => finish(read()), 1500);
      function finish(value) { clearTimeout(timer); observer.disconnect(); resolve(value); }
      observer.observe(root.documentElement || root, { childList: true, subtree: true, attributes: true, characterData: true });
    });
  }
  function bossMonthValue(text) {
    if (text.trim() === "至今") return "至今";
    const match = /^(\d{4})[年./-](0?[1-9]|1[0-2])月?$/.exec(text.trim());
    return match && Number(match[1]) > 0 ? match[1] + "-" + match[2].padStart(2, "0") : "";
  }
  async function bossMonthOption(boss, text, guard) {
    const root = boss.root, unavailable = { reason: "日期选项不可用，请手动选择" };
    const panel = kind => root.querySelector(".datepicker-" + kind);
    const enabled = node => node && visible(node) && !node.matches('.disabled,[aria-disabled=true],:disabled');
    await waitForPage(() => [panel("month"), panel("year")].some(node => node && visible(node)), root);
    let reason = guard(); if (reason) return { reason };
    if (text === "至今") {
      const options = [...root.querySelectorAll(".datepicker-pannel .totoday")].filter(enabled);
      return options.length === 1 ? { option: options[0] } : unavailable;
    }
    const [targetYear, targetMonth] = text.split("-").map(Number);
    const displayedYear = () => panel("month")?.querySelector(".month-year-btn")?.textContent.trim();
    if (!panel("month") || !visible(panel("month")) || displayedYear() !== targetYear + "年") {
      if (!panel("year") || !visible(panel("year"))) {
        const toggle = panel("month")?.querySelector(".month-year-btn.up");
        if (!enabled(toggle)) return unavailable;
        toggle.click();
        await waitForPage(() => panel("year") && visible(panel("year")), root);
      }
      let distance = Infinity;
      for (;;) {
        reason = guard(); if (reason) return { reason };
        const years = panel("year");
        if (!years || !visible(years)) return unavailable;
        const cells = [...years.querySelectorAll(".picker-content > .cell.year")].filter(visible);
        const matching = cells.filter(cell => cell.textContent.trim() === String(targetYear));
        if (matching.length) {
          if (matching.length !== 1 || !enabled(matching[0])) return unavailable;
          matching[0].click(); break;
        }
        const numbers = cells.map(cell => /^\d{4}$/.test(cell.textContent.trim()) ? Number(cell.textContent.trim()) : NaN);
        if (!numbers.length || numbers.some(value => !Number.isFinite(value))) return unavailable;
        const first = Math.min(...numbers), last = Math.max(...numbers);
        const nextDistance = targetYear < first ? first - targetYear : targetYear - last;
        // A non-moving or looping year menu must never keep clicking indefinitely.
        if (nextDistance <= 0 || nextDistance >= distance) return unavailable;
        distance = nextDistance;
        const navigation = years.querySelector(targetYear < first ? ".picker-header .prev" : ".picker-header .next");
        if (!enabled(navigation)) return unavailable;
        const before = years.textContent;
        navigation.click();
        if (!await waitForPage(() => panel("year")?.textContent !== before, root)) return unavailable;
      }
      if (!await waitForPage(() => panel("month") && visible(panel("month")) && displayedYear() === targetYear + "年", root)) return unavailable;
    }
    reason = guard(); if (reason) return { reason };
    const monthName = ["一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"][targetMonth - 1];
    const options = [...panel("month").querySelectorAll(".picker-content > .cell.month")].filter(node => enabled(node) && node.textContent.trim() === monthName);
    return options.length === 1 ? { option: options[0] } : unavailable;
  }
  async function bossIndustryOption(el, text, guard) {
    const root = el.getRootNode();
    const dialogs = () => [...root.querySelectorAll(".industry-dialog.industry-selecter")].filter(visible);
    if (dialogs().length) return { reason: "请先关闭已打开的行业弹窗后重试" };
    el.click();
    await waitForPage(() => dialogs().length > 0, root);
    let reason = guard(); if (reason) return { reason };
    const opened = dialogs(), dialog = opened[0];
    if (opened.length !== 1 || dialog.querySelector(".industry-title")?.textContent.trim() !== "请选择行业类别" ||
        dialog.querySelector(".industry-tip,.ui-select-multiple")) return { reason: "行业弹窗无法确认，请手动选择" };
    const matching = () => [...dialog.querySelectorAll(".industry-panel > .industry-item")].filter(group => {
      const category = group.querySelector(":scope > .industry-category")?.textContent.trim();
      return category && category !== "推荐行业";
    }).flatMap(group => [...group.querySelectorAll(":scope > .industry-category-item > span")])
      .filter(option => visible(option) && !option.matches('.disabled,[aria-disabled=true],:disabled') && option.textContent.trim() === text);
    await waitForPage(() => matching().length > 0, root);
    reason = guard(); if (reason) return { reason };
    if (dialogs().length !== 1 || dialogs()[0] !== dialog || dialog.querySelector(".industry-title")?.textContent.trim() !== "请选择行业类别" ||
        dialog.querySelector(".industry-tip,.ui-select-multiple"))
      return { reason: "行业弹窗已变化，请重新识别" };
    const options = matching();
    return options.length === 1 ? { option: options[0], dialog } : { reason: "行业选项不匹配，请手动选择" };
  }
  async function writeCombo(el, text, previous, operationTicket, attempt) {
    const prepared = prepareValue(el, text, previous);
    if (prepared.reason) return prepared.reason;
    text = prepared.value;
    const info = fieldInfo(el);
    const boss = bossControl(el), root = el.getRootNode();
    let expected = valueOf(el), industryDialog;
    const guard = (value = expected) => {
      if (ticket !== operationTicket || pageUrl !== location.href) return "网页或助手已切换";
      const current = fieldInfo(el);
      if (!visible(el)) return "输入框不可用";
      if (current.label !== info.label || current.heading !== info.heading || current.key !== info.key || current.type !== info.type ||
        (boss && bossControl(el)?.root !== boss.root)) return "字段已变化";
      if (current.reason && !(boss && attempt.written && current.reason === "已有内容" && valueOf(el) === value)) return current.reason;
      if (valueOf(el) !== value) return "字段已修改，请核对后重试";
      if (attempt.matches && !attempt.matches()) return "字段不能唯一匹配，请重新识别";
      return "";
    };
    const listFor = stage => {
      if (boss?.kind === "suggest") return boss.root.querySelector(".ui-dropmenu-list");
      if (boss?.kind === "year") return boss.root.querySelector(".ui-select-dropdown > .ui-dropdown-list");
      if (boss?.kind === "degree") return boss.root.querySelector(".ui-select-dropdown > .ui-cascader-menu > " +
        (stage ? ".ui-cascader-menu > " : "") + ".ui-dropdown-list");
      return (el.getAttribute("aria-controls") || el.getAttribute("aria-owns") || "").split(/\s+/)
        .map(id => root.getElementById(id)).find(node => node && visible(node));
    };
    if (boss?.kind === "suggest") el.focus();
    if (boss?.kind !== "industry" && (boss?.kind !== "month" || ![...boss.root.querySelectorAll(".datepicker-pannel")].some(visible))) el.click();
    const opened = guard(); if (opened) return opened;
    if (boss?.kind === "suggest") {
      // Query text is a write, even when no candidate can be selected.
      const beforeQuery = expected;
      attempt.rollbackQuery = () => {
        if (attempt.selected) return;
        // Clearing an unselected query leaves no delayed selection to preserve.
        const restored = valueOf(el) === beforeQuery;
        if (guard(restored ? beforeQuery : expected)) return;
        if (!restored) { setValue(el, beforeQuery); notify(el); }
        if (valueOf(el) === beforeQuery) attempt.written = false;
      };
      attempt.written = true; expected = text; setValue(el, text); notify(el);
    }
    if (boss?.kind === "month" || boss?.kind === "industry") {
      const selection = boss.kind === "month" ? await bossMonthOption(boss, text, guard) : await bossIndustryOption(el, text, guard);
      if (selection.reason) return selection.reason;
      const reason = guard(); if (reason) return reason;
      industryDialog = selection.dialog;
      attempt.written = true; selection.option.click(); expected = valueOf(el);
    }
    const parts = boss?.kind === "month" || boss?.kind === "industry" ? [] : boss?.kind === "degree" ? text.split(" / ") : [text];
    for (const [stage, part] of parts.entries()) {
      const matchingOptions = () => {
        const list = listFor(stage);
        const options = list && visible(list) ? [...list.querySelectorAll(boss?.kind === "suggest" ? ".ui-dropmenu-list-item" : boss ? ":scope > .ui-select-item" : '[role="option"]')] : [];
        return options.filter(node => visible(node) && !node.matches('[aria-disabled="true"],:disabled,.ui-select-item-disabled,.ui-dropmenu-list-item-disabled') &&
          clean(boss?.kind === "suggest" ? node.querySelector(".school-suggest-text")?.textContent || node.textContent : node.textContent) === clean(part));
      };
      await waitForPage(() => matchingOptions().length > 0, root);
      const reason = guard(); if (reason) return reason;
      const options = matchingOptions();
      if (options.length !== 1) return "下拉选项不匹配，请手动选择";
      attempt.written = true; attempt.selected = true;
      options[0].click();
      expected = valueOf(el);
    }
    const confirmed = () => visible(el) && (boss?.kind === "month" ? bossMonthValue(valueOf(el)) === text &&
      ![...boss.root.querySelectorAll(".datepicker-pannel")].some(visible) : boss?.kind === "industry" ? valueOf(el).trim() === text &&
      !visible(industryDialog) && ![...root.querySelectorAll(".industry-dialog.industry-selecter")].some(visible) : clean(valueOf(el)) === clean(text)) &&
      (boss?.kind !== "suggest" || !listFor(0) || !visible(listFor(0)));
    await waitForPage(confirmed, root);
    if (ticket !== operationTicket || pageUrl !== location.href) return "网页或助手已切换";
    if (boss?.kind === "month" || boss?.kind === "industry") {
      expected = valueOf(el);
      const reason = guard(); if (reason) return reason;
    }
    return confirmed() ? "" : "网页未确认下拉选择，请手动核对";
  }
  function prepareValue(el, text, previous) {
    if (!el || typeof text !== "string" || !text || !visible(el) || (nonText.test(el.type || "") && el.getAttribute("role") !== "combobox")) return { reason: "输入框不可用" };
    const info = fieldInfo(el);
    if (info.reason) return { reason: info.reason };
    if (previous && (info.key !== previous.key || info.type !== previous.type || info.label !== previous.label || info.heading !== previous.heading)) return { reason: "字段已变化" };
    // Dropdown options may load only after a click. Preflight must never open or edit the page.
    if (info.kind === "combobox") {
      const boss = bossControl(el);
      if (boss?.kind === "industry") return text.trim() && !/[\r\n]/.test(text)
        ? { value: text.trim(), reason: "" } : { reason: "请填写单个行业名称" };
      if (boss?.kind === "month") {
        const value = bossMonthValue(text);
        if (!value) return { reason: "年月格式不匹配，请填写有效年月，例如：2024-03" };
        if (value === "至今" && (boss.index !== 1 || !boss.root.querySelector(".totoday"))) return { reason: "仅支持带至今选项的结束时间" };
        return { value, reason: "" };
      }
      if (boss?.kind === "year") {
        const match = /^(\d{4})(?:年|[年./-](0?[1-9]|1[0-2])月?)?$/.exec(text.trim());
        return match ? { value: match[1], reason: "" } : { reason: "年份格式不匹配，请填写四位年份或有效年月" };
      }
      if (boss?.kind === "degree") {
        const parts = text.split(/\s*[/／]\s*/).map(part => part.trim());
        const options = [...boss.root.querySelectorAll(".ui-select-dropdown > .ui-cascader-menu > .ui-dropdown-list > .ui-select-item")]
          .filter(option => !option.matches('.ui-select-item-disabled,[aria-disabled="true"]') && clean(option.textContent) === clean(parts[0]));
        if (options.length !== 1 || parts.length > 2 || parts.some(part => !part)) return { reason: "学历选项不匹配，请手动选择" };
        if (options[0].classList.contains("ui-select-item-arrow") && parts.length !== 2) return { reason: "请补充学制，例如：本科 / 全日制" };
        if (!options[0].classList.contains("ui-select-item-arrow") && parts.length !== 1) return { reason: "此学历没有学制选项，请核对后重试" };
        return { value: parts.join(" / "), reason: "" };
      }
      return { value: text, reason: "" };
    }
    let value = text;
    if (el.tagName === "SELECT") {
      const candidates = [...el.options].filter(o => !o.disabled && !o.parentElement?.disabled && clean(o.textContent) === clean(text));
      if (candidates.length !== 1) return { reason: "选项不匹配" };
      value = candidates[0].value;
    } else if (el.tagName === "INPUT") {
      if (info.kind === "month" || info.kind === "custom-month") {
        const match = /^(\d{4})[年./-](\d{1,2})月?(?:[-/.]\d{1,2})?$/.exec(text);
        if (!match) return { reason: "月份格式不匹配" };
        value = match[1] + "-" + match[2].padStart(2, "0");
      } else if (info.kind === "date" || info.kind === "custom-date") {
        const match = /^(\d{4})[年./-](\d{1,2})[月./-](\d{1,2})日?$/.exec(text);
        if (!match) return { reason: "日期格式不匹配" };
        value = match[1] + "-" + match[2].padStart(2, "0") + "-" + match[3].padStart(2, "0");
      }
      if (info.kind.startsWith("custom-")) value = value.replace(/-/g, el.placeholder.includes("/") ? "/" : el.placeholder.includes(".") ? "." : "-");
      if (/[\r\n]/.test(value)) return { reason: "单行输入框不能包含换行" };
    }
    if (info.constraints.maxLength !== null && value.length > info.constraints.maxLength) return { reason: `超过字数限制：${value.length} / ${info.constraints.maxLength} 字` };
    if (el.minLength > 0 && value.length < el.minLength) return { reason: `至少需要 ${el.minLength} 字，当前 ${value.length} 字` };
    if (!el.isContentEditable) {
      const probe = el.cloneNode(true);
      probe.value = value;
      if (probe.value !== value || !probe.validity.valid) return { reason: "网页校验未通过" + (el.title ? "：" + el.title : probe.validationMessage ? "：" + probe.validationMessage : "") };
    }
    return { value, reason: "" };
  }
  function write(el, text, previous, attempt) {
    const prepared = prepareValue(el, text, previous);
    if (prepared.reason) return prepared.reason;
    const value = prepared.value, win = el.ownerDocument.defaultView;
    let restore;
    const notifyChange = () => {
      for (const name of ["input", "change"]) el.dispatchEvent(new win.Event(name, { bubbles: true, composed: true }));
    };
    attempt.written = true;
    if (el.isContentEditable) el.innerText = value;
    else {
      const proto = el.tagName === "INPUT" ? win.HTMLInputElement.prototype : el.tagName === "SELECT" ? win.HTMLSelectElement.prototype : win.HTMLTextAreaElement.prototype;
      const set = Object.getOwnPropertyDescriptor(proto, "value").set;
      const old = el.value;
      restore = () => set.call(el, old);
      set.call(el, value);
      // Page-owned custom errors may still describe the old value until input/change runs.
      const nativeInvalid = ["badInput", "patternMismatch", "rangeOverflow", "rangeUnderflow", "stepMismatch",
        "tooLong", "tooShort", "typeMismatch", "valueMissing"].some(key => el.validity[key]);
      if (el.value !== value || nativeInvalid) { restore(); return "网页校验未通过"; }
    }
    notifyChange();
    if ((el.isContentEditable ? el.innerText : el.value) !== value) return "网页未接受此值";
    if (restore && !el.validity.valid) { restore(); notifyChange(); return "网页校验未通过"; }
    return "";
  }
  function open(nextTicket, savedHistory, sidePanel) {
    const samePage = pageUrl === location.href;
    ticket = nextTicket;
    pageUrl = location.href;
    if (!samePage) {
      history = savedHistory || []; observedAmbiguous.clear();
      fieldFingerprints = new WeakMap(); sensitiveFingerprints.clear();
    }
    host?.remove();
    if (sidePanel) { host = null; scan(); return; }
    host = document.createElement("div");
    host.onpointerleave = dismissPreview;
    host.setAttribute("data-resume-life-assistant", "");
    host.style.cssText = "all:initial!important;position:fixed!important;display:block!important;right:12px!important;top:12px!important;width:min(404px,calc(100vw - 24px))!important;height:min(650px,calc(100vh - 24px))!important;z-index:2147483647!important;color-scheme:light!important";
    const shadow = host.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(":host{font:14px system-ui,sans-serif}.window{height:100%;display:flex;flex-direction:column;overflow:hidden;border:1px solid #a7b9b1;border-radius:8px;background:#fff;box-shadow:0 6px 26px #18291f30}header{background:#213e36;color:white;display:flex;align-items:center;justify-content:space-between;padding:0 12px;height:38px;flex:none;cursor:move;touch-action:none;user-select:none;font:600 14px system-ui,sans-serif}button{border:0;background:transparent;color:white;font-size:22px;cursor:pointer}iframe{display:block;border:0;width:100%;min-height:0;flex:1}");
    shadow.adoptedStyleSheets = [sheet];
    const box = document.createElement("section"), header = document.createElement("header"), close = document.createElement("button");
    box.className = "window"; header.textContent = "简历奕生 · 简历助手";
    close.textContent = "×"; close.setAttribute("aria-label", "关闭简历浮窗"); close.title = "关闭简历浮窗";
    close.onclick = () => { host.remove(); controls.clear(); ticket = null; };
    header.append(close); box.append(header); shadow.append(box);
    let drag;
    header.onpointerdown = e => {
      if (e.target === close || e.button !== 0) return;
      const rect = host.getBoundingClientRect(); drag = [e.clientX - rect.left, e.clientY - rect.top];
      header.setPointerCapture(e.pointerId);
    };
    header.onpointermove = e => {
      if (!drag) return;
      host.style.setProperty("left", Math.max(0, Math.min(innerWidth - host.offsetWidth, e.clientX - drag[0])) + "px", "important");
      host.style.setProperty("top", Math.max(0, Math.min(innerHeight - host.offsetHeight, e.clientY - drag[1])) + "px", "important");
      host.style.setProperty("right", "auto", "important");
    };
    header.onlostpointercapture = () => { drag = null; };
    const frame = document.createElement("iframe"); panelFrame = frame;
    frame.title = "简历资料与网页填表"; frame.allow = "clipboard-write"; frame.referrerPolicy = "no-referrer";
    frame.src = chrome.runtime.getURL("panel.html") + "#" + ticket;
    box.append(frame); document.documentElement.append(host); scan();
  }
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (sender.id !== chrome.runtime.id || m?.channel !== "resume-life:form") return;
    if (m.action === "open") {
      if (m.href !== location.href) { reply({ error: "网页地址已变化，请重新打开浮窗" }); return; }
      open(m.ticket, m.history, m.sidePanel); reply(true); return;
    }
    if (!ticket || ticket !== m.ticket) { reply({ error: "助手已失效" }); return; }
    if (pageUrl !== location.href) { reply({ error: "网页地址已变化，请重新打开浮窗" }); return; }
    for (const fingerprint of m.sensitive || []) sensitiveFingerprints.add(fingerprint);
    redactHistory(history);
    if (m.action === "check") reply(observations());
    else if (m.action === "scan") reply(scan(m.draftValues, m.history, m.preserveHistory, m.sensitive));
    else if (m.action === "snapshot") reply(snapshot());
    else if (m.action === "preflight") {
      const results = (m.entries || []).map(({ id, value, fingerprint, requireUnique }) => {
        const target = controls.get(id);
        const changed = !target || target.fingerprint !== fingerprint || (requireUnique && !target.unique);
        return { id, reason: changed ? "字段不能唯一匹配，请重新识别" : prepareValue(target.el, value, target.info).reason };
      });
      reply({ results, ...observations() });
    }
    else if (m.action === "acknowledgeDraft") {
      const { fields } = scan();
      for (const field of fields) if (field.unique && m.fingerprints.includes(field.fingerprint)) observedAmbiguous.delete(field.fingerprint);
      reply(observations());
    }
    else if (m.action === "focus") {
      scan();
      const target = controls.get(m.id);
      if (!target || !visible(target.el)) reply({ error: "字段已变化，请重新识别", ...observations() });
      else { target.el.scrollIntoView({ block: "center" }); target.el.focus({ preventScroll: true }); reply(observations()); }
    }
    else if (m.action === "undo") { scan(); reply({ ...undo(), ...observations() }); }
    else if (m.action === "current" || m.action === "fill") {
      if (m.action === "current") {
        const focused = lastFocused;
        scan(); lastFocused = focused;
      }
      const focused = m.action === "current" && [...controls].find(([, c]) => c.el === lastFocused);
      const entries = m.action === "current" ? [{ id: focused?.[0], fingerprint: focused?.[1].fingerprint, value: m.value }] : m.entries;
      (async () => {
        const recorded = [], results = [], bossFilled = [];
        const batch = { source: m.source, entries: recorded };
        const operationTicket = ticket;
        for (const { id, value, fingerprint, requireUnique } of entries) {
          if (ticket !== operationTicket || pageUrl !== location.href) { results.push({ id, reason: "网页或助手已切换" }); continue; }
          const target = controls.get(id), before = target && valueOf(target.el);
          const unique = m.restore || requireUnique;
          if ((unique || fingerprint !== undefined) && (target?.fingerprint !== fingerprint || (unique && !target?.unique))) {
            results.push({ id, reason: "字段不能唯一匹配，请重新识别" }); continue;
          }
          const adopting = m.restore && target?.unique && fieldInfo(target.el).reason === "已有内容" &&
            (target.el.tagName === "SELECT" ? target.el.selectedOptions[0]?.textContent.trim() : before) === value;
          if (target && unconfirmedSelection(target)) { results.push({ id, reason: "下拉选择未确认，请先还原此项并撤销，再重试" }); continue; }
          // Equal text is not permission to relabel an existing fill. Preserve
          // its resume/version constraint instead of laundering it through a draft.
          const existingSource = adopting && sourceOf(target);
          if (existingSource === null) { results.push({ id, reason: "已有多个填写来源，请核对并撤销后重新填写" }); continue; }
          if (existingSource) {
            scan();
            const current = controls.get(id);
            const matches = current?.fingerprint === fingerprint && current.unique && !observedAmbiguous.has(fingerprint);
            const sameSource = ["scope", "kind", "resume", "version", "answer"].every(key => existingSource[key] === m.source?.[key]);
            results.push({ id, reason: !matches ? "字段不能唯一匹配，请重新识别" : sameSource ? "" : "已有填写来源，保留当前内容与来源" });
            continue;
          }
          const writable = target && typeof value === "string" && value && visible(target.el) && !fieldInfo(target.el).reason;
          const entry = writable || adopting ? { fingerprint: target.fingerprint, unique: target.unique, label: target.info.label, before: adopting ? "" : before, pending: true } : null;
          const discard = () => {
            recorded.pop();
            if (!recorded.length) history.splice(history.indexOf(batch), 1);
          };
          if (entry) {
            if (!recorded.length) history.push(batch);
            historyTargets.set(entry, { el: target.el, restored: false }); recorded.push(entry);
            if (m.checkpoint) {
              try {
                // Persist intent before the page can navigate in response to input.
                const saved = await chrome.runtime.sendMessage({ type: "history", ticket: operationTicket, history });
                if (!saved?.value || saved.error) throw new Error("来源保存失败");
              } catch (error) { discard(); throw error; }
            }
          }
          const attempt = { written: false };
          // Check again after the checkpoint and after lazy dropdown options load.
          if (unique || fingerprint !== undefined) attempt.matches = () => {
            if (ticket !== operationTicket || pageUrl !== location.href) return false;
            scan();
            const current = controls.get(id);
            return current?.fingerprint === fingerprint && (!unique || (current.unique && !observedAmbiguous.has(fingerprint)));
          };
          const matches = !attempt.matches || attempt.matches();
          const adopted = matches && adopting && visible(target.el) && valueOf(target.el) === before && fieldInfo(target.el).reason === "已有内容";
          const reason = ticket !== operationTicket || pageUrl !== location.href ? "网页或助手已切换" : !matches ? "字段不能唯一匹配，请重新识别" : adopting ? adopted ? "" : "字段已变化"
            : target?.info.kind === "combobox" ? await writeCombo(target.el, value, target.info, operationTicket, attempt) : write(target?.el, value, target?.info, attempt);
          if (reason) attempt.rollbackQuery?.();
          const actual = target && valueOf(target.el);
          // Page formatting can change a value even when validation reports failure.
          if (entry) {
            if (reason && attempt.written && target.info.kind === "combobox") entry.unconfirmed = true;
            if (adopted || (attempt.written && actual !== before)) { entry.value = actual; delete entry.pending; }
            // A timed-out click may still take effect, including after SPA navigation.
            else if (attempt.written && target.info.kind === "combobox") entry.unsettled = documentToken;
            else discard();
          }
          const result = { id, reason };
          results.push(result);
          if (!reason && bossRecruitment && target?.el.closest(bossFormSelector)) bossFilled.push({ el: target.el, fingerprint: target.fingerprint, value: actual, result });
          if (ticket === operationTicket && pageUrl === location.href) scan();
        }
        for (const filled of bossFilled) {
          if (!filled.el.isConnected || valueOf(filled.el) !== filled.value || controls.get(elementIds.get(filled.el))?.fingerprint !== filled.fingerprint) {
            filled.result.reason = "网页联动修改了此字段，请核对后重试";
          }
        }
        reply({ results, history, ...observations() });
      })().catch(() => reply({ error: "填写未完成，请重新打开助手核对已填内容", ...observations() }));
      return true;
    }
  });
})();
