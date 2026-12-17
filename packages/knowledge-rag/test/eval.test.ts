import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { citation, evaluateRetrieval, HybridRetriever, type EvalQuery } from "../src/index.js";
import { fixture } from "./helpers.js";

test("macro recall, reciprocal rank, missing files, malformed citations and nonexistent lines", async t => {
  const { root, write, store } = fixture(t);
  write("a.md", "alpha\n");
  await store.indexDirectory(root);
  const [hit] = await new HybridRetriever(store).search("alpha");
  const invalid = (filePath: string, lineEnd: number) => {
    const data = { ...hit, filePath, lineEnd };
    return { ...data, citation: citation(data) };
  };
  const fake = { async search() { return [invalid("missing.md", 1), hit, invalid("a.md", 2), { ...hit, citation: "bad" }]; } };
  const metrics = await evaluateRetrieval(fake, [{ query: "alpha", expectedPaths: ["a.md", "b.md"] },
    { query: "beta", expectedPaths: ["b.md"] }], { rootDir: root });
  assert.equal(metrics.recallAtK, 0.25);
  assert.equal(metrics.mrr, 0.25);
  assert.equal(metrics.citationAccuracy, 0.25);
});

test("all 18 repository labels exist and offline retrieval cites valid ranges", async t => {
  const { store } = fixture(t);
  const rootDir = resolve(import.meta.dirname, "../../../..");
  const queries: EvalQuery[] = JSON.parse(readFileSync(join(rootDir, "evals/rag/queries.json"), "utf8"));
  assert.equal(queries.length, 18);
  await store.indexDirectory(rootDir);
  for (const sample of queries) {
    for (const path of sample.expectedPaths) {
      const source = readFileSync(join(rootDir, path), "utf8");
      for (const symbol of sample.expectedSymbols ?? []) assert(source.includes(symbol));
    }
  }
  const result = await evaluateRetrieval(new HybridRetriever(store), queries, { rootDir, useReranker: true });
  assert.equal(result.citationAccuracy, 1);
  assert(result.recallAtK > 0.5 && result.mrr > 0);
});

test("evaluation normalizes relative Windows paths and rejects unsafe prefixes", async t => {
  const { root, store, write } = fixture(t);
  write("src/a.md", "alpha");
  await store.indexDirectory(root);
  const r = new HybridRetriever(store);
  const queries = [{ query: "alpha", expectedPaths: [".\\src//.\\a.md"] }];
  for (const pathPrefix of ["src\\", "src/", "src/./", "src//", "src/."]) {
    const metrics = await evaluateRetrieval(r, queries, { rootDir: root, pathPrefix });
    assert.equal(metrics.recallAtK, 1);
    assert.equal(metrics.citationAccuracy, 1);
  }
  for (const pathPrefix of ["../src", "src//./../", "D:\\src", "/src"]) {
    await assert.rejects(evaluateRetrieval(r, queries, { rootDir: root, pathPrefix }), /pathPrefix/);
  }
});

test("citation accuracy compares real lines, tolerating only a truncated final line", async t => {
  const { root, store, write } = fixture(t);
  write("a.md", "\uFEFF# alpha\r\n" + "hello ".repeat(40) + "\r\n");
  await store.indexDirectory(root);
  const r = new HybridRetriever(store);
  const queries = [{ query: "alpha", expectedPaths: ["a.md"] }];
  const options = { rootDir: root, maxContextTokens: 16 };
  const [hit] = await r.search("alpha", options);
  assert(hit.truncated);
  assert.equal(hit.lineEnd, 2);
  assert.equal((await evaluateRetrieval(r, queries, options)).citationAccuracy, 1);
  const fake = { async search() { return [
    { ...hit, content: "unrelated\ntext" },
    { ...hit, content: "# al\nhello" },
    { ...hit, truncated: false },
    { ...hit, content: "# alpha" }
  ]; } };
  assert.equal((await evaluateRetrieval(fake, queries, options)).citationAccuracy, 0);
  write("a.md", "# alpha\nchanged\n");
  assert.equal((await evaluateRetrieval(r, queries, options)).citationAccuracy, 0);
});
