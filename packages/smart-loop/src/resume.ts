import { readFile } from "node:fs/promises";
import { applyCompaction } from "./compaction.js";
import { recoveryRecord, validEvent } from "./trace-validation.js";
import { deepFreeze, type DeepReadonly, type HistoryMessage, type SessionEvent } from "./types.js";

// Reconstruct a possible completion from the variable fields, then compare the entire
// fragment against the writer's encoding. A matching type alone cannot excuse corruption.
function partialRecovery(line: string, sessionId?: string): boolean {
  const text = line.trim();
  const id = sessionId ?? /"sessionId":"([a-z0-9_-]+)/i.exec(text)?.[1] ?? "unknown";
  const turnId = Number(/"turnId":(\d+)/.exec(text)?.[1] ?? 0);
  const at = Number(/"at":(\d+)/.exec(text)?.[1] ?? 0);
  return Number.isSafeInteger(turnId) && Number.isSafeInteger(at) && recoveryRecord(id, turnId, at).startsWith(text);
}

export async function loadTraceEvents(path: string, options: { ignoreTruncatedTail?: boolean } = {}): Promise<SessionEvent[]> {
  const lines = (await readFile(path, "utf8")).split("\n");
  const events: SessionEvent[] = [];
  let messages: Message[] = [];
  let damage: SyntaxError | undefined;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let event: SessionEvent;
    try {
      event = JSON.parse(line);
    } catch (cause) {
      if (!damage) damage = new SyntaxError("Invalid JSONL at line " + (index + 1), { cause });
      else if (!partialRecovery(line, events[0]?.sessionId)) throw damage;
      continue;
    }
    const valid = validEvent(event, messages, events[0]?.sessionId);
    if (damage && (!valid || event.type !== "session/recovered")) throw damage;
    if (!valid) throw new TypeError("Invalid session event at line " + (index + 1));
    damage = undefined;
    messages = applySessionEvent(messages, deepFreeze(event));
    events.push(event);
  }
  if (damage && options.ignoreTruncatedTail === false) throw damage;
  return events;
}

type Message = DeepReadonly<HistoryMessage>;

export function unresolvedCalls(messages: readonly Message[]) {
  let index = messages.length - 1;
  const recorded = new Map<string, number>();
  while (index >= 0) {
    const message = messages[index];
    if (message.role !== "tool") break;
    const id = message.result.call.id;
    recorded.set(id, (recorded.get(id) ?? 0) + 1);
    index--;
  }
  const last = messages[index];
  if (last?.role !== "assistant") return [];
  return last.calls.filter(call => {
    const count = recorded.get(call.id) ?? 0;
    if (!count) return true;
    recorded.set(call.id, count - 1);
    return false;
  });
}

// Append ordinary messages in place. A compaction publishes its entire replacement at once.
export function applySessionEvent(messages: Message[], event: DeepReadonly<SessionEvent>): Message[] {
  switch (event.type) {
    case "session/seed":
      return [...event.messages];
    case "user/message":
      messages.push(Object.freeze({ role: "user", text: event.text }));
      break;
    case "assistant/message":
      messages.push(Object.freeze({ role: "assistant", text: event.text, reasoning: event.reasoning, calls: event.calls }));
      break;
    case "tool/result":
      messages.push(Object.freeze({ role: "tool", result: event.result }));
      break;
    case "context/compacted":
      return applyCompaction(messages, event);
  }
  return messages;
}

export function replaySessionEvents(events: readonly DeepReadonly<SessionEvent>[]): {
  messages: DeepReadonly<HistoryMessage[]>; lastTurnId: number; sessionId?: string;
} {
  let messages: Message[] = [];
  let lastTurnId = 0;
  const sessionId = events[0]?.sessionId;
  for (const [index, event] of events.entries()) {
    if (!validEvent(event, messages, sessionId)) throw new TypeError("Invalid session event at line " + (index + 1));
    lastTurnId = Math.max(lastTurnId, event.turnId);
    messages = applySessionEvent(messages, event);
  }
  return { messages: deepFreeze(messages), lastTurnId, sessionId };
}
