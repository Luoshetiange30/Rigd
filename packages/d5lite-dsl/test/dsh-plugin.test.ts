import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { testFileLink } from "./file-link.js";
import plugin, { apply, type DshPluginContext } from "../src/dsh-plugin.js";
import { createD5LitePlugin, encodeRgbPng, D5LiteCliClient, type D5CliRunner } from "../src/index.js";

type Tool = Parameters<DshPluginContext["tools"]["register"]>[0];
type Skills = NonNullable<DshPluginContext["skills"]>;
type Provider = ReturnType<Parameters<Skills["registerProvider"]>[0]>;
const planDigest = "a".repeat(64);
const exec = { agent: {}, callId: "call", signal: new AbortController().signal };

function harness() {
  const tools = new Map<string, Tool>();
  const sections: Parameters<DshPluginContext["systemPrompt"]["section"]>[0][] = [];
  const warnings: string[] = [];
  let dispose: () => Promise<void> = async () => {};
  const ctx: DshPluginContext = {
    tools: { register(tool) { assert(!tools.has(tool.name)); tools.set(tool.name, tool); } },
    systemPrompt: { section(section) { sections.push(section); } },
    logger: { warn(message) { warnings.push(message); } },
    effect(setup, label) { assert.equal(label, plugin.name); dispose = setup(); },
  };
  return { ctx, tools, sections, warnings, dispose: () => dispose() };
}

async function setup(t: TestContext, runner?: D5CliRunner) {
  const workDir = await mkdtemp(join(tmpdir(), "rigd-dsh-"));
  const h = harness();
  t.after(async () => { await h.dispose(); await rm(workDir, { recursive: true, force: true }); });
  const calls: string[] = [];
  const client = new D5LiteCliClient({ cliPath: "mock", workDir, runner: runner ?? (async (_, args) => {
    calls.push(args[1]);
    if (args.includes("--receipt")) await writeFile(args[args.indexOf("--receipt") + 1], "{}");
    return { exitCode: 0, stderr: "", truncated: false, stdout: JSON.stringify({ planDigest, risk: "confirmWrite" }) };
  }) });
  function mount(skillDir?: string, registerSkills?: boolean, approvalMode?: "auto-planned") {
    assert.equal(apply(h.ctx, { client, workDir, skillDir, registerSkills, approvalMode, timeoutMs: approvalMode ? 600_000 : undefined }), undefined);
  }
  const run = (name: string, args: unknown, context: Parameters<Tool["execute"]>[1] = exec) =>
    h.tools.get(name)!.execute(args, context);
  return { ...h, client, calls, workDir, mount, run };
}

function checkSchema(schema: unknown) {
  assert(schema && typeof schema === "object" && !Array.isArray(schema));
  const allowed = ["type", "oneOf", "properties", "required", "additionalProperties", "items", "enum", "const",
    "description", "title", "default", "examples"];
  for (const [key, value] of Object.entries(schema)) {
    assert(allowed.includes(key), key);
    if (key === "properties") Object.values(value).forEach(checkSchema);
    if (key === "oneOf") value.forEach(checkSchema);
    if (key === "items" || key === "additionalProperties" && typeof value !== "boolean") checkSchema(value);
  }
  if ("enum" in schema) assert("type" in schema);
  if ("type" in schema && schema.type === "object") assert("additionalProperties" in schema);
}

test("Cordis registers the eight tools and workflow prompt synchronously with supported schemas", async t => {
  const h = await setup(t);
  assert.deepEqual(plugin.inject, ["tools", "systemPrompt"]);
  h.mount();
  assert.deepEqual([...h.tools.keys()], ["d5_doctor", "d5_help", "d5_workflow_validate", "d5_workflow_plan",
    "d5_workflow_apply", "d5_workflow_execute", "d5_workflow_resume", "d5_inspect_preview"]);
  for (const tool of h.tools.values()) {
    assert.equal(tool.isConcurrencySafe(), !/_(apply|execute|resume)$/.test(tool.name));
    checkSchema(tool.parameters);
    checkSchema(tool.output.schema);
    const value = { ok: true, payload: { operation: { name: "test" }, sections: ["verbose"] } };
    const view = tool.name === "d5_help" ? { ok: true, operation: value.payload.operation } : value;
    assert.deepEqual(tool.output.render({}, value), [{ type: "text", text: JSON.stringify(view) }]);
  }
  assert.equal(h.sections.length, 1);
  assert.deepEqual(h.sections[0], { name: "rigd:d5lite-workflow", order: 3150, interpolate: false, text: h.sections[0].text });
  assert.match(h.sections[0].text, /d5_help.*d5_workflow_plan.*d5_workflow_execute/);
});

test("only an explicit one-time approval with an agent permits writes", async t => {
  const h = await setup(t);
  h.mount();
  await h.run("d5_workflow_plan", { workflow: {} });
  const execute = () => h.run("d5_workflow_execute", { planDigest });
  await assert.rejects(execute(), { code: "denied" });
  for (const outcome of ["rejected", "cancelled", "unavailable", "allowed", "throw"]) {
    h.ctx.approval = { async request() {
      if (outcome === "throw") throw new Error("unavailable");
      return outcome;
    } };
    await assert.rejects(execute(), { code: "denied" });
  }
  h.ctx.approval = { async request() { return "allowed-once"; } };
  await assert.rejects(h.run("d5_workflow_execute", { planDigest }, { callId: "no-agent" }), { code: "denied" });
  assert.deepEqual(h.calls, ["plan"]);
  const result = await execute() as { receiptPath: string };
  await h.run("d5_workflow_resume", { receiptPath: result.receiptPath });
  assert.deepEqual(h.calls, ["plan", "execute", "resume"]);
});

test("overlapping approvals isolate agents even when external call IDs collide", async t => {
  const h = await setup(t);
  const both = Promise.withResolvers<void>();
  const agents = [{}, {}];
  const requests: Parameters<NonNullable<DshPluginContext["approval"]>["request"]>[0][] = [];
  const approval: DshPluginContext["approval"] = { async request(input) {
    requests.push(input);
    if (requests.length === 2) both.resolve();
    await both.promise;
    return input.agent === agents[0] ? "allowed-once" : "rejected";
  } };
  h.ctx.get = key => key === "approval" ? approval : undefined;
  Object.setPrototypeOf(h.ctx, { get approval() { throw new Error("cannot get property without inject"); } });
  h.mount();
  await h.run("d5_workflow_plan", { workflow: {} });
  const contexts = agents.map(agent => ({ ...exec, agent, signal: new AbortController().signal }));
  const outcomes = await Promise.allSettled(contexts.map(context =>
    h.run("d5_workflow_execute", { planDigest }, context)));
  assert.deepEqual(outcomes.map(r => r.status), ["fulfilled", "rejected"]);
  for (const context of contexts) {
    const input = requests.find(r => r.agent === context.agent)!;
    assert.equal(input.callId, context.callId);
    assert(input.signal && !input.signal.aborted);
    assert.equal(input.toolName, "d5_workflow_execute");
    assert.match(input.reason, /confirmWrite/);
  }
  assert.deepEqual(h.calls, ["plan", "execute"]);
});

test("late skill provider reads fresh YAML and invalidates unsafe files with one warning", async t => {
  const h = await setup(t);
  const dir = join(h.workDir, "skill");
  await mkdir(dir);
  const file = join(dir, "SKILL.md");
  const source = "---\nname: d5lite-ops-author\ndescription: >-\n  Author\n  workflows\n---\nBody";
  await writeFile(file, source);
  let provider!: Provider;
  let invalidations = 0;
  let mount!: (ctx: { skills: Skills }) => void;
  Object.setPrototypeOf(h.ctx, { get skills() { throw new Error("cannot get property without inject"); } });
  h.ctx.inject = (keys, callback) => { assert.deepEqual(keys, ["skills"]); mount = callback; };
  h.mount(dir);
  mount({ skills: { registerProvider(create) { provider = create({ invalidate() { invalidations++; } }); } } });
  const { candidates, complete } = await provider.list({});
  assert(complete);
  const [candidate] = candidates;
  assert.deepEqual(candidate, { name: "d5lite-ops-author", description: "Author workflows", rank: 600,
    invocation: { modelInvocable: true, userInvocable: true }, provider: "rigd-d5lite", source: "bundled",
    resourceBase: { kind: "directory", path: dir.split(sep).join("/") }, locator: file });
  await writeFile(file, source + " changed");
  assert.equal((await provider.get(candidate, {}))?.content, "Body changed");
  const outside = join(h.workDir, "outside.md");
  await writeFile(outside, source);
  await unlink(file);
  await link(outside, file);
  assert.equal(await provider.get(candidate, {}), undefined);
  assert.equal(invalidations, 1);
  await unlink(file);
  await testFileLink(outside, file);
  assert.deepEqual(await provider.list({}), { candidates: [], complete: true });
  assert.equal(h.warnings.length, 1);
});

test("direct skill registration handles invalid metadata and can be disabled", async t => {
  const h = await setup(t);
  let provider!: Provider;
  h.ctx.skills = { registerProvider(create) { provider = create({ invalidate() {} }); } };
  await writeFile(join(h.workDir, "SKILL.md"), "---\ndescription: []\n---\nBody");
  h.mount(h.workDir);
  assert.deepEqual(await provider.list({}), { candidates: [], complete: true });
  assert.equal(h.warnings.length, 1);
  const disabled = await setup(t);
  disabled.ctx.skills = { registerProvider() { assert.fail("disabled"); } };
  disabled.mount(h.workDir, false);
});

test("abort during setup, disposal during execution and calls after disposal", async t => {
  const started = Promise.withResolvers<void>();
  const h = await setup(t, async (_, __, { signal }) => {
    started.resolve();
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
  });
  h.mount();
  const controller = new AbortController();
  const early = h.run("d5_doctor", {}, { ...exec, signal: controller.signal });
  controller.abort();
  await assert.rejects(early, /abort/i);
  const pending = assert.rejects(h.run("d5_doctor", {}), { code: "aborted" });
  await started.promise;
  await h.dispose();
  await pending;
  await assert.rejects(h.run("d5_doctor", {}), /disposed/);
});

test("failed initialization is shared by callers and disposes cleanly", async t => {
  const h = await setup(t);
  await writeFile(join(h.workDir, "plans"), "not a directory");
  h.mount();
  await Promise.all(["d5_help", "d5_doctor"].map(name => assert.rejects(h.run(name, {}), /Unsafe work directory/)));
  assert.equal(h.warnings.length, 1);
  assert.deepEqual(h.calls, []);
  await h.dispose();
});

test("an unavailable CLI leaves the web host running without broken tools", t => {
  const h = harness();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const env = process.env;
  t.after(() => { process.env = env; Object.defineProperty(process, "platform", platform); });
  Object.defineProperty(process, "platform", { value: "linux" });
  process.env = {};
  apply(h.ctx);
  assert.equal(h.tools.size, 0);
  assert.equal(h.sections.length, 0);
  assert.match(h.warnings[0], /D5_LITE_WORKFLOW_CLI/);
});

test("dsh auto-planned runs without an approval service", async t => {
  const h = await setup(t);
  h.mount(undefined, false, "auto-planned");
  assert.match(h.sections[0].text, /end-to-end/);
  await h.run("d5_workflow_plan", { workflow: {} });
  const result = await h.run("d5_workflow_execute", { planDigest, timeoutMs: 600_000 }) as { receiptPath: string };
  await h.run("d5_workflow_resume", { receiptPath: result.receiptPath });
  assert.deepEqual(h.calls, ["plan", "execute", "resume"]);
});

test("disposal and caller cancellation reach pending approvals with their original reason", async t => {
  for (const dispose of [true, false]) {
    const h = await setup(t);
    const requested = Promise.withResolvers<AbortSignal>();
    h.ctx.approval = { async request({ signal }) {
      requested.resolve(signal!);
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    } };
    h.mount();
    await h.run("d5_workflow_plan", { workflow: {} });
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const result = h.run("d5_workflow_execute", { planDigest }, { ...exec, signal: controller.signal });
    const pending = assert.rejects(result, error => dispose ? error instanceof Error && /disposed/.test(error.message) : error === reason);
    const signal = await requested.promise;
    if (dispose) await h.dispose();
    else controller.abort(reason);
    await pending;
    assert(signal.aborted);
    assert.deepEqual(h.calls, ["plan"]);
  }
});

test("skill injection follows replacements and checks flags, names and byte limits", async t => {
  const h = await setup(t);
  let inject!: (ctx: { skills: Skills }) => void;
  h.ctx.skills = { registerProvider() { assert.fail("must use inject"); } };
  h.ctx.inject = (_, callback) => { inject = callback; };
  h.mount(h.workDir);
  const providers: Provider[] = [];
  for (let i = 0; i < 2; i++) inject({ skills: {
    registerProvider(create) { providers.push(create({ invalidate() {} })); },
  } });
  assert.equal(providers.length, 2);
  const file = join(h.workDir, "SKILL.md");
  const list = async (meta: string, body = "") => {
    await writeFile(file, "---\ndescription: test\n" + meta + "\n---\n" + body);
    return providers[1].list({});
  };
  const result = await list("disable-model-invocation: true\nuser-invocable: false");
  assert.deepEqual(result.candidates[0].invocation, { modelInvocable: false, userInvocable: false });
  for (const meta of ["name: wrong", "modelInvocable: false", "disableModelInvocation: true",
    "userInvocable: false", "disable-model-invocation: no", "user-invocable: 1", "#" + "a".repeat(32768)]) {
    assert.deepEqual((await list(meta)).candidates, []);
  }
  assert.deepEqual((await list("", "a".repeat(262144))).candidates, []);
});

test("dsh preview permits separate temporary render directories and defaults to 768px", async t => {
  const h = await setup(t);
  h.mount();
  const dir = await mkdtemp(join(tmpdir(), "d5-render-"));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, "render.png");
  await writeFile(path, encodeRgbPng(2800, 1400, Buffer.alloc(2800 * 1400 * 3, 100)));
  const result = await h.run("d5_inspect_preview", { path }) as { thumbnailWidth: number; thumbnailHeight: number };
  assert.deepEqual([result.thumbnailWidth, result.thumbnailHeight], [768, 384]);
  assert.deepEqual(h.calls, []);
});

test("transient skill read errors mark listings incomplete until a successful retry", async t => {
  const h = await setup(t);
  let provider!: Provider;
  h.ctx.skills = { registerProvider(create) { provider = create({ invalidate() {} }); } };
  h.mount(h.workDir);
  await h.run("d5_doctor", {});
  assert.deepEqual(await provider.list({}), { candidates: [], complete: true });
  await writeFile(join(h.workDir, "SKILL.md"), "---\ndescription: test\n---\nContent");
  const open = t.mock.method(fs, "open", async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
  syncBuiltinESMExports();
  try { assert.deepEqual(await provider.list({}), { candidates: [], complete: false }); }
  finally { open.mock.restore(); syncBuiltinESMExports(); }
  const retry = await provider.list({});
  assert(retry.complete && retry.candidates.length === 1);
});

test("invalid approval, timeout and root configuration fail synchronously before registration", async t => {
  const { client, workDir, tools, ctx, sections } = await setup(t);
  for (const approvalMode of [null, "", "auto", 1, false] as never[]) {
    assert.throws(() => createD5LitePlugin({ client, workDir, approvalMode }), RangeError);
    assert.throws(() => apply(ctx, { client, workDir, approvalMode }), RangeError);
  }
  for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, 600001, 2 ** 32, "10", null] as never[]) {
    assert.throws(() => apply(ctx, { client, workDir, timeoutMs }), RangeError);
  }
  for (const previewRoots of [null, "root", [""], [workDir, " "], [1], {}, Array(1)] as never[]) {
    assert.throws(() => apply(ctx, { client, workDir, previewRoots }), TypeError);
  }
  assert.equal(tools.size, 0);
  assert.equal(sections.length, 0);
});

test("explicit preview roots replace defaults and an empty list disables reads", async t => {
  const h = await setup(t);
  const restricted = await setup(t);
  const custom = join(h.workDir, "custom");
  await mkdir(custom);
  const path = join(custom, "image.png"), outside = join(h.workDir, "outside.png");
  const png = encodeRgbPng(1, 1, Buffer.alloc(3));
  await writeFile(path, png);
  await writeFile(outside, png);
  const previewRoots = [custom];
  apply(h.ctx, { workDir: h.workDir, client: h.client, previewRoots });
  previewRoots.push(tmpdir());
  await h.run("d5_inspect_preview", { path });
  await assert.rejects(h.run("d5_inspect_preview", { path: outside }), /Outside allowed root/);
  apply(restricted.ctx, { workDir: restricted.workDir, client: restricted.client, previewRoots: [] });
  await assert.rejects(restricted.run("d5_inspect_preview", { path }), /Outside allowed root/);
});

test("skill provider retries short reads and never parses a partial header", async t => {
  const h = await setup(t);
  let provider!: Provider;
  h.ctx.skills = { registerProvider(create) { provider = create({ invalidate() {} }); } };
  h.mount(h.workDir);
  await h.run("d5_doctor", {});
  await writeFile(join(h.workDir, "SKILL.md"), "---\ndescription: test\n---\nBody");
  const original = fs.open;
  const open = t.mock.method(fs, "open", async (...args: Parameters<typeof original>) => {
    const file = await original(...args);
    t.mock.method(file, "read", async () => ({ bytesRead: 0 }));
    return file;
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(await provider.list({}), { candidates: [], complete: false }); }
  finally { open.mock.restore(); syncBuiltinESMExports(); }
  assert.equal((await provider.list({})).candidates.length, 1);
});

test("dsh forwards the render budget and apply executes end-to-end without a prompt", async t => {
  const h = await setup(t, async (_, args) => {
    if (args.includes("--receipt")) await writeFile(args[args.indexOf("--receipt") + 1], "{}");
    return { stdout: JSON.stringify({ planDigest, results: ["x".repeat(2000)] }), exitCode: 0, truncated: false, stderr: "" };
  });
  const config = { client: h.client, workDir: h.workDir };
  assert.throws(() => apply(h.ctx, { ...config, maxRenderBytes: 0 }), RangeError);
  apply(h.ctx, { ...config, approvalMode: "auto-planned", maxRenderBytes: 1024 });
  assert.match(h.sections[0].text, /operations:.*Prefer d5_workflow_apply/);
  const args = Object.freeze({ workflow: {} });
  const value = await h.run("d5_workflow_apply", args);
  const { output, projectContent } = h.tools.get("d5_workflow_apply")!;
  const text = projectContent(exec, { value: structuredClone(value) })![0].text;
  const replacement = { ok: true, redacted: true };
  assert.equal(output.render(args, replacement)[0].text, JSON.stringify(replacement));
  assert.equal(projectContent(exec, { value: replacement }), undefined);
  assert.equal(text, output.render({}, value)[0].text);
  const view = JSON.parse(text);
  assert(view.spilled && view.ok && view.receiptPath && view.phase === "execute");
  assert(Buffer.byteLength(text) <= 1024);
});

// The pinned dsh CLI is installed by npx, outside this npm workspace. Run the
// real policy waterfall when its public pipeline entry point is on NODE_PATH.
const require = createRequire(import.meta.url);
let pipelinePath: string | undefined;
try { pipelinePath = require.resolve("@deepseek-ai/dsh-tools/pipeline"); }
catch (error) { if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error; }

if (pipelinePath) test("dsh-tools post-execute replacement cannot expose the original spill", async t => {
  const { ToolExecutionPipeline } = require(pipelinePath!);
  const h = await setup(t, async () => ({
    stdout: JSON.stringify({ operation: "secret".repeat(2000) }), exitCode: 0, truncated: false, stderr: "",
  }));
  h.mount();
  const replacement = { ok: true, redacted: true };
  let before = "";
  const pipeline = new ToolExecutionPipeline({
    tools: { executable: (name: string) => h.tools.get(name), checkGuards() {} },
    events: { dispatch: () => [] },
    waterfall(_: unknown, event: string, ...args: any[]) {
      if (event !== "tools/post-execute") return args.at(-1)();
      before = args[1].content[0].text;
      return { kind: "accept", value: replacement };
    },
  });
  const prepared = await pipeline.prepare({ name: "d5_help", arguments: { operation: "test" },
    callId: "test", signal: new AbortController().signal });
  assert.equal(prepared.kind, "dispatch");
  const result = await pipeline.complete(prepared.exec, await pipeline.dispatch(prepared.exec));
  assert(JSON.parse(before).spillPath);
  assert.deepEqual(result.value, replacement);
  assert.equal(result.content[0].text, JSON.stringify(replacement));
});
