import type { TriageDecision } from "./triage.js";
import type { InjectionMatch } from "./security.js";
import { Annotation } from "@langchain/langgraph";
import type { WorktreeLease } from "./worktree.js";

export interface SpecContract {
  goal: string;
  scope: string[];
  plan: string[];
  acceptanceCriteria: string[];
  risks: string[];
}
export interface QaReport {
  passed: boolean;
  checks: string[];
  summary: string;
  failureDetails: string[];
}
export interface ReviewDecision {
  approved: boolean;
  feedback?: string;
  action?: "revise" | "abort";
  reviewer?: string;
}
export interface TriageDiscussionRequest {
  kind: "triage_discussion";
  task: string;
  decision: TriageDecision;
  proposedSpec?: SpecContract;
  citations: string[];
}
export interface TriageResolution {
  proceed: boolean;
  clarification?: string;
  approvedSpec?: SpecContract;
  reviewer?: string;
}

export type WorkflowStatus = "awaiting_triage" | "blocked" | "running" | "awaiting_review" | "approved" | "rejected" | "failed_max_retries";

const append = () => Annotation<string[]>({
  reducer: (prev, next) => prev.concat(next), default: () => []
});
export const DevWorkflowAnnotation = Annotation.Root({
  triageEnabled: Annotation<boolean>(),
  triageResolved: Annotation<boolean>(),
  proposedSpec: Annotation<SpecContract | null>(),
  triageDecision: Annotation<TriageDecision | null>(),
  triageClarification: Annotation<string | null>(),
  untrustedInjectionDetected: Annotation<boolean>(),
  contextFindings: Annotation<InjectionMatch[]>(),
  scopeDriftReasons: Annotation<string[]>(),
  task: Annotation<string>(),
  maxRetries: Annotation<number>(),
  maxReviewCycles: Annotation<number>(),
  attempt: Annotation<number>(),
  reviewCycle: Annotation<number>(),
  retrievedContext: Annotation<string>(),
  citations: Annotation<string[]>(),
  spec: Annotation<SpecContract | null>(),
  worktree: Annotation<WorktreeLease | null>(),
  devSummary: Annotation<string>(),
  diffSummary: Annotation<string>(),
  qaReport: Annotation<QaReport | null>(),
  reviewFeedback: append(),
  reviewDecision: Annotation<ReviewDecision | null>(),
  prSummary: Annotation<string | null>(),
  status: Annotation<WorkflowStatus>(),
  nodeHistory: append()
});
export type DevWorkflowState = typeof DevWorkflowAnnotation.State;
export type ReviewRequest = Pick<DevWorkflowState, "task" | "spec" | "diffSummary" | "qaReport" |
  "citations" | "attempt" | "reviewCycle"> & {
  kind: "human_review";
  securityWarning?: string;
  escalation: "max_retries_exceeded" | "scope_drift" | null;
};
export interface GraphTraceEvent {
  type: "graph/node_start" | "graph/node_end" | "graph/route" | "graph/interrupt" | "graph/resume";
  threadId: string;
  node: string;
  attempt: number;
  reviewCycle: number;
  to?: string;
}
