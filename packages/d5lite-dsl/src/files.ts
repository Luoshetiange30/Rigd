import { type BigIntStats, constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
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

export type FileIdentity = Pick<BigIntStats, "dev" | "ino">;
export type DirectoryPin = ReturnType<typeof pinDirectory>;

export class InconsistentReadError extends Error {
  readonly code = "ERR_INCONSISTENT_READ";
}

function matches(stat: BigIntStats, expected: FileIdentity) {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n &&
    stat.dev === expected.dev && stat.ino === expected.ino;
}

export function verifyIdentity(path: string, pin: DirectoryPin, expected: FileIdentity) {
  pin.verify();
  if (!matches(lstatSync(path, { bigint: true }), expected)) throw new Error("Unsafe or replaced file");
}

// Never delete a replacement at a path we previously owned.
export async function removeOwned(path: string, pin: DirectoryPin, expected: FileIdentity) {
  try {
    pin.verify();
    if (matches(lstatSync(path, { bigint: true }), expected)) await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function readCheckedFile(path: string, allowedRoot?: string | readonly string[], maxBytes?: number) {
  return (await readChecked(path, allowedRoot, maxBytes)).bytes;
}

export async function readChecked(path: string, allowedRoot?: string | readonly string[], maxBytes = 64 * 1024 * 1024) {
  const target = checkedPath(path);
  const parent = pinDirectory(dirname(target));
  const roots = typeof allowedRoot === "string" ? [allowedRoot] : allowedRoot;
  let root: ReturnType<typeof pinDirectory> | undefined;
  if (roots) {
    for (const candidate of roots) {
      const pin = pinDirectory(candidate);
      const suffix = relative(pin.canonical, parent.canonical);
      if (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(".." + sep)) {
        root = pin;
        break;
      }
    }
    if (!root) throw new Error("Outside allowed root");
  }
  function verifyPins() {
    root?.verify();
    parent.verify();
  }
  verifyPins();
  const before = await lstat(target, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n) throw new Error("Unsafe file or link");
  verifyPins();
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    verifyPins();
    const actual = await file.stat({ bigint: true });
    verifyPins();
    if (!matches(actual, before) || actual.size > maxBytes) throw new Error("Unsafe or changed file");
    if (actual.size !== before.size) throw new InconsistentReadError("File size changed during open");
    const bytes = Buffer.alloc(Number(actual.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new InconsistentReadError("Short file");
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    verifyPins();
    if (!matches(after, before)) throw new Error("Unsafe or changed file");
    if (after.size !== actual.size || after.mtimeNs !== actual.mtimeNs || after.ctimeNs !== actual.ctimeNs) {
      throw new InconsistentReadError("File changed during read");
    }
    verifyIdentity(target, parent, actual);
    return { bytes, identity: { dev: actual.dev, ino: actual.ino } };
  } finally { await file.close(); }
}
