import { lookup } from "node:dns/promises";
import { createServer, type Socket } from "node:net";
import { mkdirSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ServerWebSocket } from "bun";
import { socketPath, directory } from "./paths";
import { validate, tools } from "./protocol";
import { readDownload } from "./send-download";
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
const path = join(directory, "pair.json");
type Pair = {
  id: string;
  secret: string;
  origin: string;
  name: string;
  lastSeen: number;
  paused: boolean;
};
let pair: Pair | undefined = privatePath(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
function save(record: Pair) {
  const tmp = path + "." + crypto.randomUUID();
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
  pair = record;
}
type Browser = {
  origin: string;
  chain: Promise<void>;
  deadline?: Timer;
  challenge?: { candidate: Pair; transcript: string[]; key: CryptoKey; fresh: boolean };
  link?: ReturnType<typeof channel>;
};
type Peer = ServerWebSocket<Browser>;
type Task = { owner: Socket; task: string; tabs: number[]; expires?: Timer };
const tasks = new Map<string, Task>();
const pending = new Map<
  string,
  { group: string; resolve: (result: unknown) => void; timer: Timer }
>();
let active: Peer | undefined;
const absent = "Navigateur absent. Vérifiez le tunnel SSH, Brave et l’autorisation de l’extension.";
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
  for (const [id, p] of pending) if (p.group === group) finish(id, { error });
  if (notify) void active?.data.link?.send({ type: "stop", group });
}
function clearTasks(error: string) {
  for (const group of tasks.keys()) release(group, error, false);
}
function detach(peer: Peer) {
  if (active !== peer) return;
  active = undefined;
  clearTasks(absent);
  if (pair) save({ ...pair, lastSeen: Date.now() });
}
function rpc(group: string, payload: object) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => release(group, "Timeout. Check the page and start a new task."),
      32000,
    );
    pending.set(id, { group, timer, resolve });
    void active?.data.link?.send({ ...payload, group, id });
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
    return pair
      ? [
          {
            browser: pair.id,
            name: pair.name,
            connected: !!active,
            paused: pair.paused,
            lastSeen: new Date(pair.lastSeen).toISOString(),
            tasks: [...tasks.values()]
              .filter((t) => t.owner === owner)
              .map((t) => ({
                task: t.task,
                tabs: t.tabs,
                state: t.tabs.length ? "active" : "pending",
              })),
            ...(!active ? { hint: absent } : {}),
          },
        ]
      : [];
  if (!active || !pair || args.browser !== pair.id) throw Error(absent);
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
    const t: Task = { owner, task, tabs: [] };
    tasks.set(group, t);
    const message = { group, task, url: new URL(url).href };
    if (name === "browser_request") {
      t.expires = setTimeout(() => release(group, "Request expired"), 120000);
      void active.data.link?.send({ type: "request", ...message });
      return { task, state: "pending", approval: group.slice(0, 6) };
    }
    return rpc(group, { type: "open", ...message });
  }
  if (!owned) throw Error("Start your own task with browser_open");
  const [group, t] = owned;
  if (name === "browser_release") {
    release(group, "Released");
    return { released: true };
  }
  if (name === "browser_close") return rpc(group, { type: "close" });
  if (typeof tab !== "number" || !t.tabs.includes(tab))
    throw Error("Not an approved tab of this task");
  if (pending.size >= 32) throw Error("Too many pending calls");
  validate(steps);
  const batch = [];
  for (const s of steps as Record<string, unknown>[]) {
    if (s.action !== "upload") batch.push(s);
    else {
      const file = s.path as string;
      const bytes = await readDownload(file, join(directory, "uploads")).catch(() => {
        throw Error("Stage a regular document up to 8 MiB under ~/.browser-companion/uploads");
      });
      batch.push({ action: "upload", ref: s.ref, file, data: bytes.toString("base64") });
    }
  }
  if (tasks.get(group) !== t || !t.tabs.includes(tab)) throw Error("Task stopped");
  return rpc(group, { type: "run", tab, steps: batch });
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
      !["Brave", "Chrome", "Edge", "Chromium"].includes(name)
    )
      throw Error();
    if (pair ? secret !== undefined || pair.id !== id || pair.origin !== b.origin : !token(secret))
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
      (fresh ? !!pair : pair?.secret !== candidate.secret) ||
      peer.readyState !== 1
    )
      throw Error();
    delete b.challenge;
    clearTimeout(b.deadline);
    if (active) {
      const old = active;
      detach(old);
      old.close();
    }
    save({ ...candidate, lastSeen: Date.now(), paused: message.paused });
    active = peer;
    b.link = channel(peer, key, transcript, "relay");
    await b.link.send({ type: "ready" });
    return;
  }
  const msg = await b.link!.read(message);
  if (active !== peer || !pair) return;
  pair.lastSeen = Date.now();
  if (msg.type === "ping") return b.link!.send({ type: "pong" });
  if (msg.type === "revoke") {
    unlinkSync(path);
    pair = undefined;
    detach(peer);
    await b.link!.send({ type: "revoked" });
    peer.close();
    return;
  }
  if (msg.type === "pause" && typeof msg.paused === "boolean") {
    save({ ...pair, paused: msg.paused });
    if (pair.paused) clearTasks("Paused by user");
    return;
  }
  const t = tasks.get(msg.group);
  if (!t) return;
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
        if (active === peer && tasks.get(msg.group) === t)
          void b.link!.send({ type: "resolved", id: msg.id, allowed });
      });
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
