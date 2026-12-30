// Move real files both ways through an unmodified Chromium download manager, without Playwright.
// Run bun verify-files.mjs --allow-test-loopback under a display or xvfb-run.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs";
import assert from "node:assert/strict";
if (!process.argv.includes("--allow-test-loopback") || !process.env.CHROMIUM_PATH)
  throw Error("Set CHROMIUM_PATH and run bun verify-files.mjs --allow-test-loopback");
const home = fs.mkdtempSync(join(tmpdir(), "companion-files-"));
const dir = join(home, "browser-companion"),
  local = join(home, "Downloads é#1");
const captures = process.env.COMPANION_CAPTURES && resolve(process.env.COMPANION_CAPTURES);
fs.mkdirSync(local);
fs.cpSync(import.meta.dir, dir, { recursive: true });
const sha = (bytes) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const large = Buffer.alloc(120 * 1024 * 1024 + 7);
for (let i = 0; i < large.length; i += 4093) large.writeUInt32LE(i, Math.min(i, large.length - 4));
let secretHits = 0;
const hidden = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    secretHits++;
    return new Response("private", { headers: { "Content-Disposition": "attachment" } });
  },
});
const attach = (body, name) =>
  new Response(body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
    },
  });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    const session = req.headers.get("cookie")?.includes("session=ok");
    if (pathname === "/private.zip")
      return session ? attach("member file", "Relevé été.zip") : new Response("Login", { status: 401 });
    if (pathname === "/lax.zip")
      return req.headers.get("cookie")?.includes("lax=ok")
        ? attach("member file", "Relevé été.zip")
        : new Response("Login", { status: 401 });
    if (pathname === "/large.bin")
      return req.headers.get("cookie")?.includes("lax=ok")
        ? attach(large, "large.bin")
        : new Response("Login", { status: 401 });
    if (pathname === "/export") return attach("export " + (await req.text()), "export.csv");
    return new Response(
      `<!doctype html><title>Files</title>
      <a href="/private.zip">Member file</a><a id=blob download="generated.ipynb">Generated</a>
      <a download href="http://127.0.0.1:${hidden.port}/x">Internal</a>
      <form method=post action="/export"><input type=hidden name=a value=1><button>Export</button></form>
      <input type=file style="display:none" accept=".ipynb,.zip" id=field>
      <button id=choose>Choose a file</button><p id=out></p>
      <script>
        blob.href = URL.createObjectURL(new Blob(["generated"]));
        async function show(input) {
          const [file] = input.files, bytes = new Uint8Array(await file.arrayBuffer());
          let sum = 0; for (const b of bytes) sum = (sum * 31 + b) >>> 0;
          out.textContent = "got " + file.name + " " + bytes.length + " " + sum;
        }
        field.onchange = () => show(field);
        choose.onclick = () => { const i = document.createElement("input"); i.type = "file"; i.onchange = () => show(i); i.click(); };
      </script>`,
      {
        headers: [
          ["Content-Type", "text/html"],
          ["Set-Cookie", "session=ok; HttpOnly; SameSite=Strict; Path=/"],
          ["Set-Cookie", "lax=ok; HttpOnly; SameSite=Lax; Path=/"],
        ],
      },
    );
  },
});
const checksum = (bytes) => {
  let sum = 0;
  for (const b of bytes) sum = (Math.imul(sum, 31) + b) >>> 0;
  return sum;
};
const origin = "http://127.0.0.1:" + server.port;
function patch(file, from, to) {
  const path = join(dir, file),
    text = fs.readFileSync(path, "utf8");
  assert(text.includes(from));
  fs.writeFileSync(path, text.replaceAll(from, to));
}
patch("extension/security.js", "fixtureOrigin = null", `fixtureOrigin = "${origin}"`);
const children = [];
let port = "0";
function start(command, args, stdio) {
  const env = { ...process.env, HOME: home, COMPANION_PORT: port, LANGUAGE: "fr" };
  const child = spawn(command, args, { cwd: dir, env, stdio });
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
async function until(read, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(60)) {
    const value = await read();
    if (value) return value;
  }
  throw Error("Timeout: " + read);
}
async function debug(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (socket.onopen = resolve));
  const replies = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    replies.get(message.id)?.(message.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = replies.size + 1;
      replies.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? "Evaluation failed");
    return result.value;
  };
  return { send, evaluate };
}
async function serve() {
  const relay = start(process.execPath, ["relay.ts"], ["ignore", "pipe", "inherit"]);
  port = await line(relay.stdout, /port (\d+)/);
  return relay;
}
try {
  let relay = await serve();
  for (const file of ["extension/manifest.json", "extension/worker.js"]) patch(file, "18761", port);
  const extension = join(dir, "extension"),
    profile = join(home, "profile");
  fs.mkdirSync(join(profile, "Default"), { recursive: true });
  fs.writeFileSync(
    join(profile, "Default/Preferences"),
    JSON.stringify({ download: { default_directory: local, prompt_for_download: false } }),
  );
  const chrome = start(
    process.env.CHROMIUM_PATH,
    [
      "--user-data-dir=" + profile,
      "--remote-debugging-port=0",
      "--no-sandbox", // Local fixture pages only.
      "--password-store=basic",
      "--no-first-run",
      "--lang=fr",
      "--disable-extensions-except=" + extension,
      "--load-extension=" + extension,
      "about:blank",
    ],
    ["ignore", "ignore", "pipe"],
  );
  const base = "http://127.0.0.1:" + (await line(chrome.stderr, /127\.0\.0\.1:(\d+)\/devtools/));
  const target = await until(async () =>
    (await (await fetch(base + "/json/list")).json()).find((t) => t.url.endsWith("/worker.js")),
  );
  const worker = await debug(target);
  const popup = await debug(
    await (
      await fetch(base + "/json/new?" + target.url.replace("worker.js", "popup.html"), { method: "PUT" })
    ).json(),
  );
  await until(() => popup.evaluate("!!document.querySelector('#primary:not([hidden])')"));
  const send = (message) =>
    popup.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
  await send({ action: "authorize" });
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
  const connected = async () => {
    const [entry] = await call("browser_list");
    return entry?.connected && entry.browser;
  };
  const browser = await until(connected);
  const open = async (task) => {
    const { tab, error } = await call("browser_open", { browser, task, url: origin + "/?task=" + encodeURIComponent(task) });
    assert(tab, error);
    const run = async (...steps) => {
      for (;;) {
        const result = await call("browser_run", { browser, task, tab, steps });
        if (!result.transferring) return result;
      }
    };
    const find = async (label) => {
      const { items } = (await run({ action: "snapshot" })).results[0];
      const item = items.find((i) => i.label === label);
      assert(item, label + " missing from " + JSON.stringify(items));
      return item;
    };
    return { run, find };
  };
  const { run, find } = await open("Files");

  // An agent's click, a generated file, a form and a direct address all reach the server by themselves.
  const fetchFile = async (...steps) => {
    const before = (await call("browser_files")).files.length;
    let result = await run(...steps);
    assert(!result.error, result.error);
    const last = () => result.downloads?.at(-1);
    await until(async () => {
      if (last()?.state === "error") throw Error(last().error);
      if (last()?.state === "done" && (await call("browser_files")).files.length > before) return true;
      result = await run({ action: "wait", ms: 200 });
      assert(!result.error, result.error);
    }, 8000).catch(async (error) => {
      const items = await worker.evaluate("chrome.downloads.search({}).then((all) => all.map((i) => [i.state, i.url, i.finalUrl, i.filename, i.danger, i.error]))");
      throw Error(JSON.stringify([error.message.slice(0, 80), result, items, await call("browser_files")]));
    });
    return last();
  };
  for (const [step, name, content] of [
    [async () => ({ action: "click", ref: (await find("Member file")).ref }), "Relevé été.zip", "member file"],
    [async () => ({ action: "click", ref: (await find("Generated")).ref }), "generated.ipynb", "generated"],
    [async () => ({ action: "click", ref: (await find("Export")).ref }), "export.csv", "export a=1"],
    [async () => ({ action: "navigate", url: origin + "/lax.zip" }), "Relevé été (2).zip", "member file"],
  ]) {
    const file = await fetchFile(await step());
    assert.equal(basename(file.path), name);
    assert.equal(fs.readFileSync(file.path, "utf8"), content);
    assert.equal(fs.statSync(file.path).mode & 0o777, 0o600);
  }
  assert.deepEqual(fs.readdirSync(local), []);
  assert((await call("browser_files")).files.every((f) => f.task === "Files"));
  const refused = await run({ action: "click", ref: (await find("Internal")).ref });
  assert.match(refused.error, /Blocked/);
  assert.equal(secretHits, 0);
  console.log("PASS agent downloads: session, generated, form, direct address, private address refused");

  // The user's own right click uses their session, and an interrupted transfer starts again.
  const click = (info) =>
    worker.evaluate(`chrome.contextMenus.onClicked.dispatch(${JSON.stringify(info)}), 1`);
  await click({ menuItemId: "link", linkUrl: origin + "/large.bin" });
  await until(async () => (await call("browser_files")).receiving[0]?.percent > 10, 8000).catch(async () => {
    const jobs = await popup.evaluate("chrome.runtime.sendMessage({ action: 'state' }).then((s) => s.files)");
    throw Error(JSON.stringify([jobs, (await call("browser_files")).files[0]]));
  });
  if (captures) {
    fs.mkdirSync(captures, { recursive: true });
    for (const theme of ["dark", "light"]) {
      await popup.send("Emulation.setDeviceMetricsOverride", { width: 344, height: 560, deviceScaleFactor: 2, mobile: false });
      await popup.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
      await popup.evaluate("new Promise((r) => setTimeout(r, 300))");
      const { data } = await popup.send("Page.captureScreenshot");
      fs.writeFileSync(join(captures, "sending-" + theme + ".png"), Buffer.from(data, "base64"));
    }
  }
  relay.kill();
  await Bun.sleep(300);
  relay = await serve();
  const big = await until(
    async () => (await call("browser_files")).files.find((f) => f.source === origin + "/large.bin"),
    40000,
  );
  assert.equal(sha(fs.readFileSync(big.path)), sha(large));
  assert.equal(big.task, undefined);
  await until(() => !fs.readdirSync(local).length);
  assert(!fs.readdirSync(join(home, ".browser-companion/downloads")).some((n) => n.startsWith(".")));
  console.log("PASS right click with the session, 120 MB, relay restart during the transfer");

  // A download the user made earlier stays on the computer. Only the button sends it.
  const id = await worker.evaluate(
    `chrome.downloads.download({ url: "${origin}/lax.zip", filename: "Facture #7 100%.zip" })`,
  );
  await until(() => worker.evaluate(`chrome.downloads.search({ id: ${id} }).then(([i]) => i.state === "complete")`));
  await Bun.sleep(500);
  assert(!(await call("browser_files")).files.some((f) => /Facture/.test(f.path)));
  await until(() => popup.evaluate(`!!document.querySelector('.send[aria-label*="Facture"]')`));
  if (captures)
    for (const theme of ["dark", "light"]) {
      await popup.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
      await popup.evaluate("new Promise((r) => setTimeout(r, 300))");
      const { data } = await popup.send("Page.captureScreenshot");
      fs.writeFileSync(join(captures, "files-" + theme + ".png"), Buffer.from(data, "base64"));
    }
  await popup.evaluate(`document.querySelector('.send[aria-label*="Facture"]').click()`);
  const kept = fs.readdirSync(local); // The browser may replace the percent sign.
  assert(kept.length === 1 && kept[0].startsWith("Facture #7"));
  await until(async () => (await call("browser_files")).files.some((f) => basename(f.path) === kept[0]));
  assert.deepEqual(fs.readdirSync(local), kept);
  console.log("PASS user download sent only on request, local copy kept");

  // Server to site: a hidden field, then a field the page creates when its button is clicked.
  const uploads = join(home, ".browser-companion/uploads");
  fs.writeFileSync(join(uploads, "notebook révisé.ipynb"), "{}");
  fs.writeFileSync(join(uploads, "large.zip"), large);
  const second = await open("Uploads");
  const field = await second.find(".ipynb,.zip");
  assert(field.hidden && field.type === "file");
  const steps = (path, ref) => [{ action: "upload", path, ...(ref ? { ref } : {}) }];
  assert.match((await second.run(...steps("large.zip"))).error, /No file dialog/);
  let sent = await second.run(
    ...steps("notebook révisé.ipynb", field.ref),
    { action: "wait", text: "got notebook révisé.ipynb 2 " + checksum(Buffer.from("{}")) },
  );
  assert(!sent.error, sent.error);
  const started = Date.now();
  sent = await second.run(
    { action: "click", ref: (await second.find("Choose a file")).ref },
    { action: "wait", ms: 200 },
    ...steps("large.zip"),
    { action: "wait", text: "got large.zip " + large.length + " " + checksum(large) },
  );
  assert(!sent.error, sent.error);
  const others = await Promise.all(
    ["notebook révisé.ipynb", "large.zip"].map(async (path) => {
      const page = await call("browser_open", { browser, task: "Parallel " + path, url: origin + "/?parallel=" + encodeURIComponent(path) });
      const other = { browser, task: "Parallel " + path, tab: page.tab };
      const snap = await call("browser_run", { ...other, steps: [{ action: "snapshot" }] });
      const { ref } = snap.results[0].items.find((i) => i.type === "file");
      for (;;) {
        const result = await call("browser_run", { ...other, steps: [...steps(path, ref), { action: "wait", text: "got " + path }] });
        if (!result.transferring) return result.error;
      }
    }),
  );
  assert.deepEqual(others, [undefined, undefined]);
  for (const path of ["missing.pdf", "../pair.json", ".env"])
    assert.match((await second.run(...steps(path, field.ref))).error, /under ~/);
  console.log("PASS upload to a hidden field and to a file dialog, 120 MB in " + (Date.now() - started) + " ms");
} finally {
  for (const child of children) child.kill();
  server.stop(true);
  hidden.stop(true);
  await Bun.sleep(500);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
