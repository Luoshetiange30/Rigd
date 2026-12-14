import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { COMPACTION_SYSTEM_PROMPT, ContextCompactor, createSubagentTools, JsonlTracer, loadTraceEvents,
  MockProvider, MonotonicGuardRegistry, PluginHost,
  ProviderRouter, SmartAgentLoop, ToolPipeline, type ProviderRequest, type RegisteredTool,
  type SubagentRole } from "../src/index.js";

const researcher: SubagentRole = { name: "research", description: "Read", executionMode: "readonly",
  allowedTools: ["read"], systemPrompt: "Isolated review" };
const writer: SubagentRole = { ...researcher, name: "writer", allowedTools: ["write"], executionMode: "write" };
const tools: RegisteredTool[] = [researcher, writer].map(role => ({
  name: role.allowedTools[0], description: "", parameters: {}, executionMode: role.executionMode,
  execute: () => "ok", output: { validate: value => value, render: () => [] },
}));
const call = (task: string, role = researcher) => ({ id: task, name: "spawn_" + role.executionMode + "_subagent",
  args: { task, role: role.name } });
const options = { tools, parentSessionId: "parent", roles: [researcher, writer],
  router: new ProviderRouter({ fast: [new MockProvider("mock", [])] }) };
const signal = new AbortController().signal;

test("role validation and depth limits", () => {
  for (const allowedTools of [["unknown"], ["write"]]) {
    assert.throws(() => createSubagentTools({ ...options, roles: [{ ...researcher, allowedTools }] }));
  }
  assert.throws(() => createSubagentTools({ ...options, roles: [researcher, researcher] }), /duplicate/);
  for (const maxDepth of [-1, 0.5, Infinity]) assert.throws(() => createSubagentTools({ ...options, maxDepth }));
  assert.deepEqual(createSubagentTools({ ...options, maxDepth: 0 }), []);
});

test("isolated readonly fan-out, write barrier, linked traces and inclusive parent accounting", async t => {
  const traceDirectory = await mkdtemp(join(tmpdir(), "child-traces-"));
  t.after(() => rm(traceDirectory, { recursive: true, force: true }));
  const tracer = new JsonlTracer("parent", traceDirectory);
  const requests: ProviderRequest[] = [];
  const times = new Map<string, { start: number; end: number }>();
  const provider = new MockProvider("child", async request => {
    requests.push(request);
    const first = request.messages[0];
    const start = performance.now();
    await setTimeout(60);
    if (first.role === "user") times.set(first.text, { start, end: performance.now() });
    return { chunks: [{ type: "text", text: "summary" },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 4 } }] };
  });
  const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, traceDirectory,
    router: new ProviderRouter({ fast: [provider] }) }) });
  const calls = [call("a"), call("b"), call("c", writer), call("d")];
  const parent = new MockProvider("parent", [
    { chunks: [...calls.map(call => ({ type: "tool-call" as const, call })),
      { type: "usage", usage: { inputTokens: 2, outputTokens: 1 } }] },
    { chunks: [{ type: "text", text: "finished" }] },
  ]);
  const loop = new SmartAgentLoop({ sessionId: "parent", pipeline, router: new ProviderRouter({ fast: [parent] }),
    systemPrompt: "parent only", onSessionEvent: tracer.append });
  const [summary] = await loop.run("private context");
  assert.equal(summary.stopReason, "completed");
  assert.deepEqual([summary.inputTokens, summary.outputTokens, summary.cachedInputTokens], [42, 13, 16]);
  const [a, b, c, d] = calls.map(call => times.get(call.id)!);
  assert.ok(Math.max(a.start, b.start) < Math.min(a.end, b.end));
  assert.ok(Math.max(a.end, b.end) <= c.start && c.end <= d.start);
  for (const request of requests) {
    assert.equal(request.messages.length, 1);
    const first = request.messages[0];
    assert.ok(first.role === "user" && times.has(first.text));
    assert.equal(request.systemPrompt, researcher.systemPrompt);
    assert.deepEqual(request.tools.map(tool => tool.name), [first.text === "c" ? "write" : "read"]);
  }
  const results = (await loadTraceEvents(tracer.path)).filter(event => event.type === "tool/result");
  assert.equal(results.length, 4);
  const ids = new Set<string>();
  for (const { result } of results) {
    assert.equal(result.content[0].text, "summary");
    const meta = result.presentationMeta?.subagent as Record<string, string>;
    assert.equal(meta.parentCallId, result.call.id);
    assert.equal(meta.parentSessionId, "parent");
    const events = await loadTraceEvents(meta.tracePath);
    const start = events[0];
    assert.ok(start.type === "turn/start" && start.parentSessionId === "parent" && start.parentCallId === result.call.id);
    assert.equal(events.at(-1)?.type, "turn/end");
    assert.ok(events.every(event => event.sessionId === meta.sessionId));
    ids.add(meta.sessionId);
  }
  assert.equal(ids.size, 4);
});

test("nested delegation cannot escalate roles and inherits guards at the cutoff", async () => {
  const guards = new MonotonicGuardRegistry();
  guards.register(() => ({ kind: "deny", reason: "inherited" }));
  const seen: string[][] = [];
  const provider = new MockProvider("nested", (request, i) => {
    seen.push(request.tools.map(tool => tool.name));
    if (!i) return { chunks: [{ type: "tool-call", call: call("nested") }] };
    if (i === 1) return { chunks: [{ type: "tool-call", call: { name: "read", args: {}, id: "read" } }] };
    const last = request.messages.at(-1);
    return { chunks: [{ type: "text", text: last?.role === "tool" ? last.result.content[0].text : "missing" }] };
  });
  // Allow delegation itself while denying the leaf operation.
  const inherited = new MonotonicGuardRegistry();
  inherited.register(ctx => ctx.call.name === "read" ? guards.check(ctx) : undefined);
  const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, guards: inherited, maxDepth: 2,
    router: new ProviderRouter({ fast: [provider] }) }) });
  const [result] = await pipeline.run([call("outer")], signal);
  assert.equal(result.content[0].text, "inherited");
  assert.deepEqual(seen, [["read", "spawn_readonly_subagent"], ["read"], ["read"], ["read", "spawn_readonly_subagent"]]);
});

test("role limits stop child turns and report usage without leaking tool output", async () => {
  for (const limit of [{ maxSteps: 1 }, { maxTotalTokens: 10 }]) {
    const provider = new MockProvider("limited", [{ chunks: [
      { type: "tool-call", call: { id: "1", name: "read", args: {} } },
      { type: "usage", usage: { inputTokens: 8, outputTokens: 2 } },
    ] }]);
    const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options,
      roles: [{ ...researcher, ...limit }], router: new ProviderRouter({ fast: [provider] }) }) });
    const [result] = await pipeline.run([call("bounded")], signal);
    const reason = limit.maxSteps ? "max_steps" : "max_total_tokens";
    assert.equal(result.content[0].text, "Subagent stopped: " + reason);
    assert.ok(Object.isFrozen(result.presentationMeta?.subagent));
    const meta = result.presentationMeta?.subagent as Record<string, unknown>;
    assert.deepEqual([meta.steps, meta.inputTokens, meta.outputTokens, meta.stopReason], [1, 8, 2, reason]);
  }
});

test("parent interrupt drains a running child tool before returning", { timeout: 5000 }, async t => {
  const traceDirectory = await mkdtemp(join(tmpdir(), "abort-traces-"));
  t.after(() => rm(traceDirectory, { recursive: true, force: true }));
  const started = Promise.withResolvers<void>();
  let drained = false;
  const childTool: RegisteredTool = { ...tools[0], async execute(_, { signal }) {
    started.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    await setTimeout(10);
    drained = true;
  } };
  const child = new MockProvider("child", [{ chunks: [{ type: "usage", usage: { inputTokens: 9 } },
    { type: "tool-call", call: { id: "x", name: "read", args: {} } }] }]);
  const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, traceDirectory, roles: [researcher], tools: [childTool],
    router: new ProviderRouter({ fast: [child] }) }) });
  const parent = new MockProvider("parent", [{ chunks: [{ type: "tool-call", call: call("cancel") }] }]);
  const tracer = new JsonlTracer("parent", traceDirectory);
  const loop = new SmartAgentLoop({ sessionId: "parent", pipeline, router: new ProviderRouter({ fast: [parent] }),
    onSessionEvent: tracer.append });
  const running = loop.run("start");
  await started.promise;
  assert.ok(loop.interrupt());
  assert.equal((await running)[0].stopReason, "interrupted");
  assert.ok(drained);
  const result = loop.history.find(message => message.role === "tool")!.result;
  assert.ok(!result.ok && result.errorCode === "aborted");
  const meta = result.presentationMeta?.subagent as Record<string, unknown>;
  assert.ok(Object.isFrozen(meta));
  assert.deepEqual([meta.parentCallId, meta.inputTokens, meta.stopReason], ["cancel", 9, "interrupted"]);
  const recorded = (await loadTraceEvents(tracer.path)).find(event => event.type === "tool/result")!;
  assert.deepEqual(recorded.result.presentationMeta?.subagent, meta);
  assert.equal((await loadTraceEvents(String(meta.tracePath))).at(-1)?.sessionId, meta.sessionId);
});

test("parent guard denials propagate with and without an explicit child registry", async () => {
  for (const explicit of [undefined, new MonotonicGuardRegistry()]) {
    let runs = 0;
    const provider = new MockProvider("child", (request, i) => {
      if (i === 0) return { chunks: [{ type: "tool-call", call: { name: "read", id: "leaf", args: {} } }] };
      const last = request.messages.at(-1);
      return { chunks: [{ type: "text", text: last?.role === "tool" ? last.result.content[0].text : "missing" }] };
    });
    const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, guards: explicit, roles: [researcher],
      tools: [{ ...tools[0], execute() { runs++; } }], router: new ProviderRouter({ fast: [provider] }) }) });
    pipeline.guards.register(({ call }) => call.name === "read" ? { kind: "deny", reason: "parent denied" } : undefined);
    const [result] = await pipeline.run([call("check")], signal);
    assert.equal(result.content[0].text, "parent denied");
    assert.equal(runs, 0);
  }
});

test("disposal revokes tools while direct and nested child model requests are pending", async () => {
  for (const maxDepth of [1, 2]) {
    const host = new PluginHost();
    let runs = 0;
    const dispose = await host.use({ name: "reader", setup(ctx) {
      ctx.registerTool({ ...tools[0], execute() { runs++; } });
    } });
    const provider = new MockProvider("child", async (request, i) => {
      if (i < maxDepth - 1) return { chunks: [{ type: "tool-call", call: call("nested") }] };
      if (i === maxDepth - 1) {
        await dispose();
        return { chunks: [{ type: "tool-call", call: { name: "read", id: "leaf", args: {} } }] };
      }
      const last = request.messages.at(-1);
      const text = last?.role !== "tool" ? "missing" : last.result.ok ? last.result.content[0].text : last.result.errorCode;
      return { chunks: [{ type: "text", text }] };
    });
    await host.use({ name: "delegate", setup(ctx) {
      for (const tool of createSubagentTools({ ...options, maxDepth, roles: [researcher], tools: () => host.tools,
        router: new ProviderRouter({ fast: [provider] }) })) ctx.registerTool(tool);
    } });
    const [result] = await host.createPipeline().run([call("outer")], signal);
    assert.equal(runs, 0);
    assert.equal(result.content[0].text, "unknown_tool");
  }
});

test("exhausted parent budget blocks initial and queued child requests", async () => {
  for (const maxTotalTokens of [10, 15]) {
    let requests = 0;
    const child = new MockProvider("child", () => {
      requests++;
      return { chunks: [{ type: "usage", usage: { inputTokens: 5 } },
        { type: "tool-call", call: { name: "read", id: "leaf", args: {} } }] };
    });
    const parent = new MockProvider("parent", [{ chunks: [{ type: "usage", usage: { inputTokens: 10 } },
      { type: "tool-call", call: call("first") }, { type: "tool-call", call: call("second") }] }]);
    const pipeline = new ToolPipeline({ maxConcurrency: 1, tools: createSubagentTools({ ...options,
      router: new ProviderRouter({ fast: [child] }) }) });
    const loop = new SmartAgentLoop({ maxTotalTokens, pipeline, router: new ProviderRouter({ fast: [parent] }) });
    const [summary] = await loop.run("bounded");
    assert.equal(summary.stopReason, "max_total_tokens");
    assert.equal(summary.inputTokens, maxTotalTokens);
    assert.equal(requests, maxTotalTokens === 10 ? 0 : 1);
    const results = loop.history.filter(item => item.role === "tool");
    assert.equal(results.length, 2);
    const last = results[1].result;
    assert.ok(!last.ok && last.errorCode === "max_total_tokens");
  }
});

test("subagent timeout keeps interrupted metadata", async () => {
  const provider = new MockProvider("slow", [{ delayMs: 3000, chunks: [{ type: "text", text: "late" }] }]);
  const pipeline = new ToolPipeline({ timeoutMs: 80, tools: createSubagentTools({ ...options,
    router: new ProviderRouter({ fast: [provider] }) }) });
  const [result] = await pipeline.run([call("slow")], signal);
  assert.ok(!result.ok && result.errorCode === "timeout");
  const meta = result.presentationMeta?.subagent as Record<string, unknown>;
  assert.equal(meta.stopReason, "interrupted");
  assert.equal(meta.parentCallId, "slow");
  assert.ok(Object.isFrozen(meta));
});

test("pre-abort, completion, request failure and cancellation do not leak listeners", async () => {
  for (const mode of ["pre-abort", "complete", "error", "cancel"]) {
    const controller = new AbortController();
    const { signal } = controller;
    const baseline = getEventListeners(signal, "abort").length;
    const started = Promise.withResolvers<void>();
    let requests = 0;
    const provider = new MockProvider("child", () => {
      requests++;
      started.resolve();
      if (mode === "error") return { error: new Error("request failed") };
      return { delayMs: mode === "cancel" ? 3000 : 0, chunks: [{ type: "text", text: "done" }] };
    });
    const [spawn] = createSubagentTools({ ...options, router: new ProviderRouter({ fast: [provider] }) });
    if (mode === "pre-abort") controller.abort();
    const running = Promise.resolve(spawn.execute(call("task").args, { signal }));
    if (mode === "pre-abort") {
      await assert.rejects(running, { name: "AbortError" });
      assert.equal(requests, 0);
    } else {
      if (mode === "cancel") {
        await started.promise;
        controller.abort();
      }
      const result = await running as { subagent: { stopReason: string } };
      assert.equal(result.subagent.stopReason, mode === "cancel" ? "interrupted" : mode === "error" ? "request_error" : "completed");
    }
    assert.equal(getEventListeners(signal, "abort").length, baseline);
  }
});

test("parallel siblings share usage before either child settles", { timeout: 5000 }, async () => {
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  let requests = 0;
  const read = { ...tools[0], async execute() {
    if (++reads === 2) gate.resolve();
    await gate.promise;
    return "done";
  } };
  const child = new MockProvider("child", () => {
    requests++;
    return { chunks: [{ type: "usage", usage: { inputTokens: 5 } },
      { type: "tool-call", call: { name: "read", id: "leaf", args: {} } }] };
  });
  const parent = new MockProvider("parent", [{ chunks: [
    { type: "tool-call", call: call("left") }, { type: "tool-call", call: call("right") },
  ] }]);
  const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, tools: [read], roles: [researcher],
    router: new ProviderRouter({ fast: [child] }) }) });
  const loop = new SmartAgentLoop({ pipeline, router: new ProviderRouter({ fast: [parent] }), maxTotalTokens: 10 });
  const [summary] = await loop.run("parallel");
  assert.equal(summary.stopReason, "max_total_tokens");
  assert.equal(summary.inputTokens, 10);
  assert.equal(reads, 2);
  assert.equal(requests, 2);
});

test("signal-only middleware retains parent policy, call linkage and live token accounting", async () => {
  let executed = 0;
  let requests = 0;
  const child = new MockProvider("child", () => {
    requests++;
    return { chunks: [{ type: "usage", usage: { inputTokens: 4, outputTokens: 1 } },
      { type: "tool-call", call: { name: "read", args: {}, id: "leaf" } }] };
  });
  const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, roles: [researcher],
    tools: [{ ...tools[0], execute() { executed++; } }], router: new ProviderRouter({ fast: [child] }) }) });
  pipeline.hooks.on("tools/execute", ({ run, ...context }) => ({
    ...context, run: ({ signal }) => run({ signal }),
  }));
  let denials = 0;
  pipeline.guards.register(context => {
    if (context.call.name === "read") {
      denials++;
      return { kind: "deny", reason: "parent guard" };
    }
  });
  const parent = new MockProvider("parent", [{ chunks: [{ type: "usage", usage: { inputTokens: 3 } },
    { type: "tool-call", call: call("linked") }] }]);
  const loop = new SmartAgentLoop({ pipeline, maxTotalTokens: 8, router: new ProviderRouter({ fast: [parent] }) });
  const [summary] = await loop.run("check");
  const result = loop.history.find(message => message.role === "tool")!.result;
  const meta = result.presentationMeta?.subagent as Record<string, unknown>;
  assert.deepEqual([requests, denials, executed], [1, 1, 0]);
  assert.deepEqual([summary.inputTokens, summary.outputTokens, summary.stopReason], [7, 1, "max_total_tokens"]);
  assert.deepEqual([meta.parentCallId, meta.stopReason], ["linked", "max_total_tokens"]);
});

test("availability methods keep their tool receiver through host and child registrations", async () => {
  const host = new PluginHost();
  let executions = 0;
  const reader: RegisteredTool = { ...tools[0], isAvailable() { return this.name === "read"; },
    execute() { executions++; return "ok"; } };
  await host.use({ name: "plugin", setup(ctx) { ctx.registerTool(reader); } });
  assert.equal(host.createPipeline().definitions[0].name, "read");
  for (const source of [[reader], () => host.tools]) {
    const child = new MockProvider("reader", [
      { chunks: [{ type: "tool-call", call: { name: "read", id: "leaf", args: {} } }] },
      { chunks: [{ type: "text", text: "done" }] },
    ]);
    const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, roles: [researcher],
      tools: source, router: new ProviderRouter({ fast: [child] }) }) });
    const [result] = await pipeline.run([call("read")], signal);
    assert.equal(result.content[0].text, "done");
  }
  assert.equal(executions, 2);
});

test("cancellation during presentation retains the original frozen child metadata", async () => {
  for (const stage of ["hook", "handler"]) {
    const controller = new AbortController();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const child = new MockProvider("child", [{ chunks: [
      { type: "usage", usage: { inputTokens: 12 } }, { type: "text", text: "done" },
    ] }]);
    const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options,
      router: new ProviderRouter({ fast: [child] }) }) });
    const wait = async (context: { presentationMeta?: Record<string, unknown> }) => {
      context.presentationMeta = { subagent: "unsettled change" };
      paused.resolve();
      await resume.promise;
    };
    if (stage === "hook") pipeline.hooks.on("tools/post-execute", wait);
    else pipeline.onPresentation(wait);
    const pending = pipeline.run([call("retain")], controller.signal);
    await paused.promise;
    controller.abort();
    const [result] = await pending;
    resume.resolve();
    assert.ok(!result.ok && result.errorCode === "aborted");
    const meta = result.presentationMeta?.subagent as Record<string, unknown>;
    assert.ok(Object.isFrozen(meta));
    assert.deepEqual([meta.parentCallId, meta.inputTokens, meta.stopReason], ["retain", 12, "completed"]);
  }
});

test("a sibling exhausting the shared budget before summarization prevents a compaction request",
  { timeout: 5000 }, async t => {
    const summarizing = Promise.withResolvers<void>();
    const exhausted = Promise.withResolvers<void>();
    let remaining = 10;
    let summaryRequests = 0;
    let mainRequests = 0;
    // Pause only at the point where the real planner has chosen LLM compaction.
    const plan = ContextCompactor.prototype.plan;
    t.mock.method(ContextCompactor.prototype, "plan", function (this: ContextCompactor,
      ...[step, messages, prompt, anchor, signal, summarize]: Parameters<typeof plan>) {
      return plan.call(this, step, messages, prompt, anchor, signal, async (tier, transcript) => {
        summarizing.resolve();
        await exhausted.promise;
        return summarize(tier, transcript);
      });
    });
    const child = new MockProvider("siblings", async request => {
      if (request.systemPrompt === COMPACTION_SYSTEM_PROMPT) {
        summaryRequests++;
        return { chunks: [{ type: "text", text: "unexpected summary" }] };
      }
      mainRequests++;
      const first = request.messages[0];
      if (first.role === "user" && first.text === "A") {
        await summarizing.promise;
        return { chunks: [{ type: "usage", usage: { inputTokens: 10 } }, { type: "text", text: "done" }] };
      }
      return { chunks: [{ type: "tool-call", call: { name: "read", args: {}, id: "leaf" } }] };
    });
    const pipeline = new ToolPipeline({ tools: createSubagentTools({ ...options, roles: [researcher],
      compaction: { contextWindow: 64, keepRecentGroups: 1 }, router: new ProviderRouter({ fast: [child] }) }) });
    const [, second] = await pipeline.run([call("A"), call("B".repeat(512))], signal, undefined, usage => {
      remaining -= usage.inputTokens + usage.outputTokens;
      if (remaining === 0) exhausted.resolve();
    }, () => remaining);
    assert.equal(remaining, 0);
    assert.deepEqual([mainRequests, summaryRequests], [2, 0]);
    assert.equal((second.presentationMeta?.subagent as Record<string, unknown>).stopReason, "max_total_tokens");
  });
