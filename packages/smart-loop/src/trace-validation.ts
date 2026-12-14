import type { DeepReadonly, HistoryMessage, SessionEvent, ToolCall, ToolResult } from "./types.js";
import type { FallbackRecord, UsageMetrics } from "./providers/types.js";

type Event = DeepReadonly<SessionEvent>;
type Message = DeepReadonly<HistoryMessage>;

export function recoveryRecord(sessionId: string, turnId: number, at: number): string {
  const marker: SessionEvent = { type: "session/recovered", reason: "truncated_tail", sessionId, turnId, at };
  return JSON.stringify(marker);
}

const string = (value: unknown) => typeof value === "string";
const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
const duration = (value: number) => Number.isFinite(value) && value >= 0;
const call = (c: DeepReadonly<ToolCall>) => string(c?.id) && string(c.name) && Object.hasOwn(c, "args");
const usage = (u: UsageMetrics) => count(u?.inputTokens) && count(u.outputTokens)
  && count(u.cachedInputTokens) && duration(u.ttftMs) && duration(u.totalMs);
const fallback = (f: FallbackRecord) => string(f?.from) && string(f.to)
  && ["rate_limit", "server_error", "network", "timeout"].includes(f.reason);

function result(r: DeepReadonly<ToolResult>): boolean {
  return call(r?.call) && duration(r.startedAt) && duration(r.latencyMs)
    && Array.isArray(r.content) && r.content.every(block => block?.type === "text" && string(block.text))
    && (r.presentationMeta === undefined || (!!r.presentationMeta && typeof r.presentationMeta === "object"
      && !Array.isArray(r.presentationMeta)))
    && (r.ok === true ? Object.hasOwn(r, "value") && r.value !== undefined
      : r.ok === false && string(r.errorCode) && string(r.error));
}

function message(m: Message): boolean {
  switch (m?.role) {
    case "user": return string(m.text);
    case "assistant": return string(m.text) && (m.reasoning === undefined || string(m.reasoning))
      && Array.isArray(m.calls) && m.calls.every(call);
    case "tool": return result(m.result);
    default: return false;
  }
}

function compacted(e: Extract<Event, { type: "context/compacted" }>, history: readonly Message[]): boolean {
  if (!count(e.compactedCount) || !count(e.keptCount) || e.compactedCount + e.keptCount !== history.length
    || !count(e.beforeTokens) || !count(e.afterTokens) || typeof e.fallback !== "boolean"
    || history[e.compactedCount]?.role === "tool") return false;
  if (e.strategy === "llm_summary") return typeof e.summary === "string" && !!e.summary.trim();
  if (e.strategy !== "observation_masking") return false;
  const { maskedIndices, maskedToolCallIds: ids } = e;
  if (!Array.isArray(ids) || !ids.every(string)) return false;
  if (maskedIndices === undefined) return true; // Legacy events used IDs alone.
  return Array.isArray(maskedIndices) && maskedIndices.length === ids.length
    && new Set(maskedIndices).size === maskedIndices.length && maskedIndices.every((index, i) => {
      const item = history[index];
      return count(index) && index < e.compactedCount && item?.role === "tool" && item.result.call.id === ids[i];
    });
}

export function validEvent(e: Event, history: readonly Message[], sessionId?: string): boolean {
  if (!e || typeof e !== "object" || !string(e.sessionId) || !e.sessionId || !count(e.turnId) || !duration(e.at)
    || (sessionId !== undefined && sessionId !== e.sessionId)) return false;
  const step = "step" in e && count(e.step) && e.step > 0;
  switch (e.type) {
    case "session/seed": return !history.length && Array.isArray(e.messages) && e.messages.every(message);
    case "session/recovered": return e.reason === "truncated_tail";
    case "turn/start": return (e.parentSessionId === undefined && e.parentCallId === undefined)
      || (typeof e.parentSessionId === "string" && typeof e.parentCallId === "string");
    case "step/start": case "step/end": return step;
    case "user/message": return string(e.text) && ["prompt", "queue", "steer", "reflection"].includes(e.source);
    case "assistant/message": return step && string(e.provider) && usage(e.usage)
      && message({ ...e, role: "assistant" }) && Array.isArray(e.fallbacks) && e.fallbacks.every(fallback);
    case "assistant/attempt": return step && string(e.provider) && string(e.error) && typeof e.aborted === "boolean"
      && usage(e.usage) && (e.fallback === undefined || fallback(e.fallback));
    case "tool/call": return step && call(e.call);
    case "tool/result": return step && result(e.result);
    case "context/compacted": return step && compacted(e, history);
    case "turn/end": return usage(e.summary) && count(e.summary.steps) && ["completed", "max_steps",
      "max_total_tokens", "interrupted", "request_error", "circuit_breaker", "hook", "loop_error"].includes(e.summary.stopReason);
    default: return false;
  }
}
