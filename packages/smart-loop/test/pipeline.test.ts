import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { ToolPipeline, type RegisteredTool, type ToolCall } from "../src/index.js";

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

