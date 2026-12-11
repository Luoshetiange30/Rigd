import { createHash, randomUUID } from "node:crypto";
import { abortable } from "./abort.js";
import { deepFreeze, errorMessage, type AgentLiveEvent, type HistoryMessage, type SessionEvent,
  type DeepReadonly, type StopReason, type ToolResult, type TurnSummary } from "./types.js";
import { type ToolPipeline } from "./tool-pipeline.js";
import { type ModelResponse, type ProviderRouter } from "./providers/router.js";
import { emptyUsage, type ProviderTier, type UsageMetrics } from "./providers/types.js";

type Payload<T> = T extends unknown ? Omit<T, "at" | "sessionId" | "turnId"> : never;
type UserSource = Extract<SessionEvent, { type: "user/message" }>["source"];

export interface SmartAgentLoopOptions {
  router: ProviderRouter;
  pipeline: ToolPipeline;
  sessionId?: string;
  tier?: ProviderTier;
  maxSteps?: number;
  maxTotalTokens?: number;
  circuitBreaker?: boolean;
  onSessionEvent?(event: DeepReadonly<SessionEvent>): void | Promise<void>;
  onLiveEvent?(event: DeepReadonly<AgentLiveEvent>): void | Promise<void>;
}

function signature(result: Extract<ToolResult, { ok: false }>): string {
  const json = JSON.stringify([result.call.name, result.call.args, result.errorCode], (_, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
  return createHash("sha256").update(json).digest("hex");
}

export class SmartAgentLoop {
  readonly sessionId: string;
  private readonly messages: DeepReadonly<HistoryMessage>[] = [];
  private readonly steering: string[] = [];
  private readonly queued: string[] = [];
  private readonly maxSteps: number;
  private readonly maxTotalTokens: number;
  private running = false;
  private acceptingSteer = false;
  private controller?: AbortController;
  private turnId = 0;

  constructor(private readonly options: SmartAgentLoopOptions) {
    this.sessionId = options.sessionId ?? randomUUID();
    this.maxSteps = options.maxSteps ?? 12;
    this.maxTotalTokens = options.maxTotalTokens ?? Infinity;
    if (!Number.isSafeInteger(this.maxSteps) || this.maxSteps < 1) throw new RangeError("Invalid maxSteps");
    if (this.maxTotalTokens !== Infinity && (!Number.isSafeInteger(this.maxTotalTokens) || this.maxTotalTokens < 1)) {
      throw new RangeError("Invalid maxTotalTokens");
    }
  }

  get history(): DeepReadonly<HistoryMessage[]> { return Object.freeze([...this.messages]); }

  steer(text: string): boolean {
    if (!this.acceptingSteer || this.controller?.signal.aborted) return false;
    this.steering.push(text);
    return true;
  }

  queue(text: string): void { this.queued.push(text); }

  interrupt(): boolean {
    if (!this.controller || this.controller.signal.aborted) return false;
    this.controller.abort(new DOMException("Turn interrupted", "AbortError"));
    this.live({ type: "agent/status", status: "interrupting" });
    return true;
  }

  async run(prompt: string): Promise<TurnSummary[]> {
    if (this.running) throw new Error("A turn is already running; use steer, queue, or interrupt");
    this.running = true;
    try {
      const summaries = [await this.turn(prompt, "prompt")];
      while (this.queued.length) summaries.push(await this.turn(this.queued.shift()!, "queue"));
      return summaries;
    } finally {
      this.running = false;
    }
  }

  private live(payload: Payload<AgentLiveEvent>): void {
    try {
      const observation = this.options.onLiveEvent?.(
        deepFreeze({ ...payload, at: Date.now(), sessionId: this.sessionId, turnId: this.turnId }),
      );
      void observation?.catch(() => {});
    } catch {
      // Live observers are transient and cannot change settled outcomes.
    }
  }

  private async settle(payload: Payload<SessionEvent>): Promise<void> {
    const event = deepFreeze({ ...payload, at: Date.now(), sessionId: this.sessionId, turnId: this.turnId });
    await this.options.onSessionEvent?.(event);
    if (event.type === "user/message") this.messages.push(Object.freeze({ role: "user", text: event.text }));
    if (event.type === "assistant/message") this.messages.push(Object.freeze({
      role: "assistant", text: event.text, reasoning: event.reasoning, calls: event.calls,
    }));
    if (event.type === "tool/result") this.messages.push(Object.freeze({ role: "tool", result: event.result }));
  }

  private async turn(prompt: string, source: UserSource): Promise<TurnSummary> {
    const { router, pipeline } = this.options;
    const { hooks } = pipeline;
    const controller = new AbortController();
    this.controller = controller;
    this.acceptingSteer = true;
    const { signal } = controller;
    const turnId = ++this.turnId;
    const started = performance.now();
    const summary: TurnSummary = { ...emptyUsage(), steps: 0, stopReason: "max_steps" };
    const addUsage = (usage: UsageMetrics) => {
      summary.inputTokens += usage.inputTokens;
      summary.outputTokens += usage.outputTokens;
      summary.cachedInputTokens += usage.cachedInputTokens;
    };
    const atTokenLimit = () => summary.inputTokens + summary.outputTokens >= this.maxTotalTokens;
    let ttft: number | undefined;
    let lastFailure: string | undefined;
    let consecutive = 0;
    let reflection: string | undefined;
    let notifiedStopping = false;
    try {
      await this.settle({ type: "turn/start" });
      this.live({ type: "agent/status", status: "running" });
      if (source === "queue") this.live({ type: "agent/inbox/claimed", kind: "queue", text: prompt });
      await this.settle({ type: "user/message", source, text: prompt });
      for (let step = 1; step <= this.maxSteps; step++) {
        if (signal.aborted) break;
        if (atTokenLimit()) {
          summary.stopReason = "max_total_tokens";
          break;
        }
        const context = { turnId, step, signal };
        const steer = this.steering.splice(0);
        for (const text of steer) {
          this.live({ type: "agent/inbox/claimed", kind: "steer", text });
          await this.settle({ type: "user/message", source: "steer", text });
        }
        if (reflection) await this.settle({ type: "user/message", source: "reflection", text: reflection });
        reflection = undefined;
        const preStep = await abortable(() => hooks.run("agent/pre-step", {
          ...context, tier: this.options.tier ?? "fast",
        }), signal);
        if (preStep.stop) { summary.stopReason = "hook"; break; }

        await this.settle({ type: "step/start", step });
        summary.steps++;
        try {
          let model: ModelResponse;
          let observerFailure: { error: unknown } | undefined;
          try {
            model = await router.complete(preStep.tier, { messages: this.history, tools: pipeline.definitions, signal }, {
              onChunk: (provider, chunk) => {
                if (chunk.type !== "usage") ttft ??= performance.now() - started;
                this.live({ type: "agent/assistant-stream", step, provider, chunk });
              },
              onError: async attempt => {
                addUsage(attempt.usage);
                let stop = signal.aborted;
                try {
                  if (!stop) {
                    stop = !!(await abortable(() => hooks.run("agent/request-error", { ...context, ...attempt }), signal)).stop;
                  }
                } catch (error) {
                  stop = true;
                  if (!signal.aborted) observerFailure = { error };
                }
                try {
                  await this.settle({
                    type: "assistant/attempt", step, provider: attempt.provider, aborted: attempt.aborted,
                    error: errorMessage(attempt.error), usage: attempt.usage,
                    fallback: stop || signal.aborted || atTokenLimit() ? undefined : attempt.fallback,
                  });
                } catch (error) {
                  observerFailure = { error };
                  stop = true;
                }
                return stop || atTokenLimit();
              },
            });
          } catch {
            if (observerFailure) throw observerFailure.error;
            summary.stopReason = atTokenLimit() ? "max_total_tokens" : "request_error";
            break;
          }
          addUsage(model.usage);
          await this.settle({ type: "assistant/message", step, ...model });
          for (const call of model.calls) await this.settle({ type: "tool/call", step, call });
          if (model.calls.length) {
            await pipeline.run(model.calls, signal, async result => {
              await this.settle({ type: "tool/result", step, result });
              if (this.options.circuitBreaker === false || signal.aborted || consecutive >= 3) return;
              const current = result.ok ? undefined : signature(result);
              consecutive = current === undefined ? 0 : current === lastFailure ? consecutive + 1 : 1;
              lastFailure = current;
              if (consecutive === 2) {
                reflection = "The same tool call failed twice (" + result.call.name
                  + "). Reconsider its arguments or choose a different approach before retrying.";
              }
            });
          }
          if (consecutive >= 3) { summary.stopReason = "circuit_breaker"; break; }
          if (atTokenLimit()) {
            summary.stopReason = "max_total_tokens";
            break;
          }
        } finally {
          await this.settle({ type: "step/end", step });
        }
        if (signal.aborted) break;
        const last = this.messages.at(-1);
        if (last?.role === "assistant" && !last.calls.length && !this.steering.length) {
          notifiedStopping = true;
          const { continueWith } = await abortable(() => hooks.run("agent/turn-stopping", {
            turnId, step, reason: "completed",
          }), signal);
          signal.throwIfAborted();
          if (continueWith && step < this.maxSteps && !atTokenLimit()) {
            notifiedStopping = false;
            await this.settle({ type: "user/message", source: "reflection", text: continueWith });
            continue;
          }
          summary.stopReason = "completed";
          break;
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        summary.stopReason = "loop_error";
        throw error;
      }
    } finally {
      this.acceptingSteer = false;
      this.steering.length = 0;
      if (signal.aborted) summary.stopReason = "interrupted";
      this.controller = undefined;
      try {
        if (!notifiedStopping) {
          await hooks.run("agent/turn-stopping", { turnId, step: summary.steps, reason: summary.stopReason });
        }
      } finally {
        summary.ttftMs = ttft ?? 0;
        summary.totalMs = performance.now() - started;
        try {
          await this.settle({ type: "turn/end", summary });
        } finally {
          this.live({ type: "agent/status", status: "idle" });
        }
      }
    }
    return summary;
  }
}

