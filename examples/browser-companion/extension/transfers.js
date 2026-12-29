import { webURL } from "./security.js";

// Files the user sends or an agent's tab downloads. Only downloads known to the browser are ever read.
const maxFile = 500 * 1024 * 1024;
const chunkSize = 768 * 1024;
const jobs = new Map();
const adopting = new Map();
// When this worker saw each download start, on the same clock as the tab events.
const created = new Map();
const active = ["checking", "download", "queued", "sending"];
const waiting = new Map();
const quiet = () => {};
let hooks,
  epoch = 0,
  sending = false,
  flash = "",
  timer;

export function toBase64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let text = "";
  for (let i = 0; i < bytes.length; i += 32768)
    text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(text);
}
export const fromBase64 = (text) =>
  Uint8Array.fromBase64?.(text) ?? Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export function fileURL(path) {
  // A backslash is a separator on Windows and an ordinary character elsewhere.
  const windows = /^([a-z]:|\\\\)/i.test(path);
  const parts = path.split(windows ? /[\\/]/ : "/").map((part, i) => (i === 0 ? part : encodeURIComponent(part)));
  // A network folder starts with two separators, a Windows drive has none, a Unix path has one.
  return path.startsWith("\\\\")
    ? "file:" + parts.join("/")
    : "file://" + (parts[0] ? "/" : "") + parts.join("/");
}
export function setup(options) {
  hooks = options;
}
export async function restore() {
  const { jobs: saved = [] } = await chrome.storage.session.get("jobs");
  for (const job of saved) {
    if (job.state === "sending") job.state = "queued";
    // Without its download ID or address check, a job could designate another file.
    if (active.includes(job.state) && (job.state === "checking" || !Number.isInteger(job.download))) {
      job.state = "error";
      job.error = "Interrupted. Try again.";
    }
    jobs.set(job.id, job);
    if (job.state === "download") void settle(job);
  }
}
function changed(job) {
  if (job?.state === "done" || job?.state === "error") {
    flash = job.state === "done" ? "✓" : "!";
    clearTimeout(timer);
    timer = setTimeout(() => {
      flash = "";
      hooks.changed();
    }, 6000);
  }
  for (const id of jobs.keys())
    if (jobs.size > 20 && ["done", "error"].includes(jobs.get(id).state)) jobs.delete(id);
  void chrome.storage.session.set({ jobs: [...jobs.values()] });
  hooks.changed();
}
function finish(job, state, error) {
  job.state = state;
  job.error = error;
  changed(job);
}
export const badge = () =>
  [...jobs.values()].some((j) => active.includes(j.state)) ? "↑" : flash;
const percent = (j) => Math.floor((100 * (j.sent ?? 0)) / (j.size || 1));
export const list = (match = () => true) =>
  [...jobs.values()].filter(match).map((j) => ({
    download: j.download,
    name: j.name,
    state: j.state,
    ...(j.state === "sending" ? { percent: percent(j) } : {}),
    ...(j.path ? { path: j.path } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(j.warning ? { warning: j.warning } : {}),
  }));
// Revoking the server ends every transfer. A later pairing never inherits one.
export function clear() {
  epoch++;
  for (const job of jobs.values()) job.tries = Infinity;
  jobs.clear();
  interrupt();
  void chrome.storage.session.remove("jobs");
}
function add(job) {
  const entry = { id: crypto.randomUUID(), state: "download", tries: 0, ...job };
  jobs.set(entry.id, entry);
  changed(entry);
  return entry;
}
async function settle(job) {
  const ready = () => jobs.has(job.id) && job.state === "download" && Number.isInteger(job.download);
  if (!ready()) return;
  const [item] = await chrome.downloads.search({ id: job.download });
  if (!ready()) return;
  if (!item) return finish(job, "error", "Download removed");
  job.name = item.filename.split(/[\\/]/).at(-1) || job.name;
  job.size = Math.max(item.fileSize, item.totalBytes, 0);
  if (item.state === "interrupted") return finish(job, "error", "Download failed: " + item.error);
  if (item.state === "complete") {
    job.state = "queued";
    delete job.warning;
  } else if (!["safe", "accepted"].includes(item.danger))
    job.warning = "The browser is asking the user to confirm this download";
  else if (item.filename) delete job.warning;
  else
    setTimeout(async () => {
      const [late] = await chrome.downloads.search({ id: job.download });
      if (!ready() || late?.state !== "in_progress" || late.filename) return;
      job.warning = "The browser is asking the user where to save this file. Ask them to turn that setting off";
      changed(job);
    }, 1500);
  changed(job);
  void pump();
}
// The user chose this link or media, so it may need their session. The local copy is only a stopover.
export async function sendLink(url) {
  if (!/^(https?|data|blob):/i.test(url ?? "")) throw Error("Unsupported link");
  const job = add({ name: url.slice(0, 80), remove: true, source: url.startsWith("http") ? url : "" });
  try {
    job.download = await chrome.downloads.download({ url, saveAs: false });
    await settle(job);
  } catch (error) {
    finish(job, "error", String(error?.message ?? error));
  }
}
export async function sendDownload(download) {
  if (!Number.isInteger(download)) throw Error("Download unavailable");
  const start = epoch;
  const [item] = await chrome.downloads.search({ id: download });
  if (start !== epoch) return;
  if (item?.state !== "complete" || !item.exists) throw Error("Download unavailable");
  for (const j of jobs.values())
    if (j.download === download) {
      if (active.includes(j.state)) return;
      jobs.delete(j.id);
    }
  await settle(add({ download, name: "" }));
}
// A download started by a page in an agent's tab. The browser reports the tab and the final URL, but no
// shared ID. Accept one download created at that moment, and never guess: the user's own must stay theirs.
export async function adopt(url, options) {
  const { group } = options;
  adopting.set(group, (adopting.get(group) ?? 0) + 1);
  try {
    const start = epoch;
    const items = await identify(url, performance.now());
    if (start !== epoch) return;
    if (items.length === 1) return await take(items[0], options);
    const doubt = items.length ? "Several identical downloads" : "Download not identified";
    finish(add({ name: "", group, state: "checking" }), "error", doubt + ". Send it by hand.");
  } finally {
    const left = adopting.get(group) - 1;
    if (left) adopting.set(group, left);
    else adopting.delete(group);
  }
}
async function identify(url, at) {
  const find = async () =>
    (await chrome.downloads.search({ orderBy: ["-startTime"], limit: 50 })).filter(
      (item) =>
        (item.finalUrl === url || item.url === url) &&
        Math.abs((created.get(item.id) ?? -Infinity) - at) < 300 &&
        ![...jobs.values()].some((j) => j.download === item.id),
    );
  for (let i = 0; i < 10; i++) {
    if ((await find()).length) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return find();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return [];
}
async function take(item, { group, keep, allowed }) {
  const name = item.filename.split(/[\\/]/).at(-1);
  if ([...jobs.values()].some((j) => j.download === item.id)) return;
  // Nothing is sent from this state, even if the download completes during the check.
  const job = add({ state: "checking", download: item.id, group, name, remove: !keep });
  for (const url of new Set([item.url, item.finalUrl])) {
    if (!url || /^data:/.test(url)) continue;
    const real = url.replace(/^blob:/, "");
    if (!(webURL(real) && (await allowed(real)))) {
      await chrome.downloads.cancel(item.id).catch(quiet);
      return finish(job, "error", "Blocked address");
    }
  }
  if (!jobs.has(job.id)) return;
  job.state = "download";
  return settle(job);
}
export async function idle(group, ms) {
  const end = Date.now() + ms;
  const busy = () =>
    [...jobs.values()].some(
      (j) => j.group === group && !j.warning && active.includes(j.state),
    ) || adopting.has(group);
  while (busy() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 60));
}
export function receive(msg) {
  waiting.get(msg.id)?.(msg);
}
export function interrupt() {
  for (const wake of [...waiting.values()]) wake({ lost: true });
}
async function transfer(job) {
  if (!Number.isInteger(job.download)) throw Error("Download unavailable");
  const [item] = await chrome.downloads.search({ id: job.download });
  if (item?.state !== "complete") throw Error("Download unavailable");
  if (item.fileSize > maxFile) throw Error("File larger than 500 MB");
  const response = await fetch(fileURL(item.filename)).catch(() => {
    throw Error("File unreadable. Turn on “Allow access to file URLs” in the extension details.");
  });
  job.size = item.fileSize;
  job.sent = 0;
  let answer, wake;
  waiting.set(job.id, (msg) => {
    if (!answer?.error && !answer?.lost && !answer?.path) answer = msg;
    wake?.();
  });
  const reply = async (done) => {
    const end = Date.now() + 60000;
    while (!done()) {
      if (!jobs.has(job.id)) throw Error("Revoked");
      if (!hooks.online()) answer = { lost: true };
      if (answer?.error) throw Error(answer.error);
      if (answer?.lost || Date.now() > end) throw Object.assign(Error("Connection lost"), { retry: true });
      await new Promise((resolve) => {
        const limit = setTimeout(resolve, 1000);
        wake = () => {
          clearTimeout(limit);
          resolve();
        };
      });
    }
  };
  const reader = response.body.getReader();
  try {
    if (!jobs.has(job.id)) throw Error("Revoked");
    if (!hooks.online()) throw Object.assign(Error("Connection lost"), { retry: true });
    const { id, name, group, source, size } = job;
    void hooks.send({ type: "file", id, name, size, group, source });
    await reply(() => answer?.offset === 0 || answer?.path);
    if (answer.path) return answer.path;
    let buffer = new Uint8Array(chunkSize),
      used = 0,
      offset = 0;
    const flush = async (last) => {
      const data = toBase64(buffer.subarray(0, used));
      void hooks.send({ type: "chunk", id, offset, data, last });
      offset += used;
      used = 0;
      // Keep the shared connection responsive for commands while a large file goes through.
      await reply(() => {
        job.sent = answer.offset;
        return last ? answer.path : offset - answer.offset <= 3 * chunkSize;
      });
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let at = 0; at < value.length; ) {
        if (used === chunkSize) await flush(false);
        const count = Math.min(value.length - at, chunkSize - used);
        buffer.set(value.subarray(at, at + count), used);
        used += count;
        at += count;
      }
    }
    await flush(true);
    return answer.path;
  } finally {
    waiting.delete(job.id);
    void reader.cancel().catch(quiet);
  }
}
export async function pump() {
  if (sending) return;
  sending = true;
  try {
    for (let job; hooks.online() && (job = [...jobs.values()].find((j) => j.state === "queued")); ) {
      job.state = "sending";
      changed(job);
      try {
        job.path = await transfer(job);
        if (job.remove && jobs.has(job.id)) {
          await chrome.downloads.removeFile(job.download).catch(quiet);
          await chrome.downloads.erase({ id: job.download }).catch(quiet);
        }
        finish(job, "done");
      } catch (error) {
        if (error.retry && ++job.tries < 5) {
          job.state = "queued";
          changed(job);
          if (hooks.online()) await new Promise((resolve) => setTimeout(resolve, 1000));
        } else finish(job, "error", error.message);
      }
    }
  } finally {
    sending = false;
  }
}
chrome.downloads.onCreated.addListener(({ id }) => {
  created.set(id, performance.now());
  if (created.size > 100) created.delete(created.keys().next().value);
});
chrome.downloads.onChanged.addListener(async ({ id }) => {
  await hooks.initialized();
  for (const job of jobs.values()) if (job.download === id && job.state === "download") void settle(job);
});
// Recent downloads for the popup, with the state of each transfer.
export async function recent() {
  const items = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 12 });
  const known = list();
  const sendable = (id) => items.some((i) => i.id === id && i.state === "complete" && i.exists);
  const rows = known
    .filter((j) => !items.some((i) => i.id === j.download) || j.state !== "done")
    .map((j) => ({ ...j, sendable: j.state === "error" && sendable(j.download) }));
  for (const item of items) {
    if (item.state !== "complete" || !item.exists || rows.some((j) => j.download === item.id)) continue;
    const job = known.find((j) => j.download === item.id);
    const name = item.filename.split(/[\\/]/).at(-1);
    rows.push({ name, ...job, download: item.id, size: item.fileSize, sendable: !job });
  }
  const order = (j) => (active.includes(j.state) ? 0 : 1);
  return rows.sort((a, b) => order(a) - order(b) || (b.download ?? 1e9) - (a.download ?? 1e9)).slice(0, 5);
}
