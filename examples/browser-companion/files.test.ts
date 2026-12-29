import { afterAll, expect, mock, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "companion-files-"));
mock.module("./paths", () => ({ directory: home, socketPath: join(home, "agent.sock") }));
const files = await import("./files");
if (!files.downloads.startsWith(home)) throw Error("Refusing to test in the real home directory");
afterAll(() => rmSync(home, { recursive: true, force: true }));
const id = () => crypto.randomUUID();
const data = (text: string) => Buffer.from(text).toString("base64");
const put = (name: unknown, text = "abc") => {
  const key = id();
  expect(files.begin("a", key, { name, size: Buffer.byteLength(text) })).toEqual({ offset: 0 });
  return files.append("a", key, { offset: 0, data: data(text), last: true });
};
files.prepare();

test("names from websites stay inside the folder, visible and unique", () => {
  for (const [raw, expected] of [
    ["../../.ssh/authorized_keys", "authorized_keys"],
    ["C:\\Users\\x\\évil.exe", "évil.exe"],
    [".bashrc", "bashrc"],
    ["--help", "help"],
    ["a\u202Egpj.exe", "a_gpj.exe"],
    ["a\nb.txt", "a_b.txt"],
    ["..", "file"],
    ["", "file (2)"],
    ["été (1).tar.gz", "été (1).tar.gz"],
  ])
    expect(put(raw).path).toBe(join(files.downloads, expected));
  expect(put("été (1).tar.gz").path).toBe(join(files.downloads, "été (1).tar (2).gz"));
  const long = put("é".repeat(400) + ".pdf").path!;
  expect(long.endsWith(".pdf") && existsSync(long)).toBe(true);
});
test("a transfer keeps its order, size and owner", () => {
  const key = id();
  expect(files.begin("a", key, { name: "x", size: files.maxFile + 1 }).error).toBeDefined();
  expect(files.begin("a", "../x", { name: "x", size: 1 }).error).toBeDefined();
  expect(files.begin("a", key, { name: "x", size: 6 })).toEqual({ offset: 0 });
  expect(files.begin("b", key, { name: "x", size: 6 }).error).toBeDefined();
  expect(files.append("b", key, { offset: 0, data: data("abc") }).error).toBeDefined();
  expect(files.append("a", key, { offset: 0, data: data("abc") })).toEqual({ offset: 3 });
  // Lost connection: the partial file disappears and the same transfer can start again.
  files.interrupt("a");
  expect(readdirSync(files.downloads).some((name) => name.startsWith("."))).toBe(false);
  expect(files.begin("a", key, { name: "x", size: 6 })).toEqual({ offset: 0 });
  expect(files.append("a", key, { offset: 0, data: data("abcdef"), last: true }).path).toBeDefined();
  // A sparse file reaches the folder ceiling without using the disk.
  const filler = join(files.downloads, "filler.bin");
  writeFileSync(filler, "");
  truncateSync(filler, 10 * 1024 ** 3);
  expect(files.begin("a", id(), { name: "z", size: 1 }).error).toMatch(/full/);
  // Two transfers cannot both claim the last free space.
  truncateSync(filler, 10 * 1024 ** 3 - files.maxFile - 5000);
  const claim = id();
  expect(files.begin("a", claim, { name: "z", size: files.maxFile }).offset).toBe(0);
  expect(files.begin("b", id(), { name: "z", size: files.maxFile }).error).toMatch(/full/);
  files.interrupt("a");
  rmSync(filler);
  // A repeated start after a lost acknowledgement returns the stored file.
  expect(files.begin("a", key, { name: "x", size: 6 }).path).toBe(join(files.downloads, "x"));
  // If that file is gone or replaced, the browser must send it again before deleting its copy.
  writeFileSync(join(files.downloads, "x2"), "abcdef");
  renameSync(join(files.downloads, "x2"), join(files.downloads, "x"));
  expect(files.begin("a", key, { name: "x", size: 6 })).toEqual({ offset: 0 });
  files.interrupt("a");
  for (const chunk of [
    { offset: 1, data: data("abc") },
    { offset: 0, data: data("abcd") },
    { offset: 0, data: data("ab"), last: true },
  ]) {
    const other = id();
    files.begin("a", other, { name: "y", size: 3 });
    expect(files.append("a", other, chunk).error).toBeDefined();
  }
  expect(existsSync(join(files.downloads, "y"))).toBe(false);
  expect(put("empty.txt", "").path).toBeDefined();
});
test("only files older than a week are deleted, never links or folders", () => {
  const old = put("old.txt").path!,
    recent = put("recent.txt").path!;
  const kept = join(home, "kept.txt");
  writeFileSync(kept, "keep");
  symlinkSync(kept, join(files.downloads, "link.txt"));
  const past = Date.now() / 1000 - 8 * 86400;
  utimesSync(old, past, past);
  utimesSync(kept, past, past);
  files.clean();
  expect([old, recent, kept].map((path) => existsSync(path))).toEqual([false, true, true]);
  expect(files.list().files.some((f) => f.path.endsWith("link.txt"))).toBe(false);
});
test("uploads accept any format, never a path, a link or a hidden file", () => {
  writeFileSync(join(files.uploads, "app é.apk"), "x");
  expect(files.staged("app é.apk").size).toBe(1);
  symlinkSync(join(home, "kept.txt"), join(files.uploads, "link.txt"));
  writeFileSync(join(files.uploads, ".env"), "x");
  writeFileSync(join(files.uploads, "huge.zip"), "");
  truncateSync(join(files.uploads, "huge.zip"), files.maxFile + 1);
  for (const name of ["../kept.txt", "link.txt", ".env", "huge.zip", "a/b", "missing"])
    expect(() => files.staged(name)).toThrow();
});
