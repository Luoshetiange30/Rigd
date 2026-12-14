import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { pinDirectory, readCheckedFile } from "./files.js";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { deepFreeze, errorMessage, type RigdPlugin, type ToolExecution } from "@rigd/smart-loop";
import { buildExecutionArgs, type D5LiteCliClient } from "./cli-client.js";
import { argument, canonical, digest, object, privateDir, type JsonObject } from "./internal.js";

interface Plan {
  planDigest: string;
  workflowFile: string;
  fileSha256: string;
  risk: string;
  effectiveRequires: unknown;
  createdAt: number;
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
interface Receipt { planDigest: string; generation: number; receiptSha256: string; indeterminate: boolean }
const exclusive = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

const text = { type: "string" };
const bool = { type: "boolean" };
const integer = { type: "integer", minimum: 1 };
const target = { enum: ["all", "su", "su-lite", "lite"] };
const host = { hostId: text, hostPid: integer, timeoutMs: integer };
const workflow = { workflow: { type: "object" } };
const execute = "d5_workflow_execute";
const resume = "d5_workflow_resume";

export function createD5LitePlugin({ client, workDir, skillDir }: {
  client: D5LiteCliClient; workDir: string; skillDir?: string;
}): RigdPlugin {
  return { name: "d5lite", async setup(ctx) {
    const root = await privateDir(workDir);
    const plans = await privateDir(join(root, "plans"));
    const receipts = await privateDir(join(root, "receipts"));
    const snapshots = await privateDir(join(root, "runs"));
    const runPin = pinDirectory(snapshots);
    const receiptPin = pinDirectory(receipts);
    const lifetime = new AbortController();
    const active = new Set<Promise<unknown>>();
    const ledger = new Map<string, Plan>();
    const runs = new Map<string, Receipt>();
    // ToolPipeline reuses the frozen argument object across guard checks and dispatch.
    const approvedRuns = new WeakMap<object, Receipt>();
    ctx.onDispose(async () => {
      lifetime.abort();
      await Promise.allSettled(active);
      ledger.clear();
      runs.clear();
      // Durable receipts under workDir/receipts are intentionally preserved for crash recovery.
    });
    const busy = new Set<string>();
    ctx.addSystemPromptSection("workflow-protocol",
      "Always consult d5_help before authoring DSL. Use d5_workflow_validate and repair diagnostics until zero errors. " +
      "Call d5_workflow_plan for planDigest. Only call d5_workflow_execute with the approved planDigest. " +
      "Revalidate and replan every patch. Resume only with approval and the returned receiptPath." +
      (skillDir ? " Consult the installed d5lite-ops-author skill when available." : ""));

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
      const workflowBytes = await readCheckedFile(plan.workflowFile, plans);
      if (sha(workflowBytes) !== plan.fileSha256) throw new Error("Modified workflow");
      const receiptBytes = run && await readCheckedFile(argument(args.receiptPath), receipts);
      if (run && (!receiptBytes || sha(receiptBytes) !== run.receiptSha256)) throw new Error("Modified receipt");
      return { plan, workflowBytes, receiptBytes };
    }

    ctx.registerGuard(async ({ call }) => {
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
        if (run || plan.risk !== "readOnly") {
          const binding = run ? " generation " + run.generation + " sha256:" + run.receiptSha256 : "";
          return { kind: "ask", reason: call.name + " " + plan.planDigest + " (" + plan.risk + ")" + binding };
        }
      } catch (error) { return { kind: "deny", reason: errorMessage(error) }; }
    });
    ctx.registerHook("tools/pre-execute", value => {
      const { call, decision } = value;
      if (decision.kind !== "allow") return;
      const key = object(call.args) ? call.args.planDigest : undefined;
      if (call.name === resume || call.name === execute && (typeof key !== "string" || ledger.get(key)?.risk !== "readOnly")) {
        return { ...value, decision: { kind: "ask", reason: "Approve " + call.name } };
      }
    });

    function register(name: string, description: string, properties: JsonObject, required: string[],
      run: (args: JsonObject, exec: ToolExecution) => Promise<unknown>) {
      ctx.registerTool({ name, description, executionMode: name === execute || name === resume ? "write" : "readonly",
        parameters: deepFreeze({ type: "object", properties, required, additionalProperties: false }),
        execute(args, exec) {
          if (!object(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k))
            || required.some(k => !Object.hasOwn(args, k))) throw new Error("Invalid arguments for " + name);
          lifetime.signal.throwIfAborted();
          const signal = AbortSignal.any([exec.signal, lifetime.signal]);
          const pending = run(args, { ...exec, signal });
          active.add(pending);
          return pending.finally(() => active.delete(pending));
        },
        output: { validate(value) {
          if (!object(value) || typeof value.ok !== "boolean") throw new Error("Invalid D5 result");
          return value;
        }, render: (_, value) => [{ type: "text", text: JSON.stringify(value) }] },
      });
    }

    register("d5_doctor", "Check adapter readiness.", { online: bool, target, ...host }, [],
      (args, { signal }) => client.doctor(args, signal));
    register("d5_help", "Look up public DSL operations and contracts.",
      { topic: text, workflow: text, operation: text, search: text, limit: integer, dev: bool }, [],
      (args, { signal }) => client.help(args, signal));
    register("d5_workflow_validate", "Validate a workflow and return repair diagnostics.", workflow, ["workflow"],
      async (args, { signal }) => {
        if (!object(args.workflow)) throw new Error("Expected workflow");
        const { ok, diagnostics, payload } = await client.validateWorkflow(args.workflow, signal);
        return { ok, diagnostics, raw: payload };
      });
    register("d5_workflow_plan", "Pin a workflow and return its digest and risk.", workflow, ["workflow"],
      async (args, { signal }) => {
        if (!object(args.workflow)) throw new Error("Expected workflow");
        const data = canonical(args.workflow);
        const result = await client.planWorkflow(JSON.parse(data), signal);
        if (!result.ok) return result;
        const planDigest = digest(result.planDigest);
        const workflowFile = join(await privateDir(plans), planDigest.replace(/^sha256:/, "") + ".workflow.json");
        const fileSha256 = sha(data);
        await writeFile(workflowFile, data, { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
        if (sha(await readCheckedFile(workflowFile, plans)) !== fileSha256) throw new Error("Plan digest collision or file tampering");
        const prior = ledger.get(planDigest);
        if (prior && (prior.fileSha256 !== fileSha256 || prior.risk !== result.risk)) throw new Error("Conflicting plan");
        ledger.set(planDigest, deepFreeze({ planDigest, workflowFile, fileSha256, risk: result.risk,
          effectiveRequires: result.effectiveRequires, createdAt: Date.now() }));
        return result;
      });

    async function dispatch(name: string, args: JsonObject, exec: ToolExecution) {
      const run = name === resume ? receiptFor(args) : undefined;
      if (run && approvedRuns.get(args) !== run) throw new Error("Stale receipt approval");
      const receiptPath = run ? argument(args.receiptPath) : join(receipts, randomUUID() + ".receipt.json");
      busy.add(receiptPath);
      const temporary = new Set<string>();
      async function snapshot(bytes: Buffer, path: string) {
        runPin.verify();
        const file = await open(path, exclusive, 0o600);
        temporary.add(path);
        try { await file.writeFile(bytes, { signal: exec.signal }); }
        finally { await file.close(); }
      }
      try {
        const { plan, workflowBytes, receiptBytes } = await verify(args, run);
        if ((run || plan.risk !== "readOnly") && exec.approved !== true) throw new Error("Approval required");
        const workflowFile = join(snapshots, randomUUID() + ".workflow.json");
        const receiptFile = receiptBytes ? join(snapshots, basename(receiptPath)) : receiptPath;
        const options = { ...args, workflowFile, receiptFile, approvePlan: plan.planDigest };
        // Preflight the exact CLI arguments before creating recovery files or advancing the ledger.
        buildExecutionArgs(options);
        await snapshot(workflowBytes, workflowFile);
        if (receiptBytes) await snapshot(receiptBytes, receiptFile);
        runPin.verify();
        receiptPin.verify();
        exec.signal.throwIfAborted();
        const generation = (run?.generation ?? 0) + 1;
        if (run) {
          // Once dispatched, the CLI may have mutated the scene even if no response arrives.
          // Keep runs/<receipt name> for reconciliation until atomic publication succeeds.
          runs.set(receiptPath, { ...run, generation, indeterminate: true });
          temporary.delete(receiptFile);
        }
        const result = run ? await client.resumeWorkflow(options, exec.signal)
          : await client.executeWorkflow(options, exec.signal);
        try {
          const bytes = await readCheckedFile(receiptFile, run ? snapshots : receipts);
          runPin.verify();
          receiptPin.verify();
          if (run) {
            // Publish the updated generation atomically, even for resumable CLI failures.
            await rename(receiptFile, receiptPath);
          }
          runs.set(receiptPath, { planDigest: plan.planDigest, generation,
            receiptSha256: sha(bytes), indeterminate: false });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return { ...result, ok: false, receiptPath: null };
        }
        return { ...result, receiptPath, planDigest: plan.planDigest };
      } finally {
        try {
          await Promise.all([...temporary].map(async path => {
            runPin.verify();
            await unlink(path).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
          }));
        } finally { busy.delete(receiptPath); }
      }
    }
    register(execute, "Execute a pinned plan after approval.", { planDigest: text, ...host }, ["planDigest"],
      (args, exec) => dispatch(execute, args, exec));
    register(resume, "Resume a verified receipt after approval.", { receiptPath: text, planDigest: text, ...host },
      ["receiptPath"], (args, exec) => dispatch(resume, args, exec));
  } };
}
