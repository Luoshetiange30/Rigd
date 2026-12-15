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

  async run<K extends keyof Hooks>(name: K, value: Hooks[K],
    afterEach?: (value: Hooks[K]) => Hooks[K]): Promise<Hooks[K]> {
    const handlers = this.hooks.get(name);
    if (!handlers) return value;
    const strength = { allow: 0, ask: 1, deny: 2 };
    for (const handler of [...handlers]) {
      if (!handlers.has(handler)) continue;
      // Snapshot before invocation, since handlers may mutate their input in place.
      const prior = name === "tools/pre-execute"
        ? { ...(value as LoopHooks["tools/pre-execute"]).decision } : undefined;
      value = (await handler(value)) ?? value;
      if (afterEach) value = afterEach(value);
      if (prior) {
        const next = (value as LoopHooks["tools/pre-execute"]).decision;
        if (strength[prior.kind] >= strength[next.kind]) value = { ...value, decision: prior };
      }
    }
    return value;
  }

  async broadcastResult(result: Result): Promise<void> {
    const settled = deepFreeze(result);
    await Promise.allSettled([...this.listeners].map(async listener => {
      if (this.listeners.has(listener)) await listener(settled);
    }));
  }
}

export type GuardDenial = { kind: "deny"; reason: string };
export type GuardDecision = GuardDenial | { kind: "ask"; reason: string } | undefined;
export type Guard = (context: CallContext) => GuardDecision | Promise<GuardDecision>;

export class MonotonicGuardRegistry {
  private readonly guards = new Set<Guard>();
  private readonly parents: readonly MonotonicGuardRegistry[];
  private changes = 0;

  constructor(...parents: (MonotonicGuardRegistry | undefined)[]) {
    this.parents = [...new Set(parents.filter(parent => parent !== undefined))];
    for (const parent of this.parents) this.guards.add(context => parent.evaluate(context));
  }

  // A child dispatch must also notice changes made to inherited policy while it awaits a guard.
  get revision(): number {
    return this.parents.reduce((revision, parent) => revision + parent.revision, this.changes);
  }

  register(guard: Guard): () => void {
    if (!this.guards.has(guard)) this.changes++;
    this.guards.add(guard);
    return () => { if (this.guards.delete(guard)) this.changes++; };
  }

  async check(context: CallContext): Promise<GuardDenial | undefined> {
    const decision = await this.evaluate(context);
    // Callers without an approval channel fail closed.
    return decision && { kind: "deny", reason: decision.reason };
  }

  async evaluate(context: CallContext): Promise<GuardDecision> {
    let approval: GuardDecision;
    for (const guard of [...this.guards]) {
      if (!this.guards.has(guard)) continue;
      const denial = await guard(context);
      if (denial?.kind === "deny") return denial;
      if (denial?.kind === "ask") approval ??= denial;
    }
    return approval;
  }
}

