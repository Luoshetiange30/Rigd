import assert from "node:assert/strict";
import test from "node:test";
import { MonotonicGuardRegistry, PluginHost, ToolPipeline, toCordisPlugin,
  type PluginContext, type RegisteredTool } from "../src/index.js";

const tool: RegisteredTool = {
  name: "read", executionMode: "readonly", description: "", parameters: {}, execute: () => ({ answer: 42 }),
  output: { validate: value => value, render: () => [{ type: "text", text: "ok" }] },
};
const call = { name: "read", args: {}, id: "1" };
const signal = new AbortController().signal;

test("deterministic prompt and reverse, idempotent teardown", async () => {
  for (const order of [["z", "A"], ["A", "z"]]) {
    const host = new PluginHost();
    const log: string[] = [];
    for (const name of order) await host.use({ name, setup(ctx) {
      ctx.addSystemPromptSection("b", name + "2");
      ctx.addSystemPromptSection("a", name + "1");
      ctx.onDispose(() => { log.push(name); });
      return () => { log.push(name + "!"); };
    } });
    assert.equal(host.buildSystemPrompt("base"), "base\n\nA1\n\nA2\n\nz1\n\nz2");
    for (const name of ["A", " "]) await assert.rejects(host.use({ name, setup() {} }), /plugin/);
    await host.disposeAll();
    await host.disposeAll();
    assert.deepEqual(log, order.reverse().flatMap(name => [name + "!", name]));
    assert.equal(host.buildSystemPrompt(), "");
  }
});

test("failed setup and uninstall clear every registration on a live pipeline", async () => {
  const host = new PluginHost();
  const pipeline = host.createPipeline();
  let notifications = 0;
  let cleanups = 0;
  let context: PluginContext;
  function setup(ctx: PluginContext) {
    context = ctx;
    ctx.registerTool(tool);
    ctx.addSystemPromptSection("intro", "hi");
    ctx.registerGuard(() => ({ kind: "deny", reason: "blocked" }));
    ctx.registerHook("tools/pre-execute", () => { notifications++; });
    ctx.registerObserver(() => { notifications++; });
    ctx.onDispose(() => { cleanups++; });
  }
  await assert.rejects(host.use({ name: "a", async setup(ctx) {
    setup(ctx);
    ctx.registerTool(tool);
  } }), /duplicate tool/);
  assert.equal(host.buildSystemPrompt(), "");
  const dispose = await host.use({ name: "a", setup });
  const frozen: boolean[] = [];
  await host.use({ name: "b", setup(ctx) {
    ctx.registerHook("tools/pre-execute", context => ({ ...context, decision: { kind: "allow" } }));
    ctx.registerObserver(async result => {
      frozen.push(Object.isFrozen(result) && Object.isFrozen(result.content[0]));
      throw new Error("isolated");
    });
    ctx.registerObserver(result => { (result.content[0] as { text: string }).text = "changed"; });
  } });
  const [denied] = await pipeline.run([call], signal);
  assert.ok(!denied.ok && denied.error === "blocked");
  await Promise.all([dispose(), host.disposePlugin("a")]);
  assert.throws(() => context.registerTool(tool), /disposed/);
  assert.equal(cleanups, 2);
  assert.deepEqual(pipeline.definitions, []);
  assert.equal((await pipeline.run([call], signal))[0].ok, false);
  await host.use({ name: "c", setup: ctx => ctx.registerTool(tool) });
  const [allowed] = await pipeline.run([call], signal);
  assert.ok(allowed.ok);
  assert.equal(allowed.content[0].text, "ok");
  assert.equal(notifications, 2);
  assert.deepEqual(frozen, [true, true, true]);
});

test("an uninstall during pre-execute revokes the pending tool even after re-registration", async () => {
  const host = new PluginHost();
  const remove = await host.use({ name: "read", setup: ctx => ctx.registerTool(tool) });
  const pipeline = host.createPipeline();
  host.hooks.on("tools/pre-execute", async () => {
    await remove();
    await host.use({ name: "replacement", setup: ctx => ctx.registerTool({ ...tool, executionMode: "write" }) });
  });
  const [result] = await pipeline.run([call], signal);
  assert.ok(!result.ok && result.errorCode === "unknown_tool");
});

test("Cordis fork disposal uninstalls a published plugin", async () => {
  const host = new PluginHost();
  let release: () => void;
  const plugin = toCordisPlugin({ name: "bridge", async setup(ctx) {
    await Promise.resolve();
    ctx.registerTool(tool);
  } }, () => host);
  const applying = plugin.apply({ effect(callback) {
    release = callback() || (() => {});
    return release;
  } });
  await applying;
  assert.equal(host.tools.length, 1);
  await release!();
  assert.equal(host.tools.length, 0);
});

test("pending setup publishes nothing and disposal drains late cleanup in reverse order", async () => {
  for (const cancel of [true, false]) {
    const host = new PluginHost();
    await host.use({ name: "base", setup: ctx => ctx.registerTool(tool) });
    const pipeline = host.createPipeline();
    const gate = Promise.withResolvers<void>();
    const seen: string[] = [];
    const installing = host.use({ name: "pending", async setup(ctx) {
      ctx.registerTool({ ...tool, name: "pending" });
      ctx.addSystemPromptSection("id", "pending");
      ctx.registerHook("tools/pre-execute", () => { seen.push("hook"); });
      ctx.registerGuard(() => { seen.push("guard"); return undefined; });
      ctx.registerObserver(() => { seen.push("observer"); });
      await gate.promise;
      ctx.onDispose(() => { seen.push("late"); });
      return () => { seen.push("returned"); };
    } });
    await pipeline.run([call], signal);
    assert.deepEqual([...seen], []);
    assert.equal(host.buildSystemPrompt(), "");
    assert.deepEqual(pipeline.definitions.map(item => item.name), ["read"]);
    const closing = cancel ? host.disposePlugin("pending") : undefined;
    gate.resolve();
    const dispose = await installing;
    await closing;
    await pipeline.run([call], signal);
    assert.equal(host.buildSystemPrompt(), cancel ? "" : "pending");
    // A published guard runs before middleware and again at final dispatch.
    assert.deepEqual(seen, cancel ? ["returned", "late"] : ["hook", "guard", "guard", "observer"]);
    await dispose();
    assert.deepEqual(seen.slice(-2), ["returned", "late"]);
  }
});

for (const rejects of [true, false]) test("early Cordis disposal with setup rejection=" + rejects, async () => {
  const host = new PluginHost();
  const gate = Promise.withResolvers<void>();
  let cleaned = 0;
  const bridge = toCordisPlugin({ name: "early", async setup(ctx) {
    ctx.onDispose(() => { cleaned++; });
    ctx.registerTool(tool);
    await gate.promise;
  } }, () => host);
  const applying = bridge.apply({ effect(callback) {
    const dispose = callback() || (() => {});
    dispose(); // Cordis ignores the returned promise.
    return dispose;
  } });
  if (rejects) {
    gate.reject(new Error("setup failed"));
    await assert.rejects(applying, /setup failed/);
  } else {
    gate.resolve();
    await applying;
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleaned, 1);
  assert.equal(host.tools.length, 0);
});

test("pre-execute decisions only strengthen, even with in-place changes", async () => {
  for (const kind of ["deny", "ask"] as const) {
    const host = new PluginHost();
    await host.use({ name: "test", setup: ctx => ctx.registerTool(tool) });
    host.hooks.on("tools/pre-execute", ctx => { ctx.decision = { kind, reason: "first" }; });
    if (kind === "deny") host.hooks.on("tools/pre-execute", ctx => { ctx.decision = { kind: "ask", reason: "second" }; });
    host.hooks.on("tools/pre-execute", ctx => ({ ...ctx, decision: { kind: "allow" } }));
    const [result] = await host.createPipeline().run([call], signal);
    assert.ok(!result.ok && result.error === "first");
  }
});

test("a guard added during approval blocks dispatch", async () => {
  const host = new PluginHost();
  await host.use({ name: "test", setup: ctx => ctx.registerTool(tool) });
  host.hooks.on("tools/pre-execute", ctx => { ctx.decision = { kind: "ask", reason: "approval" }; });
  const pending = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<boolean>();
  const running = host.createPipeline({ approve() { pending.resolve(); return gate.promise; } }).run([call], signal);
  await pending.promise;
  host.guards.register(() => ({ kind: "deny", reason: "revoked" }));
  gate.resolve(true);
  const [result] = await running;
  assert.ok(!result.ok && result.error === "revoked");
});

test("mid-iteration disposal skips stale hooks, guards and observers", async () => {
  const host = new PluginHost();
  let stale = 0;
  await host.use({ name: "base", setup(ctx) {
    ctx.registerTool(tool);
    ctx.registerHook("tools/pre-execute", () => host.disposePlugin("hook"));
    ctx.registerGuard(async () => { await host.disposePlugin("guard"); return undefined; });
    ctx.registerObserver(() => host.disposePlugin("observer"));
  } });
  await host.use({ name: "hook", setup: ctx => ctx.registerHook("tools/pre-execute", () => { stale++; }) });
  await host.use({ name: "guard", setup: ctx => ctx.registerGuard(() => { stale++; return undefined; }) });
  await host.use({ name: "observer", setup: ctx => ctx.registerObserver(() => { stale++; }) });
  assert.ok((await host.createPipeline().run([call], signal))[0].ok);
  assert.equal(stale, 0);
});

test("final dispatch rechecks new guard decisions after an asynchronous execute hook", async () => {
  for (const kind of ["ask", "deny"] as const) {
    const host = new PluginHost();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    await host.use({ name: "reader", setup(ctx) {
      ctx.registerTool({ ...tool, execute() { calls++; } });
      ctx.registerHook("tools/execute", async () => {
        paused.resolve();
        await resume.promise;
      });
    } });
    const pending = host.createPipeline().run([call], signal);
    await paused.promise;
    host.guards.register(() => ({ kind, reason: "policy changed" }));
    resume.resolve();
    const [result] = await pending;
    assert.ok(!result.ok && result.errorCode === "denied" && result.error === "policy changed");
    assert.equal(calls, 0);
  }
});

test("a delayed middleware wrapper cannot bypass disposal or cancellation with a fresh signal", async () => {
  for (const action of ["dispose", "abort", "middleware abort"]) {
    const host = new PluginHost();
    const controller = new AbortController();
    const extra = new AbortController();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    const dispose = await host.use({ name: "reader", setup(ctx) {
      ctx.registerTool({ ...tool, execute() { calls++; } });
    } });
    host.hooks.on("tools/execute", ({ run, ...context }) => ({ ...context, async run() {
      paused.resolve();
      await resume.promise;
      return run({ signal: extra.signal });
    } }));
    const pending = host.createPipeline().run([call], controller.signal);
    await paused.promise;
    if (action === "dispose") await dispose();
    else if (action === "abort") controller.abort();
    else extra.abort();
    resume.resolve();
    const [result] = await pending;
    assert.ok(!result.ok);
    if (action === "dispose") assert.equal(result.errorCode, "unknown_tool");
    if (action === "abort") assert.equal(result.errorCode, "aborted");
    assert.equal(calls, 0);
  }
});

test("a denial registered during the final async guard check prevents invocation", async () => {
  for (const inherited of [false, true]) {
    const policy = new MonotonicGuardRegistry();
    const guards = inherited ? new MonotonicGuardRegistry(policy) : policy;
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let evaluations = 0;
    let calls = 0;
    guards.register(async () => {
      if (++evaluations === 2) {
        paused.resolve();
        await resume.promise;
      }
      return undefined;
    });
    const pipeline = new ToolPipeline({ guards, tools: [{ ...tool, execute() { calls++; } }] });
    const pending = pipeline.run([call], signal);
    await paused.promise;
    policy.register(() => ({ kind: "deny", reason: "late denial" }));
    resume.resolve();
    const [result] = await pending;
    assert.ok(!result.ok && result.errorCode === "denied" && result.error === "late denial");
    assert.equal(calls, 0);
  }
});

test("continuously changing guards fail closed after bounded retries", { timeout: 2000 }, async () => {
  let calls = 0;
  const pipeline = new ToolPipeline({ tools: [{ ...tool, execute() { calls++; } }] });
  pipeline.guards.register(() => {
    pipeline.guards.register(() => undefined);
    return undefined;
  });
  const [result] = await pipeline.run([call], signal);
  assert.ok(!result.ok && result.errorCode === "denied" && /kept changing/.test(result.error));
  assert.equal(calls, 0);
});
