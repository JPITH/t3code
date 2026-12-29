// Files received from an authorized browser, and staged files read for a site. Nothing here is ever opened or run.
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { directory } from "./paths";

export const maxFile = 500 * 1024 * 1024;
export const keptDays = 7;
const reserve = 5 * 1024 ** 3;
// A page can start downloads by itself, so the folder has its own ceiling.
const quota = 10 * 1024 ** 3;
export const uploads = join(directory, "uploads");
export const downloads = join(directory, "downloads");

type Transfer = {
  browser: string;
  fd?: number;
  part: string;
  name: string;
  size: number;
  offset: number;
  task?: string;
  source?: string;
  path?: string;
  ino?: number;
  error?: string;
};
const transfers = new Map<string, Transfer>();
type Reply = { offset?: number; path?: string; error?: string };

export function prepare() {
  for (const dir of [uploads, downloads]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error("Unsafe browser companion file directory");
    chmodSync(dir, 0o700);
  }
  // A partial file cannot be resumed after a restart.
  for (const name of readdirSync(downloads))
    if (/^\.[a-f0-9-]{36}\.part$/.test(name)) unlinkSync(join(downloads, name));
  clean();
  setInterval(clean, 6 * 3600 * 1000).unref();
}
export function clean(now = Date.now()) {
  for (const name of readdirSync(downloads)) {
    const path = join(downloads, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!name.startsWith(".") && stat?.isFile() && now - stat.mtimeMs > keptDays * 86400000)
      unlinkSync(path);
  }
  for (const [id, t] of transfers) if (t.path && !lstatSync(t.path, { throwIfNoEntry: false })) transfers.delete(id);
}
// The name comes from a website. Keep one readable component without hidden or control characters.
export function safeName(raw: unknown) {
  const name = String(raw)
    .normalize("NFC")
    .split(/[\\/]/)
    .at(-1)!
    .replace(/[\p{Cc}\p{Cf}\p{Cs}<>:"|?*]/gu, "_")
    .replace(/^[.\s-]+/, "")
    .trim();
  const [, stem, extension] = /^(.*?)(\.[^.\s]{1,12})?$/su.exec(name)!;
  let short = stem || "file";
  while (Buffer.byteLength(short) > 160) short = [...short].slice(0, -1).join("");
  return { stem: short, extension: extension ?? "" };
}
function abandon(t: Transfer, error: string) {
  if (t.fd !== undefined) {
    closeSync(t.fd);
    unlinkSync(t.part);
  }
  t.fd = undefined;
  t.error = error;
  return { error };
}
export function interrupt(browser: string) {
  for (const t of transfers.values())
    if (t.browser === browser && t.fd !== undefined) abandon(t, "Connection lost");
}
export function begin(
  browser: string,
  id: unknown,
  file: { name?: unknown; size?: unknown; source?: unknown },
  task?: string,
): Reply {
  const { size, source } = file;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return { error: "Invalid transfer" };
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > maxFile)
    return { error: "File larger than 500 MB" };
  const previous = transfers.get(id);
  if (previous && previous.browser !== browser) return { error: "Invalid transfer" };
  if (previous?.path) {
    // The browser may delete its copy on this answer. Confirm only the exact file still stored.
    const stat = lstatSync(previous.path, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.ino === previous.ino && stat.size === previous.size && previous.size === size)
      return { offset: previous.size, path: previous.path };
    transfers.delete(id);
  } else if (previous) abandon(previous, "Restarted");
  if ([...transfers.values()].filter((t) => t.fd !== undefined).length >= 8)
    return { error: "Too many transfers" };
  // Bytes promised to transfers in progress count as used.
  const promised = [...transfers.values()].reduce(
    (sum, t) => sum + (t.fd === undefined ? 0 : t.size - t.offset),
    size,
  );
  const disk = statfsSync(downloads);
  if (disk.bavail * disk.bsize - promised < reserve) return { error: "Server disk almost full" };
  const stored = readdirSync(downloads)
    .map((name) => lstatSync(join(downloads, name), { throwIfNoEntry: false })?.size ?? 0)
    .reduce((sum, bytes) => sum + bytes, 0);
  if (stored + promised > quota) return { error: "Received files folder full (10 GB)" };
  const { stem, extension } = safeName(file.name);
  const part = join(downloads, "." + id + ".part");
  const fd = openSync(part, "wx", 0o600);
  transfers.set(id, {
    browser,
    fd,
    part,
    name: stem + extension,
    size,
    offset: 0,
    task,
    source: typeof source === "string" ? source.slice(0, 2048) : undefined,
  });
  for (const [old, t] of transfers) if (transfers.size > 200 && t.fd === undefined) transfers.delete(old);
  return { offset: 0 };
}
export function append(
  browser: string,
  id: string,
  chunk: { offset?: unknown; data?: unknown; last?: unknown },
): Reply {
  const t = transfers.get(id);
  if (!t || t.browser !== browser || t.fd === undefined) return { error: "Unknown transfer" };
  try {
    const bytes = Buffer.from(String(chunk.data), "base64");
    if (chunk.offset !== t.offset || t.offset + bytes.length > t.size) throw Error("File changed");
    for (let done = 0; done < bytes.length; ) done += writeSync(t.fd, bytes, done);
    t.offset += bytes.length;
    if (!chunk.last) return { offset: t.offset };
    if (t.offset !== t.size) throw Error("Incomplete file");
    fsyncSync(t.fd);
    t.ino = fstatSync(t.fd).ino;
    const { stem, extension } = safeName(t.name);
    for (let n = 1; !t.path; n++) {
      const path = join(downloads, stem + (n > 1 ? " (" + n + ")" : "") + extension);
      try {
        // A hard link never replaces an existing file.
        linkSync(t.part, path);
        t.path = path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n > 999) throw error;
      }
    }
    const { fd } = t;
    t.fd = undefined;
    closeSync(fd);
    unlinkSync(t.part);
    return { offset: t.offset, path: t.path };
  } catch (error) {
    return abandon(t, error instanceof Error ? error.message : "Write failed");
  }
}
export function list() {
  const known = new Map([...transfers.values()].filter((t) => t.path).map((t) => [t.path, t]));
  const files = readdirSync(downloads)
    .filter((name) => !name.startsWith("."))
    .map((name) => ({ path: join(downloads, name), stat: lstatSync(join(downloads, name), { throwIfNoEntry: false }) }))
    .filter(({ stat }) => stat?.isFile())
    .sort((a, b) => b.stat!.mtimeMs - a.stat!.mtimeMs)
    .slice(0, 30)
    .map(({ path, stat }) => ({
      path,
      size: stat!.size,
      receivedAt: stat!.mtime.toISOString(),
      task: known.get(path)?.task,
      source: known.get(path)?.source,
    }));
  const others = [...transfers.values()].filter((t) => !t.path);
  return {
    files,
    receiving: others
      .filter((t) => t.fd !== undefined)
      .map((t) => ({ name: t.name, task: t.task, percent: Math.floor((100 * t.offset) / (t.size || 1)) })),
    failed: others
      .filter((t) => t.fd === undefined && t.error !== "Restarted")
      .slice(-10)
      .map((t) => ({ name: t.name, task: t.task, error: t.error })),
    keptDays,
    uploads,
  };
}
export function staged(name: string) {
  if (!/^[^\\/\p{Cc}\p{Cf}]{1,180}$/u.test(name) || name.startsWith("."))
    throw Error("Expected one file name under ~/.browser-companion/uploads");
  let fd: number | undefined;
  try {
    fd = openSync(join(uploads, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFile) throw Error();
    return { fd, size: stat.size, key: [name, stat.ino, stat.size, stat.mtimeMs].join("\n") };
  } catch {
    if (fd !== undefined) closeSync(fd);
    throw Error("Stage a regular file up to 500 MB under ~/.browser-companion/uploads");
  }
}
