import type { PluginHost, RigdPlugin } from "./plugin.js";

export interface CordisContextLike {
  effect(callback: () => void | (() => void)): () => void;
  [key: string]: unknown;
}

export function toCordisPlugin(plugin: RigdPlugin, getHost: (ctx: CordisContextLike) => PluginHost) {
  return {
    name: plugin.name,
    async apply(ctx: CordisContextLike): Promise<void> {
      let installed: Promise<() => Promise<void>> | undefined;
      ctx.effect(() => {
        const controller = new AbortController();
        const pending = installed = getHost(ctx).use(plugin, controller.signal);
        return () => {
          controller.abort();
          // Cordis can discard the effect's return value. Only apply reports setup failures.
          return pending.then(dispose => dispose()).catch(() => {});
        };
      });
      await installed;
    },
  };
}
