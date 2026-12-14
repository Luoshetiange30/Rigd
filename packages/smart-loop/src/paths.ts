import { lstat, realpath } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

export const sensitivePaths = Object.freeze([
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.git\/config|[^/]*\.(?:pem|key)|id_rsa|id_ed25519)(?:\/|$)/i,
  /credentials|secret/i,
]);

export function checkSecrets(path: string, patterns: readonly RegExp[] = sensitivePaths): void {
  const normalized = path.replaceAll("\\", "/");
  if ([normalized, ...normalized.split("/")].some(value =>
    patterns.some(pattern => new RegExp(pattern.source, pattern.flags).test(value)))) {
    throw new Error("Denied sensitive path");
  }
}

export interface DirectoryPin { source: string; path: string; dev: bigint; ino: bigint }

// Synchronous so Docker can verify every source in the same tick as spawn.
export function pinDirectory(source: string): DirectoryPin {
  const info = lstatSync(source, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid directory or symlink");
  return Object.freeze({ source, path: realpathSync.native(source), dev: info.dev, ino: info.ino });
}

export function verifyDirectory(pin: DirectoryPin): void {
  const current = pinDirectory(pin.source);
  if (current.path !== pin.path || current.dev !== pin.dev || current.ino !== pin.ino) {
    throw new Error("Directory identity changed");
  }
}

export function inside(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

export function validatePath(path: string, relativeOnly = false): void {
  if (typeof path !== "string" || !path || path.includes("\0") || path.split(/[\\/]/).includes("..")
    || (win32.isAbsolute(path) && (relativeOnly || !isAbsolute(path)))
    || /^[\\/]{2}/.test(path) || (relativeOnly ? path : path.replace(/^[a-z]:[\\/]/i, "")).includes(":")
    || (process.platform === "win32" && path.split(/[\\/]/).some(part => part !== "." &&
      (/[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))))) {
    throw new Error("Invalid path or traversal");
  }
}

// Reject links at every level, including dangling links before a new write.
export async function checkedPath(root: string, target: string, create = false): Promise<string> {
  const base = resolve(root);
  const canonical = await realpath(base);
  const anchor = inside(base, target) ? base : canonical;
  if (!inside(anchor, target)) throw new Error("Path outside root");
  const info = await lstat(base);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Invalid root or symlink");
  let current = canonical;
  const parts = relative(anchor, target).split(sep).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (!create || error.code !== "ENOENT") throw error;
    });
    if (!entry) return join(current, ...parts.slice(index + 1));
    if (entry.isSymbolicLink()) throw new Error("Symlink or junction denied");
    current = await realpath(current);
    if (!inside(canonical, current)) throw new Error("Path outside root");
  }
  return current;
}
