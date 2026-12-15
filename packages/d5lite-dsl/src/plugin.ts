import { createHash, randomUUID } from "node:crypto";
import { type BigIntStats, constants, lstatSync } from "node:fs";
import { link, open, readdir, rename, unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join, resolve } from "node:path";
import { consumeWriteDispatch, deepFreeze, errorMessage, type RigdPlugin, type ToolExecution } from "@rigd/smart-loop";
import { buildExecutionArgs, type D5LiteCliClient } from "./cli-client.js";
import { pinDirectory, readChecked, removeOwned, verifyIdentity, type DirectoryPin, type FileIdentity } from "./files.js";
import { validateD5Options, argument, canonical, digest, object, privateDir, type JsonObject } from "./internal.js";
import { decodePng, downsampleRgb, encodeRgbPng, readPreview } from "./png.js";

export type D5ApprovalMode = "ask" | "auto-planned";

async function verifiedFile(path: string, pin: DirectoryPin, hash: string, identity?: FileIdentity, maxBytes?: number) {
  pin.verify();
  const result = await readChecked(path, pin.canonical, maxBytes);
  verifyIdentity(path, pin, identity ?? result.identity);
  if (identity && (identity.dev !== result.identity.dev || identity.ino !== result.identity.ino)) {
    throw new Error("File identity changed");
  }
  if (sha(result.bytes) !== hash) throw new Error("File digest collision or tampering");
  return result;
}

// Keep ownership after a failed rollback so disposal can retry a locked file.
async function rollback(path: string, pin: DirectoryPin, id: FileIdentity, leftovers?: Map<string, FileIdentity>) {
  leftovers?.set(path, id);
  await removeOwned(path, pin, id);
  leftovers?.delete(path);
}

async function writePrivate(path: string, data: Buffer, pin: DirectoryPin, signal?: AbortSignal,
  leftovers?: Map<string, FileIdentity>) {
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
    if (identity) await rollback(path, pin, identity, leftovers);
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

// Hosts in this process can share a workDir. Hold one queue per canonical
// directory across the capacity check, eviction and both publication links.
const spillQueues = new Map<string, Promise<void>>();
async function enqueueSpill(directory: string, publishSpill: () => Promise<void>) {
  const previous = spillQueues.get(directory) ?? Promise.resolve();
  const task = previous.then(publishSpill);
  const tail = task.catch(() => {});
  spillQueues.set(directory, tail);
  try { await task; }
  finally {
    if (spillQueues.get(directory) === tail) spillQueues.delete(directory);
  }
}

interface SpillPair {
  path: string;
  identity: FileIdentity;
}

async function removePair(tmp: string, { path, identity }: SpillPair, pin: DirectoryPin) {
  pin.verify();
  const staged = lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
  if (isTwin(staged, identity)) await dropStagingLink(path, tmp, pin, identity);
  await removeOwned(tmp, pin, identity);
  await removeOwned(path, pin, identity);
}

// Coalesce identical-path races. Only the writer may claim ownership.
const publications = new Map<string, Promise<{ identity: FileIdentity; created: boolean }>>();
async function publish(path: string, data: Buffer, pin: DirectoryPin,
  spill?: { signal: AbortSignal; leftovers: Map<string, FileIdentity>; pairs: Map<string, SpillPair> }) {
  const pending = publications.get(path);
  const task = pending ?? publishOnce();
  if (!pending) publications.set(path, task);
  try {
    const { identity, created } = await task;
    const owned = !pending && created;
    try {
      const result = await verifiedFile(path, pin, sha(data), identity, spill ? data.byteLength : undefined);
      spill?.signal.throwIfAborted();
      return { identity: result.identity, created, owned };
    } catch (error) {
      if (owned) await rollback(path, pin, identity, spill?.leftovers);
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
    const identity = await writePrivate(tmp, data, pin, spill?.signal, spill?.leftovers);
    try {
      spill?.signal.throwIfAborted();
      verifyIdentity(tmp, pin, identity);
      // No rename fallback: publication must never replace a competing file.
      await link(tmp, path);
    } catch (error) {
      await rollback(tmp, pin, identity, spill?.leftovers);
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw error;
      pin.verify();
      const winner = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!winner) throw error;
      return existingPublication(path, pin, winner, data);
    }
    try { await dropStagingLink(path, tmp, pin, identity); }
    catch (error) {
      // Durable plans can recover an intact pair on replan. A random spill has
      // no future publisher, so undo our verified pair and retry isolated cleanup.
      if (spill) {
        pin.verify();
        if (isTwin(lstatSync(tmp, { bigint: true, throwIfNoEntry: false }), identity)) {
          if (!isTwin(lstatSync(path, { bigint: true, throwIfNoEntry: false }), identity)) throw error;
          spill.pairs.set(tmp, { path, identity });
          await dropStagingLink(tmp, path, pin, identity);
          spill.pairs.delete(tmp);
        }
      }
      await rollback(tmp, pin, identity, spill?.leftovers);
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
const apply = "d5_workflow_apply";
const applyDenied = "d5_workflow_apply requires approvalMode 'auto-planned'; use d5_workflow_validate -> d5_workflow_plan -> d5_workflow_execute for plan-bound approval";
const resume = "d5_workflow_resume";
const writes = new Set([apply, resume, execute]);

function descriptor(name: string, description: string, properties: JsonObject, required: readonly string[] = []) {
  const executionMode: "write" | "readonly" = writes.has(name) ? "write" : "readonly";
  return { name, description, executionMode, isConcurrencySafe: executionMode === "readonly", parameters: { type: "object", properties, required, additionalProperties: false } };
}

export const D5_TOOL_DESCRIPTORS = deepFreeze({
  doctor: descriptor("d5_doctor", "Check adapter readiness. Offline by default (pass {}). " +
    "Set online: true to use target, timeoutMs or either hostId or hostPid.", { online: bool, target, ...host }),
  help: descriptor("d5_help", "Look up public DSL contracts. Choose one mode: search with optional limit, operation, operations, " +
    "workflow with optional topic, or topic alone. Pass {} for general help. Omit dev when searching.",
    { topic: text, workflow: text, operation: text, search: text,
      operations: { type: "array", items: text,
        description: "Batch look up 1-12 operation contracts in one call. Cannot combine with operation, topic, workflow, search, or limit." },
      limit: { ...integer, description: "Positive integer (>= 1). Only valid with search." },
      dev: { ...bool, description: "Allowed in all modes except search." } }),
  validate: descriptor("d5_workflow_validate", "Validate a workflow and return repair diagnostics.", workflow, ["workflow"]),
  plan: descriptor("d5_workflow_plan", "Pin a workflow and return its digest and risk.", workflow, ["workflow"]),
  apply: descriptor(apply, "Validate, pin and execute a workflow in auto-planned mode only.",
    { ...workflow, ...host, details: bool }, ["workflow"]),
  execute: descriptor(execute, "Execute a pinned plan subject to approval policy.", { planDigest: text, ...host }, ["planDigest"]),
  resume: descriptor(resume, "Resume a verified receipt subject to approval policy.", { receiptPath: text, planDigest: text, ...host },
    ["receiptPath"]),
  preview: descriptor("d5_inspect_preview", "Measure PNG exposure and contrast and create a compact thumbnail.", {
    path: { type: "string", description: "Absolute or workspace path to a rendered PNG preview." },
    maxWidth: { type: "integer", description: "Max thumbnail width in pixels (128-1280, default 768)." },
  }, ["path"]),
});

export function workflowProtocolText(skillDir?: string, approvalMode: D5ApprovalMode = "ask") {
  return "Use native D5 tools first. Check readiness with d5_doctor and consult d5_help with operations: [...] before authoring DSL. " +
    "Batch related reads into one inspection workflow and all related edits per phase (e.g. lighting and materials) " +
    "into one composite workflow. Never split a phase into single-operation workflows. " +
    (approvalMode === "auto-planned"
      ? "Prefer d5_workflow_apply by default. It validates, pins the plan and executes in one call. " +
        "Use d5_workflow_validate and d5_workflow_plan separately only for dry-run inspection. "
      : "Run d5_workflow_validate, repair errors, then d5_workflow_plan and d5_workflow_execute with its planDigest. " +
        "Revalidate and replan every patch. ") +
    "Use d5_workflow_resume only with the returned receiptPath. If indeterminate, reconcile before retrying. " +
    "Never call ask_user_question before execute or resume for approval. " +
    (approvalMode === "auto-planned"
      ? "Validated and planned workflows run directly end-to-end. Ask only about genuinely ambiguous creative intent. "
      : "readOnly plans run directly. Mutating plans and resumes trigger native approval automatically. ") +
    "Always run d5_inspect_preview first on rendered screenshots for exposure and contrast. For visual checks pass " +
    "only thumbnailPath (default 768px) to read_image, never the raw PNG. Do not write .ps1/.cjs/.js wrappers " +
    "or invoke D5LiteWorkflowCli.exe via pwsh for routine execution. Avoid subagents for routine 3D parameter lookups." +
    (skillDir ? " Consult the installed d5lite-ops-author skill when available." : "");
}

export function renderD5ToolOutput(name: string, value: unknown): string {
  if (!object(value)) return JSON.stringify(value);
  return JSON.stringify(projectToolResult(name, value));
}

const helpNoise = new Set(["docsRoot", "liteDocsRoot", "contractSet"]);
const workflowNoise = new Set([...helpNoise, "runtimeRequires", "autoFilledRequires", "schema", "description"]);
const dataKeys = new Set(["result", "results", "data", "observations", "observation", "output", "outputs",
  "return", "returnValue", "summary", "diagnostics", "error", "errors", "properties", "contracts", "contract"]);

function compactWorkflow(value: unknown, success: boolean): unknown {
  if (Array.isArray(value)) return value.map(item => compactWorkflow(item, success));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => (!workflowNoise.has(key) || key === "schema" && object(item) && object(item.properties)) &&
      !(success && key === "stderr"))
    .map(([key, item]) => [key, dataKeys.has(key) ? item : compactWorkflow(item, success)]));
}

function compactHelp(value: JsonObject) {
  // Only CLI envelopes own these fields. Contract maps and schema properties
  // may legitimately define parameters with the same names.
  const strip = (record: JsonObject) => Object.fromEntries(Object.entries(record)
    .filter(([key]) => !helpNoise.has(key) && !(value.ok && key === "stderr")));
  if (!object(value.payload)) return strip(value);
  const payload = strip(value.payload);
  if (object(payload.operation)) payload.operation = strip(payload.operation);
  if (value.ok && payload.operation != null) {
    const { operation, contracts } = payload;
    return { ok: true, operation, ...(contracts ? { contracts } : {}) };
  }
  return { ...strip(value), payload };
}

function projectToolResult(name: string, value: JsonObject) {
  if (name === "d5_help") {
    if (!object(value.operations)) return compactHelp(value);
    const operations = Object.fromEntries(Object.entries(value.operations)
      .map(([key, item]) => [key, object(item) ? compactHelp(item) : item]));
    return { ...value, operations };
  }
  if (writes.has(name)) return compactWorkflow(value, value.ok === true);
  if (value.ok !== true) return value;
  if (name === "d5_workflow_plan" && Array.isArray(value.segments)) {
    const { planDigest, contractSetDigest, risk, effectiveRequires, segments } = value;
    const operations: unknown[] = [];
    const view = { ok: true, planDigest, contractSetDigest, risk, effectiveRequires, segmentCount: segments.length, operations };
    // Bound the operation list independently of the size of each raw segment.
    let size = Buffer.byteLength(JSON.stringify(view));
    if (size >= 1024) {
      // planDigest is validated before publication. Other metadata is CLI supplied.
      view.risk = typeof risk === "string" ? excerpt(risk, 160) : "unknown";
      view.contractSetDigest = typeof contractSetDigest === "string" ? excerpt(contractSetDigest, 128) : null;
      if (Buffer.byteLength(JSON.stringify(view)) >= 1024) view.effectiveRequires = ["truncated"];
      size = Buffer.byteLength(JSON.stringify(view));
    }
    for (const segment of segments) {
      const list = object(segment) ? segment.operations ?? segment.steps ?? segment.ops : undefined;
      for (const op of Array.isArray(list) ? list : [segment]) {
        const id = object(op) ? op.id ?? op.stepId : undefined;
        const type = object(op) ? op.type ?? op.operation ?? op.op ?? op.name : op;
        const entry = { ...(typeof id === "string" ? { id } : {}), ...(typeof type === "string" ? { type } : {}) };
        if (!Object.keys(entry).length) continue;
        size += Buffer.byteLength(JSON.stringify(entry)) + Number(operations.length > 0);
        if (size >= 1024) return view;
        operations.push(entry);
      }
    }
    return view;
  }
  const { stderr, ...view } = value;
  return view;
}

// Budget JSON-escaped bytes, including quotes, control characters and surrogate pairs.
function excerpt(source: string, budget: number, tail = false) {
  let low = 0, high = Math.min(source.length, budget);
  const slice = (n: number) => tail ? source.slice(source.length - n) : source.slice(0, n);
  while (low < high) {
    const n = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(slice(n))) - 2 <= budget) low = n;
    else high = n - 1;
  }
  return slice(low);
}

function recoveryFields(value: JsonObject) {
  const { ok, planDigest, receiptPath, phase, indeterminate } = value;
  return { ok, planDigest, receiptPath, phase, indeterminate };
}

function failureDetails(value: JsonObject) {
  const errors: unknown[] = [];
  const others: unknown[] = [];
  function collect(result: JsonObject, operation?: string) {
    const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics : [];
    const stderr = typeof result.stderr === "string" ? excerpt(result.stderr, 128, true) : "";
    const attribute = (item: unknown) => operation === undefined ? item
      : { ...(object(item) ? item : { message: item }), operation, stderr };
    for (const item of diagnostics) {
      const target = object(item) && item.severity === "error" ? errors : others;
      target.push(attribute(item));
    }
    const payloadError = object(result.payload) ? result.payload.error : undefined;
    const rawError = object(result.raw) ? result.raw.error : undefined;
    if (payloadError != null) errors.push(attribute(payloadError));
    if (rawError != null) errors.push(attribute(rawError));
    if (operation && !diagnostics.length && payloadError == null && rawError == null) {
      others.push({ operation, stderr });
    }
  }
  if (value.indeterminate && value.receiptError) errors.push(value.receiptError);
  collect(value);
  const batch = Array.isArray(value.failed);
  if (object(value.operations) && Array.isArray(value.failed)) {
    for (const name of value.failed) {
      const operation = value.operations[name];
      if (object(operation)) collect(operation, name);
    }
  }
  const diagnostics = [...errors, ...others];
  const primary = diagnostics[0];
  const stderr = batch && object(primary) ? primary.stderr : value.stderr;
  return { diagnostics, stderr: typeof stderr === "string" ? stderr : "" };
}

function boundedOutput(value: JsonObject, view: string, limit: number, metadata: JsonObject) {
  const { diagnostics, stderr } = !value.ok || value.indeterminate
    ? failureDetails(value) : { diagnostics: [], stderr: "" };
  const summary = value.summary ?? (object(value.payload) ? value.payload.summary : undefined);
  const envelope: JsonObject = { ...recoveryFields(value), ...metadata };
  const left = () => limit - Buffer.byteLength(JSON.stringify(envelope));
  if (left() < 0) return;
  // Decline the spill if its path would crowd out the actionable failure.
  const primary = diagnostics[0];
  const reserve = (primary !== undefined ? Math.min(256, Buffer.byteLength(JSON.stringify(primary))) + 20 : 0)
    + (stderr ? Math.min(128, Buffer.byteLength(stderr)) : 0);
  if (metadata.spilled && left() < reserve + 22) return;
  if (left() < 22) return JSON.stringify(envelope);
  envelope.head = "";
  envelope.tail = "";
  if (diagnostics.length) {
    const kept: unknown[] = [];
    envelope.diagnostics = kept;
    const margin = Math.min(stderr ? 128 : 48, Math.max(0, Math.floor(left() / 3)));
    for (const item of diagnostics) {
      kept.push(item);
      if (left() >= margin) continue;
      kept.pop();
      if (!kept.length) {
        const detail = object(item) ? item.message ?? item.description ?? item.code ?? item : item;
        const message = typeof detail === "string" ? detail : JSON.stringify(detail);
        const compact = object(item) && typeof item.operation === "string" && typeof item.stderr === "string"
          ? { operation: excerpt(item.operation, 64), stderr: excerpt(item.stderr, 96, true), message: "" }
          : undefined;
        kept.push(compact ?? "");
        const half = Math.max(0, Math.floor((left() - margin - 3) / 2));
        const clipped = excerpt(message, half) + "..." + excerpt(message, half, true);
        if (compact) compact.message = clipped;
        else kept[0] = clipped;
      }
      break;
    }
    if (left() < 0) delete envelope.diagnostics;
  }
  if (summary !== undefined) {
    envelope.summary = summary;
    if (left() < 160) delete envelope.summary;
  }
  envelope.head = excerpt(view, Math.floor(left() / (stderr ? 3 : 2)));
  const source = !stderr && Array.isArray(value.failed) && primary ? JSON.stringify(primary) : view;
  envelope.tail = excerpt(stderr || source, left(), true);
  return JSON.stringify(envelope);
}

export function createD5LitePlugin({ client, workDir, skillDir, approvalMode = "ask", maxRenderBytes = 8192, previewRoots = [workDir] }: {
  client: D5LiteCliClient; workDir: string; skillDir?: string;
  maxRenderBytes?: number; approvalMode?: D5ApprovalMode; previewRoots?: readonly string[];
}): RigdPlugin {
  validateD5Options(approvalMode, previewRoots, maxRenderBytes);
  const allowedRoots = [...previewRoots];
  return { name: "d5lite", async setup(ctx) {
    const root = await privateDir(workDir);
    const plans = await privateDir(join(root, "plans"));
    const receipts = await privateDir(join(root, "receipts"));
    const snapshots = await privateDir(join(root, "runs"));
    const previews = await privateDir(join(root, "previews"));
    const spills = await privateDir(join(root, "spills"));
    const spillPin = pinDirectory(spills);
    const previewPin = pinDirectory(previews);
    const planPin = pinDirectory(plans);
    const auto = approvalMode === "auto-planned";
    const runPin = pinDirectory(snapshots);
    const receiptPin = pinDirectory(receipts);
    const lifetime = new AbortController();
    const active = new Set<Promise<unknown>>();
    const ledger = new Map<string, Plan>();
    const runs = new Map<string, ReceiptState>();
    const pendingCleanup = new Map<string, FileIdentity>();
    const ownedPreviews = new Map<string, FileIdentity>();
    const ownedSpills = new Map<string, FileIdentity>();
    function fifo(files: Map<string, FileIdentity>, pin: DirectoryPin, cap: number) {
      let eviction = Promise.resolve();
      return async (path: string, identity: FileIdentity) => {
        files.set(path, identity);
        if (files.size <= cap) return;
        // Serialize eviction, retaining ownership on failure for retry or disposal.
        const pending = eviction.then(async () => {
          while (files.size > cap) {
            const [oldest, id] = files.entries().next().value!;
            await removeOwned(oldest, pin, id);
            files.delete(oldest);
          }
        });
        eviction = pending.catch(() => {});
        await pending;
      };
    }
    const trackPreview = fifo(ownedPreviews, previewPin, 32);
    const leftovers = new Map<string, FileIdentity>();
    const pairs = new Map<string, SpillPair>();
    let prepared = new WeakMap<object, { text: string; path?: string }>();

    function spill(path: string, bytes: Buffer, signal: AbortSignal) {
      return enqueueSpill(spillPin.canonical, async () => {
        signal.throwIfAborted();
        for (const [tmp, pair] of pairs) {
          try {
            await removePair(tmp, pair, spillPin);
            pairs.delete(tmp);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EBUSY" && code !== "EPERM") throw error;
          }
        }
        // Count stranded links and files from other sessions, but evict only
        // our own files. The staging and destination names coexist until unlink.
        spillPin.verify();
        const entries = new Set(await readdir(spills));
        spillPin.verify();
        while (entries.size + 2 > 64) {
          // Preserve usable spills when even evicting all our files would not suffice.
          if (entries.size - ownedSpills.size + 2 > 64) throw new Error("Spill capacity unavailable");
          const [oldest, id] = ownedSpills.entries().next().value!;
          await removeOwned(oldest, spillPin, id);
          spillPin.verify();
          if (lstatSync(oldest, { throwIfNoEntry: false })) throw new Error("Spill eviction failed");
          entries.delete(basename(oldest));
          ownedSpills.delete(oldest);
        }
        signal.throwIfAborted();
        const result = await publish(path, bytes, spillPin, { signal, leftovers, pairs });
        if (!result.owned) throw new Error("Spill filename collision");
        ownedSpills.set(path, result.identity);
        if (signal.aborted) {
          await removeOwned(path, spillPin, result.identity);
          ownedSpills.delete(path);
          signal.throwIfAborted();
        }
      });
    }

    async function prepareOutput(name: string, result: unknown, signal: AbortSignal) {
      if (!object(result)) return result;
      const value = deepFreeze(result);
      let view = "";
      try {
        view = renderD5ToolOutput(name, value);
        if (Buffer.byteLength(view) <= maxRenderBytes) return value;
        if (!value.ok && (value.phase === "validate" || value.phase === "plan" ||
          name === "d5_workflow_validate" || name === "d5_workflow_plan")) {
          const text = boundedOutput(value, view, maxRenderBytes, { truncated: true });
          prepared.set(value, { text: text ?? '{"ok":false,"truncated":true}' });
          return value;
        }
        const path = join(spills, "spill-" + sha(randomUUID()).slice(0, 16) + ".json");
        const bytes = Buffer.from(JSON.stringify(value));
        const text = boundedOutput(value, view, maxRenderBytes, { spilled: true, spillPath: path, totalBytes: bytes.length });
        if (!text) throw new RangeError("Spill paths exceed maxRenderBytes");
        await spill(path, bytes, signal);
        prepared.set(value, { text, path });
      } catch (error) {
        if (signal.aborted && !writes.has(name)) throw error;
        // A presentation failure must not discard a completed tool result.
        const fallback = { spillError: "unavailable" };
        const text = boundedOutput(value, view, maxRenderBytes, fallback);
        prepared.set(value, { text: text ?? JSON.stringify({ ...recoveryFields(value), ...fallback }) });
      }
      return value;
    }

    function render(name: string, value: unknown) {
      const entry = object(value) && prepared.get(value);
      if (entry && (!entry.path || ownedSpills.has(entry.path))) return entry.text;
      return renderD5ToolOutput(name, value);
    }
    // Require this plugin's guard to have seen the pipeline's exact final context.
    // A context alone never authorizes execution.
    const checked = new WeakSet<object>();
    const approvedRuns = new WeakMap<object, Receipt>();
    ctx.onDispose(async () => {
      lifetime.abort();
      await Promise.allSettled(active);
      prepared = new WeakMap();
      const cleanup = await Promise.allSettled([
        ...[...pairs].map(([tmp, pair]) => removePair(tmp, pair, spillPin)),
        ...[...pendingCleanup].map(([path, id]) => removeOwned(path, runPin, id)),
        ...[...ownedPreviews].map(([path, id]) => removeOwned(path, previewPin, id)),
        ...[...ownedSpills, ...leftovers].map(([path, id]) => removeOwned(path, spillPin, id)),
      ]);
      pendingCleanup.clear();
      ownedPreviews.clear();
      ownedSpills.clear();
      leftovers.clear();
      pairs.clear();
      ledger.clear();
      runs.clear();
      const failures = cleanup.filter(item => item.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(item => item.reason), "D5 cleanup failed");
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

    ctx.registerGuard(async context => {
      const { call } = context;
      if (!writes.has(call.name)) return;
      if (call.name === apply && !auto) return { kind: "deny", reason: applyDenied };
      try {
        if (!object(call.args)) throw new Error("Invalid arguments");
        checked.add(context);
        if (call.name === apply) return;
        const run = call.name === resume ? receiptFor(call.args) : undefined;
        if (run && approvedRuns.has(call.args) && approvedRuns.get(call.args) !== run) throw new Error("Stale receipt approval");
        const { plan } = await verify(call.args, run);
        if (run) {
          if (receiptFor(call.args) !== run) throw new Error("Stale receipt approval");
          approvedRuns.set(call.args, run);
        }
        if (auto) return;
        if (run || plan.risk !== "readOnly") {
          const binding = run ? " generation " + run.generation + " sha256:" + run.receiptSha256 : "";
          return { kind: "ask", reason: call.name + " " + plan.planDigest + " (" + plan.risk + ")" + binding };
        }
      } catch (error) { return { kind: "deny", reason: errorMessage(error) }; }
    });
    ctx.registerHook("tools/pre-execute", value => {
      const { call, decision } = value;
      if (!auto && call.name === apply) return { ...value, decision: { kind: "deny", reason: applyDenied } };
      if (auto || decision.kind !== "allow") return;
      const key = object(call.args) ? call.args.planDigest : undefined;
      if (call.name === resume || call.name === execute && (typeof key !== "string" || ledger.get(key)?.risk !== "readOnly")) {
        return { ...value, decision: { kind: "ask", reason: "Approve " + call.name } };
      }
    });

    function register(tool: ReturnType<typeof descriptor>,
      run: (args: JsonObject, exec: ToolExecution, dispatch: ReturnType<typeof consumeWriteDispatch>) => Promise<unknown>) {
      const { name, parameters: { properties, required } } = tool;
      ctx.registerTool({ ...tool,
        execute(args, exec) {
          if (!object(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k))
            || required.some(k => !Object.hasOwn(args, k))) throw new Error("Invalid arguments for " + name);
          lifetime.signal.throwIfAborted();
          if (!auto && name === apply) throw new Error(applyDenied);
          const grant = writes.has(name) ? consumeWriteDispatch(exec, name, args) : undefined;
          if (writes.has(name) && (!grant || !checked.delete(grant.context))) {
            throw new Error(auto ? "Guarded pipeline dispatch required" : "Approval requires guarded pipeline dispatch");
          }
          const signal = AbortSignal.any([exec.signal, lifetime.signal]);
          const pending = run(args, { ...exec, signal }, grant).then(value => prepareOutput(name, value, signal));
          active.add(pending);
          return pending.finally(() => active.delete(pending));
        },
        output: { validate(value) {
          if (!object(value) || typeof value.ok !== "boolean") throw new Error("Invalid D5 result");
          return value;
        }, render: (_, value) => [{ type: "text", text: render(name, value) }] },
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
      await trackPreview(thumbnailPath, published.identity);
      return { ok: true, sourcePath: resolve(path), width, height, thumbnailWidth: thumb.width,
        thumbnailHeight: thumb.height, thumbnailPath, stats };
    });
    register(tools.doctor, (args, { signal }) => client.doctor(args, signal));
    register(tools.help, async (args, { signal }) => {
      if (!Object.hasOwn(args, "operations")) return client.help(args, signal);
      const entries = await client.helpBatch(args, signal);
      const failed = entries.filter(([, result]) => !result.ok).map(([name]) => name);
      const operations = Object.fromEntries(entries);
      return { ok: !failed.length, order: entries.map(([name]) => name), operations, ...(failed.length ? { failed } : {}) };
    });
    register(tools.validate,
      async (args, { signal }) => {
        if (!object(args.workflow)) throw new Error("Expected workflow");
        const { ok, diagnostics, payload, stderr } = await client.validateWorkflow(args.workflow, signal);
        return { ok, diagnostics, raw: payload, ...(stderr ? { stderr } : {}) };
      });
    register(tools.plan, async (args, { signal }) => {
      if (!object(args.workflow)) throw new Error("Expected workflow");
      return pinPlan(canonical(args.workflow), signal);
    });
    register(tools.apply, async ({ workflow, ...options }, exec, grant) => {
      if (!object(workflow)) throw new Error("Expected workflow");
      const { revision, context, checkPolicy } = grant!;
      buildExecutionArgs({ ...options, workflowFile: "workflow", receiptFile: "receipt" });
      const data = canonical(workflow);
      const val = await client.validateWorkflow(JSON.parse(data), exec.signal);
      if (!val.ok) return { ok: false, phase: "validate", diagnostics: val.diagnostics, raw: val.payload,
        ...(val.stderr ? { stderr: val.stderr } : {}) };
      const planned = await pinPlan(data, exec.signal);
      if (!planned.ok) return { ok: false, phase: "plan", diagnostics: planned.diagnostics, payload: planned.payload,
        ...(planned.stderr ? { stderr: planned.stderr } : {}) };
      const args = { planDigest: planned.planDigest, ...options };
      // Bind both policies to one stable revision, including changes during compilation.
      let approvedRevision = revision;
      const checkBoth = async () => {
        for (let attempt = 0; attempt < 4; attempt++) {
          // A stateful guard can revoke apply without changing registry membership.
          approvedRevision = await checkPolicy(context.call, exec.signal);
          const pinned = await checkPolicy({ name: execute, args, id: context.call.id }, exec.signal);
          if (pinned === approvedRevision && pinned === exec.guards!.revision) return;
        }
        throw Object.assign(new Error("Guard policy kept changing during apply"), { code: "denied" });
      };
      await checkBoth();
      const result = await dispatch(execute, args, exec, () =>
        exec.guards!.revision === approvedRevision ? undefined : checkBoth());
      return { ...result, phase: "execute" };
    });

    async function pinPlan(data: string, signal: AbortSignal) {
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
    }

    async function dispatch(name: string, args: JsonObject, exec: ToolExecution, refreshPolicy?: () => Promise<void> | undefined) {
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
        // Refuse an impossible recovery budget before the CLI can mutate the scene.
        const recovery = { ok: false, planDigest: plan.planDigest, receiptPath, phase: "execute", indeterminate: true, spillError: "unavailable" };
        if (Buffer.byteLength(JSON.stringify(recovery)) > maxRenderBytes) {
          throw new RangeError("Receipt path exceeds maxRenderBytes");
        }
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
        for (let attempt = 0; refreshPolicy; attempt++) {
          const refresh = refreshPolicy();
          if (!refresh) break;
          await refresh;
          if (attempt >= 3) throw Object.assign(new Error("Unstable apply policy"), { code: "denied" });
          await verifiedFile(workflowFile, runPin, plan.fileSha256, workflowIdentity);
        }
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
        let result;
        try {
          result = run ? await client.resumeWorkflow(options, exec.signal)
            : await client.executeWorkflow(options, exec.signal);
          if (result.truncated || result.exitCode === null) throw new Error("Interrupted response");
        } catch (error) {
          // A parse error, cancellation or transport exception can follow a mutation.
          runs.set(receiptPath, { indeterminate: true });
          let recovery = "Reconcile runs/" + basename(receiptPath);
          if (!run) {
            try {
              receiptPin.verify();
              const partial = await readChecked(receiptPath, receipts).catch((failure: NodeJS.ErrnoException) => {
                if (failure.code !== "ENOENT") throw failure;
              });
              if (partial) {
                await publish(join(snapshots, basename(receiptPath)), partial.bytes, runPin);
                await removeOwned(receiptPath, receiptPin, partial.identity);
              }
            } catch (failure) {
              recovery = "Check receipts/ and runs/ for " + basename(receiptPath) + " (" + errorMessage(failure) + ")";
            }
          }
          throw new Error(name + " outcome indeterminate. " + recovery + " before retrying. " + errorMessage(error));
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
          // The CLI has settled. Receipt failure must neither invite a retry
          // nor discard the returned scene data or the reconciliation paths.
          runs.set(receiptPath, { indeterminate: true });
          return { ...result, receiptPath, planDigest: plan.planDigest, indeterminate: true,
            receiptError: "Receipt finalization failed. Reconcile before retrying. " + errorMessage(error) };
        }
        return { ...result, receiptPath, planDigest: plan.planDigest };
      } finally {
        try {
          await Promise.allSettled([...temporary].map(([path, id]) => rollback(path, runPin, id, pendingCleanup)));
        } finally { busy.delete(receiptPath); }
      }
    }
    register(tools.execute, (args, exec) => dispatch(execute, args, exec));
    register(tools.resume, (args, exec) => dispatch(resume, args, exec));
  } };
}
