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
  const listening = new WeakSet();
  const selector = 'input,textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"],[role="combobox"]';
  const clean = text => (text || "").replace(/[\s*＊:：()（）_-]+/g, "").toLowerCase();
  const rules = [
    ["basic", "name", /^(姓名|中文名|真实姓名|fullname|name|yourname)$/],
    ["basic", "phone", /^(手机|手机号|手机号码|联系电话|联系方式|移动电话|phone|mobile|tel|phonenumber|mobilephone)$/],
    ["basic", "email", /^(电子邮件|电子邮箱|联系邮箱|邮箱|邮箱地址|email|emailaddress)$/],
    ["basic", "location", /^(现居住地|居住地|现居地|现居城市|当前居住城市|所在城市|currentcity|currentlocation)$/],
    ["basic", "links", /^(个人网站|个人主页|个人链接|个人作品链接|website|portfolio)$/],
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
    const caption = (el.labels?.[0] || item?.querySelector("label,.label,.ant-form-item-label"))?.cloneNode(true);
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
    const custom = el.getAttribute("role") === "combobox" || Boolean(el.closest('.ant-select,.el-select,.ant-picker,.el-date-editor,[aria-haspopup=listbox]'));
    const value = el.isContentEditable ? el.textContent : el.value;
    const hasValue = el.tagName === "SELECT"
      ? Boolean(el.value && !/^(请选择|请选择.*|select|please select.*)$/i.test(el.selectedOptions[0]?.textContent?.trim() || ""))
      : Boolean(value?.trim());
    let reason = "";
    if (denied) reason = "本人填写";
    else if (el.disabled || el.matches(":disabled") || el.readOnly || el.closest('[aria-readonly=true],[aria-disabled=true]')) reason = "只读";
    else if (custom || (el.tagName === "SELECT" && el.multiple)) reason = "请手动选择";
    else if (hasValue) reason = "已有内容";
    return { label, type, key, reason, heading: heading.trim().slice(0, 60), kind: el.tagName === "SELECT" ? "select" : el.type || "text",
      options: el.tagName === "SELECT" ? Array.from(el.options).filter(o => !o.disabled && !o.parentElement?.disabled).map(o => o.textContent.trim()) : [] };
  }
  function scan() {
    const fields = [], frames = new Set(), sections = new Map();
    controls.clear();
    function walk(root) {
      if (!listening.has(root)) {
        listening.add(root);
        root.addEventListener("focusin", event => {
          const el = event.composedPath()[0];
          if (el?.matches?.(selector)) lastFocused = el;
        }, true);
      }
      if (root.activeElement?.matches(selector)) lastFocused = root.activeElement;
      for (const el of root.querySelectorAll(selector)) {
        if (!visible(el) || nonText.test(el.type || "") || el.parentElement?.closest('[contenteditable=true],[contenteditable=plaintext-only]')) continue;
        const id = crypto.randomUUID ? crypto.randomUUID() : String(Math.random());
        const info = fieldInfo(el);
        const section = el.closest("fieldset,section,[role=group],.resume-section,.resume-block,.resume-item") || root;
        if (!sections.has(section)) sections.set(section, sections.size);
        controls.set(id, { el, info }); fields.push({ id, section: sections.get(section), ...info });
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) walk(el.shadowRoot);
        if (el.tagName !== "IFRAME" || !visible(el)) continue;
        if (el.contentDocument) walk(el.contentDocument);
        else if (/^https?:\/\//.test(el.src)) frames.add(el.src);
      }
    }
    walk(document);
    return { fields, frames: [...frames] };
  }
  function write(el, text, previous) {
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
      if (info.kind === "month") {
        const match = /^(\d{4})[年./-](\d{1,2})月?(?:[-/.]\d{1,2})?$/.exec(text);
        if (!match) return "月份格式不匹配";
        value = match[1] + "-" + match[2].padStart(2, "0");
      }
      if (/[\r\n]/.test(value) || (el.maxLength >= 0 && value.length > el.maxLength)) return "字段长度或格式不匹配";
    } else if (el.tagName === "TEXTAREA" && el.maxLength >= 0 && value.length > el.maxLength) return "超过字数限制";
    let restore;
    const notifyChange = () => {
      for (const name of ["input", "change"]) el.dispatchEvent(new win.Event(name, { bubbles: true, composed: true }));
    };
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
  function open(nextTicket) {
    ticket = nextTicket;
    pageUrl = location.href;
    host?.remove();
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
      open(m.ticket); reply(true); return;
    }
    if (!host?.isConnected || !ticket || ticket !== m.ticket) { reply({ error: "浮窗已失效" }); return; }
    if (pageUrl !== location.href) { reply({ error: "网页地址已变化，请重新打开浮窗" }); return; }
    if (m.action === "check") reply(true);
    else if (m.action === "scan") reply(scan());
    else if (m.action === "current") reply(write(lastFocused, m.value));
    else if (m.action === "fill") reply(m.entries.map(({ id, value }) => {
      const target = controls.get(id);
      return { id, reason: write(target?.el, value, target?.info) };
    }));
  });
})();
