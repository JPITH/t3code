// Serialized by chrome.scripting into the top frame's isolated world. No page-supplied code.
export function stepInPage(step, origin, session) {
  if (location.origin !== origin) return { error: "Page changed" };
  const visible = (node) => {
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
    return node.contains(document.elementFromPoint(x, y));
  };
  const buttons =
    "button,a[href],[role=button],[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=combobox],[role=treeitem],[role=switch],summary";
  function fieldLabel(node) {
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
  if (step.action === "snapshot") {
    const refs = new Map();
    globalThis.companion = { session, refs };
    const items = [];
    for (const node of document.querySelectorAll(
      buttons + ",input,select,textarea",
    )) {
      if (
        node.parentElement?.closest("button,a[href]") &&
        !node.matches("button,a[href],input,textarea,select")
      )
        continue;
      if (!visible(node) || node.matches(":disabled,[aria-disabled=true]"))
        continue;
      if (node.matches("input,select,textarea") && !editable(node)) continue;
      const ref = crypto.randomUUID();
      refs.set(ref, { node, label: label(node) });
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
          type: editable(node)
            ? "text"
            : node.getAttribute("role") || node.localName,
        });
      }
      if (items.length === 120) break;
    }
    return { origin, title: document.title.slice(0, 120), items };
  }
  if (step.action === "scroll") {
    window.scrollBy({
      top: innerHeight * (step.direction === "up" ? -0.8 : 0.8),
      behavior: "instant",
    });
    return { scrolled: true };
  }
  const state = globalThis.companion;
  const entry = state?.session === session && state.refs.get(step.ref);
  const node = entry?.node;
  if (
    !node?.isConnected ||
    !visible(node) ||
    label(node) !== entry.label ||
    node.matches(":disabled,[aria-disabled=true]")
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
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
    return { filled: true };
  }
  if (
    step.action === "click" &&
    node.matches(buttons) &&
    !node.matches("input,textarea,select")
  ) {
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
          before === "false" &&
          node.isConnected &&
          visible(node) &&
          node.matches("[role=combobox]") &&
          !node.matches(":disabled,[aria-disabled=true]") &&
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

// Isolated world only. Keep page text, layout, pointer targets and keyboard focus intact.
export function markActivity(origin, session, title) {
  if (location.origin !== origin) return;
  const previous = globalThis.companionActivity;
  if (!title && previous?.session !== session) return;
  previous?.remove();
  if (!title) return;
  const host = document.createElement("div");
  host.style.cssText =
    "all:initial!important;position:fixed!important;top:8px!important;right:12px!important;" +
    "z-index:2147483647!important;pointer-events:none!important;user-select:none!important";
  const mark = document.createElement("span");
  mark.setAttribute("role", "status");
  mark.setAttribute("aria-label", title);
  mark.style.cssText =
    "display:block;background:#5740c9;color:white;font:700 14px/24px system-ui;" +
    "border-radius:8px;padding:0 7px;box-shadow:0 0 0 1px #fff,0 2px 6px #0003";
  mark.textContent = "T3";
  host.attachShadow({ mode: "closed" }).append(mark);
  document.documentElement.append(host);
  const remove = () => {
    host.remove();
    clearTimeout(timer);
    window.removeEventListener("pagehide", remove);
    delete globalThis.companionActivity;
  };
  const timer = setTimeout(remove, 22000);
  window.addEventListener("pagehide", remove);
  globalThis.companionActivity = { session, remove };
}
