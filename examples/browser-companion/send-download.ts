// One-shot command run by the agent on the browser computer. No server or page can invoke it.
import { spawnSync } from "node:child_process";
import { open, lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function readDownload(name: string, root = join(homedir(), "Downloads")) {
  if (
    !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M} ._()'-]{0,180}\.(pdf|jpg|jpeg|png|webp|docx|xlsx|csv|txt)$/iu.test(
      name,
    ) ||
    /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)
  )
    throw Error("Expected one document or image name in Downloads");
  const path = join(root, name);
  if (!(await lstat(root)).isDirectory()) throw Error("Invalid Downloads directory");
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > 8388608n)
    throw Error("Expected a regular file up to 8 MiB");
  const handle = await open(path, "r");
  try {
    const current = await handle.stat({ bigint: true });
    if (
      before.ino !== current.ino ||
      before.dev !== current.dev ||
      current.size !== before.size ||
      current.nlink !== 1n ||
      !current.isFile()
    )
      throw Error("File changed");
    const bytes = Buffer.alloc(Number(current.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error("Incomplete file");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw Error("Usage: bun send-download.ts filename.pdf");
  const target = (await readFile(join(import.meta.dir, "server.txt"), "utf8")).trim();
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target))
    throw Error("Invalid SSH destination");
  const input = await readDownload(process.argv[2]!);
  // No filename, local path or user-controlled command reaches the remote shell.
  const sink =
    'set -eu; umask 077; f=$(mktemp "$HOME/t3-download.XXXXXXXXXX"); cat > "$f"; printf "%s\\n" "$f"';
  const result = spawnSync(
    "ssh",
    [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ForwardAgent=no",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "UserKnownHostsFile=serveur.pub",
      target,
      sink,
    ],
    {
      cwd: import.meta.dir,
      input,
      timeout: 60000,
    },
  );
  if (result.status !== 0) throw Error("Check SSH and the destination before retrying");
  console.log(result.stdout.toString().trim());
}
