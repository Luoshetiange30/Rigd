import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { deepFreeze, scrubEnv } from "@rigd/smart-loop";
import { argument, canonical, digest, object, positive, privateDir, type JsonObject } from "./internal.js";

export interface D5CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}
export type D5CliRunner = (cliPath: string, args: readonly string[], options: {
  cwd?: string; env?: Record<string, string>; signal?: AbortSignal; timeoutMs: number; maxOutputBytes: number;
}) => Promise<D5CliRunResult>;

export const runD5Cli: D5CliRunner = async (cliPath, args, options) => {
  const { signal, cwd, env } = options;
  const timeout = timeoutBudget(options.timeoutMs);
  let remaining = positive(options.maxOutputBytes);
  signal?.throwIfAborted();
  if (args.some(arg => typeof arg !== "string" || /[\0\r\n]/.test(arg))) throw new Error("Invalid CLI argument");
  const child = spawn(argument(cliPath), args, { shell: false, windowsHide: true, cwd,
    env: scrubEnv({ ...process.env, ...env }, Object.keys(env ?? {})), stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    let exited = false;
    let truncated = false;
    let decodedBytes = 0;
    const result = { stdout: "", stderr: "" };
    const stop = (error?: Error) => {
      failure ??= error;
      if (!exited && !child.killed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const cancel = () => stop(signal!.reason ?? new Error("CLI aborted"));
    const timer = setTimeout(() => stop(new Error("CLI timeout")), timeout);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    for (const key of ["stdout", "stderr"] as const) {
      const decoder = new StringDecoder("utf8");
      child[key].on("data", (chunk: Buffer) => {
        const bytes = chunk.subarray(0, remaining);
        const decoded = decoder.write(bytes);
        // Invalid sequences expand to replacement characters. Never exceed the wire budget.
        decodedBytes += Buffer.byteLength(decoded);
        if (decodedBytes > options.maxOutputBytes) {
          truncated = true;
          stop();
          return;
        }
        result[key] += decoded;
        remaining -= bytes.length;
        if (chunk.length > bytes.length) {
          truncated = true;
          stop();
        }
      });
      child[key].on("error", stop);
    }
    child.once("exit", () => { exited = true; });
    child.once("error", error => { cleanup(); reject(error); });
    child.once("close", exitCode => {
      cleanup();
      if (failure) reject(failure);
      else resolve({ ...result, exitCode, truncated });
    });
  });
};

export interface D5CliOptions {
  cliPath: string;
  workDir: string;
  docsRoot?: string;
  runner?: D5CliRunner;
  timeoutMs?: number;
  maxOutputBytes?: number;
  extraAllowlist?: readonly string[];
}
export interface HostOptions { timeoutMs?: number; hostId?: string; hostPid?: number }
export interface DoctorOptions extends HostOptions { online?: boolean; target?: "all" | "su" | "su-lite" | "lite" }
export interface HelpOptions {
  workflow?: string; topic?: string; operation?: string; search?: string; limit?: number; dev?: boolean;
}
export interface ExecutionOptions extends HostOptions {
  workflowFile: string; approvePlan?: string; receiptFile: string; details?: boolean;
}

function flag(name: string, value?: boolean) {
  if (value !== undefined && typeof value !== "boolean") throw new Error("Expected boolean " + name);
  return value ? [name] : [];
}

function option(name: string, value: unknown, numeric = false) {
  return value === undefined ? [] : [name, numeric ? String(positive(value)) : argument(value)];
}

function timeoutBudget(ms: number) {
  if (positive(ms) > 600_000) throw new RangeError("timeoutMs exceeds 600000");
  return ms;
}

function host(o: HostOptions) {
  if (o.timeoutMs !== undefined) timeoutBudget(o.timeoutMs);
  return [...option("--host-id", o.hostId), ...option("--host-pid", o.hostPid, true), ...option("--timeout-ms", o.timeoutMs, true)];
}

export function buildExecutionArgs(o: ExecutionOptions) {
  return ["--file", argument(o.workflowFile), "--receipt", argument(o.receiptFile),
    ...(o.approvePlan === undefined ? [] : ["--approve-plan", digest(o.approvePlan)]),
    ...flag("--details", o.details), ...host(o)];
}

class InvalidCliJsonError extends Error {
  readonly stderr: string;
  constructor(truncated: boolean, stderr: string, reason = "Invalid CLI JSON") {
    const bytes = Buffer.from(stderr.slice(-513));
    let start = Math.max(0, bytes.length - 512);
    // Skip any leading continuation bytes at the truncation boundary.
    while ((bytes[start] & 0xc0) === 0x80) start++;
    const tail = bytes.toString("utf8", start);
    super(reason + (truncated ? " (truncated)" : "") + (tail ? " - " + tail : ""));
    this.stderr = tail;
  }
}

export class D5LiteCliClient {
  constructor(private readonly options: D5CliOptions) {
    argument(options.cliPath);
    argument(options.workDir);
    if (options.docsRoot !== undefined) argument(options.docsRoot);
    this.options = Object.freeze({ ...options });
  }

  private async run(args: string[], signal?: AbortSignal, timeoutMs = this.options.timeoutMs ?? 30_000) {
    signal?.throwIfAborted();
    const { cliPath, runner = runD5Cli, docsRoot, extraAllowlist, maxOutputBytes = 4 * 1024 * 1024 } = this.options;
    const env = scrubEnv(process.env, extraAllowlist);
    if (docsRoot) env.D5_LITE_DOCS_ROOT = docsRoot;
    const { stdout, stderr, exitCode, truncated } = await runner(cliPath, Object.freeze([...args, "--json"]),
      { env, signal, timeoutMs: timeoutBudget(timeoutMs), maxOutputBytes: positive(maxOutputBytes) });
    signal?.throwIfAborted();
    let payload: unknown;
    try { payload = JSON.parse(stdout); } catch { throw new InvalidCliJsonError(truncated, stderr); }
    if (!object(payload)) throw new InvalidCliJsonError(truncated, stderr, "Expected CLI JSON object");
    const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
    const ok = !truncated && exitCode === 0 && payload.ok !== false && payload.valid !== false && payload.success !== false
      && !diagnostics.some(d => object(d) && d.severity === "error");
    return deepFreeze({ ok, exitCode, payload, diagnostics, stderr, truncated });
  }

  async doctor(o: DoctorOptions = {}, signal?: AbortSignal) {
    if (o.online !== true && [o.target, o.timeoutMs, o.hostId, o.hostPid].some(value => value !== undefined)) {
      throw new Error("target, timeoutMs, hostId and hostPid require online: true");
    }
    if (o.hostId !== undefined && o.hostPid !== undefined) throw new Error("Choose either hostId or hostPid");
    if (o.target !== undefined && !["all", "su", "su-lite", "lite"].includes(o.target)) throw new Error("Invalid target");
    return this.run(["doctor", ...flag("--online", o.online), ...option("--target", o.target), ...host(o)], signal, o.timeoutMs);
  }

  async help(o: HelpOptions = {}, signal?: AbortSignal) {
    await this.acquireHelp(signal);
    try { return await this.lookupHelp(o, signal); }
    finally { this.releaseHelp(); }
  }

  private lookupHelp(o: HelpOptions, signal?: AbortSignal) {
    if (o.search !== undefined) {
      if ([o.operation, o.topic, o.workflow, o.dev].some(value => value !== undefined)) {
        throw new Error("search accepts only an optional limit");
      }
      return this.run(["help", "search", argument(o.search), ...option("--limit", o.limit, true)], signal);
    }
    if (o.limit !== undefined) throw new Error("limit requires search");
    if (o.operation !== undefined) {
      if (o.topic !== undefined || o.workflow !== undefined) throw new Error("operation cannot be combined with topic or workflow");
      return this.run(["help", "operation", argument(o.operation), ...flag("--dev", o.dev)], signal);
    }
    return this.run([...option("--workflow", o.workflow), "help",
      ...(o.topic !== undefined ? [argument(o.topic)] : []), ...flag("--dev", o.dev)], signal);
  }

  private helpSlots = 4;
  private readonly helpQueue = new Set<() => void>();

  private async acquireHelp(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.helpSlots) {
      this.helpSlots--;
      return;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const cancel = () => {
      if (this.helpQueue.delete(resolve)) reject(signal?.reason);
    };
    this.helpQueue.add(resolve);
    signal?.addEventListener("abort", cancel, { once: true });
    try { await promise; }
    finally { signal?.removeEventListener("abort", cancel); }
  }

  private releaseHelp() {
    const next = this.helpQueue.values().next().value;
    if (!next) this.helpSlots++;
    else {
      this.helpQueue.delete(next);
      next();
    }
  }

  async helpBatch({ operations, dev, ...other }: JsonObject, signal: AbortSignal) {
    if (Object.keys(other).length || !Array.isArray(operations) || !operations.length || operations.length > 12) {
      throw new Error("Expected 1-12 operations with optional dev only");
    }
    if (dev !== undefined && typeof dev !== "boolean") throw new Error("Expected boolean dev");
    const names = [...new Set(Array.from(operations, argument))];
    const results = new Array<[string, JsonObject]>(names.length);
    const queue = names.entries();
    const worker = async () => {
      for (const [i, operation] of queue) {
        try {
          signal.throwIfAborted();
          const result = await this.help({ operation, dev }, signal);
          results[i] = [operation, result];
        } catch (error) {
          signal.throwIfAborted();
          results[i] = [operation, { ok: false, diagnostics: [{ severity: "error", message: String(error) }],
            ...(error instanceof InvalidCliJsonError && error.stderr ? { stderr: error.stderr } : {}) }];
        }
      }
    };
    // Drain in-flight children on cancellation before releasing the pipeline slot.
    const settled = await Promise.allSettled(Array.from({ length: Math.min(4, names.length) }, worker));
    signal.throwIfAborted();
    for (const state of settled) if (state.status === "rejected") throw state.reason;
    return deepFreeze(results);
  }

  private async compile(action: string, workflow: JsonObject, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const data = canonical(workflow);
    const file = join(await privateDir(this.options.workDir), randomUUID() + ".json");
    const handle = await open(file, "wx", 0o600);
    try {
      try { await handle.writeFile(data, { signal }); }
      finally { await handle.close(); }
      return await this.run(["workflow", action, "--file", file], signal);
    } finally { await unlink(file); }
  }

  validateWorkflow(workflow: JsonObject, signal?: AbortSignal) { return this.compile("validate", workflow, signal); }
  normalizeWorkflow(workflow: JsonObject, signal?: AbortSignal) { return this.compile("normalize", workflow, signal); }

  async planWorkflow(workflow: JsonObject, signal?: AbortSignal) {
    const result = await this.compile("plan", workflow, signal);
    const plan = object(result.payload.plan) ? result.payload.plan : result.payload;
    const { approval, contractSetDigest, risk, effectiveRequires, segments } = plan;
    const planDigest = plan.planDigest ?? (object(approval) ? approval.planDigest : undefined);
    return deepFreeze({ ...result, planDigest: typeof planDigest === "string" ? planDigest : null,
      contractSetDigest: typeof contractSetDigest === "string" ? contractSetDigest : null,
      risk: typeof risk === "string" ? risk : object(risk) && typeof risk.overall === "string" ? risk.overall : "unknown",
      effectiveRequires: effectiveRequires ?? [],
      segments: Array.isArray(segments) ? segments : [] });
  }

  private async apply(action: string, o: ExecutionOptions, signal?: AbortSignal) {
    return this.run(["workflow", action, ...buildExecutionArgs(o)], signal,
      o.timeoutMs ?? this.options.timeoutMs ?? 180_000);
  }

  executeWorkflow(options: ExecutionOptions, signal?: AbortSignal) { return this.apply("execute", options, signal); }
  resumeWorkflow(options: ExecutionOptions, signal?: AbortSignal) { return this.apply("resume", options, signal); }
}
