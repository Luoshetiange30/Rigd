import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { emptyCheckpoint, ERROR } from "@langchain/langgraph-checkpoint";
import { NodeSqliteCheckpointer } from "../src/index.js";

async function collect<T>(items: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

const config = { configurable: { thread_id: "t" } };
const meta = { source: "loop" as const, step: 1, parents: {} };

test("durable typed checkpoints, ordered writes, filters, namespaces and deletion", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rigd-saver-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state.sqlite");
  using first = new NodeSqliteCheckpointer(path);
  const cp = emptyCheckpoint();
  const a = await first.put(config, cp, meta);
  const b = await first.put(a, emptyCheckpoint(), { ...meta, step: 2 });
  await first.putWrites(b, [["value", new Uint8Array([1, 2])]], "a", "2");
  await first.putWrites(b, [["value", "ignored"]], "a", "2");
  await first.putWrites(b, [[ERROR, "old"]], "b", "1");
  await first.putWrites(b, [[ERROR, "new"]], "b", "1");
  first.close();
  first.close();
  await assert.rejects(first.getTuple(config), /closed/);
  await assert.rejects(first.deleteThread("t"), /closed/);
  await assert.rejects(collect(first.list(config)), /closed/);

  using saver = new NodeSqliteCheckpointer(path);
  const latest = await saver.getTuple(config);
  assert.deepEqual(latest?.parentConfig, a);
  assert.deepEqual(latest?.pendingWrites, [["b", ERROR, "new"], ["a", "value", new Uint8Array([1, 2])]]);
  assert.deepEqual(await saver.get(a), cp);
  assert.deepEqual((await collect(saver.list(config))).map(t => t.config), [b, a]);
  assert.deepEqual(await collect(saver.list(config, { limit: 1 })), [latest]);
  assert.deepEqual(await collect(saver.list(config, { limit: 0 })), []);
  assert.deepEqual((await collect(saver.list(config, { before: b })))[0].config, a);
  assert.deepEqual((await collect(saver.list(config, { filter: { step: 1 }, limit: 1 })))[0].metadata, meta);
  await saver.put({ configurable: { thread_id: "t", checkpoint_ns: "sub" } }, cp, meta);
  const other = await saver.put({ configurable: { thread_id: "other" } }, cp, meta);
  assert.equal((await collect(saver.list(config))).length, 3);

  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TRIGGER fail BEFORE INSERT ON checkpoint_writes
      WHEN NEW.idx=1 BEGIN SELECT RAISE(ABORT, 'rollback'); END`);
    await assert.rejects(saver.putWrites(a, [["x", 1], ["y", 2]], "bad"), /rollback/);
    assert.deepEqual((await saver.getTuple(a))?.pendingWrites, []);
    await saver.deleteThread("t");
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoint_writes").get()?.n, 0);
    assert.deepEqual(await collect(saver.list(config)), []);
    assert.deepEqual(await saver.get(other), cp);
  } finally { db.close(); }
});

test("null and omitted namespace select the root even with a newer child", async () => {
  using saver = new NodeSqliteCheckpointer(":memory:");
  const named = (checkpoint_ns: unknown) => ({ configurable: { thread_id: "t", checkpoint_ns } });
  const root = await saver.put(named(null), emptyCheckpoint(), meta);
  const child = await saver.put(named("child"), emptyCheckpoint(), meta);
  assert.equal(root.configurable?.checkpoint_ns, "");
  for (const ns of [null, undefined, ""]) assert.deepEqual((await saver.getTuple(named(ns)))?.config, root);
  assert.deepEqual((await saver.getTuple(named("child")))?.config, child);
  assert.equal((await collect(saver.list(named(null)))).length, 1);
  for (const ns of [0, true, {}]) {
    await assert.rejects(saver.getTuple(named(ns)), /checkpoint_ns/);
    await assert.rejects(saver.put(named(ns), emptyCheckpoint(), meta), /checkpoint_ns/);
    await assert.rejects(collect(saver.list(named(ns))), /checkpoint_ns/);
  }
});
