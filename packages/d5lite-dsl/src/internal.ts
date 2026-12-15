import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export function validateD5Options(mode: unknown, roots: unknown, maxRenderBytes = 8192) {
  if (!Number.isInteger(maxRenderBytes) || maxRenderBytes < 1024 || maxRenderBytes > 65536) {
    throw new RangeError("maxRenderBytes must be an integer from 1024 to 65536");
  }
  if (mode !== undefined && mode !== "ask" && mode !== "auto-planned") throw new RangeError("Invalid approvalMode");
  if (roots !== undefined && (!Array.isArray(roots) ||
    Array.from(roots).some(root => typeof root !== "string" || !root.trim()))) {
    throw new TypeError("previewRoots must be an array of non-empty paths");
  }
}

export type JsonObject = Record<string, unknown>;
export function object(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function argument(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || /[\0\r\n]|^-/.test(value)) throw new Error("Invalid CLI argument");
  return value;
}

export function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 0x7fffffff) {
    throw new RangeError("Expected positive integer in timer range");
  }
  return value;
}

export function digest(value: unknown) {
  if (typeof value !== "string" || !/^(?:sha256:)?[a-fA-F0-9]{64}$/.test(value)) throw new Error("Invalid planDigest");
  return value;
}

export function canonical(workflow: JsonObject) {
  if (!object(workflow)) throw new Error("Expected workflow object");
  return JSON.stringify(workflow, (_, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value) || value === undefined) throw new Error("Invalid JSON");
    return object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
  });
}

// workDir must be exclusively controlled by the current user. Node mode bits do
// not enforce Windows privacy. Use OS ACLs to exclude other users and isolate
// malicious same-user writers with a separate OS identity or container.
// Check every existing ancestor before creating a child, including Windows junctions.
export async function privateDir(path: string): Promise<string> {
  const root = resolve(argument(path));
  const chain = [root];
  while (dirname(chain[0]) !== chain[0]) chain.unshift(dirname(chain[0]));
  for (const dir of chain) {
    const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!stat) await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const current = stat ?? await lstat(dir);
    if (current.isSymbolicLink() || !current.isDirectory()) throw new Error("Unsafe work directory");
  }
  // Expand Windows 8.3 aliases only after checking the original path for links.
  const canonicalRoot = await realpath(root);
  const original = await lstat(root, { bigint: true });
  if (process.platform !== "win32" && (original.mode & 0o077n) !== 0n) {
    throw new Error("Use a private work directory with mode 0700");
  }
  const actual = await lstat(canonicalRoot, { bigint: true });
  if (original.isSymbolicLink() || original.dev !== actual.dev || original.ino !== actual.ino) {
    throw new Error("Redirected work directory");
  }
  return canonicalRoot;
}
