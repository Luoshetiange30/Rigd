# @rigd/knowledge-rag

Node 24+ ESM retrieval for internal docs and source code. Uses built-in SQLite with WAL, FTS5 BM25, exact cosine scans and reciprocal rank fusion. No native addon or API key is required.

```ts
import { KnowledgeStore, HybridRetriever, createKnowledgeRagPlugin, jsonlWriter } from "@rigd/knowledge-rag";
import { PluginHost } from "@rigd/smart-loop";

const store = new KnowledgeStore("knowledge.sqlite", { onTrace: jsonlWriter("rag.jsonl") });
const retriever = new HybridRetriever(store);
const host = new PluginHost();
await host.use(createKnowledgeRagPlugin({ retriever, ownsStore: true }));
try {
  await store.indexDirectory(".");
  const hits = await retriever.search("ProviderRouter", { topK: 5, useReranker: true });
  console.log(hits.map(hit => hit.citation));
} finally {
  await host.disposeAll();
}
```

- Use one database per root. Each scan replaces the indexed file set, skipping unchanged SHA-256 hashes. Changed chunks and vectors are staged in memory before a single atomic write. Links, dependency/build directories, secrets by filename, binary data and files above 512 KiB are skipped.
- Markdown headings and code declaration patterns preserve line ranges. Code detection is heuristic. The 1,800-character target keeps individual source lines intact, with up to four lines of overlap. Rebuild when changing chunk settings.
- The default local provider hashes identifier parts, trigrams and Han bigrams. To send source text to a trusted endpoint, pass an `OpenAiCompatibleEmbedder({ baseUrl, apiKey, model, dimensions })` as `embedder`. Dimensions default to 1536 for HTTP. Changing provider name or dimensions requires a new file or explicit `rebuild: true`, which clears the existing index on open.
- Search accepts `bm25`, `vector` or `hybrid` (default), a literal relative `pathPrefix`, and an optional reranker. Each rendered hit costs one estimated token per four UTF-8 bytes rounded up, including citations and separators. The first hit may be shortened. A budget too small for a cited excerpt returns no hits. Content hashes identify the full indexed chunk.
- From the repository root, run `npm.cmd run build` then `npm.cmd --workspace packages/knowledge-rag run demo:ablation`. The offline demo checks incremental indexing and measures mean per-query path recall (with optional symbol constraints), reciprocal rank, valid citation fraction and mean search latency at five hits.
