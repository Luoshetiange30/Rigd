import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HybridRetriever, KnowledgeStore } from "@rigd/knowledge-rag";
import { WorktreeManager } from "../src/index.js";
import { demo } from "../src/demo.js";
import { createDevWorkflow, NodeSqliteCheckpointer, type DevWorkflowOptions } from "../src/index.js";

function workflow(checkpointer: NodeSqliteCheckpointer, overrides: Partial<DevWorkflowOptions> = {}) {
  return createDevWorkflow({
    checkpointer, threadId: "review",
    specExecutor: s => ({ goal: s.reviewFeedback.at(-1) ?? s.task, scope: [], plan: [], risks: [], acceptanceCriteria: [] }),
    devExecutor: s => "Implement " + s.spec?.goal,
    qaExecutor: s => ({ passed: s.attempt > 0, checks: ["test"], summary: "QA", failureDetails: [] }),
    ...overrides
  });
}

test("real RAG, scoped smart-loop tools, SQLite restart at interrupt, revision, approval and fork", async () => {
  const messages: string[] = [];
  await demo(message => messages.push(message));
  assert.deepEqual(messages.slice(0, 2), ["Cycle 1, QA attempt 1 failed", "Cycle 1, QA attempt 2 passed"]);
  assert(messages.some(m => m.includes("## Sources") && m.includes("Document widget stability")));
});

test("QA retries and approval survive throwing trace observers", async () => {
  using saver = new NodeSqliteCheckpointer(":memory:");
  const events = new Set<string>();
  const flow = workflow(saver, { onTrace(e) {
    events.add(e.type);
    throw new Error("broken observer");
  } });
  const { state, review } = await flow.start("task");
  assert.equal(state.status, "awaiting_review");
  assert.deepEqual(state.nodeHistory, ["retrieve", "spec", "provision", "dev", "qa", "dev", "qa"]);
  assert.equal(review?.escalation, null);
  assert.equal(review?.attempt, 2);
  const done = await flow.resume({ approved: true, reviewer: "human" });
  assert.equal(done.state.status, "approved");
  assert.equal(done.review, undefined);
  assert.match(done.state.prSummary!, /Implement task/);
  assert.deepEqual(events, new Set(["graph/node_start", "graph/node_end", "graph/route", "graph/interrupt", "graph/resume"]));
  await assert.rejects(flow.resume({ approved: true }), /not awaiting/);
  await assert.rejects(flow.start("again"), /already exists/);
});

test("exhaustion escalates, rejection resets attempts, review cap stops revisions", async () => {
  using saver = new NodeSqliteCheckpointer(":memory:");
  const flow = workflow(saver, { qaExecutor: () => ({ passed: false, checks: [], failureDetails: ["error"], summary: "broken" }) });
  const initial = await flow.start("task", { maxReviewCycles: 2 });
  assert.equal(initial.review?.attempt, 3);
  assert.equal(initial.review?.escalation, "max_retries_exceeded");
  const next = await flow.resume({ approved: false, action: "revise", feedback: "simplify" });
  assert.equal(next.review?.reviewCycle, 2);
  assert.equal(next.review?.attempt, 3);
  assert.equal(next.review?.spec?.goal, "simplify");
  const end = await flow.resume({ approved: false, feedback: "still broken" });
  assert.equal(end.state.status, "rejected");
  assert.equal(end.state.prSummary, null);
  assert.deepEqual(end.state.reviewFeedback, ["simplify", "still broken"]);
  assert.equal(end.review, undefined);
});

test("invalid limits and malformed decisions fail closed without consuming interrupt", async () => {
  using saver = new NodeSqliteCheckpointer(":memory:");
  const flow = workflow(saver);
  for (const maxRetries of [-1, 6, 1.5, NaN]) await assert.rejects(flow.start("x", { maxRetries }), RangeError);
  for (const maxReviewCycles of [0, 6, Infinity]) await assert.rejects(flow.start("x", { maxReviewCycles }), RangeError);
  const { review } = await flow.start("x", { maxRetries: 0 });
  assert.equal(review?.attempt, 1);
  for (const value of [1, null, {}, [], { approved: "true" }, { approved: true, action: "abort" },
    { approved: false, action: "other" }, { approved: true, reviewer: 1 }, { approved: true, feedback: {} },
    { approved: true, extra: true }, Object.create({ approved: true })]) {
    await assert.rejects(flow.resume(value), /Invalid review/);
  }
  assert.deepEqual((await flow.current()).review, review);
  assert.equal((await flow.resume({ approved: false, action: "abort" })).state.status, "rejected");
});

function temp(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "rigd-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test("provision is durable before first dev, retry reuses dirty checkout after restart", async t => {
  const dir = temp(t);
  const repoRoot = join(dir, "main");
  execFileSync("git", ["init", "-q", repoRoot]);
  execFileSync("git", ["-C", repoRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--allow-empty", "-qm", "seed"]);
  const worktree = { repoRoot, worktreeRoot: join(dir, "trees"), slug: "retry", branchName: "topic/retry" };
  const path = join(dir, "state.sqlite");
  using initial = new NodeSqliteCheckpointer(path);
  const flow = workflow(initial, { worktree, async devExecutor(s) {
    using reader = new NodeSqliteCheckpointer(path);
    const saved = await reader.get({ configurable: { thread_id: "review" } });
    assert.deepEqual(saved?.channel_values.worktree, s.worktree);
    writeFileSync(join(s.worktree!.path, "partial.txt"), "keep me");
    throw new Error("development failed");
  } });
  await assert.rejects(flow.start("task"), /development failed/);
  initial.close();
  using reopened = new NodeSqliteCheckpointer(path);
  const recovered = workflow(reopened, { worktree, devExecutor(s) {
    assert.equal(readFileSync(join(s.worktree!.path, "partial.txt"), "utf8"), "keep me");
    return "Recovered";
  } });
  const lease = (await recovered.current()).state.worktree!;
  assert(lease);
  const output = await recovered.retry();
  assert.deepEqual(output.state.worktree, lease);
  assert.match(output.review!.diffSummary, /partial.txt/);
  assert.equal(output.state.nodeHistory.filter(x => x === "provision").length, 1);
  await assert.rejects(recovered.retry(), /No pending/);
  await new WorktreeManager(worktree).remove(lease, { force: true, deleteBranch: true });
});

test("cancelled, failed, paused and completed forks never write to source checkpoints or pending writes", async t => {
  const file = join(temp(t), "history.sqlite");
  using saver = new NodeSqliteCheckpointer(file);
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = () => ["checkpoints", "checkpoint_writes"].map(table =>
    db.prepare("SELECT * FROM " + table + " WHERE thread_id='review' ORDER BY rowid").all());
  try {
    const flow = workflow(saver);
    const paused = await flow.start("source");
    const latest = async () => (await saver.getTuple({ configurable: { thread_id: "review" } }))!;
    const original = await latest();
    assert(original.pendingWrites?.length);
    const before = rows();
    const id = original.checkpoint.id;
    await assert.rejects(flow.forkFromCheckpoint(id, {}, AbortSignal.abort()), /abort/i);
    assert.deepEqual(rows(), before);
    assert.equal(db.prepare("SELECT count(*) AS n FROM checkpoints WHERE thread_id!='review'").get()?.n, 0);
    await assert.rejects(flow.forkFromCheckpoint(id, {}, undefined, "review"), /already exists/);
    const failing = workflow(saver, { devExecutor() { throw new Error("fork failed"); } });
    await assert.rejects(failing.forkFromCheckpoint(id, {}), /fork failed/);
    assert.deepEqual(rows(), before);
    const fork = await flow.forkFromCheckpoint(id, {}, undefined, "isolated");
    assert.equal(fork.forkThreadId, "isolated");
    assert.equal(fork.review?.kind, "human_review");
    assert.deepEqual(rows(), before);
    assert.deepEqual(await latest(), original);
    assert.deepEqual((await flow.current()).review, paused.review);
    assert.equal((await flow.resume({ approved: true })).state.status, "approved");
    const completed = await latest();
    const after = rows();
    const second = await flow.forkFromCheckpoint(completed.checkpoint.id, {});
    assert(second.review);
    assert.deepEqual(rows(), after);
    assert.deepEqual(await latest(), completed);
    assert.equal((await flow.current()).state.status, "approved");
  } finally { db.close(); }
});

test("changing task retrieves new evidence before regenerating the spec", async t => {
  const dir = temp(t);
  writeFileSync(join(dir, "first.md"), "aardvark");
  writeFileSync(join(dir, "second.md"), "zeppelin");
  using store = new KnowledgeStore(":memory:");
  await store.indexDirectory(dir);
  class SingleHitRetriever extends HybridRetriever {
    override search(query: string, options?: Parameters<HybridRetriever["search"]>[1]) {
      return super.search(query, { ...options, topK: 1 });
    }
  }
  using saver = new NodeSqliteCheckpointer(":memory:");
  const retriever = new SingleHitRetriever(store);
  const flow = workflow(saver, { retriever, specExecutor(s) {
    assert(s.retrievedContext.includes(s.task));
    return { goal: s.task, scope: [], plan: [], risks: [], acceptanceCriteria: [] };
  } });
  assert.match((await flow.start("aardvark")).review!.citations[0], /first.md/);
  const tuple = await saver.getTuple({ configurable: { thread_id: "review" } });
  const fork = await flow.forkFromCheckpoint(tuple!.checkpoint.id, { task: "zeppelin" });
  assert.equal(fork.review?.spec?.goal, "zeppelin");
  assert.match(fork.review!.citations[0], /second.md/);
  assert.doesNotMatch(fork.state.retrievedContext, /aardvark/);
  const target = workflow(saver, { threadId: fork.forkThreadId, retriever });
  const summary = (await target.resume({ approved: true })).state.prSummary!;
  assert.match(summary, /second.md/);
  assert.doesNotMatch(summary, /first.md/);
});

test("each review traces one logical start, interrupt, resume, end and route across graph instances", async () => {
  using saver = new NodeSqliteCheckpointer(":memory:");
  const events: string[] = [];
  const open = () => workflow(saver, { onTrace(e) {
    if (e.node === "review_gate") events.push(e.type);
  } });
  await open().start("task");
  assert.deepEqual(events, ["graph/node_start", "graph/interrupt"]);
  await open().resume({ approved: false, feedback: "revise" });
  await open().resume({ approved: true });
  const cycle = ["graph/node_start", "graph/interrupt", "graph/resume", "graph/node_end", "graph/route"];
  assert.deepEqual(events, [...cycle, ...cycle]);
});
