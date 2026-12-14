import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { PluginHost } from "@rigd/smart-loop";
import { parse } from "yaml";
import { D5LiteCliClient } from "./cli-client.js";
import { readCheckedFile } from "./files.js";
import { object, type JsonObject } from "./internal.js";
import { tryLocateD5LiteCli } from "./locator.js";
import { createD5LitePlugin, D5_TOOL_DESCRIPTORS, renderD5ToolOutput, workflowProtocolText } from "./plugin.js";

export const name = "rigd-d5lite";
export const inject = ["tools", "systemPrompt"];

export interface DshD5LiteConfig {
  cliPath?: string;
  workDir?: string;
  skillDir?: string;
  timeoutMs?: number;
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
    try {
      const text = (await readCheckedFile(locator, skillDir)).toString("utf8").replace(/^\uFEFF/, "");
      signal?.throwIfAborted();
      const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
      if (!header) throw new Error("Missing skill frontmatter");
      const metadata: unknown = parse(header[1]);
      if (!object(metadata) || typeof metadata.description !== "string" || !metadata.description.trim()) {
        throw new Error("Invalid skill description");
      }
      return { description: metadata.description.trim(), content: text.slice(header[0].length).trim() };
    } catch {
      signal?.throwIfAborted();
      if (!warned) ctx.logger?.warn("rigd-d5lite: d5lite-ops-author SKILL.md is missing, unsafe or invalid.");
      warned = true;
    }
  }
  function register(skills: Skills) {
    skills.registerProvider(control => ({
      name,
      async list({ signal } = {}) {
        const skill = await read(signal);
        const candidates: Candidate[] = skill ? [{
          name: skillName, description: skill.description, invocation: { modelInvocable: true, userInvocable: true },
          provider: name, source: "bundled", rank: 600, resourceBase: { kind: "directory", path: skillDir.split(sep).join("/") },
          locator,
        }] : [];
        return { candidates, complete: true };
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
  const skills = optionalService(ctx, "skills");
  if (skills) register(skills);
  else ctx.inject?.(["skills"], scoped => register(scoped.skills));
}

export function apply(ctx: DshPluginContext, config: DshD5LiteConfig = {}): void {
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
  const ready = host.use(createD5LitePlugin({ client, workDir, skillDir })).then(() => host.createPipeline({
    timeoutMs: config.timeoutMs ?? 120_000,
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
    lifetime.abort(new Error("rigd-d5lite disposed"));
    await Promise.allSettled([ready, ...inFlight]);
    await host.disposeAll();
  }
  if (ctx.effect) ctx.effect(() => dispose, name);
  else ctx.on?.("dispose", dispose);

  for (const tool of Object.values(D5_TOOL_DESCRIPTORS)) {
    ctx.tools.register({
      name: tool.name, description: tool.description, parameters: tool.parameters,
      output: {
        schema: { description: "Canonical JSON result returned by the D5 Lite CLI tool." },
        render: (_, value) => [{ type: "text", text: renderD5ToolOutput(tool.name, value) }],
      },
      isConcurrencySafe: () => tool.executionMode === "readonly",
      async execute(args, exec) {
        const signal = exec.signal ? AbortSignal.any([lifetime.signal, exec.signal]) : lifetime.signal;
        const pipeline = await ensureReady(signal);
        signal.throwIfAborted();
        const id = randomUUID();
        pendingExecs.set(id, exec);
        const pending = pipeline.run([{ id, name: tool.name, args }], signal);
        inFlight.add(pending);
        try {
          const [result] = await pending;
          if (!result.ok) throw Object.assign(new Error(result.error), { code: result.errorCode });
          return result.value;
        } finally {
          pendingExecs.delete(id);
          inFlight.delete(pending);
        }
      },
    });
  }
  ctx.systemPrompt.section({ name: "rigd:d5lite-workflow", order: 3150, interpolate: false,
    text: workflowProtocolText(skillDir) });
  if (config.registerSkills !== false && skillDir) mountSkill(ctx, resolve(skillDir));
  ctx.logger?.info?.("rigd-d5lite: registered six D5 Lite tools.");
}

export default { name, inject, apply };
