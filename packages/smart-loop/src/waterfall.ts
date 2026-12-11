import type { FallbackRecord, ProviderTier } from "./providers/types.js";
import type { ContentBlock, DeepReadonly, StopReason, ToolCall, ToolExecution, RegisteredTool, ToolResult } from "./types.js";
import { deepFreeze } from "./types.js";

export type ExecuteDecision = { kind: "allow" } | { kind: "deny" | "ask"; reason: string };
export interface CallContext {
  readonly call: DeepReadonly<ToolCall>;
  readonly tool: Readonly<RegisteredTool>;
  readonly signal: AbortSignal;
}
type StepContext = { readonly turnId: number; readonly step: number; readonly signal: AbortSignal };

export interface LoopHooks {
  "agent/pre-step": StepContext & { tier: ProviderTier; stop?: boolean };
  "agent/request-error": StepContext & { readonly error: unknown; readonly provider: string; readonly fallback?: FallbackRecord; stop?: boolean };
  "agent/turn-stopping": { readonly turnId: number; readonly step: number; readonly reason: StopReason; continueWith?: string };
  "tools/pre-execute": CallContext & { decision: ExecuteDecision };
  "tools/execute": CallContext & { run: (exec: ToolExecution) => unknown | Promise<unknown> };
  "tools/post-execute": CallContext & { readonly result: DeepReadonly<ToolResult>; content: ContentBlock[]; presentationMeta?: Record<string, unknown> };
}

type Handler<T> = (value: T) => T | void | Promise<T | void>;

export class WaterfallBus<Hooks = LoopHooks, Result = ToolResult> {
  private readonly hooks = new Map<keyof Hooks, Set<Handler<any>>>();
  private readonly listeners = new Set<(result: DeepReadonly<Result>) => void | Promise<void>>();

  on<K extends keyof Hooks>(name: K, handler: Handler<Hooks[K]>): () => void;
  on(name: "tools/result", handler: (result: DeepReadonly<Result>) => void | Promise<void>): () => void;
  on(name: keyof Hooks | "tools/result", handler: Handler<any>): () => void {
    if (name === "tools/result") {
      this.listeners.add(handler);
      return () => { this.listeners.delete(handler); };
    }
    const handlers = this.hooks.get(name) ?? new Set<Handler<any>>();
    this.hooks.set(name, handlers);
    handlers.add(handler);
    return () => { handlers.delete(handler); };
  }

  async run<K extends keyof Hooks>(name: K, value: Hooks[K]): Promise<Hooks[K]> {
    for (const handler of [...(this.hooks.get(name) ?? [])]) value = (await handler(value)) ?? value;
    return value;
  }

  async broadcastResult(result: Result): Promise<void> {
    const settled = deepFreeze(result);
    await Promise.allSettled([...this.listeners].map(async listener => listener(settled)));
  }
}

export type GuardDenial = { kind: "deny"; reason: string };
export type Guard = (context: CallContext) => GuardDenial | undefined | Promise<GuardDenial | undefined>;

export class MonotonicGuardRegistry {
  private readonly guards = new Set<Guard>();

  register(guard: Guard): () => void {
    this.guards.add(guard);
    return () => { this.guards.delete(guard); };
  }

  async check(context: CallContext): Promise<GuardDenial | undefined> {
    for (const guard of [...this.guards]) {
      const denial = await guard(context);
      if (denial?.kind === "deny") return denial;
    }
  }
}

