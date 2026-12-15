import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { readdir, link, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readCheckedFile } from "../src/files.js";
import { testFileLink } from "./file-link.js";
import { PluginHost } from "@rigd/smart-loop";
import { analyzePngFile, downsampleRgb, encodeRgbPng, renderD5ToolOutput, createD5LitePlugin, D5LiteCliClient } from "../src/index.js";

const planDigest = "sha256:" + "a".repeat(64);
const workflow = { workflow: { operation: "lite.test" } };

async function setup(t: TestContext, risk: string | { overall?: string; counts: object } = "write", returned = planDigest,
  beforeRead?: (workflowFile: string, receiptFile: string, signal: AbortSignal) => Promise<void>, approvalMode?: "auto-planned",
  interrupted?: { truncated: boolean; exitCode: number | null; action?: "execute" | "resume" }) {
  const workDir = await mkdtemp(join(tmpdir(), "plans-"));
  const host = new PluginHost();
  t.after(async () => { await host.disposeAll(); await rm(workDir, { recursive: true }); });
  const calls: string[] = [];
  const approvals: string[] = [];
  const client = new D5LiteCliClient({ cliPath: "mock", workDir, async runner(_, args, options) {
    calls.push(args[1]);
    if (args.includes("--receipt")) {
      assert.equal(args[args.indexOf("--approve-plan") + 1], planDigest);
      await beforeRead?.(args[3], args[args.indexOf("--receipt") + 1], options.signal!);
      assert.deepEqual(JSON.parse(await readFile(args[3], "utf8")), workflow.workflow);
      if (interrupted && args[1] === (interrupted.action ?? "resume")) {
        return { truncated: interrupted.truncated, exitCode: interrupted.exitCode, stdout: "{}", stderr: "" };
      }
      await writeFile(args[args.indexOf("--receipt") + 1], '{"state":"pending"}');
    }
    const bad = args[1] === "validate";
    const data = bad ? { diagnostics: [{ code: "repair" }] }
      : typeof risk === "object" ? { plan: { approval: { planDigest: returned }, risk } }
      : { planDigest: returned, risk, contractSetDigest: "set", effectiveRequires: ["lite"], segments: [1] };
    return { exitCode: bad ? 1 : 0, stdout: JSON.stringify(data), stderr: "", truncated: false };
  } });
  await host.use(createD5LitePlugin({ client, workDir, approvalMode }));
  const run = async (action: string, args: unknown, approve = async () => true) => {
    const pipeline = host.createPipeline({ approve: (_, reason) => { approvals.push(reason); return approve(); } });
    return (await pipeline.run([{ id: "1", name: "d5_workflow_" + action, args }], new AbortController().signal))[0];
  };
  const file = join(workDir, "plans", "a".repeat(64) + ".workflow.json");
  return { host, run, calls, approvals, file, workDir, client };
}

test("seven tools, compiler diagnostics and frozen plan metadata", async t => {
  const { host, run } = await setup(t);
  assert.equal(host.tools.length, 7);
  assert.equal(host.tools.filter(tool => tool.executionMode === "write").length, 2);
  assert.match(host.buildSystemPrompt(), /d5_help.*d5_workflow_validate.*d5_workflow_plan.*d5_workflow_execute/);
  const invalid = await run("validate", workflow);
  assert(invalid.ok);
  assert.deepEqual(invalid.value, { ok: false, diagnostics: [{ code: "repair" }], raw: { diagnostics: [{ code: "repair" }] } });
  const plan = await run("plan", workflow);
  assert(plan.ok && Object.isFrozen(plan.value));
  assert.equal((plan.value as { contractSetDigest: string }).contractSetDigest, "set");
});

test("help renders compact multiline operation details without changing canonical results", async t => {
  const { host } = await setup(t);
  const { output } = host.tools.find(tool => tool.name === "d5_help")!;
  const operation = { name: "lite.light.patch.color" };
  const contracts = [{ version: 1 }];
  const sections = [{ text: "x".repeat(45_000) }];
  const raw = { ok: true, payload: { operation, contracts, sections }, diagnostics: [], stderr: "verbose log" };
  const value = output.validate(structuredClone(raw));
  const [block] = output.render({ operation: operation.name }, value);
  assert.equal(block.text, JSON.stringify({ ok: true, operation, contracts }, null, 2));
  assert.deepEqual(value, raw);

  const search = { ok: true, payload: { matches: [operation] } };
  assert.equal(output.render({ search: "color" }, { ...search, stderr: "log" })[0].text,
    JSON.stringify(search, null, 2));
  const failure = { ...raw, ok: false, diagnostics: [{ severity: "error", code: "invalid_arguments" }] };
  assert.equal(output.render({ operation: operation.name }, failure)[0].text, JSON.stringify(failure, null, 2));
});

test("nested plan approval digest and overall risk drive execution approval", async t => {
  for (const overall of ["readOnly", "safeWrite", "confirmWrite", undefined]) {
    const { run, approvals } = await setup(t, { overall, counts: {} });
    const plan = await run("plan", workflow);
    assert(plan.ok);
    const value = plan.value as { risk: string; planDigest: string };
    assert.equal(value.risk, overall ?? "unknown");
    assert.equal(value.planDigest, planDigest);
    assert((await run("execute", { planDigest })).ok);
    assert.equal(approvals.length, overall === "readOnly" ? 0 : 1);
  }
});

test("invalid, absent, unplanned, tampered or missing plans denied before approval", async t => {
  const { run, calls, approvals, file } = await setup(t);
  for (const args of [{}, { planDigest: "bad" }, { planDigest }]) assert(!(await run("execute", args)).ok);
  assert((await run("plan", workflow)).ok);
  await writeFile(file, "{}");
  assert(!(await run("execute", { planDigest })).ok);
  assert(!(await run("plan", workflow)).ok);
  await unlink(file);
  assert(!(await run("execute", { planDigest })).ok);
  assert.deepEqual(calls, ["plan", "plan"]);
  assert.deepEqual(approvals, []);
});

test("invalid returned digest never reaches filesystem", async t => {
  const { run } = await setup(t, "readOnly", "../file");
  assert(!(await run("plan", workflow)).ok);
});

test("approval cannot bypass a second disk check or monotonic denial", async t => {
  const { run, calls, host, file } = await setup(t);
  await run("plan", workflow);
  assert(!(await run("execute", { planDigest }, async () => false)).ok);
  const remove = host.hooks.on("tools/pre-execute", v => ({ ...v, decision: { kind: "deny", reason: "blocked" } }));
  assert(!(await run("execute", { planDigest })).ok);
  remove();
  const result = await run("execute", { planDigest }, async () => { await writeFile(file, "changed"); return true; });
  assert(!result.ok && result.errorCode === "denied");
  assert.deepEqual(calls, ["plan"]);
});

test("readOnly executes without approval, resume binds receipt, digest and approval", async t => {
  const { run, approvals, calls } = await setup(t, "readOnly");
  await run("plan", workflow);
  const result = await run("execute", { planDigest });
  assert(result.ok);
  const { receiptPath } = result.value as { receiptPath: string };
  for (const args of [{ receiptPath: "../escape" }, { receiptPath: receiptPath + "/../x" },
    { receiptPath, planDigest: "b".repeat(64) }, { receiptPath: process.execPath }]) {
    assert(!(await run("resume", args)).ok);
  }
  assert.equal(approvals.length, 0);
  assert(!(await run("resume", { receiptPath }, async () => false)).ok);
  assert((await run("resume", { receiptPath })).ok);
  await writeFile(receiptPath, "{}");
  assert(!(await run("resume", { receiptPath })).ok);
  assert.equal(approvals.length, 2);
  assert.deepEqual(calls, ["plan", "execute", "resume"]);
});

test("plan hard links and swapped receipts directory junction rejected", async t => {
  const { run, file, workDir } = await setup(t);
  await run("plan", workflow);
  await link(file, join(workDir, "alias"));
  assert(!(await run("execute", { planDigest })).ok);
  await unlink(join(workDir, "alias"));
  const result = await run("execute", { planDigest });
  assert(result.ok);
  const path = join(workDir, "receipts");
  const moved = join(workDir, "moved");
  await rename(path, moved);
  await symlink(moved, path, "junction");
  assert(!(await run("resume", { receiptPath: (result.value as { receiptPath: string }).receiptPath })).ok);
  await unlink(path);
  await mkdir(path);
});

test("direct execution also requires approval and refuses injected file paths", async t => {
  const { run, host, calls } = await setup(t);
  await run("plan", workflow);
  const tool = host.tools.find(tool => tool.name === "d5_workflow_execute")!;
  await assert.rejects(async () => tool.execute({ planDigest }, { signal: new AbortController().signal }), /Approval/);
  assert(!(await run("execute", { planDigest, workflowFile: "elsewhere" })).ok);
  assert.deepEqual(calls, ["plan"]);
});

test("execute and resume consume verified private snapshots and publish receipts atomically", async t => {
  let originalReceipt = "";
  const { run, file, workDir } = await setup(t, "write", planDigest, async (workflowFile, receiptFile) => {
    assert.notEqual(workflowFile, file);
    assert.match(workflowFile, /[\\/]runs[\\/]/);
    await writeFile(file, "unverified");
    if (originalReceipt) {
      assert.notEqual(receiptFile, originalReceipt);
      await writeFile(originalReceipt, "unverified");
      assert.equal(await readFile(receiptFile, "utf8"), '{"state":"pending"}');
    }
  });
  await run("plan", workflow);
  const result = await run("execute", { planDigest });
  assert(result.ok);
  originalReceipt = (result.value as { receiptPath: string }).receiptPath;
  await writeFile(file, JSON.stringify(workflow.workflow));
  assert((await run("resume", { receiptPath: originalReceipt })).ok);
  assert.equal(await readFile(originalReceipt, "utf8"), '{"state":"pending"}');
  assert.deepEqual(await readdir(join(workDir, "runs")), []);
  assert.deepEqual(await readdir(join(workDir, "receipts")), [basename(originalReceipt)]);
});

test("resume rejects stale approvals and overlapping calls even with unchanged receipt bytes", async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { run, approvals, calls } = await setup(t, "write", planDigest, async (_, path) => {
    if (/[\\/]runs[\\/]/.test(path)) { entered.resolve(); await release.promise; }
  });
  await run("plan", workflow);
  const result = await run("execute", { planDigest });
  assert(result.ok);
  const args = { receiptPath: (result.value as { receiptPath: string }).receiptPath };
  const asked = Promise.withResolvers<void>(), allow = Promise.withResolvers<boolean>();
  const stale = run("resume", args, () => { asked.resolve(); return allow.promise; });
  await asked.promise;
  const first = run("resume", args);
  await entered.promise;
  assert(!(await run("resume", args)).ok);
  release.resolve();
  assert((await first).ok);
  allow.resolve(true);
  assert(!(await stale).ok);
  assert.equal(calls.filter(c => c === "resume").length, 1);
  assert.match(approvals.at(-1)!, /generation 1 sha256:[a-f0-9]{64}/);
  assert((await run("resume", args)).ok);
  assert.match(approvals.at(-1)!, /generation 2 sha256:[a-f0-9]{64}/);
});

test("disposal cancels and drains running CLI before returning, preserving durable receipts", async t => {
  const entered = Promise.withResolvers<void>(), cancelled = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<void>();
  const { host, run, workDir } = await setup(t, "write", planDigest, async (_, path, signal) => {
    await writeFile(path, "partial");
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    entered.resolve();
    await drain.promise;
    signal.throwIfAborted();
  });
  await run("plan", workflow);
  const operation = run("execute", { planDigest });
  await entered.promise;
  let disposed = false;
  const closing = host.disposeAll().then(() => { disposed = true; });
  await cancelled.promise;
  assert(!disposed);
  drain.resolve();
  await closing;
  assert(!(await operation).ok);
  assert.deepEqual(await readdir(join(workDir, "runs")), []);
  assert.equal((await readdir(join(workDir, "receipts"))).length, 1);
});

test("replacement of the pinned runs directory prevents dispatch", async t => {
  const { run, workDir, calls } = await setup(t);
  await run("plan", workflow);
  const dir = join(workDir, "runs");
  await rename(dir, join(workDir, "old-runs"));
  await mkdir(dir);
  assert(!(await run("execute", { planDigest })).ok);
  assert.deepEqual(calls, ["plan"]);
});

test("exceptional resume preserves the latest recovery receipt and denies blind replay", async t => {
  const completed = '{"state":"completed"}';
  const { run, workDir, host, calls, approvals } = await setup(t, "write", planDigest, async (_, receipt) => {
    if (/[\\/]runs[\\/]/.test(receipt)) {
      await writeFile(receipt, completed);
      throw new Error("Lost response after mutation");
    }
  });
  await run("plan", workflow);
  const execution = await run("execute", { planDigest });
  assert(execution.ok);
  const { receiptPath } = execution.value as { receiptPath: string };
  const failed = await run("resume", { receiptPath });
  assert(!failed.ok && failed.error.includes("Lost response"));
  assert.equal(await readFile(receiptPath, "utf8"), '{"state":"pending"}');
  const replay = await run("resume", { receiptPath, planDigest });
  assert(!replay.ok && replay.errorCode === "denied");
  assert.match(replay.error, /indeterminate/i);
  assert.equal(approvals.length, 2);
  assert.deepEqual(calls, ["plan", "execute", "resume"]);
  await host.disposeAll();
  const snapshots = join(workDir, "runs");
  assert.deepEqual(await readdir(snapshots), [basename(receiptPath)]);
  assert.equal(await readFile(join(snapshots, basename(receiptPath)), "utf8"), completed);
});

test("invalid resume arguments leave the receipt available for an approved retry", async t => {
  const { run, calls, approvals, workDir } = await setup(t);
  await run("plan", workflow);
  const execution = await run("execute", { planDigest });
  assert(execution.ok);
  const { receiptPath } = execution.value as { receiptPath: string };
  for (const invalid of [{ hostId: "--invalid" }, { hostPid: 0 }, { timeoutMs: -1 }]) {
    const result = await run("resume", { receiptPath, ...invalid });
    assert(!result.ok && result.errorCode === "tool_execution");
    assert.deepEqual(await readdir(join(workDir, "runs")), []);
    assert.equal(await readFile(receiptPath, "utf8"), '{"state":"pending"}');
  }
  assert.deepEqual(calls, ["plan", "execute"]);
  assert((await run("resume", { receiptPath, hostId: "valid" })).ok);
  assert.match(approvals.at(-1)!, /generation 1 sha256:/);
  assert.deepEqual(calls, ["plan", "execute", "resume"]);
});

test("auto-planned coalesces concurrent plans and enforces guards, hashes and links without prompts", async t => {
  const { run, host, file, approvals, workDir, calls } = await setup(t, "write", planDigest, undefined, "auto-planned");
  const execute = () => run("execute", { planDigest });
  assert(!(await execute()).ok);
  const plans = await Promise.all(Array.from({ length: 12 }, () => run("plan", workflow)));
  assert(plans.every(result => result.ok));
  assert.deepEqual(await readdir(join(workDir, "plans")), [basename(file)]);
  const remove = host.hooks.on("tools/pre-execute", v => ({ ...v, decision: { kind: "deny", reason: "blocked" } }));
  assert(!(await execute()).ok);
  remove();
  const undo = host.guards.register(() => ({ kind: "deny", reason: "external guard" }));
  const denied = await execute();
  assert(!denied.ok && denied.errorCode === "denied" && denied.error === "external guard");
  undo();
  const result = await execute();
  assert(result.ok);
  const { receiptPath } = result.value as { receiptPath: string };
  assert(!(await run("resume", { receiptPath, planDigest: "b".repeat(64) })).ok);
  assert((await run("resume", { receiptPath })).ok);
  await writeFile(receiptPath, "changed");
  assert(!(await run("resume", { receiptPath })).ok);
  await rename(file, file + ".saved");
  await testFileLink(file + ".saved", file);
  assert(!(await execute()).ok);
  await unlink(file);
  await writeFile(file, "changed");
  assert(!(await execute()).ok);
  assert.deepEqual(calls.slice(12), ["execute", "resume"]);
  assert.deepEqual(approvals, []);
});

test("auto-planned refuses busy and indeterminate receipts", async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { run, approvals } = await setup(t, "write", planDigest, async (_, path) => {
    if (path.includes(join("runs", basename(path)))) {
      entered.resolve();
      await release.promise;
      throw new Error("lost response");
    }
  }, "auto-planned");
  await run("plan", workflow);
  const result = await run("execute", { planDigest });
  assert(result.ok);
  const { receiptPath } = result.value as { receiptPath: string };
  const resume = () => run("resume", { receiptPath });
  const running = resume();
  await entered.promise;
  const busy = await resume();
  release.resolve();
  assert(!busy.ok && /busy/.test(busy.error));
  assert(!(await running).ok);
  const replay = await resume();
  assert(!replay.ok && /indeterminate/.test(replay.error));
  assert.deepEqual(approvals, []);
});

test("preview averages pixels, reports source bands and publishes unique complete PNGs", async t => {
  const { workDir, host } = await setup(t);
  const path = join(workDir, "render.png");
  const rgb = Buffer.concat([0, 120, 255].map(n => Buffer.alloc(512 * 2 * 3, n)));
  await writeFile(path, encodeRgbPng(512, 6, rgb));
  const tiny = { width: 2, height: 1, rgb: Uint8Array.of(2, 10, 18, 4, 20, 28) };
  assert.equal(downsampleRgb(tiny, 3), tiny);
  assert.deepEqual([...downsampleRgb(tiny, 1).rgb], [3, 15, 23]);
  const tool = host.tools.find(tool => tool.name === "d5_inspect_preview")!;
  const inspect = async (source: string, maxWidth?: unknown) =>
    tool.execute({ path: source, maxWidth }, { signal: new AbortController().signal }) as Promise<{
      thumbnailPath: string; thumbnailWidth: number; thumbnailHeight: number; stats: { bands: object };
    }>;
  const [a, b] = await Promise.all([inspect(path, 256), inspect(path)]);
  assert.deepEqual([a.thumbnailWidth, a.thumbnailHeight, b.thumbnailWidth], [256, 3, 512]);
  assert.deepEqual(a.stats.bands, { topLuma: 0, midLuma: 120, bottomLuma: 255 });
  assert.deepEqual((await analyzePngFile(a.thumbnailPath)).bands, a.stats.bands);
  assert.deepEqual((await readdir(join(workDir, "previews"))).sort(), [a, b].map(x => basename(x.thumbnailPath)).sort());
  for (const width of [127, 1281, 128.5, "768", null]) await assert.rejects(inspect(path, width), /maxWidth/);
  await assert.rejects(inspect(workDir + "/plans/../render.png"), /traversal/);
  const other = await setup(t);
  const outside = join(other.workDir, "outside.png");
  await writeFile(outside, await readFile(path));
  await assert.rejects(inspect(outside), /Outside/);
  await testFileLink(outside, path + ".link");
  await assert.rejects(inspect(path + ".link"), /Unsafe/);
  await link(path, path + ".hard");
  await assert.rejects(inspect(path), /Unsafe/);
});

test("compact rendering hides only successful stderr and leaves canonical values intact", () => {
  for (const suffix of ["doctor", "workflow_validate", "workflow_plan", "workflow_execute", "workflow_resume"]) {
    for (const ok of [true, false]) {
      const value = Object.freeze({ ok, stderr: "log", diagnostics: ["message"] });
      assert.deepEqual(JSON.parse(renderD5ToolOutput("d5_" + suffix, value)), ok ? { ok, diagnostics: ["message"] } : value);
    }
  }
});

test("auto-planned preserves recovery and blocks replay after transport uncertainty despite valid JSON", async t => {
  for (const transport of [{ truncated: true, exitCode: null }, { truncated: true, exitCode: 0 },
    { truncated: false, exitCode: null }]) {
    const { run, workDir, calls } = await setup(t, "write", planDigest, async (_, path) => {
      if (path.includes(join("runs", basename(path)))) await writeFile(path, "recovery");
    }, "auto-planned", transport);
    assert((await run("plan", workflow)).ok);
    const result = await run("execute", { planDigest });
    assert(result.ok);
    const { receiptPath } = result.value as { receiptPath: string };
    const failure = await run("resume", { receiptPath });
    assert(!failure.ok && /indeterminate/.test(failure.error));
    assert.equal(await readFile(receiptPath, "utf8"), '{"state":"pending"}');
    assert.equal(await readFile(join(workDir, "runs", basename(receiptPath)), "utf8"), "recovery");
    const retry = await run("resume", { receiptPath });
    assert(!retry.ok && retry.errorCode === "denied" && /indeterminate/.test(retry.error));
    assert.deepEqual(calls, ["plan", "execute", "resume"]);
  }
});

test("auto-planned rejects direct calls and reuse of arguments captured by a denying guard", async t => {
  const { host, run, calls } = await setup(t, "write", planDigest, undefined, "auto-planned");
  assert((await run("plan", workflow)).ok);
  const execution = await run("execute", { planDigest });
  assert(execution.ok);
  const { receiptPath } = execution.value as { receiptPath: string };
  let captured!: { args: unknown; signal: AbortSignal };
  host.guards.register(({ call, signal }) => {
    captured = { args: call.args, signal };
    return { kind: "deny", reason: "blocked" };
  });
  for (const action of ["execute", "resume"]) {
    const tool = host.tools.find(tool => tool.name === "d5_workflow_" + action)!;
    const args = action === "resume" ? { receiptPath } : { planDigest };
    const direct = async (input: unknown, signal: AbortSignal) => tool.execute(input, { approved: true, signal });
    await assert.rejects(direct(args, new AbortController().signal), /Guarded/);
    assert(!(await run(action, args)).ok);
    await assert.rejects(direct(captured.args, captured.signal), /Guarded/);
  }
  assert.deepEqual(calls, ["plan", "execute"]);
});

test("identical bytes under a replaced plan or receipt identity are rejected", async t => {
  const { run, file, calls } = await setup(t, "write", planDigest, undefined, "auto-planned");
  await run("plan", workflow);
  const result = await run("execute", { planDigest });
  assert(result.ok);
  const { receiptPath } = result.value as { receiptPath: string };
  for (const path of [receiptPath, file]) {
    await rename(path, path + ".old");
    await writeFile(path, await readFile(path + ".old"));
    const blocked = path === file ? await run("execute", { planDigest }) : await run("resume", { receiptPath });
    assert(!blocked.ok && blocked.errorCode === "denied");
  }
  assert.deepEqual(calls, ["plan", "execute"]);
});

test("publication checks competing bytes on Windows EPERM and EEXIST and propagates real permission failures", async t => {
  for (const code of ["EPERM", "EEXIST"]) {
    for (const winner of ["identical", "different", "missing"]) {
      const { run, file, workDir } = await setup(t);
      const mock = t.mock.method(fs, "link", async (tmp: string, destination: string) => {
        assert.equal(basename(destination), basename(file));
        if (winner !== "missing") await writeFile(destination, winner === "identical" ? await readFile(tmp) : "wrong");
        throw Object.assign(new Error("publication denied"), { code });
      });
      syncBuiltinESMExports();
      try {
        const result = await run("plan", workflow);
        assert.equal(result.ok, winner === "identical", result.ok ? code : result.error);
        if (!result.ok) assert.match(result.error, winner === "missing" ? /publication denied/ : /tampering/);
        assert.deepEqual(await readdir(join(workDir, "plans")), winner === "missing" ? [] : [basename(file)]);
      } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    }
  }
});

test("snapshot tampering after close never reaches the CLI", async t => {
  const { run, calls, workDir } = await setup(t, "write", planDigest, undefined, "auto-planned");
  await run("plan", workflow);
  const original = fs.open;
  const mock = t.mock.method(fs, "open", async (...args: Parameters<typeof original>) => {
    const file = await original(...args);
    const path = String(args[0]);
    if (path.includes(join("runs", basename(path))) && (Number(args[1]) & constants.O_WRONLY)) {
      const close = file.close.bind(file);
      t.mock.method(file, "close", async () => { await close(); await writeFile(path, "changed"); });
    }
    return file;
  });
  syncBuiltinESMExports();
  try {
    const result = await run("execute", { planDigest });
    assert(!result.ok && /tampering/.test(result.error));
    assert.deepEqual(calls, ["plan"]);
    assert.deepEqual(await readdir(join(workDir, "runs")), []);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

async function previewFixture(t: TestContext) {
  const { host, workDir } = await setup(t);
  const path = join(workDir, "source.png");
  await writeFile(path, encodeRgbPng(2, 2, Buffer.alloc(12)));
  const tool = host.tools.find(tool => tool.name === "d5_inspect_preview")!;
  const inspect = async () => tool.execute({ path }, { signal: new AbortController().signal }) as Promise<{ thumbnailPath: string }>;
  return { host, inspect, dir: join(workDir, "previews") };
}

test("thumbnail collisions and replacements fail without returning or removing a foreign file", async t => {
  for (const code of ["EPERM", "EEXIST", "replacement"]) {
    const { inspect, dir, host } = await previewFixture(t);
    const original = fs.link;
    const mock = t.mock.method(fs, "link", async (tmp: string, destination: string) => {
      if (code === "replacement") {
        await original(tmp, destination + ".other");
        await writeFile(destination, await readFile(destination + ".other"));
        await unlink(destination + ".other");
        return;
      }
      await writeFile(destination, "foreign");
      throw Object.assign(new Error("collision"), { code });
    });
    syncBuiltinESMExports();
    try { await assert.rejects(inspect(), /tampering|replaced/); }
    finally { mock.mock.restore(); syncBuiltinESMExports(); }
    await host.disposeAll();
    const entries = await readdir(dir);
    assert.equal(entries.length, 1);
    assert.match(entries[0], /^preview-.*png$/);
  }
});

test("retain at most 32 thumbnails and dispose only owned identities", async t => {
  const { host, inspect, dir } = await previewFixture(t);
  const first = await inspect();
  const rest = await Promise.all(Array.from({ length: 32 }, inspect));
  await assert.rejects(readFile(first.thumbnailPath), { code: "ENOENT" });
  assert.equal((await readdir(dir)).length, 32);
  const replaced = rest[0].thumbnailPath;
  await rename(replaced, replaced + ".saved");
  await writeFile(replaced, "foreign");
  await host.disposeAll();
  assert.equal(await readFile(replaced, "utf8"), "foreign");
  assert.equal((await readdir(dir)).length, 2);
});

test("checked reads reject a parent swap between lstat and open, before opening the replacement", async t => {
  const { workDir } = await setup(t);
  const parent = join(workDir, "input");
  const path = join(parent, "render");
  await mkdir(parent);
  await writeFile(path, "original");
  const original = fs.lstat;
  const stat = t.mock.method(fs, "lstat", async (name: string, options: { bigint: true }) => {
    const result = await original(name, options);
    await rename(parent, parent + ".old");
    await mkdir(parent);
    await writeFile(path, "replaced");
    return result;
  });
  const open = t.mock.method(fs, "open");
  syncBuiltinESMExports();
  try {
    await assert.rejects(readCheckedFile(path, workDir), /Directory identity changed/);
    assert.equal(open.mock.callCount(), 0);
  } finally {
    stat.mock.restore();
    open.mock.restore();
    syncBuiltinESMExports();
  }
});

test("checked reads reject a file swapped between lstat and the opened handle", async t => {
  const { workDir } = await setup(t);
  const path = join(workDir, "file");
  await writeFile(path, "original");
  const original = fs.open;
  const mock = t.mock.method(fs, "open", async (...args: Parameters<typeof original>) => {
    await rename(path, path + ".old");
    await writeFile(path, "replaced");
    return original(...args);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(readCheckedFile(path, workDir), /Unsafe or changed/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("disposal drains in-flight thumbnail publication before deleting owned previews", async t => {
  const { host, inspect, dir } = await previewFixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const original = fs.link;
  const mock = t.mock.method(fs, "link", async (...args: Parameters<typeof original>) => {
    entered.resolve();
    await release.promise;
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = inspect();
    await entered.promise;
    let disposed = false;
    const close = host.disposeAll().then(() => { disposed = true; });
    assert.equal((await readdir(dir)).filter(path => path.endsWith(".tmp")).length, 1);
    assert(!disposed);
    release.resolve();
    await Promise.all([result, close]);
    assert.deepEqual(await readdir(dir), []);
  } finally { release.resolve(); mock.mock.restore(); syncBuiltinESMExports(); }
});

for (const transport of [{ truncated: true, exitCode: 0 }, { truncated: false, exitCode: null },
  { truncated: true, exitCode: null }]) {
  test("auto-planned blocks initial execute replay " + JSON.stringify(transport), async t => {
    let receiptPath = "";
    const { run, workDir, calls, approvals, host } = await setup(t, "write", planDigest, async (_, path) => {
      receiptPath = path;
      await writeFile(path, "partial receipt");
    }, "auto-planned", { ...transport, action: "execute" });
    assert((await run("plan", workflow)).ok);
    const execution = await run("execute", { planDigest });
    assert(!execution.ok && /indeterminate/.test(execution.error));
    const replay = await run("resume", { receiptPath, planDigest });
    assert(!replay.ok && replay.errorCode === "denied" && /indeterminate/.test(replay.error));
    assert.deepEqual(calls, ["plan", "execute"]);
    assert.deepEqual(approvals, []);
    await host.disposeAll();
    assert.deepEqual(await readdir(join(workDir, "receipts")), []);
    assert.deepEqual(await readdir(join(workDir, "runs")), [basename(receiptPath)]);
    assert.equal(await readFile(join(workDir, "runs", basename(receiptPath)), "utf8"), "partial receipt");
  });
}

test("initial interruption with no receipt still marks the destination indeterminate", async t => {
  let receiptPath = "";
  const { run, workDir } = await setup(t, "write", planDigest, async (_, path) => {
    receiptPath = path;
  }, "auto-planned", { action: "execute", truncated: true, exitCode: null });
  await run("plan", workflow);
  assert(!(await run("execute", { planDigest })).ok);
  const result = await run("resume", { receiptPath });
  assert(!result.ok && result.errorCode === "denied" && /indeterminate/.test(result.error));
  assert.deepEqual(await readdir(join(workDir, "runs")), []);
});

test("real link loses to a competing destination without overwriting it", async t => {
  const { run, file, workDir } = await setup(t);
  const original = fs.link;
  const mock = t.mock.method(fs, "link", async (tmp: string, target: string) => {
    await writeFile(target, "competing file", { flag: "wx" });
    await original(tmp, target);
  });
  syncBuiltinESMExports();
  try {
    const result = await run("plan", workflow);
    assert(!result.ok && /tampering/.test(result.error));
    assert.equal(mock.mock.callCount(), 1);
    assert.equal(await readFile(file, "utf8"), "competing file");
    assert.deepEqual(await readdir(join(workDir, "plans")), [basename(file)]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("unsupported hardlink publication fails closed without rename", async t => {
  for (const code of ["EXDEV", "ENOSYS", "EACCES"]) {
    const { run, workDir } = await setup(t);
    const mock = t.mock.method(fs, "link", async () => { throw Object.assign(new Error(code), { code }); });
    const moved = t.mock.method(fs, "rename");
    syncBuiltinESMExports();
    try {
      const result = await run("plan", workflow);
      assert(!result.ok && result.error === code);
      assert.equal(moved.mock.callCount(), 0);
      assert.deepEqual(await readdir(join(workDir, "plans")), []);
    } finally { moved.mock.restore(); mock.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("explicit replan restores a removed plan but cannot adopt an unexpected replacement", async t => {
  const { file, run, calls } = await setup(t, "write", planDigest, undefined, "auto-planned");
  assert((await run("plan", workflow)).ok);
  await rename(file, file + ".prior");
  assert(!(await run("execute", { planDigest })).ok);
  await writeFile(file, await readFile(file + ".prior"));
  assert(!(await run("execute", { planDigest })).ok);
  assert(!(await run("plan", workflow)).ok);
  await unlink(file);
  assert((await run("plan", workflow)).ok);
  assert((await run("execute", { planDigest })).ok);
  assert.deepEqual(calls, ["plan", "plan", "plan", "execute"]);
});

test("failed thumbnail eviction retains ownership for the next inspection or disposal", async t => {
  for (const retryOnDispose of [false, true]) {
    const { host, dir, inspect } = await previewFixture(t);
    const { thumbnailPath } = await inspect();
    await Promise.all(Array.from({ length: 31 }, inspect));
    let attempts = 0;
    const original = fs.unlink;
    const mock = t.mock.method(fs, "unlink", async (path: string) => {
      if (path === thumbnailPath && ++attempts === 1) throw Object.assign(new Error("busy"), { code: "EPERM" });
      await original(path);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(inspect(), { code: "EPERM" });
      await readFile(thumbnailPath);
      if (!retryOnDispose) {
        await inspect();
        assert.equal((await readdir(dir)).length, 32);
        await assert.rejects(readFile(thumbnailPath), { code: "ENOENT" });
      }
      await host.disposeAll();
      assert.equal(attempts, 2);
      assert.deepEqual(await readdir(dir), []);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("staging unlink retries transient Windows errors before returning a single-link plan", async t => {
  const { run, file, workDir } = await setup(t);
  const original = fs.unlink;
  let attempts = 0;
  const mock = t.mock.method(fs, "unlink", async (path: string) => {
    if (path.endsWith(".tmp")) {
      attempts++;
      if (attempts <= 2) throw Object.assign(new Error("busy"), { code: attempts === 1 ? "EPERM" : "EBUSY" });
    }
    return original(path);
  });
  syncBuiltinESMExports();
  try {
    assert((await run("plan", workflow)).ok);
    assert.equal(attempts, 3);
    assert((await run("plan", workflow)).ok);
    assert.equal((await fs.lstat(file)).nlink, 1);
    assert.deepEqual(await readdir(join(workDir, "plans")), [basename(file)]);
    assert((await run("execute", { planDigest })).ok);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

for (const restart of [false, true]) {
  test("replan recovers a stranded staging link " + (restart ? "after plugin restart" : "in the same session"), async t => {
    const { run, host, workDir, client, file } = await setup(t);
    const original = fs.unlink;
    let attempts = 0;
    const mock = t.mock.method(fs, "unlink", async (path: string) => {
      if (path.endsWith(".tmp")) {
        attempts++;
        throw Object.assign(new Error("temporarily locked"), { code: "EPERM" });
      }
      return original(path);
    });
    syncBuiltinESMExports();
    try {
      const result = await run("plan", workflow);
      assert(!result.ok && /temporarily locked/.test(result.error));
      assert.equal(attempts, 4);
      assert.equal((await fs.lstat(file)).nlink, 2);
      await assert.rejects(readCheckedFile(file, workDir), /Unsafe/);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }

    if (restart) {
      await host.disposeAll();
      const fresh = new PluginHost();
      try {
        await fresh.use(createD5LitePlugin({ client, workDir, approvalMode: "auto-planned" }));
        const results = await fresh.createPipeline().run([
          { id: "plan", name: "d5_workflow_plan", args: workflow },
          { id: "execute", name: "d5_workflow_execute", args: { planDigest } },
        ], new AbortController().signal);
        assert.deepEqual(results.map(r => r.ok), [true, true]);
      } finally { await fresh.disposeAll(); }
    } else {
      assert((await run("plan", workflow)).ok);
      assert((await run("execute", { planDigest })).ok);
    }
    assert.equal((await fs.lstat(file)).nlink, 1);
    assert.deepEqual(await readdir(join(workDir, "plans")), [basename(file)]);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), workflow.workflow);
  });
}

test("EEXIST winner with its own staging link is verified and recovered", async t => {
  const { run, workDir, file } = await setup(t);
  const original = fs.link;
  const mock = t.mock.method(fs, "link", async (tmp: string, target: string) => {
    await writeFile(target, await readFile(tmp), { flag: "wx" });
    await original(target, join(workDir, "plans", "." + basename(target) + "." + randomUUID() + ".tmp"));
    await original(tmp, target);
  });
  syncBuiltinESMExports();
  try {
    assert((await run("plan", workflow)).ok);
    assert.equal(mock.mock.callCount(), 1);
    assert.equal((await fs.lstat(file)).nlink, 1);
    assert.deepEqual(await readdir(join(workDir, "plans")), [basename(file)]);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("foreign hardlinks, mismatched siblings and extra links never qualify for cleanup", async t => {
  const { run, file, workDir } = await setup(t);
  const dir = join(workDir, "plans");
  assert((await run("plan", workflow)).ok);
  const prefix = "." + basename(file) + ".";
  const sibling = prefix + randomUUID() + ".tmp";
  const decoy = join(dir, prefix + randomUUID() + ".tmp");
  await writeFile(decoy, await readFile(file));
  for (const foreign of [join(dir, "foreign"), join(dir, prefix + "unowned.tmp"), join(workDir, sibling),
    join(dir, ".other." + randomUUID() + ".tmp"), join(dir, sibling + ".tmp")]) {
    await link(file, foreign);
    assert(!(await run("plan", workflow)).ok);
    assert(!(await run("execute", { planDigest })).ok);
    assert.equal((await fs.lstat(foreign)).nlink, 2);
    assert.equal((await fs.lstat(decoy)).nlink, 1);
    await unlink(foreign);
  }
  await link(file, join(dir, sibling));
  await link(file, join(dir, "third"));
  assert(!(await run("plan", workflow)).ok);
  assert.equal((await fs.lstat(join(dir, sibling))).nlink, 3);
});

test("staging recovery requires exact expected bytes and is never performed by execute", async t => {
  const { run, file, workDir } = await setup(t);
  assert((await run("plan", workflow)).ok);
  const bytes = await readFile(file);
  const sibling = join(workDir, "plans", "." + basename(file) + "." + randomUUID() + ".tmp");
  await link(file, sibling);
  assert(!(await run("execute", { planDigest })).ok);
  assert.equal((await fs.lstat(sibling)).nlink, 2);
  await writeFile(sibling, Buffer.alloc(bytes.length, 42));
  const invalid = await run("plan", workflow);
  assert(!invalid.ok && /tampering/.test(invalid.error));
  assert.equal((await fs.lstat(sibling)).nlink, 2);
  await writeFile(file, bytes);
  assert((await run("plan", workflow)).ok);
  assert.equal((await fs.lstat(file)).nlink, 1);
});
