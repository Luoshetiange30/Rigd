import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export interface WorktreeOptions {
  repoRoot: string;
  worktreeRoot: string;
  branchName: string;
  slug: string;
  baseRef?: string;
  signal?: AbortSignal;
}
export type WorktreeLease = Readonly<{
  path: string;
  branch: string;
  headSha: string;
  leaseId: string;
  repoRoot: string;
  worktreeRoot: string;
}>;

function validate(branch: string, slug: string) {
  if (!/^[a-zA-Z0-9._-]+$/.test(slug) || slug.endsWith(".") ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(slug)) throw new Error("Invalid worktree slug");
  if (!branch || branch.startsWith("-") || branch === "@" || branch === "HEAD" ||
      branch.includes("..") || branch.includes("@{") || /[\s\p{Cc}~^:?*\[\\]/u.test(branch) ||
      branch.split("/").some(part => !part || part.startsWith(".") || /(?:\.lock|\.)$/i.test(part))) {
    throw new Error("Invalid branch name");
  }
}

type Roots = Pick<WorktreeOptions, "repoRoot" | "worktreeRoot">;

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory() || relative(path, realpathSync.native(path))) {
    throw new Error("Unsafe worktree directory or redirected ancestor");
  }
  return stat.dev + ":" + stat.ino;
}

// Pin existing ancestors before creating each missing component. Recheck the
// entire chain immediately before Git or a marker write can mutate the tree.
class DirectoryPins {
  private readonly ids = new Map<string, string>();

  pin(path: string, create = false) {
    const parent = dirname(path);
    if (parent !== path) this.pin(parent, create);
    if (create && !lstatSync(path, { throwIfNoEntry: false })) {
      this.verify();
      mkdirSync(path);
    }
    const id = identity(path);
    if (this.ids.has(path) && this.ids.get(path) !== id) throw new Error("Unsafe directory replacement");
    this.ids.set(path, id);
  }

  verify() {
    for (const [path, id] of this.ids) {
      if (identity(path) !== id) throw new Error("Unsafe directory replacement");
    }
  }
}

function canonical(roots: Roots): Roots {
  return { repoRoot: realpathSync.native(roots.repoRoot), worktreeRoot: resolve(roots.worktreeRoot) };
}

function marker(lease: WorktreeLease) {
  return join(lease.worktreeRoot, ".rigd-" + basename(lease.path) + ".json");
}

function ownership({ repoRoot, worktreeRoot, path, branch, headSha, leaseId }: WorktreeLease) {
  return JSON.stringify([repoRoot, worktreeRoot, path, branch, headSha, leaseId,
    identity(repoRoot), identity(worktreeRoot), identity(path)]);
}

export class WorktreeManager {
  private roots?: Roots;
  private readonly timeout: number;
  private readonly pins = new DirectoryPins();

  constructor(rootsOrTimeout?: Roots | number, timeout = 30_000) {
    if (typeof rootsOrTimeout === "number") timeout = rootsOrTimeout;
    else if (rootsOrTimeout) this.roots = canonical(rootsOrTimeout);
    this.timeout = timeout;
    if (!Number.isSafeInteger(timeout) || timeout < 1) throw new Error("Invalid timeout");
  }

  private async git(cwd: string, signal: AbortSignal | undefined, ...args: string[]) {
    signal?.throwIfAborted();
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)$/i.test(key)) delete env[key];
    }
    return (await run("git", args, { cwd, shell: false, signal, timeout: this.timeout, env })).stdout;
  }

  async create({ repoRoot, worktreeRoot, branchName, slug, baseRef = "HEAD", signal }: WorktreeOptions) {
    validate(branchName, slug);
    if (!baseRef || /^-|[\s\0]/.test(baseRef)) throw new Error("Invalid base ref");
    signal?.throwIfAborted();
    const requested = canonical({ repoRoot, worktreeRoot });
    this.roots ??= requested;
    ({ repoRoot, worktreeRoot } = this.roots);
    if (requested.repoRoot !== repoRoot || requested.worktreeRoot !== worktreeRoot) {
      throw new Error("Unsafe worktree roots");
    }
    this.pins.pin(repoRoot);
    this.pins.pin(worktreeRoot, true);
    const path = join(worktreeRoot, slug);
    if (dirname(path) !== worktreeRoot || !relative(repoRoot, path)) throw new Error("Unsafe target");
    const lease = { repoRoot, worktreeRoot, path, branch: branchName, headSha: "", leaseId: randomUUID() };
    if (lstatSync(path, { throwIfNoEntry: false }) || lstatSync(marker(lease), { throwIfNoEntry: false })) {
      throw new Error("Worktree target already exists");
    }
    this.pins.verify();
    await this.git(repoRoot, signal, "worktree", "add", "-b", branchName, path, baseRef);
    this.pins.verify();
    const id = identity(path);
    lease.headSha = (await this.git(path, signal, "rev-parse", "HEAD")).trim();
    this.pins.verify();
    if (identity(path) !== id) throw new Error("Unsafe checkout replacement");
    writeFileSync(marker(lease), ownership(lease), { flag: "wx", mode: 0o600 });
    return Object.freeze(lease);
  }

  private checkOwnership(lease: WorktreeLease) {
    const { path, branch, repoRoot, worktreeRoot } = lease;
    validate(branch, basename(path));
    if (!this.roots || repoRoot !== this.roots.repoRoot || worktreeRoot !== this.roots.worktreeRoot ||
        dirname(path) !== worktreeRoot || path !== resolve(path) || !relative(repoRoot, path)) {
      throw new Error("Unsafe worktree path or untrusted roots");
    }
    this.pins.pin(repoRoot);
    this.pins.pin(worktreeRoot);
    const file = marker(lease);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
        readFileSync(file, "utf8") !== ownership(lease)) throw new Error("Unsafe or unowned worktree");
  }

  async verify(lease: WorktreeLease, signal?: AbortSignal) {
    this.checkOwnership(lease);
    const { repoRoot, branch, path } = lease;
    const records = (await this.git(repoRoot, signal, "worktree", "list", "--porcelain", "-z")).split("\0\0");
    // Git always lists the primary checkout first. Never accept it as a lease.
    if (!records.slice(1).some(record => {
      const [location, , ref] = record.split("\0");
      return ref === "branch refs/heads/" + branch && !relative(path, location.slice("worktree ".length));
    })) throw new Error("Expected a linked worktree on the leased branch");
    this.checkOwnership(lease);
  }

  async diffSummary(lease: WorktreeLease, signal?: AbortSignal) {
    await this.verify(lease, signal);
    const git = (...args: string[]) => this.git(lease.path, signal, ...args);
    const statusPorcelain = await git("status", "--porcelain=v1", "--untracked-files=all");
    const diffStat = await git("diff", "--stat", lease.headSha, "--");
    // Include committed changes since the lease was created. Disable rename
    // folding so both endpoints are present even after a commit.
    const tracked = await git("diff", "--no-renames", "--name-only", "-z", lease.headSha, "--");
    const changed = new Set(tracked.split("\0").filter(Boolean));
    const status = await git("status", "--porcelain=v1", "-z", "--untracked-files=all");
    const records = status.split("\0");
    for (let i = 0; i < records.length - 1; i++) {
      const record = records[i];
      changed.add(record.slice(3));
      // In -z mode the destination comes first, then the unprefixed source.
      if (/[RC]/.test(record.slice(0, 2))) changed.add(records[++i]);
    }
    return { statusPorcelain, diffStat, changedFiles: [...changed] };
  }

  async remove(lease: WorktreeLease, options: { force?: boolean; deleteBranch?: boolean; signal?: AbortSignal } = {}) {
    const { force, deleteBranch, signal } = options;
    if ([force, deleteBranch].some(flag => flag !== undefined && typeof flag !== "boolean")) {
      throw new TypeError("force and deleteBranch must be booleans");
    }
    lease = Object.freeze({ ...lease });
    await this.verify(lease, signal);
    this.checkOwnership(lease);
    await this.git(lease.repoRoot, signal, "worktree", "remove", ...(force === true ? ["--force"] : []), lease.path);
    this.pins.verify();
    unlinkSync(marker(lease));
    if (deleteBranch === true) await this.git(lease.repoRoot, signal, "branch", "-D", lease.branch);
  }
}
