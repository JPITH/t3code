import { join, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import fs from "node:fs";
import assert from "node:assert/strict";
if (!process.argv.includes("--allow-test-loopback"))
  throw Error("Run bun verify.mjs --allow-test-loopback");
const { chromium } = require(
  process.env.PLAYWRIGHT_CORE ||
    join(homedir(), ".bun/install/global/node_modules/playwright-core"),
);
const home = fs.mkdtempSync(join(tmpdir(), "companion-e2e-"));
const dir = join(home, "browser-companion");
fs.cpSync(import.meta.dir, dir, { recursive: true });
const captures = resolve(
  process.env.COMPANION_CAPTURES || fs.mkdtempSync(join(tmpdir(), "companion-proof-")),
);
fs.mkdirSync(captures, { recursive: true });
console.log("Captures", captures);
const html = (body) =>
  new Response(
    "<!doctype html><meta charset=utf-8><style>body{font:15px system-ui;padding:52px 10px;color-scheme:light dark;background:Canvas;color:CanvasText}button,input,textarea,select{font:inherit;margin:3px;padding:4px}li{padding:5px}</style>" +
      body,
    { headers: { "Content-Type": "text/html" } },
  );
let privateHits = 0;
const blocked = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    privateHits++;
    return html("Private");
  },
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/redirect")
      return Response.redirect("http://127.0.0.1:" + blocked.port + "/private");
    if (path === "/outside")
      return html('<iframe src="http://localhost:' + server.port + '/frame" height=150></iframe>');
    if (path === "/blank") return html('<iframe></iframe><iframe srcdoc="<p>Local frame</p>"></iframe>');
    if (path === "/blank-secret")
      return html('<iframe srcdoc="<input type=password value=fixture-value>"></iframe>');
    if (path === "/child") return html("<button>Child tab</button>");
    if (path === "/frame")
      return html(
        "<button onclick='this.textContent=123'>Frame control</button> Useful frame text",
      );
    if (path === "/secrets")
      return html(
        '<input type=password placeholder=secret value=fixture-value><input autocomplete=cc-number value=999999><input aria-label="Code de vérification" value=123456><input autocomplete=one-time-code><button>Supprimer</button>',
      );
    return html(`<label><input type=checkbox> Retrait sur place</label>
    <input aria-label="Ville" oncontextmenu="event.preventDefault();this.dataset.right=event.isTrusted"><input aria-label="Site" type=url><textarea aria-label="Note"></textarea><input role=combobox aria-expanded=false aria-label="Commune"><div role=slider tabindex=0 aria-label="Remise" aria-valuemin=0 aria-valuemax=50 aria-valuenow=0 style="height:12px;width:90px"></div><input aria-label="Mobile" oninput="this.value=this.value.replace(/\\D/g,'').replace(/^(.)(..)(..)(..)(..)$/,'$1 $2 $3 $4 $5')">
    <select aria-label="Mode"><option>Standard</option><option>Express</option></select>
    <button aria-expanded=false aria-haspopup=menu onclick="this.ariaExpanded='true';this.dataset.n=1+(+this.dataset.n||0)">Options</button>
    <button role=combobox aria-expanded=false onkeydown="if(event.key==='ArrowDown')this.ariaExpanded='true'">Clavier</button>
    <div id=component></div><ul role=listbox style="height:78px;overflow:auto">${Array.from({ length: 14 }, (_, i) => '<li role=option onclick="this.ariaSelected=true">Choix ' + i + "</li>").join("")}</ul>
    <button id=pay onclick="this.innerText='Done'">Buy now</button><a href="/child" target="_blank">Open child</a>
    <input type=file aria-label="Document"><iframe src="/frame" height=110></iframe>
    <script>component.attachShadow({mode:"open"}).innerHTML='<button onclick="this.innerText=123">Tester</button>'</script>`);
  },
});
const origin = "http://127.0.0.1:" + server.port;
function patch(file, from, to) {
  const p = join(dir, file),
    s = fs.readFileSync(p, "utf8");
  assert(s.includes(from));
  fs.writeFileSync(p, s.replaceAll(from, to));
}
patch(
  "extension/security.js",
  "const fixtureOrigin = null;",
  'const fixtureOrigin = "' + origin + '";',
);
let relay,
  ctx,
  impostor,
  port = 0,
  seq = 0;
const children = [];
function start(file) {
  const p = spawn(process.execPath, [file], {
    cwd: dir,
    env: { ...process.env, HOME: home, COMPANION_PORT: String(port) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(p);
  return p;
}
async function restart() {
  relay = start("relay.ts");
  const [line] = await once(relay.stdout, "data");
  port = Number(String(line).trim().split(" ").at(-1));
  assert(port > 0 && port !== 18761);
}
function connect() {
  const p = start("mcp.ts");
  const calls = new Map();
  createInterface({ input: p.stdout }).on("line", (line) => {
    const { id, result } = JSON.parse(line);
    const data = JSON.parse(result.content[0].text);
    if (result.content[1]) data.image = result.content[1];
    calls.get(id)(data);
    calls.delete(id);
  });
  const call = (name, args = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      calls.set(id, resolve);
      p.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/call",
          id,
          params: { name, arguments: args },
        }) + "\n",
      );
    });
  call.end = () => p.stdin.end();
  return call;
}
const wait = async (f, ms = 5500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await f();
    if (v) return v;
    await Bun.sleep(70);
  }
  throw Error("Timeout: " + f.toString());
};
try {
  await restart();
  for (const file of ["extension/manifest.json", "extension/worker.js"])
    patch(file, "18761", String(port));
  const ext = join(dir, "extension");
  ctx = await chromium.launchPersistentContext(join(home, "profile"), {
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
    locale: "fr-FR",
    viewport: { width: 390, height: 900 },
    args: ["--disable-extensions-except=" + ext, "--load-extension=" + ext],
  });
  ctx.setDefaultTimeout(4500);
  ctx.on("console", (m) => {
    if (m.type() === "error") console.error(m.text().slice(0, 200));
  });
  const worker = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  const personal = ctx.pages()[0],
    popup = await ctx.newPage();
  const popupUrl = "chrome-extension://" + new URL(worker.url()).host + "/popup.html";
  await personal.goto(origin + "/personal");
  await popup.goto(popupUrl);
  const send = (o) => popup.evaluate((x) => chrome.runtime.sendMessage(x), o);
  const state = () => send({ action: "state" });
  const al = connect(),
    bo = connect();
  const capture = async (name) => {
    for (const theme of ["dark", "light"]) {
      await popup.emulateMedia({ colorScheme: theme });
      await popup.locator("body").screenshot({ path: join(captures, name + "-" + theme + ".png") });
    }
  };
  await popup.locator("#primary").waitFor();
  await capture("pair");
  await popup.locator("#primary").click();
  const browser = await wait(async () => (await al("browser_list"))[0]?.browser);
  const a = { browser, task: "Commande de test" },
    b = { browser, task: "Vérification des formulaires" };
  const open = (call, t, path = "") => call("browser_open", { ...t, url: origin + path });
  const [first, second] = await Promise.all([open(al, a), open(bo, b, "/secrets")]);
  console.log("open", first, second);
  assert(first.tab && second.tab);
  a.tab = first.tab;
  b.tab = second.tab;
  const getTab = (id) => popup.evaluate((id) => chrome.tabs.get(id), id);
  assert.equal((await getTab(a.tab)).active, false);
  assert.equal((await getTab(a.tab)).groupId, -1);
  assert.equal((await getTab(b.tab)).groupId, -1);
  assert.deepEqual(
    (await al("browser_list"))[0].tasks.map((t) => t.task),
    [a.task],
  );
  const run = (call, t, ...steps) => call("browser_run", { ...t, steps });
  const step = async (action, args = {}, t = a, call = al) => {
    const r = await run(call, t, { action, ...args });
    return r.error || r.image || r.results[0];
  };
  const perId = await popup.evaluate(
    async (url) => (await chrome.tabs.query({ url }))[0].id,
    personal.url(),
  );
  for (const tab of [b.tab, perId])
    assert.match(await step("snapshot", {}, { ...a, tab }), /approved/);
  await popup.locator("article").nth(1).waitFor();
  await capture("popup");
  const snap = await step("snapshot");
  console.log("snapshot", snap.items?.map((i) => i.label) || snap);
  const ref = (name) => ({ ref: snap.items.find((i) => i.label === name).ref });
  assert.match(snap.text, /Useful frame text/);
  assert.equal((await step("click", ref("Retrait sur place"))).checked, "true");
  assert.match(await step("click", ref("Retrait sur place")), /Stale/);
  for (const [path, safe] of [
    ["/blank", true],
    ["/blank-secret", false],
  ]) {
    const t = { browser, task: "Cadres " + path };
    t.tab = (await open(al, t, path)).tab;
    const shot = await step("screenshot", {}, t);
    if (safe) assert.equal(shot.mimeType, "image/jpeg");
    else assert.match(shot, /Sensitive/);
    await al("browser_close", { browser, task: t.task });
  }
  for (const [name, text] of [
    ["Ville", "Douala"],
    ["Site", "https://example.com"],
    ["Note", "Test"],
    ["Mode", "Express"],
  ])
    assert.deepEqual(await step("fill", { ...ref(name), text }), { filled: true });
  assert.deepEqual(await step("fill", { ...ref("Mobile"), text: "677123405" }), {
    filled: true,
    reformatted: "6 77 12 34 05",
  });
  assert.match(await step("fill", { ...ref("Mobile"), text: "a12" }), /now contains: "12"/);
  assert.match(
    (await run(al, a, { action: "inspect", ...ref("Mode") }, { action: "click", ref: crypto.randomUUID() })).error,
    /^Step 2 \(click\): Stale.*Earlier steps took effect/,
  );
  assert.deepEqual(await step("select", { ...ref("Mode"), text: "Standard" }), { filled: true });
  assert.equal((await step("click", ref("Options"))).expanded, true);
  assert.equal((await step("click", ref("Clavier"))).expanded, true);
  for (const name of ["Tester", "Choix 0", "Frame control"])
    assert.deepEqual(await step("click", ref(name)), { clicked: true });
  assert.deepEqual(await step("click", ref("Commune")), {
    clicked: true,
    focused: true,
    expanded: false,
  });
  assert.match(await step("fill", { ...ref("Remise"), text: "35" }), /Range 0 to 50\. Click it by ref/);
  for (const direction of ["down", "up"])
    assert.deepEqual(await step("scroll", { direction, ...ref("Choix 0") }), {
      scrolled: true,
      container: true,
    });
  assert.match(await step("scroll", { direction: "down", ...ref("Mode") }), /not in a scrollable list/);
  assert.equal((await step("scroll", { direction: "down" })).container, true);
  const tab = ctx.pages().find((p) => p.url() === origin + "/");
  assert.equal(await tab.locator("[aria-haspopup]").getAttribute("data-n"), "1");
  assert.equal(await tab.frameLocator("iframe").locator("button").textContent(), "123");
  assert.equal(await tab.locator("li").first().getAttribute("aria-selected"), "true");
  assert.match(await step("click", ref("Buy now")), /confirm:true/);
  assert.match(await step("click", { x: 1, y: 1 }), /screenshot/);
  const image = await step("screenshot");
  assert.equal(image.mimeType, "image/jpeg");
  const box = await tab.locator("#pay").boundingBox();
  const point = { x: Math.round(box.x + 4), y: Math.round(box.y + 4) };
  assert.match(await step("click", point), /confirm:true/);
  assert.deepEqual(await step("click", { ...point, confirm: true }), { clicked: true });
  assert.equal(await tab.locator("#pay").textContent(), "Done");
  const upload = join(home, ".browser-companion", "uploads");
  fs.writeFileSync(join(upload, "demo.txt"), "Test");
  assert.deepEqual(await step("upload", { ...ref("Document"), path: "demo.txt" }), {
    uploaded: true,
    size: 4,
  });
  assert.equal(await tab.locator("[type=file]").evaluate((el) => el.files[0].size), 4);
  assert.deepEqual(await step("click", ref("Ville")), { clicked: true });
  assert.deepEqual(await step("key", { key: "Ctrl+A" }), { sent: true });
  assert.deepEqual(await step("type", { text: "Paris" }), { sent: true });
  assert.equal(await tab.locator("[aria-label=Ville]").inputValue(), "Paris");
  assert.deepEqual(await step("hover", ref("Ville")), { hovered: true });
  assert.deepEqual(await step("doubleClick", ref("Ville")), { clicked: true });
  assert.deepEqual(await step("rightClick", ref("Ville")), { clicked: true });
  assert.equal(await tab.locator("[aria-label=Ville]").getAttribute("data-right"), "true");
  assert.deepEqual(await step("drag", { x: 12, y: 55, toX: 18, toY: 65 }), { clicked: true });
  assert.deepEqual(await step("wait", { text: "Useful frame text" }), { found: true });
  assert.equal((await step("inspect", ref("Ville"))).tag, "input");
  assert.equal((await step("diagnostics")).ready, "complete");
  const secrets = await step("snapshot", {}, b, bo);
  assert.doesNotMatch(JSON.stringify(secrets), /fixture-value|999999|123456|secret/);
  const privateFields = secrets.items.filter((i) => i.type === "sensitive");
  assert.equal(privateFields.length, 4);
  for (const { ref } of privateFields)
    assert.match(await step("fill", { ref, text: "demo" }, b, bo), /Sensitive/);
  assert.match(await step("screenshot", {}, b, bo), /Sensitive/);
  const protectedPage = ctx.pages().find((p) => p.url() === origin + "/secrets");
  await protectedPage
    .locator("input")
    .first()
    .evaluate((el) => el.focus());
  assert.match(await step("type", { text: "demo" }, b, bo), /Sensitive/);
  assert.match(await step("key", { key: "Backspace" }, b, bo), /Sensitive/);
  assert.match(
    await step("click", { ref: secrets.items.find((i) => i.label === "Supprimer").ref }, b, bo),
    /confirm:true/,
  );
  console.log(
    "PASS background, parallel ownership, snapshots, shadow DOM, frames, selects, sensitive fields, confirm, upload",
  );
  for (const theme of ["dark", "light"]) {
    await tab.emulateMedia({ colorScheme: theme });
    await tab.screenshot({ path: join(captures, "banner-" + theme + ".png") });
  }
  await step("click", ref("Open child"));
  await wait(async () => (await al("browser_list"))[0].tasks[0].tabs.length === 2);
  const waiting = run(
    al,
    a,
    { action: "wait", ms: 9000 },
    { action: "fill", ...ref("Ville"), text: "Must not run" },
  ).then((r) => r.error);
  await Bun.sleep(150);
  assert.match(await step("snapshot"), /busy/);
  await popup.locator("#primary").click();
  assert.match(await waiting, /Paused|Stopped/);
  await wait(async () => (await getTab(a.tab)).groupId === -1);
  assert((await al("browser_list"))[0].paused);
  assert.equal(await tab.locator("[aria-label=Ville]").inputValue(), "Paris");
  await capture("paused");
  console.log("PASS child group, lock, pause during action");
  relay.kill();
  await once(relay, "exit");
  let greeting,
    spoofed = false;
  impostor = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req, s) {
      if (!s.upgrade(req)) return new Response(null, { status: 403 });
    },
    websocket: {
      message(ws, body) {
        const m = JSON.parse(body);
        if (m.type === "hello") {
          greeting = m;
          ws.send(
            JSON.stringify({ type: "challenge", challenge: "a".repeat(64), mac: "a".repeat(44) }),
          );
          ws.send(JSON.stringify({ type: "open", task: "Fake", url: origin, group: "fake" }));
        } else spoofed = true;
      },
    },
  });
  await wait(() => greeting);
  assert(!("secret" in greeting));
  await Bun.sleep(200);
  assert(!spoofed);
  assert(!(await state()).connected);
  assert.equal((await state()).tasks.length, 0);
  impostor.stop(true);
  await restart();
  await wait(async () => (await al("browser_list"))[0]?.connected);
  assert.equal((await al("browser_list"))[0].browser, browser);
  assert((await al("browser_list"))[0].paused);
  const sw = await ctx.newCDPSession(popup);
  const versions = [];
  sw.on("ServiceWorker.workerVersionUpdated", (e) => versions.push(...e.versions));
  await sw.send("ServiceWorker.enable");
  const version = await wait(() =>
    versions.find((v) => v.scriptURL === worker.url() && v.runningStatus === "running"),
  );
  await sw.send("ServiceWorker.stopWorker", { versionId: version.versionId });
  await wait(() =>
    versions.find((v) => v.versionId === version.versionId && v.runningStatus === "stopped"),
  );
  await popup.reload();
  await wait(async () => (await al("browser_list"))[0]?.connected);
  assert.equal((await state()).browserId, browser);
  assert((await state()).paused);
  await popup.locator("#primary").click();
  await wait(async () => !(await al("browser_list"))[0].paused);
  console.log(
    "PASS fake relay refused without disclosing secret, relay and worker restart, persistent pause and identity",
  );
  const t = { browser, task: "Accès ponctuel" };
  await al("browser_request", { ...t, url: personal.url() });
  await popup.locator(".share").waitFor();
  assert(await popup.locator(".share").isDisabled());
  await capture("request");
  await personal.bringToFront();
  const group = (await state()).tasks[0].group;
  assert((await send({ action: "share", group, tab: a.tab })).error);
  assert(!(await send({ action: "share", group, tab: perId })).error);
  await wait(async () => (await al("browser_list"))[0].tasks[0]?.tabs[0] === perId);
  al.end();
  await wait(async () => (await getTab(perId)).groupId === -1);
  assert(!personal.isClosed());
  await wait(async () => !(await state()).tasks.length);
  const resumed = await open(bo, t, "/personal");
  assert.equal(resumed.tab, perId);
  assert((await bo("browser_close", t)).closed);
  assert.equal((await getTab(perId)).groupId, -1);
  assert(!personal.isClosed());
  const bad = await open(bo, t, "/redirect");
  assert(bad.error);
  assert.equal(privateHits, 0);
  const cross = await open(bo, t, "/outside");
  const remote = { ...t, tab: cross.tab };
  const frameSnap = await step("snapshot", {}, remote, bo);
  assert.match(frameSnap.text, /Useful frame text/);
  const control = frameSnap.items.find((i) => i.label === "Frame control");
  assert.deepEqual(await step("click", { ref: control.ref }, remote, bo), { clicked: true });
  assert((await bo("browser_close", t)).closed);
  const last = await open(bo, t, "/child");
  assert(last.tab, JSON.stringify(last));
  const extra = { ...t, tab: last.tab };
  for (const s of [
    { action: "navigate", url: origin + "/form" },
    { action: "back" },
    { action: "reload" },
  ]) {
    const nav = await run(bo, extra, s);
    assert.deepEqual(nav.results, [{ origin }]);
  }
  assert.equal((await getTab(last.tab)).url, origin + "/child");
  console.log("PASS cross-site frame click, navigate, back, reload");
  assert((await bo("browser_close", t)).closed);
  const stopped = await open(bo, t, "/child");
  assert(stopped.tab);
  const child = ctx.pages().at(-1);
  assert.equal(child.url(), origin + "/child");

  await child.bringToFront();
  const stoppedRun = step("wait", { ms: 9000 }, { ...t, tab: stopped.tab }, bo);
  await Bun.sleep(200);
  await child.mouse.click(282, 24);
  assert.match(await stoppedRun, /Stopped/);
  await wait(async () => (await getTab(stopped.tab)).groupId === -1);
  assert(!personal.isClosed());
  assert.doesNotMatch(
    JSON.stringify(await popup.evaluate(() => chrome.storage.local.get("log"))),
    /Douala|demo.txt/,
  );
  await popup.bringToFront();
  await popup.locator("#revoke").click();
  await wait(async () => !(await bo("browser_list")).length);
  console.log(
    "PASS exact grant, orphan cleanup, private redirect blocked before request, close, log, revoke",
  );
} finally {
  await ctx?.close();
  for (const p of children) if (p.exitCode === null && !p.killed) p.kill();
  impostor?.stop(true);
  server.stop(true);
  blocked.stop(true);
  fs.rmSync(home, { recursive: true, force: true });
}
