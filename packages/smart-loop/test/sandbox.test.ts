import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { assertPathAllowed, classifyCommand, createSandboxPlugin, DockerCommandExecutor, LocalCommandExecutor,
  PluginHost, SandboxPolicy, scrubEnv } from "../src/index.js";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "policy-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, "work");
  const extra = join(root, "work-other");
  await mkdir(workspaceRoot);
  await mkdir(extra);
  await writeFile(join(extra, "sample"), "ok");
  return new SandboxPolicy({ workspaceRoot, readOnlyRoots: [extra] });
}

test("workspace boundaries, secrets and new file ancestors", async t => {
  const policy = await fixture(t);
  const { workspaceRoot: root, readOnlyRoots: [extra] } = policy;
  await symlink(extra, join(root, "link"), "junction");
  assert.equal(await assertPathAllowed("new/file", "write", policy), join(root, "new/file"));
  assert.equal(await assertPathAllowed(join(extra, "sample"), "read", policy), join(extra, "sample"));
  for (const path of [join(extra, "file"), "../work-other/sample", "link/new/file", "Z:\\outside"]) {
    await assert.rejects(assertPathAllowed(path, "write", policy));
  }
  await assert.rejects(assertPathAllowed("link/sample", "read", policy));
  for (const path of [".ENV", ".env.local", ".git/config", "a.pem", "a.key", "id_rsa", "id_ed25519",
    "credentials.json", "mySecrets/a"]) {
    for (const mode of ["read", "write"] as const) await assert.rejects(assertPathAllowed(path, mode, policy), /sensitive/);
  }
});

test("environment and command policy default to least privilege", () => {
  const policy = new SandboxPolicy({ workspaceRoot: "." });
  assert.deepEqual(scrubEnv({ PATH: "a", INCLUDE: "b", LLVM_DIR: "c", AWS_REGION: "x", OPENAI_API_KEY: "x",
    DEEPSEEK_API_KEY: "x", TOKEN: "x", GITHUB_USER: "x", NODE_OPTIONS: "x", USER_PASSWORD: "x" }, ["INCLUDE", "LLVM_DIR"]),
  { PATH: "a", INCLUDE: "b", LLVM_DIR: "c" });
  for (const [decision, lines] of Object.entries({
    allow: ["node --version", "git rev-parse --abbrev-ref HEAD", "git log -n 1 --oneline"],
    ask: ["git status", "git diff", "git log", "tsc --noEmit", "node --test", "git push", "git reset --hard",
      "rm file", "curl url", "git diff --output=x", "unknown"],
    deny: ["rm -rf /", "mkfs.ext4 x", "FORMAT C:", "powershell.exe -EncodedCommand x", "pwsh -enc x",
      "bash -c x", "sh -c x", "cmd.exe /c x", "cat .env", "cat ../file"],
  })) for (const line of lines) {
    const [cmd, ...args] = line.split(" ");
    assert.equal(classifyCommand(cmd, args, policy).decision, decision, line);
  }
});

test("local execution uses literal argv, filtered env and bounded streams", async t => {
  const policy = await fixture(t);
  const local = new LocalCommandExecutor(new SandboxPolicy({ ...policy, maxOutputBytes: 16 }));
  const result = await local.execute({ command: process.execPath, args: ["-e",
    "console.log(process.argv[1], 'TOKEN' in process.env);console.error('x'.repeat(200))", "a & b"],
    env: { ...process.env, TOKEN: "sensitive" } });
  assert.equal(result.stdout.trim(), "a & b false");
  assert.equal(result.stderr, "x".repeat(16));
  assert.ok(result.truncated);
  assert.equal(result.exitCode, 0);
  await assert.rejects(local.execute({ command: process.execPath, cwd: ".." }));
});

for (const mode of ["timeout", "abort"]) test("kills the process tree on " + mode, { timeout: 12000 }, async t => {
  const policy = await fixture(t);
  const local = new LocalCommandExecutor(policy);
  const controller = new AbortController();
  const child = "require('node:fs').writeFileSync('pid',[process.ppid,process.pid].join(','));setTimeout(()=>{},8000)";
  const script = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'ignore'})";
  const running = local.execute({ command: process.execPath, args: ["-e", script, child],
    signal: controller.signal, timeoutMs: mode === "timeout" ? 1800 : 6000 });
  const settled = assert.rejects(running, mode === "timeout" ? /timed out/ : /abort/i);
  let pids: number[] = [];
  for (let i = 0; i < 100 && pids.length !== 2; i++) {
    await setTimeout(20);
    const recorded = await readFile(join(policy.workspaceRoot, "pid"), "utf8").catch(() => "");
    if (/^\d+,\d+$/.test(recorded)) pids = recorded.split(",").map(Number);
  }
  assert.equal(new Set(pids).size, 2);
  for (const pid of pids) assert.doesNotThrow(() => process.kill(pid, 0));
  if (mode === "abort") controller.abort();
  await settled;
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("Docker flags constrain resources, environment and mounts", async t => {
  const policy = await fixture(t);
  const docker = new DockerCommandExecutor(policy, { image: "node:24", async runner(request) {
    assert.equal(request.command, "docker");
    const args = request.args!;
    assert.deepEqual(args.slice(0, 15), ["run", "--rm", "--network=none", "--read-only", "--tmpfs",
      "/tmp:rw,noexec,size=256m", "--memory=512m", "--cpus=1", "--pids-limit=128", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "-v", policy.workspaceRoot + ":/workspace:rw",
      "-v", policy.readOnlyRoots[0] + ":/readonly/0:ro"]);
    assert.deepEqual(args.slice(-7), ["-e", "NODE_ENV=test", "-w", "/workspace", "node:24", "node", "--version"]);
    assert.ok(!args.join(" ").includes("TOKEN"));
    return { stdout: "", stderr: "", exitCode: 0, truncated: false };
  } });
  await docker.execute({ command: "node", args: ["--version"], env: { NODE_ENV: "test", TOKEN: "hidden" } });
});

test("later hooks cannot undo sandbox denials or approvals", async t => {
  const host = new PluginHost();
  let runs = 0;
  const policy = await fixture(t);
  await symlink(policy.readOnlyRoots[0], join(policy.workspaceRoot, "redirect"), "junction");
  await host.use(createSandboxPlugin(policy, { executor: { async execute(request) {
    runs++;
    assert.equal(request.env?.DEEPSEEK_API_KEY, undefined);
    return { stdout: "", stderr: "", exitCode: 0, truncated: false };
  } } }));
  host.hooks.on("tools/pre-execute", ctx => ({ ...ctx, decision: { kind: "allow" } }));
  const calls = [{ command: "cmd", args: ["/c", "x"] }, { command: "git", cwd: ".env" },
    { command: "cat", args: ["redirect/sample"] }, { command: "cat", args: [join(tmpdir(), "outside")] },
    { command: "git", args: ["push"] }]
    .map((args, i) => ({ args, id: String(i), name: "run_command" }));
  for (const approved of [false, true]) {
    const results = await host.createPipeline({ approve: () => approved }).run(calls, new AbortController().signal);
    assert.deepEqual(results.map(r => r.ok), [false, false, false, false, approved]);
  }
  assert.equal(runs, 1);
});

test("approval cannot grant write access to a read-only cwd or operand", async t => {
  const base = await fixture(t);
  const extra = base.readOnlyRoots[0];
  const nested = join(base.workspaceRoot, "library");
  await mkdir(nested);
  await writeFile(join(nested, "data"), "test");
  const policy = new SandboxPolicy({ ...base, readOnlyRoots: [extra, nested] });
  const host = new PluginHost();
  let runs = 0;
  let approvals = 0;
  await host.use(createSandboxPlugin(policy, { executor: { async execute() {
    runs++;
    return { exitCode: 0, stdout: "", stderr: "", truncated: false };
  } } }));
  const pipeline = host.createPipeline({ approve() { approvals++; return true; } });
  const calls = [
    { command: "node", args: ["--test"], cwd: extra },
    { command: "rm", args: [join(extra, "sample")] },
    { command: "rm", args: ["library/data"] },
    { command: "rm", args: ["library"] },
    { command: "edit", args: ["--out=library/new"] },
    { command: "node", args: ["--version"], cwd: extra },
    { command: "node", args: ["--test"] },
  ];
  const results = await pipeline.run(calls.map((args, i) => ({ name: "run_command", id: String(i), args })),
    new AbortController().signal);
  assert.deepEqual(results.map(result => result.ok), [false, false, false, false, false, true, true]);
  assert.ok(results.slice(0, 5).every(result => !result.ok && result.errorCode === "denied"));
  assert.equal(approvals, 1);
  assert.equal(runs, 2);
  const local = new LocalCommandExecutor(policy);
  await assert.rejects(local.execute({ command: process.execPath, args: ["--version"], cwd: extra }));
  await assert.rejects(local.execute({ command: process.execPath, args: ["--version", join(extra, "sample")] }));
});

test("extra allowlisting never overrides sensitive env filtering", () => {
  const env = { DEEPSEEK_API_KEY: "x", GITHUB_TOKEN: "x", AWS_REGION: "x", AUTH_COOKIE: "x",
    password: "x", Path: "bin", LLVM_DIR: "llvm", LIB: "lib", INCLUDE: "include" };
  assert.deepEqual(scrubEnv(env, Object.keys(env)), { Path: "bin", LLVM_DIR: "llvm", LIB: "lib", INCLUDE: "include" });
});

test("each output stream ends on a complete UTF-8 character within its byte limit", async t => {
  const base = await fixture(t);
  const local = new LocalCommandExecutor(new SandboxPolicy({ ...base, maxOutputBytes: 5 }));
  const result = await local.execute({ command: process.execPath, args: ["-e",
    "process.stdout.write('中文'); process.stderr.write('😀😀')"] });
  assert.ok(result.truncated);
  assert.equal(result.stdout, "中");
  assert.equal(result.stderr, "😀");
  for (const stream of [result.stdout, result.stderr]) assert.ok(Buffer.byteLength(stream) <= 5);
});

test("cancellation after launcher exit drains retained pipes without targeting a recycled PID", { timeout: 6000 }, async t => {
  const policy = await fixture(t);
  const controller = new AbortController();
  const exited = Promise.withResolvers<void>();
  let attempted = false;
  // Node on Windows can close inherited pipes at exit. Model a retained pipe by withholding
  // only the launcher's close notification. Keep spawn, exit and cancellation real.
  const emit = ChildProcess.prototype.emit;
  t.mock.method(ChildProcess.prototype, "emit", function (this: ChildProcess, event: string, ...args: unknown[]) {
    if (event === "spawn" && /taskkill\.exe$/i.test(this.spawnfile)) attempted = true;
    if (this.spawnfile === process.execPath) {
      if (event === "exit") exited.resolve();
      if (event === "close") return false;
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  const running = new LocalCommandExecutor(policy).execute({ command: process.execPath, args: ["--version"],
    signal: controller.signal, timeoutMs: 4000 });
  const settled = assert.rejects(running, /abort/i);
  await exited.promise;
  controller.abort();
  await settled;
  assert.equal(attempted, false);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("Docker snapshots validated limits and rejects stale or linked mount sources", async t => {
  const policy = await fixture(t);
  for (const invalid of [{ image: "--privileged" }, { image: "node:24:bad" }, { memory: "0m" },
    { memory: "512m --privileged" }, { cpus: Infinity }, { cpus: 0 }, { pidsLimit: -1 }, { pidsLimit: 1.5 }]) {
    assert.throws(() => new DockerCommandExecutor(policy, { image: "node:24", ...invalid }), /Invalid Docker/);
  }
  let calls = 0;
  const config = { image: "node:24", cpus: 2, runner: async ({ args }: { args?: readonly string[] }) => {
    calls++;
    assert.ok(args?.includes("--cpus=2") && args.includes("node:24"));
    return { stdout: "", stderr: "", exitCode: 0, truncated: false };
  } };
  const docker = new DockerCommandExecutor(policy, config);
  config.cpus = -1;
  config.image = "--privileged";
  const request = { command: "node", args: ["--version"] };
  await docker.execute(request);
  const extra = policy.readOnlyRoots[0];
  await rename(extra, extra + "-original");
  await mkdir(extra);
  await assert.rejects(docker.execute(request), /identity changed/);
  await rename(extra, extra + "-replacement");
  await symlink(extra + "-original", extra, "junction");
  await assert.rejects(docker.execute(request), /symlink/);
  assert.throws(() => new DockerCommandExecutor(policy, { image: "node" }), /symlink/);
  assert.equal(calls, 1);
});

test("implicit Git and TypeScript file access requires approval and a writable cwd", async t => {
  const base = await fixture(t);
  const cwd = base.readOnlyRoots[0];
  const commands = ["git diff", "git status", "tsc --noEmit"];
  const calls = commands.map(line => {
    const [command, ...args] = line.split(" ");
    return { name: "run_command", id: line, args: { command, args, cwd } };
  });
  for (const policy of [base, new SandboxPolicy({ ...base, allowedReadOnlyCommands: commands })]) {
    const host = new PluginHost();
    let runs = 0;
    await host.use(createSandboxPlugin(policy, { executor: { async execute() {
      runs++;
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    } } }));
    const pipeline = host.createPipeline({ approve: () => true });
    const results = await pipeline.run(calls, new AbortController().signal);
    assert.ok(results.every(result => !result.ok && result.errorCode === "denied"));
    assert.equal(runs, 0);
    const local = new LocalCommandExecutor(policy);
    for (const { args } of calls) await assert.rejects(local.execute(args), /outside allowed roots/);
    if (policy === base) {
      const unapproved = await host.createPipeline().run(calls.map(call => ({
        ...call, args: { ...call.args, cwd: policy.workspaceRoot },
      })), new AbortController().signal);
      assert.ok(unapproved.every(result => !result.ok && result.errorCode === "denied"));
      assert.equal(runs, 0);
    }
  }
});
