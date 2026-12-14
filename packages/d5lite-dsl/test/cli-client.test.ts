import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { D5LiteCliClient, locateD5LiteCli, runD5Cli, tryLocateD5LiteCli } from "../src/index.js";

test("locator priority, registry hives, installed docs/skill and PATH fallback", async t => {
  const dir = await mkdtemp(join(tmpdir(), "loc-"));
  t.after(() => rm(dir, { recursive: true }));
  const cliPath = join(dir, "D5LiteWorkflowCli.exe");
  await writeFile(cliPath, "");
  await chmod(cliPath, 0o700);
  const docsRoot = join(dir, "docs", "DSL");
  const skillDir = join(docsRoot, "skills", "d5lite-ops-author");
  await mkdir(skillDir, { recursive: true });
  const env = { D5_LITE_WORKFLOW_CLI: cliPath, D5_LITE_DOCS_ROOT: dir };
  const lookupRegistry = () => assert.fail("unnecessary registry lookup");
  assert.deepEqual(locateD5LiteCli({ cliPath, docsRoot, env, lookupRegistry }), { cliPath, docsRoot, skillDir });
  assert.equal(locateD5LiteCli({ env, lookupRegistry }).docsRoot, dir);
  const hives: string[] = [];
  assert.deepEqual(locateD5LiteCli({ platform: "win32", env: {}, lookupRegistry(hive) {
    hives.push(hive);
    return hive === "HKLM" ? dir : undefined;
  } }), { cliPath, docsRoot, skillDir });
  assert.deepEqual(hives, ["HKCU", "HKLM"]);
  const empty = { platform: "linux" as const, env: {} };
  assert.equal(locateD5LiteCli({ ...empty, lookupPath: n => n.startsWith("d5") ? cliPath : undefined }).cliPath, cliPath);
  assert.equal(tryLocateD5LiteCli(empty), undefined);
  assert.throws(() => locateD5LiteCli(empty), /D5_LITE_WORKFLOW_CLI/);
});

test("temporary canonical input, nonzero diagnostics and cleanup even after invalid JSON", async t => {
  const workDir = await mkdtemp(join(tmpdir(), "cli-"));
  t.after(() => rm(workDir, { recursive: true }));
  const client = new D5LiteCliClient({ cliPath: "mock", workDir, async runner(_, args) {
    assert.equal(args.at(-1), "--json");
    assert.equal(await readFile(args[3], "utf8"), '{"a":2,"b":1}');
    return { exitCode: 2, stderr: "log", truncated: false,
      stdout: args[1] === "validate" ? '{"diagnostics":[{"code":"bad"}]}' : "garbage" };
  } });
  const result = await client.validateWorkflow({ b: 1, a: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, "log");
  assert.deepEqual(result.diagnostics, [{ code: "bad" }]);
  assert(Object.isFrozen(result.diagnostics[0]));
  await assert.rejects(client.normalizeWorkflow({ b: 1, a: 2 }), /JSON/);
  assert.deepEqual(await readdir(workDir), []);
});

test("arguments reject option injection, bad enums, control bytes, timeouts and digests", async () => {
  const calls: (readonly string[])[] = [];
  const client = new D5LiteCliClient({ cliPath: "mock", workDir: ".", runner: async (_, args) => {
    calls.push(args);
    return { exitCode: 0, stdout: "{}", stderr: "", truncated: false };
  } });
  for (const topic of ["", "\0", "x\ny", "a\r", "--file"]) await assert.rejects(client.help({ topic }));
  for (const timeoutMs of [-1, 0, NaN, Infinity, 2 ** 31]) await assert.rejects(client.doctor({ timeoutMs }));
  await assert.rejects(client.doctor({ target: "other" as "su" }));
  await assert.rejects(client.doctor({ online: "yes" as unknown as boolean }));
  await assert.rejects(client.help({ limit: 1.5 }));
  const files = { workflowFile: "file", receiptFile: "receipt" };
  await assert.rejects(client.executeWorkflow({ ...files, approvePlan: "sha256:bad" }));
  await assert.rejects(client.resumeWorkflow({ ...files, hostPid: 0 }));
  assert.equal(calls.length, 0);
  await client.help({ operation: "su.test", limit: 2, dev: true });
  await client.doctor({ online: true, target: "su-lite" });
  await client.executeWorkflow({ ...files, approvePlan: "a".repeat(64), details: true });
  assert.deepEqual(calls[0], ["help", "--operation", "su.test", "--limit", "2", "--dev", "--json"]);
  assert.deepEqual(calls[1], ["doctor", "--online", "--target", "su-lite", "--json"]);
  assert(calls[2].includes("--approve-plan"));
});

test("spawn scrubs sensitive env, preserves literal arguments and bounds combined UTF-8 bytes", async () => {
  const options = { timeoutMs: 5000, maxOutputBytes: 100, env: { SECRET_TOKEN: "hidden", SAFE: "ok" } };
  const result = await runD5Cli(process.execPath, ["-e",
    "console.log(process.env.SECRET_TOKEN,process.env.SAFE,process.argv[1])", "a & echo b"], options);
  assert.equal(result.stdout.trim(), "undefined ok a & echo b");
  const capped = await runD5Cli(process.execPath, ["-e", "process.stdout.write('💡'.repeat(100))"],
    { ...options, maxOutputBytes: 7 });
  assert(capped.truncated);
  assert.equal(capped.stdout, "💡");
});

test("runner abort, timeout and spawn failure settle", async () => {
  const run = (timeoutMs: number, signal?: AbortSignal, path = process.execPath) =>
    runD5Cli(path, ["-e", "setInterval(()=>{},1000)"], { timeoutMs, signal, maxOutputBytes: 100 });
  await assert.rejects(run(20), /timeout/);
  const controller = new AbortController();
  const pending = run(5000, controller.signal);
  controller.abort();
  await assert.rejects(pending, /abort/i);
  await assert.rejects(run(5000, controller.signal), /abort/i);
  await assert.rejects(run(5000, undefined, "missing-d5-test-binary"), /ENOENT/);
});

test("CLI cap rejects malformed UTF-8 expansion, combined stream overflow and unsafe raw args", async () => {
  const options = { timeoutMs: 5000, maxOutputBytes: 5 };
  for (const source of ["process.stdout.write(Buffer.from([255,255,255]))",
    "process.stderr.write('123');process.stdout.write('456')"]) {
    const result = await runD5Cli(process.execPath, ["-e", source], options);
    assert(result.truncated);
    assert(Buffer.byteLength(result.stdout + result.stderr) <= 5);
  }
  await assert.rejects(runD5Cli(process.execPath, ["bad\rarg"], options), /argument/);
});
