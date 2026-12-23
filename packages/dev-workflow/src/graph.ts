import { isDeepStrictEqual } from "node:util";
import { guardedContext, guardedKnowledgePlugin, searchJournal, searchWarning } from "./search.js";
import { scanForPromptInjection } from "./security.js";
import { evaluateTriage, validSpec, specText, detectPathDrift, validateTriageOptions, type TriageOptions } from "./triage.js";
import type { TriageResolution, TriageDiscussionRequest } from "./types.js";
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
  triage?: TriageOptions;
  checkpointer: BaseCheckpointSaver;
  retriever?: HybridRetriever;
  worktree?: Omit<WorktreeOptions, "signal">;
  specExecutor: Executor<SpecContract>;
  devExecutor: (state: Readonly<State>, signal: AbortSignal, pipeline: ToolPipeline) => string | Promise<string>;
  qaExecutor: Executor<QaReport>;
  onTrace?: (event: GraphTraceEvent) => void;
}

function screenFeedback(text: unknown) {
  if (typeof text !== "string" || scanForPromptInjection(text, "task").detected)
    throw new TypeError("Unsafe review feedback or reviewer");
}

function decision(value: unknown, protectedThread: boolean): ReviewDecision {
  const invalid = () => new TypeError("Invalid review decision: expected { approved: boolean, feedback?, action?, reviewer? }");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const v: Record<string, unknown> = { ...value };
  if (!Object.hasOwn(v, "approved") || typeof v.approved !== "boolean" ||
      Object.keys(v).some(k => !["approved", "action", "feedback", "reviewer"].includes(k)) ||
      ("action" in v && (v.approved || (v.action !== "revise" && v.action !== "abort"))) ||
      ("feedback" in v && typeof v.feedback !== "string") ||
      ("reviewer" in v && typeof v.reviewer !== "string")) throw invalid();
  if (protectedThread) {
    if ("feedback" in v) screenFeedback(v.feedback);
    if ("reviewer" in v) screenFeedback(v.reviewer);
  }
  return { ...v, approved: v.approved } as ReviewDecision;
}

function resolution(value: unknown): TriageResolution {
  const v = structuredClone(value) as Record<string, unknown>;
  if (!v || typeof v !== "object" || Array.isArray(v) || !Object.hasOwn(v, "proceed") ||
      typeof v.proceed !== "boolean" || Object.keys(v).some(k =>
        !["proceed", "clarification", "approvedSpec", "reviewer"].includes(k)) ||
      ("clarification" in v && typeof v.clarification !== "string") ||
      ("reviewer" in v && typeof v.reviewer !== "string") ||
      ("approvedSpec" in v && !validSpec(v.approvedSpec))) throw new TypeError("Invalid triage resolution");
  if (validSpec(v.approvedSpec) && scanForPromptInjection(specText(v.approvedSpec), "task").detected)
    throw new TypeError("Unsafe approved specification");
  for (const field of ["clarification", "reviewer"]) {
    const text = v[field];
    if (typeof text === "string" && scanForPromptInjection(text, "task").detected)
      throw new TypeError("Unsafe triage " + field);
  }
  return { ...v, proceed: v.proceed };
}

const freshTriage = () => ({
  triageEnabled: false, triageResolved: false, proposedSpec: null,
  triageDecision: null, triageClarification: null, untrustedInjectionDetected: false,
  contextFindings: [], scopeDriftReasons: []
});

function requireProtection(s: State, options?: TriageOptions) {
  if ((s.triageEnabled || s.triageDecision || s.status === "blocked" || s.status === "awaiting_triage") &&
      options?.enabled !== true) throw new Error("Cannot disable triage on a protected checkpoint");
}

// LangGraph checkpoints its input before executing the first node. Keep raw
// credentials out of that input as well as out of the embedding provider.
async function preflight(task: string, triage?: TriageOptions, proposedSpec?: SpecContract, signal?: AbortSignal) {
  const initial = freshTriage();
  if (!triage?.enabled) return { ...initial, task };
  const scan = scanForPromptInjection(task, "task");
  // A valid approval always decides Stage 1 without invoking the classifier.
  // Keep vetoes now, but a provisional direct route still needs the RAG scan.
  const approved = validSpec(triage.context?.preApprovedSpec);
  const unsafeProposal = proposedSpec && scanForPromptInjection(specText(proposedSpec), "task").detected;
  const local = scan.detected || approved || unsafeProposal
    ? await evaluateTriage({ task, retrievedContext: "", citations: [] }, triage, signal, [], proposedSpec) : null;
  const triageDecision = local?.route === "direct_loop" ? null : local;
  return { ...initial, triageEnabled: true, task: scan.sanitizedText, triageDecision,
    proposedSpec: triageDecision?.route === "block_security" ? null : proposedSpec ?? null };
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
  if (options.triage?.enabled === true) validateTriageOptions(options.triage);
  const triage = options.triage?.enabled === true
    ? { ...options.triage, context: structuredClone(options.triage.context) } : undefined;
  const journal = searchJournal(checkpointer, threadId);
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
      if (name !== "review_gate" && name !== "triage_discussion") trace("graph/node_start", name, state);
      const update = await execute(structuredClone(state), signal);
      trace("graph/node_end", name, { ...state, ...update });
      return { ...update, nodeHistory: [name] };
    };
  }
  const graph = new StateGraph(DevWorkflowAnnotation)
    .addNode("retrieve", node("retrieve", async ({ task, triageDecision }, signal) => {
      // A preflight block or a carried veto must not be replaced by fresh retrieval.
      if (triageDecision) return {};
      const hits = await retriever?.search(task, { signal }) ?? [];
      if (triage) return guardedContext(hits, retriever?.store);
      return { retrievedContext: renderHits(hits), citations: hits.map(hit => hit.citation) };
    }))
    .addNode("triage", node("triage", async (s, signal) => {
      const { task, retrievedContext, citations } = s;
      const triageDecision = s.triageDecision ?? await evaluateTriage({ task, retrievedContext, citations },
        triage, signal, s.contextFindings, s.proposedSpec ?? undefined);
      const { route } = triageDecision;
      const approved = triage?.context?.preApprovedSpec;
      return { triageDecision, spec: route === "direct_loop" && validSpec(approved) ? structuredClone(approved) : null,
        status: route === "block_security" ? "blocked" : route === "needs_human_spec" ? "awaiting_triage" : "running" };
    }))
    .addNode("triage_discussion", node("triage_discussion", s => {
      const request: TriageDiscussionRequest = { kind: "triage_discussion", task: s.task,
        decision: s.triageDecision!, citations: s.citations,
        ...(s.proposedSpec && { proposedSpec: s.proposedSpec }) };
      let answer: TriageResolution;
      try {
        answer = resolution(interrupt(request));
      } catch (error) {
        if (isGraphInterrupt(error)) trace("graph/node_start", "triage_discussion", s);
        throw error;
      }
      trace("graph/resume", "triage_discussion", s);
      if (!answer.proceed) return { status: "rejected" };
      return { status: "running", triageResolved: true, triageClarification: answer.clarification ?? null,
        spec: answer.approvedSpec ?? s.proposedSpec, proposedSpec: null };
    }))
    // LangGraph reserves the state channel name "spec".
    .addNode("write_spec", node("spec", async (s, signal) => ({
      spec: triage && !s.reviewDecision && s.spec ? s.spec : await options.specExecutor(s, signal), reviewDecision: null, qaReport: null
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
        if (retriever) await host.use(triage ? guardedKnowledgePlugin(retriever, journal)
          : createKnowledgeRagPlugin({ retriever }));
        const input = triage ? await journal.restore(s) : s;
        const devSummary = await options.devExecutor({ ...input, worktree: Object.freeze(worktree) }, signal, host.createPipeline());
        const diff = worktree && await manager.diffSummary(worktree, signal);
        const diffSummary = diff ? diff.statusPorcelain + diff.diffStat : "";
        const update = { worktree, devSummary, diffSummary };
        if (!triage) return update;
        const restored = await journal.restore(s);
        const reasons = new Set(restored.scopeDriftReasons);
        if (diff && s.triageDecision?.route === "direct_loop") {
          for (const reason of detectPathDrift(diff.changedFiles, triage).reasons) reasons.add(reason);
        }
        return { ...update, scopeDriftReasons: [...reasons],
          untrustedInjectionDetected: restored.untrustedInjectionDetected, contextFindings: restored.contextFindings };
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
        ...(triage && s.scopeDriftReasons.includes(searchWarning) && { securityWarning: searchWarning }),
        citations, attempt, reviewCycle, escalation: qaReport?.passed !== true ? "max_retries_exceeded"
          : triage && s.scopeDriftReasons.length ? "scope_drift" : null };
      // interrupt throws on entry and returns the decision on replay.
      let reviewDecision: ReviewDecision;
      try {
        reviewDecision = decision(interrupt(request), !!triage);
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
    .addEdge(START, "retrieve")
    .addConditionalEdges("retrieve", s => {
      const to = triage ? "triage" : "write_spec";
      trace("graph/route", "retrieve", s, to);
      return to;
    }, ["triage", "write_spec"])
    .addConditionalEdges("triage", s => {
      const to = s.status === "blocked" ? END : s.status === "awaiting_triage" ? "triage_discussion" : "write_spec";
      trace("graph/route", "triage", s, to);
      return to;
    }, [END, "triage_discussion", "write_spec"])
    .addConditionalEdges("triage_discussion", s => {
      const to = s.status === "rejected" ? END : "write_spec";
      trace("graph/route", "triage_discussion", s, to);
      return to;
    }, [END, "write_spec"])
    .addEdge("write_spec", "provision")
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

  async function result(): Promise<{ state: State; review?: ReviewRequest; triage?: TriageDiscussionRequest }> {
    const snapshot = await graph.getState(config);
    const saved = snapshot.values as State;
    const state = saved.triageEnabled && snapshot.next.includes("dev") ? await journal.restore(saved) : saved;
    const review = snapshot.tasks.flatMap(t => t.interrupts ?? [])[0]?.value as ReviewRequest | TriageDiscussionRequest | undefined;
    return review?.kind === "triage_discussion" ? { state, triage: review } : { state, review };
  }
  async function run(input: Parameters<typeof graph.invoke>[0], signal?: AbortSignal, from = config.configurable) {
    signal?.throwIfAborted();
    await graph.invoke(input, { ...config, configurable: from, signal });
    const output = await result();
    if (output.triage) trace("graph/interrupt", "triage_discussion", output.state);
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
    current: result, result,
    async retry(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const snapshot = await graph.getState(config);
      requireProtection(snapshot.values as State, triage);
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
      return run({ ...await preflight(task, triage, undefined, signal), maxRetries, maxReviewCycles, attempt: 0, reviewCycle: 1, status: "running",
        spec: null, worktree: null, qaReport: null, reviewDecision: null, prSummary: null,
        devSummary: "", diffSummary: "", retrievedContext: "", citations: [] }, signal);
    },
    async resume(payload: unknown, signal?: AbortSignal) {
      const active = await result();
      requireProtection(active.state, triage);
      const resume = active.triage ? resolution(payload) : decision(payload, !!triage);
      if (!active.review && !active.triage) throw new Error("Thread is not awaiting review");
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
      requireProtection(values, options.triage);
      // Snapshot the feedback before awaiting preflight or creating a target thread.
      const feedback = patch.reviewFeedback ?? [];
      if (!Array.isArray(feedback)) throw new TypeError("Invalid fork reviewFeedback");
      const reviewFeedback = [...values.reviewFeedback, ...feedback];
      if (options.triage?.enabled) reviewFeedback.forEach(screenFeedback);
      if ("spec" in patch && !validSpec(patch.spec)) throw new TypeError("Invalid fork specification");
      const task = patch.task ?? values.task;
      const changed = task !== values.task;
      const replacement = patch.spec && (changed || !isDeepStrictEqual(patch.spec, values.spec))
        ? structuredClone(patch.spec) : undefined;
      const blocked = values.status === "blocked" || values.triageDecision?.route === "block_security";
      const pending = values.status === "awaiting_triage" ||
        (values.triageDecision?.route === "needs_human_spec" && !values.triageResolved);
      const refresh = changed || (options.triage?.enabled === true &&
        (blocked || pending || !!replacement || !values.triageDecision || !values.spec));
      const spec = refresh ? null : replacement ?? values.spec;
      if (!refresh && !spec) throw new Error("Fork requires a spec");
      // Never update the source tuple or reuse a checkout under review.
      const suffix = randomUUID();
      const worktree = options.worktree && {
        ...options.worktree, slug: "fork-" + suffix, branchName: "rigd/fork-" + suffix,
        baseRef: values.worktree?.headSha ?? options.worktree.baseRef
      };
      const triage = refresh && options.triage?.enabled ? { ...options.triage,
        context: { ...options.triage.context, preApprovedSpec: undefined, hasPreApprovedSpec: false } } : options.triage;
      const initial = refresh ? await preflight(task, triage,
        replacement ?? (!changed ? values.proposedSpec ?? undefined : undefined), signal) : null;
      // Only a different task starts over. An unchanged veto remains binding
      // across reindexing and classifier changes. A new security block wins.
      const carry = !changed && (blocked || pending);
      if (carry && (blocked ? values.triageDecision?.route !== "block_security"
        : values.triageDecision?.route !== "needs_human_spec")) {
        throw new Error("Protected checkpoint is missing its matching triage decision");
      }
      if (initial && carry && !initial.triageDecision) {
        initial.triageDecision = values.triageDecision;
        initial.untrustedInjectionDetected = values.untrustedInjectionDetected;
        if (blocked) initial.proposedSpec = null;
      }
      const target = buildThread({ ...options, triage, threadId: forkThreadId, worktree });
      const output = await target.seed({
        ...values, ...initial, spec, scopeDriftReasons: [], worktree: null, attempt: 0, status: "running",
        // A new checkout keeps initial retrieval findings only. The source
        // thread's development searches belong to its original checkout.
        contextFindings: refresh && !carry ? [] :
          values.triageDecision?.injectionFindings.filter(m => m.source === "untrusted_context") ?? [],
        untrustedInjectionDetected: refresh && !carry ? false : values.triageDecision?.untrustedInjectionDetected ?? false,
        reviewFeedback,
        retrievedContext: refresh && !carry ? "" : values.retrievedContext,
        citations: refresh && !carry ? [] : values.citations,
        devSummary: "", diffSummary: "", qaReport: null, reviewDecision: null, prSummary: null
      }, refresh, signal);
      return { ...output, forkThreadId };
    }
  };
}
