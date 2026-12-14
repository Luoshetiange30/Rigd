import { ToolPipeline, type ToolPipelineOptions } from "./tool-pipeline.js";
import type { DeepReadonly, RegisteredTool, ToolResult } from "./types.js";
import { MonotonicGuardRegistry, WaterfallBus, type Guard, type LoopHooks } from "./waterfall.js";

type Dispose = () => void | Promise<void>;
export interface PluginContext {
  registerTool(tool: RegisteredTool): void;
  registerGuard(guard: Guard): void;
  registerHook<K extends keyof LoopHooks>(name: K,
    handler: (value: LoopHooks[K]) => LoopHooks[K] | void | Promise<LoopHooks[K] | void>): void;
  registerObserver(listener: (result: DeepReadonly<ToolResult>) => void | Promise<void>): void;
  addSystemPromptSection(id: string, text: string): void;
  onDispose(fn: Dispose): void;
}

export interface RigdPlugin {
  name: string;
  setup(ctx: PluginContext): void | Dispose | Promise<void | Dispose>;
}

function compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export class PluginHost {
  readonly guards = new MonotonicGuardRegistry();
  readonly hooks = new WaterfallBus();
  private readonly registry = new Map<string, RegisteredTool>();
  private readonly plugins = new Map<string, () => Promise<void>>();
  private readonly sections = new Map<string, Map<string, string>>();

  get tools(): readonly RegisteredTool[] { return [...this.registry.values()]; }

  async use(plugin: RigdPlugin, signal?: AbortSignal): Promise<() => Promise<void>> {
    const { name } = plugin;
    if (!name.trim() || this.plugins.has(name)) throw new Error("Invalid or duplicate plugin: " + name);
    const sections = new Map<string, string>();
    const tools = new Map<string, RegisteredTool>();
    const registrations: (() => () => void)[] = [];
    let pending = true;
    const remove: (() => void)[] = [];
    const cleanup: Dispose[] = [];
    let closing: Promise<void> | undefined;
    const active = () => {
      if (!pending) throw new Error(closing ? "Plugin disposed: " + name : "Plugin setup finished: " + name);
    };
    const ready = Promise.withResolvers<void>();
    const teardown = async () => {
      await ready.promise;
      const errors: unknown[] = [];
      for (const fn of cleanup.reverse()) {
        try { await fn(); } catch (error) { errors.push(error); }
      }
      this.plugins.delete(name);
      if (errors.length) throw new AggregateError(errors, "Plugin cleanup failed: " + name);
    };
    const cancel = () => { void dispose().catch(() => {}); };
    const dispose = () => {
      if (!closing) {
        closing = teardown();
        signal?.removeEventListener("abort", cancel);
        for (const unregister of remove.reverse()) unregister();
        this.sections.delete(name);
      }
      return closing;
    };
    this.plugins.set(name, dispose);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      const fn = await plugin.setup({
        registerTool: tool => {
          active();
          const key = tool.name;
          if (!key.trim() || tools.has(key) || this.registry.has(key)) throw new Error("Invalid or duplicate tool: " + key);
          const registration: RegisteredTool = Object.freeze({ ...tool, output: Object.freeze({ ...tool.output }),
            isAvailable: () => this.registry.get(key) === registration && tool.isAvailable?.call(tool) !== false });
          tools.set(key, registration);
        },
        registerGuard: guard => { active(); registrations.push(() => this.guards.register(value => guard(value))); },
        registerHook: (key, handler) => { active(); registrations.push(() => this.hooks.on(key, value => handler(value))); },
        registerObserver: listener => { active(); registrations.push(() => this.hooks.on("tools/result", value => listener(value))); },
        addSystemPromptSection: (id, text) => {
          active();
          if (!id.trim() || sections.has(id)) throw new Error("Invalid or duplicate section: " + id);
          sections.set(id, text);
        },
        onDispose: fn => {
          if (!pending && closing) throw new Error("Plugin disposed: " + name);
          cleanup.push(fn);
        },
      });
      if (fn) cleanup.push(fn);
      pending = false;
      if (!closing) {
        // Concurrent setups may have claimed names since staging. Publish without yielding.
        for (const key of tools.keys()) {
          if (this.registry.has(key)) throw new Error("Duplicate tool: " + key);
        }
        for (const [key, tool] of tools) {
          this.registry.set(key, tool);
          remove.push(() => this.registry.delete(key));
        }
        for (const register of registrations) remove.push(register());
        this.sections.set(name, sections);
      }
      ready.resolve();
      await closing;
      return dispose;
    } catch (error) {
      pending = false;
      ready.resolve();
      await dispose().catch(() => {});
      throw error;
    }
  }

  async disposePlugin(name: string): Promise<void> { await this.plugins.get(name)?.(); }

  async disposeAll(): Promise<void> {
    const errors: unknown[] = [];
    for (const dispose of [...this.plugins.values()].reverse()) {
      try { await dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Plugin teardown failed");
  }

  buildSystemPrompt(basePrompt?: string): string {
    const parts = basePrompt ? [basePrompt] : [];
    for (const name of [...this.sections.keys()].sort(compare)) {
      const sections = this.sections.get(name)!;
      for (const id of [...sections.keys()].sort(compare)) parts.push(sections.get(id)!);
    }
    return parts.join("\n\n");
  }

  createPipeline(options: Omit<ToolPipelineOptions, "tools" | "hooks" | "guards"> = {}): ToolPipeline {
    return new ToolPipeline({ ...options, tools: [], guards: this.guards, hooks: this.hooks }, this.registry);
  }
}
