import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep, win32 } from "node:path";
import { checkedPath, checkSecrets, inside, pinDirectory, sensitivePaths, validatePath, verifyDirectory,
  type DirectoryPin } from "./paths.js";
import type { RigdPlugin } from "./plugin.js";
import { errorMessage, type ToolDefinition } from "./types.js";

export interface SandboxPolicyOptions {
  workspaceRoot: string;
  readOnlyRoots?: readonly string[];
  deniedPathPatterns?: readonly RegExp[];
  allowedReadOnlyCommands?: readonly string[];
  deniedCommands?: readonly RegExp[];
  askCommands?: readonly RegExp[];
  envAllowlist?: readonly string[];
  commandTimeoutMs?: number;
  maxOutputBytes?: number;
}

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2 ** 31 - 1) throw new RangeError("Invalid command limit");
  return value;
}

const metadataCommands = ["node --version", "git rev-parse --abbrev-ref HEAD", "git log -n 1 --oneline"];

export class SandboxPolicy implements Required<SandboxPolicyOptions> {
  readonly workspaceRoot: string;
  readonly readOnlyRoots: readonly string[];
  readonly deniedPathPatterns: readonly RegExp[];
  readonly allowedReadOnlyCommands: readonly string[];
  readonly deniedCommands: readonly RegExp[];
  readonly askCommands: readonly RegExp[];
  readonly envAllowlist: readonly string[];
  readonly commandTimeoutMs: number;
  readonly maxOutputBytes: number;

  constructor(options: SandboxPolicyOptions) {
    if (!options.workspaceRoot?.trim()) throw new Error("Missing workspace root");
    this.workspaceRoot = resolve(options.workspaceRoot);
    this.readOnlyRoots = Object.freeze((options.readOnlyRoots ?? []).map(root => resolve(root)));
    this.deniedPathPatterns = Object.freeze([...(options.deniedPathPatterns ?? sensitivePaths)]);
    this.allowedReadOnlyCommands = Object.freeze([...(options.allowedReadOnlyCommands ?? metadataCommands)]);
    this.deniedCommands = Object.freeze([...(options.deniedCommands ?? [
      /^(?:mkfs(?:\.\w+)?|format)(?:\s|$)/i,
      /^rm\b.*\s(?:[a-z]:)?\/+(?:\*|\s|$)/i,
      /^(?:powershell|pwsh)\b.*\s[-/](?:e|ec|en\w*)\b/i,
      /^(?:(?:ba|da|z|k)?sh\b.*\s-\w*c|cmd\b.*\s\/[ck])/i,
    ])]);
    this.askCommands = Object.freeze([...(options.askCommands ?? [
      /^(?:rm|del|rmdir|curl|wget|chmod|chown)\b/i, /^git\s+(?:push\b|reset\b.*--hard\b)/i,
    ])]);
    this.envAllowlist = Object.freeze([...(options.envAllowlist ?? [])]);
    this.commandTimeoutMs = positive(options.commandTimeoutMs ?? 30_000);
    this.maxOutputBytes = positive(options.maxOutputBytes ?? 65_536);
    Object.freeze(this);
  }
}

function matches(patterns: readonly RegExp[], value: string): boolean {
  return patterns.some(pattern => new RegExp(pattern.source, pattern.flags).test(value));
}

export async function assertPathAllowed(targetPath: string, mode: "read" | "write", policy: SandboxPolicy): Promise<string> {
  validatePath(targetPath);
  const target = resolve(policy.workspaceRoot, targetPath);
  for (const root of [policy.workspaceRoot, ...policy.readOnlyRoots]) {
    const canonical = await realpath(root);
    const anchor = inside(root, target) ? root : canonical;
    if (!inside(anchor, target)) continue;
    if (mode === "write" && root !== policy.workspaceRoot) break;
    checkSecrets(relative(anchor, target), policy.deniedPathPatterns);
    const path = await checkedPath(root, target, mode === "write");
    if (!inside(canonical, path)) throw new Error("Root changed during path check");
    checkSecrets(relative(canonical, path), policy.deniedPathPatterns);
    if (mode === "write") {
      for (const readOnly of policy.readOnlyRoots) {
        if (inside(await realpath(readOnly), path)) throw new Error("Read-only root");
      }
    }
    return path;
  }
  throw new Error("Path outside allowed roots");
}

const runtime = /^(path|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|node_env|pathext|lang|lc_all|term|appdata|localappdata|programfiles|programdata|homedrive|homepath|username|user|shell)$/i;
const sensitive = /api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|auth|cookie|^(aws|github|deepseek|openai|anthropic)_/i;

export function scrubEnv(sourceEnv: NodeJS.ProcessEnv, extraAllowlist: readonly string[] = []): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && !sensitive.test(key) && (extraAllowlist.includes(key) || runtime.test(key))) env[key] = value;
  }
  return env;
}

interface Classification { decision: "allow" | "ask" | "deny"; reason: string }

function matchesCommand(entries: readonly string[], executable: string, args: readonly string[]): boolean {
  return entries.some(entry => {
    const words = entry.trim().split(/\s+/);
    return words[0] === executable && words.length === args.length + 1 && args.every((arg, i) => words[i + 1] === arg);
  });
}

export function classifyCommand(command: string, args: readonly string[], policy: SandboxPolicy): Classification {
  const deny: Classification = { decision: "deny", reason: "Forbidden command or arguments" };
  if (typeof command !== "string" || !command.trim() || !Array.isArray(args)
    || [command, ...args].some(value => typeof value !== "string" || /[\0\r\n]/.test(value))) return deny;
  const executable = win32.basename(command).replace(/\.exe$/i, "");
  if (matches(policy.deniedPathPatterns, command.replaceAll("\\", "/"))) return deny;
  const line = [executable, ...args].join(" ").replaceAll("\\", "/").trim();
  const normalized = line.replace(/["'^\u0060]/g, "").replace(/\s+/g, " ");
  if ([line, normalized, [command, ...args].join(" ")].some(value => matches(policy.deniedCommands, value))) return deny;
  let readOnlyOperand = false;
  for (const arg of args) {
    const path = arg.replace(/^--?[^=]+=/, "").replaceAll("\\", "/");
    if (path.split("/").includes("..") || matches(policy.deniedPathPatterns, path)) return deny;
    if (win32.isAbsolute(path) && ![policy.workspaceRoot, ...policy.readOnlyRoots].some(root => inside(root, resolve(path)))) {
      return deny;
    }
    if (win32.isAbsolute(path) && policy.readOnlyRoots.some(root => inside(root, resolve(path)))) readOnlyOperand = true;
  }
  const ask: Classification = readOnlyOperand ? deny : { decision: "ask", reason: "Command requires approval" };
  if (matches(policy.askCommands, normalized) || executable !== command.replace(/\.exe$/i, "")) return ask;
  // Compare argv boundaries. Extra switches can redirect output or execute external programs.
  if (matchesCommand(policy.allowedReadOnlyCommands, executable, args)) {
    return { decision: "allow", reason: "Allowlisted command" };
  }
  return ask;
}

interface CommandArgs { command: string; args?: readonly string[]; cwd?: string }
export interface CommandRequest extends CommandArgs {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}
export interface CommandExecutor { execute(request: CommandRequest): Promise<CommandResult> }

// Check explicit paths and existing bare names (including junctions) relative to the actual cwd.
// Command-specific syntax and program behavior still require a trusted executable or OS isolation.
async function checkArguments(input: CommandArgs, policy: SandboxPolicy): Promise<string> {
  const { decision } = classifyCommand(input.command, input.args ?? [], policy);
  if (decision === "deny") throw new Error("Forbidden command or arguments");
  // A custom auto-approval cannot expand access to read-only mounts.
  const metadata = matchesCommand(metadataCommands, input.command.replace(/\.exe$/i, ""), input.args ?? []);
  const mode = decision === "allow" && metadata ? "read" : "write";
  const cwd = await assertPathAllowed(input.cwd ?? policy.workspaceRoot, mode, policy);
  for (const arg of input.args ?? []) {
    const value = arg.replace(/^--?[^=]+=/, "");
    if (!value) continue;
    const path = resolve(cwd, value);
    const explicit = /[\\/]/.test(value) || /^[a-z]:/i.test(value);
    if (explicit) validatePath(value);
    const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && !(!explicit && error.code === "ENAMETOOLONG")) throw error;
    });
    if (explicit || exists) await assertPathAllowed(path, mode, policy);
  }
  return cwd;
}

async function prepare(request: CommandRequest, policy: SandboxPolicy) {
  request.signal?.throwIfAborted();
  const input = { ...request, args: [...(request.args ?? [])] };
  const cwd = await checkArguments(input, policy);
  if (!(await stat(cwd)).isDirectory()) throw new Error("Invalid working directory");
  return { ...input, cwd, env: scrubEnv(input.env ?? process.env, policy.envAllowlist),
    timeoutMs: Math.min(policy.commandTimeoutMs, positive(input.timeoutMs ?? policy.commandTimeoutMs)) };
}

// Independent byte caps keep a noisy stdout from displacing stderr diagnostics.
function capture(limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    append(chunk: Buffer) {
      if (size < limit) chunks.push(chunk.subarray(0, limit - size));
      size += chunk.length;
    },
    get truncated() { return size > limit; },
    text() {
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      const text = decoder.decode(Buffer.concat(chunks), { stream: size > limit });
      if (Buffer.byteLength(text) <= limit) return text;
      // Invalid bytes may expand during decoding. Bound the re-encoded text too.
      size = limit + 1;
      return new TextDecoder().decode(Buffer.from(text).subarray(0, limit), { stream: true });
    },
  };
}

async function terminate(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    return;
  }
  await new Promise<void>((done, reject) => {
    const killer = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/T", "/F", "/PID", String(pid)], { shell: false, windowsHide: true, stdio: "ignore",
        timeout: 1000, env: scrubEnv(process.env) });
    const failed = (error: Error) => {
      killer.off("close", closed);
      reject(error);
    };
    const closed = (code: number | null) => {
      killer.off("error", failed);
      if (code === 0) done();
      else reject(new Error("taskkill failed"));
    };
    killer.once("error", failed);
    killer.once("close", closed);
  });
}

function runProcess(request: Awaited<ReturnType<typeof prepare>>, limit: number): Promise<CommandResult> {
  const { command, args, cwd, env, signal, timeoutMs } = request;
  signal?.throwIfAborted();
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true,
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const stdout = capture(limit);
    const stderr = capture(limit);
    child.stdout.on("data", stdout.append);
    child.stderr.on("data", stderr.append);
    let failure: unknown;
    let grace: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", abort);
      child.off("error", cancel);
      child.off("close", finish);
      child.stdout.off("data", stdout.append);
      child.stderr.off("data", stderr.append);
      if (failure !== undefined) reject(failure);
      else done({ exitCode, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated || stderr.truncated });
    };
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const cancel = (reason: unknown) => {
      if (settled || grace) return;
      failure = reason;
      if (!child.pid) return finish(null);
      // Descendants can retain the pipes after the launcher has already exited.
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        if (!exited()) child.kill("SIGKILL");
        child.unref();
        finish(null);
      }, 1500);
      // Windows can recycle the PID after exit. Node has no CreateJobObject API, so
      // reliable ownership of orphans requires Win32 Job Objects or DockerCommandExecutor.
      if (process.platform === "win32" && exited()) return;
      void terminate(child.pid).catch(() => { if (!settled && !exited()) child.kill("SIGKILL"); });
    };
    const abort = () => cancel(signal?.reason);
    const timer = setTimeout(() => cancel(new DOMException("Command timed out", "TimeoutError")), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    child.once("error", cancel);
    child.once("close", finish);
  });
}

// Executors provide transport. The tool is the authorization boundary for model requests.
export class LocalCommandExecutor implements CommandExecutor {
  constructor(private readonly policy: SandboxPolicy) {}
  async execute(request: CommandRequest): Promise<CommandResult> {
    return runProcess(await prepare(request, this.policy), this.policy.maxOutputBytes);
  }
}

export interface DockerOptions {
  image: string;
  memory?: string;
  cpus?: number;
  pidsLimit?: number;
  runner?: CommandExecutor["execute"];
}

export class DockerCommandExecutor implements CommandExecutor {
  private readonly options: Readonly<DockerOptions>;
  private readonly sources: readonly DirectoryPin[];

  constructor(private readonly policy: SandboxPolicy, options: DockerOptions) {
    const { image, memory = "512m", cpus = 1, pidsLimit = 128, runner } = options;
    const imagePattern = /^(?:[a-z0-9.-]+:[1-9]\d{0,4}\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
    if (typeof image !== "string" || !imagePattern.test(image)) throw new Error("Invalid Docker image");
    if (typeof memory !== "string" || !/^[1-9]\d{0,14}[bkmg]?$/i.test(memory)
      || !Number.isFinite(cpus) || cpus <= 0 || !Number.isSafeInteger(pidsLimit) || pidsLimit < 1) {
      throw new Error("Invalid Docker resource limits");
    }
    this.options = Object.freeze({ image, memory, cpus, pidsLimit, runner });
    this.sources = Object.freeze([policy.workspaceRoot, ...policy.readOnlyRoots].map(source => {
      const pin = pinDirectory(source);
      for (const path of [pin.source, pin.path]) {
        const suffix = process.platform === "win32" ? path.replace(/^[a-z]:[\\/]/i, "") : path;
        if (/[:,\r\n]/.test(suffix) || /^[\\/]{2}/.test(path)) throw new Error("Invalid Docker mount source");
      }
      return pin;
    }));
    if (this.sources.slice(1).some(source => inside(source.path, this.sources[0].path))) {
      throw new Error("Docker workspace overlaps a read-only parent");
    }
    Object.freeze(this);
  }

  async execute(request: CommandRequest): Promise<CommandResult> {
    const prepared = await prepare(request, this.policy);
    const { image, memory = "512m", cpus = 1, pidsLimit = 128, runner } = this.options;
    const root = this.sources[0].path;
    const mounts = ["-v", root + ":/workspace:rw"];
    let cwd = inside(root, prepared.cwd) ? "/workspace/" + relative(root, prepared.cwd) : "";
    for (const [index, pin] of this.sources.slice(1).entries()) {
      const source = pin.path;
      const dest = inside(root, source) ? "/workspace/" + relative(root, source).split(sep).join("/") : "/readonly/" + index;
      mounts.push("-v", source + ":" + dest + ":ro");
      if (inside(source, prepared.cwd)) cwd = dest + "/" + relative(source, prepared.cwd);
    }
    if (!cwd) throw new Error("Unmapped container cwd");
    const name = "rigd-" + randomUUID();
    // A Windows host PATH would replace the Linux image's executable search path.
    const environment = Object.entries(prepared.env).filter(([key]) =>
      process.platform !== "win32" || !/^path$/i.test(key) || this.policy.envAllowlist.includes(key));
    const args = ["run", "--rm", "--network=none", "--read-only", "--tmpfs", "/tmp:rw,noexec,size=256m",
      "--memory=" + memory, "--cpus=" + cpus, "--pids-limit=" + pidsLimit, "--cap-drop=ALL",
      "--security-opt=no-new-privileges", ...mounts, "--name", name,
      ...environment.flatMap(([key, value]) => ["-e", key + "=" + value]),
      "-w", cwd.split(sep).join("/").replace(/\/$/, ""), image, prepared.command, ...prepared.args];
    const docker = { ...prepared, command: "docker", args, cwd: root, env: scrubEnv(process.env) };
    for (const source of this.sources) verifyDirectory(source);
    prepared.signal?.throwIfAborted();
    if (runner) return runner(docker);
    try {
      return await runProcess(docker, this.policy.maxOutputBytes);
    } catch (error) {
      // Killing the CLI alone can leave a running container on the daemon.
      await runProcess({ ...docker, args: ["rm", "-f", name], signal: undefined, timeoutMs: 5000 }, 4096).catch(() => {});
      throw error;
    }
  }
}

export function createRunCommandTool(policy: SandboxPolicy,
  executor: CommandExecutor = new LocalCommandExecutor(policy)): ToolDefinition<CommandArgs, CommandResult> {
  return {
    name: "run_command", executionMode: "write", description: "Run an approved executable with literal arguments.",
    parameters: { type: "object", required: ["command"], additionalProperties: false, properties: {
      command: { type: "string" }, args: { type: "array", items: { type: "string" } }, cwd: { type: "string" },
    } },
    async execute({ command, args = [], cwd }, { signal, approved }) {
      const { decision, reason } = classifyCommand(command, args, policy);
      if (decision === "deny" || (decision === "ask" && !approved)) throw new Error(reason);
      return executor.execute(await prepare({ command, args, cwd, signal }, policy));
    },
    output: {
      validate(value) {
        const result = value as CommandResult;
        if (!result || typeof result.stdout !== "string" || typeof result.stderr !== "string"
          || typeof result.truncated !== "boolean" || (result.exitCode !== null && !Number.isInteger(result.exitCode))) {
          throw new TypeError("Invalid command result");
        }
        return result;
      },
      render: (_, result) => [{ type: "text", text: ["Exit " + result.exitCode + (result.truncated ? " (truncated)" : ""),
        result.stdout, result.stderr].filter(Boolean).join("\n") }],
    },
  };
}

export function createSandboxPlugin(policy: SandboxPolicy, options: { executor?: CommandExecutor } = {}): RigdPlugin {
  const classify = (args: unknown) => {
    if (!args || typeof args !== "object" || !("command" in args)) return;
    const input = args as CommandArgs;
    return classifyCommand(input.command, input.args ?? [], policy);
  };
  return { name: "sandbox", setup(ctx) {
    ctx.registerTool(createRunCommandTool(policy, options.executor));
    ctx.registerGuard(async ({ call, tool }) => {
      const input = call.args as Record<string, unknown>;
      if (!input || typeof input !== "object") return;
      const command = classify(input);
      if (command?.decision === "deny") return { kind: "deny", reason: command.reason };
      try {
        if (command) await checkArguments(input as unknown as CommandArgs, policy);
        if ("reference" in input) {
          if (typeof input.reference !== "string") throw new Error("Invalid reference");
          validatePath(input.reference, true);
          checkSecrets(input.reference, policy.deniedPathPatterns);
        }
        if (tool.resolveReadPath) await assertPathAllowed(tool.resolveReadPath(input), "read", policy);
        for (const key of ["path", "filePath", "targetPath", "cwd"]) {
          if (!(key in input)) continue;
          const path = input[key];
          if (typeof path !== "string") throw new Error("Invalid path");
          const read = command?.decision !== "ask" && (key === "cwd" || tool.executionMode === "readonly");
          await assertPathAllowed(path, read ? "read" : "write", policy);
        }
      } catch (error) {
        return { kind: "deny", reason: errorMessage(error) };
      }
      if (command?.decision === "ask") return { kind: "ask", reason: command.reason };
    });
    ctx.registerHook("tools/pre-execute", context => {
      if (context.decision.kind === "deny") return;
      const command = classify(context.call.args);
      if (command && command.decision !== "allow") {
        return { ...context, decision: { kind: command.decision, reason: command.reason } };
      }
    });
  } };
}
