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
  const documentToken = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
  let controlSequence = 0;
  let history = [];
  const listening = new WeakSet();
  const selector = 'input,textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"],[role="combobox"]';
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
  const protect = /验证码|校验码|密码|证件|身份证|授权|隐私|同意|声明|紧急联系人|推荐人|captcha|password|verificationcode|onetimecode|consent|referee|emergencycontact/i;
  const nonText = /^(hidden|password|file|checkbox|radio|button|submit|reset|image|color|range|search)$/;
  function visible(el) {
    if (!el.isConnected || !el.getClientRects().length || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) return false;
    const frame = el.ownerDocument.defaultView.frameElement;
    return !frame || visible(frame);
  }
  function fieldInfo(el) {
    const root = el.getRootNode();
    const labelled = (el.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => root.getElementById?.(id)?.textContent || "").join(" ").trim();
    const item = el.closest(".ant-form-item,.el-form-item,.form-item,.form-group,[data-field]");
    const caption = (el.labels?.[0] || el.closest("label") || item?.querySelector("label,.label,.ant-form-item-label"))?.cloneNode(true);
    caption?.querySelectorAll(selector).forEach(control => control.remove());
    const label = (el.getAttribute("aria-label") || labelled || caption?.textContent ||
      el.placeholder || el.name || el.id || "未命名字段").trim().slice(0, 160);
    const section = el.closest("fieldset,section,[role=group],.resume-section,.resume-block,.resume-item");
    const heading = section?.querySelector("legend,h2,h3,h4,.section-title")?.textContent || section?.getAttribute("aria-label") || "";
    const scope = /教育|学历|education/i.test(heading) ? "education" : /项目|project/i.test(heading) ? "projects" : /工作|实习|work|employment/i.test(heading) ? "work" : "";
    const denied = protect.test(clean([label, el.name, el.autocomplete, heading].join(" ")));
    const search = clean(label).replace(/^(请输入|请填写|请选择|填写|选择)/, "");
    const rule = rules.find(([, , regex]) => regex.test(search));
    let type = rule?.[0] || scope, key = rule?.[1] || "";
    if (scope === "projects" && /^(角色|职位|职务|role)$/.test(search)) { type = scope; key = "role"; }
    const combo = el.getAttribute("role") === "combobox" || Boolean(el.closest('.ant-select,.el-select,[aria-haspopup=listbox]'));
    const custom = combo || Boolean(el.closest('.ant-picker,.el-date-editor'));
    const supportedCombo = combo && Boolean(el.getAttribute("aria-controls") || el.getAttribute("aria-owns"));
    const datePattern = el.placeholder?.match(/^(YYYY|yyyy)[-/.](MM|mm)(?:[-/.](DD|dd))?$/);
    const supportedDate = !combo && custom && datePattern && el.tagName === "INPUT" && !el.readOnly;
    const value = valueOf(el);
    const hasValue = el.tagName === "SELECT"
      ? Boolean(el.value && !/^(请选择|请选择.*|select|please select.*)$/i.test(el.selectedOptions[0]?.textContent?.trim() || ""))
      : Boolean(value?.trim() && !(combo && /^(请选择.*|select|please select.*)$/i.test(value.trim())));
    let reason = "";
    if (denied) reason = "本人填写";
    else if (el.disabled || el.matches(":disabled") || el.readOnly || el.closest('[aria-readonly=true],[aria-disabled=true]')) reason = "只读";
    else if ((custom && !supportedCombo && !supportedDate) || (el.tagName === "SELECT" && el.multiple)) reason = "请手动选择";
    else if (hasValue) reason = "已有内容";
    return { label, type, key, reason, heading: heading.trim().slice(0, 60), kind: supportedCombo ? "combobox" : supportedDate ? datePattern[3] ? "custom-date" : "custom-month" : el.tagName === "SELECT" ? "select" : el.type || "text",
      options: el.tagName === "SELECT" ? Array.from(el.options).filter(o => !o.disabled && !o.parentElement?.disabled).map(o => o.textContent.trim()) : [] };
  }
  function scan() {
    const fields = [], frames = new Set(), sections = new Map(), occurrences = new Map();
    controls.clear();
    function walk(root, path = "") {
      if (!listening.has(root)) {
        listening.add(root);
        root.addEventListener("focusin", event => {
          const el = event.composedPath()[0];
          if (el?.matches?.(selector)) lastFocused = el;
        }, true);
      }
      if (root.activeElement?.matches(selector)) lastFocused = root.activeElement;
      for (const el of root.querySelectorAll(selector)) {
        if (!visible(el) || (nonText.test(el.type || "") && el.getAttribute("role") !== "combobox") || el.parentElement?.closest('[contenteditable=true],[contenteditable=plaintext-only],[role=combobox]')) continue;
        if (!elementIds.has(el)) elementIds.set(el, String(++controlSequence));
        const id = elementIds.get(el);
        const info = fieldInfo(el);
        const section = el.closest("fieldset,section,[role=group],.resume-section,.resume-block,.resume-item") || root;
        if (!sections.has(section)) sections.set(section, sections.size);
        const identity = JSON.stringify([path, section.id || info.heading, el.id, el.name, el.tagName, info.kind, info.label]);
        const occurrence = occurrences.get(identity) || 0; occurrences.set(identity, occurrence + 1);
        const fingerprint = identity + ":" + occurrence;
        controls.set(id, { el, info, identity, fingerprint }); fields.push({ id, identity, fingerprint, section: sections.get(section), ...info });
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot, path + "/shadow:" + (el.id || el.tagName));
        if (el.tagName !== "IFRAME" || !visible(el)) continue;
        if (el.contentDocument) walk(el.contentDocument, path + "/frame:" + (el.id || el.src));
        else if (/^https?:\/\//.test(el.src)) frames.add(el.src);
      }
    }
    walk(document);
    for (const field of fields) field.unique = controls.get(field.id).unique = occurrences.get(field.identity) === 1;
    // Wait for lazy fields, but never retry a binding that was ambiguous or replaced.
    for (const batch of history) for (const entry of batch.entries) {
      const binding = historyTargets.get(entry);
      if (entry.unsettled && (entry.unsettled !== documentToken || (binding && valueOf(binding.el) !== entry.before))) delete entry.unsettled;
      if (binding?.restored) {
        // Restored bindings must remain unique as more fields appear.
        const target = controls.get(elementIds.get(binding.el));
        if (target && (!target.unique || target.fingerprint !== entry.fingerprint)) historyTargets.set(entry, undefined);
      } else if (!historyTargets.has(entry)) {
        const target = [...controls.values()].find(c => c.fingerprint === entry.fingerprint);
        if (target || !entry.unique) historyTargets.set(entry, entry.unique && target?.unique ? { el: target.el, restored: true } : undefined);
      }
    }
    return { fields, frames: [...frames], history, documentToken };
  }
  const valueOf = el => el.isContentEditable ? el.innerText : el.getAttribute("aria-valuetext") ||
    el.closest('.ant-select,.el-select')?.querySelector('.ant-select-selection-item,.el-select__selected-item')?.textContent || el.value || (el.getAttribute("role") === "combobox" ? el.textContent : "") || "";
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
        if (entry.unsettled) { batchResults.push({ label: entry.label, reason: "下拉选择结果尚未确认，请刷新页面核对并还原此字段后再次撤销" }); continue; }
        if (el && valueOf(el) === entry.before) { batchResults.push({ label: entry.label, reason: "" }); continue; }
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
  async function writeCombo(el, text, previous, operationTicket, attempt) {
    const info = fieldInfo(el);
    if (!visible(el) || info.reason) return info.reason || "输入框不可用";
    if (previous && (info.label !== previous.label || info.heading !== previous.heading)) return "字段已变化";
    el.click();
    const root = el.getRootNode();
    const matchingOptions = () => {
      const list = (el.getAttribute("aria-controls") || el.getAttribute("aria-owns") || "").split(/\s+/)
        .map(id => root.getElementById(id)).find(node => node && visible(node));
      return list ? [...list.querySelectorAll('[role="option"]')].filter(node => visible(node) && !node.matches('[aria-disabled="true"],:disabled') && clean(node.textContent) === clean(text)) : [];
    };
    await waitForPage(() => matchingOptions().length > 0, root);
    if (ticket !== operationTicket || pageUrl !== location.href) return "网页或助手已切换";
    const current = fieldInfo(el);
    if (!visible(el) || current.reason) return current.reason || "输入框不可用";
    if (current.label !== info.label || current.heading !== info.heading || current.key !== info.key || current.type !== info.type) return "字段已变化";
    const options = matchingOptions();
    if (options.length !== 1) return "下拉选项不匹配，请手动选择";
    attempt.written = true;
    options[0].click();
    await waitForPage(() => clean(valueOf(el)) === clean(text), root);
    return clean(valueOf(el)) === clean(text) ? "" : "网页未确认下拉选择，请手动核对";
  }
  function write(el, text, previous, attempt) {
    if (!el || typeof text !== "string" || !text || !visible(el) || nonText.test(el.type || "")) return "输入框不可用";
    const info = fieldInfo(el);
    if (info.reason) return info.reason;
    if (previous && (info.key !== previous.key || info.type !== previous.type || info.label !== previous.label || info.heading !== previous.heading)) return "字段已变化";
    const win = el.ownerDocument.defaultView;
    let value = text;
    if (el.tagName === "SELECT") {
      const candidates = [...el.options].filter(o => !o.disabled && !o.parentElement?.disabled && clean(o.textContent) === clean(text));
      if (candidates.length !== 1) return "选项不匹配";
      value = candidates[0].value;
    } else if (el.tagName === "INPUT") {
      if (info.kind === "month" || info.kind === "custom-month") {
        const match = /^(\d{4})[年./-](\d{1,2})月?(?:[-/.]\d{1,2})?$/.exec(text);
        if (!match) return "月份格式不匹配";
        value = match[1] + "-" + match[2].padStart(2, "0");
      } else if (info.kind === "date" || info.kind === "custom-date") {
        const match = /^(\d{4})[年./-](\d{1,2})[月./-](\d{1,2})日?$/.exec(text);
        if (!match) return "日期格式不匹配";
        value = match[1] + "-" + match[2].padStart(2, "0") + "-" + match[3].padStart(2, "0");
      }
      if (info.kind.startsWith("custom-")) value = value.replace(/-/g, el.placeholder.includes("/") ? "/" : el.placeholder.includes(".") ? "." : "-");
      if (/[\r\n]/.test(value) || (el.maxLength >= 0 && value.length > el.maxLength)) return "字段长度或格式不匹配";
    } else if (el.tagName === "TEXTAREA" && el.maxLength >= 0 && value.length > el.maxLength) return "超过字数限制";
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
    if (!samePage) history = savedHistory || [];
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
    if (m.action === "check") reply(true);
    else if (m.action === "scan") reply(scan());
    else if (m.action === "undo") { scan(); reply(undo()); }
    else if (m.action === "current" || m.action === "fill") {
      if (m.action === "current") {
        const focused = lastFocused;
        scan(); lastFocused = focused;
      }
      const entries = m.action === "current" ? [{ id: [...controls].find(([, c]) => c.el === lastFocused)?.[0], value: m.value }] : m.entries;
      (async () => {
        const recorded = [], results = [];
        const batch = { source: m.source, entries: recorded };
        const operationTicket = ticket;
        for (const { id, value } of entries) {
          if (ticket !== operationTicket || pageUrl !== location.href) { results.push({ id, reason: "网页或助手已切换" }); continue; }
          const target = controls.get(id), before = target && valueOf(target.el);
          const entry = target && typeof value === "string" && value && visible(target.el) && !fieldInfo(target.el).reason
            ? { fingerprint: target.fingerprint, unique: target.unique, label: target.info.label, before, pending: true } : null;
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
          const reason = ticket !== operationTicket || pageUrl !== location.href ? "网页或助手已切换"
            : target?.info.kind === "combobox" ? await writeCombo(target.el, value, target.info, operationTicket, attempt) : write(target?.el, value, target?.info, attempt);
          const actual = target && valueOf(target.el);
          // Page formatting can change a value even when validation reports failure.
          if (entry) {
            if (attempt.written && actual !== before) { entry.value = actual; delete entry.pending; }
            // A timed-out click may still take effect, including after SPA navigation.
            else if (attempt.written && target.info.kind === "combobox") entry.unsettled = documentToken;
            else discard();
          }
          results.push({ id, reason });
        }
        reply({ results, history });
      })().catch(() => reply({ error: "填写未完成，请重新打开助手核对已填内容" }));
      return true;
    }
  });
})();
