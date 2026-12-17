import { estimate, positive, type Chunk } from "./chunker.js";
import { terms, validateVectors } from "./embedder.js";
import { emitTrace, relativePrefix, type KnowledgeStore, type Trace } from "./store.js";

export type Mode = "bm25" | "vector" | "hybrid";
export interface SearchOptions {
  mode?: Mode;
  topK?: number;
  rrfK?: number;
  maxContextTokens?: number;
  pathPrefix?: string;
  useReranker?: boolean;
  signal?: AbortSignal;
}
export interface SearchHit extends Chunk { score: number; citation: string; truncated?: boolean }
export interface Reranker { bonus(query: string, chunk: Readonly<Chunk>): number }
export class HeuristicReranker implements Reranker {
  bonus(query: string, chunk: Readonly<Chunk>) {
    const words = new Set(terms(query));
    const body = new Set(terms(chunk.content));
    const heading = new Set(terms(chunk.headingPath ?? ""));
    const identifiers = query.toLowerCase().match(/[\w$]+[!?=]?/g);
    const exact = chunk.symbol && identifiers?.includes(chunk.symbol.toLowerCase());
    let score = exact ? 0.05 : 0;
    for (const word of words) {
      if (body.has(word)) score += 0.01 / words.size;
      if (heading.has(word)) score += 0.02 / words.size;
    }
    return score;
  }
}

export const citation = (c: Pick<Chunk, "filePath" | "lineStart" | "lineEnd">) =>
  `[source: ${c.filePath}#L${c.lineStart}-L${c.lineEnd}]`;
export const renderHits = (hits: readonly SearchHit[]) => hits.map(h => h.citation + "\n" + h.content).join("\n\n");

function fit(chunk: Chunk, score: number, budget: number, first: boolean): SearchHit | undefined {
  const prefix = first ? "" : "\n\n";
  const hit: SearchHit = { ...chunk, score, citation: citation(chunk) };
  const cost = () => estimate(prefix + hit.citation + "\n" + hit.content);
  if (cost() > budget) {
    if (!first) return;
    let bytes = budget * 4 - Buffer.byteLength(hit.citation + "\n");
    let end = 0;
    for (const char of chunk.content) {
      bytes -= Buffer.byteLength(char);
      if (bytes < 0) break;
      end += char.length;
    }
    hit.content = chunk.content.slice(0, end).trimEnd();
    if (!hit.content) return;
    hit.truncated = true;
    hit.lineEnd = chunk.lineStart + hit.content.split("\n").length - 1;
    hit.citation = citation(hit);
  }
  hit.tokenEstimate = cost();
  return hit;
}

export class HybridRetriever {
  constructor(readonly store: KnowledgeStore, private readonly reranker: Reranker = new HeuristicReranker(),
    private readonly onTrace: Trace | undefined = store.onTrace) {}

  async search(query: string, options: SearchOptions = {}): Promise<SearchHit[]> {
    const start = performance.now();
    const { mode = "hybrid", topK = 5, rrfK = 60, maxContextTokens = 2000, pathPrefix: prefix = "", signal } = options;
    signal?.throwIfAborted();
    const pathPrefix = relativePrefix(prefix);
    if (typeof query !== "string" || !query.trim() ||
        !["bm25", "vector", "hybrid"].includes(mode)) throw new TypeError("Invalid search parameters");
    if (positive(topK, "topK") > 50) throw new RangeError("topK");
    positive(rrfK, "rrfK");
    positive(maxContextTokens, "maxContextTokens");
    const limit = Math.max(topK * 4, 20);
    const { embedder } = this.store;
    const vector = mode === "bm25" ? null :
      validateVectors(await embedder.embed([query], signal), 1, embedder.dimensions)[0];
    signal?.throwIfAborted();
    const { lexical, dense } = this.store.candidates(mode === "vector" ? null : query, vector, limit, pathPrefix);
    const fused = new Map<string, { chunk: Chunk; score: number }>();
    for (const list of [lexical, dense]) {
      list.forEach((chunk, i) => {
        const entry = fused.get(chunk.chunkId) ?? { chunk, score: 0 };
        entry.score += 1 / (rrfK + i + 1);
        fused.set(chunk.chunkId, entry);
      });
    }
    const ranked = [...fused.values()];
    if (options.useReranker) {
      for (const item of ranked) {
        item.score += this.reranker.bonus(query, item.chunk);
        if (!Number.isFinite(item.score)) throw new Error("Invalid reranker score");
      }
    }
    ranked.sort((a, b) => b.score - a.score || a.chunk.chunkId.localeCompare(b.chunk.chunkId));
    let totalTokens = 0;
    const hits: SearchHit[] = [];
    for (const { chunk, score } of ranked) {
      const hit = fit(chunk, score, maxContextTokens - totalTokens, hits.length === 0);
      if (!hit) {
        if (!hits.length) break;
        continue;
      }
      hits.push(hit);
      totalTokens += hit.tokenEstimate;
      if (hits.length === topK) break;
    }
    signal?.throwIfAborted();
    emitTrace(this.onTrace, { type: "rag/search", mode, bm25Candidates: lexical.length, vectorCandidates: dense.length,
      latencyMs: performance.now() - start, citations: hits.map(hit => hit.citation), totalTokens });
    return hits;
  }
}
