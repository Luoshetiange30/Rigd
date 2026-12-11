import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlTracer, MockProvider, ProviderError, ProviderRouter, SmartAgentLoop, ToolPipeline, type AgentLiveEvent,
  type DeepReadonly, type ProviderRequest, type RegisteredTool, type SessionEvent } from "../src/index.js";

const reply = (text: string) => ({ chunks: [{ type: "text" as const, text }] });
const invoke = (name: string, id: number, args: unknown = {}) => ({
  type: "tool-call" as const, call: { id: String(id), name, args },
});
const single = (execute: RegisteredTool["execute"]): RegisteredTool => ({
  name: "sample", executionMode: "readonly", execute, description: "sample", parameters: { type: "object" },
  output: { validate: value => value, render: () => [{ type: "text", text: "done" }] },
});

test("live stream stays off the JSONL plane and failed attempts stay out of derived history", async t => {
  const dir = await mkdtemp(join(tmpdir(), "smart-loop-"));
  t.after(() => rm(dir, { recursive: true }));
  const tracer = new JsonlTracer("event-planes", dir);
  const live: DeepReadonly<AgentLiveEvent>[] = [];
  const provider = new MockProvider("mock", [
    { ...reply("partial"), error: new Error("failed midstream") },
    reply("settled"),
  ]);
  const loop = new SmartAgentLoop({ sessionId: tracer.sessionId, router: new ProviderRouter({ fast: [provider] }),
    pipeline: new ToolPipeline({ tools: [] }), onSessionEvent: tracer.append,
    onLiveEvent(event) { live.push(event); },
  });
  assert.equal((await loop.run("first"))[0].stopReason, "request_error");
  assert.equal((await loop.run("second"))[0].stopReason, "completed");
  assert.ok(live.some(event => event.type === "agent/assistant-stream" && event.chunk.type === "text" && event.chunk.text === "partial"));
  assert.deepEqual(loop.history.map(message => message.role === "tool" ? "" : message.text), ["first", "second", "settled"]);
  const persisted = (await readFile(tracer.path, "utf8")).trim().split("\n").map(line => JSON.parse(line) as SessionEvent);
  assert.deepEqual(persisted.map(event => event.type), [
    "turn/start", "user/message", "step/start", "assistant/attempt", "step/end", "turn/end",
    "turn/start", "user/message", "step/start", "assistant/message", "step/end", "turn/end",
  ]);
  assert.match(tracer.formatTurnSummary(1)!, /TTFT .*total .*1 steps/);
});

test("steer is claimed at the next pre-step and queue starts a new turn", async () => {
  const messages: ProviderRequest["messages"][] = [];
  const boundaries: string[] = [];
  const provider = new MockProvider("mock", (request, index) => {
    messages.push(request.messages);
    return index === 0 ? { chunks: [invoke("sample", 1)] } : reply("done");
  });
  const pipeline = new ToolPipeline({ tools: [single(() => {
    assert.ok(loop.steer("same turn"));
    loop.queue("next turn");
    return "ok";
  })] });
  pipeline.hooks.on("agent/pre-step", ({ turnId, step }) => { boundaries.push(turnId + "/" + step); });
  const loop = new SmartAgentLoop({ router: new ProviderRouter({ fast: [provider] }), pipeline,
    onLiveEvent(event) {
      if (event.type === "agent/inbox/claimed") boundaries.push(event.kind + "/" + event.turnId);
    },
  });
  const result = await loop.run("start");
  assert.deepEqual(result.map(turn => turn.steps), [2, 1]);
  assert.deepEqual(boundaries, ["1/1", "steer/1", "1/2", "queue/2", "2/1"]);
  assert.deepEqual(messages.map(history => history.filter(message => message.role === "user").map(message => message.text)),
    [["start"], ["start", "same turn"], ["start", "same turn", "next turn"]]);
});

test("interrupt cancels the active request and a queued turn uses a fresh signal", async () => {
  const events: DeepReadonly<SessionEvent>[] = [];
  const provider = new MockProvider("mock", [reply("partial"), reply("queued response")]);
  const loop = new SmartAgentLoop({ router: new ProviderRouter({ fast: [provider] }),
    pipeline: new ToolPipeline({ tools: [] }),
    onSessionEvent(event) { events.push(event); },
    onLiveEvent(event) {
      if (event.type === "agent/assistant-stream" && event.turnId === 1) {
        loop.queue("queued");
        loop.interrupt();
      }
    },
  });
  assert.deepEqual((await loop.run("start")).map(summary => summary.stopReason), ["interrupted", "completed"]);
  assert.ok(events.some(event => event.type === "assistant/attempt" && event.aborted && event.turnId === 1));
  assert.ok(!events.some(event => event.type === "assistant/message" && event.turnId === 1));
});

test("a fallback attempt is persisted before the successful assistant message", async () => {
  const events: DeepReadonly<SessionEvent>[] = [];
  const primary = new MockProvider("primary", [{ ...reply("discard"), error: new ProviderError("busy", 503) }]);
  const backup = new MockProvider("backup", [reply("settled")]);
  const loop = new SmartAgentLoop({ router: new ProviderRouter({ fast: [primary, backup] }),
    pipeline: new ToolPipeline({ tools: [] }), onSessionEvent(event) { events.push(event); },
  });
  assert.equal((await loop.run("start"))[0].stopReason, "completed");
  const attempt = events.find(event => event.type === "assistant/attempt");
  const message = events.find(event => event.type === "assistant/message");
  assert.ok(attempt && message);
  assert.ok(events.indexOf(attempt) < events.indexOf(message));
  assert.deepEqual(attempt.fallback, { from: "primary", to: "backup", reason: "server_error" });
  assert.deepEqual(message.fallbacks, [attempt.fallback]);
  assert.equal(message.text, "settled");
});

test("circuit breaker canonicalizes nested arguments, injects reflection and stops on the third hit", async () => {
  for (const enabled of [false, true]) {
    const prompts: string[][] = [];
    const provider = new MockProvider("mock", (request, index) => {
      prompts.push(request.messages.filter(message => message.role === "user").map(message => message.text));
      const args = index % 2 ? { b: 1, a: { y: 2, x: 3 } } : { a: { x: 3, y: 2 }, b: 1 };
      return { chunks: [invoke("sample", index, args), { type: "usage", usage: { inputTokens: 10, outputTokens: 2 } }] };
    });
    const loop = new SmartAgentLoop({ router: new ProviderRouter({ fast: [provider] }),
      pipeline: new ToolPipeline({ tools: [single(() => { throw new Error("always fails"); })] }),
      maxSteps: 5, circuitBreaker: enabled,
    });
    const [turn] = await loop.run("try tool");
    assert.equal(turn.steps, enabled ? 3 : 5);
    assert.equal(turn.inputTokens + turn.outputTokens, enabled ? 36 : 60);
    assert.equal(turn.stopReason, enabled ? "circuit_breaker" : "max_steps");
    assert.equal(prompts[2].some(text => text.includes("failed twice")), enabled);
  }
});

test("token guard prevents another request and closes the current step", async () => {
  const provider = new MockProvider("mock", [{ chunks: [
    invoke("sample", 1), { type: "usage", usage: { inputTokens: 8, outputTokens: 2, cachedInputTokens: 3 } },
  ] }]);
  const loop = new SmartAgentLoop({ router: new ProviderRouter({ fast: [provider] }),
    pipeline: new ToolPipeline({ tools: [single(() => "ok")] }), maxTotalTokens: 10,
  });
  const [turn] = await loop.run("try tool");
  assert.equal(turn.steps, 1);
  assert.equal(turn.cachedInputTokens, 3);
  assert.equal(turn.stopReason, "max_total_tokens");
  assert.equal(loop.history.at(-1)?.role, "tool");
});

test("turn-stopping feedback continues natural completion once within the step limit", async () => {
  const requests: ProviderRequest["messages"][] = [];
  const stoppingSteps: number[] = [];
  const provider = new MockProvider("mock", (request, index) => {
    requests.push(request.messages);
    return reply(index === 0 ? "Initial answer" : "Revised answer");
  });
  const pipeline = new ToolPipeline({ tools: [] });
  pipeline.hooks.on("agent/turn-stopping", async context => {
    assert.equal(context.reason, "completed");
    stoppingSteps.push(context.step);
    return { ...context, continueWith: context.step === 1 ? "Revise the first answer" : "Over the step limit" };
  });
  const events: DeepReadonly<SessionEvent>[] = [];
  const loop = new SmartAgentLoop({
    router: new ProviderRouter({ fast: [provider] }), pipeline, maxSteps: 2,
    onSessionEvent(event) { events.push(event); },
  });
  const [turn] = await loop.run("Start");
  assert.deepEqual(stoppingSteps, [1, 2]);
  assert.equal(turn.steps, 2);
  assert.equal(turn.stopReason, "completed");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].at(-1), { role: "user", text: "Revise the first answer" });
  assert.deepEqual(events.filter(event => event.type === "user/message")
    .filter(event => event.source === "reflection").map(event => event.text), ["Revise the first answer"]);
});

test("reported usage from a failed attempt can exhaust the budget before fallback", async () => {
  const primary = new MockProvider("primary", [{
    chunks: [{ type: "usage", usage: { inputTokens: 8, outputTokens: 2 } }],
    error: new ProviderError("busy", 503),
  }]);
  const backup = new MockProvider("backup", () => assert.fail("Budget exhausted"));
  const loop = new SmartAgentLoop({ router: new ProviderRouter({ fast: [primary, backup] }),
    pipeline: new ToolPipeline({ tools: [] }), maxTotalTokens: 10,
  });
  const [turn] = await loop.run("start");
  assert.equal(turn.stopReason, "max_total_tokens");
  assert.equal(turn.inputTokens + turn.outputTokens, 10);
});

