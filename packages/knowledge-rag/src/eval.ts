import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { citation, type HybridRetriever, type SearchHit, type SearchOptions } from "./retriever.js";
import { relativePrefix } from "./store.js";

export interface EvalQuery { query: string; expectedPaths: string[]; expectedSymbols?: string[] }

function validCitation(root: string, hit: SearchHit) {
  if (hit.citation !== citation(hit) || !Number.isInteger(hit.lineStart) || !Number.isInteger(hit.lineEnd)
      || hit.lineStart < 1 || hit.lineEnd < hit.lineStart || isAbsolute(hit.filePath)) return false;
  try {
    if (relativePrefix(hit.filePath) !== hit.filePath) return false;
    const path = realpathSync.native(resolve(root, hit.filePath));
    const rel = relative(root, path);
    if (isAbsolute(rel) || rel.startsWith(".." + sep) || rel.split(sep).join("/") !== hit.filePath) return false;
    const lines = new TextDecoder().decode(readFileSync(path)).split(/\r\n?|\n/);
    if (lines.at(-1) === "") lines.pop();
    if (hit.lineEnd > lines.length || !hit.content) return false;
    const content = hit.content.split(/\r\n?|\n/);
    if (content.length !== hit.lineEnd - hit.lineStart + 1) return false;
    return content.every((line, i) => {
      const source = lines[hit.lineStart - 1 + i];
      if (hit.truncated && i === content.length - 1) return line.length > 0 && source.startsWith(line);
      return line === source;
    });
  } catch { return false; }
}

export async function evaluateRetrieval(retriever: Pick<HybridRetriever, "search">, queries: readonly EvalQuery[],
  { rootDir, ...options }: SearchOptions & { rootDir: string }) {
  if (options.pathPrefix !== undefined) options.pathPrefix = relativePrefix(options.pathPrefix);
  const root = realpathSync.native(rootDir);
  let recall = 0, reciprocal = 0, valid = 0, count = 0, latency = 0;
  for (const sample of queries) {
    const expected = new Set(sample.expectedPaths.map(relativePrefix));
    if (!expected.size) throw new Error("Missing expected paths");
    const start = performance.now();
    const hits = (await retriever.search(sample.query, options)).slice(0, options.topK ?? 5);
    latency += performance.now() - start;
    const found = new Set<string>();
    hits.forEach((hit, i) => {
      count++;
      if (validCitation(root, hit)) valid++;
      if (!expected.has(hit.filePath) || (sample.expectedSymbols?.length &&
          (!hit.symbol || !sample.expectedSymbols.includes(hit.symbol)))) return;
      if (!found.size) reciprocal += 1 / (i + 1);
      found.add(hit.filePath);
    });
    recall += found.size / expected.size;
  }
  const n = queries.length || 1;
  return { recallAtK: recall / n, mrr: reciprocal / n, citationAccuracy: valid / (count || 1), avgLatencyMs: latency / n };
}
