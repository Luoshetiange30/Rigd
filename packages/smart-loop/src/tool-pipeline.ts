import { abortable } from "./abort.js";
import type { UsageMetrics } from "./providers/types.js";
import { attachSpillHandler, type SpillOptions } from "./spill.js";
import { deepFreeze, errorMessage, type RegisteredTool, type ToolCall, type ToolResult } from "./types.js";
import { MonotonicGuardRegistry, WaterfallBus, type CallContext, type GuardDecision, type LoopHooks } from "./waterfall.js";

export interface ToolPipelineOptions {
  spill?: SpillOptions;
  tools: readonly RegisteredTool[];
  hooks?: WaterfallBus;
  guards?: MonotonicGuardRegistry;
  maxConcurrency?: number;
  timeoutMs?: number;
  approve?: (context: CallContext, reason: string) => boolean | Promise<boolean>;
}

class ToolFailure extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export class ToolPipeline {
  private readonly tools: ReadonlyMap<string, RegisteredTool>;
  private readonly concurrency: number;
  private readonly timeout: number;
  readonly hooks: WaterfallBus;
  readonly guards: MonotonicGuardRegistry;
  private readonly presentationHandlers = new Set<(context: LoopHooks["tools/post-execute"]) => Promise<void>>();

  onPresentation(handler: (context: LoopHooks["tools/post-execute"]) => Promise<void>): () => void {
    this.presentationHandlers.add(handler);
    return () => { this.presentationHandlers.delete(handler); };
  }

  constructor(private readonly options: ToolPipelineOptions, liveTools?: ReadonlyMap<string, RegisteredTool>) {
    this.hooks = options.hooks ?? new WaterfallBus();
    this.guards = options.guards ?? new MonotonicGuardRegistry();
    this.concurrency = options.maxConcurrency ?? 4;
    this.timeout = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) throw new RangeError("Invalid tool concurrency");
    if (!Number.isInteger(this.timeout) || this.timeout < 1 || this.timeout > 2 ** 32 - 1) {
      throw new RangeError("Invalid tool timeout");
    }
    const tools = new Map<string, RegisteredTool>();
    for (const tool of options.tools) {
      if (tools.has(tool.name)) throw new Error("Duplicate tool: " + tool.name);
      tools.set(tool.name, Object.freeze({ ...tool, output: Object.freeze({ ...tool.output }) }));
    }
    this.tools = liveTools ?? tools;
    if (options.spill) attachSpillHandler(this, options.spill);
  }

  get definitions() {
    return [...this.tools.values()].filter(tool => tool.isAvailable?.() ?? true)
      .map(({ name, description, parameters }) => ({ name, description, parameters }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }

  async run(calls: readonly ToolCall[], signal: AbortSignal,
    onResult?: (result: ToolResult) => void | Promise<void>,
    reportUsage?: (usage: UsageMetrics) => void, remainingTokens?: () => number): Promise<ToolResult[]> {
    const batch = calls.map(call => deepFreeze(structuredClone(call)));
    // Pin execution modes for this batch, but revoke removed tools before dispatch.
    const scheduled = batch.map(call => this.tools.get(call.name));
    const results: ToolResult[] = [];
    let start = 0;
    while (start < batch.length) {
      let end = start + 1;
      if (scheduled[start]?.executionMode === "readonly") {
        while (end < batch.length && scheduled[end]?.executionMode === "readonly") end++;
      }
      let cursor = start;
      const worker = async () => {
        while (cursor < end) {
          const index = cursor++;
          results[index] = await this.execute(batch[index], scheduled[index], signal, reportUsage, remainingTokens);
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.concurrency, end - start) }, worker));
      for (let index = start; index < end; index++) {
        await this.hooks.broadcastResult(results[index]);
        await onResult?.(results[index]);
      }
      start = end;
    }
    return results;
  }

  private async execute(call: ToolCall, scheduled: RegisteredTool | undefined, signal: AbortSignal,
    reportUsage?: (usage: UsageMetrics) => void, remainingTokens?: () => number): Promise<ToolResult> {
    let startedAt = Date.now();
    let started = performance.now();
    let latencyMs: number | undefined;
    let timeoutSignal: AbortSignal | undefined;
    let stage = "tool_pre_execute";
    const tool = scheduled === this.tools.get(call.name) ? scheduled : undefined;
    const timing = () => ({ call, startedAt, latencyMs: latencyMs ?? performance.now() - started });
    const failure = (errorCode: string, message: string): ToolResult => ({
      ...timing(), ok: false, errorCode, error: message, content: [{ type: "text", text: message }],
    });
    if (!tool && !signal.aborted) return failure("unknown_tool", "Unknown tool: " + call.name);
    if (!tool) return failure("aborted", errorMessage(signal.reason));
    const context = Object.freeze({ call, tool, signal });
    let result: ToolResult;
    try {
      signal.throwIfAborted();
      const { decision: advisory } = await abortable(() => this.hooks.run("tools/pre-execute", {
        ...context, decision: { kind: "allow" },
      }), signal);
      const guard = await abortable(() => this.guards.evaluate(context), signal);
      if (guard?.kind === "deny") throw new ToolFailure("denied", guard.reason);
      if (advisory.kind === "deny") throw new ToolFailure("denied", advisory.reason);
      const decision = guard ?? advisory;
      if (decision.kind === "ask") {
        const approved = await abortable(() => this.options.approve?.(context, decision.reason), signal)
          .catch(() => false);
        signal.throwIfAborted();
        if (approved !== true) throw new ToolFailure("denied", decision.reason);
      }

      stage = "tool_execution";
      signal.throwIfAborted();
      startedAt = Date.now();
      started = performance.now();
      timeoutSignal = AbortSignal.timeout(this.timeout);
      const baseSignal = AbortSignal.any([signal, timeoutSignal]);
      const exec = Object.freeze({ signal: baseSignal, callId: call.id,
        approved: decision.kind === "ask", reportUsage, remainingTokens, guards: this.guards });
      const { run } = await abortable(() => this.hooks.run("tools/execute", {
        ...context, signal: baseSignal, run: async supplied => {
          // Middleware can narrow cancellation, but cannot replace the pipeline's authority or accounting.
          const effective = supplied?.signal && supplied.signal !== baseSignal
            ? AbortSignal.any([baseSignal, supplied.signal]) : baseSignal;
          effective.throwIfAborted();
          const current = Object.freeze({ ...context, signal: effective });
          // Keep the revision comparison and invocation in the same synchronous continuation.
          for (let attempt = 0; attempt < 4; attempt++) {
            const revision = this.guards.revision;
            const latest: GuardDecision = await abortable(() => this.guards.evaluate(current), effective);
            if (latest && (latest.kind === "deny" || guard?.kind !== "ask" || latest.reason !== guard.reason)) {
              throw new ToolFailure("denied", latest.reason);
            }
            if (this.tools.get(call.name) !== tool || tool.isAvailable?.call(tool) === false) {
              throw new ToolFailure("unknown_tool", "Tool registration changed");
            }
            effective.throwIfAborted();
            if (this.guards.revision === revision) {
              return tool.execute(call.args, Object.freeze({ ...exec, signal: effective }));
            }
          }
          throw new ToolFailure("denied", "Guard policy kept changing during dispatch");
        },
      }), baseSignal);
      baseSignal.throwIfAborted();
      // Drain the executor even after cancellation to preserve pool and barrier exclusivity.
      const raw = await run(exec);
      latencyMs = performance.now() - started;
      if (exec.signal.aborted && tool.output.retainMetaOnAbort) {
        const value = deepFreeze(tool.output.validate(raw));
        const presentationMeta = deepFreeze(tool.output.presentationMeta?.(call.args, value));
        return { ...failure(signal.aborted ? "aborted" : "timeout", errorMessage(exec.signal.reason)), presentationMeta };
      }
      exec.signal.throwIfAborted();

      stage = "tool_output";
      const value = deepFreeze(tool.output.validate(raw) ?? null);
      const content = tool.output.render(call.args, value);
      const presentationMeta = tool.output.presentationMeta?.(call.args, value);
      result = { ...timing(), ok: true, value, content, ...(presentationMeta !== undefined && { presentationMeta }) };
    } catch (error) {
      const errorCode = signal.aborted ? "aborted" : timeoutSignal?.aborted && stage === "tool_execution"
        ? "timeout" : error instanceof ToolFailure ? error.code
        : stage === "tool_execution" && error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code : stage;
      const message = errorCode === "timeout" ? errorMessage(timeoutSignal?.reason)
        : signal.aborted ? errorMessage(signal.reason) : errorMessage(error);
      result = failure(errorCode, message);
    }
    if (signal.aborted) return result;
    try {
      const presentation = await abortable(() => this.hooks.run("tools/post-execute", {
        ...context, result: deepFreeze(result), content: structuredClone(result.content),
        presentationMeta: structuredClone(result.presentationMeta),
      }), signal);
      // Run instance-specific handlers only after shared hooks finish rendering.
      for (const handler of [...this.presentationHandlers]) {
        await abortable(() => handler(presentation), signal);
      }
      signal.throwIfAborted();
      deepFreeze(presentation.content);
      deepFreeze(presentation.presentationMeta);
      const { presentationMeta: _original, ...settled } = result;
      return { ...settled, content: presentation.content,
        ...(presentation.presentationMeta !== undefined && { presentationMeta: presentation.presentationMeta }) };
    } catch (error) {
      if (!result.ok) return result;
      const failed = failure(signal.aborted ? "aborted" : "tool_post_execute", errorMessage(error));
      if (signal.aborted && tool.output.retainMetaOnAbort && result.presentationMeta) {
        return { ...failed, presentationMeta: deepFreeze(result.presentationMeta) };
      }
      return failed;
    }
  }
}

