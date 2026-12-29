import { markActivity, stepInPage } from "./page.js";

let socket,
  heartbeat,
  browserId,
  label,
  expiry,
  grant,
  running = false;
let pendingCapture, activityTimer;
const activityTitle = navigator.language.startsWith("fr")
  ? "T3 agit sur l’onglet partagé"
  : "T3 is working on the shared tab";
const send = (data) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
};
function badge(text) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: text === "▶" ? "#00684a" : "#4338ca" });
  chrome.action.setTitle({ title: text === "▶" ? activityTitle : "Browser Companion" });
}
function marker(g, active) {
  void chrome.scripting
    .executeScript({
      target: { tabId: g.tab },
      func: markActivity,
      args: [g.origin, g.session, active || null, g.start + 600000],
      injectImmediately: true,
    })
    .catch(() => {});
}
function notifyInspectors() {
  void chrome.runtime.sendMessage({ type: "inspectChanged" }).catch(() => {});
}
function stop() {
  const previous = grant;
  if (label) send({ type: "stop", label });
  label = grant = undefined;
  pendingCapture?.abort();
  clearTimeout(activityTimer);
  if (previous) {
    marker(previous, false);
    notifyInspectors();
  }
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
    const current = await chrome.tabs.get(tab.id);
    if (
      label !== expected ||
      grant ||
      current.groupId !== group ||
      current.windowId !== tab.windowId ||
      current.url !== expectedUrl ||
      current.pendingUrl
    )
      throw Error("Request expired or tab changed.");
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
    marker(grant, "idle");
    send({ type: "approved", label });
    notifyInspectors();
    badge("●");
  } catch (error) {
    await chrome.tabs.ungroup(tab.id);
    throw error;
  }
}
// Browser API errors can include the URL of a page outside the grant.
class StepError extends Error {}
async function check(g) {
  const tab = await chrome.tabs.get(g.tab);
  if (
    grant !== g ||
    tab.id !== g.tab ||
    tab.windowId !== g.window ||
    tab.groupId !== g.group ||
    tab.pendingUrl || !tab.url ||
    new URL(tab.url).origin !== g.origin
  )
    throw new StepError("Shared tab changed. Share it again.");
  return tab;
}
async function checkDocument(g, signal, expected) {
  const tab = await check(g);
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: g.tab },
    func: (origin) => location.origin === origin,
    args: [g.origin],
  });
  if (
    tab.pendingUrl ||
    signal.aborted ||
    grant !== g ||
    !frame?.result ||
    !frame.documentId ||
    (expected && frame.documentId !== expected)
  )
    throw new StepError("Shared document changed or capture canceled.");
  return { documentId: frame.documentId, width: tab.width, height: tab.height };
}

async function captureFrame(g, controller, documentId) {
  const { signal } = controller;
  const url = chrome.runtime.getURL("offscreen.html");
  let onConnect, port, frameTimeout;
  try {
    const connected = new Promise((resolve) => {
      onConnect = (candidate) => {
        if (
          candidate.name === "screenshot" &&
          candidate.sender?.url === url &&
          !candidate.sender.tab
        )
          resolve(candidate);
      };
      chrome.runtime.onConnect.addListener(onConnect);
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    await chrome.offscreen.createDocument({
      url,
      reasons: ["USER_MEDIA"],
      justification: "Take one authorized screenshot of the shared tab without audio.",
    });
    port = await connected;
    await checkDocument(g, signal, documentId);
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: g.tab });
    if (!streamId) throw new StepError("No capture permission for the shared tab.");
    const { width, height } = await checkDocument(g, signal, documentId);
    return await new Promise((resolve) => {
      port.onMessage.addListener(resolve);
      port.onDisconnect.addListener(() => resolve(null));
      signal.addEventListener("abort", () => resolve(null), { once: true });
      // Chromium can focus the source after one second. Tear down stalled streams early.
      frameTimeout = setTimeout(() => controller.abort(), 500);
      port.postMessage({ streamId, width, height });
    });
  } finally {
    clearTimeout(frameTimeout);
    chrome.runtime.onConnect.removeListener(onConnect);
    port?.disconnect();
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function screenshot(g) {
  if (!g.capture) throw new StepError("Screenshots not granted");
  const controller = new AbortController();
  pendingCapture = controller;
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const { documentId } = await checkDocument(g, signal);
    const image = await captureFrame(g, controller, documentId);
    await checkDocument(g, signal, documentId);
    if (!image?.startsWith("data:image/jpeg;base64,"))
      throw new StepError("Could not read the shared tab video frame in time.");
    if (image.length > 4000000) throw new StepError("Image too large");
    return image;
  } catch (error) {
    if (error instanceof StepError) throw error;
    throw new StepError(
      "Tab capture unavailable. Reopen the extension on the shared tab and retry.",
    );
  } finally {
    clearTimeout(timeout);
    pendingCapture = undefined;
  }
}
async function run(msg, g) {
  running = true;
  clearTimeout(activityTimer);
  badge("▶");

  const results = [];
  let image;
  try {
    for (const step of msg.steps) {
      await check(g);
      marker(g, step.action);
      if (step.action === "screenshot") {
        image = await screenshot(g);
      } else {
        await check(g);
        const [injection] = await chrome.scripting.executeScript({
          target: { tabId: g.tab },
          func: stepInPage,
          args: [step, g.origin, g.session],
        });
        await check(g);
        if (!injection?.result || injection.result.error)
          throw new StepError(injection?.result?.error || "Page changed");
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
          "Completed " +
          results.length +
          " steps. Check state before retrying. " +
          (error instanceof StepError ? error.message : "Shared page unavailable."),
      });
  } finally {
    running = false;
    if (grant === g) {
      activityTimer = setTimeout(() => {
        badge("●");
        marker(g, "idle");
      }, 1500);
    }
  }
}
chrome.tabs.onRemoved.addListener((id) => {
  if (id === grant?.tab) stop();
});
chrome.tabs.onDetached.addListener((id) => {
  if (id === grant?.tab) stop();
});
chrome.tabs.onUpdated.addListener((id, changes, tab) => {
  if (id === grant?.tab && changes.status === "complete" && tab.url &&
      new URL(tab.url).origin === grant.origin) marker(grant, running ? "snapshot" : "idle");
  if (id === grant?.tab && (changes.status === "loading" || changes.url)) pendingCapture?.abort();
  if (
    id === grant?.tab &&
    (tab.groupId !== grant.group || !tab.url || new URL(tab.url).origin !== grant.origin)
  )
    stop();
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.action === "stopFromTab" && grant && sender.tab?.id === grant.tab &&
      sender.frameId === 0 && sender.origin === grant.origin && message.session === grant.session) {
    stop();
    respond(true);
    return;
  }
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
