import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

function checkedPath(path: string) {
  if (!path || path.includes("\0") || path.split(/[\\/]/).includes("..") ||
    (process.platform === "win32" && (/^[\\/]{2}/.test(path) || path.replace(/^[a-z]:[\\/]/i, "").includes(":")
      || path.split(/[\\/]/).some(part => part !== "." && /[. ]$/.test(part))))) {
    throw new Error("Invalid path or traversal");
  }
  return resolve(path);
}

function directory(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe directory or junction");
  return stat;
}

// Recheck synchronously so the last identity check and CLI dispatch share a continuation.
export function pinDirectory(path: string) {
  const root = checkedPath(path);
  const chain = [root];
  while (dirname(chain[0]) !== chain[0]) chain.unshift(dirname(chain[0]));
  const pins = chain.map(directory);
  const canonical = realpathSync.native(root);
  function verify() {
    chain.forEach((dir, i) => {
      const current = directory(dir);
      if (current.dev !== pins[i].dev || current.ino !== pins[i].ino) throw new Error("Directory identity changed");
    });
    if (realpathSync.native(root) !== canonical) throw new Error("Directory redirected");
  }
  return { verify, canonical };
}

export async function readCheckedFile(path: string, allowedRoot?: string) {
  const target = checkedPath(path);
  const root = allowedRoot === undefined ? undefined : pinDirectory(allowedRoot);
  const parent = pinDirectory(dirname(target));
  if (root) {
    const suffix = relative(root.canonical, parent.canonical);
    if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(".." + sep)) throw new Error("Outside allowed root");
  }
  const before = await lstat(target, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) throw new Error("Unsafe file or link");
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = await file.stat({ bigint: true });
    root?.verify();
    parent.verify();
    if (!actual.isFile() || actual.nlink !== 1n || actual.dev !== before.dev || actual.ino !== before.ino
      || actual.size !== before.size || actual.size > 64n * 1024n * 1024n) throw new Error("Unsafe or changed file");
    const bytes = Buffer.alloc(Number(actual.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error("Short file");
      offset += bytesRead;
    }
    return bytes;
  } finally { await file.close(); }
}
