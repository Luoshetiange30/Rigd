import type { DeepReadonly, HistoryMessage, JsonSchema, ToolCall } from "../types.js";

export type ProviderTier = "fast" | "strong";
export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  ttftMs: number;
  totalMs: number;
}
export const emptyUsage = (): UsageMetrics => ({
  inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, ttftMs: 0, totalMs: 0,
});

export type StreamChunk =
  | { type: "text" | "reasoning"; text: string }
  | { type: "tool-delta"; index: number }
  | { type: "tool-call"; call: ToolCall }
  | { type: "usage"; usage: Partial<UsageMetrics> };

export interface ProviderRequest {
  systemPrompt?: string;
  messages: DeepReadonly<HistoryMessage[]>;
  tools: readonly { name: string; description: string; parameters: JsonSchema }[];
  signal: AbortSignal;
}
export interface ProviderAdapter {
  readonly id: string;
  stream(request: ProviderRequest): AsyncIterable<StreamChunk>;
}
export interface FallbackRecord {
  from: string;
  to: string;
  reason: "rate_limit" | "server_error" | "network" | "timeout";
}
export class ProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly network = false, options?: ErrorOptions) {
    super(message, options);
  }
}

