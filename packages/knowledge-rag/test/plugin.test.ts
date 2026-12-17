import assert from "node:assert/strict";
import test from "node:test";
import { PluginHost, ToolPipeline } from "@rigd/smart-loop";
import { createKnowledgeRagPlugin, HybridRetriever } from "../src/index.js";
import { fixture } from "./helpers.js";

test("readonly calls execute concurrently, validate, freeze results and release owned index", async t => {
  let active = 0, peak = 0;
  const { root, write, store } = fixture(t, { embedder: { name: "toy", dimensions: 1,
    async embed(texts) {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return texts.map(() => Float32Array.of(1));
    }
  } });
  write("a.md", "hello");
  await store.indexDirectory(root);
  const host = new PluginHost();
  const dispose = await host.use(createKnowledgeRagPlugin({ retriever: new HybridRetriever(store), ownsStore: true }));
  const pipeline = host.createPipeline();
  assert(pipeline instanceof ToolPipeline);
  assert.equal(host.tools[0].executionMode, "readonly");
  assert.equal(host.tools[0].parameters.additionalProperties, false);
  assert.doesNotMatch(JSON.stringify(host.tools[0].parameters), /minimum|maximum/);
  const run = (...inputs: unknown[]) => pipeline.run(inputs.map((args, i) =>
    ({ id: String(i), name: "search_knowledge", args })), new AbortController().signal);
  const valid = { query: "hello" };
  for (const result of await run(valid, valid)) {
    assert(result.ok);
    assert(Object.isFrozen(result.value));
    assert.match(result.content[0].text, /^\[source: a.md#L1-L1\]\nhello/);
  }
  assert.equal(peak, 2);
  for (const result of await run({}, { query: " " }, { ...valid, other: 1 }, { ...valid, mode: "invalid" },
    { ...valid, topK: 51 }, { ...valid, pathPrefix: 4 }, { ...valid, maxContextTokens: null })) assert(!result.ok);
  await dispose();
  assert.equal(host.tools.length, 0);
  assert.throws(() => store.bm25("hello", 1), /closed/);
});

test("empty-result text fits the tool context budget", async t => {
  const { store } = fixture(t);
  const host = new PluginHost();
  await host.use(createKnowledgeRagPlugin({ retriever: new HybridRetriever(store) }));
  const results = await host.createPipeline().run([1, 5].map(maxContextTokens => ({
    id: String(maxContextTokens), name: "search_knowledge", args: { query: "none", maxContextTokens }
  })), new AbortController().signal);
  assert(results.every(result => result.ok));
  assert.deepEqual(results.map(result => result.content[0].text), ["", "No matching sources."]);
  await host.disposeAll();
});

test("plugin rejects mismatched ownership and drains aborted searches before closing", async t => {
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const { store } = fixture(t, { embedder: { name: "slow", dimensions: 1,
    async embed(_, signal) {
      started.resolve(signal!);
      await release.promise;
      return [Float32Array.of(1)];
    }
  } });
  const other = fixture(t).store;
  const retriever = new HybridRetriever(store);
  assert.throws(() => createKnowledgeRagPlugin({ retriever, store: other, ownsStore: true }), /match/);
  const host = new PluginHost();
  const dispose = await host.use(createKnowledgeRagPlugin({ retriever, ownsStore: true }));
  const run = host.createPipeline().run([{ id: "1", name: "search_knowledge", args: { query: "slow" } }],
    new AbortController().signal);
  const signal = await started.promise;
  const closing = dispose();
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert(signal.aborted);
    assert.deepEqual(store.bm25("slow", 1), []);
  } finally {
    release.resolve();
    await closing;
  }
  const [result] = await run;
  assert(!result.ok);
  assert.match(result.error, /abort/i);
  assert.throws(() => store.bm25("slow", 1), /closed/);
  assert.deepEqual(other.bm25("slow", 1), []);
});
