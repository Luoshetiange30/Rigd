import type { FallbackRecord, StreamChunk, UsageMetrics } from "./providers/types.js";
import type { MonotonicGuardRegistry } from "./waterfall.js";

export type ContentBlock = { type: "text"; text: string };
export type JsonSchema = Record<string, unknown>;
export interface ToolCall { id: string; name: string; args: unknown }
export interface ToolExecution {
  signal: AbortSignal;
  readonly callId?: string;
  readonly approved?: boolean;
  readonly reportUsage?: (usage: UsageMetrics) => void;
  readonly remainingTokens?: () => number;
  readonly guards?: MonotonicGuardRegistry;
}
export interface ToolDefinition<TArgs, TOut> {
  name: string;
  description: string;
  executionMode: "readonly" | "write";
  parameters: JsonSchema;
  isAvailable?(): boolean;
  resolveReadPath?(args: TArgs): string;
  execute(args: TArgs, exec: ToolExecution): unknown | Promise<unknown>;
  output: {
    retainMetaOnAbort?: boolean;
    validate(value: unknown): TOut;
    render(args: TArgs, value: TOut): ContentBlock[];
    presentationMeta?(args: TArgs, value: TOut): Record<string, unknown>;
  };
}

// The registry holds tools with heterogeneous argument and output types.
export type RegisteredTool = ToolDefinition<any, any>;

export type ToolResult = {
  call: ToolCall;
  startedAt: number;
  latencyMs: number;
  content: ContentBlock[];
  presentationMeta?: Record<string, unknown>;
} & ({ ok: true; value: unknown } | { ok: false; errorCode: string; error: string });

export type StopReason = "completed" | "max_steps" | "max_total_tokens" | "interrupted"
  | "request_error" | "circuit_breaker" | "hook" | "loop_error";

export interface TurnSummary extends UsageMetrics {
  steps: number;
  stopReason: StopReason;
}

export type HistoryMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; reasoning?: string; calls: ToolCall[] }
  | { role: "tool"; result: ToolResult };

export type SessionEvent = { sessionId: string; turnId: number; at: number } & (
  | { type: "session/seed"; messages: DeepReadonly<HistoryMessage[]> }
  | { type: "session/recovered"; reason: "truncated_tail" }
  | { type: "turn/start"; parentSessionId?: string; parentCallId?: string }
  | { type: "step/start"; step: number }
  | { type: "context/compacted"; step: number; strategy: "observation_masking" | "llm_summary";
      fallback: boolean; beforeTokens: number; afterTokens: number; compactedCount: number; keptCount: number;
      summary?: string; maskedToolCallIds?: string[]; maskedIndices?: number[] }
  | { type: "user/message"; text: string; source: "prompt" | "steer" | "queue" | "reflection" }
  | { type: "assistant/message"; step: number; text: string; reasoning?: string; calls: ToolCall[]; usage: UsageMetrics; provider: string; fallbacks: FallbackRecord[] }
  | { type: "assistant/attempt"; step: number; provider: string; error: string; aborted: boolean; usage: UsageMetrics; fallback?: FallbackRecord }
  | { type: "tool/call"; step: number; call: ToolCall }
  | { type: "tool/result"; step: number; result: ToolResult }
  | { type: "step/end"; step: number }
  | { type: "turn/end"; summary: TurnSummary }
);

export type AgentLiveEvent = { sessionId: string; turnId: number; at: number } & (
  | { type: "agent/status"; status: "running" | "idle" | "interrupting" }
  | { type: "agent/assistant-stream"; step: number; provider: string; chunk: StreamChunk }
  | { type: "agent/inbox/claimed"; kind: "steer" | "queue"; text: string }
);

export type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

// Settled tool outputs and events use serializable plain data.
export function deepFreeze<T>(value: T, ancestors = new Set<object>()): DeepReadonly<T> {
  if (["function", "symbol", "bigint"].includes(typeof value)) throw new TypeError("Expected JSON data");
  if (value !== null && typeof value === "object") {
    if (ancestors.has(value)) throw new TypeError("Expected acyclic data");
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Expected plain data");
    }
    ancestors.add(value);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "symbol") throw new TypeError("Expected a string property name");
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!("value" in descriptor)) throw new TypeError("Expected a data property");
      deepFreeze(descriptor.value, ancestors);
    }
    ancestors.delete(value);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

