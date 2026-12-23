import assert from "node:assert/strict";
import test from "node:test";
import { HybridRetriever, estimate, renderHits, type RagTraceEvent } from "../src/index.js";
import { fixture } from "./helpers.js";

test("RRF combines opposite rankings with deterministic ID ties and literal prefixes", async t => {
  const events: RagTraceEvent[] = [];
  const { root, store, write } = fixture(t, {
    onTrace: event => events.push(event),
    embedder: { name: "toy", dimensions: 2, async embed(inputs) {
      return inputs.map(input => input.startsWith("a/") ? Float32Array.of(0, 1) : Float32Array.of(2, 0));
    } }
  });
  write("a/one.md", "alpha alpha alpha");
  write("b/two.md", "alpha beta gamma");
  await store.indexDirectory(root);
  const r = new HybridRetriever(store);
  const [a, b] = await r.search("alpha", { mode: "bm25" });
  assert.equal(a.filePath, "a/one.md");
  assert.equal((await r.search("alpha", { mode: "vector" }))[0].filePath, b.filePath);
  const hits = await r.search("alpha", { rrfK: 1 });
  assert.deepEqual(hits.map(h => h.chunkId), [a.chunkId, b.chunkId].sort());
  assert.equal(hits[0].score, 1 / 2 + 1 / 3);
  assert.equal(events[0].type, "rag/index");
  const trace = events.at(-1);
  assert(trace?.type === "rag/search");
  assert.equal(trace.bm25Candidates, 2);
  assert.equal(trace.vectorCandidates, 2);
  assert.deepEqual(trace.citations, hits.map(h => h.citation));
  assert.equal(trace.totalTokens, hits.reduce((s, h) => s + h.tokenEstimate, 0));
  assert.deepEqual((await r.search("alpha", { pathPrefix: "b/" })).map(h => h.filePath), [b.filePath]);
  assert.deepEqual(await r.search("alpha", { pathPrefix: "%" }), []);
});

test("preceding source lines skip blanks and overlapping duplicates within one file", async t => {
  const { root, store, write } = fixture(t);
  write("guide.md", "aaa\nbbb\nccc\n\nddd\neee");
  write("other.md", "xxx\nyyy");
  await store.indexDirectory(root, { maxChunkChars: 8, overlapLines: 1 });
  assert.deepEqual(store.precedingLines("guide.md", 1, 2), []);
  assert.deepEqual(store.precedingLines("guide.md", 6, 3), ["bbb", "ccc", "ddd"]);
  assert.deepEqual(store.precedingLines("guide.md", 3, 1), ["bbb"]);
  assert.deepEqual(store.precedingLines("missing.md", 6, 2), []);
});

test("reranking, citation-aware truncation, validation and abort", async t => {
  const { store, root, write } = fixture(t);
  write("a.ts", "export function needle() {\n  // " + "资料".repeat(100) + "\n}");
  write("b.md", "needle needle needle needle needle");
  await store.indexDirectory(root);
  const r = new HybridRetriever(store);
  const options = { mode: "bm25", topK: 1 } as const;
  assert.equal((await r.search("needle", options))[0].filePath, "b.md");
  const hits = await r.search("needle", { ...options, useReranker: true, maxContextTokens: 20 });
  assert.equal(hits[0].symbol, "needle");
  assert.equal(hits[0].citation, "[source: a.ts#L1-L2]");
  assert(estimate(renderHits(hits)) <= 20);
  assert(!hits[0].content.includes("�"));
  assert.deepEqual(await r.search("needle", { maxContextTokens: 1 }), []);
  for (const o of [{ topK: 0 }, { topK: 51 }, { topK: 1.5 }, { rrfK: -1 }, { maxContextTokens: 0 }])
    await assert.rejects(r.search("needle", o), RangeError);
  await assert.rejects(r.search("needle", { signal: AbortSignal.abort() }), /abort/i);
});

test("prefixes are portable and relative across direct, combined and public retrieval", async t => {
  const { store, root, write } = fixture(t);
  write("src/a.md", "needle");
  write("src2/a.md", "needle");
  await store.indexDirectory(root);
  const r = new HybridRetriever(store);
  const [vector] = await store.embedder.embed(["needle"]);
  const expected = store.bm25("needle", 5, "src/");
  assert.deepEqual(expected.map(c => c.filePath), ["src/a.md"]);
  for (const pathPrefix of ["src\\", "./src/", ".\\src\\", "src/./", "src//", "src/.", "src//././a."]) {
    assert.deepEqual(store.bm25("needle", 5, pathPrefix), expected);
    assert.deepEqual(store.vector(vector, 5, pathPrefix), expected);
    assert.deepEqual((await r.search("needle", { pathPrefix })).map(c => c.filePath), ["src/a.md"]);
  }
  for (const pathPrefix of ["../src", "a\\..\\b", "src//./../", "/src", "\\\\server\\src", "C:src", "./D:\\src"]) {
    assert.throws(() => store.bm25("needle", 1, pathPrefix), /pathPrefix/);
    assert.throws(() => store.vector(vector, 1, pathPrefix), /pathPrefix/);
    await assert.rejects(r.search("needle", { pathPrefix }), /pathPrefix/);
  }
});

test("throwing and rejecting observers cannot fail indexing or retrieval", async t => {
  const seen: string[] = [];
  const { store, root, write } = fixture(t, { onTrace(event) {
    seen.push(event.type);
    throw new Error("observer failed");
  } });
  write("a.md", "alpha");
  assert.equal((await store.indexDirectory(root)).indexedFiles, 1);
  assert.equal((await new HybridRetriever(store).search("alpha")).length, 1);
  assert.deepEqual(seen, ["rag/index", "rag/search"]);
  const r = new HybridRetriever(store, undefined, async () => { throw new Error("async failure"); });
  assert.equal((await r.search("alpha")).length, 1);
});
