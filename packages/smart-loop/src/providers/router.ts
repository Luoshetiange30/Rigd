import { abortable } from "../abort.js";
import type { ToolCall } from "../types.js";
import { emptyUsage, ProviderError, type FallbackRecord, type ProviderAdapter,
  type ProviderRequest, type ProviderTier, type StreamChunk, type UsageMetrics } from "./types.js";

export interface ModelResponse {
  provider: string;
  text: string;
  reasoning?: string;
  calls: ToolCall[];
  usage: UsageMetrics;
  fallbacks: FallbackRecord[];
}
export interface FailedRequest {
  provider: string;
  error: unknown;
  aborted: boolean;
  usage: UsageMetrics;
  fallback?: FallbackRecord;
}
export interface RouteObserver {
  onChunk?(provider: string, chunk: StreamChunk): void;
  onError?(attempt: FailedRequest): boolean | void | Promise<boolean | void>;
}

function fallbackReason(error: unknown): FallbackRecord["reason"] | undefined {
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (error instanceof ProviderError) {
    if (error.status === 429) return "rate_limit";
    if (error.status !== undefined && error.status >= 500 && error.status < 600) return "server_error";
    if (error.network) return "network";
  }
}

export class ProviderRouter {
  constructor(private readonly options: {
    fast: readonly ProviderAdapter[];
    strong?: readonly ProviderAdapter[];
    timeoutMs?: number;
  }) {
    if (!options.fast.length || options.strong?.length === 0) throw new RangeError("Provider tiers must contain a route");
    if (options.timeoutMs !== undefined && (!Number.isInteger(options.timeoutMs)
      || options.timeoutMs < 1 || options.timeoutMs > 2 ** 32 - 1)) throw new RangeError("Invalid provider timeout");
  }

  async complete(tier: ProviderTier, request: ProviderRequest, observer: RouteObserver = {}): Promise<ModelResponse> {
    const routes = tier === "strong" ? this.options.strong ?? this.options.fast : this.options.fast;
    const fallbacks: FallbackRecord[] = [];
    for (const [index, provider] of routes.entries()) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(this.options.timeoutMs ?? 60_000)]);
      const started = performance.now();
      const usage = emptyUsage();
      let firstChunk: number | undefined;
      let text = "";
      let reasoning = "";
      const calls: ToolCall[] = [];
      let iterator: AsyncIterator<StreamChunk> | undefined;
      let finished = false;
      try {
        signal.throwIfAborted();
        iterator = provider.stream({ ...request, signal })[Symbol.asyncIterator]();
        while (true) {
          const next = await abortable(() => iterator!.next(), signal);
          signal.throwIfAborted();
          if (next.done) { finished = true; break; }
          const chunk = next.value;
          if (chunk.type !== "usage") firstChunk ??= performance.now() - started;
          if (chunk.type === "text") text += chunk.text;
          if (chunk.type === "reasoning") reasoning += chunk.text;
          if (chunk.type === "tool-call") calls.push(chunk.call);
          if (chunk.type === "usage") Object.assign(usage, chunk.usage);
          observer.onChunk?.(provider.id, chunk);
        }
        usage.ttftMs = firstChunk ?? 0;
        usage.totalMs = performance.now() - started;
        return { provider: provider.id, text, ...(reasoning && { reasoning }), calls, usage, fallbacks };
      } catch (error) {
        usage.ttftMs = firstChunk ?? 0;
        usage.totalMs = performance.now() - started;
        const reason = signal.aborted ? fallbackReason(signal.reason) : fallbackReason(error);
        const next = routes[index + 1];
        const aborted = request.signal.aborted;
        const fallback = !aborted && reason && next ? { from: provider.id, to: next.id, reason } : undefined;
        const stop = await observer.onError?.({ provider: provider.id, error, aborted, usage, fallback });
        if (!fallback || stop || request.signal.aborted) throw error;
        fallbacks.push(fallback);
      } finally {
        if (!finished && iterator?.return) void iterator.return().catch(() => {});
      }
    }
    throw new Error("No provider route available");
  }
}

