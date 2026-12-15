import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { PluginHost } from "@rigd/smart-loop";
import { parse } from "yaml";
import { D5LiteCliClient } from "./cli-client.js";
import { InconsistentReadError, readCheckedFile } from "./files.js";
import { validateD5Options, object, type JsonObject } from "./internal.js";
import { tryLocateD5LiteCli } from "./locator.js";
import { type D5ApprovalMode, createD5LitePlugin, D5_TOOL_DESCRIPTORS, renderD5ToolOutput, workflowProtocolText } from "./plugin.js";

export const name = "rigd-d5lite";
export const inject = ["tools", "systemPrompt"];

export interface DshD5LiteConfig {
  cliPath?: string;
  workDir?: string;
  skillDir?: string;
  maxRenderBytes?: number;
  timeoutMs?: number;
  approvalMode?: D5ApprovalMode;
  previewRoots?: readonly string[];
  registerSkills?: boolean;
  client?: D5LiteCliClient;
}

interface DshToolRunContext { agent?: unknown; callId: string; signal?: AbortSignal }
interface Approval {
  request(input: DshToolRunContext & { toolName: string; reason: string }): Promise<string>;
}
interface Tool {
  name: string;
  description: string;
  parameters: JsonObject;
  output: {
    schema: JsonObject;
    render(args: unknown, value: unknown): { type: "text"; text: string }[];
  };
  projectContent(exec: DshToolRunContext, result: { value?: unknown }): { type: "text"; text: string }[] | undefined;
  isConcurrencySafe(): boolean;
  execute(args: unknown, exec: DshToolRunContext): Promise<unknown>;
}
interface Candidate {
  name: string;
  description: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  provider: string;
  source: "bundled";
  rank: number;
  resourceBase: { kind: "directory"; path: string };
  locator: string;
}
interface SkillProvider {
  name: string;
  list(options: { signal?: AbortSignal }): Promise<{ candidates: Candidate[]; complete: boolean }>;
  get(candidate: Candidate, options: { signal?: AbortSignal }):
    Promise<(Omit<Candidate, "rank" | "locator"> & { content: string }) | undefined>;
}
interface Skills {
  registerProvider(create: (control: { invalidate(): void }) => SkillProvider): void;
}
export interface DshPluginContext {
  tools: { register(tool: Tool): void };
  systemPrompt: { section(section: { name: string; order: number; interpolate: boolean; text: string }): void };
  logger?: { warn(message: string): void; info?(message: string): void };
  approval?: Approval;
  skills?: Skills;
  get?(key: string): unknown;
  inject?(keys: string[], callback: (ctx: { skills: Skills }) => void): void;
  effect?(setup: () => () => Promise<void>, label: string): void;
  on?(event: "dispose", dispose: () => Promise<void>): void;
}

// Cordis throws on direct reads of services outside inject. Plain hosts may supply them directly.
function optionalService<K extends "skills" | "approval">(ctx: DshPluginContext, key: K): DshPluginContext[K] {
  return (Object.hasOwn(ctx, key) ? ctx[key] : undefined) ?? ctx.get?.(key) as DshPluginContext[K];
}

function mountSkill(ctx: DshPluginContext, skillDir: string) {
  const locator = join(skillDir, "SKILL.md");
  const skillName = "d5lite-ops-author";
  let warned = false;
  async function read(signal?: AbortSignal) {
    signal?.throwIfAborted();
    let reading = true;
    try {
      const text = (await readCheckedFile(locator, skillDir, 256 * 1024)).toString("utf8").replace(/^\uFEFF/, "");
      reading = false;
      signal?.throwIfAborted();
      const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
      if (!header || Buffer.byteLength(header[0]) > 32 * 1024) throw new Error("Missing skill frontmatter");
      const metadata: unknown = parse(header[1]);
      if (!object(metadata) || typeof metadata.description !== "string" || !metadata.description.trim()) {
        throw new Error("Invalid skill description");
      }
      if (metadata.name !== undefined && metadata.name !== skillName) throw new Error("Invalid skill name");
      for (const key of ["disableModelInvocation", "modelInvocable", "userInvocable"]) {
        if (Object.hasOwn(metadata, key)) throw new Error("Unsupported legacy invocation flag");
      }
      for (const key of ["disable-model-invocation", "user-invocable"]) {
        if (metadata[key] !== undefined && typeof metadata[key] !== "boolean") throw new Error("Invalid invocation flag");
      }
      return {
        invocation: { modelInvocable: metadata["disable-model-invocation"] !== true,
          userInvocable: metadata["user-invocable"] !== false },
        description: metadata.description.trim(), content: text.slice(header[0].length).trim(),
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (!warned) ctx.logger?.warn("rigd-d5lite: d5lite-ops-author SKILL.md is missing, unsafe or invalid.");
      warned = true;
      // YAML validation failures are definitive. Filesystem errors may clear on retry.
      const code = reading && (error as NodeJS.ErrnoException).code;
      return error instanceof InconsistentReadError || (code && code !== "ENOENT") ? null : undefined;
    }
  }
  function register(skills: Skills) {
    skills.registerProvider(control => ({
      name,
      async list({ signal } = {}) {
        const skill = await read(signal);
        const candidates: Candidate[] = skill ? [{
          name: skillName, description: skill.description, invocation: skill.invocation,
          provider: name, source: "bundled", rank: 600, resourceBase: { kind: "directory", path: skillDir.split(sep).join("/") },
          locator,
        }] : [];
        return { candidates, complete: skill !== null };
      },
      async get(candidate, { signal } = {}) {
        const skill = await read(signal);
        if (!skill) {
          control.invalidate();
          return undefined;
        }
        const { rank, locator, ...summary } = candidate;
        return { ...summary, ...skill };
      },
    }));
  }
  if (ctx.inject) return ctx.inject(["skills"], scoped => register(scoped.skills));
  const skills = optionalService(ctx, "skills");
  if (skills) register(skills);
}

export function apply(ctx: DshPluginContext, config: DshD5LiteConfig = {}): void {
  validateD5Options(config.approvalMode, config.previewRoots, config.maxRenderBytes);
  const timeoutMs = config.timeoutMs === undefined ? 600_000 : config.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    throw new RangeError("timeoutMs must be an integer from 1 to 600000");
  }
  const located = config.client ? undefined : tryLocateD5LiteCli({ cliPath: config.cliPath, skillDir: config.skillDir });
  const workDir = config.workDir ?? join(homedir(), ".rigd", "d5lite-dsh");
  const client = config.client ?? (located && new D5LiteCliClient({ ...located, workDir }));
  if (!client) {
    ctx.logger?.warn("rigd-d5lite: D5LiteWorkflowCli not found. Set D5_LITE_WORKFLOW_CLI to enable D5 tools.");
    return;
  }
  const skillDir = config.skillDir ?? located?.skillDir;
  const host = new PluginHost();
  const lifetime = new AbortController();
  const pendingExecs = new Map<string, DshToolRunContext>();
  const inFlight = new Set<Promise<unknown>>();
  const ready = host.use(createD5LitePlugin({ client, workDir, skillDir, approvalMode: config.approvalMode,
    maxRenderBytes: config.maxRenderBytes, previewRoots: config.previewRoots ?? [workDir, tmpdir(), process.cwd()] })).then(() => host.createPipeline({
    timeoutMs,
    async approve({ call }, reason) {
      try {
        const exec = pendingExecs.get(call.id);
        const approval = optionalService(ctx, "approval");
        if (!exec?.agent || typeof approval?.request !== "function") return false;
        const outcome = await approval.request({
          agent: exec.agent, toolName: call.name, callId: exec.callId, reason, signal: exec.signal,
        });
        return outcome === "allowed-once";
      } catch { return false; }
    },
  }));
  void ready.catch(() => ctx.logger?.warn("rigd-d5lite: initialization failed. Check the state directory."));

  async function ensureReady(signal: AbortSignal) {
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try { return await Promise.race([ready, cancelled.promise]); }
    finally { signal.removeEventListener("abort", abort); }
  }

  async function dispose() {
    lifetime.abort(Object.assign(new Error("rigd-d5lite disposed"), { code: "aborted" }));
    await Promise.allSettled([ready, ...inFlight]);
    await host.disposeAll();
  }
  if (ctx.effect) ctx.effect(() => dispose, name);
  else ctx.on?.("dispose", dispose);

  for (const tool of Object.values(D5_TOOL_DESCRIPTORS)) {
    // dsh snapshots values before rendering. Its execution-scoped projector runs
    // once before post-execute policy, never on the policy's replacement value.
    const originals = new WeakMap<DshToolRunContext, object>();
    function render(args: unknown, value: unknown) {
      const native = host.tools.find(candidate => candidate.name === tool.name);
      return native?.output.render(args, value) ?? [{ type: "text" as const, text: renderD5ToolOutput(tool.name, value) }];
    }
    ctx.tools.register({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      output: {
        schema: { description: "Canonical JSON result returned by the D5 Lite CLI tool." },
        render,
      },
      projectContent(exec, result) {
        const original = originals.get(exec);
        originals.delete(exec);
        if (original && isDeepStrictEqual(result.value, original)) return render(undefined, original);
      },
      isConcurrencySafe: () => tool.isConcurrencySafe,
      async execute(args, exec) {
        const signal = exec.signal ? AbortSignal.any([lifetime.signal, exec.signal]) : lifetime.signal;
        const pipeline = await ensureReady(signal);
        signal.throwIfAborted();
        const id = randomUUID();
        pendingExecs.set(id, { ...exec, signal });
        const pending = pipeline.run([{ id, name: tool.name, args }], signal);
        inFlight.add(pending);
        try {
          const [result] = await pending;
          signal.throwIfAborted();
          if (!result.ok) throw Object.assign(new Error(result.error), { code: result.errorCode });
          if (object(result.value)) originals.set(exec, result.value);
          return result.value;
        } catch (error) {
          signal.throwIfAborted();
          throw error;
        } finally {
          pendingExecs.delete(id);
          inFlight.delete(pending);
        }
      },
    });
  }
  ctx.systemPrompt.section({ name: "rigd:d5lite-workflow", order: 3150, interpolate: false,
    text: workflowProtocolText(skillDir, config.approvalMode) });
  if (config.registerSkills !== false && skillDir) mountSkill(ctx, resolve(skillDir));
  ctx.logger?.info?.("rigd-d5lite: registered " + Object.keys(D5_TOOL_DESCRIPTORS).length + " D5 Lite tools.");
}

export default { name, inject, apply };
