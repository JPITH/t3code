import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { validate } from "./protocol";

test("the executor accepts only bounded, ordered browser operations", () => {
  expect(() => validate([{ action: "eval" }])).toThrow();
  expect(() => validate([{ action: "snapshot", code: "test" }])).toThrow();
  expect(() => validate([{ action: "screenshot" }, { action: "click" }])).toThrow();
  expect(() => validate(Array(9).fill({ action: "snapshot" }))).toThrow();
  expect(() =>
    validate([
      { action: "fill", ref: crypto.randomUUID(), text: "example" },
      { action: "snapshot" },
    ]),
  ).not.toThrow();
});

test("two MCP sessions cannot use the same grant, even after release", async () => {
  const home = mkdtempSync(join(tmpdir(), "companion-"));
  const start = (file: string) =>
    spawn(process.execPath, [file], {
      cwd: import.meta.dir,
      env: { ...process.env, HOME: home, COMPANION_PORT: "0" },
    });
  const relay = start("relay.ts");
  const children = [relay];
  let browser: WebSocket | undefined;
  try {
    const [line] = await once(relay.stdout, "data");
    const port = Number(String(line).trim().split(" ").at(-1));
    expect(port).toBeGreaterThan(0);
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
    browser = new WebSocket("ws://127.0.0.1:" + port + "/browser", {
      headers: { Origin: "chrome-extension://" + "a".repeat(32) },
    });
    const message = () =>
      new Promise<any>((resolve) =>
        browser!.addEventListener("message", (e) => resolve(JSON.parse(String(e.data))), {
          once: true,
        }),
      );
    await once(browser, "open");
    const ready = message();
    browser.send(JSON.stringify({ type: "hello", name: "Chrome" }));
    const args = { browser: (await ready).id };
    const requested = message();
    const { group } = await alice("browser_request", args);
    expect((await requested).label).toBe(group);
    const batch = { ...args, steps: [{ action: "snapshot" }] };
    expect((await alice("browser_run", batch)).error).toBeDefined();
    browser.send(JSON.stringify({ type: "approved", label: group }));
    const request = message();
    const run = alice("browser_run", batch);
    const { id } = await request;
    expect((await bob("browser_run", batch)).error).toBeDefined();
    expect((await bob("browser_release", args)).error).toBeDefined();
    browser.send(JSON.stringify({ type: "result", id, label: group, results: [] }));
    expect(await run).toEqual({ results: [] });
    await alice("browser_release", args);
    expect((await alice("browser_run", batch)).error).toBeDefined();
  } finally {
    browser?.close();
    for (const proc of children) proc.kill();
    rmSync(home, { recursive: true, force: true });
  }
});
