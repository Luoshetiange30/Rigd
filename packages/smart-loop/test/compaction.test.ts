import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COMPACTION_SYSTEM_PROMPT, ContextCompactor, findSafeSplitIndex, groupAtomicMessages,
  JsonlTracer, loadTraceEvents, MockProvider, ProviderRouter, replaySessionEvents, SmartAgentLoop, ToolPipeline,
  type DeepReadonly, type HistoryMessage, type ProviderRequest, type SessionEvent } from "../src/index.js";

const call = { id: "a", name: "sample", args: {} };
const user = (text: string): HistoryMessage => ({ role: "user", text });
const assistant: HistoryMessage = { role: "assistant", text: "", calls: [call] };
const observation = (text: string): HistoryMessage => ({ role: "tool", result: { call, startedAt: 0, latencyMs: 0,
  ok: true, value: "raw-only", presentationMeta: { spill: { path: "example.txt" } }, content: [{ type: "text", text }] } });
const reply = (text: string, inputTokens = 0) => ({ chunks: [
  { type: "text" as const, text }, { type: "usage" as const, usage: { inputTokens, outputTokens: 2 } },
] });
const compaction = { contextWindow: 1000, keepRecentGroups: 1 };
const pipeline = new ToolPipeline({ tools: [] });

test("atomic splits retain entire parallel tool exchanges and validate hysteresis", () => {
  const second = { ...call, id: "b" };
  const other = observation("two");
  assert.ok(other.role === "tool");
  other.result.call = second;
  const messages: HistoryMessage[] = [user("start"), { ...assistant, calls: [call, second] }, observation("one"), other,
    { role: "assistant", text: "done", calls: [] }, user("next")];
  assert.deepEqual(groupAtomicMessages(messages).map(group => group.length), [1, 3, 1, 1]);
  assert.deepEqual([1, 2, 3, 4, 5].map(keep => findSafeSplitIndex(messages, keep)), [5, 4, 1, 0, 0]);
  for (let i = 1; i <= messages.length; i++) {
    const prefix = messages.slice(0, i);
    assert.notEqual(prefix[findSafeSplitIndex(prefix, 1)].role, "tool");
  }
  for (const options of [{ contextWindow: 0 }, { highWaterRatio: 1.1 }, { lowWaterRatio: 0 },
    { lowWaterRatio: 0.75 }, { keepRecentGroups: 1.5 }, { maskThresholdChars: -1 }]) {
    assert.throws(() => new ContextCompactor({ ...compaction, ...options }), RangeError);
  }
});

test("masking at high water avoids summary calls, preserves original observations and survives replay", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mask-"));
  t.after(() => rm(dir, { recursive: true }));
  const tracer = new JsonlTracer("mask", dir);
  const requests: ProviderRequest[] = [];
  const provider = new MockProvider("main", (req, i) => {
    requests.push(req);
    return i === 0 ? { chunks: [{ type: "tool-call", call }] } : reply("done", i === 2 ? 748 : 10);
  });
  const tools = new ToolPipeline({ tools: [{ name: "sample", parameters: {}, description: "", executionMode: "readonly",
    execute: () => 42, output: { validate: Number, render: () => [{ type: "text", text: "x".repeat(4000) }],
      presentationMeta: () => ({ spill: { path: "example.txt" } }) } }] });
  const loop = new SmartAgentLoop({ pipeline: tools, sessionId: tracer.sessionId, onSessionEvent: tracer.append,
    compaction: { ...compaction, keepRecentGroups: 2 }, router: new ProviderRouter({ fast: [provider] }) });
  await loop.run("start");
  const prefix = await readFile(tracer.path, "utf8");
  assert.ok(!prefix.includes("context/compacted"));
  // Two recent groups kept. A small real usage snapshot suppresses the large character estimate.
  await loop.run("short");
  assert.equal((await loadTraceEvents(tracer.path)).some(e => e.type === "context/compacted"), false);
  const resumed = await SmartAgentLoop.fromTrace(tracer.path, { pipeline: tools, compaction,
    router: new ProviderRouter({ fast: [provider] }), onSessionEvent: tracer.append });
  await resumed.run("continue");
  const events = await loadTraceEvents(tracer.path);
  assert.ok((await readFile(tracer.path, "utf8")).startsWith(prefix));
  const event = events.find(e => e.type === "context/compacted");
  assert.ok(event && !event.fallback && event.strategy === "observation_masking");
  assert.ok(event.beforeTokens >= 750 && event.beforeTokens < 800);
  assert.ok(event.afterTokens <= 450);
  assert.deepEqual(event.maskedToolCallIds, ["a"]);
  assert.equal(requests.length, 4);
  const old = requests[1].messages[2];
  assert.ok(old.role === "tool" && old.result.content[0].text.length === 4000);
  const masked = resumed.history[2];
  assert.ok(masked.role === "tool" && Object.isFrozen(masked.result.content));
  assert.equal(masked.result.content[0].text,
    "[tool result omitted during compaction; tool=sample, ok=true, originalChars=4000, spill=example.txt]");
  assert.equal(JSON.stringify(replaySessionEvents(events).messages), JSON.stringify(resumed.history));
});

test("fast summaries roll checkpoints forward, account usage, and resume append-only with tail recovery", async t => {
  const dir = await mkdtemp(join(tmpdir(), "resume-"));
  t.after(() => rm(dir, { recursive: true }));
  const tracer = new JsonlTracer("resume", dir);
  const summaries: ProviderRequest[] = [];
  const fast = new MockProvider("fast", (req, i) => {
    summaries.push(req);
    return reply("  summary " + i + "  ", 15);
  });
  const strong = new MockProvider("strong", () => reply("answer", 748));
  const options = { pipeline, tier: "strong" as const, compaction,
    router: new ProviderRouter({ fast: [fast], strong: [strong] }), onSessionEvent: tracer.append };
  const loop = new SmartAgentLoop({ ...options, sessionId: tracer.sessionId });
  await loop.run("first".repeat(320));
  const [turn] = await loop.run("second".repeat(250));
  assert.equal(turn.inputTokens, 763);
  assert.equal(turn.outputTokens, 4);
  await loop.run("third");
  assert.equal(summaries.length, 2);
  for (const req of summaries) {
    assert.equal(req.systemPrompt, COMPACTION_SYSTEM_PROMPT);
    for (const heading of ["## Goal & Constraints", "## Completed Work & Verified Facts",
      "## Files & Symbols Touched", "## Current State & Active Errors", "## Next Steps"]) {
      assert.ok(req.systemPrompt.split("\n").includes(heading));
    }
    assert.deepEqual(req.tools, []);
    assert.equal(req.messages.length, 1);
  }
  assert.match(JSON.stringify(summaries[1].messages), /Compacted Context Checkpoint.*summary 0/);
  assert.deepEqual(loop.history[0], user("[Compacted Context Checkpoint]\nsummary 1"));
  const before = await readFile(tracer.path, "utf8");
  const resumed = await SmartAgentLoop.fromTrace(tracer.path, options);
  assert.equal(resumed.sessionId, tracer.sessionId);
  assert.deepEqual(resumed.history, loop.history);
  await resumed.run("fourth");
  assert.ok((await readFile(tracer.path, "utf8")).startsWith(before));
  await appendFile(tracer.path, '{"type":"turn/');
  const events = await loadTraceEvents(tracer.path);
  assert.equal(events.at(-1)?.turnId, 4);
  assert.equal(JSON.stringify(replaySessionEvents(events).messages), JSON.stringify(resumed.history));
  assert.deepEqual((await SmartAgentLoop.fromTrace(tracer.path, options)).history, resumed.history);
  await assert.rejects(loadTraceEvents(tracer.path, { ignoreTruncatedTail: false }), /Invalid JSONL/);
  await appendFile(tracer.path, "\n" + before);
  await assert.rejects(loadTraceEvents(tracer.path), /Invalid JSONL/);
});

test("masking above low water summarizes the original model-visible content without raw tool values", async () => {
  const requests: ProviderRequest[] = [];
  const fast = new MockProvider("fast", request => {
    requests.push(request);
    return reply("summary");
  });
  const strong = new MockProvider("strong", [reply("done")]);
  const loop = new SmartAgentLoop({ pipeline, compaction, tier: "strong", systemPrompt: "s".repeat(1500),
    initialMessages: [assistant, observation("visible".repeat(200))],
    router: new ProviderRouter({ fast: [fast], strong: [strong] }) });
  assert.equal((await loop.run("next"))[0].stopReason, "completed");
  assert.equal(requests.length, 1);
  const transcript = requests[0].messages[0];
  assert.ok(transcript.role === "user");
  assert.ok(transcript.text.includes("visible".repeat(200)));
  assert.ok(!transcript.text.includes("raw-only"));
  assert.deepEqual(loop.history[0], user("[Compacted Context Checkpoint]\nsummary"));
});

test("failed summary masks even short observations, while cancellation settles no compaction", async () => {
  for (const abort of [false, true]) {
    const events: DeepReadonly<SessionEvent>[] = [];
    const fast = new MockProvider("fast", () => {
      if (abort) loop.interrupt();
      return { error: new Error("failed") };
    });
    const strong = new MockProvider("strong", [reply("done")]);
    const loop: SmartAgentLoop = new SmartAgentLoop({ pipeline, compaction,
      initialMessages: [user("x".repeat(3000)), assistant, observation("ok")],
      router: new ProviderRouter({ fast: [fast], strong: [strong] }), tier: "strong",
      onSessionEvent(event) { events.push(event); } });
    const [turn] = await loop.run("start");
    assert.equal(turn.stopReason, abort ? "interrupted" : "completed");
    assert.equal(events[0].type, "session/seed");
    assert.equal(JSON.stringify(replaySessionEvents(events).messages), JSON.stringify(loop.history));
    const event = events.find(item => item.type === "context/compacted");
    if (abort) assert.equal(event, undefined);
    else {
      assert.ok(event?.fallback && event.strategy === "observation_masking");
      assert.deepEqual(event.maskedToolCallIds, ["a"]);
      assert.equal(loop.history.at(-1)?.role, "assistant");
    }
  }
});

test("a high provider anchor with a small transcript needs neither summary nor masking", async () => {
  let summaries = 0;
  const fast = new MockProvider("fast", () => { summaries++; return reply("unexpected"); });
  const strong = new MockProvider("strong", [reply("small", 900), reply("done")]);
  const events: DeepReadonly<SessionEvent>[] = [];
  const loop = new SmartAgentLoop({ pipeline, compaction, tier: "strong",
    router: new ProviderRouter({ fast: [fast], strong: [strong] }), onSessionEvent(e) { events.push(e); } });
  await loop.run("first");
  await loop.run("second");
  assert.equal(summaries, 0);
  assert.ok(!events.some(e => e.type === "context/compacted"));
});

test("empty and oversized checkpoints are rejected until meaningful new material becomes compactable", async () => {
  for (const text of ["   ", "large".repeat(1000)]) {
    let attempts = 0;
    const fast = new MockProvider("fast", () => { attempts++; return reply(text); });
    const strong = new MockProvider("strong", () => reply("ok", 900));
    const events: DeepReadonly<SessionEvent>[] = [];
    const initial = user("x".repeat(3000));
    const loop = new SmartAgentLoop({ pipeline, compaction, initialMessages: [initial], tier: "strong",
      router: new ProviderRouter({ fast: [fast], strong: [strong] }), onSessionEvent(e) { events.push(e); } });
    for (const prompt of ["one", "two", "new".repeat(500)]) {
      assert.equal((await loop.run(prompt))[0].stopReason, "completed");
    }
    assert.equal(attempts, 1);
    await loop.run("next");
    assert.equal(attempts, 2);
    assert.deepEqual(loop.history[0], initial);
    assert.ok(!events.some(e => e.type === "context/compacted"));
    assert.equal(events.filter(e => e.type === "session/seed").length, 1);
  }
});

test("an ineffective summary is suppressed across short tool steps", async () => {
  let attempts = 0;
  const fast = new MockProvider("fast", () => { attempts++; return reply(""); });
  const strong = new MockProvider("strong", [{ chunks: [{ type: "tool-call", call }] },
    { chunks: [{ type: "tool-call", call }] }, reply("done")]);
  const tools = new ToolPipeline({ tools: [{ name: "sample", parameters: {}, description: "", executionMode: "readonly",
    execute: () => 1, output: { validate: Number, render: () => [{ type: "text", text: "ok" }] } }] });
  const loop = new SmartAgentLoop({ pipeline: tools, compaction: { contextWindow: 300, keepRecentGroups: 1 },
    initialMessages: [user("x".repeat(1600))], tier: "strong", router: new ProviderRouter({ fast: [fast], strong: [strong] }) });
  assert.equal((await loop.run("start"))[0].stopReason, "completed");
  assert.equal(attempts, 1);
});

test("masking targets indices across reused IDs and cannot be spoofed by a placeholder prefix", async () => {
  const events: DeepReadonly<SessionEvent>[] = [];
  const short = observation("short");
  const large = observation("[tool result omitted during compaction; tool=" + "x".repeat(4000));
  const loop = new SmartAgentLoop({ pipeline, compaction, initialMessages: [assistant, short, assistant, large],
    router: new ProviderRouter({ fast: [new MockProvider("main", [reply("done")])] }),
    onSessionEvent(e) { events.push(e); } });
  await loop.run("continue");
  const event = events.find(e => e.type === "context/compacted");
  assert.deepEqual(event?.maskedIndices, [3]);
  assert.deepEqual(loop.history[1], short);
  const masked = loop.history[3];
  assert.ok(masked.role === "tool" && masked.result.presentationMeta?.compacted === true);
  assert.equal(JSON.stringify(replaySessionEvents(events).messages), JSON.stringify(loop.history));
});

test("summary budget prevents a main request and failed event persistence leaves history intact", async () => {
  for (const fail of [false, true]) {
    let count = 0;
    const provider = new MockProvider("fast", () => { count++; return reply("summary", 20); });
    const initial = [user("x".repeat(3000))];
    const loop = new SmartAgentLoop({ pipeline, compaction, initialMessages: initial, maxTotalTokens: 20,
      router: new ProviderRouter({ fast: [provider] }), onSessionEvent(event) {
        if (fail && event.type === "context/compacted") throw new Error("trace failed");
      } });
    if (fail) {
      await assert.rejects(loop.run("start"), /trace failed/);
      assert.deepEqual(loop.history, [...initial, user("start")]);
    } else assert.equal((await loop.run("start"))[0].stopReason, "max_total_tokens");
    assert.equal(count, 1);
  }
});
