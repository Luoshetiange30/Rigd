import { randomUUID } from "node:crypto";
import type { CompactionOptions } from "./compaction.js";
import { SmartAgentLoop } from "./loop.js";
import type { ProviderRouter } from "./providers/router.js";
import type { ProviderTier } from "./providers/types.js";
import { ToolPipeline, type ToolPipelineOptions } from "./tool-pipeline.js";
import { JsonlTracer } from "./tracer.js";
import { deepFreeze, type RegisteredTool, type ToolDefinition, type TurnSummary } from "./types.js";
import { MonotonicGuardRegistry } from "./waterfall.js";

export interface SubagentRole {
  name: string;
  description: string;
  executionMode: "readonly" | "write";
  allowedTools: readonly string[];
  systemPrompt: string;
  tier?: ProviderTier;
  maxSteps?: number;
  maxTotalTokens?: number;
}

export interface SubagentOptions {
  router: ProviderRouter;
  tools: readonly RegisteredTool[] | (() => readonly RegisteredTool[]);
  roles: readonly SubagentRole[];
  parentSessionId: string;
  traceDirectory?: string;
  maxDepth?: number;
  depth?: number;
  compaction?: CompactionOptions;
  guards?: MonotonicGuardRegistry;
  approve?: ToolPipelineOptions["approve"];
}

interface SpawnArgs { role: string; task: string }
interface SpawnResult {
  text: string;
  subagent: Omit<TurnSummary, "ttftMs" | "totalMs"> & {
    sessionId: string; parentSessionId: string; parentCallId: string; role: string; depth: number; tracePath?: string;
  };
}

export function createSubagentTools(options: SubagentOptions): RegisteredTool[] {
  const { router, parentSessionId, traceDirectory, maxDepth = 1, depth = 0, guards, approve, compaction } = options;
  if (![depth, maxDepth].every(n => Number.isSafeInteger(n) && n >= 0)) throw new RangeError("Invalid subagent depth");
  const pool = new Map<string, RegisteredTool>();
  const source = options.tools;
  const resolveTools = typeof source === "function" ? source : () => source;
  for (const tool of resolveTools()) {
    if (pool.has(tool.name) || /^spawn_(readonly|write)_subagent$/.test(tool.name)) {
      throw new Error("Duplicate or reserved tool: " + tool.name);
    }
    pool.set(tool.name, Object.freeze({ ...tool, output: Object.freeze({ ...tool.output }),
      isAvailable: () => resolveTools().includes(tool) && tool.isAvailable?.call(tool) !== false }));
  }
  const roles = deepFreeze(structuredClone(options.roles));
  const names = new Set<string>();
  for (const role of roles) {
    if (!role.name.trim() || names.has(role.name)) throw new Error("Invalid or duplicate role: " + role.name);
    names.add(role.name);
    for (const key of role.allowedTools) {
      const tool = pool.get(key);
      if (!tool) throw new Error("Unknown role tool: " + key);
      if (role.executionMode === "readonly" && tool.executionMode !== "readonly") {
        throw new Error("Readonly role cannot use write tool: " + key);
      }
    }
  }
  if (depth >= maxDepth) return [];

  function spawn(mode: SubagentRole["executionMode"], available: readonly SubagentRole[]): ToolDefinition<SpawnArgs, SpawnResult> {
    return {
      name: "spawn_" + mode + "_subagent", executionMode: mode,
      description: "Delegate a task. " + available.map(role => role.name + ": " + role.description).join("; "),
      parameters: { type: "object", required: ["role", "task"], additionalProperties: false, properties: {
        role: { type: "string", enum: available.map(role => role.name) }, task: { type: "string", minLength: 1 },
      } },
      async execute({ role: name, task }, exec) {
        exec.signal.throwIfAborted();
        const remaining = exec.remainingTokens?.() ?? Infinity;
        if (remaining <= 0) throw Object.assign(new Error("Parent token budget exhausted"), { code: "max_total_tokens" });
        const role = available.find(item => item.name === name);
        if (!role || typeof task !== "string" || !task.trim()) throw new Error("Invalid subagent role or task");
        const sessionId = randomUUID();
        const parentCallId = exec.callId ?? sessionId;
        const tracer = traceDirectory ? new JsonlTracer(sessionId, traceDirectory) : undefined;
        const tools = [...pool.values()].filter(tool => role.allowedTools.includes(tool.name));
        if (depth + 1 < maxDepth) {
          // Descendants may only use capabilities already held by the delegating role.
          const children = roles.filter(child => (mode === "write" || child.executionMode === "readonly")
            && child.allowedTools.every(key => role.allowedTools.includes(key)));
          tools.push(...createSubagentTools({ router, tools: [...tools], roles: children, parentSessionId: sessionId,
            depth: depth + 1, maxDepth, approve, compaction, traceDirectory }));
        }
        const inherited = new MonotonicGuardRegistry(exec.guards, guards);
        const child = new SmartAgentLoop({ router, sessionId, systemPrompt: role.systemPrompt, tier: role.tier,
          maxSteps: role.maxSteps ?? 6, maxTotalTokens: Math.min(role.maxTotalTokens ?? 16_384, remaining), compaction,
          remainingTokens: exec.remainingTokens, reportUsage: exec.reportUsage,
          pipeline: new ToolPipeline({ tools, guards: inherited, approve }),
          onSessionEvent: event => tracer?.append(event.type === "turn/start"
            ? deepFreeze({ ...event, parentSessionId, parentCallId }) : event) });
        const interrupt = () => child.interrupt();
        exec.signal.addEventListener("abort", interrupt, { once: true });
        try {
          const [summary] = await child.run(task);
          const { steps, inputTokens, outputTokens, cachedInputTokens, stopReason } = summary;
          const last = child.history.at(-1);
          const text = last?.role === "assistant" && !last.calls.length && last.text.trim()
            ? last.text.trim().slice(0, 4096) : "Subagent stopped: " + stopReason;
          return { text, subagent: { sessionId, parentSessionId, parentCallId,
            role: name, depth: depth + 1, ...(tracer && { tracePath: tracer.path }),
            steps, inputTokens, outputTokens, cachedInputTokens, stopReason } };
        } finally {
          exec.signal.removeEventListener("abort", interrupt);
        }
      },
      output: {
        retainMetaOnAbort: true,
        validate(value) {
          const result = value as SpawnResult;
          const meta = result?.subagent;
          if (!meta || typeof result.text !== "string" || typeof meta.sessionId !== "string" || !meta.sessionId
            || meta.parentSessionId !== parentSessionId || typeof meta.parentCallId !== "string" || meta.depth !== depth + 1
            || !available.some(role => role.name === meta.role) || typeof meta.stopReason !== "string"
            || (meta.tracePath !== undefined && typeof meta.tracePath !== "string")
            || ![meta.steps, meta.inputTokens, meta.outputTokens, meta.cachedInputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
            throw new TypeError("Invalid subagent result");
          }
          return result;
        },
        render: (_, result) => [{ type: "text", text: result.text }],
        presentationMeta: (_, result) => ({ subagent: result.subagent }),
      },
    };
  }

  return (["readonly", "write"] as const).flatMap(mode => {
    const available = roles.filter(role => role.executionMode === mode);
    return available.length ? [spawn(mode, available)] : [];
  });
}
