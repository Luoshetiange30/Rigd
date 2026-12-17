import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HybridRetriever, KnowledgeStore } from "@rigd/knowledge-rag";
import { ToolPipeline } from "@rigd/smart-loop";
import { createDevWorkflow, NodeSqliteCheckpointer, WorktreeManager, type WorktreeLease } from "./index.js";

export async function demo(log: (message: string) => void = console.log) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "rigd-workflow-"));
  const repoRoot = join(dir, "main");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const db = join(dir, "workflow.sqlite");
  const leases = new Map<string, WorktreeLease>();
  const roots = { repoRoot, worktreeRoot: join(dir, "trees") };
  try {
    git("init", "-q", repoRoot);
    writeFileSync(join(repoRoot, "guide.md"), "# Widget\nWidget output must be stable.\n");
    git("-C", repoRoot, "add", ".");
    git("-C", repoRoot, "-c", "user.name=Demo", "-c", "user.email=demo@example.invalid", "commit", "-qm", "seed");
    using store = new KnowledgeStore(join(dir, "index.sqlite"));
    await store.indexDirectory(repoRoot);
    const retriever = new HybridRetriever(store);
    const workflow = (checkpointer: NodeSqliteCheckpointer, threadId = "widget") => createDevWorkflow({
      threadId, checkpointer, retriever,
      worktree: { ...roots, slug: "widget", branchName: "feature/widget" },
      specExecutor(s) {
        assert.match(s.retrievedContext, /Widget output/);
        return { goal: s.reviewFeedback.at(-1) ?? s.task, scope: ["Widget"], plan: ["Edit guide"],
          acceptanceCriteria: ["Stable output"], risks: [] };
      },
      async devExecutor(s, signal, pipeline) {
        const lease = s.worktree!;
        leases.set(lease.path, lease);
        assert(pipeline instanceof ToolPipeline);
        const [hit, version, outside] = await pipeline.run([
          { id: "search", name: "search_knowledge", args: { query: "Widget" } },
          { id: "node", name: "run_command", args: { command: "node", args: ["--version"] } },
          { id: "escape", name: "run_command", args: { command: "node", args: ["--version"], cwd: repoRoot } }
        ], signal);
        assert(hit.ok && hit.content[0].text.includes(s.citations[0]));
        assert(version.ok, JSON.stringify(version));
        assert(!outside.ok);
        const ready = s.attempt > 0 || s.reviewCycle > 1;
        writeFileSync(join(lease.path, "guide.md"), s.spec!.goal + (ready ? " stable\n" : " draft\n"));
        return "Updated widget documentation";
      },
      qaExecutor(s) {
        const passed = readFileSync(join(s.worktree!.path, "guide.md"), "utf8").includes("stable");
        log(`Cycle ${s.reviewCycle}, QA attempt ${s.attempt + 1} ${passed ? "passed" : "failed"}`);
        return { passed, checks: ["Guide content"], summary: passed ? "Stable" : "Draft",
          failureDetails: passed ? [] : ["Missing stable output"] };
      }
    });

    {
      using first = new NodeSqliteCheckpointer(db);
      const { review } = await workflow(first).start("Widget");
      assert.equal(review?.attempt, 2);
      assert.match(review.diffSummary, /guide.md/);
      assert.match(review.citations[0], /source: guide.md#L/);
    }
    log("Suspended at review. Reopening SQLite with a new graph.");
    using second = new NodeSqliteCheckpointer(db);
    const flow = workflow(second);
    const revised = await flow.resume({ approved: false, feedback: "Document widget stability" });
    assert.equal(revised.review?.spec?.goal, "Document widget stability");
    assert.equal(revised.review.attempt, 1);
    const { state } = await flow.resume({ approved: true });
    assert.equal(state.status, "approved");
    assert.match(state.prSummary!, /source: guide.md#L/);
    log(state.prSummary!);
    const history = [];
    for await (const tuple of flow.history()) history.push(tuple);
    const earlier = history.find(t => t.checkpoint.channel_values.spec && !t.checkpoint.channel_values.worktree)!;
    const fork = await flow.forkFromCheckpoint(earlier.checkpoint.id, { spec: { ...state.spec!, goal: "Alternate widget" } });
    assert.equal(fork.review?.spec?.goal, "Alternate widget");
    assert.notEqual(fork.state.worktree?.path, state.worktree?.path);
    assert.equal(fork.state.reviewCycle, 1);
    assert.deepEqual(fork.state.reviewFeedback, []);
    assert.equal((await workflow(second, fork.forkThreadId).resume({ approved: false, action: "abort" })).state.status, "rejected");
    assert.equal(git("-C", repoRoot, "status", "--porcelain"), "");
    log("Fork reviewed and aborted. Main checkout clean.");
  } finally {
    try {
      for (const lease of leases.values()) await new WorktreeManager(roots).remove(lease, { force: true, deleteBranch: true });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (import.meta.main) await demo();
