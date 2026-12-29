import { test, expect } from "bun:test";
import { readDownload } from "./send-download";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { channel, keyFor, proof, random, verify, webURL } from "./extension/security.js";
import { validate } from "./protocol";

test("the executor accepts only bounded, ordered browser operations", () => {
  expect(() => validate([{ action: "eval" }])).toThrow();
  expect(() => validate([{ action: "inspect" }])).toThrow();
  expect(() => validate([{ action: "diagnostics", headers: true }])).toThrow();
  expect(() =>
    validate([{ action: "diagnostics" }, { action: "inspect", ref: crypto.randomUUID() }]),
  ).not.toThrow();
  expect(() => validate([{ action: "snapshot", code: "test" }])).toThrow();
  expect(() => validate([{ action: "screenshot" }, { action: "click" }])).toThrow();
  expect(() => validate([{ action: "screenshot", targetTabId: 2 }])).toThrow();
  expect(() => validate([{ action: "screenshot", audio: true }])).toThrow();
  expect(() => validate([{ action: "snapshot" }, { action: "screenshot" }])).not.toThrow();
  expect(() => validate(Array(9).fill({ action: "snapshot" }))).toThrow();
  expect(() =>
    validate([
      { action: "fill", ref: crypto.randomUUID(), text: "example" },
      { action: "snapshot" },
    ]),
  ).not.toThrow();
});

test("public URLs only, bounded waits, strict keys, coordinates and upload limits", () => {
  for (const raw of [
    "brave://settings",
    "chrome://version",
    "file:///etc/hosts",
    "chrome-extension://abc/x",
    "data:,foo",
    "javascript:void(0)",
    "http://localhost.",
    "http://test.localhost",
    "http://127.1",
    "http://2130706433",
    "http://0x7f000001",
    "http://[::1]",
    "http://[::ffff:7f00:1]",
    "http://[fe80::a]",
    "http://[fd00::2]",
    "http://192.168.0.4",
    "http://172.31.0.1",
    "http://10.1.2.3",
    "http://100.64.1.1",
    "http://169.254.169.254",
    "http://printer.local",
    "https://user:pass@example.com/",
  ]) {
    expect(webURL(raw)).toBe(false);
    expect(() => validate([{ action: "navigate", url: raw }])).toThrow();
  }
  expect(webURL("https://example.com")).toBe(true);
  for (const s of [
    { action: "key", key: "Ctrl+V" },
    { action: "wait", ms: 0 },
    { action: "wait", ms: 10001 },
    { action: "wait", ms: 5, text: "x" },
    { action: "click", x: 4 },
    { action: "click", x: 4, y: 5, ref: crypto.randomUUID() },
    { action: "click", ref: crypto.randomUUID(), confirm: 1 },
    { action: "upload", ref: crypto.randomUUID(), data: "test" },
  ])
    expect(() => validate([s])).toThrow();
  expect(() =>
    validate([
      { action: "click", x: 0, y: 100, confirm: true },
      { action: "wait", text: "Done" },
    ]),
  ).not.toThrow();
});
test("private socket, mutual authentication, replay rejection and connection isolation", async () => {
  const home = mkdtempSync(join(tmpdir(), "companion-"));
  const start = (file: string) =>
    spawn(process.execPath, [file], {
      cwd: import.meta.dir,
      env: { ...process.env, HOME: home, COMPANION_PORT: "0" },
    });
  const relay = start("relay.ts"),
    children = [relay];
  const origin = "chrome-extension://" + "a".repeat(32);
  try {
    const [line] = await once(relay.stdout, "data");
    const port = Number(String(line).trim().split(" ").at(-1));
    expect(port).toBeGreaterThan(0);
    const url = "ws://127.0.0.1:" + port + "/browser";
    expect(
      (await fetch(url.replace("ws:", "http:"), { headers: { Origin: "https://example.com" } }))
        .status,
    ).toBe(403);
    const connect = () => {
      const proc = start("mcp.ts");
      children.push(proc);
      const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
      return async (name: string, args: object = {}) => {
        proc.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }) + "\n",
        );
        const reply = JSON.parse((await lines.next()).value ?? "");
        return JSON.parse(reply.result.content[0].text);
      };
    };
    const alice = connect(),
      bob = connect();
    const id = random(),
      secret = random(),
      key = await keyFor(secret);
    const connectWs = async () => {
      const ws = new WebSocket(url, { headers: { Origin: origin } });
      await once(ws, "open");
      return ws;
    };
    const message = (ws: WebSocket) =>
      new Promise<{ body: string; mac: string; challenge: string }>((resolve) =>
        ws.addEventListener("message", (e) => resolve(JSON.parse(String(e.data))), { once: true }),
      );
    const hello = { type: "hello", id, nonce: random(), name: "Brave" };
    const ws = await connectWs();
    const challenge = message(ws);
    ws.send(JSON.stringify({ ...hello, secret }));
    const answer = await challenge,
      transcript = [id, hello.nonce, answer.challenge, origin];
    expect(await verify(key, transcript, "relay", answer.mac)).toBe(true);
    expect(await verify(await keyFor(random()), transcript, "relay", answer.mac)).toBe(false);
    expect(await alice("browser_list")).toEqual([]);
    const auth = {
      type: "auth",
      paused: false,
      mac: await proof(key, transcript, ["browser", false]),
    };
    const link = channel(ws, key, transcript, "browser");
    const ready = message(ws);
    ws.send(JSON.stringify(auth));
    expect(await link.read(await ready)).toEqual({ type: "ready" });
    const dir = join(home, ".browser-companion");
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(dir, "pair.json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(dir, "agent.sock")).mode & 0o077).toBe(0);
    // Neither an unknown identity without a key nor a known identity with another key can join.
    for (const claim of [{ id: random() }, { secret: random() }]) {
      const fake = await connectWs();
      const closed = once(fake, "close");
      fake.send(JSON.stringify({ ...hello, ...claim }));
      await closed;
    }
    // A second Chromium browser pairs with its own key and stays isolated from the first.
    const id2 = random(),
      secret2 = random(),
      key2 = await keyFor(secret2),
      nonce2 = random();
    const other = await connectWs();
    const challenge2 = message(other);
    other.send(
      JSON.stringify({ type: "hello", id: id2, nonce: nonce2, name: "Edge", secret: secret2 }),
    );
    const transcript2 = [id2, nonce2, (await challenge2).challenge, origin];
    const link2 = channel(other, key2, transcript2, "browser");
    const ready2 = message(other);
    other.send(
      JSON.stringify({
        type: "auth",
        paused: false,
        mac: await proof(key2, transcript2, ["browser", false]),
      }),
    );
    expect(await link2.read(await ready2)).toEqual({ type: "ready" });
    const listed = await alice("browser_list");
    expect(listed.map((b: { name: string; connected: boolean }) => [b.name, b.connected])).toEqual([
      ["Brave", true],
      ["Edge", true],
    ]);
    const replay = await connectWs(),
      second = message(replay);
    replay.send(JSON.stringify(hello));
    expect((await second).challenge).not.toBe(answer.challenge);
    const rejected = once(replay, "close");
    replay.send(JSON.stringify(auth));
    await rejected;
    const args = { browser: id, task: "example" };
    const requested = message(ws);
    await alice("browser_request", { ...args, url: "https://example.com" });
    const { group } = await link.read(await requested);
    const batch = { ...args, tab: 9, steps: [{ action: "snapshot" }] };
    expect((await alice("browser_run", batch)).error).toBeDefined();
    // The other browser can neither grant tabs to this task nor receive its commands.
    await link2.send({ type: "tabs", group, tabs: [9] });
    const pong2 = message(other);
    await link2.send({ type: "ping" });
    await link2.read(await pong2);
    expect((await alice("browser_run", batch)).error).toBeDefined();
    await link.send({ type: "tabs", group, tabs: [9] });
    expect((await alice("browser_run", { ...batch, browser: id2 })).error).toBeDefined();
    const pong = message(ws);
    await link.send({ type: "ping" });
    await link.read(await pong);
    const request = message(ws);
    const run = alice("browser_run", batch);
    const call = await link.read(await request);
    expect((await bob("browser_run", batch)).error).toBeDefined();
    expect((await bob("browser_release", args)).error).toBeDefined();
    await link.send({ type: "result", id: call.id, group, result: { results: [] } });
    expect(await run).toEqual({ results: [] });
    // Revoking one browser keeps the other connected and its task alive.
    const gone = once(other, "close");
    await link2.send({ type: "revoke" });
    await gone;
    const left = await alice("browser_list");
    expect(left.length).toBe(1);
    expect(left[0].tasks.length).toBe(1);
    await alice("browser_release", args);
    expect((await alice("browser_run", batch)).error).toBeDefined();
    ws.close();
  } finally {
    for (const proc of children) proc.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

test("the PC command reads only the named regular download", async () => {
  const root = mkdtempSync(join(tmpdir(), "test-downloads-"));
  try {
    const name = "Devis été (2).pdf";
    const path = join(root, name);
    const bytes = Buffer.from([0, 5, 255, 1, 1, 7]);
    writeFileSync(path, bytes);
    expect(await readDownload(name, root)).toEqual(bytes);
    symlinkSync(path, join(root, "link.pdf"));
    mkdirSync(join(root, "folder.pdf"));
    for (const invalid of [
      "../doc.pdf",
      "..\\doc.pdf",
      "C:\\doc.pdf",
      "bad:stream.pdf",
      "NUL.pdf",
      "com1.pdf",
      "*.pdf",
      ".env",
      "key.pem",
      "link.pdf",
      "folder.pdf",
    ]) {
      await expect(readDownload(invalid, root)).rejects.toThrow();
    }
    linkSync(path, join(root, "hard.pdf"));
    await expect(readDownload("hard.pdf", root)).rejects.toThrow();
    const large = join(root, "large.pdf");
    writeFileSync(large, "x");
    truncateSync(large, 8388609);
    await expect(readDownload("large.pdf", root)).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
