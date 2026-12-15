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

test("eight tools, compiler diagnostics and frozen plan metadata", async t => {
  const { host, run } = await setup(t);
  assert.equal(host.tools.length, 8);
  assert.equal(host.tools.filter(tool => tool.executionMode === "write").length, 3);
  assert.match(host.buildSystemPrompt(), /d5_help.*d5_workflow_validate.*d5_workflow_plan.*d5_workflow_execute/);
  const invalid = await run("validate", workflow);
  assert(invalid.ok);
  assert.deepEqual(invalid.value, { ok: false, diagnostics: [{ code: "repair" }], raw: { diagnostics: [{ code: "repair" }] } });
  const plan = await run("plan", workflow);
  assert(plan.ok && Object.isFrozen(plan.value));
  assert.equal((plan.value as { contractSetDigest: string }).contractSetDigest, "set");
});

test("help renders compact single-line operation details without changing canonical results", async t => {
  const { host } = await setup(t);
  const { output } = host.tools.find(tool => tool.name === "d5_help")!;
  const operation = { name: "lite.light.patch.color" };
  const contracts = [{ version: 1 }];
  const sections = [{ text: "x".repeat(45_000) }];
  const raw = { ok: true, payload: { operation, contracts, sections }, diagnostics: [], stderr: "verbose log" };
  const value = output.validate(structuredClone(raw));
  const [block] = output.render({ operation: operation.name }, value);
  assert.equal(block.text, JSON.stringify({ ok: true, operation, contracts }));
  assert.deepEqual(value, raw);

  const search = { ok: true, payload: { matches: [operation] } };
  assert.equal(output.render({ search: "color" }, { ...search, stderr: "log" })[0].text,
    JSON.stringify(search));
  const failure = { ...raw, ok: false, diagnostics: [{ severity: "error", code: "invalid_arguments" }] };
  assert.equal(output.render({ operation: operation.name }, failure)[0].text, JSON.stringify(failure));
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

test("disposal cancels and drains running CLI before returning, quarantining interrupted receipts", async t => {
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
  const recovery = await readdir(join(workDir, "runs"));
  assert.equal(recovery.length, 1);
  assert.equal(await readFile(join(workDir, "runs", recovery[0]), "utf8"), "partial");
  assert.deepEqual(await readdir(join(workDir, "receipts")), []);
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
  for (const action of ["apply", "execute", "resume"]) {
    const tool = host.tools.find(tool => tool.name === "d5_workflow_" + action)!;
    const args = action === "apply" ? workflow : action === "resume" ? { receiptPath } : { planDigest };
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

async function costFixture(t: TestContext, runner: import("../src/index.js").D5CliRunner, maxRenderBytes: number | null = 1024,
  suffix = "") {
  const base = await fs.realpath(await mkdtemp(join(tmpdir(), "cost-")));
  const workDir = join(base, suffix);
  const client = new D5LiteCliClient({ workDir, cliPath: "mock", runner });
  const host = new PluginHost();
  t.after(async () => { await host.disposeAll(); await rm(base, { recursive: true }); });
  await host.use(createD5LitePlugin({ client, workDir, maxRenderBytes: maxRenderBytes ?? undefined, approvalMode: "auto-planned" }));
  const pipeline = host.createPipeline();
  const run = async (name: string, args: unknown, signal = new AbortController().signal) =>
    (await pipeline.run([{ id: "cost", name: "d5_" + name, args }], signal))[0];
  return { workDir, host, client, run };
}

function reply(payload: unknown, exitCode = 0, stderr = "") {
  return { stdout: JSON.stringify(payload), exitCode, stderr, truncated: false };
}

test("plan projects only operation identifiers and keeps the full canonical segments", async t => {
  const segments = [{ steps: [{ id: "light", type: "patch", schema: "x".repeat(45000) }] }];
  const { run } = await costFixture(t, async () => reply({ plan: { planDigest, segments } }));
  const result = await run("workflow_plan", workflow);
  assert(result.ok);
  assert.deepEqual((result.value as { segments: unknown }).segments, segments);
  const text = result.content[0].text!;
  assert(Buffer.byteLength(text) < 1024);
  assert.deepEqual(JSON.parse(text), { ok: true, planDigest, segmentCount: 1, risk: "unknown",
    effectiveRequires: [], contractSetDigest: null, operations: [{ id: "light", type: "patch" }] });
});

test("apply denies ask even with approval and rejects invalid options before compiling", async t => {
  const ask = await setup(t);
  const result = await ask.run("apply", workflow);
  assert(!result.ok);
  assert.match(result.error, /requires approvalMode 'auto-planned'/);
  assert.deepEqual([ask.calls, ask.approvals], [[], []]);
  const auto = await setup(t, "write", planDigest, undefined, "auto-planned");
  for (const options of [{ hostId: "-bad" }, { hostPid: -1 }, { timeoutMs: 600001 }, { details: 1 }, { workflow: [] }]) {
    assert(!(await auto.run("apply", { ...workflow, ...options })).ok);
  }
  assert.deepEqual(auto.calls, []);
});

test("apply compiler failures stop before publication or mutation", async t => {
  for (const phase of ["validate", "plan"]) {
    const calls: string[] = [];
    const { run, workDir } = await costFixture(t, async (_, args) => {
      calls.push(args[1]);
      return args[1] === phase ? reply({ diagnostics: ["repair"] }, 1, "reason") : reply({});
    });
    const result = await run("workflow_apply", workflow);
    assert(result.ok);
    assert.deepEqual(result.value, { ok: false, phase, diagnostics: ["repair"], stderr: "reason",
      [phase === "validate" ? "raw" : "payload"]: { diagnostics: ["repair"] } });
    assert.deepEqual(calls, phase === "plan" ? ["validate", "plan"] : ["validate"]);
    for (const dir of ["plans", "receipts", "runs", "spills"]) assert.deepEqual(await readdir(join(workDir, dir)), []);
  }
});

test("apply pins, snapshots, spills resumable failures and shares receipts with resume", async t => {
  const diagnostics = [{ code: "retry", description: "repair" }];
  const calls: string[] = [];
  const { run, workDir, host } = await costFixture(t, async (_, args) => {
    const action = args[1];
    calls.push(action);
    if (args.includes("--receipt")) {
      assert.equal(args[args.indexOf("--approve-plan") + 1], planDigest);
      assert(args[3].startsWith(join(workDir, "runs")));
      assert.deepEqual(JSON.parse(await readFile(args[3], "utf8")), workflow.workflow);
      await writeFile(args[args.indexOf("--receipt") + 1], "{}");
      if (action === "execute") {
        assert(args.includes("--details") && args.includes("host"));
        return reply({ diagnostics, summary: "failed", results: ["\u6e2c\u8a66".repeat(4000)] }, 1, "log".repeat(500) + "reason");
      }
    }
    return reply({ planDigest, runtimeRequires: ["noise"], steps: [{ schema: {}, result: { description: "keep" } }] });
  });
  const result = await run("workflow_apply", { ...workflow, details: true, hostId: "host" });
  if (!result.ok) assert.fail(result.error);
  const text = result.content[0].text!;
  const view = JSON.parse(text);
  assert(Buffer.byteLength(text) <= 1024 && view.spilled && view.head && view.tail.endsWith("reason"));
  assert.equal(view.phase, "execute");
  assert.equal(view.planDigest, planDigest);
  assert.equal(view.summary, "failed");
  assert.deepEqual(view.diagnostics, diagnostics);
  assert.equal(view.spillPath, join(workDir, "spills", basename(view.spillPath)));
  const bytes = await readFile(view.spillPath);
  assert.equal(bytes.length, view.totalBytes);
  assert.deepEqual(JSON.parse(bytes.toString()), result.value);
  const resumed = await run("workflow_resume", { receiptPath: view.receiptPath, planDigest });
  assert(resumed.ok);
  const payload = JSON.parse(resumed.content[0].text!).payload;
  assert.deepEqual(payload.steps, [{ result: { description: "keep" } }]);
  assert(!("runtimeRequires" in payload));
  assert.deepEqual(calls, ["validate", "plan", "execute", "resume"]);
  assert.equal((await readdir(join(workDir, "plans"))).length, 1);
  assert.deepEqual(await readdir(join(workDir, "runs")), []);
  await host.disposeAll();
  assert.deepEqual(await readdir(join(workDir, "spills")), []);
});

test("batch help validates upfront, bounds concurrency, preserves order and reports partial failure", async t => {
  const calls: string[] = [];
  let live = 0, peak = 0;
  const { run } = await costFixture(t, async (_, args) => {
    calls.push(args[2]);
    assert(args.includes("--dev"));
    peak = Math.max(peak, ++live);
    await new Promise(resolve => setImmediate(resolve));
    live--;
    return args[2] === "bad" ? reply({ diagnostics: ["missing"] }, 1, "reason")
      : reply({ operation: { name: args[2], docsRoot: "noise" }, contractSet: {} }, 0, "noise");
  });
  for (const operations of [[], Array(13).fill("a"), ["a", 1], ["a", " "], "a"]) {
    assert(!(await run("help", { operations })).ok);
  }
  for (const key of ["operation", "workflow", "topic", "search", "limit"]) {
    assert(!(await run("help", { operations: ["a"], [key]: "b" })).ok);
  }
  assert.deepEqual(calls, []);
  const names = ["a", "b", "bad", "c", "d", "__proto__"];
  const result = await run("help", { operations: [...names, "b"], dev: true });
  assert(result.ok);
  assert.deepEqual(calls, names);
  assert.equal(peak, 4);
  const view = JSON.parse(result.content[0].text!);
  assert.equal(view.ok, false);
  assert.deepEqual(view.failed, ["bad"]);
  assert.deepEqual(Object.keys(view.operations), names);
  assert.deepEqual(view.operations.a, { ok: true, operation: { name: "a" } });
  assert.equal(view.operations.bad.stderr, "reason");
});

test("batch cancellation drains active workers and skips remaining operations", async t => {
  const controller = new AbortController();
  let calls = 0, drained = 0;
  const { run } = await costFixture(t, async (_, args, { signal }) => {
    const done = new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve()));
    if (++calls === 4) controller.abort();
    await done;
    drained++;
    return reply({});
  });
  assert(!(await run("help", { operations: ["a", "b", "c", "d", "e"] }, controller.signal)).ok);
  assert.deepEqual([calls, drained], [4, 4]);
});

test("UTF-8 spill budget, FIFO, disposal and pinned directory replacement", async t => {
  const { run, workDir, host, client } = await costFixture(t, async () => reply({ operation: "\u6e2c".repeat(500) }));
  for (const maxRenderBytes of [1023, 65537, 2048.5, NaN]) {
    assert.throws(() => createD5LitePlugin({ workDir, client, maxRenderBytes }), RangeError);
  }
  const dir = join(workDir, "spills");
  const names: string[] = [];
  for (let i = 0; i < 65; i++) {
    const result = await run("help", i ? { operation: "x" } : { operations: ["x"] });
    assert(result.ok);
    const text = result.content[0].text!;
    const view = JSON.parse(text);
    assert(view.spilled && view.head && view.tail && Buffer.byteLength(text) <= 1024);
    names.push(basename(view.spillPath));
  }
  assert.deepEqual((await readdir(dir)).sort(), names.slice(2).sort());
  await host.disposeAll();
  assert.deepEqual(await readdir(dir), []);
  const fresh = new PluginHost();
  await fresh.use(createD5LitePlugin({ workDir, client, maxRenderBytes: 1024 }));
  await rename(dir, dir + "-old");
  await mkdir(dir);
  const [result] = await fresh.createPipeline().run([{ id: "1", name: "d5_help", args: {} }], new AbortController().signal);
  assert(result.ok && JSON.parse(result.content[0].text).spillError);
  assert(Buffer.byteLength(result.content[0].text) <= 1024);
  assert.deepEqual(await readdir(dir), []);
  await fresh.disposeAll();
});

test("standalone execute spills at the default limit with its receipt and full canonical data", async t => {
  const { run } = await costFixture(t, async (_, args) => {
    if (!args.includes("--receipt")) return reply({ planDigest });
    await writeFile(args[args.indexOf("--receipt") + 1], "{}");
    return reply({ steps: [{ observations: ["x".repeat(9000)] }], schema: "noise" });
  }, null);
  assert((await run("workflow_plan", workflow)).ok);
  const result = await run("workflow_execute", { planDigest });
  if (!result.ok) assert.fail(result.error);
  const text = result.content[0].text!;
  const envelope = JSON.parse(text);
  assert(envelope.ok && envelope.spilled && envelope.receiptPath && Buffer.byteLength(text) <= 8192);
  assert.deepEqual(JSON.parse(await readFile(envelope.spillPath, "utf8")), result.value);
});

test("apply respects a deny introduced during the last guard check", async t => {
  const { host, calls, run } = await setup(t, "write", planDigest, undefined, "auto-planned");
  let checks = 0;
  host.guards.register(() => ++checks === 2 ? { kind: "deny", reason: "external" } : undefined);
  const result = await run("apply", workflow);
  assert(!result.ok);
  assert.equal(result.errorCode, "denied");
  assert.equal(checks, 2);
  assert.deepEqual(calls, []);
});

test("a later guard cannot dispatch with the pending guard's arguments and signal", async t => {
  const { host, run, calls } = await setup(t, "write", planDigest, undefined, "auto-planned");
  let passes = 0;
  let error = "";
  host.guards.register(async ({ call, signal, tool }) => {
    if (++passes !== 2) return;
    try { await tool.execute(call.args, { signal, approved: true }); }
    catch (failure) { error = String(failure); }
    return { kind: "deny", reason: "blocked" };
  });
  const denied = await run("apply", workflow);
  assert(!denied.ok && denied.errorCode === "denied");
  assert.match(error, /Guarded pipeline dispatch required/);
  assert.deepEqual(calls, []);
});

test("middleware cannot replay the final write continuation under one approval", async t => {
  const { host, run, calls, approvals } = await setup(t);
  await run("plan", workflow);
  let replay = "";
  host.hooks.on("tools/execute", context => ({ ...context, async run(exec) {
    const first = await context.run(exec);
    try { await context.run(exec); } catch (error) { replay = String(error); }
    return first;
  } }));
  assert((await run("execute", { planDigest })).ok);
  assert.match(replay, /already dispatched/);
  assert.deepEqual(calls, ["plan", "execute"]);
  assert.equal(approvals.length, 1);
});

test("apply rechecks execute-only policy on the pinned plan, including late registration", async t => {
  for (const mode of ["early", "during plan", "hook"]) {
    const actions: string[] = [];
    const { host, run } = await costFixture(t, async (_, args) => {
      actions.push(args[1]);
      if (mode === "during plan" && args[1] === "plan") deny();
      return reply({ planDigest });
    });
    function deny() {
      host.guards.register(({ call, tool }) => {
        if (call.name !== "d5_workflow_execute") return;
        assert.equal(tool.name, call.name);
        assert.deepEqual(call.args, { planDigest, hostPid: 42 });
        return { kind: "deny", reason: "execute policy" };
      });
    }
    if (mode === "early") deny();
    if (mode === "hook") host.hooks.on("tools/pre-execute", ctx => ctx.call.name === "d5_workflow_execute"
      ? { ...ctx, decision: { kind: "deny", reason: "execute policy" } } : undefined);
    const result = await run("workflow_apply", { ...workflow, hostPid: 42 });
    assert(!result.ok && result.errorCode === "denied" && result.error === "execute policy");
    assert.deepEqual(actions, ["validate", "plan"]);
  }
});

test("unavailable spills and long paths preserve settled apply recovery fields and resume", async t => {
  for (const long of [true, false]) {
    const { workDir, run } = await costFixture(t, async (_, args) => {
      if (args.includes("--receipt")) await writeFile(args[args.indexOf("--receipt") + 1], "{}");
      return reply({ planDigest, results: ["x".repeat(10000)] });
    }, 1024, long ? "\u6e2c".repeat(135) : "");
    const dir = join(workDir, "spills");
    if (!long) {
      await rename(dir, dir + "-replaced");
      await mkdir(dir);
    }
    const result = await run("workflow_apply", workflow);
    if (!result.ok) assert.fail(result.error);
    const view = JSON.parse(result.content[0].text);
    assert(Buffer.byteLength(result.content[0].text) <= 1024);
    assert(view.spillError && view.ok && view.phase === "execute");
    assert.equal(view.planDigest, planDigest);
    assert.equal(view.receiptPath, (result.value as { receiptPath: string }).receiptPath);
    assert.equal(await readFile(view.receiptPath, "utf8"), "{}");
    assert.deepEqual(await readdir(dir), []);
    const resumed = await run("workflow_resume", { planDigest, receiptPath: view.receiptPath });
    assert(resumed.ok && JSON.parse(resumed.content[0].text).spillError);
  }
});

test("malformed CLI JSON and runner exceptions quarantine partial initial and resume receipts", async t => {
  for (const mode of ["truncated", "malformed", "throw", "resume"]) {
    let receiptPath = "";
    const { run, workDir } = await costFixture(t, async (_, args) => {
      if (!args.includes("--receipt")) return reply({ planDigest });
      const target = args[args.indexOf("--receipt") + 1];
      if (args[1] === "execute") receiptPath = target;
      if (mode === "resume" && args[1] !== "resume") {
        await writeFile(target, "{}");
        return reply({});
      }
      await writeFile(target, "partial");
      if (mode === "throw") throw new Error("lost transport");
      return { stdout: "{", stderr: "", truncated: mode === "truncated", exitCode: mode === "truncated" ? null : 0 };
    });
    const applied = await run("workflow_apply", workflow);
    const result = mode === "resume" ? await run("workflow_resume", { receiptPath }) : applied;
    assert(!result.ok && /indeterminate/.test(result.error));
    assert.equal(await readFile(join(workDir, "runs", basename(receiptPath)), "utf8"), "partial");
    if (mode === "resume") assert.equal(await readFile(receiptPath, "utf8"), "{}");
    else await assert.rejects(readFile(receiptPath), { code: "ENOENT" });
    const replay = await run("workflow_resume", { receiptPath });
    assert(!replay.ok && replay.errorCode === "denied" && /indeterminate/.test(replay.error));
  }
});

test("spill FIFO refuses admission on EBUSY and invalidates prepared renders on eviction and disposal", async t => {
  const { run, host, workDir } = await costFixture(t, async () => reply({ operation: "x".repeat(1500) }));
  const dir = join(workDir, "spills");
  const tool = host.tools.find(tool => tool.name === "d5_help")!;
  const first = await run("help", { operation: "x" });
  assert(first.ok);
  const path = JSON.parse(first.content[0].text).spillPath;
  const pure = renderD5ToolOutput(tool.name, first.value);
  assert(!JSON.parse(pure).spilled);
  assert.equal(tool.output.render({}, first.value)[0].text, first.content[0].text);
  for (let i = 1; i < 63; i++) assert((await run("help", {})).ok);
  const unlink = fs.unlink;
  const mock = t.mock.method(fs, "unlink", async (current: string) => {
    if (current === path) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    await unlink(current);
  });
  syncBuiltinESMExports();
  try {
    const fallback = await run("help", {});
    assert(fallback.ok && JSON.parse(fallback.content[0].text).spillError);
    assert.equal((await readdir(dir)).length, 63);
    await readFile(path);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  const next = await run("help", {});
  assert(next.ok && JSON.parse(next.content[0].text).spilled);
  assert.equal(tool.output.render({}, first.value)[0].text, pure);
  await host.disposeAll();
  assert.equal(tool.output.render({}, next.value)[0].text, pure);
  assert.deepEqual(await readdir(dir), []);
});

test("abort during spill link publication leaves no staging or final file", async t => {
  const { run, workDir } = await costFixture(t, async () => reply({ operation: "x".repeat(2000) }));
  const controller = new AbortController();
  const original = fs.link;
  const mock = t.mock.method(fs, "link", async (source: string, target: string) => {
    await original(source, target);
    controller.abort();
  });
  syncBuiltinESMExports();
  try {
    const result = await run("help", {}, controller.signal);
    assert(!result.ok && result.errorCode === "aborted");
    assert.deepEqual(await readdir(join(workDir, "spills")), []);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("isolated spill staging is retried on dispose even when preview cleanup fails", async t => {
  const { run, workDir, host } = await costFixture(t, async () => reply({ operation: "x".repeat(2000) }));
  const path = join(workDir, "source.png");
  await writeFile(path, encodeRgbPng(2, 2, Buffer.alloc(12)));
  const preview = await run("inspect_preview", { path });
  assert(preview.ok);
  const thumbnail = JSON.parse(preview.content[0].text).thumbnailPath;
  assert((await run("help", {})).ok);
  const original = fs.unlink;
  let lock = true;
  const mock = t.mock.method(fs, "unlink", async (current: string) => {
    if (current === thumbnail || lock && current.endsWith(".tmp")) {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    await original(current);
  });
  syncBuiltinESMExports();
  try {
    const fallback = await run("help", {});
    assert(fallback.ok && JSON.parse(fallback.content[0].text).spillError);
    lock = false;
    await assert.rejects(host.disposeAll(), AggregateError);
    assert.deepEqual(await readdir(join(workDir, "spills")), []);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("oversized validate and plan failures stay in memory with error diagnostics ahead of warnings", async t => {
  const primary = { severity: "error", description: "fix the light" };
  for (const phase of ["validate", "plan"]) {
    const { run, workDir } = await costFixture(t, async (_, args) => args[1] !== phase ? reply({}) :
      reply({ diagnostics: [{ severity: "warning", message: "x".repeat(3000) }, primary, "y".repeat(3000)] }, 1));
    const result = await run("workflow_apply", workflow);
    assert(result.ok && Buffer.byteLength(result.content[0].text) <= 1024);
    const view = JSON.parse(result.content[0].text);
    assert.equal(view.phase, phase);
    assert.deepEqual(view.diagnostics[0], primary);
    assert(!view.spilled);
    for (const dir of ["spills", "runs", "plans", "receipts"]) assert.deepEqual(await readdir(join(workDir, dir)), []);
  }
});

test("batch help retains ordered immutable raw contracts and compacts only the projection", async t => {
  const { run } = await costFixture(t, async (_, args) =>
    reply({ operation: args[2], docsRoot: "private", contractSet: "raw", sections: ["verbose"] }, 0, "log"));
  const result = await run("help", { operations: ["10", "2", "10"] });
  assert(result.ok);
  const value = result.value as { order: string[]; operations: Record<string, { payload: object; stderr: string }> };
  assert.deepEqual(value.order, ["10", "2"]);
  assert(Object.isFrozen(value.operations["10"].payload));
  assert.deepEqual(value.operations["10"].payload, { operation: "10", docsRoot: "private", contractSet: "raw", sections: ["verbose"] });
  assert.equal(value.operations["2"].stderr, "log");
  const projected = JSON.parse(result.content[0].text);
  assert.deepEqual(projected.order, value.order);
  assert.deepEqual(projected.operations["2"], { ok: true, operation: "2" });
});

test("simultaneous help batches share four slots and cancelled waiters never spawn", async t => {
  let live = 0, peak = 0;
  const seen: string[] = [];
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { client } = await costFixture(t, async (_, args) => {
    seen.push(args[2]);
    peak = Math.max(peak, ++live);
    if (live === 4) ready.resolve();
    await release.promise;
    live--;
    return reply({});
  });
  const signal = new AbortController().signal;
  const controller = new AbortController();
  const first = client.helpBatch({ operations: ["a", "b", "c", "d", "e"] }, signal);
  await ready.promise;
  const cancelled = client.helpBatch({ operations: ["never"] }, controller.signal);
  const second = client.helpBatch({ operations: ["f", "g", "h", "i"] }, signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  release.resolve();
  await assert.rejects(cancelled, { name: "AbortError" });
  await Promise.all([first, second]);
  assert.equal(peak, 4);
  assert.equal(seen.length, 9);
  assert(!seen.includes("never"));
});

test("plan bounds adversarial risk, digest, requirements and operation identifiers", () => {
  for (const risk of ["x".repeat(990), "\u6e2c".repeat(990)]) {
    const simple = renderD5ToolOutput("d5_workflow_plan", { ok: true, planDigest, risk, segments: [] });
    assert(Buffer.byteLength(simple) < 1024);
    const text = renderD5ToolOutput("d5_workflow_plan", { ok: true, planDigest, risk,
      contractSetDigest: "a".repeat(3000), effectiveRequires: ["b".repeat(3000)], segments: [{ id: "c".repeat(3000) }] });
    assert(Buffer.byteLength(text) < 1024);
    assert.equal(JSON.parse(text).planDigest, planDigest);
  }
});

test("workflow rendering preserves semantic descriptions and schema property names", () => {
  const error = { description: "required field is missing" };
  const properties = { description: { type: "string", description: "caption" } };
  const payload = { error, contract: { schema: { properties } }, schema: { properties }, runtimeRequires: ["ignore"] };
  const view = JSON.parse(renderD5ToolOutput("d5_workflow_apply", { ok: false, payload }));
  assert.deepEqual(view.payload, { error, contract: { schema: { properties } }, schema: { properties } });
});

test("apply-only revocation during planning or the pinned execute check prevents mutation", async t => {
  for (const duringPlan of [true, false]) {
    const actions: string[] = [];
    const { host, run } = await costFixture(t, async (_, args) => {
      actions.push(args[1]);
      if (duringPlan && args[1] === "plan") revoke();
      return reply({ planDigest });
    });
    function revoke() {
      host.guards.register(({ call }) => call.name === "d5_workflow_apply"
        ? { kind: "deny", reason: "apply revoked" } : undefined);
    }
    let registered = false;
    if (!duringPlan) host.guards.register(({ call }) => {
      if (call.name === "d5_workflow_execute" && !registered) {
        registered = true;
        revoke();
      }
      return undefined;
    });
    const result = await run("workflow_apply", workflow);
    assert(!result.ok && result.errorCode === "denied" && result.error === "apply revoked");
    assert.deepEqual(actions, ["validate", "plan"]);
  }
});

test("receipt read EBUSY and ENOENT retain CLI success and block resume as indeterminate", async t => {
  for (const code of ["EBUSY", "ENOENT"]) {
    let path = "";
    const { run } = await costFixture(t, async (_, args) => {
      if (args[1] !== "execute") return reply({ planDigest });
      path = args[args.indexOf("--receipt") + 1];
      if (code === "EBUSY") await writeFile(path, "{}");
      return reply({ results: ["scene changed", "x".repeat(3000)] });
    });
    const original = fs.open;
    const mock = t.mock.method(fs, "open", async (file: string, flags: number, mode?: number) => {
      if (file === path) throw Object.assign(new Error("receipt busy"), { code });
      return original(file, flags, mode);
    });
    syncBuiltinESMExports();
    try {
      const result = await run("workflow_apply", workflow);
      if (!result.ok) assert.fail(result.error);
      const value = result.value as { ok: boolean; indeterminate: boolean; payload: { results: string[] }; receiptError: string };
      assert(value.ok && value.indeterminate && value.receiptError);
      assert.equal(value.payload.results[0], "scene changed");
      const view = JSON.parse(result.content[0].text);
      assert(view.ok && view.indeterminate && view.receiptPath === path && view.planDigest === planDigest);
      const replay = await run("workflow_resume", { receiptPath: path });
      assert(!replay.ok && replay.errorCode === "denied" && /indeterminate/.test(replay.error));
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("a locked temporary workflow cannot conceal a settled write and is retried on disposal", async t => {
  const { host, run, workDir } = await setup(t);
  await run("plan", workflow);
  const original = fs.unlink;
  const mock = t.mock.method(fs, "unlink", async (path: string) => {
    if (path.endsWith(".workflow.json")) throw Object.assign(new Error("locked"), { code: "EBUSY" });
    await original(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await run("execute", { planDigest });
    assert(result.ok);
    const view = JSON.parse(result.content[0].text);
    assert(view.ok && view.receiptPath && !view.indeterminate);
    assert.equal((await readdir(join(workDir, "runs"))).length, 1);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  await host.disposeAll();
  assert.deepEqual(await readdir(join(workDir, "runs")), []);
});

test("both locked spill links count toward capacity and are reconciled at disposal", async t => {
  const { run, workDir, host } = await costFixture(t, async () => reply({ operation: "x".repeat(2000) }));
  const dir = join(workDir, "spills");
  const original = fs.unlink;
  const mock = t.mock.method(fs, "unlink", async (path: string) => {
    if (path.startsWith(dir)) throw Object.assign(new Error("locked pair"), { code: "EBUSY" });
    await original(path);
  });
  syncBuiltinESMExports();
  try {
    const first = await run("help", {});
    assert(first.ok && JSON.parse(first.content[0].text).spillError);
    assert.equal((await readdir(dir)).length, 2);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  for (let i = 0; i < 65; i++) {
    const result = await run("help", {});
    assert(result.ok && JSON.parse(result.content[0].text).spilled);
  }
  assert((await readdir(dir)).length <= 64);
  await host.disposeAll();
  assert.deepEqual(await readdir(dir), []);
});

test("single help modes share the batch queue and cancellation does not consume a slot", async t => {
  const release = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  let active = 0, peak = 0, count = 0;
  const { client } = await costFixture(t, async () => {
    count++;
    peak = Math.max(peak, ++active);
    if (active === 4) ready.resolve();
    await release.promise;
    active--;
    return reply({});
  });
  const controller = new AbortController();
  const batch = client.helpBatch({ operations: ["a", "b", "c", "d"] }, new AbortController().signal);
  await ready.promise;
  const queued = client.help({ operation: "cancel" }, controller.signal);
  const singles = [{}, { search: "light" }, { operation: "test" }, { topic: "camera" }, { workflow: "w" }]
    .map(opts => client.help(opts));
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  release.resolve();
  await assert.rejects(queued, { name: "AbortError" });
  await Promise.all([batch, ...singles]);
  assert.equal(peak, 4);
  assert.equal(count, 9);
});

test("help removes envelope metadata without stripping contract or schema names", async t => {
  const properties = { docsRoot: {}, liteDocsRoot: {}, contractSet: {}, stderr: {} };
  const operation = { name: "test", schema: { properties }, contract: properties };
  const { run } = await costFixture(t, async () =>
    reply({ operation: { ...operation, docsRoot: "noise" }, contracts: properties, liteDocsRoot: "noise" }, 0, "noise"));
  for (const args of [{ operation: "test" }, { operations: ["test"] }]) {
    const result = await run("help", args);
    assert(result.ok);
    const view = JSON.parse(result.content[0].text);
    assert.deepEqual(view.operations?.test ?? view, { ok: true, operation, contracts: properties });
  }
});

test("tight batch envelopes prefer nested errors and stderr over warnings and spill metadata", async t => {
  const primary = { severity: "error", message: "fix missing target" };
  const warning = { severity: "warning", message: "x".repeat(3000) };
  const { run } = await costFixture(t, async (_, args) => args[2] === "first"
    ? reply({ diagnostics: [warning] }, 1, "other failure")
    : reply({ diagnostics: [warning, primary, warning] }, 1, "y".repeat(3000) + "primary stderr"),
  1024, join("\u6e2c".repeat(140), "\u6e2c".repeat(135)));
  const result = await run("help", { operations: ["first", "second"] });
  assert(result.ok && Buffer.byteLength(result.content[0].text) <= 1024);
  const view = JSON.parse(result.content[0].text);
  const { stderr, ...diagnostic } = view.diagnostics[0];
  assert.deepEqual(diagnostic, { ...primary, operation: "second" });
  assert(stderr.endsWith("primary stderr"));
  assert(view.tail.endsWith("primary stderr"));
});

test("invalid JSON includes a bounded stderr tail in single and batch failures", async t => {
  const { run } = await costFixture(t, async () =>
    ({ ...reply({}, 1, "x".repeat(3000) + "actual cause"), stdout: "{" }));
  const single = await run("help", { operation: "bad" });
  assert(!single.ok && /Invalid CLI JSON.*actual cause/.test(single.error) && Buffer.byteLength(single.error) < 600);
  const batch = await run("help", { operations: ["bad"] });
  assert(batch.ok && Buffer.byteLength(batch.content[0].text) <= 1024);
  assert.match(batch.content[0].text, /actual cause/);
});

test("a valid twelve-operation batch can spill more than 64 MiB of canonical data", async t => {
  // Each response is below the CLI limit. The canonical payload also exposes diagnostics directly.
  const large = reply({ operation: "x".repeat(1600), diagnostics: ["d".repeat(3 * 1024 * 1024)] });
  const { run } = await costFixture(t, async () => large);
  const result = await run("help", { operations: Array.from({ length: 12 }, (_, i) => String(i)) });
  assert(result.ok);
  const view = JSON.parse(result.content[0].text);
  assert(view.spilled && view.totalBytes > 64 * 1024 * 1024);
  assert.equal((await fs.stat(view.spillPath)).size, view.totalBytes);
});

test("oversized spill paths keep the completed canonical help result and a bounded fallback", async t => {
  const operation = "x".repeat(4000);
  const { run } = await costFixture(t, async () => reply({ operation }), 1024,
    join("\u6e2c".repeat(170), "\u6e2c".repeat(170)));
  const result = await run("help", { operation: "large" });
  assert(result.ok && Buffer.byteLength(result.content[0].text) <= 1024);
  const view = JSON.parse(result.content[0].text);
  assert(view.spillError && !view.spilled && view.ok);
  assert.equal((result.value as { payload: { operation: string } }).payload.operation, operation);
});

test("stateful apply policy is rechecked after planning without a registry change", async t => {
  let allowed = true;
  const actions: string[] = [];
  const { host, run, workDir } = await costFixture(t, async (_, args) => {
    actions.push(args[1]);
    if (args[1] === "plan") allowed = false;
    return reply({ planDigest });
  });
  host.guards.register(({ call }) => call.name === "d5_workflow_apply" && !allowed
    ? { kind: "deny", reason: "policy revoked while planning" } : undefined);
  const revision = host.guards.revision;
  const result = await run("workflow_apply", workflow);
  assert(!result.ok && result.errorCode === "denied" && result.error === "policy revoked while planning");
  assert.equal(host.guards.revision, revision);
  assert.deepEqual(actions, ["validate", "plan"]);
  for (const dir of ["receipts", "runs"]) assert.deepEqual(await readdir(join(workDir, dir)), []);
});

for (const count of [63, 64]) {
  test("spill pair has two reserved entries with " + count + " existing files", async t => {
    const { run, workDir, host } = await costFixture(t, async () => reply({ operation: "x".repeat(2000) }));
    const dir = join(workDir, "spills");
    for (let i = 0; i < 63; i++) {
      const result = await run("help", {});
      assert(result.ok && JSON.parse(result.content[0].text).spilled);
    }
    // Model a retained file from a prior session without giving this plugin ownership.
    const foreign = "spill-0000000000000000.json";
    if (count === 64) await writeFile(join(dir, foreign), "retained", { flag: "wx" });
    const existing = await readdir(dir);
    assert.equal(existing.length, count);
    const original = fs.unlink;
    const mock = t.mock.method(fs, "unlink", async (path: string) => {
      if (path.startsWith(dir) && !existing.includes(basename(path))) {
        throw Object.assign(new Error("locked pair"), { code: "EBUSY" });
      }
      await original(path);
    });
    syncBuiltinESMExports();
    let stranded: string[];
    try {
      const failed = await run("help", {});
      assert(failed.ok && JSON.parse(failed.content[0].text).spillError);
      const entries = await readdir(dir);
      assert.equal(entries.length, 64);
      stranded = entries.filter(name => !existing.includes(name));
      assert.equal(stranded.length, 2);
    } finally { mock.mock.restore(); syncBuiltinESMExports(); }
    const retry = await run("help", {});
    assert(retry.ok && JSON.parse(retry.content[0].text).spilled);
    const after = await readdir(dir);
    assert(after.length <= 63 && stranded.every(name => !after.includes(name)));
    await host.disposeAll();
    assert.deepEqual(await readdir(dir), count === 64 ? [foreign] : []);
  });
}

test("oversized validation errors retain raw.error ahead of unrelated warnings", async t => {
  const error = { code: "invalid_material", description: "choose a valid material" };
  const { run } = await costFixture(t, async () =>
    reply({ diagnostics: [{ severity: "warning", message: "x".repeat(5000) }], error }, 1));
  for (const name of ["workflow_apply", "workflow_validate"]) {
    const result = await run(name, workflow);
    assert(result.ok && Buffer.byteLength(result.content[0].text) <= 1024);
    assert.deepEqual(JSON.parse(result.content[0].text).diagnostics[0], error);
  }
});

test("batch failures attribute stderr to its operation even when a higher-priority error has none", async t => {
  const { run } = await costFixture(t, async (_, args) => {
    if (args[2] === "first") return reply({ diagnostics: [{ severity: "warning", message: "warn" }] }, 1, "first log");
    if (args[2] === "second") return reply({ error: { message: "missing" }, detail: "x".repeat(3000) }, 1);
    return reply({}, 1, "third log");
  });
  const result = await run("help", { operations: ["first", "second", "third"] });
  assert(result.ok && Buffer.byteLength(result.content[0].text) <= 1024);
  const view = JSON.parse(result.content[0].text);
  assert.deepEqual(view.diagnostics, [
    { operation: "second", message: "missing", stderr: "" },
    { operation: "first", severity: "warning", message: "warn", stderr: "first log" },
    { operation: "third", stderr: "third log" },
  ]);
  assert(!view.tail.includes("first log") && !view.tail.includes("third log"));
});

for (const locked of [false, true]) {
  const count = locked ? 3 : 2;
  test(count + " hosts serialize shared spill admission at 63 entries" + (locked ? " with EBUSY" : ""), async t => {
    const workDir = await fs.realpath(await mkdtemp(join(tmpdir(), "shared-spills-")));
    const hosts = Array.from({ length: count }, () => new PluginHost());
    const dispose = () => Promise.all(hosts.map(host => host.disposeAll()));
    t.after(async () => { await dispose(); await rm(workDir, { recursive: true }); });
    for (const host of hosts) {
      const client = new D5LiteCliClient({ cliPath: "mock", workDir, runner: async () =>
        reply({ operation: "x".repeat(2000) }) });
      await host.use(createD5LitePlugin({ client, workDir, maxRenderBytes: 1024 }));
    }
    const dir = join(workDir, "spills");
    const foreign = Array.from({ length: 63 - count }, (_, i) => "foreign-" + i + ".json");
    await Promise.all(foreign.map(name => writeFile(join(dir, name), name, { flag: "wx" })));
    const help = async (host: PluginHost) => {
      const [result] = await host.createPipeline().run([{ name: "d5_help", id: "read", args: {} }],
        new AbortController().signal);
      if (!result.ok) assert.fail(result.error);
      assert(Buffer.byteLength(result.content[0].text) <= 1024);
      return JSON.parse(result.content[0].text);
    };
    // Give each host one independently owned eviction candidate.
    for (const host of hosts) assert((await help(host)).spilled);
    const existing = await readdir(dir);
    assert.equal(existing.length, 63);
    const originalLink = fs.link, originalUnlink = fs.unlink;
    const peaks: number[] = [];
    const linkMock = t.mock.method(fs, "link", async (tmp: string, destination: string) => {
      await originalLink(tmp, destination);
      // Keep each pair live long enough for a competing publisher to overlap.
      await new Promise(resolve => setTimeout(resolve, 20));
      peaks.push((await readdir(dir)).length);
    });
    const unlinkMock = t.mock.method(fs, "unlink", async (path: string) => {
      if (locked && path.startsWith(dir) && !existing.includes(basename(path))) {
        throw Object.assign(new Error("both links busy"), { code: "EBUSY" });
      }
      await originalUnlink(path);
    });
    syncBuiltinESMExports();
    try {
      const views = await Promise.all(hosts.map(help));
      assert.deepEqual(peaks, locked ? [64] : [64, 64]);
      assert(views.every(view => locked ? view.ok && view.spillError && !view.spilled : view.spilled));
      assert.equal((await readdir(dir)).length, locked ? 64 : 63);
    } finally {
      linkMock.mock.restore();
      unlinkMock.mock.restore();
      syncBuiltinESMExports();
    }
    await dispose();
    assert.deepEqual((await readdir(dir)).sort(), foreign.sort());
    for (const name of foreign) assert.equal(await readFile(join(dir, name), "utf8"), name);
  });
}
