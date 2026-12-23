import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "../src/index.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "rigd-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoRoot = join(dir, "repo");
  const worktreeRoot = join(dir, "trees");
  const options = { repoRoot, worktreeRoot, slug: "feature", branchName: "topic/feature" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
  mkdirSync(repoRoot);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repoRoot, "file.txt"), "one\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  const manager = new WorktreeManager();
  return { dir, repoRoot, worktreeRoot, options, git, manager };
}

test("rejects invalid refs, traversal, cancellation and redirected roots before creation", async t => {
  const { dir, repoRoot, worktreeRoot, options, git, manager } = fixture(t);
  for (const branchName of ["", "-b", "a..b", "@{x", "a b", "a\0b", "a.lock", "a//b", "x/.hidden", "a~b"]) {
    await assert.rejects(manager.create({ ...options, branchName }), /Invalid branch/);
  }
  for (const slug of ["", ".", "..", "../out", "..\\out", "a/b", "c:"]) {
    await assert.rejects(manager.create({ ...options, slug }), /Invalid worktree slug/);
  }
  await assert.rejects(manager.create({ ...options, signal: AbortSignal.abort() }), /abort/i);
  mkdirSync(worktreeRoot);
  symlinkSync(repoRoot, join(worktreeRoot, "link"), "junction");
  await assert.rejects(manager.create({ ...options, slug: "link" }), /already exists/);
  for (const redirected of [join(worktreeRoot, "link"), join(worktreeRoot, "link", "nested")]) {
    const unsafe = { ...options, worktreeRoot: redirected };
    await assert.rejects(new WorktreeManager(unsafe).create(unsafe), /Unsafe/);
    assert(!existsSync(join(repoRoot, "nested")));
    assert.equal(git("branch", "--list", options.branchName), "");
  }
  renameSync(worktreeRoot, join(dir, "previous"));
  mkdirSync(worktreeRoot);
  await assert.rejects(manager.create(options), /replacement/);
  assert.equal(git("branch", "--list", options.branchName), "");
});

test("linked checkout lifecycle, dirty diff and strict cleanup flags", async t => {
  const { repoRoot, worktreeRoot, dir, options, git, manager } = fixture(t);
  const lease = await manager.create(options);
  symlinkSync(repoRoot, join(worktreeRoot, "link"), "junction");
  assert(Object.isFrozen(lease));
  assert.equal(lease.headSha, git("rev-parse", "HEAD").trim());
  writeFileSync(join(lease.path, "file.txt"), "changed\n");
  writeFileSync(join(lease.path, "new file"), "added");
  const diff = await manager.diffSummary(lease);
  assert.deepEqual(diff.changedFiles, ["file.txt", "new file"]);
  assert.match(diff.diffStat, /file.txt/);
  assert.match(diff.statusPorcelain, /new file/);
  await assert.rejects(manager.remove({ ...lease, path: repoRoot }, { force: true }), /Unsafe/);
  await assert.rejects(manager.remove({ ...lease, path: join(worktreeRoot, "link") }), /Unsafe/);
  await assert.rejects(manager.remove({ ...lease, path: repoRoot, branch: "main", worktreeRoot: dir }));
  for (const key of ["force", "deleteBranch"]) {
    await assert.rejects(manager.remove(lease, { force: true, [key]: "false" }), TypeError);
    assert(existsSync(lease.path));
  }
  await new WorktreeManager(options).remove(lease, { force: true, deleteBranch: true });
  assert(!existsSync(lease.path));
  assert.equal(git("branch", "--list", lease.branch), "");
  assert.equal(git("status", "--porcelain"), "");
});

test("NUL status preserves both rename endpoints and literal package names", async t => {
  const { options, manager } = fixture(t);
  const lease = await manager.create(options);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: lease.path });
  const old = "packages/ui#1/a b.ts", next = "packages/ui#2/a b.ts";
  for (const name of ["ui#1", "ui#2"]) mkdirSync(join(lease.path, "packages", name), { recursive: true });
  // Both paths are new relative to the lease, so the diff alone omits the source.
  writeFileSync(join(lease.path, old), "test");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "-qm", "add source");
  git("mv", old, next);
  assert.deepEqual((await manager.diffSummary(lease)).changedFiles.sort(), [old, next]);
});

test("forged lease cannot authorize cleanup of an independently registered checkout", async t => {
  const { dir, repoRoot, options, git, manager } = fixture(t);
  const lease = await manager.create(options);
  const outside = join(dir, "outside");
  git("worktree", "add", "-qb", "external", outside);
  const forged = { ...lease, path: outside, worktreeRoot: dir, branch: "external" };
  const destructive = { force: true, deleteBranch: true };
  await assert.rejects(manager.remove(forged, destructive), /untrusted/);
  await assert.rejects(new WorktreeManager().remove(forged, destructive), /untrusted/);
  await assert.rejects(new WorktreeManager({ repoRoot, worktreeRoot: dir }).remove(forged, destructive), /unowned/);
  assert(existsSync(outside));
  assert.match(git("branch", "--list", "external"), /external/);
  git("worktree", "remove", outside);
  await assert.rejects(manager.remove({ ...lease, leaseId: "wrong" }, destructive), /unowned/);
  await new WorktreeManager(options).remove(lease, destructive);
  assert(!existsSync(lease.path));
  assert.equal(git("branch", "--list", lease.branch), "");
  assert.equal(git("status", "--porcelain"), "");
});
