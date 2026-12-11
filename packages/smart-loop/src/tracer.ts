import { appendFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DeepReadonly, SessionEvent } from "./types.js";

export class JsonlTracer {
  readonly path: string;
  private pending = Promise.resolve();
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
      await appendFile(this.path, line, "utf8");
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
    this.pending = write.catch(() => {});
    return write;
  };

  formatTurnSummary(turnId: number): string | undefined { return this.turns.get(turnId); }
}

