import type { RigdPlugin } from "@rigd/smart-loop";
import { estimate } from "./chunker.js";
import { citation, renderHits, type HybridRetriever, type SearchHit } from "./retriever.js";
import type { KnowledgeStore } from "./store.js";

const properties = {
  query: { type: "string" },
  mode: { type: "string", enum: ["bm25", "vector", "hybrid"] },
  topK: { type: "integer", description: "Number of hits, 1 to 50." },
  maxContextTokens: { type: "integer", description: "Positive context token budget." },
  pathPrefix: { type: "string" }
};

export function createKnowledgeRagPlugin({ retriever, store = retriever.store, ownsStore = false,
  toolName = "search_knowledge", render = renderHits }: {
    retriever: Pick<HybridRetriever, "store" | "search">; store?: KnowledgeStore; ownsStore?: boolean; toolName?: string;
    render?: typeof renderHits;
  }): RigdPlugin {
  if (ownsStore && store !== retriever.store) throw new Error("Owned store must match retriever.store");
  return {
    name: "knowledge-rag",
    setup(ctx) {
      const lifetime = new AbortController();
      const inFlight = new Set<Promise<SearchHit[]>>();
      ctx.onDispose(async () => {
        lifetime.abort();
        await Promise.allSettled(inFlight);
        if (ownsStore) store.close();
      });
      ctx.registerTool({
        name: toolName,
        description: "Search internal documentation and code for cited source excerpts.",
        executionMode: "readonly",
        parameters: { type: "object", properties, required: ["query"], additionalProperties: false },
        execute(args, { signal }) {
          if (!args || typeof args !== "object" || Array.isArray(args) ||
              !Object.hasOwn(args, "query") || Object.keys(args).some(k => !Object.hasOwn(properties, k) ||
                args[k] === undefined)) throw new TypeError("Invalid search arguments");
          const { query, mode, topK, maxContextTokens, pathPrefix } = args;
          lifetime.signal.throwIfAborted();
          const combined = AbortSignal.any([signal, lifetime.signal]);
          const pending = Promise.resolve().then(() =>
            retriever.search(query, { mode, topK, maxContextTokens, pathPrefix, signal: combined }));
          inFlight.add(pending);
          return pending.finally(() => inFlight.delete(pending));
        },
        output: {
          validate(value): SearchHit[] {
            if (!Array.isArray(value) || !value.every(h => h && typeof h.content === "string" &&
                Number.isFinite(h.score) && h.citation === citation(h))) throw new Error("Invalid knowledge hits");
            return value;
          },
          render(args, hits) {
            const fallback = "No matching sources.";
            const fits = estimate(fallback) <= (args.maxContextTokens ?? 2000);
            return [{ type: "text", text: hits.length ? render(hits) : fits ? fallback : "" }];
          }
        }
      });
    }
  };
}
