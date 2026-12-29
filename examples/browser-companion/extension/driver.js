import { markActivity, receivePart, registerPicker, stepInPage } from "./page.js";
import { toBase64 } from "./transfers.js";
import { fixture, publicAddress, webURL } from "./security.js";

export class ActionError extends Error {}
function fail(message) {
  throw new ActionError(message);
}
const worldName = "BrowserCompanion";
const target = (g, sessionId) => (sessionId ? { tabId: g.tab, sessionId } : { tabId: g.tab });
function cdp(g, method, params = {}, sessionId) {
  g.signal.throwIfAborted();
  return chrome.debugger.sendCommand(target(g, sessionId), method, params);
}
export function delay(g, ms) {
  g.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      g.signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(g.signal.reason);
    }
    g.signal.addEventListener("abort", abort, { once: true });
  });
}
export async function check(g, loading = false, patience = loading ? 0 : 3000) {
  let t = await chrome.tabs.get(g.tab);
  // A pending address settles into a page or a download.
  for (const end = Date.now() + patience; t.pendingUrl && Date.now() < end; ) {
    await delay(g, 60);
    t = await chrome.tabs.get(g.tab);
  }
  g.signal.throwIfAborted();
  if (
    t.groupId !== g.group ||
    t.windowId !== g.window ||
    t.incognito ||
    (!loading && (!webURL(t.url) || t.pendingUrl))
  )
    fail("Tab changed or still loading. Check browser_list.");
  return t;
}
export async function enable(g, sessionId) {
  await cdp(
    g,
    "Fetch.enable",
    { patterns: [{ urlPattern: "*", resourceType: "Document" }] },
    sessionId,
  );
  await cdp(g, "Network.enable", {}, sessionId);
  await cdp(g, "Page.enable", {}, sessionId);
  await cdp(
    g,
    "Target.setAutoAttach",
    {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: false,
      filter: [{ type: "iframe" }],
    },
    sessionId,
  );
  if (!sessionId) {
    // Chromium drops mouse and key events sent to a hidden tab unless it emulates focus.
    await cdp(g, "Emulation.setFocusEmulationEnabled", { enabled: true });
    // A native file dialog would open on the user's screen. The agent answers it with upload instead.
    await cdp(g, "Page.setInterceptFileChooserDialog", { enabled: true });
    await cdp(g, "Runtime.enable");
    await cdp(g, "Runtime.addBinding", { name: "stopCompanion", executionContextName: worldName });
  } else {
    g.sessions.add(sessionId);
    await cdp(g, "Page.setInterceptFileChooserDialog", { enabled: true }, sessionId).catch(() => {});
  }
}
export async function event(g, source, method, p, stop) {
  if (method === "Runtime.bindingCalled" && p.name === "stopCompanion" && p.payload === g.session)
    return stop();
  if (method === "Target.attachedToTarget" && p.targetInfo.type === "iframe")
    await enable(g, p.sessionId);
  if (method === "Target.detachedFromTarget") g.sessions.delete(p.sessionId);
  if (method === "Page.fileChooserOpened" && p.backendNodeId)
    g.picker = { node: p.backendNodeId, frame: p.frameId };
  if (method === "Page.downloadWillBegin") {
    g.download = Date.now();
    g.downloading(p.url);
  }
  if (method === "Fetch.requestPaused") {
    const allowed = await g.allowed(p.request.url);
    await cdp(
      g,
      allowed ? "Fetch.continueRequest" : "Fetch.failRequest",
      { requestId: p.requestId, ...(allowed ? {} : { errorReason: "BlockedByClient" }) },
      source.sessionId,
    );
    if (!allowed && p.frameId === g.main) stop();
  }
  if (method === "Page.frameNavigated" && !source.sessionId && !p.frame.parentId) {
    g.main = p.frame.id;
    g.shot = null;
    g.picker = null;
    g.refs.clear();
    g.responses = [];
    if (!webURL(p.frame.url) && !(g.starting && p.frame.url === "about:blank")) stop();
  }
  if (method === "Network.responseReceived") {
    const r = p.response;
    if (p.type === "Document" && r.remoteIPAddress) {
      const ip = r.remoteIPAddress;
      if (!publicAddress(ip) && !fixture(r.url)) {
        stop();
        return;
      }
    }
    if (g.origin && r.url.startsWith(g.origin + "/") && r.timing) {
      g.responses.push({
        method: g.methods.get(p.requestId),
        status: r.status,
        elapsed: Math.round(r.timing.receiveHeadersEnd),
      });
      if (g.responses.length > 30) g.responses.shift();
    }
    g.methods.delete(p.requestId);
  }
  if (method === "Network.requestWillBeSent") {
    if (g.methods.size > 200) g.methods.clear();
    if (/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(p.request.method))
      g.methods.set(p.requestId, p.request.method);
  }
}
async function frames(g, all = true) {
  const out = [];
  // Frames without a web origin never receive actions. Screenshots still inspect them.
  out.local = [];
  for (const sid of [undefined, ...(all ? g.sessions : [])]) {
    const { frameTree } = await cdp(g, "Page.getFrameTree", {}, sid);
    function visit({ frame, childFrames }) {
      if (out.length + out.local.length >= 64) fail("Too many frames");
      if (!webURL(frame.url)) {
        if (!frame.parentId && !sid) fail("Blocked page");
        out.local.push({ id: frame.id, sid, origin: "null" });
        if (all) childFrames?.forEach(visit);
        return;
      }
      if (!out.some((f) => f.id === frame.id))
        out.push({
          id: frame.id,
          parent: frame.parentId,
          sid,
          origin: new URL(frame.url).origin,
          loader: frame.loaderId,
        });
      if (all) childFrames?.forEach(visit);
    }
    visit(frameTree);
  }
  if (!out.length) fail("Page unavailable");
  for (const frame of out) {
    if (!g.verified.has(frame.origin) && !(await g.allowed(frame.origin))) fail("Blocked frame");
  }
  return out;
}
async function context(g, f) {
  if (!f.ctx)
    f.ctx = (
      await cdp(g, "Page.createIsolatedWorld", { frameId: f.id, worldName }, f.sid)
    ).executionContextId;
  return f.ctx;
}
// No expression, function body or object handle comes from MCP or from page content.
async function invoke(g, f, fn, args) {
  const { result, exceptionDetails } = await cdp(
    g,
    "Runtime.callFunctionOn",
    {
      executionContextId: await context(g, f),
      functionDeclaration: fn.toString(),
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
    },
    f.sid,
  );
  if (exceptionDetails) fail("Document changed. Take another snapshot.");
  if (result.value?.error) fail(result.value.error);
  return result.value;
}
const page = (g, f, step) => invoke(g, f, stepInPage, [step, f.origin, g.session]);
export async function marker(g, action) {
  const [main] = await frames(g, false);
  await invoke(g, main, markActivity, [main.origin, g.session, action, Date.now() + 2147483647]);
}
export async function detach(g) {
  if (!g.attached) return;
  const cleanup = { ...g, signal: AbortSignal.timeout(300) };
  await Promise.race([marker(cleanup, null), delay(cleanup, 250)]).catch(() => {});
  await chrome.debugger.detach({ tabId: g.tab }).catch(() => {});
}
async function navigate(g, s) {
  if (s.action === "navigate") {
    if (!webURL(s.url)) fail("Public HTTP(S) URL required");
    g.download = 0;
    const result = await cdp(g, "Page.navigate", { url: s.url });
    if (result.errorText) {
      for (let i = 0; !g.download && i < 5; i++) await delay(g, 60);
      if (g.download && g.starting)
        fail("This address is a download. Its file will be listed by browser_files.");
      if (g.download) return { origin: g.origin, download: true };
    }
    if (result.errorText) fail("Navigation blocked or failed");
  } else if (s.action === "back") {
    const { entries, currentIndex } = await cdp(g, "Page.getNavigationHistory");
    const entry = entries[currentIndex - 1];
    if (!entry || !webURL(entry.url)) fail("No allowed previous page");
    await cdp(g, "Page.navigateToHistoryEntry", { entryId: entry.id });
  } else await cdp(g, "Page.reload");
  for (let i = 0; i < 150; i++) {
    await delay(g, 80);
    const t = await check(g, true);
    if (t.status === "complete" && !t.pendingUrl && webURL(t.url)) {
      g.starting = false;
      g.origin = new URL(t.url).origin;
      await marker(g, "idle");
      return { origin: g.origin };
    }
  }
  fail("Navigation timed out after 12 s");
}
// Resolve a child frame's position and verify that the parent still exposes that frame.
async function owner(g, list, f) {
  const parent = list.find((p) => p.id === f.parent);
  if (!parent) fail("Frame changed");
  const { backendNodeId } = await cdp(g, "DOM.getFrameOwner", { frameId: f.id }, parent.sid);
  const { object } = await cdp(
    g,
    "DOM.resolveNode",
    { backendNodeId, executionContextId: await context(g, parent) },
    parent.sid,
  );
  const { result } = await cdp(
    g,
    "Runtime.callFunctionOn",
    {
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: function () {
        const r = this.getBoundingClientRect();
        return {
          x: r.x + this.clientLeft,
          y: r.y + this.clientTop,
          w: this.clientWidth,
          h: this.clientHeight,
          focus: document.activeElement === this,
        };
      }.toString(),
    },
    parent.sid,
  );
  await cdp(g, "Runtime.releaseObject", { objectId: object.objectId }, parent.sid);
  return { parent, ...result.value };
}
async function toMain(g, list, f, point) {
  let x = point.x,
    y = point.y;
  while (f.parent) {
    const box = await owner(g, list, f);
    x += box.x;
    y += box.y;
    f = box.parent;
  }
  return { x, y };
}
async function probe(g, list, s, mode, point = {}) {
  let frame = list[0],
    x = point.x,
    y = point.y;
  for (;;) {
    const info = await page(g, frame, { ...s, mode, x, y });
    if (!info.frame) return { frame, info };
    let next;
    for (const f of list.filter((f) => f.parent === frame.id)) {
      const box = await owner(g, list, f);
      if (
        mode === "focus"
          ? box.focus
          : x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h
      ) {
        if (next) fail("Overlapping frames");
        next = { f, box };
      }
    }
    if (!next) fail("Frame unavailable");
    x -= next.box.x;
    y -= next.box.y;
    frame = next.f;
  }
}
async function key(g, key) {
  const name = key.split("+").at(-1);
  const codes = {
    Tab: 9,
    Enter: 13,
    Escape: 27,
    Space: 32,
    Backspace: 8,
    Delete: 46,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    ArrowUp: 38,
    ArrowDown: 40,
    ArrowLeft: 37,
    ArrowRight: 39,
  };
  const modifiers = key.startsWith("Ctrl+") ? 2 : key.startsWith("Shift+") ? 8 : 0;
  const params = {
    key: name === "Space" ? " " : name.length === 1 ? name.toLowerCase() : name,
    code: name.length === 1 ? "Key" + name : name,
    windowsVirtualKeyCode: codes[name] || name.charCodeAt(0),
    modifiers,
  };
  await cdp(g, "Input.dispatchKeyEvent", {
    ...params,
    type: "keyDown",
    text: name === "Enter" ? "\r" : name === "Space" ? " " : "",
  });
  await cdp(g, "Input.dispatchKeyEvent", { ...params, type: "keyUp" });
}
async function pointer(g, list, f, s) {
  const ref = s.ref ? await page(g, f, { ...s, mode: "target" }) : null;
  if (!ref && (!g.shot || g.shot.loader !== list[0].loader)) fail("Take a screenshot first");
  if (!ref) {
    const { cssVisualViewport: v } = await cdp(g, "Page.getLayoutMetrics");
    if (v.clientWidth !== g.shot.width || v.clientHeight !== g.shot.height)
      fail("Viewport changed. Take a screenshot first");
  }
  const start = ref ? await toMain(g, list, f, ref) : { x: s.x, y: s.y };
  const end = s.action === "drag" ? { x: s.toX, y: s.toY } : start;
  const inspect = async (point) => {
    const hit = await probe(g, list, s, "point", point);
    if (ref && hit.frame.id !== f.id) fail("Frame changed");
    if (hit.info.href && !webURL(hit.info.href)) fail("Blocked destination");
  };
  await inspect(start);
  if (end !== start) await inspect(end);
  const mouse = (type, point, args = {}) =>
    cdp(g, "Input.dispatchMouseEvent", { type, ...point, ...args });
  await mouse("mouseMoved", start);
  if (s.action === "hover") return { hovered: true };
  const button = s.action === "rightClick" ? "right" : "left";
  for (let i = 1; i <= (s.action === "doubleClick" ? 2 : 1); i++) {
    await inspect(start);
    await check(g);
    await mouse("mousePressed", start, {
      button,
      clickCount: i,
      buttons: button === "left" ? 1 : 2,
    });
    if (end !== start)
      for (let j = 1; j <= 5; j++)
        await mouse(
          "mouseMoved",
          { x: start.x + ((end.x - start.x) * j) / 5, y: start.y + ((end.y - start.y) * j) / 5 },
          { button, buttons: 1 },
        );
    await mouse("mouseReleased", end, { button, clickCount: i });
  }
  if (!ref?.menu && !ref?.toggle) return { clicked: true };
  const after = async () => {
    await delay(g, 120);
    return page(g, f, { ...s, mode: "after" });
  };
  let result = await after();
  if (result.combo) {
    await probe(g, list, { action: "key", key: "ArrowDown" }, "focus");
    await key(g, "ArrowDown");
    result = await after();
  }
  // A search box that opens its list only once something is typed.
  if (result.combo) return { clicked: true, focused: true, expanded: false };
  if (result.unchanged) fail("Menu state did not change. Take another snapshot.");
  return result;
}
async function upload(g, list, { ref, file, blob }) {
  let f = list.find((f) => f.id === (ref ? g.refs.get(ref) : g.picker?.frame));
  if (!f)
    fail(
      ref
        ? "Stale reference. Take another snapshot."
        : "No file dialog is open. Click the site's upload button first, or pass a file field ref.",
    );
  if (!ref) {
    const { object } = await cdp(
      g,
      "DOM.resolveNode",
      { backendNodeId: g.picker.node, executionContextId: await context(g, f) },
      f.sid,
    );
    ref = crypto.randomUUID();
    await cdp(
      g,
      "Runtime.callFunctionOn",
      {
        objectId: object.objectId,
        functionDeclaration: registerPicker.toString(),
        arguments: [{ value: g.session }, { value: ref }],
      },
      f.sid,
    );
  }
  const part = 3 * 1024 * 1024;
  for (let at = 0, index = 0; at < blob.size || !index; at += part, index++) {
    const bytes = new Uint8Array(await blob.slice(at, at + part).arrayBuffer());
    await invoke(g, f, receivePart, [f.origin, g.session, index, toBase64(bytes)]);
  }
  const result = await page(g, f, { action: "upload", ref, file });
  g.picker = null;
  return result;
}
export async function execute(g, s) {
  await check(g, g.starting);
  if (["navigate", "back", "reload"].includes(s.action)) return navigate(g, s);
  if (s.action === "wait") {
    if (s.ms) {
      await delay(g, s.ms);
      return { waited: s.ms };
    }
    const until = Date.now() + 10000;
    do {
      for (const f of await frames(g))
        if ((await page(g, f, { mode: "text" })).text.includes(s.text)) return { found: true };
      await delay(g, 200);
    } while (Date.now() < until);
    fail("Text not found in 10 s");
  }
  const list = await frames(g);
  const main = list[0];
  if (s.action === "upload") return upload(g, list, s);
  const f = s.ref ? list.find((f) => f.id === g.refs.get(s.ref)) : main;
  if (!f) fail("Stale reference. Take another snapshot.");
  if (s.action === "snapshot") {
    g.refs.clear();
    const items = [],
      lines = [];
    let title;
    for (const frame of list) {
      const snap = await page(g, frame, s);
      title ??= snap.title;
      lines.push(snap.text);
      for (const item of snap.items) {
        if (items.length >= 120) break;
        g.refs.set(item.ref, frame.id);
        items.push({ ...item, frame: list.indexOf(frame) });
      }
    }
    return { origin: main.origin, title, items, text: lines.join("\n").slice(0, 16000) };
  }
  if (s.action === "screenshot") {
    const guard = async () => {
      for (const frame of [...list, ...list.local]) await page(g, frame, { mode: "capture" });
    };
    await guard();
    const { data } = await cdp(g, "Page.captureScreenshot", {
      format: "jpeg",
      quality: 75,
      fromSurface: true,
      captureBeyondViewport: false,
    });
    await guard();
    if (data.length > 4000000) fail("Screenshot exceeds 4 MB");
    const { cssVisualViewport: v } = await cdp(g, "Page.getLayoutMetrics");
    g.shot = { loader: main.loader, width: v.clientWidth, height: v.clientHeight };
    return {
      image: "data:image/jpeg;base64," + data,
      width: v.clientWidth,
      height: v.clientHeight,
    };
  }
  if (["click", "doubleClick", "rightClick", "hover", "drag"].includes(s.action))
    return pointer(g, list, f, s);
  if (s.action === "key" || s.action === "type") {
    await probe(g, list, s, "focus");
    if (s.action === "key") await key(g, s.key);
    else await cdp(g, "Input.insertText", { text: s.text });
    return { sent: true };
  }
  const result = await page(g, f, s);
  if (s.action === "diagnostics") result.devtools = g.responses.slice();
  if (s.action === "fill" || s.action === "select") {
    if (result.insert) {
      const hit = await probe(g, list, { action: "type" }, "focus");
      if (hit.frame.id !== f.id) fail("Focus changed");
      await cdp(g, "Input.insertText", { text: s.text });
    }
    await delay(g, 90);
    return page(g, f, { ...s, mode: "verify" });
  }
  return result;
}
