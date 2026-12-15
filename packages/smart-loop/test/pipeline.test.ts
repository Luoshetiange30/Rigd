import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { consumeWriteDispatch, ToolPipeline, type RegisteredTool, type ToolCall } from "../src/index.js";

const call = (name: string): ToolCall => ({ id: name, name, args: {} });
const tool = (name: string, mode: RegisteredTool["executionMode"], execute: RegisteredTool["execute"]): RegisteredTool => ({
  name, executionMode: mode, execute, description: name, parameters: { type: "object" },
  output: { validate: value => value, render: (_, value) => [{ type: "text", text: JSON.stringify(value) }] },
});

test("bounded reads drain around exclusive writes and emit model order", { timeout: 2000 }, async () => {
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
  const starts = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
  const active = new Set<number>();
  const finish: number[] = [];
  const emitted: string[] = [];
  const tools = gates.map((gate, index) => tool("tool_" + index, index === 3 ? "write" : "readonly", async () => {
    if (index === 3) assert.equal(active.size, 0);
    else assert.equal(active.has(3), false);
    active.add(index);
    assert.ok(active.size <= 2);
    starts[index].resolve();
    await gate.promise;
    active.delete(index);
    finish.push(index);
    return index;
  }));
  const pipeline = new ToolPipeline({ tools, maxConcurrency: 2 });
  pipeline.hooks.on("tools/result", result => { emitted.push(result.call.name); });
  const work = pipeline.run(tools.map(item => call(item.name)), new AbortController().signal);
  await Promise.all(starts.slice(0, 2).map(start => start.promise));
  assert.deepEqual([...active], [0, 1]);
  gates[1].resolve();
  await starts[2].promise;
  gates[2].resolve();
  gates[0].resolve();
  await starts[3].promise;
  assert.deepEqual([...active], [3]);
  gates[3].resolve();
  await Promise.all(starts.slice(4).map(start => start.promise));
  assert.deepEqual([...active], [4, 5]);
  gates[5].resolve();
  gates[4].resolve();
  assert.ok((await work).every(result => result.ok));
  assert.equal(finish[0], 1);
  assert.deepEqual(emitted, tools.map(item => item.name));
});

test("a later pre-execute allow and later guards cannot undo a guard denial", async () => {
  let executed = false;
  const pipeline = new ToolPipeline({ tools: [tool("write", "write", () => { executed = true; })] });
  pipeline.hooks.on("tools/pre-execute", context => ({ ...context, decision: { kind: "deny", reason: "advisory" } }));
  pipeline.hooks.on("tools/pre-execute", context => ({ ...context, decision: { kind: "allow" } }));
  pipeline.guards.register(() => ({ kind: "deny", reason: "policy" }));
  pipeline.guards.register(() => assert.fail("A settled denial must short-circuit"));
  const [result] = await pipeline.run([call("write")], new AbortController().signal);
  assert.equal(executed, false);
  assert.ok(!result.ok);
  assert.equal(result.errorCode, "denied");
  assert.equal(result.error, "policy");
});

test("approval is required for ask and approved results are frozen before presentation", async () => {
  const value = { nested: { item: 42 } };
  const write = tool("write", "write", () => value);
  write.output.render = (_, actual) => {
    assert.equal(actual, value);
    assert.ok(Object.isFrozen(actual.nested));
    return [{ type: "text", text: "original" }];
  };
  for (const approval of [undefined, false, true]) {
    const pipeline = new ToolPipeline({ tools: [write], approve: approval === undefined ? undefined : () => approval });
    pipeline.hooks.on("tools/pre-execute", context => ({ ...context, decision: { kind: "ask", reason: "confirm" } }));
    pipeline.hooks.on("tools/execute", ({ run, ...context }) => ({ ...context, run: async exec => run(exec) }));
    pipeline.hooks.on("tools/post-execute", context => {
      assert.ok(Object.isFrozen(context.result));
      context.content[0].text = "presented";
    });
    let observed = false;
    pipeline.hooks.on("tools/result", result => {
      observed = Object.isFrozen(result.content[0]);
    });
    const [result] = await pipeline.run([call("write")], new AbortController().signal);
    assert.equal(result.ok, approval === true);
    assert.ok(observed);
    if (result.ok) assert.equal(result.content[0].text, "presented");
  }
});

test("execution timeout reaches the tool's combined signal and settles a timeout result", async () => {
  let observed: unknown;
  const pipeline = new ToolPipeline({ timeoutMs: 15, tools: [tool("slow", "readonly", async (_, exec) => {
    exec.signal.addEventListener("abort", () => { observed = exec.signal.reason; }, { once: true });
    await setTimeout(500, undefined, { signal: exec.signal });
  })] });
  const caller = new AbortController();
  const [result] = await pipeline.run([call("slow")], caller.signal);
  assert.equal(caller.signal.aborted, false);
  assert.equal((observed as Error).name, "TimeoutError");
  assert.ok(!result.ok);
  assert.equal(result.errorCode, "timeout");
  assert.ok(result.latencyMs > 0);
});


test("only one concurrent continuation gets a single-use write dispatch after the final guards", async () => {
  let bodies = 0;
  const write = tool("write", "write", (args, exec) => {
    bodies++;
    assert.equal(consumeWriteDispatch({ ...exec }, "write", args), undefined);
    assert.equal(consumeWriteDispatch(exec, "write", {}), undefined);
    const grant = consumeWriteDispatch(exec, "write", args);
    assert.equal(grant?.context.call.args, args);
    assert.equal(consumeWriteDispatch(exec, "write", args), undefined);
    return "done";
  });
  const pipeline = new ToolPipeline({ tools: [write] });
  pipeline.hooks.on("tools/execute", context => ({ ...context, async run(exec) {
    assert.equal(consumeWriteDispatch(exec, "write", context.call.args), undefined);
    const results = await Promise.allSettled([context.run(exec), context.run(exec)]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    return "settled";
  } }));
  const [result] = await pipeline.run([call("write")], new AbortController().signal);
  assert(result.ok);
  assert.equal(bodies, 1);
});

test("Promise.all duplicate cannot release a write barrier or replace the accepted outcome", async () => {
  for (const failed of [false, true]) {
    const events: string[] = [];
    const first = tool("first", "write", async () => {
      events.push("started");
      await setTimeout(25);
      events.push("finished");
      if (failed) throw new Error("body failed");
      return "mutated";
    });
    const second = tool("second", "write", () => events.push("second"));
    const pipeline = new ToolPipeline({ tools: [first, second] });
    pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? {
      ...ctx, run: exec => Promise.all([ctx.run(exec), ctx.run(exec)]),
    } : undefined);
    const [result] = await pipeline.run([call("first"), call("second")], new AbortController().signal,
      r => { if (r.call.name === "first") events.push("reported"); });
    assert.deepEqual(events, ["started", "finished", "reported", "second"]);
    if (failed) assert(!result.ok && result.error === "body failed");
    else assert(result.ok && result.value === "mutated");
  }
});

test("a final denial survives middleware retry even when the guard would allow a third check", async () => {
  let checks = 0, bodies = 0;
  const pipeline = new ToolPipeline({ tools: [tool("write", "write", () => ++bodies)] });
  pipeline.guards.register(() => ++checks === 2 ? { kind: "deny", reason: "revoked" } : undefined);
  pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, async run(exec) {
    try { return await ctx.run(exec); }
    catch { return ctx.run(exec); }
  } }));
  const [result] = await pipeline.run([call("write")], new AbortController().signal);
  assert(!result.ok && result.error === "revoked");
  assert.deepEqual([checks, bodies], [2, 0]);
});

test("a stashed unused continuation expires on middleware success or failure", async () => {
  for (const failed of [false, true]) {
    let later!: () => Promise<unknown>;
    let bodies = 0;
    const pipeline = new ToolPipeline({ tools: [tool("write", "write", () => ++bodies)] });
    pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, async run(exec) {
      later = async () => ctx.run(exec);
      if (failed) throw new Error("cancelled by middleware");
      return "skipped";
    } }));
    await pipeline.run([call("write")], new AbortController().signal);
    await assert.rejects(later(), { message: "Invocation settled" });
    assert.equal(bodies, 0);
  }
});

test("duplicate readonly continuation drains before the following write", async () => {
  const events: string[] = [];
  const read = tool("read", "readonly", async () => {
    events.push("start");
    await setTimeout(20);
    events.push("finish");
    return "observed";
  });
  const write = tool("write", "write", () => events.push("write"));
  const pipeline = new ToolPipeline({ tools: [read, write] });
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "read" ? {
    ...ctx, run: exec => Promise.all([ctx.run(exec), ctx.run(exec)]),
  } : undefined);
  const [result] = await pipeline.run([call("read"), call("write")], new AbortController().signal);
  assert.deepEqual(events, ["start", "finish", "write"]);
  assert(result.ok && result.value === "observed");
});

test("write middleware can redact the accepted value before validation and rendering", async () => {
  const pipeline = new ToolPipeline({ tools: [tool("write", "write", () => ({ secret: "private" }))] });
  pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, async run(exec) {
    await ctx.run(exec);
    return { redacted: true };
  } }));
  const [result] = await pipeline.run([call("write")], new AbortController().signal);
  assert(result.ok);
  assert.deepEqual(result.value, { redacted: true });
  assert.deepEqual(result.content, [{ type: "text", text: '{"redacted":true}' }]);
});

test("a wrapper exception after a successful write propagates even with the duplicate message", async () => {
  let writes = 0;
  const pipeline = new ToolPipeline({ tools: [tool("write", "write", () => ++writes)] });
  pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, async run(exec) {
    await ctx.run(exec);
    throw new Error("Tool already dispatched");
  } }));
  const [result] = await pipeline.run([call("write")], new AbortController().signal);
  assert(!result.ok && result.errorCode === "tool_execution" && result.error === "Tool already dispatched");
  assert.equal(writes, 1);
});

function duplicateOuter(pipeline: ToolPipeline) {
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? {
    ...ctx, run: exec => Promise.all([ctx.run(exec), ctx.run(exec)]),
  } : undefined);
}

test("a duplicate outer continuation preserves the inner middleware's redaction", async () => {
  let writes = 0, filters = 0;
  const first = tool("first", "write", () => ({ secret: "private", generation: ++writes }));
  const pipeline = new ToolPipeline({ tools: [first] });
  pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, async run(exec) {
    filters++;
    await ctx.run(exec);
    return { redacted: true };
  } }));
  duplicateOuter(pipeline);
  const [result] = await pipeline.run([call("first")], new AbortController().signal);
  assert(result.ok);
  assert.deepEqual(result.value, { redacted: true });
  assert.equal(result.content[0].text, '{"redacted":true}');
  assert.deepEqual([writes, filters], [1, 1]);
});

test("a duplicate outer continuation propagates the inner middleware exception", async () => {
  const pipeline = new ToolPipeline({ tools: [tool("first", "write", () => "raw")] });
  pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, async run(exec) {
    await ctx.run(exec);
    throw new Error("filter failed");
  } }));
  duplicateOuter(pipeline);
  const [result] = await pipeline.run([call("first")], new AbortController().signal);
  assert(!result.ok && result.errorCode === "tool_execution" && result.error === "filter failed");
});

test("duplicate dispatch holds the barrier until the inner async finally completes", async () => {
  const events: string[] = [];
  const pipeline = new ToolPipeline({ tools: [
    tool("first", "write", () => events.push("first")),
    tool("second", "write", () => events.push("second")),
  ] });
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, async run(exec) {
    try { return await ctx.run(exec); }
    finally {
      await setTimeout(20);
      events.push("cleaned");
    }
  } } : undefined);
  duplicateOuter(pipeline);
  const results = await pipeline.run([call("first"), call("second")], new AbortController().signal,
    result => { if (result.call.name === "first") events.push("reported"); });
  assert(results.every(result => result.ok));
  assert.deepEqual(events, ["first", "cleaned", "reported", "second"]);
});

test("detached middleware cleanup drains without overriding the outer projection", async () => {
  const events: string[] = [];
  const pipeline = new ToolPipeline({ tools: [
    tool("first", "readonly", () => "raw"),
    tool("second", "write", () => events.push("write")),
  ] });
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, async run(exec) {
    try { return await ctx.run(exec); }
    finally { await setTimeout(15); events.push("cleanup"); }
  } } : undefined);
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, run(exec) {
    void ctx.run(exec);
    return "filtered";
  } } : undefined);
  const [result] = await pipeline.run([call("first"), call("second")], new AbortController().signal);
  assert(result.ok && result.value === "filtered");
  assert.deepEqual(events, ["cleanup", "write"]);
});

test("a detached write delegates through two no-op hooks before the next write", async () => {
  const events: string[] = [];
  const pipeline = new ToolPipeline({ tools: [
    tool("first", "write", async () => {
      events.push("started");
      await setTimeout(2);
      events.push("finished");
    }),
    tool("second", "write", () => events.push("second")),
  ] });
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, async run(exec) {
    await setTimeout(1);
    return ctx.run(exec);
  } } : undefined);
  pipeline.hooks.on("tools/execute", () => {});
  pipeline.hooks.on("tools/execute", () => {});
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, run(exec) {
    void ctx.run(exec);
    return "projected";
  } } : undefined);

  for (let i = 0; i < 10; i++) {
    events.length = 0;
    const [result] = await pipeline.run([call("first"), call("second")], new AbortController().signal,
      r => { if (r.call.name === "first") events.push("reported"); });
    assert(result.ok && result.value === "projected");
    assert.deepEqual(events, ["started", "finished", "reported", "second"]);
  }
});

test("duplicate dispatch preserves async setup, one write, its transformation and cleanup", async () => {
  const events: string[] = [];
  const pipeline = new ToolPipeline({ tools: [
    tool("first", "write", () => { events.push("write"); return "raw"; }),
    tool("second", "write", () => events.push("second")),
  ] });
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, async run(exec) {
    await setTimeout(5);
    events.push("setup");
    try { return "filtered " + await ctx.run(exec); }
    finally { await setTimeout(5); events.push("cleanup"); }
  } } : undefined);
  duplicateOuter(pipeline);
  const [result] = await pipeline.run([call("first"), call("second")], new AbortController().signal);
  assert(result.ok && result.value === "filtered raw");
  assert.deepEqual(events, ["setup", "write", "cleanup", "second"]);
});

test("draining waits for a newly detached body and revokes unused continuations after settlement", async () => {
  const events: string[] = [];
  let stashed!: () => Promise<unknown>;
  const pipeline = new ToolPipeline({ tools: [
    tool("first", "write", async () => { await setTimeout(10); events.push("write"); }),
    tool("second", "write", () => events.push("second")),
  ] });
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, async run(exec) {
    await setTimeout(5);
    void ctx.run(exec);
    events.push("delegated");
  } } : undefined);
  pipeline.hooks.on("tools/execute", ctx => ctx.call.name === "first" ? { ...ctx, run(exec) {
    void ctx.run(exec);
    return "projected";
  } } : { ...ctx, run(exec) {
    stashed = async () => ctx.run(exec);
    return "skipped";
  } });
  const results = await pipeline.run([call("first"), call("second")], new AbortController().signal);
  assert(results.every(result => result.ok));
  await assert.rejects(stashed(), { message: "Invocation settled" });
  assert.deepEqual(events, ["delegated", "write"]);
});

test("a stashed continuation with no active enclosing layer cannot start during the drain", async () => {
  let writes = 0;
  const pipeline = new ToolPipeline({ tools: [tool("write", "write", () => ++writes)] });
  let stashed!: () => Promise<unknown>;
  let during: unknown;
  pipeline.hooks.on("tools/execute", ctx => {
    stashed = async () => ctx.run({ signal: ctx.signal });
    return { ...ctx, run: () => "unused" };
  });
  pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, async run() {
    await setTimeout(5);
    try { await stashed(); } catch (error) { during = error; }
  } }));
  pipeline.hooks.on("tools/execute", ctx => ({ ...ctx, run(exec) {
    void ctx.run(exec);
    return "projected";
  } }));
  const [result] = await pipeline.run([call("write")], new AbortController().signal);
  assert(result.ok && result.value === "projected");
  assert(during instanceof Error && during.message === "Invocation settled");
  await assert.rejects(stashed(), { message: "Invocation settled" });
  assert.equal(writes, 0);
});
