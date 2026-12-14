import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import plugin, { apply, type DshPluginContext } from "../src/dsh-plugin.js";
import { D5LiteCliClient, type D5CliRunner } from "../src/index.js";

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
  function mount(skillDir?: string, registerSkills?: boolean) {
    assert.equal(apply(h.ctx, { client, workDir, skillDir, registerSkills }), undefined);
  }
  const run = (name: string, args: unknown, context: Parameters<Tool["execute"]>[1] = exec) =>
    h.tools.get(name)!.execute(args, context);
  return { ...h, calls, workDir, mount, run };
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

test("Cordis registers the six tools and workflow prompt synchronously with supported schemas", async t => {
  const h = await setup(t);
  assert.deepEqual(plugin.inject, ["tools", "systemPrompt"]);
  h.mount();
  assert.deepEqual([...h.tools.keys()], ["d5_doctor", "d5_help", "d5_workflow_validate", "d5_workflow_plan",
    "d5_workflow_execute", "d5_workflow_resume"]);
  for (const tool of h.tools.values()) {
    assert.equal(tool.isConcurrencySafe(), !/_(execute|resume)$/.test(tool.name));
    checkSchema(tool.parameters);
    checkSchema(tool.output.schema);
    const value = { ok: true, payload: { operation: { name: "test" }, sections: ["verbose"] } };
    const view = tool.name === "d5_help" ? { ok: true, operation: value.payload.operation } : value;
    assert.deepEqual(tool.output.render({}, value), [{ type: "text", text: JSON.stringify(view, null, 2) }]);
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
    assert.equal(input.signal, context.signal);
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
  await symlink(outside, file);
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
