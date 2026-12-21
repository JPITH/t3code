import { stepInPage } from "./page.js";

let socket,
  heartbeat,
  browserId,
  label,
  expiry,
  grant,
  running = false;
let focusEpoch = 0;
const send = (data) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
};
function badge(text) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: "#4338ca" });
}
function notifyInspectors() {
  void chrome.runtime.sendMessage({ type: "inspectChanged" }).catch(() => {});
}
function stop() {
  const previous = grant;
  if (label) send({ type: "stop", label });
  label = grant = undefined;
  if (previous) notifyInspectors();
  clearTimeout(expiry);
  badge(browserId ? "ON" : "");
  if (previous)
    void chrome.tabs
      .get(previous.tab)
      .then((tab) => {
        if (tab.groupId === previous.group) return chrome.tabs.ungroup(previous.tab);
      })
      .catch(() => {});
}
function disconnect() {
  browserId = undefined;
  stop();
  clearInterval(heartbeat);
  socket?.close();
  socket = undefined;
}
async function connect() {
  if (socket) return;
  const ws = new WebSocket("ws://127.0.0.1:18761/browser");
  socket = ws;
  const name = navigator.brave ? "Brave" : navigator.userAgent.includes("Edg/") ? "Edge" : "Chrome";
  ws.onopen = () => {
    if (ws === socket) send({ type: "hello", name });
  };
  ws.onclose = () => {
    if (ws === socket) disconnect();
  };
  ws.onmessage = (event) => {
    if (ws !== socket) return;
    const msg = JSON.parse(event.data);
    if (msg.type === "ready") {
      browserId = msg.id;
      heartbeat = setInterval(() => send({ type: "ping" }), 20000);
      badge("ON");
    }
    if (msg.type === "request" && !label) {
      label = msg.label;
      badge("?");
      expiry = setTimeout(stop, 120000);
    }
    if (msg.type === "stop") stop();
    if (msg.type === "run" && msg.label === label) {
      if (!grant || running)
        send({ type: "result", id: msg.id, label, error: "Busy or not shared" });
      else void run(msg, grant);
    }
  };
}
async function share(expected, tabId, capture, expectedUrl) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    !label ||
    label !== expected ||
    grant ||
    tab?.id !== tabId ||
    tab.url !== expectedUrl ||
    tab.groupId !== -1 ||
    !/^https?:\/\//.test(tab.url) ||
    tab.incognito
  )
    throw Error("Select an ungrouped web tab and reopen the extension.");
  const group = await chrome.tabs.group({ tabIds: [tab.id] });
  try {
    await chrome.tabGroups.update(group, { title: expected, color: "purple" });
    if (label !== expected || grant) throw Error("Request expired");
    grant = {
      tab: tab.id,
      window: tab.windowId,
      group,
      origin: new URL(tab.url).origin,
      capture,
      start: Date.now(),
      responses: [],
      session: crypto.randomUUID(),
    };
    clearTimeout(expiry);
    expiry = setTimeout(stop, 10 * 60 * 1000);
    send({ type: "approved", label });
    notifyInspectors();
    badge("●");
  } catch (error) {
    await chrome.tabs.ungroup(tab.id);
    throw error;
  }
}
async function check(g) {
  const [tab, win] = await Promise.all([chrome.tabs.get(g.tab), chrome.windows.get(g.window)]);
  if (
    grant !== g ||
    !win.focused ||
    !tab.active ||
    tab.windowId !== g.window ||
    tab.groupId !== g.group ||
    !tab.url ||
    new URL(tab.url).origin !== g.origin
  )
    throw Error("Return to the shared tab or share it again.");
}
async function run(msg, g) {
  running = true;
  const results = [];
  let image;
  try {
    for (const step of msg.steps) {
      const epoch = focusEpoch;
      await check(g);
      if (epoch !== focusEpoch) throw Error("Focus changed");
      if (step.action === "screenshot") {
        if (!g.capture) throw Error("Screenshots not granted");
        image = await chrome.tabs.captureVisibleTab(g.window, { format: "jpeg", quality: 75 });
        await check(g);
        if (epoch !== focusEpoch || image.length > 4000000)
          throw Error("Tab changed or image too large");
      } else {
        const [injection] = await chrome.scripting.executeScript({
          target: { tabId: g.tab },
          func: stepInPage,
          args: [step, g.origin, g.session],
        });
        if (!injection?.result || injection.result.error)
          throw Error(injection?.result?.error || "Page changed");
        if (step.action === "diagnostics") injection.result.devtools = g.responses.slice();
        results.push(injection.result);
      }
    }
    if (grant === g) send({ type: "result", label, id: msg.id, results, image });
  } catch (error) {
    if (grant === g)
      send({
        type: "result",
        label,
        id: msg.id,
        error:
          "Completed " + results.length + " steps. Check state before retrying. " + error.message,
      });
  } finally {
    running = false;
  }
}
chrome.windows.onFocusChanged.addListener(() => {
  focusEpoch++;
});
chrome.tabs.onActivated.addListener(() => {
  focusEpoch++;
});
chrome.tabs.onRemoved.addListener((id) => {
  if (id === grant?.tab) stop();
});
chrome.tabs.onDetached.addListener((id) => {
  if (id === grant?.tab) stop();
});
chrome.tabs.onUpdated.addListener((id, changes, tab) => {
  if (
    id === grant?.tab &&
    (tab.groupId !== grant.group || !tab.url || new URL(tab.url).origin !== grant.origin)
  )
    stop();
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url === chrome.runtime.getURL("devtools.html")) {
    if (!grant || grant.tab !== message.tab) return respond(null);
    const { session, origin, start, responses } = grant;
    if (message.action === "inspect") return respond({ session, origin, start });
    if (message.action === "response" && message.session === session) {
      const { method, status, elapsed } = message;
      responses.push({ method, status, elapsed });
      if (responses.length > 30) responses.shift();
    }
    return respond(null);
  }
  if (sender.url !== chrome.runtime.getURL("popup.html")) return;
  (async () => {
    if (message.action === "connect") await connect();
    if (message.action === "share")
      await share(message.label, message.tab, message.capture === true, message.url);
    if (message.action === "stop") stop();
    if (message.action === "disconnect") disconnect();
    respond({
      connected: !!socket,
      browserId,
      label,
      origin: grant?.origin,
      capture: grant?.capture,
    });
  })().catch((error) => respond({ error: error.message }));
  return true;
});
