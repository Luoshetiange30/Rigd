import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluateRetrieval, HybridRetriever, KnowledgeStore, type EvalQuery } from "./index.js";

const rootDir = resolve(import.meta.dirname, "../../../..");
const queries: EvalQuery[] = JSON.parse(readFileSync(join(rootDir, "evals/rag/queries.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "rigd-rag-"));
try {
  using store = new KnowledgeStore(join(dir, "rag.sqlite"));
  const first = await store.indexDirectory(rootDir);
  const second = await store.indexDirectory(rootDir);
  if (!first.indexedFiles || second.skipped !== first.indexedFiles || second.indexedFiles ||
      second.embeddedChunks || second.deleted) throw new Error("Incremental indexing invariant failed");
  const retriever = new HybridRetriever(store);
  const results = [];
  const variants = process.argv.includes("--ablation") ? ["bm25", "vector", "hybrid", "hybrid+rerank"] as const : ["hybrid"] as const;
  for (const name of variants) {
    const useReranker = name === "hybrid+rerank";
    const mode = useReranker ? "hybrid" : name;
    results.push({ name, ...await evaluateRetrieval(retriever, queries, { rootDir, mode, useReranker, topK: 5 }) });
  }
  console.log(JSON.stringify({ first, second, queries: queries.length, topK: 5, results }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
