import { abortable } from "./abort.js";
import { attachSpillHandler, type SpillOptions } from "./spill.js";
import { deepFreeze, errorMessage, type RegisteredTool, type ToolCall, type ToolResult } from "./types.js";
import { MonotonicGuardRegistry, WaterfallBus, type CallContext, type LoopHooks } from "./waterfall.js";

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
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly concurrency: number;
  private readonly timeout: number;
  readonly hooks: WaterfallBus;
  readonly guards: MonotonicGuardRegistry;
  private readonly presentationHandlers = new Set<(context: LoopHooks["tools/post-execute"]) => Promise<void>>();

  onPresentation(handler: (context: LoopHooks["tools/post-execute"]) => Promise<void>): () => void {
    this.presentationHandlers.add(handler);
    return () => { this.presentationHandlers.delete(handler); };
  }

  constructor(private readonly options: ToolPipelineOptions) {
    this.hooks = options.hooks ?? new WaterfallBus();
    this.guards = options.guards ?? new MonotonicGuardRegistry();
    this.concurrency = options.maxConcurrency ?? 4;
    this.timeout = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1) throw new RangeError("Invalid tool concurrency");
    if (!Number.isInteger(this.timeout) || this.timeout < 1 || this.timeout > 2 ** 32 - 1) {
      throw new RangeError("Invalid tool timeout");
    }
    for (const tool of options.tools) {
      if (this.tools.has(tool.name)) throw new Error("Duplicate tool: " + tool.name);
      this.tools.set(tool.name, Object.freeze({ ...tool, output: Object.freeze({ ...tool.output }) }));
    }
    if (options.spill) attachSpillHandler(this, options.spill);
  }

  get definitions() {
    return [...this.tools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  }

  async run(calls: readonly ToolCall[], signal: AbortSignal,
    onResult?: (result: ToolResult) => void | Promise<void>): Promise<ToolResult[]> {
    const batch = calls.map(call => deepFreeze(structuredClone(call)));
    const results: ToolResult[] = [];
    let start = 0;
    while (start < batch.length) {
      let end = start + 1;
      const isRead = (call: ToolCall) => this.tools.get(call.name)?.executionMode === "readonly";
      if (isRead(batch[start])) while (end < batch.length && isRead(batch[end])) end++;
      let cursor = start;
      const worker = async () => {
        while (cursor < end) {
          const index = cursor++;
          results[index] = await this.execute(batch[index], signal);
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

  private async execute(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    let startedAt = Date.now();
    let started = performance.now();
    let latencyMs: number | undefined;
    let timeoutSignal: AbortSignal | undefined;
    let stage = "tool_pre_execute";
    const tool = this.tools.get(call.name);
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
      const { decision } = await abortable(() => this.hooks.run("tools/pre-execute", {
        ...context, decision: { kind: "allow" },
      }), signal);
      if (decision.kind === "deny") throw new ToolFailure("denied", decision.reason);
      if (decision.kind === "ask") {
        const approved = await abortable(() => this.options.approve?.(context, decision.reason), signal)
          .catch(() => false);
        signal.throwIfAborted();
        if (approved !== true) throw new ToolFailure("denied", decision.reason);
      }
      const denial = await abortable(() => this.guards.check(context), signal);
      if (denial) throw new ToolFailure("denied", denial.reason);

      stage = "tool_execution";
      const { run } = await abortable(() => this.hooks.run("tools/execute", {
        ...context, run: exec => tool.execute(call.args, exec),
      }), signal);
      signal.throwIfAborted();
      startedAt = Date.now();
      started = performance.now();
      timeoutSignal = AbortSignal.timeout(this.timeout);
      const exec = Object.freeze({ signal: AbortSignal.any([signal, timeoutSignal]) });
      // Drain the executor even after cancellation to preserve pool and barrier exclusivity.
      const raw = await run(exec);
      latencyMs = performance.now() - started;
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
      deepFreeze(presentation.content);
      deepFreeze(presentation.presentationMeta);
      const { presentationMeta: _original, ...settled } = result;
      return { ...settled, content: presentation.content,
        ...(presentation.presentationMeta !== undefined && { presentationMeta: presentation.presentationMeta }) };
    } catch (error) {
      if (!result.ok) return result;
      return failure(signal.aborted ? "aborted" : "tool_post_execute", errorMessage(error));
    }
  }
}

