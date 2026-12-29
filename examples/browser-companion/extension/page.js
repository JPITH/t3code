export function receivePart(origin, session, index, data) {
  if (location.origin !== origin) return { error: "Page changed" };
  if (index === 0) globalThis.companionParts = { session, list: [] };
  const parts = globalThis.companionParts;
  if (parts?.session !== session || parts.list.length !== index) return { error: "Page changed" };
  const bytes =
    Uint8Array.fromBase64?.(data) ?? Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  parts.list.push(new Blob([bytes]));
  return {};
}
// Called on the file field whose dialog the page just opened. It may not be in the document.
export function registerPicker(session, ref) {
  if (globalThis.companion?.session !== session)
    globalThis.companion = { session, refs: new Map() };
  globalThis.companion.refs.set(ref, { node: this, picker: true });
}
// Fixed functions run in an isolated CDP world. Arguments are always passed by value.
export function stepInPage(step, origin, session) {
  if (location.origin !== origin) return { error: "Page changed" };
  const visible = (node) => {
    for (let host = node.getRootNode().host; host; host = host.getRootNode().host) {
      if (host.closest("a[href],button,[inert],[aria-hidden=true],[aria-disabled=true]"))
        return false;
    }
    const rect = node.getBoundingClientRect();
    if (
      !rect.width ||
      !rect.height ||
      rect.bottom <= 0 ||
      rect.top >= innerHeight ||
      rect.left >= innerWidth ||
      rect.right <= 0 ||
      node.closest("[inert],[aria-hidden=true]")
    )
      return false;
    const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
    const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot && !node.contains(hit)) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return (
      node.contains(hit) &&
      node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) !== false
    );
  };
  const buttons =
    "button,a[href],[role=button],[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=combobox],[role=treeitem],[role=switch],summary,[role=checkbox],[role=radio],[role=slider],[role=spinbutton],input[type=checkbox],input[type=radio]";
  function fieldLabel(node) {
    const ids = node.getAttribute("aria-labelledby");
    if (ids) {
      const name = ids
        .trim()
        .split(/\s+/)
        .map((id) => node.getRootNode().getElementById(id)?.innerText)
        .filter(Boolean)
        .join(" ");
      if (name) return name;
    }
    const source = node.labels?.[0];
    if (!source) return "";
    if (!source.contains(node)) return source.innerText;
    const copy = source.cloneNode(true);
    copy.querySelectorAll("input,textarea,select").forEach((element) => element.remove());
    return copy.textContent.trim();
  }
  const sensitive = (node) =>
    !!node &&
    node.type !== "file" &&
    (node.type === "password" ||
      /password|passwd|one.time|cc-|webauthn|mot.de.passe|secret|token|otp|credit|carte|card|iban|pin.?code|\bpin\b|passcode|cvv|cvc|cryptogram|security.?code|verification.?code|code.de.v.rification|code.unique|2fa|mfa|num.ro.de.carte|date.d.expiration|ccnum|ccnumber|ccexp|ccmonth|ccyear|auth.?code|code.de.s.curit/i.test(
        [
          node.autocomplete,
          node.getAttribute("autocomplete"),
          node.name,
          node.id,
          node.placeholder,
          node.ariaLabel,
          fieldLabel(node),
        ].join(" "),
      ));
  const blocked = { error: "Sensitive field. Ask the user to enter it directly." };
  const editable = (node) =>
    ((node instanceof HTMLInputElement &&
      ["text", "search", "url", "email", "tel", "number"].includes(node.type)) ||
      node instanceof HTMLTextAreaElement ||
      (node instanceof HTMLSelectElement && !node.multiple) ||
      node.isContentEditable) &&
    !node.readOnly &&
    !sensitive(node);
  const label = (node) =>
    (
      node.ariaLabel ||
      fieldLabel(node) ||
      (node.matches("input[type=button],input[type=submit]") && node.value) ||
      (node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement
        ? node.name
        : node.innerText) ||
      node.placeholder ||
      node.title ||
      ""
    )
      .trim()
      .slice(0, 100);
  if (step.action === "diagnostics") {
    const [nav] = performance.getEntriesByType("navigation");
    const resources = performance
      .getEntriesByType("resource")
      .filter((entry) => entry.name.startsWith(origin + "/"))
      .slice(-30)
      .map((entry) => ({
        kind: entry.initiatorType,
        status: entry.responseStatus,
        durationMs: Math.round(entry.duration),
        transferBytes: entry.transferSize,
      }));
    return {
      viewport: {
        width: innerWidth,
        height: innerHeight,
        pixelRatio: devicePixelRatio,
      },
      ready: document.readyState,
      navigation: nav && {
        firstByteMs: Math.round(nav.responseStart),
        domReadyMs: Math.round(nav.domContentLoadedEventEnd),
        loadMs: Math.round(nav.loadEventEnd),
      },
      resources,
    };
  }
  // Traverse open component roots only. Closed roots and frames stay isolated.
  function* find(root, selector) {
    for (const el of root.querySelectorAll("*")) {
      if (el.matches(selector)) yield el;
      if (el.shadowRoot) yield* find(el.shadowRoot, selector);
    }
  }
  const toggle = "input[type=checkbox],input[type=radio]";
  const disabled = (node) =>
    node.matches(":disabled") || node.closest('[aria-disabled="true"],[inert]');
  const checked = (node) =>
    node.matches(toggle)
      ? node.indeterminate
        ? "mixed"
        : String(node.checked)
      : node.getAttribute("aria-checked");
  const input =
    "input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox]";
  const redacted = (node) => node.matches(input) && sensitive(node);
  function safeText() {
    const walker = document.createTreeWalker(
      document.body || document.documentElement,
      NodeFilter.SHOW_TEXT,
    );
    let result = "",
      n,
      count = 0;
    while ((n = walker.nextNode()) && result.length < 8000 && count++ < 20000) {
      const parent = n.parentElement;
      if (
        !parent ||
        parent.closest(
          "script,style,noscript,template,textarea,select,[hidden],[aria-hidden=true],[contenteditable],[role=textbox]",
        ) ||
        !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      )
        continue;
      const t = n.textContent.trim();
      if (t) result += t + " ";
    }
    return result.slice(0, 8000);
  }
  if (step.mode === "text") return { text: safeText() };
  if (step.mode === "capture") {
    for (const node of find(document, input))
      if (redacted(node) && node.getClientRects().length) return blocked;
    return { ok: true };
  }
  if (step.action === "snapshot") {
    const refs = new Map();
    globalThis.companion = { session, refs };
    const items = [];
    for (const node of find(document, buttons + "," + input)) {
      if (
        node.parentElement?.closest("button,a[href]") &&
        !node.matches("button,a[href],input,textarea,select")
      )
        continue;
      // Sites usually hide the real file field behind a button or a drop zone.
      const picker = node.matches("input[type=file]");
      const seen = visible(node);
      if ((!seen && !picker) || disabled(node)) continue;
      if (
        node.matches(input) &&
        !editable(node) &&
        !node.matches(toggle) &&
        !node.matches("input[type=button],input[type=submit],input[type=file]") &&
        !redacted(node)
      )
        continue;
      const ref = crypto.randomUUID();
      if (redacted(node)) {
        refs.set(ref, { node, blocked: true });
        items.push({ ref, type: "sensitive", label: "User input required" });
        if (items.length === 120) break;
        continue;
      }
      refs.set(ref, {
        node,
        expanded: node.ariaExpanded,
        label: label(node),
        checked: checked(node),
        type: node.type,
        role: node.role,
        href: node.href,
      });
      if (node instanceof HTMLSelectElement) {
        const options = Array.from(node.options)
          .filter((o) => !o.matches(":disabled") && !o.hidden && !o.closest("optgroup[hidden]"))
          .slice(0, 60)
          .map((o) => o.label.slice(0, 100));
        const value = node.selectedOptions[0]?.label.slice(0, 100);
        items.push({ ref, label: label(node), type: "select", value, options });
      } else {
        items.push({
          ref,
          label: label(node) || (picker ? node.accept || node.name : ""),
          ...(picker && !seen ? { hidden: true } : {}),
          ...(node.hasAttribute("aria-expanded")
            ? { expanded: node.getAttribute("aria-expanded") === "true" }
            : {}),
          ...(checked(node) !== null ? { checked: checked(node) } : {}),
          ...(editable(node) && !node.isContentEditable && node.value
            ? { value: node.value.slice(0, 100) }
            : node.ariaValueNow
              ? { value: node.ariaValueText || node.ariaValueNow }
              : {}),
          ...(node.hasAttribute("aria-selected") ? { selected: node.ariaSelected === "true" } : {}),
          type:
            node.type === "file"
              ? "file"
              : node.matches(toggle)
                ? node.type
                : editable(node)
                  ? "text"
                  : node.getAttribute("role") || node.localName,
        });
      }
      if (items.length === 120) break;
    }
    return { origin, text: safeText(), title: document.title.slice(0, 120), items };
  }
  if (step.action === "scroll") {
    const sign = step.direction === "up" ? -1 : 1;
    const canScroll = (el) =>
      el.scrollHeight > el.clientHeight + 1 &&
      /auto|scroll/.test(getComputedStyle(el).overflowY) &&
      (sign < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    const popup = [...find(document, "[role=listbox],[role=menu],dialog[open],[role=dialog]")]
      .reverse()
      .find(visible);
    const pool = popup ? [popup, ...find(popup, "*")] : [];
    let target = pool.find(canScroll);
    if (step.ref) {
      const held = globalThis.companion?.session === session && globalThis.companion.refs.get(step.ref);
      let el = held?.node;
      if (!el?.isConnected) return { error: "Stale reference. Take another snapshot." };
      const scrollable = (el) =>
        el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY);
      while (el && !scrollable(el)) el = el.parentElement || el.getRootNode().host;
      if (!el || el === document.documentElement || el === document.body)
        return { error: "This item is not in a scrollable list. Scroll without ref." };
      target = el;
    } else if (
      !popup &&
      !canScroll(document.scrollingElement || document.documentElement) &&
      document.documentElement.scrollHeight <= innerHeight + 1
    ) {
      target = [...find(document, "main,section,div,ul,article")]
        .filter((el) => canScroll(el) && visible(el))
        .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    }
    if (target) {
      const before = target.scrollTop;
      target.scrollBy({ top: sign * target.clientHeight * 0.8, behavior: "instant" });
      return { scrolled: target.scrollTop !== before, container: true };
    }
    if (popup) return { scrolled: false, container: true };
    const before = scrollY;
    window.scrollBy({
      top: innerHeight * (step.direction === "up" ? -0.8 : 0.8),
      behavior: "instant",
    });
    return { scrolled: scrollY !== before };
  }
  const state = globalThis.companion;
  const entry = state?.session === session && state.refs.get(step.ref);
  let node = entry?.node;
  if (step.mode === "after") {
    if (!node) return { clicked: true };
    if (node.matches(toggle)) return { clicked: true, checked: checked(node) };
    if (entry.expanded != null && node.isConnected) {
      if (entry.expanded === node.ariaExpanded)
        return {
          unchanged: true,
          combo:
            entry.expanded === "false" &&
            node.matches("[role=combobox]") &&
            document.activeElement === node,
        };
      return { clicked: true, expanded: node.ariaExpanded === "true" };
    }
    return { clicked: true };
  }
  if (step.mode === "focus" || step.mode === "point") {
    const focus = step.mode === "focus";
    if (!focus && (step.x < 0 || step.y < 0 || step.x >= innerWidth || step.y >= innerHeight))
      return { error: "Outside viewport" };
    node = focus ? document.activeElement : document.elementFromPoint(step.x, step.y);
    while (node?.shadowRoot) {
      const inner = focus
        ? node.shadowRoot.activeElement
        : node.shadowRoot.elementFromPoint(step.x, step.y);
      if (!inner || inner === node) break;
      node = inner;
    }
    if (!node) return { error: "No target" };
    if (node.matches("iframe,frame")) return { frame: true };
    const control = node.closest(buttons + "," + input + ",label,input[type=submit]");
    if (control) node = control.control || control;
  } else {
    if (entry?.blocked || (node && redacted(node))) return blocked;
    if (step.action === "upload") {
      if (!node || (!entry.picker && !node.isConnected) || disabled(node))
        return { error: "Stale reference. Take another snapshot." };
    } else if (
      !node?.isConnected ||
      !visible(node) ||
      label(node) !== entry.label ||
      checked(node) !== entry.checked ||
      node.type !== entry.type ||
      node.role !== entry.role ||
      node.href !== entry.href ||
      disabled(node)
    )
      return { error: "Stale reference. Take another snapshot." };
  }
  if (redacted(node)) return blocked;
  if (step.mode === "point" && entry && !entry.node.contains(node) && !node.contains(entry.node))
    return { error: "Target moved. Take another snapshot." };
  if (disabled(node)) return { error: "Disabled control" };
  const submit = node.form?.querySelector?.(
    "button:not([type]),button[type=submit],input[type=submit]",
  );
  const command = (el) =>
    el
      ? [
          label(el),
          el.title,
          el.name,
          el.id,
          el.type === "submit" ? el.value : "",
          el.getAttribute("aria-label"),
        ].join(" ")
      : "";
  if (
    !step.confirm &&
    ["click", "rightClick", "doubleClick", "drag", "key"].includes(step.action) &&
    /pay|buy|purchase|order now|checkout|delete|remove|transfer|send money|payer|acheter|achat|paiement|commander|supprimer|effacer|virer|virement|transf.rer|envoyer de l.argent/i.test(
      command(node) + " " + (step.key === "Enter" ? command(submit) : ""),
    )
  )
    return { error: "Obtain the user’s approval for this action first, then set confirm:true." };
  if (step.mode === "focus") {
    if (step.action === "type" && (!editable(node) || node.matches("select")))
      return { error: "Focus an ordinary text field first" };
    return { ok: true };
  }
  if (step.mode === "point" || step.mode === "target") {
    if (node.type === "file") return { error: "Use upload with this ref and a server file" };
    const link = node.closest("a[href]");
    const rect = node.getBoundingClientRect();
    return {
      x: (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2,
      y: (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2,
      // A generated file has no network address. Its transfer checks the page it came from.
      href:
        (link && !(link.hasAttribute("download") && /^(blob|data):/.test(link.href))
          ? link.href
          : "") ||
        (node.form && node.type === "submit" ? node.formAction || node.form.action : undefined),
      menu: entry?.expanded != null,
      toggle: node.matches(toggle),
    };
  }
  if (step.action === "upload") {
    if (node.type !== "file" || node.webkitdirectory)
      return { error: "Choose a file field" };
    const parts = globalThis.companionParts;
    delete globalThis.companionParts;
    if (parts?.session !== session) return { error: "File not received" };
    const types = {
      pdf: "application/pdf",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
      webp: "image/webp",
      gif: "image/gif",
      svg: "image/svg+xml",
      mp4: "video/mp4",
      mp3: "audio/mpeg",
      zip: "application/zip",
      csv: "text/csv",
      txt: "text/plain",
      json: "application/json",
      apk: "application/vnd.android.package-archive",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
    const store = new DataTransfer();
    const type = types[step.file.split(".").at(-1).toLowerCase()] ?? "";
    store.items.add(new File(parts.list, step.file, { type }));
    node.files = store.files;
    node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
    return { uploaded: true, size: store.files[0].size };
  }
  if (step.action === "inspect") {
    const { x, y, width, height } = node.getBoundingClientRect();
    const { display, position, color, backgroundColor, fontSize, fontWeight, padding, margin } =
      getComputedStyle(node);
    return {
      tag: node.localName,
      rect: { x, y, width, height },
      display,
      position,
      color,
      backgroundColor,
      fontSize,
      fontWeight,
      padding,
      margin,
    };
  }
  if ((step.action === "fill" || step.action === "select") && editable(node)) {
    if (step.action === "select" && !(node instanceof HTMLSelectElement))
      return { error: "Use click for ARIA options" };
    if (node instanceof HTMLSelectElement) {
      const matches = Array.from(node.options).filter(
        (o) =>
          o.label === step.text &&
          !o.matches(":disabled") &&
          !o.hidden &&
          !o.closest("optgroup[hidden]"),
      );
      if (matches.length !== 1) return { error: "Choose one unique enabled option by exact label" };
      if (step.mode === "verify")
        return node.selectedOptions[0]?.label === step.text
          ? { filled: true }
          : { error: "Selection rejected" };
      node.selectedIndex = matches[0].index;
    } else {
      if (step.mode === "verify") {
        const value = node.isContentEditable ? node.innerText : node.value;
        if (value === step.text) return { filled: true };
        // Phone, amount and date masks only change separators.
        const plain = (text) => text.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
        if (plain(value) && plain(value) === plain(step.text))
          return { filled: true, reformatted: value.slice(0, 200) };
        return { error: "The site changed the value. The field now contains: " + JSON.stringify(value.slice(0, 200)) };
      }
      node.focus({ preventScroll: true });
      if (node.getRootNode().activeElement !== node || redacted(node)) return blocked;
      if (node.isContentEditable) document.getSelection().selectAllChildren(node);
      else node.select();
      return { insert: true };
    }
    node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
    return { filled: true };
  }
  if (node.matches("[role=slider],[role=spinbutton],input[type=range]"))
    return {
      error: `Not a text field. Range ${node.ariaValueMin ?? node.min ?? "?"} to ${node.ariaValueMax ?? node.max ?? "?"}. Click it by ref, press ArrowLeft or ArrowRight, then read its value in a snapshot.`,
    };
  return { error: "Unsupported control" };
}

// The page cannot invoke the stop control through synthetic events.
export function markActivity(origin, session, action, until) {
  if (location.origin !== origin) return;
  const old = globalThis.companionActivity;
  if (!action && globalThis.companion?.session === session) globalThis.companion = undefined;
  if (!action && old?.session !== session) return;
  if (action && old?.session === session && old.host.isConnected) return old.update(action);
  old?.remove();
  if (!action || until <= Date.now()) return;
  const host = document.createElement("div");
  host.style.cssText =
    "all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important";
  const root = host.attachShadow({ mode: "closed" });
  const fr = navigator.language.startsWith("fr");
  const names = fr
    ? {
        idle: "Partage actif",
        snapshot: "Lecture",
        click: "Clic",
        fill: "Saisie",
        scroll: "Défilement",
        inspect: "Inspection",
        diagnostics: "Diagnostic",
        screenshot: "Capture",
      }
    : {
        idle: "Sharing",
        snapshot: "Reading",
        click: "Clicking",
        fill: "Typing",
        scroll: "Scrolling",
        inspect: "Inspecting",
        diagnostics: "Diagnostics",
        screenshot: "Capturing",
      };
  const style = document.createElement("style");
  style.textContent = `
    aside{position:fixed;inset:0;box-shadow:inset 0 0 0 3px #6854ec;pointer-events:none}
    section{position:absolute;top:3px;left:50%;transform:translateX(-50%);display:flex;align-items:center;
      padding-left:15px;background:#4431b7;color:white;border-radius:0 0 15px 15px;
      font:600 14px/1 system-ui;white-space:nowrap;box-shadow:0 4px 16px #14113835}
    section.bottom{top:auto;bottom:3px;border-radius:15px 15px 0 0}
    span{margin:0 8px;border-left:1px solid #ffffff60;padding-left:10px}
    button{pointer-events:auto;cursor:pointer;border:0;color:inherit;background:transparent;width:48px;height:48px;display:grid;place-items:center}
    button:hover,button:focus-visible{background:#ffffff26;border-radius:12px}
    button:last-child:before{content:"";width:13px;height:13px;background:white;border-radius:3px}
    button:first-of-type:before{content:"";width:8px;height:8px;border:solid white;border-width:0 2px 2px 0;transform:rotate(45deg)}
    .bottom button:first-of-type{transform:rotate(180deg)}
    aside.idle{box-shadow:inset 0 0 0 1px #6854ec}
    .idle section{background:#26243b}
    @media(prefers-color-scheme:dark){aside{box-shadow:inset 0 0 0 3px #ad9fff}section{background:#5440c9}}
  `;
  const frame = document.createElement("aside"),
    bar = document.createElement("section");
  const status = document.createElement("span");
  status.setAttribute("role", "status");
  bar.append("T3", status);
  function control(name, fn) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = button.ariaLabel = name;
    button.onclick = (event) => {
      if (event.isTrusted) fn();
    };
    bar.append(button);
  }
  control(fr ? "Déplacer" : "Move", () => bar.classList.toggle("bottom"));
  control(fr ? "Arrêter le partage" : "Stop sharing", () => {
    globalThis.companion = undefined;
    globalThis.stopCompanion(session);
  });
  frame.append(bar);
  root.append(style, frame);
  document.documentElement.append(host);
  function update(key) {
    status.textContent = names[key] || (fr ? "En cours" : "Working");
    frame.classList.toggle("idle", key === "idle");
  }
  function remove() {
    host.remove();
    clearTimeout(timer);
    window.removeEventListener("pagehide", remove);
    if (globalThis.companionActivity?.host === host) delete globalThis.companionActivity;
  }
  const timer = setTimeout(remove, Math.min(2147483647, until - Date.now()));
  window.addEventListener("pagehide", remove);
  globalThis.companionActivity = { host, session, update, remove };
  update(action);
}
