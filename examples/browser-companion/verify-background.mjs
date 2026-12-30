// Drive a real background tab without Playwright, which emulates focus on every page and hides
// dropped input. Run bun verify-background.mjs --allow-test-loopback under a display or xvfb-run.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs";
import assert from "node:assert/strict";
if (!process.argv.includes("--allow-test-loopback") || !process.env.CHROMIUM_PATH)
  throw Error("Set CHROMIUM_PATH and run bun verify-background.mjs --allow-test-loopback");
const home = fs.mkdtempSync(join(tmpdir(), "companion-bg-"));
const dir = join(home, "browser-companion");
fs.cpSync(import.meta.dir, dir, { recursive: true });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const title = url.pathname === "/" ? "Start" : url.pathname.slice(1) + url.search;
    return new Response(
      `<!doctype html><title>${title}</title><form action="/search"><input name="q" aria-label="Search"></form><a href="/clicked">Open</a>`,
      { headers: { "Content-Type": "text/html" } },
    );
  },
});
const origin = "http://127.0.0.1:" + server.port;
function patch(file, from, to) {
  const path = join(dir, file),
    text = fs.readFileSync(path, "utf8");
  assert(text.includes(from));
  fs.writeFileSync(path, text.replaceAll(from, to));
}
patch("extension/security.js", "fixtureOrigin = null", `fixtureOrigin = "${origin}"`);
const children = [];
function start(command, args, stdio) {
  const child = spawn(command, args, {
    cwd: dir,
    env:
      command === process.execPath
        ? { ...process.env, HOME: home, COMPANION_PORT: "0" }
        : process.env,
    stdio,
  });
  children.push(child);
  return child;
}
const line = (stream, pattern) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Timeout: " + pattern)), 10000);
    createInterface({ input: stream }).on("line", (text) => {
      const match = text.match(pattern);
      if (match) resolve((clearTimeout(timer), match[1]));
    });
  });
async function until(read) {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(100);
  }
  throw Error("Timeout: " + read);
}
try {
  const relay = start(process.execPath, ["relay.ts"], ["ignore", "pipe", "inherit"]);
  const port = await line(relay.stdout, /port (\d+)/);
  for (const file of ["extension/manifest.json", "extension/worker.js"]) patch(file, "18761", port);
  const extension = join(dir, "extension");
  const chrome = start(
    process.env.CHROMIUM_PATH,
    [
      "--user-data-dir=" + join(home, "profile"),
      "--remote-debugging-port=0",
      "--no-sandbox", // Local fixture pages only.
      "--password-store=basic", // A missing keyring blocks the first connection for 25 s.
      "--no-first-run",
      "--disable-extensions-except=" + extension,
      "--load-extension=" + extension,
      "about:blank",
    ],
    ["ignore", "ignore", "pipe"],
  );
  const base = "http://127.0.0.1:" + (await line(chrome.stderr, /127\.0\.0\.1:(\d+)\/devtools/));
  const worker = await until(async () =>
    (await (await fetch(base + "/json/list")).json()).find((t) => t.url.endsWith("/worker.js")),
  );
  const popup = await (
    await fetch(base + "/json/new?" + worker.url.replace("worker.js", "popup.html"), {
      method: "PUT",
    })
  ).json();
  const debug = new WebSocket(popup.webSocketDebuggerUrl);
  await new Promise((resolve) => (debug.onopen = resolve));
  const authorized = new Promise((resolve) => (debug.onmessage = resolve));
  await Bun.sleep(500);
  debug.send(
    JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: {
        awaitPromise: true,
        expression: 'chrome.runtime.sendMessage({ action: "authorize" })',
      },
    }),
  );
  await authorized;
  debug.close();
  const mcp = start(process.execPath, ["mcp.ts"], ["pipe", "pipe", "inherit"]);
  const calls = new Map();
  createInterface({ input: mcp.stdout }).on("line", (text) => {
    const { id, result } = JSON.parse(text);
    calls.get(id)(JSON.parse(result.content[0].text));
  });
  const call = (name, args = {}) =>
    new Promise((resolve) => {
      const id = calls.size + 1;
      calls.set(id, resolve);
      const params = { name, arguments: args };
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) + "\n");
    });
  const browser = await until(async () => {
    const [entry] = await call("browser_list");
    return entry?.connected && entry.browser;
  });
  async function check(task, act, expected) {
    const { tab, error } = await call("browser_open", { browser, task, url: origin + "/?task=" + encodeURIComponent(task) });
    assert(tab, error);
    const run = (...steps) => call("browser_run", { browser, task, tab, steps });
    const { items } = (await run({ action: "snapshot" })).results[0];
    const result = await run(...act((label) => items.find((i) => i.label === label).ref));
    assert(!result.error, result.error);
    await until(
      async () => (await run({ action: "snapshot" })).results?.[0].title === expected,
    );
  }
  await Promise.all([
    check("Click", (ref) => [{ action: "click", ref: ref("Open") }], "clicked"),
    check(
      "Enter",
      (ref) => [
        { action: "fill", ref: ref("Search"), text: "bun" },
        { action: "key", key: "Enter" },
      ],
      "search?q=bun",
    ),
  ]);
  console.log("PASS trusted click and Enter in background tabs");
} finally {
  for (const child of children) child.kill();
  server.stop(true);
  await Bun.sleep(500);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
