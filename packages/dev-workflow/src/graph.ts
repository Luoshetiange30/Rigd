import { randomUUID } from "node:crypto";
import { Command, END, START, StateGraph, interrupt, isGraphInterrupt } from "@langchain/langgraph";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { createKnowledgeRagPlugin, renderHits, type HybridRetriever } from "@rigd/knowledge-rag";
import { PluginHost, SandboxPolicy, createSandboxPlugin, type ToolPipeline } from "@rigd/smart-loop";
import { WorktreeManager, type WorktreeOptions } from "./worktree.js";
import { DevWorkflowAnnotation, type DevWorkflowState as State, type GraphTraceEvent,
  type QaReport, type ReviewDecision, type ReviewRequest, type SpecContract } from "./types.js";

type Executor<T> = (state: Readonly<State>, signal: AbortSignal) => T | Promise<T>;
export interface DevWorkflowOptions {
  threadId: string;
  checkpointer: BaseCheckpointSaver;
  retriever?: HybridRetriever;
  worktree?: Omit<WorktreeOptions, "signal">;
  specExecutor: Executor<SpecContract>;
  devExecutor: (state: Readonly<State>, signal: AbortSignal, pipeline: ToolPipeline) => string | Promise<string>;
  qaExecutor: Executor<QaReport>;
  onTrace?: (event: GraphTraceEvent) => void;
}

function decision(value: unknown): ReviewDecision {
  const invalid = () => new TypeError("Invalid review decision: expected { approved: boolean, feedback?, action?, reviewer? }");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const v: Record<string, unknown> = { ...value };
  if (!Object.hasOwn(v, "approved") || typeof v.approved !== "boolean" ||
      Object.keys(v).some(k => !["approved", "action", "feedback", "reviewer"].includes(k)) ||
      ("action" in v && (v.approved || (v.action !== "revise" && v.action !== "abort"))) ||
      ("feedback" in v && typeof v.feedback !== "string") ||
      ("reviewer" in v && typeof v.reviewer !== "string")) throw invalid();
  return { ...v, approved: v.approved } as ReviewDecision;
}

function validateLimits(retries: number, cycles: number) {
  if (!Number.isInteger(retries) || retries < 0 || retries > 5) throw new RangeError("maxRetries must be 0..5");
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 5) throw new RangeError("maxReviewCycles must be 1..5");
}

export function routeAfterQa(s: State) {
  return s.qaReport?.passed === true || s.attempt > s.maxRetries ? "review_gate" : "dev";
}
export function routeAfterReview(s: State) {
  if (s.reviewDecision?.approved === true) return "finalize";
  return s.status === "rejected" ? END : "spec";
}

function summary(s: State) {
  const spec = s.spec!, qa = s.qaReport!;
  const bullets = (items: string[]) => items.map(x => "- " + x).join("\n") || "None";
  return ["# " + spec.goal, s.devSummary, "## Scope", bullets(spec.scope), "## Plan", bullets(spec.plan),
    "## Acceptance criteria", bullets(spec.acceptanceCriteria), "## Risks", bullets(spec.risks),
    "## Changes", s.diffSummary || "No diff recorded", "## QA — " + (qa.passed ? "passed" : "failed"),
    qa.summary, bullets([...qa.checks, ...qa.failureDetails]), "## Sources", bullets(s.citations)].join("\n\n");
}

function buildThread(options: DevWorkflowOptions) {
  const { checkpointer, threadId, retriever } = options;
  if (!threadId.trim()) throw new Error("Missing threadId");
  const manager = new WorktreeManager(options.worktree);
  const config = { configurable: { thread_id: threadId, checkpoint_ns: "" }, recursionLimit: 100, durability: "sync" as const };
  function trace(type: GraphTraceEvent["type"], node: string, state: State, to?: string) {
    try {
      const event = { type, node, threadId, attempt: state.attempt, reviewCycle: state.reviewCycle, ...(to && { to }) };
      void Promise.resolve(options.onTrace?.(event)).catch(() => {});
    } catch { /* observers cannot affect execution */ }
  }
  function node(name: string, execute: Executor<Partial<State>>) {
    return async (state: State, { signal = new AbortController().signal }: { signal?: AbortSignal }) => {
      signal.throwIfAborted();
      if (name !== "review_gate") trace("graph/node_start", name, state);
      const update = await execute(structuredClone(state), signal);
      trace("graph/node_end", name, { ...state, ...update });
      return { ...update, nodeHistory: [name] };
    };
  }
  const graph = new StateGraph(DevWorkflowAnnotation)
    .addNode("retrieve", node("retrieve", async ({ task }, signal) => {
      const hits = await retriever?.search(task, { signal }) ?? [];
      return { retrievedContext: renderHits(hits), citations: hits.map(hit => hit.citation) };
    }))
    // LangGraph reserves the state channel name "spec".
    .addNode("write_spec", node("spec", async (s, signal) => ({
      spec: await options.specExecutor(s, signal), reviewDecision: null, qaReport: null
    })))
    .addNode("provision", node("provision", async (s, signal) => ({
      worktree: s.worktree ?? (options.worktree ? await manager.create({ ...options.worktree, signal }) : null)
    })))
    .addNode("dev", node("dev", async (s, signal) => {
      const { worktree } = s;
      if (worktree) await manager.verify(worktree, signal);
      const host = new PluginHost();
      try {
        if (worktree) await host.use(createSandboxPlugin(new SandboxPolicy({ workspaceRoot: worktree.path })));
        if (retriever) await host.use(createKnowledgeRagPlugin({ retriever }));
        const devSummary = await options.devExecutor({ ...s, worktree: Object.freeze(worktree) }, signal, host.createPipeline());
        const diff = worktree && await manager.diffSummary(worktree, signal);
        return { worktree, devSummary, diffSummary: diff ? diff.statusPorcelain + diff.diffStat : "" };
      } finally {
        await host.disposeAll();
      }
    }))
    .addNode("qa", node("qa", async (s, signal) => {
      if (s.worktree) await manager.verify(s.worktree, signal);
      const qaReport = await options.qaExecutor(s, signal);
      const attempt = s.attempt + 1;
      const status = qaReport.passed === true || attempt > s.maxRetries ? "awaiting_review" : "running";
      return { qaReport, attempt, status };
    }))
    .addNode("review_gate", node("review_gate", s => {
      const { task, spec, diffSummary, qaReport, citations, attempt, reviewCycle } = s;
      const request: ReviewRequest = { kind: "human_review", task, spec, diffSummary, qaReport,
        citations, attempt, reviewCycle, escalation: qaReport?.passed === true ? null : "max_retries_exceeded" };
      // interrupt throws on entry and returns the decision on replay.
      let reviewDecision: ReviewDecision;
      try {
        reviewDecision = decision(interrupt(request));
      } catch (error) {
        if (isGraphInterrupt(error)) trace("graph/node_start", "review_gate", s);
        throw error;
      }
      trace("graph/resume", "review_gate", s);
      if (reviewDecision.approved) return { reviewDecision, status: "running" };
      const reviewFeedback = reviewDecision.feedback ? [reviewDecision.feedback] : [];
      if (reviewDecision.action === "abort" || reviewCycle >= s.maxReviewCycles) {
        return { reviewDecision, reviewFeedback, status: "rejected" };
      }
      return { reviewDecision, reviewFeedback, attempt: 0, reviewCycle: reviewCycle + 1, status: "running" };
    }))
    .addNode("finalize", node("finalize", s => ({ status: "approved", prSummary: summary(s) })))
    .addEdge(START, "retrieve").addEdge("retrieve", "write_spec").addEdge("write_spec", "provision")
    .addEdge("provision", "dev").addEdge("dev", "qa")
    .addConditionalEdges("qa", s => {
      const to = routeAfterQa(s);
      trace("graph/route", "qa", s, to);
      return to;
    }, ["dev", "review_gate"])
    .addConditionalEdges("review_gate", s => {
      const to = routeAfterReview(s);
      trace("graph/route", "review_gate", s, to);
      return to;
    }, { spec: "write_spec", finalize: "finalize", [END]: END })
    .addEdge("finalize", END).compile({ checkpointer });

  async function result(): Promise<{ state: State; review?: ReviewRequest }> {
    const snapshot = await graph.getState(config);
    const state = snapshot.values as State;
    const review = snapshot.tasks.flatMap(t => t.interrupts ?? [])[0]?.value as ReviewRequest | undefined;
    return { state, review };
  }
  async function run(input: Parameters<typeof graph.invoke>[0], signal?: AbortSignal, from = config.configurable) {
    signal?.throwIfAborted();
    await graph.invoke(input, { ...config, configurable: from, signal });
    const output = await result();
    if (output.review) trace("graph/interrupt", "review_gate", output.state);
    return output;
  }
  return {
    graph,
    async seed(state: State, refresh: boolean, signal?: AbortSignal) {
      if (await checkpointer.getTuple(config)) throw new Error("Fork thread already exists");
      signal?.throwIfAborted();
      if (refresh) return run(state, signal);
      const fork = await graph.updateState(config, state, "write_spec");
      return run(null, signal, fork.configurable as typeof config.configurable);
    },
    current: result,
    async retry(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const snapshot = await graph.getState(config);
      if (!snapshot.next.includes("dev") || snapshot.values.status !== "running") {
        throw new Error("No pending development step");
      }
      return run(null, signal);
    },
    history: () => checkpointer.list(config),
    async start(task: string, { maxRetries = 2, maxReviewCycles = 3, signal }:
      { maxRetries?: number; maxReviewCycles?: number; signal?: AbortSignal } = {}) {
      validateLimits(maxRetries, maxReviewCycles);
      if (await checkpointer.getTuple(config)) throw new Error("Thread already exists");
      return run({ task, maxRetries, maxReviewCycles, attempt: 0, reviewCycle: 1, status: "running",
        spec: null, worktree: null, qaReport: null, reviewDecision: null, prSummary: null,
        devSummary: "", diffSummary: "", retrievedContext: "", citations: [] }, signal);
    },
    async resume(payload: unknown, signal?: AbortSignal) {
      const resume = decision(payload);
      if (!(await result()).review) throw new Error("Thread is not awaiting review");
      return run(new Command({ resume }), signal);
    },
  };
}

export function createDevWorkflow(options: DevWorkflowOptions) {
  const { graph, seed: _seed, ...api } = buildThread(options);
  return {
    ...api,
    async forkFromCheckpoint(checkpointId: string, patch: Partial<Pick<State, "spec" | "task" | "reviewFeedback">>,
      signal?: AbortSignal, forkThreadId: string = randomUUID()) {
      signal?.throwIfAborted();
      if (forkThreadId === options.threadId) throw new Error("Fork thread already exists");
      const source = { configurable: { thread_id: options.threadId, checkpoint_ns: "", checkpoint_id: checkpointId } };
      if (!checkpointId || !await options.checkpointer.getTuple(source)) throw new Error("Unknown checkpoint");
      const values = structuredClone((await graph.getState(source)).values) as State;
      validateLimits(values.maxRetries, values.maxReviewCycles);
      const task = patch.task ?? values.task;
      const refresh = task !== values.task;
      const spec = patch.spec ?? (refresh ? null : values.spec);
      if (!refresh && !spec) throw new Error("Fork requires a spec");
      // Never update the source tuple or reuse a checkout under review.
      const suffix = randomUUID();
      const worktree = options.worktree && {
        ...options.worktree, slug: "fork-" + suffix, branchName: "rigd/fork-" + suffix,
        baseRef: values.worktree?.headSha ?? options.worktree.baseRef
      };
      const target = buildThread({ ...options, threadId: forkThreadId, worktree });
      const output = await target.seed({
        ...values, task, spec, worktree: null, attempt: 0, status: "running",
        reviewFeedback: [...values.reviewFeedback, ...(patch.reviewFeedback ?? [])],
        retrievedContext: refresh ? "" : values.retrievedContext,
        citations: refresh ? [] : values.citations,
        devSummary: "", diffSummary: "", qaReport: null, reviewDecision: null, prSummary: null
      }, refresh, signal);
      return { ...output, forkThreadId };
    }
  };
}
