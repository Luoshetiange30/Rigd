import { appendFile, mkdir, open, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { recoveryRecord } from "./trace-validation.js";
import type { DeepReadonly, SessionEvent } from "./types.js";

// A crash can leave a separator and blank lines after the damaged record.
async function lastRecord(file: FileHandle, size: number): Promise<{ line: string; separator: string }> {
  const chunks: Buffer[] = [];
  let separator = "";
  let offset = size;
  while (offset > 0) {
    const buffer = Buffer.alloc(Math.min(8192, offset));
    offset -= buffer.length;
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (bytesRead !== buffer.length) throw new Error("Trace changed during tail inspection");
    if (offset + bytesRead === size && buffer.at(-1) !== 10) separator = "\n";
    let end = buffer.length;
    while (end > 0) {
      const newline = buffer.lastIndexOf(10, end - 1);
      chunks.push(buffer.subarray(newline + 1, end));
      if (newline < 0 && offset > 0) break;
      const line = Buffer.concat(chunks.reverse()).toString("utf8").trim();
      if (line) return { line, separator };
      chunks.length = 0;
      end = newline;
    }
  }
  return { line: "", separator };
}

async function prepareAppend(path: string, sessionId: string, turnId: number): Promise<void> {
  const file = await open(path, "a+");
  try {
    const { line, separator } = await lastRecord(file, (await file.stat()).size);
    let prefix = separator;
    if (line) {
      try {
        JSON.parse(line);
      } catch {
        prefix += recoveryRecord(sessionId, turnId, Date.now()) + "\n";
      }
    }
    if (prefix) {
      // Issue the separator and marker together. A short write must not be followed by a normal event.
      const buffer = Buffer.from(prefix);
      if ((await file.write(buffer)).bytesWritten !== buffer.length) throw new Error("Short trace recovery write");
    }
  } finally {
    await file.close();
  }
}

export class JsonlTracer {
  readonly path: string;
  private pending = Promise.resolve();
  private inspectTail = true;
  private readonly turns = new Map<number, string>();
  private readonly tools = new Map<number, string[]>();

  constructor(readonly sessionId: string, private readonly directory = resolve(".rigd/traces")) {
    if (!/^[a-z0-9][a-z0-9_-]*$/i.test(sessionId)) throw new Error("Invalid trace session ID");
    this.path = join(directory, sessionId + ".jsonl");
  }

  append = (event: DeepReadonly<SessionEvent>): Promise<void> => {
    if (event.sessionId !== this.sessionId) return Promise.reject(new Error("Trace session ID mismatch"));
    const line = JSON.stringify(event) + "\n";
    const write = this.pending.then(async () => {
      await mkdir(this.directory, { recursive: true });
      // A resumed loop may reuse the prior writer in the same process.
      const resuming = event.type === "turn/start" || (event.type === "tool/result"
        && !event.result.ok && event.result.errorCode === "interrupted");
      if (this.inspectTail || resuming) await prepareAppend(this.path, this.sessionId, event.turnId);
      await appendFile(this.path, line, "utf8");
      this.inspectTail = false;
      if (event.type === "tool/result") {
        const tools = this.tools.get(event.turnId) ?? [];
        tools.push(event.result.call.name + " " + event.result.latencyMs.toFixed(1) + "ms");
        this.tools.set(event.turnId, tools);
      }
      if (event.type === "turn/end") {
        const { summary, turnId } = event;
        this.turns.set(turnId, [
          "Turn " + turnId + " (" + summary.stopReason + ")",
          "TTFT " + summary.ttftMs.toFixed(1) + "ms",
          "total " + summary.totalMs.toFixed(1) + "ms",
          summary.steps + " steps",
          summary.inputTokens + " input / " + summary.outputTokens + " output tokens (" + summary.cachedInputTokens + " cached)",
          "tools " + (this.tools.get(turnId)?.join(", ") ?? "none"),
        ].join(" | "));
        this.tools.delete(turnId);
      }
    });
    this.pending = write.catch(() => { this.inspectTail = true; });
    return write;
  };

  formatTurnSummary(turnId: number): string | undefined { return this.turns.get(turnId); }
}

