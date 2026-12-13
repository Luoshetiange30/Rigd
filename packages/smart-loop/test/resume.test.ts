import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { emptyUsage, JsonlTracer, loadTraceEvents, MockProvider, ProviderRouter, replaySessionEvents,
  SmartAgentLoop, ToolPipeline, type ProviderRequest, type SessionEvent } from "../src/index.js";

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "smart-resume-"));
  t.after(() => rm(dir, { recursive: true }));
  return dir;
}

const base = { sessionId: "example", at: 1, turnId: 1 };
const pipeline = new ToolPipeline({ tools: [] });
const reply = { chunks: [{ type: "text" as const, text: "answer" }] };

test("blank and whitespace CRLF records preserve physical error line numbers", async t => {
  const path = join(await directory(t), "blank.jsonl");
  const start = { ...base, type: "turn/start" };
  const prompt = { ...base, type: "user/message", source: "prompt", text: "hi" };
  const text = ["", JSON.stringify(start), "", "  \t ", JSON.stringify(prompt), "", "", ""].join("\r\n");
  await writeFile(path, text);
  assert.deepEqual(await loadTraceEvents(path, { ignoreTruncatedTail: false }), [start, prompt]);
  await appendFile(path, 'broken\r\n \t\r\n' + JSON.stringify(start));
  await assert.rejects(loadTraceEvents(path), /Invalid JSONL at line 8$/);
});

const interruptedMarkers = '{"type":"session/recov\n{"type":"session/recovered","reason":"truncated_tail","sessionId":"exam';

for (const [name, suffix] of [
  ["separator", "\n"],
  ["blank lines", "\r\n \t\r\n\n"],
  ["partial recovery marker", '\n{"type":"session/recovered","reason":"trunc'],
  ["partial marker after blank lines", '\n \n{"type":"session/recovered","reason":"truncated_tail","sessionId":"ex'],
  ["two consecutive interrupted recovery markers", "\n" + interruptedMarkers],
]) {
  test("restart after tail damage with " + name, async t => {
    const tracer = new JsonlTracer(base.sessionId, await directory(t));
    const prompt = { ...base, type: "user/message", source: "prompt", text: "kept" };
    const original = JSON.stringify(prompt) + '\n{"type":"assistant/mess' + suffix;
    await writeFile(tracer.path, original);
    await assert.rejects(loadTraceEvents(tracer.path, { ignoreTruncatedTail: false }), /line 2/);
    const router = new ProviderRouter({ fast: [new MockProvider("main", [reply])] });
    const loop = await SmartAgentLoop.fromTrace(tracer.path, { pipeline, router, onSessionEvent: tracer.append });
    assert.deepEqual(loop.history, [{ role: "user", text: "kept" }]);
    assert.equal((await loop.run("continue"))[0].stopReason, "completed");
    const physical = await readFile(tracer.path, "utf8");
    assert.ok(physical.startsWith(original));
    const events = await loadTraceEvents(tracer.path, { ignoreTruncatedTail: false });
    assert.equal(events[1].type, "session/recovered");
    assert.equal(events[2].type, "turn/start");
    assert.deepEqual(replaySessionEvents(events).messages, loop.history);
  });
}

test("every cut of a recovery marker is restartable", async t => {
  const path = join(await directory(t), "cuts.jsonl");
  const start = { ...base, type: "turn/start" };
  const marker = JSON.stringify({ type: "session/recovered", reason: "truncated_tail",
    sessionId: base.sessionId, turnId: 12, at: 123456789 });
  const damaged = JSON.stringify(start) + '\n{"type":"assistant/mess\n';
  for (let i = 0; i < marker.length; i++) {
    await writeFile(path, damaged + marker.slice(0, i));
    assert.deepEqual(await loadTraceEvents(path), [start], "cut " + i);
  }
});

test("unrelated damage and normal records cannot complete a partial recovery", async t => {
  const path = join(await directory(t), "broken.jsonl");
  const normal = JSON.stringify({ ...base, type: "turn/start" });
  for (const tail of ['{"type":"user/mess', '{"type":"session/recov\n' + normal,
    interruptedMarkers + "\nother damage", interruptedMarkers + "\n" + normal,
    '{"type":"session/recovered","reason":"truncated_tail",garbage', "other damage", normal]) {
    await writeFile(path, normal + "\n\nbroken\n \n" + tail);
    await assert.rejects(loadTraceEvents(path), /line 3$/);
  }
});

test("a void write tool settles a JSON null value and round-trips through a real trace", async t => {
  const tracer = new JsonlTracer(base.sessionId, await directory(t));
  const call = { id: "void", name: "write", args: {} };
  const router = new ProviderRouter({ fast: [new MockProvider("main", [
    { chunks: [{ type: "tool-call", call }] }, reply,
  ])] });
  let writes = 0;
  const tools = new ToolPipeline({ tools: [{ name: "write", description: "", parameters: {}, executionMode: "write",
    execute() { writes++; }, output: { validate: () => undefined,
      render: (_, value) => [{ type: "text", text: JSON.stringify(value) }] } }] });
  const loop = new SmartAgentLoop({ pipeline: tools, router, sessionId: base.sessionId, onSessionEvent: tracer.append });
  assert.equal((await loop.run("write"))[0].stopReason, "completed");
  assert.equal(writes, 1);
  const item = loop.history[2];
  assert.ok(item.role === "tool" && item.result.ok && Object.isFrozen(item.result));
  assert.equal(item.result.value, null);
  assert.equal(item.result.content[0].text, "null");
  const replay = replaySessionEvents(await loadTraceEvents(tracer.path));
  assert.deepEqual(replay.messages, loop.history);
  assert.equal(JSON.stringify(replay.messages), JSON.stringify(loop.history));
});

for (const tail of ["a crash fragment", "a crash fragment with a reused writer", "valid unterminated JSON"]) {
  test("append twice after " + tail, async t => {
    const truncated = tail !== "valid unterminated JSON";
    const reuse = tail.endsWith("reused writer");
    const dir = await directory(t);
    const writer = new JsonlTracer(base.sessionId, dir);
    const { path } = writer;
    const seed: SessionEvent = { ...base, type: "session/seed", messages: [{ role: "user", text: "seed" }] };
    const last = JSON.stringify({ ...base, type: "user/message", source: "prompt", text: "x".repeat(9000) });
    const original = JSON.stringify(seed) + "\n" + (truncated ? last.slice(0, -2) : last);
    if (reuse) {
      await writer.append(seed);
      await appendFile(path, last.slice(0, -2));
    } else await writeFile(path, original);
    const router = new ProviderRouter({ fast: [new MockProvider("main", [reply, reply])] });
    let prefix = original;
    for (const prompt of ["again", "once more"]) {
      const tracer = reuse && prompt === "again" ? writer : new JsonlTracer(base.sessionId, dir);
      const loop = await SmartAgentLoop.fromTrace(path, { pipeline, router, onSessionEvent: tracer.append });
      assert.equal((await loop.run(prompt))[0].stopReason, "completed");
      const physical = await readFile(path, "utf8");
      assert.ok(physical.startsWith(prefix));
      assert.ok(physical.startsWith(original + "\n"));
      prefix = physical;
      const events = await loadTraceEvents(path, { ignoreTruncatedTail: false });
      assert.equal(events.filter(e => e.type === "session/seed").length, 1);
      assert.equal(events.filter(e => e.type === "session/recovered").length, truncated ? 1 : 0);
      assert.equal(JSON.stringify(replaySessionEvents(events).messages), JSON.stringify(loop.history));
    }
  });
}

test("seed precedes the first turn once and survives summary and resume", async t => {
  const tracer = new JsonlTracer(base.sessionId, await directory(t));
  const router = new ProviderRouter({ fast: [new MockProvider("main", [reply, reply, reply])] });
  const options = { router, pipeline, onSessionEvent: tracer.append, compaction: { contextWindow: 500, keepRecentGroups: 1 } };
  const loop = new SmartAgentLoop({ ...options, sessionId: base.sessionId, initialMessages: [{ role: "user", text: "x".repeat(3000) }] });
  await loop.run("start");
  const resumed = await SmartAgentLoop.fromTrace(tracer.path, options);
  assert.deepEqual(resumed.history, loop.history);
  await resumed.run("again");
  const events = await loadTraceEvents(tracer.path);
  assert.ok(events[0].type === "session/seed" && Object.isFrozen(events[0].messages[0]));
  assert.equal(events.filter(e => e.type === "session/seed").length, 1);
  assert.ok(events.some(e => e.type === "context/compacted" && e.strategy === "llm_summary"));
  assert.equal(JSON.stringify(replaySessionEvents(events).messages), JSON.stringify(resumed.history));
});

test("resume closes only unresolved calls before prompting without executing writes", async t => {
  const tracer = new JsonlTracer(base.sessionId, await directory(t));
  const calls = ["a", "b"].map(id => ({ id, name: "write", args: {} }));
  await tracer.append({ ...base, type: "assistant/message", step: 3, calls, text: "", provider: "main",
    usage: emptyUsage(), fallbacks: [] });
  await tracer.append({ ...base, type: "tool/result", step: 3, result: { call: calls[0], ok: true,
    startedAt: 1, latencyMs: 1, value: 1, content: [{ type: "text", text: "written" }] } });
  let writes = 0;
  const tools = new ToolPipeline({ tools: [{ name: "write", description: "", parameters: {}, executionMode: "write",
    execute: () => ++writes, output: { validate: Number, render: () => [] } }] });
  const requests: ProviderRequest[] = [];
  const router = new ProviderRouter({ fast: [new MockProvider("main", req => { requests.push(req); return reply; })] });
  const loop = await SmartAgentLoop.fromTrace(tracer.path, { pipeline: tools, router, onSessionEvent: tracer.append });
  await loop.run("next");
  assert.equal(writes, 0);
  const messages = requests[0].messages;
  assert.deepEqual(messages.map(m => m.role), ["assistant", "tool", "tool", "user"]);
  assert.ok(messages[1].role === "tool" && messages[1].result.ok);
  assert.ok(messages[2].role === "tool" && !messages[2].result.ok);
  assert.equal(messages[2].result.call.id, "b");
  assert.equal(messages[2].result.errorCode, "interrupted");
  assert.equal(messages[2].result.error, "Session interrupted before tool result was recorded");
  const events = await loadTraceEvents(tracer.path);
  assert.ok(events[2].type === "tool/result" && events[2].turnId === 1 && events[2].step === 3);
  assert.equal(JSON.stringify(replaySessionEvents(events).messages), JSON.stringify(loop.history));
});

test("validation rejects illegal recovery markers and malformed events at their exact line", async t => {
  const path = join(await directory(t), "trace.jsonl");
  const start: SessionEvent = { ...base, type: "turn/start" };
  const prefix = JSON.stringify(start) + "\n";
  for (const marker of [{ reason: "wrong" }, { reason: "truncated_tail", sessionId: "other" }]) {
    await writeFile(path, prefix + '{"partial":\n' + JSON.stringify({ ...base, type: "session/recovered", ...marker }) + "\n");
    await assert.rejects(loadTraceEvents(path), /line 2/);
  }
  const compaction = { ...base, type: "context/compacted", step: 1, strategy: "llm_summary",
    fallback: false, beforeTokens: 10, afterTokens: 5, summary: "summary", keptCount: 0, compactedCount: 1 };
  for (const invalid of [{ ...base, type: "unknown" }, { ...base, type: "assistant/message" },
    { ...base, type: "tool/result", step: 1, result: {} }, { ...base, type: "session/seed", messages: [{}] },
    compaction, { ...compaction, compactedCount: -1, keptCount: 1 }, { ...compaction, compactedCount: 0.5 }]) {
    await writeFile(path, prefix);
    await appendFile(path, JSON.stringify(invalid) + "\n");
    await assert.rejects(loadTraceEvents(path), /line 2/);
    assert.throws(() => replaySessionEvents([start, invalid as SessionEvent]), /line 2/);
  }
});
