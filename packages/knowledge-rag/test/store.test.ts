import assert from "node:assert/strict";
import test from "node:test";
import { symlinkSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KnowledgeStore, LocalDeterministicEmbedder, OpenAiCompatibleEmbedder } from "../src/index.js";
import { fixture } from "./helpers.js";

test("content diff, deletion, durability, FTS integrity and rebuild", async t => {
  const { store, root, db, write } = fixture(t);
  const file = write("a.md", "# old\n## gone");
  write("b.ts", "export function fooBar() {}");
  assert.equal((await store.indexDirectory(root)).indexedFiles, 2);
  assert.deepEqual(await store.indexDirectory(root), { indexedFiles: 0, skipped: 2, deleted: 0, embeddedChunks: 0 });
  write("a.md", "# new");
  assert.equal((await store.indexDirectory(root)).indexedFiles, 1);
  assert.equal(store.bm25("old gone", 5).length, 0);
  unlinkSync(file);
  assert.equal((await store.indexDirectory(root)).deleted, 1);
  store.close();
  store.close();
  using check = new DatabaseSync(db);
  for (const table of ["files", "chunks", "chunks_fts"]) {
    assert.equal(check.prepare("SELECT count(*) n FROM " + table).get()?.n, 1);
  }
  using reopened = new KnowledgeStore(db);
  assert.equal(reopened.bm25("bar", 5)[0].symbol, "fooBar");
  const embedder = new LocalDeterministicEmbedder(32);
  assert.throws(() => new KnowledgeStore(db, { embedder }), /mismatch/);
  assert.throws(() => new KnowledgeStore(db, { embedder: { ...embedder, name: "other", dimensions: 512,
    embed: async () => [] } }), /mismatch/);
  using rebuilt = new KnowledgeStore(db, { embedder, rebuild: true });
  assert.equal(rebuilt.bm25("bar", 5).length, 0);
  assert.throws(() => reopened.bm25("bar", 5), /mismatch/);
});

test("junctions, secrets, binary and oversized input stay outside the index", async t => {
  const { store, root, write } = fixture(t);
  const outside = dirname(write("../external/private.md", "secret"));
  symlinkSync(outside, join(root, "linked"), "junction");
  for (const path of [".env.md", ".env", "a.key", "b.pem", ".git/a.ts", "dist/a.md", ".dougong/a.md",
    "node_modules/a.ts", ".rigd/a.md"]) write(path, "secret");
  write("huge.md", "x".repeat(100));
  write("binary.ts", "secret\0");
  write("invalid.ts", Buffer.from([255, 254]));
  write("safe.md", "# 知识检索 foo_bar");
  assert.equal((await store.indexDirectory(root, { maxFileBytes: 50 })).indexedFiles, 1);
  assert.equal(store.bm25("secret", 5).length, 0);
  for (const q of ["检索", "fooBar", "bar"]) assert.equal(store.bm25(q, 5)[0].filePath, "safe.md");
  for (const q of ["src/plugin.ts:228", '"ok":false', "AND/OR/NOT", "C++", "(a+b)", '"*:^', "NEAR(a b)"])
    assert.doesNotThrow(() => store.bm25(q, 5));
});

test("failed SQL write and aborted embedding leave previous snapshot intact", async t => {
  const controller = new AbortController();
  let abort = false;
  const { store, root, db, write } = fixture(t, { embedder: { name: "test", dimensions: 1, async embed(input) {
    if (abort) controller.abort();
    return input.map(() => Float32Array.of(1));
  } } });
  write("a.md", "before");
  await store.indexDirectory(root);
  write("a.md", "after");
  write("z.md", "broken");
  using check = new DatabaseSync(db);
  check.exec("CREATE TRIGGER fail BEFORE INSERT ON files WHEN new.file_path='z.md' BEGIN SELECT RAISE(ABORT,'failed'); END");
  await assert.rejects(store.indexDirectory(root), /failed/);
  abort = true;
  await assert.rejects(store.indexDirectory(root, { signal: controller.signal }), /abort/i);
  assert.equal(store.bm25("before", 5).length, 1);
  assert.equal(store.bm25("after", 5).length, 0);
});

test("direct vector keeps its snapshot when a second connection rebuilds between ranking and lookup", async t => {
  const { store, db, root, write } = fixture(t);
  write("a.md", "alpha");
  write("b.md", "beta");
  await store.indexDirectory(root);
  const [query] = await store.embedder.embed(["alpha"]);
  const expected = store.vector(query, 2);
  assert.equal(expected.length, 2);
  const reader = store["db"];
  const prepare = reader.prepare.bind(reader);
  let rebuilt = false;
  t.mock.method(reader, "prepare", (sql: string) => {
    if (!rebuilt && sql.includes("WHERE c.chunk_id=?")) {
      using writer = new KnowledgeStore(db, { rebuild: true });
      rebuilt = true;
    }
    return prepare(sql);
  });
  assert.deepEqual(store.vector(query, 2), expected);
  assert(rebuilt);
  assert.deepEqual(store.vector(query, 2), []);
});

test("HTTP space identity distinguishes deployments and revisions but excludes secrets", t => {
  const provider = (baseUrl: string, revision = "r1") => new OpenAiCompatibleEmbedder({
    model: "shared", dimensions: 32, apiKey: "private-key", baseUrl, revision
  });
  const first = provider("https://EXAMPLE.invalid:443/a/v1/?token=private-query");
  const { store, db } = fixture(t, { embedder: first });
  store.close();
  assert.doesNotMatch(first.name, /private/);
  const same = provider("https://example.invalid/a");
  assert.equal(same.name, first.name);
  using reopened = new KnowledgeStore(db, { embedder: same });
  const other = provider("https://example.invalid/b");
  for (const embedder of [other, provider("https://second.invalid/a"), provider("https://example.invalid/a", "r2")]) {
    assert.throws(() => new KnowledgeStore(db, { embedder }), /mismatch/);
  }
  using rebuilt = new KnowledgeStore(db, { embedder: other, rebuild: true });
  assert.throws(() => reopened.bm25("x", 1), /mismatch/);
});

test("bad options cannot bypass validation on unchanged and deletion-only scans", async t => {
  const { store, root, write } = fixture(t);
  const file = write("a.md", "preserved");
  await store.indexDirectory(root);
  for (const deleted of [false, true]) {
    if (deleted) unlinkSync(file);
    for (const options of [{ maxChunkChars: 0 }, { overlapLines: -1 }, { overlapLines: 1.5 }, { maxFileBytes: 0 }]) {
      await assert.rejects(store.indexDirectory(root, options), RangeError);
      assert.equal(store.bm25("preserved", 1).length, 1);
    }
  }
  assert.equal((await store.indexDirectory(root)).deleted, 1);
});

test("timer cancellation interrupts local embedding and preserves the last committed snapshot", async t => {
  const { store, root, write } = fixture(t);
  write("a.md", "before");
  await store.indexDirectory(root);
  for (let i = 0; i < 48; i++) write(i + ".md", "after ".repeat(400));
  write("a.md", "after");
  await assert.rejects(store.indexDirectory(root, { signal: AbortSignal.timeout(1) }), { name: "TimeoutError" });
  assert.equal(store.bm25("before", 1).length, 1);
  assert.deepEqual(store.bm25("after", 1), []);
});
