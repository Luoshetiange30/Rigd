import type { SpecContract } from "./types.js";
import { canonicalText, scanForPromptInjection, type InjectionMatch } from "./security.js";

export type TriageRoute = "direct_loop" | "needs_human_spec" | "block_security";
export type ProjectMaturity = "legacy" | "greenfield";
export interface TriageContext {
  projectMaturity?: ProjectMaturity;
  touchedFiles?: string[];
  hasPreApprovedSpec?: boolean;
  preApprovedSpec?: SpecContract;
  highRiskPathPatterns?: RegExp[];
}
export interface TriageRubricScores {
  clarity: number;
  blastRadius: number;
  reversibility: number;
  testability: number;
}
export interface TriageClassifierInput {
  task: string;
  retrievedContext: string;
  citations: string[];
  context: TriageContext;
}
export interface TriageClassifierOutput {
  scores: TriageRubricScores;
  reasons?: string[];
  clarifyingQuestions?: string[];
}
export type TriageClassifier = (input: TriageClassifierInput, signal: AbortSignal) =>
  TriageClassifierOutput | Promise<TriageClassifierOutput>;
export interface TriageOptions {
  enabled?: boolean;
  context?: TriageContext;
  classifier?: TriageClassifier;
  directMinTotalScore?: number;
  directMinDimensionScore?: number;
  highRiskPathPatterns?: RegExp[];
  scopeDriftMaxPackages?: number;
  sensitiveDiffPatterns?: RegExp[];
}
export interface TriageDecision {
  route: TriageRoute;
  stage1Route: TriageRoute | null;
  scores: TriageRubricScores | null;
  totalScore: number | null;
  reasons: string[];
  clarifyingQuestions: string[];
  untrustedInjectionDetected: boolean;
  injectionFindings: InjectionMatch[];
}

export function validSpec(value: unknown): value is SpecContract {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 5 && Object.hasOwn(v, "goal") &&
    typeof v.goal === "string" && !!v.goal.trim() &&
    ["scope", "plan", "risks", "acceptanceCriteria"].every(k => Object.hasOwn(v, k) &&
      Array.isArray(v[k]) && [...v[k]].every(x => typeof x === "string"));
}

export function validateTriageOptions(options: TriageOptions) {
  const approved = options.context?.preApprovedSpec;
  if (approved !== undefined && !validSpec(approved)) throw new TypeError("Invalid preApprovedSpec");
  const check = (key: "directMinTotalScore" | "directMinDimensionScore" | "scopeDriftMaxPackages",
    min: number, max: number) => {
    const value = options[key];
    if (value !== undefined && (!Number.isInteger(value) || value < min || value > max))
      throw new RangeError(`Invalid ${key}, expected an integer in ${min}..${max}`);
  };
  check("directMinTotalScore", 4, 20);
  check("directMinDimensionScore", 1, 5);
  check("scopeDriftMaxPackages", 0, Infinity);
}

const sensitive = /(?:^|[^a-z0-9])(?:public[ _-]?apis?|api|breaking[ _-]?changes?|db|database|schemas?|migrat(?:e|ions?)|auth(?:entication|orization)?|oauth|payments?|billing|security|sandbox|secrets?)(?![a-z0-9])|\.env\b/i;
function relativePath(path: string) {
  // Do not resolve ".." away. Traversal must remain visible to policy checks.
  return path.split(/[\\/]+/).filter(segment => segment !== ".").join("/");
}

function pathIdentity(path: string) {
  return relativePath(path.replace(/\p{Cf}/gu, "").normalize("NFKC"));
}

function risky(text: string, extra: RegExp[]) {
  const original = relativePath(text);
  const canonical = relativePath(canonicalText(original));
  return sensitive.test(canonical) || extra.some(pattern =>
    [original, pathIdentity(text), canonical].some(value =>
      new RegExp(pattern.source, pattern.flags).test(value)));
}
function areas(paths: string[]) {
  const roots = new Set<string>();
  for (const path of paths) {
    const [dir, pkg] = pathIdentity(path).split("/");
    if (dir && pkg) roots.add(dir === "packages" ? dir + "/" + pkg : dir);
  }
  return roots.size;
}
export function detectScopeDrift(diffSummary: string, options: TriageOptions = {}) {
  const paths = diffSummary.split(/\r?\n/).flatMap(line => {
    const path = line.replace(/^\s*[MADRCUT?!]{1,2}\s+/, "").replace(/\s+\|\s+.*$/, "").trim();
    const compact = /\{([^{}]*) => ([^{}]*)\}/.exec(path);
    if (compact) return [compact[1], compact[2]].map(part => path.replace(compact[0], () => part));
    if (path.startsWith(".../")) return []; // Git abbreviated the root.
    return path.split(/ (?:->|=>) /).map(p => p.replace(/^"|"$/g, ""));
  });
  return detectPathDrift(paths.filter(Boolean), options);
}

// A human-readable diffstat may abbreviate paths. Live checkouts always supply
// the original NUL-delimited filenames, without interpreting Git's display syntax.
export function detectPathDrift(paths: string[], options: TriageOptions = {}) {
  validateTriageOptions(options);
  const reasons: string[] = [];
  if (paths.some(path => risky(path, options.sensitiveDiffPatterns ?? []))) reasons.push("Sensitive path changed");
  if (areas(paths) > (options.scopeDriftMaxPackages ?? 2)) reasons.push("Package scope exceeded");
  return { drifted: reasons.length > 0, reasons };
}

export function defaultHeuristicTriageClassifier({ task }: TriageClassifierInput): TriageClassifierOutput {
  const concrete = /\b(?:fix|correct|add|update|rename|document|remove|change|write|replace|implement|test)\b/i.test(task)
    && task.trim().split(/\s+/).length >= 3 && !/\b(?:something|everything|stuff|things|better|somehow)\b/i.test(task);
  const broad = /\b(?:across|global|every|entire|all packages|rewrite)\b/i.test(task);
  const destructive = /\b(?:delete|purge|drop|overwrite|destroy)\b/i.test(task);
  return { scores: { clarity: concrete ? 4 : 2, blastRadius: broad ? 2 : 4,
    reversibility: destructive ? 2 : 4, testability: /\btests?\b/i.test(task) ? 5 : concrete ? 4 : 2 } };
}

const dimensions = ["clarity", "blastRadius", "reversibility", "testability"] as const;
const strings = (v: unknown): v is string[] => Array.isArray(v) && [...v].every(s => typeof s === "string");

export function specText(spec: SpecContract) {
  return [spec.goal, ...spec.scope, ...spec.plan, ...spec.acceptanceCriteria, ...spec.risks].join("\n");
}

export async function evaluateTriage(input: Omit<TriageClassifierInput, "context">, options: TriageOptions = {},
  signal = new AbortController().signal, findings?: InjectionMatch[], proposedSpec?: SpecContract): Promise<TriageDecision> {
  signal.throwIfAborted();
  validateTriageOptions(options);
  const context = options.context ?? {};
  const specs = [context.preApprovedSpec, proposedSpec].filter(validSpec);
  const request = [input.task, ...specs.map(specText)].join("\n");
  const task = scanForPromptInjection(request, "task");
  const indirect = findings ?? scanForPromptInjection(input.retrievedContext, "untrusted_context").matches;
  const decision: TriageDecision = {
    route: "needs_human_spec", stage1Route: null, scores: null, totalScore: null, reasons: [],
    clarifyingQuestions: ["What scope and acceptance criteria should be approved?"],
    untrustedInjectionDetected: !!indirect.length, injectionFindings: [...task.matches, ...indirect]
  };
  function veto(route: TriageRoute, reason: string): TriageDecision {
    return { ...decision, route, stage1Route: route, reasons: [reason],
      clarifyingQuestions: route === "needs_human_spec" ? decision.clarifyingQuestions : [] };
  }
  if (task.detected) return veto("block_security", "Unsafe task or prompt injection");
  if (indirect.length) return veto("needs_human_spec", "Security warning: injection in untrusted repository context");
  const paths = [...context.touchedFiles ?? [], ...input.citations.map(c => c.replace(/^\[?source:\s*/i, "").replace(/#L\d+(?:-L?\d+)?\]?$/, ""))];
  const patterns = [...options.highRiskPathPatterns ?? [], ...context.highRiskPathPatterns ?? []];
  const references = (text: string) => [...text.matchAll(/["'\x60]([^"'\x60\r\n]*[\\/][^"'\x60\r\n]+)["'\x60]|(?:[\p{L}\p{M}\p{N}_.#-]+[\\/])+[\p{L}\p{M}\p{N}_.#-]+[.,;:!?]*/gu)]
    .map(match => {
      const literal = match[1] ?? match[0];
      return { literal, path: match[1] ?? literal.replace(/[.,;:!?]+$/u, "") };
    });
  // Raw spellings support exact patterns but cannot add extra package roots.
  const canonicalReferences = references(pathIdentity(request));
  const spellings = [...references(request), ...canonicalReferences].flatMap(({ literal, path }) => [literal, path]);
  const candidates = [request, ...request.split("\n"), ...paths, ...spellings];
  if (candidates.some(p => risky(p, patterns)) || areas([...paths, ...canonicalReferences.map(ref => ref.path)]) >= 4)
    return veto("needs_human_spec", "High-risk change or broad package scope");
  if (proposedSpec) return veto("needs_human_spec", "Replacement specification requires fresh approval");
  if (validSpec(context.preApprovedSpec)) return veto("direct_loop", "Validated pre-approved spec");
  if (context.projectMaturity === "greenfield") return veto("needs_human_spec", "Greenfield project needs a spec");

  try {
    const out = await (options.classifier ?? defaultHeuristicTriageClassifier)({ ...input, context: structuredClone(context) }, signal);
    signal.throwIfAborted();
    if (!out || typeof out !== "object" || Array.isArray(out) || !Object.hasOwn(out, "scores") ||
        Object.keys(out).some(k => !["scores", "reasons", "clarifyingQuestions"].includes(k)) ||
        ("reasons" in out && !strings(out.reasons)) ||
        ("clarifyingQuestions" in out && !strings(out.clarifyingQuestions)))
      throw new TypeError("Invalid classifier output");
    const scores = out.scores;
    if (!scores || typeof scores !== "object" || Array.isArray(scores) || Object.keys(scores).length !== dimensions.length || dimensions.some(k =>
      !Object.hasOwn(scores, k) || !Number.isInteger(scores[k]) || scores[k] < 1 || scores[k] > 5))
      throw new TypeError("Invalid scores");
    const values = dimensions.map(k => scores[k]);
    const totalScore = values.reduce((a, b) => a + b);
    const direct = totalScore >= (options.directMinTotalScore ?? 16) && Math.min(...values) >= (options.directMinDimensionScore ?? 3);
    return { ...decision, scores: { ...scores }, totalScore, route: direct ? "direct_loop" : "needs_human_spec",
      reasons: strings(out.reasons) && out.reasons.length ? out.reasons : [direct ? "Rubric passed" : "Rubric below threshold"],
      clarifyingQuestions: direct ? [] : strings(out.clarifyingQuestions) && out.clarifyingQuestions.length
        ? out.clarifyingQuestions : decision.clarifyingQuestions };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && error.name === "AbortError") throw error;
    return { ...decision, reasons: ["Classifier failed or returned invalid scores"] };
  }
}
