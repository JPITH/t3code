import { beforeEach, expect, test } from "bun:test";

// A minimal download manager. The end-to-end behavior is covered by verify-files.mjs.
type Item = Record<string, unknown> & { id: number };
let items: Item[], removed: number[], sent: { type: string; name?: string }[], stored: unknown;
let onChanged: (delta: { id: number }) => void;
let onCreated: (item: { id: number }) => void;
const start = (...added: Item[]) => {
  items.push(...added);
  added.forEach(onCreated);
};
const match = (query: { id?: number }) =>
  items.filter((i) => query.id === undefined || i.id === query.id);
Object.assign(globalThis, {
  chrome: {
    storage: {
      session: {
        get: async () => ({ jobs: stored }),
        set: async () => {},
        remove: async () => (stored = undefined),
      },
    },
    downloads: {
      search: async (query: object) => match(query),
      cancel: async () => {},
      erase: async () => {},
      removeFile: async (id: number) => void removed.push(id),
      onCreated: { addListener: (f: typeof onCreated) => (onCreated = f) },
      onChanged: { addListener: (f: typeof onChanged) => (onChanged = f) },
    },
  },
});
const t = await import("./extension/transfers.js");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const url = "https://example.com/export";
const item = (id: number): Item => ({
  id,
  url,
  finalUrl: url,
  filename: "/tmp/file" + id,
  fileSize: 3,
  state: "complete",
  exists: true,
  danger: "safe",
});
globalThis.fetch = (async () => new Response("abc")) as unknown as typeof fetch;
t.setup({
  online: () => true,
  changed: () => {},
  initialized: async () => {},
  send: async (message: { type: string; id: string; last?: boolean }) => {
    sent.push(message);
    const reply = message.last ? { offset: 3, path: "/server/file" } : { offset: 0 };
    queueMicrotask(() => t.receive({ id: message.id, ...reply }));
  },
});
beforeEach(() => {
  t.clear();
  items = [];
  removed = [];
  sent = [];
  stored = undefined;
});
const options = { group: "g", keep: false, allowed: async () => true };

test("an agent's download never takes the user's own copy of the same address", async () => {
  start(item(1));
  await wait(400);
  const adopted = t.adopt(url, options);
  await wait(150);
  start(item(2));
  await adopted;
  await t.idle("g", 1000);
  expect(removed).toEqual([2]);
  // Two at the same moment cannot be told apart. Neither is sent nor deleted.
  sent = [];
  items = [];
  start(item(3), item(4));
  await t.adopt(url, options);
  expect(sent).toEqual([]);
  expect(removed).toEqual([2]);
  expect(t.list().at(-1)?.error).toMatch(/by hand/);
});
test("nothing leaves before the address check, even if the download completes meanwhile", async () => {
  start(item(5));
  let answer = (_: boolean) => {};
  const adopted = t.adopt(url, {
    ...options,
    allowed: () => new Promise<boolean>((resolve) => (answer = resolve)),
  });
  await wait(400);
  onChanged({ id: 5 });
  await wait(20);
  expect(sent).toEqual([]);
  answer(false);
  await adopted;
  expect(sent).toEqual([]);
  expect(removed).toEqual([]);
});
test("a double click makes one transfer, and revoking stops one being identified or read", async () => {
  start(item(7));
  await Promise.all([t.adopt(url, options), t.adopt(url, options)]);
  await t.idle("g", 1000);
  expect(removed).toEqual([7]);
  sent = [];
  items = [];
  start(item(8));
  const adopted = t.adopt(url, options);
  await wait(100);
  t.clear();
  await adopted;
  expect(t.list()).toEqual([]);
  start(item(9));
  const reading = Promise.withResolvers<Response>();
  const { fetch } = globalThis;
  globalThis.fetch = (() => reading.promise) as unknown as typeof fetch;
  await t.sendDownload(9);
  await wait(20);
  t.clear();
  reading.resolve(new Response("abc"));
  globalThis.fetch = fetch;
  await wait(50);
  expect(sent).toEqual([]);
  expect(removed).toEqual([7]);
});
test("a job restored without a download ID, or revoked, sends nothing", async () => {
  items = [item(6)];
  stored = [
    { id: "a", state: "download", remove: true, tries: 0 },
    { id: "b", state: "checking", download: 6, remove: true, tries: 0 },
  ];
  await t.restore();
  await t.pump();
  expect(t.list().map((j) => j.state)).toEqual(["error", "error"]);
  stored = [{ id: "c", state: "queued", download: 6, remove: true, tries: 0 }];
  await t.restore();
  t.clear();
  await t.pump();
  expect(sent).toEqual([]);
  expect(removed).toEqual([]);
});
test("local paths become exact file addresses", () => {
  for (const [path, expected] of [
    ["C:\\Users\\J P\\a#1 100%.pdf", "file:///C:/Users/J%20P/a%231%20100%25.pdf"],
    ["\\\\nas\\share\\é.zip", "file://nas/share/%C3%A9.zip"],
    ["/home/a/b\\c?.txt", "file:///home/a/b%5Cc%3F.txt"],
  ] as const)
    expect(t.fileURL(path)).toBe(expected);
});
