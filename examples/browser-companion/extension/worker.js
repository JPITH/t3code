import { channel, fixture, keyFor, proof, random, token, verify, webURL } from "./security.js";
import { ActionError, check, delay, detach, enable, event, execute, marker } from "./driver.js";
import * as transfers from "./transfers.js";

const endpoint = "ws://127.0.0.1:18761/browser";
const lookups = new Map();
const tasks = new Map(),
  tabs = new Map(),
  cleaning = new Set();
let revoked;
let socket,
  link,
  ready = false,
  identity,
  paused = false,
  retry,
  attempts = 0,
  heartbeat,
  deadline,
  log = [];
const send = (message) => link?.send(message);
const quiet = () => {};
transfers.setup({
  send: (message) => send(message),
  online: () => ready && !!identity,
  changed: () => badge(),
  initialized: () => initialized,
});
function browserName() {
  if (navigator.brave) return "Brave";
  const brands = (navigator.userAgentData?.brands ?? []).map((b) => b.brand).join(" ");
  const found = [
    [/Edge|Edg\//, "Edge"],
    [/Opera|OPR\//, "Opera"],
    [/Vivaldi/, "Vivaldi"],
    [/Google Chrome/, "Chrome"],
  ].find(([pattern]) => pattern.test(brands + " " + navigator.userAgent));
  return found?.[1] ?? "Chromium";
}
function badge() {
  const busy = [...tabs.values()].some((g) => g.busy);
  const text = paused
    ? "Ⅱ"
    : !ready
      ? identity
        ? "…"
        : ""
      : [...tasks.values()].some((t) => t.request)
        ? "?"
        : busy
          ? "▶"
          : transfers.badge() || (tabs.size ? "●" : "ON");
  void chrome.action.setBadgeText({ text });
  void chrome.action.setBadgeBackgroundColor({ color: busy ? "#00684a" : "#5140b9" });
}
function record(t, action, origin) {
  log.push({ time: new Date().toISOString(), task: t.task, action, origin });
  log = log.slice(-200);
  void chrome.storage.local.set({ log });
}
function remember() {
  return chrome.storage.session.set({
    owned: [...tabs.values()].map(({ tab, group }) => ({ tab, group })),
  });
}
function report(t) {
  if (tasks.get(t.group) === t)
    void send({
      type: "tabs",
      group: t.group,
      tabs: [...tabs.values()].filter((g) => g.t === t && g.attached).map((g) => g.tab),
    });
  badge();
}
async function free(g, close) {
  cleaning.add(g.tab);
  tabs.delete(g.tab);
  g.controller.abort();
  clearTimeout(g.idle);
  try {
    await detach(g);
    const tab = await chrome.tabs.get(g.tab);
    // Closing a task must never close a tab borrowed from the user.
    if (close && g.created && tab.groupId === -1 && tab.windowId === g.window)
      await chrome.tabs.remove(g.tab);
  } catch {
  } finally {
    cleaning.delete(g.tab);
    await remember();
  }
}
function stop(t, close = false, notify = true) {
  if (!t || tasks.get(t.group) !== t) return;
  delete t.stages;
  tasks.delete(t.group);
  clearTimeout(t.expiry);
  if (notify) void send({ type: "stop", group: t.group });
  const owned = [...tabs.values()].filter((g) => g.t === t);
  record(t, close ? "close" : "stop", owned[0]?.origin);
  const done = Promise.all(owned.map((g) => free(g, close)));
  badge();
  return done;
}
function stopAll() {
  return Promise.all([...tasks.values()].map((t) => stop(t, false, false)));
}
function drop(g) {
  if (tabs.get(g.tab) !== g) return;
  void free(g, false);
  if ([...tabs.values()].some((other) => other.t === g.t)) report(g.t);
  else void stop(g.t);
}
function live(t) {
  if (!identity || !ready || paused || tasks.get(t.group) !== t)
    throw new ActionError("Task stopped");
}
function allowed(t, url) {
  if (!webURL(url)) return false;
  const host = new URL(url).hostname;
  if (fixture(url) || host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (!ready || paused || lookups.size >= 64) return false;
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => done(false), 4500);
    function done(ok) {
      clearTimeout(timer);
      lookups.delete(id);
      resolve(ok);
    }
    lookups.set(id, done);
    void send({ type: "resolve", id, host, group: t.group });
  });
}
async function own(t, tab, url, starting = false) {
  live(t);
  if (
    !webURL(url) ||
    !tab?.id ||
    tab.incognito ||
    tabs.has(tab.id) ||
    cleaning.has(tab.id) ||
    tab.groupId !== -1 ||
    (t.window && tab.windowId !== t.window)
  )
    throw new ActionError("Choose an ungrouped public web tab");
  const controller = new AbortController();
  const verified = new Set();
  async function permit(url) {
    const ok = await allowed(t, url);
    if (ok) {
      if (verified.size >= 128) verified.clear();
      verified.add(new URL(url).origin);
    }
    return ok;
  }
  const g = {
    t,
    allowed: permit,
    downloading(url) {
      record(t, "download", g.origin);
      const known = (address) =>
        !!identity && (verified.has(new URL(address).origin) || allowed(t, address));
      void transfers.adopt(url, { group: t.group, keep: t.shared, allowed: known }).catch(quiet);
    },
    verified,
    tab: tab.id,
    created: starting,
    group: -1,
    window: tab.windowId,
    controller,
    signal: controller.signal,
    session: crypto.randomUUID(),
    origin: new URL(url).origin,
    starting,
    refs: new Map(),
    sessions: new Set(),
    responses: [],
    methods: new Map(),
    busy: true,
  };
  tabs.set(g.tab, g);
  try {
    t.window ??= g.window;
    await remember();
    let current = await check(g, true);
    for (let i = 0; starting && (!current.url || current.pendingUrl) && i < 40; i++) {
      await delay(g, 50);
      current = await check(g, true);
    }
    if (!starting && (current.url !== url || current.pendingUrl || !(await permit(url))))
      throw new ActionError("Tab changed");
    if (starting && current.url !== "about:blank") throw new ActionError("New tab changed");
    live(t);
    const before = await check(g, true);
    if (before.url !== current.url || before.pendingUrl) throw new ActionError("Tab changed");
    await chrome.debugger.attach({ tabId: g.tab }, "1.3");
    g.attached = true;
    if (g.signal.aborted) {
      await detach(g);
      live(t);
      throw new ActionError("Tab changed");
    }
    await enable(g);
    if (starting) await execute(g, { action: "navigate", url });
    else await marker(g, "idle");
    await check(g);
    g.busy = false;
    report(t);
    void chrome.storage.session.get("recentTabs").then(({recentTabs = []}) =>
      chrome.storage.session.set({recentTabs: [{ id: g.tab, origin: g.origin }, ...recentTabs.filter(item => item.id !== g.tab)].slice(0, 64)})
    ).catch(quiet);
    record(t, starting ? "open" : "share", g.origin);
    return { task: t.task, tab: g.tab };
  } catch (e) {
    if (tabs.get(g.tab) === g) await free(g, false);
    throw e;
  }
}
async function run(t, msg) {
  const g = tabs.get(msg.tab);
  if (!g || g.t !== t || !g.attached || g.busy)
    throw new ActionError("Tab unavailable or busy. Check browser_list.");
  g.busy = true;
  badge();
  clearTimeout(g.idle);
  const results = [],
    started = Date.now();
  let image,
    at = -1;
  try {
    for (const [i, s] of msg.steps.entries()) {
      at = i;
      live(t);
      const tab = await check(g);
      g.origin = new URL(tab.url).origin;
      record(t, s.action, g.origin);
      await marker(g, s.action);
      if (s.action === "upload") {
        const stage = t.stages?.get(msg.tab);
        if (stage?.id !== s.stage || !stage.done) throw new ActionError("File not received");
        s.blob = new Blob(stage.parts);
      }
      const result = await execute(g, s);
      live(t);
      await check(g, true);
      if (result.image) {
        image = result.image;
        delete result.image;
      }
      results.push(result);
      if (JSON.stringify(results).length > 1500000)
        throw new ActionError("Result too large. Use fewer steps.");
    }
    // A click can start a download or a page load just after it returns.
    if (msg.steps.some((s) => ["click", "doubleClick", "key"].includes(s.action))) {
      await delay(g, 100);
      await check(g, true, 2000);
    }
    await transfers.idle(t.group, Math.min(4000, started + 27000 - Date.now()));
    const downloads = transfers.list((j) => j.group === t.group);
    return { results, image, ...(downloads.length ? { downloads } : {}) };
  } catch (error) {
    // Say which step stopped the batch, so the agent neither repeats nor skips the others.
    if (error instanceof ActionError && at >= 0 && msg.steps.length > 1 && !g.signal.aborted)
      error.message = `Step ${at + 1} (${msg.steps[at].action}): ${error.message} ${at ? "Earlier steps took effect. " : ""}Later steps did not run.`;
    throw error;
  } finally {
    g.busy = false;
    if (!g.signal.aborted) g.idle = setTimeout(() => marker(g, "idle").catch(quiet), 1500);
    badge();
  }
}
// Relay group IDs identify tasks, independently of Brave's visual tab groups.
const opening = new Set();
async function openOrResume(t, raw) {
  const target = new URL(raw);
  if (opening.has(target.href))
    throw new ActionError("Opening this page already. Check browser_list.");
  opening.add(target.href);
  try {
    const [all, current, stored] = await Promise.all([
      chrome.tabs.query({groupId: -1, windowType: "normal"}),
      chrome.tabs.query({active: true, lastFocusedWindow: true}),
      chrome.storage.session.get("recentTabs"),
    ]);
    live(t);
    const focus = current[0];
    const recent = (stored.recentTabs ?? []).filter(item => item.origin === target.origin).map(item => item.id);
    const home = target.href === target.origin + "/";
    const pending = all.some(tab => !tab.incognito && tab.pendingUrl === target.href);
    const matches = all.filter(tab => !tab.incognito &&
      webURL(tab.url) && new URL(tab.url).origin === target.origin);
    const exact = matches.filter(tab => tab.url === target.href);
    // Never substitute another resource for a deep link. A site's home URL
    // can resume the active or previously used page without navigating it.
    const pool = exact.length ? exact : home && !pending ? matches.filter(tab =>
      tab.id === focus?.id || recent.includes(tab.id)) : [];
    const score = tab => tab.id === focus?.id ? 1000 :
      recent.includes(tab.id) ? 500 - recent.indexOf(tab.id) :
      (tab.windowId === focus?.windowId ? 2 : 0) + Number(tab.active);
    pool.sort((a,b) => score(b) - score(a) || b.lastAccessed - a.lastAccessed);
    const candidate = pool.find(tab => !tab.discarded && !tab.pendingUrl && !tabs.has(tab.id) && !cleaning.has(tab.id));
    if (!candidate && (pool.length || pending))
      throw new ActionError("Matching tab busy or loading. Use browser_list or retry.");
    let result;
    if (candidate) {
      t.shared = true;
      result = await own(t, candidate, candidate.url);
    } else {
      const tab = await chrome.tabs.create({url: "about:blank", active: false});
      try {
        result = await own(t, tab, target.href, true);
      } catch (error) {
        const unused = await chrome.tabs.get(tab.id).catch(quiet);
        if (unused?.url === "about:blank" && !unused.pendingUrl && !unused.active &&
            unused.groupId === -1 && unused.windowId === tab.windowId)
          await chrome.tabs.remove(tab.id).catch(quiet);
        throw error;
      }
    }
    live(t);
    return result;
  } finally {
    opening.delete(target.href);
  }
}
async function dispatch(msg) {
  if (msg.type === "pong") return;
  if (msg.type === "resolved") return lookups.get(msg.id)?.(msg.allowed === true);
  if (msg.type === "file") return transfers.receive(msg);
  const { group, id, type, task, url } = msg;
  let t = tasks.get(group);
  if (type === "stop") return stop(t, false, false);
  if (paused || !ready || !identity) return;
  if (type === "stage") {
    if (!t) return;
    // Blobs live outside the worker's memory. Messages arrive in order.
    t.stages ??= new Map();
    if (msg.offset === 0) t.stages.set(msg.tab, { id, parts: [], size: 0 });
    const stage = t.stages.get(msg.tab);
    if (stage?.id !== id || stage.size !== msg.offset)
      return send({ type: "staged", group, id, error: "Transfer interrupted" });
    const bytes = transfers.fromBase64(msg.data);
    stage.parts.push(new Blob([bytes]));
    stage.size += bytes.length;
    stage.done = msg.last;
    return send({ type: "staged", group, id, offset: stage.size, done: msg.last });
  }
  if (t && (type === "open" || type === "request")) {
    // A retry must not tear down the task that is already attached.
    return send({type:"result", group, id, error:"Task already active. Use browser_list."});
  }
  const reply = (payload) => send({ type: "result", group, id, ...payload });
  const timeout = setTimeout(() => {
    if (t) {
      void reply({ error: "30 s timeout. Verify state before retrying." });
      void stop(t);
    }
  }, 32000 + (Number(msg.extra) || 0));
  try {
    if (type === "open" || type === "request") {
      if (t || !webURL(url) || tasks.size >= 16) throw new ActionError("Invalid task or URL");
      t = { group, task };
      tasks.set(group, t);
      if (type === "request") {
        t.request = url;
        t.expiry = setTimeout(() => stop(t), 120000);
        badge();
        return;
      }
      const result = await openOrResume(t, url);
      await reply({ result });
    } else if (type === "run" && t) {
      const result = await run(t, msg);
      live(t);
      await reply({ result });
    } else if (type === "close" && t) {
      await stop(t, true, false);
      await reply({ result: { closed: true }, ended: true });
      await send({ type: "stop", group });
    } else throw new ActionError("Task not available");
  } catch (error) {
    if (ready && !paused && identity) {
      await reply({
        ended: type === "open",
        error:
          error instanceof ActionError
            ? error.message
            : "Tab unavailable. Check navigation and debugger access before retrying.",
      });
      if (type === "open") await stop(t);
    }
  } finally {
    clearTimeout(timeout);
  }
}
function disconnect() {
  for (const done of lookups.values()) done(false);
  const ws = socket;
  socket = link = undefined;
  ready = false;
  transfers.interrupt();
  clearInterval(heartbeat);
  clearTimeout(deadline);
  clearTimeout(retry);
  ws?.close();
  void stopAll();
  if (identity)
    retry = setTimeout(() => connect(), Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5)));
  badge();
}
function connect() {
  clearTimeout(retry);
  if (socket || !identity) return;
  const ws = new WebSocket(endpoint);
  socket = ws;
  const { id, secret } = identity;
  const nonce = random();
  let chain = Promise.resolve(),
    authenticated = false;
  const arm = (ms) => {
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      if (ws === socket) disconnect();
    }, ms);
  };
  arm(8000);
  ws.onopen = async () => {
    if (ws !== socket) return;
    const pair = identity.initial === true;
    if (pair) {
      // Persist consumption before the first send. Reconnection can never resend this key.
      delete identity.initial;
      await chrome.storage.local.set({ identity });
      if (ws !== socket) return;
    }
    ws.send(
      JSON.stringify({
        type: "hello",
        id,
        nonce,
        name: browserName(),
        ...(pair ? { secret } : {}),
      }),
    );
  };
  ws.onclose = () => {
    if (ws === socket) disconnect();
  };
  ws.onmessage = (e) => {
    chain = chain
      .then(async () => {
        if (ws !== socket) return;
        const frame = JSON.parse(e.data);
        if (!authenticated) {
          if (frame.type !== "challenge" || !token(frame.challenge)) throw Error();
          const transcript = [
            id,
            nonce,
            frame.challenge,
            "chrome-extension://" + chrome.runtime.id,
          ];
          const key = await keyFor(secret);
          if (!(await verify(key, transcript, "relay", frame.mac))) throw Error();
          const state = paused;
          const mac = await proof(key, transcript, ["browser", state]);
          if (ws !== socket) return;
          authenticated = true;
          link = channel(ws, key, transcript, "browser");
          ws.send(JSON.stringify({ type: "auth", paused: state, mac }));
          return;
        }
        const msg = await link.read(frame);
        if (ws !== socket) return;
        arm(45000);
        if (msg.type === "revoked" && revoked) {
          revoked(true);
          return;
        }
        if (msg.type === "ready" && !ready) {
          ready = true;
          attempts = 0;
          void send({ type: "pause", paused, files: true });
          heartbeat = setInterval(() => send({ type: "ping" }), 20000);
          badge();
          void transfers.pump();
        } else if (ready) void dispatch(msg);
      })
      .catch(() => {
        if (ws === socket) disconnect();
      });
  };
}
async function init() {
  const stored = await chrome.storage.local.get(["identity", "paused", "log"]);
  identity = stored.identity;
  paused = !!stored.paused;
  log = stored.log ?? [];
  const { owned = [] } = await chrome.storage.session.get("owned");
  for (const g of owned) {
    if ((await chrome.tabs.get(g.tab).catch(quiet))?.groupId === g.group) {
      await chrome.debugger.detach({ tabId: g.tab }).catch(quiet);
      // Never change a group the user may have created.
    }
  }
  await remember();
  await transfers.restore();
  await chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
  badge();
  connect();
}
const initialized = init();
const wake = () => initialized.then(() => connect());
chrome.runtime.onInstalled.addListener(() => {
  const french = chrome.i18n.getUILanguage().startsWith("fr");
  const menu = (id, contexts, en, fr, rest = {}) =>
    chrome.contextMenus.create({ id, contexts, title: french ? fr : en, ...rest });
  chrome.contextMenus.removeAll(() => {
    menu("link", ["link"], "Send link to server", "Envoyer le lien au serveur");
    menu("media", ["image", "video", "audio"], "Send media to server", "Envoyer le média au serveur");
    menu("page", ["page", "frame"], "Send file to server", "Envoyer le fichier au serveur", {
      documentUrlPatterns: ["*://*/*.pdf", "*://*/*.pdf?*"],
    });
  });
  void wake();
});
chrome.contextMenus.onClicked.addListener(async (info) => {
  await initialized;
  if (!identity) return chrome.action.openPopup?.().catch(quiet);
  const url = { link: info.linkUrl, media: info.srcUrl, page: info.frameUrl || info.pageUrl }[info.menuItemId];
  await transfers.sendLink(url).catch(quiet);
});
chrome.runtime.onStartup.addListener(wake);
chrome.alarms.onAlarm.addListener(wake);
chrome.debugger.onEvent.addListener((source, method, p) => {
  const g = tabs.get(source.tabId);
  if (g?.attached)
    void event(g, source, method, p, () => stop(g.t)).catch(() => {
      if (!g.signal.aborted) void stop(g.t);
    });
});
chrome.debugger.onDetach.addListener(({ tabId }) => {
  const g = tabs.get(tabId);
  if (g) drop(g);
});
function changed(id) {
  const g = tabs.get(id);
  if (g) drop(g);
}
chrome.tabs.onRemoved.addListener(changed);
chrome.tabs.onDetached.addListener(changed);
chrome.tabs.onUpdated.addListener((id, changes, tab) => {
  const g = tabs.get(id);
  if (!g || g.group === undefined) return;
  if (
    tab.groupId !== g.group ||
    tab.windowId !== g.window ||
    (changes.url && !webURL(changes.url) && !(g.starting && changes.url === "about:blank"))
  )
    return drop(g);
  if (changes.status === "complete" && g.attached && !g.starting && webURL(tab.url)) {
    g.origin = new URL(tab.url).origin;
    void marker(g, "idle").catch(quiet);
  }
});
chrome.webNavigation.onCreatedNavigationTarget.addListener(async ({ sourceTabId, tabId, url }) => {
  const parent = tabs.get(sourceTabId);
  if (!parent?.attached || !webURL(url) || tabs.size >= 64) return;
  try {
    await check(parent);
    const tab = await chrome.tabs.get(tabId);
    if (!tab.incognito && tab.windowId === parent.window) {
      // A child can start on about:blank. Do not attach until its public document commits.
      if (tab.status === "complete" && webURL(tab.url)) await own(parent.t, tab, tab.url);
      else {
        const listener = (id, change, next) => {
          if (id !== tabId || change.status !== "complete") return;
          cleanup();
          if (webURL(next.url) && tabs.get(sourceTabId) === parent)
            void own(parent.t, next, next.url).catch(quiet);
        };
        function cleanup() {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timer);
        }
        const timer = setTimeout(cleanup, 12000);
        chrome.tabs.onUpdated.addListener(listener);
      }
    }
  } catch {}
});
async function popup(m) {
  await initialized;
  if (m.action === "authorize" && !identity && !revoked) {
    identity = { secret: random(), id: random(), initial: true };
    paused = false;
    await chrome.storage.local.set({ identity, paused });
    connect();
  }
  if (m.action === "pause" || m.action === "resume") {
    paused = m.action === "pause";
    if (paused) void stopAll();
    if (ready) void send({ type: "pause", paused });
    badge();
    await chrome.storage.local.set({ paused });
  }
  if (m.action === "revoke") {
    const ack = ready
      ? new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 2500);
          revoked = (ok) => {
            clearTimeout(timer);
            resolve(ok);
          };
          void send({ type: "revoke" });
        })
      : false;
    identity = undefined;
    paused = false;
    transfers.clear();
    void stopAll();
    await chrome.storage.local.remove(["identity", "paused"]);
    const forgotten = await ack;
    revoked = undefined;
    disconnect();
    if (!forgotten) return { authorized: false, connected: false, tasks: [], files: [], offlineRevoke: true };
  }
  const t = tasks.get(m.group);
  if (m.action === "stop") await stop(t);
  if (m.action === "send" && identity) await transfers.sendDownload(m.download);
  if (m.action === "share") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (
      !t?.request ||
      tab?.id !== m.tab ||
      tab.url !== t.request ||
      tab.pendingUrl ||
      tab.groupId !== -1
    )
      throw new ActionError("Select the exact ungrouped tab and reopen the extension.");
    const url = t.request;
    delete t.request;
    t.shared = true;
    try {
      await own(t, tab, url);
      clearTimeout(t.expiry);
    } catch (error) {
      await stop(t);
      throw error;
    }
  }
  return {
    authorized: !!identity,
    browserId: identity?.id,
    connected: ready,
    paused,
    files: identity ? await transfers.recent() : [],
    tasks: [...tasks.values()].map((t) => ({
      group: t.group,
      task: t.task,
      request: t.request,
      count: [...tabs.values()].filter((g) => g.t === t).length,
    })),
  };
}
chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL("popup.html")) return;
  popup(m)
    .then(respond)
    .catch((e) =>
      respond({ error: e instanceof ActionError ? e.message : "Browser Companion unavailable" }),
    );
  return true;
});
