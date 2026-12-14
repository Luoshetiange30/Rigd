import assert from "node:assert/strict";
import { readdir, link, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { PluginHost } from "@rigd/smart-loop";
import { createD5LitePlugin, D5LiteCliClient } from "../src/index.js";

const planDigest = "sha256:" + "a".repeat(64);
const workflow = { workflow: { operation: "lite.test" } };

async function setup(t: TestContext, risk: string | { overall?: string; counts: object } = "write", returned = planDigest,
  beforeRead?: (workflowFile: string, receiptFile: string, signal: AbortSignal) => Promise<void>) {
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
      await writeFile(args[args.indexOf("--receipt") + 1], '{"state":"pending"}');
    }
    const bad = args[1] === "validate";
    const data = bad ? { diagnostics: [{ code: "repair" }] }
      : typeof risk === "object" ? { plan: { approval: { planDigest: returned }, risk } }
      : { planDigest: returned, risk, contractSetDigest: "set", effectiveRequires: ["lite"], segments: [1] };
    return { exitCode: bad ? 1 : 0, stdout: JSON.stringify(data), stderr: "", truncated: false };
  } });
  await host.use(createD5LitePlugin({ client, workDir }));
  const run = async (action: string, args: unknown, approve = async () => true) => {
    const pipeline = host.createPipeline({ approve: (_, reason) => { approvals.push(reason); return approve(); } });
    return (await pipeline.run([{ id: "1", name: "d5_workflow_" + action, args }], new AbortController().signal))[0];
  };
  const file = join(workDir, "plans", "a".repeat(64) + ".workflow.json");
  return { host, run, calls, approvals, file, workDir };
}

test("six tools, compiler diagnostics and frozen plan metadata", async t => {
  const { host, run } = await setup(t);
  assert.equal(host.tools.length, 6);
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
