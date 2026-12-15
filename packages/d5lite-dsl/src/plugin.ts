import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, constants, lstatSync } from "node:fs";
import { link, open, readdir, rename, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join, resolve } from "node:path";
import { deepFreeze, errorMessage, type RigdPlugin, type ToolExecution } from "@rigd/smart-loop";
import { buildExecutionArgs, type D5LiteCliClient } from "./cli-client.js";
import { pinDirectory, readChecked, removeOwned, verifyIdentity, type DirectoryPin, type FileIdentity } from "./files.js";
import { validateD5Options, argument, canonical, digest, object, privateDir, type JsonObject } from "./internal.js";
import { decodePng, downsampleRgb, encodeRgbPng, readPreview } from "./png.js";

export type D5ApprovalMode = "ask" | "auto-planned";

async function verifiedFile(path: string, pin: DirectoryPin, hash: string, identity?: FileIdentity) {
  pin.verify();
  const result = await readChecked(path, pin.canonical);
  verifyIdentity(path, pin, identity ?? result.identity);
  if (identity && (identity.dev !== result.identity.dev || identity.ino !== result.identity.ino)) {
    throw new Error("File identity changed");
  }
  if (sha(result.bytes) !== hash) throw new Error("File digest collision or tampering");
  return result;
}

async function writePrivate(path: string, data: Buffer, pin: DirectoryPin, signal?: AbortSignal) {
  pin.verify();
  const file = await open(path, exclusive, 0o600);
  let identity: FileIdentity | undefined;
  try {
    try {
      identity = await file.stat({ bigint: true });
      verifyIdentity(path, pin, identity);
      await file.writeFile(data, { signal });
    } finally { await file.close(); }
    verifyIdentity(path, pin, identity);
    return identity;
  } catch (error) {
    if (identity) await removeOwned(path, pin, identity);
    throw error;
  }
}

// Only publication may finish a two-link staging pair. Ordinary reads and
// execution always require a single link, even for a recognizable staging name.
const stagingPrefix = (path: string) => "." + basename(path) + ".";
const stagingSuffix = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/;

function isTwin(stat: BigIntStats | undefined, id: FileIdentity) {
  return stat?.isFile() && stat.nlink === 2n && stat.dev === id.dev && stat.ino === id.ino;
}

async function checkStagedBytes(path: string, pin: DirectoryPin, id: FileIdentity, expected: Buffer) {
  pin.verify();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    pin.verify();
    const stat = await file.stat({ bigint: true });
    if (!isTwin(stat, id) || stat.size !== BigInt(expected.length)) throw new Error("Unsafe staging file or size");
    const bytes = Buffer.alloc(expected.length);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error("Short staging file");
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (!isTwin(after, id) || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs ||
      after.ctimeNs !== stat.ctimeNs || !bytes.equals(expected)) throw new Error("Staging file tampering");
  } finally { await file.close(); }
}

async function dropStagingLink(path: string, tmp: string, pin: DirectoryPin, id: FileIdentity, recovery?: Buffer) {
  function verifyPair() {
    pin.verify();
    const staged = lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
    if (!staged) return false; // Another publisher finished. The caller still verifies the destination.
    if (!isTwin(staged, id) || !isTwin(lstatSync(path, { bigint: true }), id)) {
      throw new Error("Unsafe or replaced staging link");
    }
    return true;
  }
  for (let attempt = 0; ; attempt++) {
    if (!verifyPair()) return;
    if (recovery) {
      await checkStagedBytes(path, pin, id, recovery);
      if (!verifyPair()) return;
    }
    try { await unlink(tmp); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (attempt >= 3 || (code !== "EPERM" && code !== "EBUSY")) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}

async function existingPublication(path: string, pin: DirectoryPin, stat: BigIntStats, data: Buffer) {
  if (stat.isFile() && stat.nlink === 2n) {
    const prefix = stagingPrefix(path);
    pin.verify();
    for (const name of await readdir(dirname(path))) {
      if (!name.startsWith(prefix) || !stagingSuffix.test(name.slice(prefix.length))) continue;
      const tmp = join(dirname(path), name);
      pin.verify();
      if (!isTwin(lstatSync(tmp, { bigint: true, throwIfNoEntry: false }), stat)) continue;
      await dropStagingLink(path, tmp, pin, stat, data);
      break;
    }
  }
  verifyIdentity(path, pin, stat);
  return { identity: stat, created: false };
}

// Coalesce identical-path races. Each caller checks the winner against its own
// expected bytes. Only the writer may claim ownership of a published thumbnail.
const publications = new Map<string, Promise<{ identity: FileIdentity; created: boolean }>>();
async function publish(path: string, data: Buffer, pin: DirectoryPin) {
  const pending = publications.get(path);
  const task = pending ?? publishOnce();
  if (!pending) publications.set(path, task);
  try {
    const { identity, created } = await task;
    const owned = !pending && created;
    try {
      const result = await verifiedFile(path, pin, sha(data), identity);
      return { identity: result.identity, created, owned };
    } catch (error) {
      if (owned) await removeOwned(path, pin, identity);
      throw error;
    }
  } finally {
    if (!pending) publications.delete(path);
  }

  async function publishOnce() {
    pin.verify();
    const existing = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (existing) return existingPublication(path, pin, existing, data);
    const tmp = join(dirname(path), stagingPrefix(path) + randomUUID() + ".tmp");
    const identity = await writePrivate(tmp, data, pin);
    try {
      verifyIdentity(tmp, pin, identity);
      // No rename fallback: publication must never replace a competing file.
      await link(tmp, path);
    } catch (error) {
      await removeOwned(tmp, pin, identity);
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw error;
      pin.verify();
      const winner = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!winner) throw error;
      return existingPublication(path, pin, winner, data);
    }
    try { await dropStagingLink(path, tmp, pin, identity); }
    catch (error) {
      // Clean up only an isolated temp file. Leave an intact pair recoverable.
      await removeOwned(tmp, pin, identity);
      throw error;
    }
    return { identity, created: true };
  }
}

interface Plan {
  identity: FileIdentity;
  planDigest: string;
  workflowFile: string;
  fileSha256: string;
  risk: string;
  effectiveRequires: unknown;
  createdAt: number;
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
interface Receipt { identity: FileIdentity; planDigest: string; generation: number; receiptSha256: string; indeterminate: false }
type ReceiptState = Receipt | { indeterminate: true };
const exclusive = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

const text = { type: "string" };
const bool = { type: "boolean" };
const integer = { type: "integer", description: "Positive integer (>= 1)." };
const target = { type: "string", enum: ["all", "su", "su-lite", "lite"] };
const host = { hostId: text, hostPid: integer, timeoutMs: integer };
const workflow = { workflow: { type: "object", additionalProperties: true } };
const execute = "d5_workflow_execute";
const resume = "d5_workflow_resume";

function descriptor(name: string, description: string, properties: JsonObject, required: readonly string[] = []) {
  const executionMode: "write" | "readonly" = name === execute || name === resume ? "write" : "readonly";
  return { name, description, executionMode, isConcurrencySafe: executionMode === "readonly", parameters: { type: "object", properties, required, additionalProperties: false } };
}

export const D5_TOOL_DESCRIPTORS = deepFreeze({
  doctor: descriptor("d5_doctor", "Check adapter readiness. Offline by default (pass {}). " +
    "Set online: true to use target, timeoutMs or either hostId or hostPid.", { online: bool, target, ...host }),
  help: descriptor("d5_help", "Look up public DSL contracts. Choose one mode: search with optional limit, operation, " +
    "workflow with optional topic, or topic alone. Pass {} for general help. Omit dev when searching.",
    { topic: text, workflow: text, operation: text, search: text,
      limit: { ...integer, description: "Positive integer (>= 1). Only valid with search." },
      dev: { ...bool, description: "Allowed in all modes except search." } }),
  validate: descriptor("d5_workflow_validate", "Validate a workflow and return repair diagnostics.", workflow, ["workflow"]),
  plan: descriptor("d5_workflow_plan", "Pin a workflow and return its digest and risk.", workflow, ["workflow"]),
  execute: descriptor(execute, "Execute a pinned plan subject to approval policy.", { planDigest: text, ...host }, ["planDigest"]),
  resume: descriptor(resume, "Resume a verified receipt subject to approval policy.", { receiptPath: text, planDigest: text, ...host },
    ["receiptPath"]),
  preview: descriptor("d5_inspect_preview", "Measure PNG exposure and contrast and create a compact thumbnail.", {
    path: { type: "string", description: "Absolute or workspace path to a rendered PNG preview." },
    maxWidth: { type: "integer", description: "Max thumbnail width in pixels (128-1280, default 768)." },
  }, ["path"]),
});

export function workflowProtocolText(skillDir?: string, approvalMode: D5ApprovalMode = "ask") {
  return "Use native D5 tools first. Check readiness with d5_doctor and consult d5_help before authoring DSL. " +
    "Batch related reads into one inspection workflow and all related edits per phase (e.g. lighting and materials) " +
    "into one composite workflow. Never split a phase into single-operation workflows. " +
    "Run d5_workflow_validate, repair errors, then d5_workflow_plan and d5_workflow_execute with its planDigest. " +
    "Revalidate and replan every patch. Use d5_workflow_resume only with the returned receiptPath. " +
    "Never call ask_user_question before execute or resume for approval. " +
    (approvalMode === "auto-planned"
      ? "Validated and planned workflows run directly end-to-end. Ask only about genuinely ambiguous creative intent. "
      : "readOnly plans run directly. Mutating plans and resumes trigger native approval automatically. ") +
    "Always run d5_inspect_preview first on rendered screenshots for exposure and contrast. For visual checks pass " +
    "only thumbnailPath (default 768px) to read_image, never the raw PNG. Do not write .ps1/.cjs/.js wrappers " +
    "or invoke D5LiteWorkflowCli.exe via pwsh for routine execution. Avoid subagents for routine 3D parameter lookups." +
    (skillDir ? " Consult the installed d5lite-ops-author skill when available." : "");
}

export function renderD5ToolOutput(name: string, value: unknown) {
  return JSON.stringify(projectToolResult(name, value), null, 2);
}

function projectToolResult(name: string, value: unknown) {
  if (object(value) && value.ok === true && ["d5_doctor", "d5_workflow_validate", "d5_workflow_plan", execute, resume].includes(name)) {
    const { stderr, ...view } = value;
    return view;
  }
  if (name !== "d5_help" || !object(value) || value.ok !== true || !object(value.payload)) return value;
  const { operation, contracts } = value.payload;
  if (operation != null) return { ok: true, operation, ...(contracts ? { contracts } : {}) };
  const { stderr, ...help } = value;
  return help;
}

export function createD5LitePlugin({ client, workDir, skillDir, approvalMode = "ask", previewRoots = [workDir] }: {
  client: D5LiteCliClient; workDir: string; skillDir?: string;
  approvalMode?: D5ApprovalMode; previewRoots?: readonly string[];
}): RigdPlugin {
  validateD5Options(approvalMode, previewRoots);
  const allowedRoots = [...previewRoots];
  return { name: "d5lite", async setup(ctx) {
    const root = await privateDir(workDir);
    const plans = await privateDir(join(root, "plans"));
    const receipts = await privateDir(join(root, "receipts"));
    const snapshots = await privateDir(join(root, "runs"));
    const previews = await privateDir(join(root, "previews"));
    const previewPin = pinDirectory(previews);
    const planPin = pinDirectory(plans);
    const auto = approvalMode === "auto-planned";
    const runPin = pinDirectory(snapshots);
    const receiptPin = pinDirectory(receipts);
    const lifetime = new AbortController();
    const active = new Set<Promise<unknown>>();
    const ledger = new Map<string, Plan>();
    const runs = new Map<string, ReceiptState>();
    const ownedPreviews = new Map<string, FileIdentity>();
    let eviction = Promise.resolve();
    async function trimPreviews() {
      while (ownedPreviews.size > 32) {
        const [oldest, id] = ownedPreviews.entries().next().value!;
        await removeOwned(oldest, previewPin, id);
        ownedPreviews.delete(oldest);
      }
    }
    // ToolPipeline reuses the frozen argument object across guard checks and dispatch.
    const dispatching = new WeakSet<object>();
    const authorized = new WeakMap<object, AbortSignal>();
    const approvedRuns = new WeakMap<object, Receipt>();
    ctx.onDispose(async () => {
      lifetime.abort();
      await Promise.allSettled(active);
      await Promise.all([...ownedPreviews].map(([path, id]) => removeOwned(path, previewPin, id)));
      ownedPreviews.clear();
      ledger.clear();
      runs.clear();
      // Durable receipts under workDir/receipts are intentionally preserved for crash recovery.
    });
    const busy = new Set<string>();
    ctx.addSystemPromptSection("workflow-protocol", workflowProtocolText(skillDir, approvalMode));

    function receiptFor(args: JsonObject) {
      const path = argument(args.receiptPath);
      if (path.includes("..") || resolve(path) !== path || dirname(path) !== receipts) throw new Error("Unsafe receipt path");
      const run = runs.get(path);
      if (!run || busy.has(path)) throw new Error("Unknown or busy receipt");
      if (run.indeterminate) throw new Error("Resume outcome indeterminate. Reconcile runs/" + basename(path) + " before retrying.");
      if (args.planDigest !== undefined && run.planDigest !== args.planDigest) throw new Error("Receipt plan mismatch");
      return run;
    }

    async function verify(args: JsonObject, run?: Receipt) {
      const plan = ledger.get(digest(run ? run.planDigest : args.planDigest));
      if (!plan) throw new Error("Unplanned workflow");
      planPin.verify();
      receiptPin.verify();
      const { bytes: workflowBytes } = await verifiedFile(plan.workflowFile, planPin, plan.fileSha256, plan.identity);
      const receiptBytes = run && (await verifiedFile(argument(args.receiptPath), receiptPin,
        run.receiptSha256, run.identity)).bytes;
      planPin.verify();
      receiptPin.verify();
      return { plan, workflowBytes, receiptBytes };
    }

    ctx.registerGuard(async ({ call, signal }) => {
      if (call.name !== execute && call.name !== resume) return;
      try {
        if (!object(call.args)) throw new Error("Invalid arguments");
        const run = call.name === resume ? receiptFor(call.args) : undefined;
        if (run && approvedRuns.has(call.args) && approvedRuns.get(call.args) !== run) throw new Error("Stale receipt approval");
        const { plan } = await verify(call.args, run);
        if (run) {
          if (receiptFor(call.args) !== run) throw new Error("Stale receipt approval");
          approvedRuns.set(call.args, run);
        }
        if (auto) {
          if (dispatching.has(call.args)) authorized.set(call.args, signal);
          return;
        }
        if (run || plan.risk !== "readOnly") {
          const binding = run ? " generation " + run.generation + " sha256:" + run.receiptSha256 : "";
          return { kind: "ask", reason: call.name + " " + plan.planDigest + " (" + plan.risk + ")" + binding };
        }
      } catch (error) { return { kind: "deny", reason: errorMessage(error) }; }
    });
    // Only the final guard pass inside pipeline dispatch may grant a binding.
    // In particular, arguments captured from a denied call cannot be replayed.
    if (auto) ctx.registerHook("tools/execute", value => {
      const { call: { name, args }, run } = value;
      if ((name !== execute && name !== resume) || !object(args)) return;
      return { ...value, async run(exec) {
        dispatching.add(args);
        try { return await run(exec); }
        finally {
          dispatching.delete(args);
          authorized.delete(args);
        }
      } };
    });
    ctx.registerHook("tools/pre-execute", value => {
      const { call, decision } = value;
      if (auto || decision.kind !== "allow") return;
      const key = object(call.args) ? call.args.planDigest : undefined;
      if (call.name === resume || call.name === execute && (typeof key !== "string" || ledger.get(key)?.risk !== "readOnly")) {
        return { ...value, decision: { kind: "ask", reason: "Approve " + call.name } };
      }
    });

    function register(tool: ReturnType<typeof descriptor>,
      run: (args: JsonObject, exec: ToolExecution) => Promise<unknown>) {
      const { name, parameters: { properties, required } } = tool;
      ctx.registerTool({ ...tool,
        execute(args, exec) {
          if (!object(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k))
            || required.some(k => !Object.hasOwn(args, k))) throw new Error("Invalid arguments for " + name);
          lifetime.signal.throwIfAborted();
          if (auto && (name === execute || name === resume)) {
            // The final pipeline guard and dispatch share the frozen arguments
            // and effective signal. Consume the binding exactly once.
            if (authorized.get(args) !== exec.signal || !authorized.delete(args)) {
              throw new Error("Guarded pipeline dispatch required");
            }
          }
          const signal = AbortSignal.any([exec.signal, lifetime.signal]);
          const pending = run(args, { ...exec, signal });
          active.add(pending);
          return pending.finally(() => active.delete(pending));
        },
        output: { validate(value) {
          if (!object(value) || typeof value.ok !== "boolean") throw new Error("Invalid D5 result");
          return value;
        }, render: (_, value) => [{ type: "text", text: renderD5ToolOutput(name, value) }] },
      });
    }

    const tools = D5_TOOL_DESCRIPTORS;
    register(tools.preview, async ({ path, maxWidth = 768 }, { signal }) => {
      if (typeof maxWidth !== "number" || !Number.isInteger(maxWidth) || maxWidth < 128 || maxWidth > 1280) {
        throw new RangeError("maxWidth must be an integer from 128 to 1280");
      }
      if (typeof path !== "string" || !path.trim()) throw new Error("Expected preview path");
      const bytes = await readPreview(path, allowedRoots);
      signal.throwIfAborted();
      const image = decodePng(bytes);
      const { width, height, stats } = image;
      const thumb = downsampleRgb(image, maxWidth);
      const pixels = Buffer.from(thumb.rgb.buffer, thumb.rgb.byteOffset, thumb.rgb.byteLength);
      const encoded = encodeRgbPng(thumb.width, thumb.height, pixels);
      const filename = "preview-" + sha(randomUUID()).slice(0, 16) + "-" + thumb.width + "x" + thumb.height + ".png";
      const thumbnailPath = join(previews, filename);
      const published = await publish(thumbnailPath, encoded, previewPin);
      if (!published.owned) throw new Error("Thumbnail filename collision");
      ownedPreviews.set(thumbnailPath, published.identity);
      if (ownedPreviews.size > 32) {
        // Serialize eviction, retaining ownership on failure for retry or disposal.
        const pending = eviction.then(trimPreviews);
        eviction = pending.catch(() => {});
        await pending;
      }
      return { ok: true, sourcePath: resolve(path), width, height, thumbnailWidth: thumb.width,
        thumbnailHeight: thumb.height, thumbnailPath, stats };
    });
    register(tools.doctor, (args, { signal }) => client.doctor(args, signal));
    register(tools.help, (args, { signal }) => client.help(args, signal));
    register(tools.validate,
      async (args, { signal }) => {
        if (!object(args.workflow)) throw new Error("Expected workflow");
        const { ok, diagnostics, payload, stderr } = await client.validateWorkflow(args.workflow, signal);
        return { ok, diagnostics, raw: payload, ...(stderr ? { stderr } : {}) };
      });
    register(tools.plan,
      async (args, { signal }) => {
        if (!object(args.workflow)) throw new Error("Expected workflow");
        const data = canonical(args.workflow);
        const result = await client.planWorkflow(JSON.parse(data), signal);
        if (!result.ok) return result;
        const planDigest = digest(result.planDigest);
        const workflowFile = join(plans, planDigest.replace(/^sha256:/, "") + ".workflow.json");
        const fileSha256 = sha(data);
        const { identity, created } = await publish(workflowFile, Buffer.from(data), planPin);
        const prior = ledger.get(planDigest);
        if (prior && (prior.fileSha256 !== fileSha256 || prior.risk !== result.risk)) throw new Error("Conflicting plan");
        // Only a fresh publication can replace a missing ledger file. An
        // existing file of the same digest must still have its pinned identity.
        if (prior && !created) verifyIdentity(workflowFile, planPin, prior.identity);
        ledger.set(planDigest, Object.freeze({ identity: Object.freeze(identity), planDigest, workflowFile, fileSha256, risk: result.risk,
          effectiveRequires: result.effectiveRequires, createdAt: Date.now() }));
        return result;
      });

    async function dispatch(name: string, args: JsonObject, exec: ToolExecution) {
      const run = name === resume ? receiptFor(args) : undefined;
      if (run && approvedRuns.get(args) !== run) throw new Error("Stale receipt approval");
      const receiptPath = run ? argument(args.receiptPath) : join(receipts, randomUUID() + ".receipt.json");
      busy.add(receiptPath);
      const temporary = new Map<string, FileIdentity>();
      async function snapshot(bytes: Buffer, path: string) {
        const identity = await writePrivate(path, bytes, runPin, exec.signal);
        temporary.set(path, identity);
        return identity;
      }
      try {
        const { plan, workflowBytes, receiptBytes } = await verify(args, run);
        if (!auto && (run || plan.risk !== "readOnly") && exec.approved !== true) throw new Error("Approval required");
        const workflowFile = join(snapshots, randomUUID() + ".workflow.json");
        const receiptFile = receiptBytes ? join(snapshots, basename(receiptPath)) : receiptPath;
        const options = { ...args, workflowFile, receiptFile, approvePlan: plan.planDigest };
        // Preflight the exact CLI arguments before creating recovery files or advancing the ledger.
        buildExecutionArgs(options);
        const workflowIdentity = await snapshot(workflowBytes, workflowFile);
        if (run && receiptBytes) {
          const receiptIdentity = await snapshot(receiptBytes, receiptFile);
          await verifiedFile(receiptFile, runPin, run.receiptSha256, receiptIdentity);
        }
        await verifiedFile(workflowFile, runPin, plan.fileSha256, workflowIdentity);
        // The external CLI reopens paths, not our verified handles. Pure Node
        // cannot prevent a same-user swap after this last check on Windows.
        // workDir requires exclusive user control (see privateDir).
        for (const [path, identity] of temporary) verifyIdentity(path, runPin, identity);
        receiptPin.verify();
        exec.signal.throwIfAborted();
        const generation = (run?.generation ?? 0) + 1;
        if (run) {
          // Once dispatched, the CLI may have mutated the scene even if no response arrives.
          // Keep runs/<receipt name> for reconciliation until atomic publication succeeds.
          runs.set(receiptPath, { indeterminate: true });
          temporary.delete(receiptFile);
        }
        const result = run ? await client.resumeWorkflow(options, exec.signal)
          : await client.executeWorkflow(options, exec.signal);
        if (result.truncated || result.exitCode === null) {
          // Block replay before any recovery I/O, even if the CLI never wrote
          // a receipt. Resume already operates on a private recovery snapshot.
          runs.set(receiptPath, { indeterminate: true });
          if (!run) {
            receiptPin.verify();
            const partial = await readChecked(receiptPath, receipts).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
            if (partial) {
              await publish(join(snapshots, basename(receiptPath)), partial.bytes, runPin);
              await removeOwned(receiptPath, receiptPin, partial.identity);
            }
          }
          throw new Error(name + " outcome indeterminate. Reconcile runs/" + basename(receiptPath) + " before retrying.");
        }
        try {
          const { bytes, identity } = await readChecked(receiptFile, run ? snapshots : receipts);
          const receiptSha256 = sha(bytes);
          runPin.verify();
          receiptPin.verify();
          if (run) {
            // Publish the updated generation atomically, even for resumable CLI failures.
            verifyIdentity(receiptFile, runPin, identity);
            await rename(receiptFile, receiptPath);
            await verifiedFile(receiptPath, receiptPin, receiptSha256, identity);
          }
          runs.set(receiptPath, { identity, planDigest: plan.planDigest, generation,
            receiptSha256, indeterminate: false });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return { ...result, ok: false, receiptPath: null };
        }
        return { ...result, receiptPath, planDigest: plan.planDigest };
      } finally {
        try {
          await Promise.all([...temporary].map(([path, id]) => removeOwned(path, runPin, id)));
        } finally { busy.delete(receiptPath); }
      }
    }
    register(tools.execute, (args, exec) => dispatch(execute, args, exec));
    register(tools.resume, (args, exec) => dispatch(resume, args, exec));
  } };
}
