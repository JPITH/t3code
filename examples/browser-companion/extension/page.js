// Serialized by chrome.scripting into the top frame's isolated world. No page-supplied code.
export function stepInPage(step, origin, session) {
  if (location.origin !== origin) return { error: "Page changed" };
  const visible = (node) => {
    for (let host = node.getRootNode().host; host; host = host.getRootNode().host) {
      if (host.closest('a[href],button,[inert],[aria-hidden=true],[aria-disabled=true]')) return false;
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
    return node.contains(hit) && node.checkVisibility?.({opacityProperty:true,visibilityProperty:true}) !== false;
  };
  const buttons =
    "button,a[href],[role=button],[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=combobox],[role=treeitem],[role=switch],summary,[role=checkbox],[role=radio],input[type=checkbox],input[type=radio]";
  function fieldLabel(node) {
    const ids = node.getAttribute("aria-labelledby");
    if (ids) {
      const name = ids.trim().split(/\s+/).map(id => node.getRootNode().getElementById(id)?.innerText).filter(Boolean).join(" ");
      if (name) return name;
    }
    const source = node.labels?.[0];
    if (!source) return "";
    if (!source.contains(node)) return source.innerText;
    const copy = source.cloneNode(true);
    copy
      .querySelectorAll("input,textarea,select")
      .forEach((element) => element.remove());
    return copy.textContent.trim();
  }
  const editable = (node) =>
    ((node instanceof HTMLInputElement &&
      ["text", "search", "url"].includes(node.type)) ||
      node instanceof HTMLTextAreaElement ||
      (node instanceof HTMLSelectElement && !node.multiple)) &&
    !node.readOnly &&
    (!node.autocomplete || ["off", "url"].includes(node.autocomplete)) &&
    !/password|secret|token|otp|credit|card|iban|pin|passcode/i.test(
      [
        node.name,
        node.id,
        node.placeholder,
        node.ariaLabel,
        fieldLabel(node),
      ].join(" "),
    );
  const label = (node) =>
    (
      node.ariaLabel ||
      fieldLabel(node) ||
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
  const disabled = node => node.matches(":disabled") || node.closest('[aria-disabled="true"],[inert]');
  const checked = node => node.matches(toggle) ? (node.indeterminate ? "mixed" : String(node.checked)) : node.getAttribute("aria-checked");
  if (step.action === "snapshot") {
    const refs = new Map();
    globalThis.companion = { session, refs };
    const items = [];
    for (const node of find(document,
      buttons + ",input,select,textarea",
    )) {
      if (
        node.parentElement?.closest("button,a[href]") &&
        !node.matches("button,a[href],input,textarea,select")
      )
        continue;
      if (!visible(node) || disabled(node))
        continue;
      if (node.matches("input,select,textarea") && !editable(node) && !node.matches(toggle)) continue;
      const ref = crypto.randomUUID();
      refs.set(ref, { node, label: label(node), checked: checked(node), type: node.type, role: node.role, href: node.href });
      if (node instanceof HTMLSelectElement) {
        const options = Array.from(node.options)
          .filter(
            (o) =>
              !o.matches(":disabled") &&
              !o.hidden &&
              !o.closest("optgroup[hidden]"),
          )
          .slice(0, 60)
          .map((o) => o.label.slice(0, 100));
        items.push({ ref, label: label(node), type: "select", options });
      } else {
        items.push({
          ref,
          label: label(node),
          ...(node.hasAttribute("aria-expanded")
            ? { expanded: node.getAttribute("aria-expanded") === "true" }
            : {}),
          ...(checked(node) !== null ? {checked: checked(node)} : {}),
          ...(node.hasAttribute("aria-selected") ? {selected: node.ariaSelected === "true"} : {}),
          type: node.matches(toggle) ? node.type : editable(node)
            ? "text"
            : node.getAttribute("role") || node.localName,
        });
      }
      if (items.length === 120) break;
    }
    return { origin, title: document.title.slice(0, 120), items };
  }
  if (step.action === "scroll") {
    const sign = step.direction === "up" ? -1 : 1;
    const canScroll = el => el.scrollHeight > el.clientHeight + 1 &&
      /auto|scroll/.test(getComputedStyle(el).overflowY) &&
      (sign < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    const popup = [...find(document, '[role=listbox],[role=menu],dialog[open],[role=dialog]')].reverse().find(visible);
    const pool = popup ? [popup, ...find(popup, "*")] : [];
    let target = pool.find(canScroll);
    if (!popup && !canScroll(document.scrollingElement || document.documentElement) &&
        document.documentElement.scrollHeight <= innerHeight + 1) {
      target = [...find(document, "main,section,div,ul,article")].filter(el => canScroll(el) && visible(el))
        .sort((a,b) => b.clientWidth*b.clientHeight-a.clientWidth*a.clientHeight)[0];
    }
    if (target) {
      const before = target.scrollTop;
      target.scrollBy({top: sign * target.clientHeight * .8, behavior:"instant"});
      return { scrolled: target.scrollTop !== before, container: true };
    }
    if (popup) return {scrolled:false, container:true};
    const before = scrollY;
    window.scrollBy({
      top: innerHeight * (step.direction === "up" ? -0.8 : 0.8),
      behavior: "instant",
    });
    return { scrolled: scrollY !== before };
  }
  const state = globalThis.companion;
  const entry = state?.session === session && state.refs.get(step.ref);
  const node = entry?.node;
  if (
    !node?.isConnected ||
    !visible(node) ||
    label(node) !== entry.label || checked(node) !== entry.checked ||
    node.type !== entry.type || node.role !== entry.role || node.href !== entry.href ||
    disabled(node)
  )
    return { error: "Stale reference. Take another snapshot." };
  if (step.action === "inspect") {
    const { x, y, width, height } = node.getBoundingClientRect();
    const {
      display,
      position,
      color,
      backgroundColor,
      fontSize,
      fontWeight,
      padding,
      margin,
    } = getComputedStyle(node);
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
  if (step.action === "fill" && editable(node)) {
    if (node instanceof HTMLSelectElement) {
      const matches = Array.from(node.options).filter(
        (o) =>
          o.label === step.text &&
          !o.matches(":disabled") &&
          !o.hidden &&
          !o.closest("optgroup[hidden]"),
      );
      if (matches.length !== 1)
        return { error: "Choose one unique enabled option by exact label" };
      node.selectedIndex = matches[0].index;
    } else {
      const proto =
        node instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(node, step.text);
    }
    node.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
    const applied = () => node instanceof HTMLSelectElement
      ? node.selectedOptions[0]?.label === step.text : node.value === step.text;
    return new Promise(resolve => setTimeout(() => resolve(node.isConnected && applied()
      ? { filled: true } : {error: "Field rejected or reformatted the value. Check before retrying."}), 75));
  }
  if (
    step.action === "click" &&
    node.matches(buttons) &&
    (!node.matches("input,textarea,select") || node.matches(toggle))
  ) {
    if (node.matches(toggle)) {
      if (node.closest("a[href],button")) return {error:"Nested control"};
      node.click();
      return {clicked:true, checked:checked(node)};
    }
    const baseTarget =
      document.querySelector("base[target]")?.target || "_self";
    const allowed = (url, target) => {
      const destination = new URL(url, location.href);
      return (
        destination.origin === origin &&
        ["http:", "https:"].includes(destination.protocol) &&
        (target || baseTarget).toLowerCase() === "_self"
      );
    };
    const link = node.closest("a[href]");
    if (
      link &&
      (!(link instanceof HTMLAnchorElement) ||
        link.hasAttribute("download") ||
        !allowed(link.href, link.target))
    )
      return { error: "Link leaves the shared tab or site" };
    const button = node.closest("button");
    if (button?.form && button.type === "submit") {
      // A form field named "action" or "getAttribute" can shadow the form's own properties.
      const action = Object.getOwnPropertyDescriptor(
        HTMLFormElement.prototype,
        "action",
      ).get;
      const url = button.hasAttribute("formaction")
        ? button.formAction
        : action.call(button.form);
      const target =
        button.getAttribute("formtarget") ??
        Element.prototype.getAttribute.call(button.form, "target");
      if (!allowed(url, target))
        return { error: "Form leaves the shared tab or site" };
    }
    if (
      node.matches(
        '[aria-haspopup="menu"],[aria-haspopup="listbox"],[role=combobox]',
      )
    ) {
      // Some controls toggle on both pointerdown and click. Never send
      // both in one turn: framework state can be committed asynchronously.
      const before = node.getAttribute("aria-expanded");
      node.click();
      if (before === null) return { clicked: true };
      return (async () => {
        const changed = () => node.getAttribute("aria-expanded") !== before;
        const settle = () => new Promise((resolve) => setTimeout(resolve, 120));
        await settle();
        if (changed()) return { clicked: true, expanded: before === "false" };
        if (
          globalThis.companion?.session === session &&
          before === "false" &&
          node.isConnected &&
          visible(node) &&
          node.matches("[role=combobox]") &&
          !disabled(node) &&
          label(node) === entry.label &&
          !node.closest("a[href]")
        ) {
          // A closed select may only respond to keyboard navigation.
          node.focus({ preventScroll: true });
          if (!changed() && document.activeElement === node) {
            node.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "ArrowDown",
                code: "ArrowDown",
                bubbles: true,
                cancelable: true,
              }),
            );
          }
          await settle();
          if (changed()) return { clicked: true, expanded: true };
        }
        return { error: "Menu state did not change. Take another snapshot." };
      })();
    }
    if (
      node.matches(
        "[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox]",
      )
    ) {
      // Menus such as Radix commit on pointerup rather than click.
      for (const type of ["pointerdown", "pointerup"]) {
        node.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerType: "mouse",
            isPrimary: true,
            button: 0,
            buttons: type === "pointerdown" ? 1 : 0,
          }),
        );
        if (!node.isConnected || !visible(node)) return { clicked: true };
      }
    }
    node.click();
    return { clicked: true };
  }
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
  host.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important";
  const root = host.attachShadow({mode:"closed"});
  const fr = navigator.language.startsWith("fr");
  const names = fr
    ? {idle:"Partage actif",snapshot:"Lecture",click:"Clic",fill:"Saisie",scroll:"Défilement",inspect:"Inspection",diagnostics:"Diagnostic",screenshot:"Capture"}
    : {idle:"Sharing",snapshot:"Reading",click:"Clicking",fill:"Typing",scroll:"Scrolling",inspect:"Inspecting",diagnostics:"Diagnostics",screenshot:"Capturing"};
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
  const frame = document.createElement("aside"), bar = document.createElement("section");
  const status = document.createElement("span");
  status.setAttribute("role","status");
  bar.append("T3", status);
  function control(name, fn) {
    const button = document.createElement("button");
    button.type="button";
    button.title=button.ariaLabel=name;
    button.onclick = event => { if(event.isTrusted) fn(); };
    bar.append(button);
  }
  control(fr ? "Déplacer" : "Move", () => bar.classList.toggle("bottom"));
  control(fr ? "Arrêter le partage" : "Stop sharing", () => {
    globalThis.companion = undefined;
    chrome.runtime.sendMessage({action:"stopFromTab",session}).catch(remove);
  });
  frame.append(bar);
  root.append(style,frame);
  document.documentElement.append(host);
  function update(key) {
    status.textContent = names[key] || names.idle;
    frame.classList.toggle("idle",key==="idle");
  }
  function remove() {
    host.remove();
    clearTimeout(timer);
    window.removeEventListener("pagehide",remove);
    if (globalThis.companionActivity?.host === host) delete globalThis.companionActivity;
  }
  const timer = setTimeout(remove, until-Date.now());
  window.addEventListener("pagehide",remove);
  globalThis.companionActivity = {host, session, update, remove};
  update(action);
}
