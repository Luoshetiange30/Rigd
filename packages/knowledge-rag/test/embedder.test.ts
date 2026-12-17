import assert from "node:assert/strict";
import test from "node:test";
import { LocalDeterministicEmbedder, OpenAiCompatibleEmbedder } from "../src/index.js";

test("local vectors normalize and recognize mixed identifiers and Han bigrams", async () => {
  const local = new LocalDeterministicEmbedder();
  const [a, b, c] = await local.embed(["searchKnowledge 向量检索", "search_knowledge 检索", "windowHandle"]);
  const dot = (v: Float32Array) => a.reduce((sum, x, i) => sum + x * v[i], 0);
  assert(Math.abs(dot(a) - 1) < 1e-6);
  assert(dot(b) > dot(c));
  assert.deepEqual((await local.embed(["searchKnowledge 向量检索"]))[0], a);
});

const options = { baseUrl: "https://example.invalid/v1/", apiKey: "", model: "test", dimensions: 2, batchSize: 2 };

test("HTTP embeddings batch and restore response order", async t => {
  const calls = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://example.invalid/v1/embeddings");
    assert(init.signal);
    const { input } = JSON.parse(String(init.body));
    return Response.json({ data: input.map((s: string, index: number) => ({ index, embedding: [Number(s), 1] })).reverse() });
  });
  const rows = await new OpenAiCompatibleEmbedder(options).embed(["1", "2", "3"]);
  assert.equal(calls.mock.callCount(), 2);
  assert.deepEqual(rows.map(v => v[0]), [1, 2, 3]);
});

test("HTTP embedding rejects malformed vectors, duplicates and cancellation", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  const client = new OpenAiCompatibleEmbedder(options);
  for (const embedding of [[1], [1, "2"], [1, 1e99]]) {
    data = [{ index: 0, embedding }];
    await assert.rejects(client.embed(["x"]), /embedding/);
  }
  data = Array(2).fill({ index: 0, embedding: [1, 2] });
  await assert.rejects(client.embed(["x", "y"]), /embedding/);
  await assert.rejects(client.embed(["x"], AbortSignal.abort()), /abort/i);
});
