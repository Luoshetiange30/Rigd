import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs, { lstat, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ToolPipeline } from "./tool-pipeline.js";
import type { ToolDefinition } from "./types.js";

export interface SpillOptions {
  directory: string;
  sessionId: string;
  maxChars?: number;
  headLines?: number;
  tailLines?: number;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function positive(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Invalid " + name);
}

async function checkedDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Invalid spill directory or symlink");
  return { path: await realpath(path), dev: info.dev, ino: info.ino };
}

// Node fs lacks openat/linkat on Windows. Private directories and repeated lstat/realpath
// checks are the portable boundary, not kernel-level protection against concurrent swaps.
async function prepareDirectory(root: string, sessionId: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const base = await checkedDirectory(root);
  const directory = join(root, sessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const session = await checkedDirectory(directory);
  const verify = async () => {
    const currentRoot = await checkedDirectory(root);
    const current = await checkedDirectory(directory);
    if (currentRoot.path !== base.path || currentRoot.dev !== base.dev || currentRoot.ino !== base.ino
      || current.path !== session.path || current.dev !== session.dev || current.ino !== session.ino
      || !inside(currentRoot.path, current.path)) throw new Error("Spill directory changed or outside spill root");
  };
  return { target: session.path, verify };
}

async function save(root: string, sessionId: string, id: string, text: string): Promise<string> {
  const { target, verify } = await prepareDirectory(root, sessionId);
  let stem = id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100) || "call";
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) stem = "_" + stem;
  const temp = join(target, "." + randomUUID() + ".tmp");
  await verify();
  const handle = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
    | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Expected a regular spill file");
      await verify();
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
    // A hard link publishes the complete file atomically and never replaces a prior spill.
    for (let n = 0; ; n++) {
      const path = join(target, stem + (n ? "-" + n : "") + ".txt");
      await verify();
      try {
        await fs.link(temp, path);
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  } finally {
    await verify();
    await unlink(temp);
  }
}

export function attachSpillHandler(pipeline: ToolPipeline, options: SpillOptions): () => void {
  const { sessionId, maxChars = 8192, headLines = 40, tailLines = 40 } = options;
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(sessionId)) throw new Error("Invalid spill session ID");
  positive(maxChars, "maxChars");
  positive(headLines, "headLines");
  positive(tailLines, "tailLines");
  const root = resolve(options.directory);
  return pipeline.onPresentation(async context => {
    const text = context.content.map(block => block.text).join("\n");
    if (text.length <= maxChars) return;
    const path = await save(root, sessionId, context.call.id, text);
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;
    const totalBytes = Buffer.byteLength(text);
    const spill = { path, totalBytes, totalChars: text.length, totalLines, truncated: true };
    const notice = "[omitted; totalLines=" + totalLines + ", totalChars=" + text.length
      + ", totalBytes=" + totalBytes + "; use read_spill with path=" + path + "]";
    // The required path and notice alone can exceed a very small trigger threshold.
    const available = maxChars - notice.length - 2;
    const limit = Math.max(1, Math.floor(available > 0 ? Math.min(maxChars / 4, available / 2) : maxChars / 4));
    const head = lines.slice(0, headLines).join("\n").slice(0, limit);
    const tail = lines.slice(-tailLines).join("\n").slice(-limit);
    context.content = [{ type: "text", text: [head, notice, tail].join("\n") }];
    context.presentationMeta = { ...context.presentationMeta, spill };
  });
}

interface ReadArgs { path: string; startLine?: number; limitLines?: number }
interface ReadResult {
  path: string; startLine: number; endLine: number; totalLines: number; truncated: boolean; content: string;
}

export function createReadSpillTool(spillDir: string): ToolDefinition<ReadArgs, ReadResult> {
  const root = resolve(spillDir);
  return {
    name: "read_spill", executionMode: "readonly", description: "Read a numbered range from a spilled tool result.",
    parameters: { type: "object", required: ["path"], additionalProperties: false, properties: {
      path: { type: "string" }, startLine: { type: "integer", minimum: 1, default: 1 },
      limitLines: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    } },
    async execute({ path, startLine = 1, limitLines = 100 }, { signal }) {
      positive(startLine, "startLine");
      positive(limitLines, "limitLines");
      if (limitLines > 500) throw new RangeError("limitLines exceeds 500");
      if (typeof path !== "string" || !path || path.split(/[\\/]/).includes("..")) {
        throw new Error("Invalid spill path or traversal outside spill directory");
      }
      const candidate = resolve(root, path);
      // Windows temporary directories can be short names while saved paths are canonical.
      const canonicalRoot = await realpath(root);
      if (!inside(root, candidate) && !inside(canonicalRoot, candidate)) throw new Error("Path outside spill directory");
      const file = await realpath(candidate);
      if (!inside(canonicalRoot, file)) throw new Error("Path outside spill directory");
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      let text: string;
      try {
        const actual = await handle.stat({ bigint: true });
        const current = await realpath(file);
        if (!inside(canonicalRoot, current) || !actual.isFile()) throw new Error("Expected a regular file inside spill directory");
        const expected = await stat(current, { bigint: true });
        if (expected.dev !== actual.dev || expected.ino !== actual.ino) throw new Error("Spill file changed during open");
        text = await handle.readFile({ encoding: "utf8", signal });
      } finally {
        await handle.close();
      }
      const lines = text.split(/\r?\n/);
      const totalLines = lines.length;
      if (startLine > totalLines) throw new RangeError("startLine past end of spill");
      const endLine = Math.min(totalLines, startLine - 1 + limitLines);
      return { path: file, startLine, endLine, totalLines, truncated: startLine > 1 || endLine < totalLines,
        content: lines.slice(startLine - 1, endLine).join("\n") };
    },
    output: {
      validate(value) {
        const result = value as ReadResult;
        if (!result || typeof result.path !== "string" || !result.path || typeof result.truncated !== "boolean"
          || typeof result.content !== "string" || !Number.isSafeInteger(result.startLine) || result.startLine < 1
          || !Number.isSafeInteger(result.endLine) || !Number.isSafeInteger(result.totalLines)
          || result.endLine > result.totalLines || result.endLine - result.startLine >= 500
          || result.content.split("\n").length !== result.endLine - result.startLine + 1
          || result.truncated !== (result.startLine > 1 || result.endLine < result.totalLines)) {
          throw new TypeError("Invalid read_spill result");
        }
        return result;
      },
      render: (_, result) => [{ type: "text", text: result.content.split("\n")
        .map((line, index) => (result.startLine + index) + ": " + line).join("\n") }],
    },
  };
}
