// The public listener accepts extension traffic only. Agent RPC stays on the user's private socket.
import { createServer, type Socket } from "node:net";
import { mkdirSync, lstatSync, unlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import type { ServerWebSocket } from "bun";
import { socketPath, directory } from "./paths";
import { validate } from "./protocol";

type Browser = {
  id: string;
  name?: string;
  owner?: Socket;
  expiry?: Timer;
  label?: string;
  shared?: boolean;
  pending?: { id: string; resolve: (value: unknown) => void; timer: Timer };
};
type Peer = ServerWebSocket<Browser>;
const browsers = new Map<string, Peer>();
function release(peer: Peer, reason: string) {
  const b = peer.data;
  if (b.pending) {
    clearTimeout(b.pending.timer);
    b.pending.resolve({ error: reason });
    delete b.pending;
  }
  clearTimeout(b.expiry);
  delete b.expiry;
  delete b.owner;
  delete b.label;
  delete b.shared;
  if (peer.readyState === 1) peer.send(JSON.stringify({ type: "stop" }));
}

async function route(owner: Socket, name: string, args: Record<string, unknown>) {
  if (name === "browser_list")
    return [...browsers.values()].map(({ data: b }) => ({
      browser: b.id,
      name: b.name,
      state: !b.owner
        ? "available"
        : b.owner !== owner
          ? "busy"
          : b.shared
            ? "shared"
            : "requested",
      ...(b.owner === owner ? { group: b.label } : {}),
    }));
  const peer = typeof args.browser === "string" && browsers.get(args.browser);
  if (!peer || peer.readyState !== 1) throw Error("Browser disconnected");
  const b = peer.data;
  if (b.owner && b.owner !== owner) throw Error("Browser busy");
  if (name === "browser_request") {
    if (!b.owner) {
      b.owner = owner;
      b.expiry = setTimeout(() => release(peer, "Request expired"), 120000);
      b.label = "T3 · " + crypto.randomUUID().slice(0, 6).toUpperCase();
      peer.send(JSON.stringify({ type: "request", label: b.label }));
    }
    return { group: b.label, shared: !!b.shared };
  }
  if (b.owner !== owner) throw Error("Request sharing first");
  if (name === "browser_release") {
    release(peer, "Released");
    return "Released";
  }
  if (name !== "browser_run" || !b.shared || b.pending)
    throw Error("Not approved or already running");
  validate(args.steps);
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    b.pending = {
      id,
      resolve,
      timer: setTimeout(() => release(peer, "Timeout. Check the page before retrying."), 20000),
    };
    peer.send(JSON.stringify({ type: "run", id, label: b.label, steps: args.steps }));
  });
}

mkdirSync(directory, { recursive: true, mode: 0o700 });
const stat = lstatSync(directory);
if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
  throw Error("Unsafe socket directory");
const endpoint = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.COMPANION_PORT ?? 18761),
  fetch(req, server) {
    if (
      req.headers.get("host") === "127.0.0.1:" + server.port &&
      new URL(req.url).pathname === "/browser" &&
      /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.get("origin") ?? "") &&
      server.upgrade(req, { data: { id: crypto.randomUUID() } })
    )
      return;
    return new Response(null, { status: 403 });
  },
  websocket: {
    data: {} as Browser,
    maxPayloadLength: 5_000_000,
    message(peer, raw) {
      try {
        const msg = JSON.parse(String(raw));
        const b = peer.data;
        if (
          msg.type === "hello" &&
          !b.name &&
          ["Chrome", "Brave", "Edge", "Chromium"].includes(msg.name)
        ) {
          b.name = msg.name;
          browsers.set(b.id, peer);
          peer.send(JSON.stringify({ type: "ready", id: b.id }));
        } else if (msg.type === "ping") peer.send('{"type":"pong"}');
        else if (b.owner && msg.label === b.label) {
          if (msg.type === "approved" && !b.shared) {
            clearTimeout(b.expiry);
            b.expiry = setTimeout(() => release(peer, "Sharing expired"), 600000);
            b.shared = true;
          }
          if (msg.type === "stop") release(peer, "Sharing ended");
          if (msg.type === "result" && b.pending && msg.id === b.pending.id) {
            clearTimeout(b.pending.timer);
            b.pending.resolve(
              msg.error ? { error: String(msg.error) } : { results: msg.results, image: msg.image },
            );
            delete b.pending;
          }
        }
      } catch {
        peer.close();
      }
    },
    close(peer) {
      browsers.delete(peer.data.id);
      release(peer, "Browser disconnected");
    },
  },
});
if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socketPath);
createServer((owner) => {
  owner.on("error", () => owner.destroy());
  owner.on("close", () => {
    for (const peer of browsers.values())
      if (peer.data.owner === owner) release(peer, "Agent disconnected");
  });
  createInterface({ input: owner }).on("line", async (line) => {
    let id;
    try {
      const req = JSON.parse(line);
      id = req.id;
      const result = await route(owner, req.name, req.arguments ?? {});
      if (owner.writable && !owner.destroyed) owner.write(JSON.stringify({ id, result }) + "\n");
    } catch (error) {
      if (owner.writable && !owner.destroyed)
        owner.write(JSON.stringify({ id, result: { error: String(error) } }) + "\n");
    }
  });
}).listen(socketPath, () =>
  console.log("Browser companion ready on loopback port " + endpoint.port),
);
