import { lookup } from "node:dns/promises";
import { createServer, type Socket } from "node:net";
import {
  closeSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ServerWebSocket } from "bun";
import { socketPath, directory } from "./paths";
import { validate, tools } from "./protocol";
import { append, begin, interrupt, list, prepare, staged } from "./files";
import {
  channel,
  keyFor,
  proof,
  publicAddress,
  random,
  token,
  verify,
  webURL,
} from "./extension/security.js";

process.umask(0o077);
mkdirSync(directory, { recursive: true, mode: 0o700 });
function privatePath(path: string, dir = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    (dir ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw Error("Unsafe browser companion directory or file permissions");
  return true;
}
privatePath(directory, true);
prepare();
const path = join(directory, "pair.json");
type Pair = {
  id: string;
  secret: string;
  origin: string;
  name: string;
  lastSeen: number;
  paused: boolean;
};
// Every Chromium browser has its own identity and key. Older versions stored a single record.
const maxBrowsers = 8;
const names = ["Brave", "Chrome", "Edge", "Opera", "Vivaldi", "Chromium"];
const pairs = new Map<string, Pair>(
  privatePath(path)
    ? [JSON.parse(readFileSync(path, "utf8"))].flat().map((record: Pair) => [record.id, record])
    : [],
);
function save(record?: Pair) {
  if (record) pairs.set(record.id, record);
  const tmp = path + "." + crypto.randomUUID();
  writeFileSync(tmp, JSON.stringify([...pairs.values()]), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}
type Browser = {
  origin: string;
  id?: string;
  chain: Promise<void>;
  deadline?: Timer;
  challenge?: { candidate: Pair; transcript: string[]; key: CryptoKey; fresh: boolean };
  link?: ReturnType<typeof channel>;
  files?: boolean;
};
type Peer = ServerWebSocket<Browser>;
type Stage = {
  id: string;
  key: string;
  size: number;
  acked: number;
  done: boolean;
  error?: string;
  wake?: () => void;
};
type Task = {
  browser: string;
  owner: Socket;
  task: string;
  tabs: number[];
  expires?: Timer;
  stages: Map<number, Stage>;
};
const tasks = new Map<string, Task>();
const pending = new Map<
  string,
  { group: string; resolve: (result: unknown) => void; timer: Timer }
>();
const active = new Map<string, Peer>();
const absent = 
  "Navigateur absent. Vérifiez le tunnel SSH, le navigateur et l’autorisation de l’extension.";
function finish(id: string, result: unknown) {
  const call = pending.get(id);
  if (!call) return;
  clearTimeout(call.timer);
  pending.delete(id);
  call.resolve(result);
}
function release(group: string, error: string, notify = true) {
  const task = tasks.get(group);
  if (!task) return;
  clearTimeout(task.expires);
  tasks.delete(group);
  for (const s of task.stages.values()) s.wake?.();
  for (const [id, p] of pending) if (p.group === group) finish(id, { error });
  if (notify) void active.get(task.browser)?.data.link?.send({ type: "stop", group });
}
function clearTasks(browser: string, error: string) {
  for (const [group, t] of tasks) if (t.browser === browser) release(group, error, false);
}
function detach(peer: Peer) {
  const id = peer.data.id;
  if (!id || active.get(id) !== peer) return;
  active.delete(id);
  interrupt(id);
  clearTasks(id, absent);
  const pair = pairs.get(id);
  if (pair) save({ ...pair, lastSeen: Date.now() });
}
const chunkSize = 768 * 1024;
const signal = (s: Stage, ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    s.wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
// Copy a staged file to the extension in acknowledged chunks. It reaches a site only in the later upload step.
async function push(group: string, t: Task, tab: number, s: Stage, fd: number) {
  try {
    for (let offset = 0, last = false; !last; ) {
      const bytes = Buffer.alloc(Math.min(chunkSize, s.size - offset));
      if (readSync(fd, bytes, 0, bytes.length, offset) !== bytes.length) throw Error("File changed");
      last = offset + bytes.length === s.size;
      const message = { type: "stage", group, tab, id: s.id, offset, data: bytes.toString("base64"), last };
      void active.get(t.browser)?.data.link?.send(message);
      offset += bytes.length;
      while (last ? !s.done : offset - s.acked > 3 * chunkSize) {
        const before = s.acked;
        await signal(s, 30000);
        if (tasks.get(group) !== t || t.stages.get(tab) !== s) throw Error("Transfer replaced");
        if (s.error) throw Error(s.error);
        if (!s.done && s.acked === before)
          throw Error("The browser stopped answering.");
      }
    }
  } catch (error) {
    s.error = error instanceof Error ? error.message : "Transfer failed";
  } finally {
    closeSync(fd);
  }
}
async function stage(group: string, t: Task, tab: number, name: string) {
  if (!active.get(t.browser)?.data.files)
    throw Error("Reload the extension in the browser first (0.5 or later).");
  const file = staged(name);
  let s = t.stages.get(tab);
  if (s?.key === file.key && !s.error) closeSync(file.fd);
  else {
    s = { id: crypto.randomUUID(), key: file.key, size: file.size, acked: 0, done: false };
    const old = t.stages.get(tab);
    t.stages.set(tab, s);
    old?.wake?.();
    void push(group, t, tab, s, file.fd);
  }
  for (const end = Date.now() + 25000; !s.done && !s.error && Date.now() < end; ) await Bun.sleep(40);
  if (s.error) throw Error(s.error);
  return s;
}
function rpc(browser: string, group: string, payload: object, ms = 32000) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => release(group, "Timeout. Check the page and start a new task."),
      ms,
    );
    pending.set(id, { group, timer, resolve });
    void active.get(browser)?.data.link?.send({ ...payload, group, id });
  });
}
async function route(owner: Socket, name: string, args: Record<string, unknown>) {
  const schema = tools.find((t) => t.name === name)?.inputSchema;
  if (
    !schema ||
    Object.keys(args).some((k) => !Object.hasOwn(schema.properties, k)) ||
    schema.required.some((k) => !Object.hasOwn(args, k))
  )
    throw Error("Invalid tool arguments");
  if (name === "browser_list")
    return [...pairs.values()]
      .map((pair) => ({
        browser: pair.id,
        name: pair.name,
        connected: active.has(pair.id),
        paused: pair.paused,
        lastSeen: new Date(pair.lastSeen).toISOString(),
        tasks: [...tasks.values()]
          .filter((t) => t.owner === owner && t.browser === pair.id)
          .map((t) => ({
            task: t.task,
            tabs: t.tabs,
            state: t.tabs.length ? "active" : "pending",
          })),
        ...(!active.has(pair.id) ? { hint: absent } : {}),
      }))
      .sort((a, b) => Number(b.connected && !b.paused) - Number(a.connected && !a.paused));
  if (name === "browser_files") return list();
  const browser = String(args.browser);
  const pair = pairs.get(browser),
    peer = active.get(browser);
  if (!peer || !pair) throw Error(absent);
  if (pair.paused) throw Error("En pause. Utilisez Reprendre dans l’extension.");
  const { task, url, tab, steps } = args;
  if (typeof task !== "string" || !task.trim() || task.length > 64 || /[\p{Cc}\p{Cf}]/u.test(task))
    throw Error("Invalid task name");
  const owned = [...tasks].find(([, t]) => t.owner === owner && t.task === task);
  if (name === "browser_open" || name === "browser_request") {
    if (owned || tasks.size >= 16) throw Error("Choose a new task name or finish a task first");
    if (typeof url !== "string" || url.length > 4096 || !webURL(url))
      throw Error("Public HTTP(S) URL required");
    const group = crypto.randomUUID();
    const t: Task = { browser, owner, task, tabs: [], stages: new Map() };
    tasks.set(group, t);
    const message = { group, task, url: new URL(url).href };
    if (name === "browser_request") {
      t.expires = setTimeout(() => release(group, "Request expired"), 120000);
      void peer.data.link?.send({ type: "request", ...message });
      return { task, state: "pending", approval: group.slice(0, 6) };
    }
    return rpc(browser, group, { type: "open", ...message });
  }
  if (!owned || owned[1].browser !== browser) throw Error("Start your own task with browser_open");
  const [group, t] = owned;
  if (name === "browser_release") {
    release(group, "Released");
    return { released: true };
  }
  if (name === "browser_close") return rpc(browser, group, { type: "close" });
  if (typeof tab !== "number" || !t.tabs.includes(tab))
    throw Error("Not an approved tab of this task");
  if (pending.size >= 32) throw Error("Too many pending calls");
  validate(steps);
  const batch = [];
  let extra = 0;
  for (const s of steps as Record<string, unknown>[]) {
    if (s.action !== "upload") batch.push(s);
    else {
      const file = await stage(group, t, tab, s.path as string);
      if (!file.done)
        return {
          transferring: { file: s.path, percent: Math.floor((100 * file.acked) / file.size) },
          next: "No step ran yet. Make the same browser_run call again to continue.",
        };
      // Leave time to hand a large file over to the page.
      extra = Math.ceil(file.size / 5_000_000) * 1000;
      batch.push({ action: "upload", ref: s.ref, file: s.path, stage: file.id });
    }
  }
  if (tasks.get(group) !== t || !t.tabs.includes(tab)) throw Error("Task stopped");
  return rpc(browser, group, { type: "run", tab, steps: batch, extra }, 34000 + extra);
}

async function receive(peer: Peer, raw: string) {
  const b = peer.data;
  const message = JSON.parse(raw);
  if (!b.challenge && !b.link) {
    const { type, id, nonce, name, secret } = message;
    if (
      type !== "hello" ||
      !token(nonce) ||
      !token(id) ||
      !names.includes(name)
    )
      throw Error();
    const pair = pairs.get(id);
    if (
      pair
        ? secret !== undefined || pair.origin !== b.origin
        : !token(secret) || pairs.size >= maxBrowsers
    )
      throw Error();
    const candidate = pair ?? { id, secret, origin: b.origin, name, paused: true, lastSeen: 0 };
    const challenge = random();
    const transcript = [id, nonce, challenge, b.origin];
    const key = await keyFor(candidate.secret);
    b.challenge = { candidate, transcript, key, fresh: !pair };
    peer.send(
      JSON.stringify({ type: "challenge", challenge, mac: await proof(key, transcript, "relay") }),
    );
    return;
  }
  if (b.challenge) {
    const { candidate, transcript, key, fresh } = b.challenge;
    if (
      message.type !== "auth" ||
      typeof message.paused !== "boolean" ||
      !(await verify(key, transcript, ["browser", message.paused], message.mac)) ||
      (fresh
        ? pairs.has(candidate.id) || pairs.size >= maxBrowsers
        : pairs.get(candidate.id)?.secret !== candidate.secret) ||
      peer.readyState !== 1
    )
      throw Error();
    delete b.challenge;
    clearTimeout(b.deadline);
    const old = active.get(candidate.id);
    if (old) {
      detach(old);
      old.close();
    }
    save({ ...candidate, lastSeen: Date.now(), paused: message.paused });
    b.id = candidate.id;
    active.set(b.id, peer);
    b.link = channel(peer, key, transcript, "relay");
    await b.link.send({ type: "ready" });
    return;
  }
  const msg = await b.link!.read(message);
  const id = b.id!,
    pair = pairs.get(id);
  if (active.get(id) !== peer || !pair) return;
  pair.lastSeen = Date.now();
  if (msg.type === "ping") return b.link!.send({ type: "pong" });
  if (msg.type === "revoke") {
    pairs.delete(id);
    save();
    detach(peer);
    await b.link!.send({ type: "revoked" });
    peer.close();
    return;
  }
  if (msg.type === "pause" && typeof msg.paused === "boolean") {
    b.files = msg.files === true || b.files;
    save({ ...pair, paused: msg.paused });
    if (msg.paused) clearTasks(id, "Paused by user");
    return;
  }
  const t = tasks.get(msg.group);
  // Files belong to the browser, not to a task: one the user sends has none, and a transfer outlives its tab.
  if (msg.type === "file") {
    const task = t?.browser === id ? t.task : undefined;
    let reply;
    try {
      reply = begin(id, msg.id, msg, task);
    } catch {
      reply = { error: "Server cannot store the file" };
    }
    return b.link!.send({ type: "file", id: msg.id, ...reply });
  }
  if (msg.type === "chunk")
    return b.link!.send({ type: "file", id: msg.id, ...append(id, msg.id, msg) });
  // A download can outlive its task, and its address still needs a check.
  if (msg.type === "resolve") {
    const host = msg.host;
    if (
      typeof host !== "string" ||
      !webURL("https://" + host) ||
      new URL("https://" + host).hostname !== host
    )
      throw Error();
    void lookup(host, { all: true })
      .then((records) => records.length > 0 && records.every((r) => publicAddress(r.address)))
      .catch(() => false)
      .then((allowed) => {
        if (active.get(id) === peer)
          void b.link!.send({ type: "resolved", id: msg.id, allowed });
      });
    return;
  }
  if (t?.browser !== id) return;
  if (msg.type === "staged") {
    const s = [...t.stages.values()].find((s) => s.id === msg.id);
    if (!s) return;
    if (msg.error) s.error = String(msg.error);
    else if (Number.isSafeInteger(msg.offset)) s.acked = msg.offset;
    s.done = !msg.error && msg.done === true;
    s.wake?.();
    return;
  }
  if (msg.type === "stop") release(msg.group, "Stopped by user", false);
  if (msg.type === "tabs" && Array.isArray(msg.tabs)) {
    clearTimeout(t.expires);
    t.tabs = msg.tabs.filter(Number.isSafeInteger);
  }
  if (msg.type === "result" && pending.get(msg.id)?.group === msg.group) {
    finish(msg.id, msg.error ? { error: String(msg.error) } : msg.result);
    if (msg.ended) release(msg.group, "Task ended", false);
  }
}
const endpoint = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.COMPANION_PORT ?? 18761),
  fetch(req, server) {
    const origin = req.headers.get("origin") ?? "";
    if (
      req.headers.get("host") === "127.0.0.1:" + server.port &&
      new URL(req.url).pathname === "/browser" &&
      /^chrome-extension:\/\/[a-p]{32}$/.test(origin) &&
      server.upgrade(req, { data: { origin, chain: Promise.resolve() } })
    )
      return;
    return new Response(null, { status: 403 });
  },
  websocket: {
    data: {} as Browser,
    maxPayloadLength: 8_000_000,
    idleTimeout: 60,
    open(peer) {
      peer.data.deadline = setTimeout(() => peer.close(), 8000);
    },
    message(peer, raw) {
      peer.data.chain = peer.data.chain
        .then(() => receive(peer, String(raw)))
        .catch(() => {
          detach(peer);
          peer.close();
        });
    },
    close(peer) {
      clearTimeout(peer.data.deadline);
      detach(peer);
    },
  },
});
if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socketPath);
createServer((owner) => {
  owner.on("error", () => owner.destroy());
  owner.on("close", () => {
    for (const [group, t] of tasks) if (t.owner === owner) release(group, "Agent disconnected");
  });
  createInterface({ input: owner }).on("line", async (line) => {
    let id, result;
    try {
      const req = JSON.parse(line);
      id = req.id;
      result = await route(owner, req.name, req.arguments ?? {});
    } catch (error) {
      result = { error: String(error) };
    }
    if (owner.writable && !owner.destroyed) owner.write(JSON.stringify({ id, result }) + "\n");
  });
}).listen(socketPath, () =>
  console.log("Browser companion ready on loopback port " + endpoint.port),
);
