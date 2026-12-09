// Shared contracts for markscheme. Every module imports from here; change with care.
// Owner: lead. Builders must not edit this file; ask the lead instead.

/** Outcome of a single check. `skipped` is never counted as a pass. */
export type Status = "pass" | "fail" | "skipped" | "error";

export interface CheckResult {
  /** Stable id, e.g. "case:greets/contains#0" or "copy:em-dash". */
  id: string;
  /** Check kind, e.g. "contains", "no-em-dash", "llm-rubric", "claim". */
  kind: string;
  status: Status;
  /** 0..1. For pass/fail checks: 1 or 0. Ignored when status is skipped or error. */
  score: number;
  /** Relative weight in aggregate scores. Default 1. */
  weight: number;
  /** True when the check needed an LLM judge. Judge and deterministic scores are reported separately. */
  judged: boolean;
  /** One line, human readable. */
  message: string;
  /** Optional location for copy checks. */
  location?: { file: string; line: number; column?: number };
  details?: Record<string, unknown>;
}

export interface ScoreSummary {
  /** Weighted mean over deterministic checks with status pass/fail/error (error scores 0). Null if none. */
  deterministic: number | null;
  /** Weighted mean over judged checks with status pass/fail/error. Null if none ran. */
  judged: number | null;
  /** Weighted mean over all non-skipped checks. Null if nothing ran. */
  overall: number | null;
  counts: Record<Status, number>;
  /** Number of judged checks that were skipped (for example, no API key). */
  judgeSkipped: number;
}

// ---------------------------------------------------------------------------
// Judge (LLM-as-judge), provider agnostic
// ---------------------------------------------------------------------------

export type JsonSchema = Record<string, unknown>;

export interface JudgeRequest {
  /** Stable id of the rubric (file name or slug); part of the cache key. */
  rubricId: string;
  /** Full rubric / instructions text (system prompt). */
  rubric: string;
  /** The material to judge (user content). Treated as untrusted data by the judge prompt. */
  input: string;
  /** JSON schema the answer must satisfy (objects use additionalProperties: false). */
  schema: JsonSchema;
  maxTokens?: number;
}

export interface JudgeUsage {
  inputTokens: number;
  outputTokens: number;
}

export type JudgeResponse<T> =
  | { status: "ok"; output: T; model: string; cached: boolean; usage?: JudgeUsage }
  | { status: "skipped"; reason: string }
  | { status: "error"; reason: string; model?: string };

export interface Judge {
  /** e.g. "anthropic:claude-haiku-5-5", "openai-compatible:gpt-x", "mock". */
  readonly id: string;
  /** False when no API key is configured; callers then mark judged checks as skipped. */
  available(): boolean;
  judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>>;
}

// ---------------------------------------------------------------------------
// Loop (a): suite config for agent repos (markscheme.yml)
// ---------------------------------------------------------------------------

export type AssertionType =
  | "contains"
  | "not-contains"
  | "icontains"
  | "regex"
  | "not-regex"
  | "equals"
  | "is-json"
  | "json-schema"
  | "max-length"
  | "min-length"
  | "exit-code"
  | "no-em-dash"
  | "british-english"
  | "llm-rubric"
  | "retrieval";

export interface Assertion {
  type: AssertionType;
  /** String, number or object depending on type (e.g. JSON schema for json-schema). */
  value?: unknown;
  weight?: number;
  /** Optional label for reports. */
  name?: string;
}

/** Retrieval metrics (standard IR definitions, binary relevance). See src/assertions/retrieval.ts. */
export type RetrievalMetric = "recall_at_k" | "mrr" | "ndcg_at_k";

/**
 * Normalised value of a `type: retrieval` assertion. The agent prints {"results":[{"id":"..."},...]}
 * on stdout, best first. Ids are opaque strings compared exactly.
 */
export interface RetrievalSpec {
  /** Relevant ids. At least one; duplicates removed. */
  expected: string[];
  /** Cut-off for recall_at_k and ndcg_at_k. MRR uses the full ranked list. */
  k: number;
  /** Metrics to compute and score, in order. */
  metrics: RetrievalMetric[];
  /** Minimum value per metric for the check to pass. */
  min: Record<RetrievalMetric, number>;
}

/** Mean retrieval metrics over every retrieval check that ran. Errored checks (e.g. timeouts) count as zero. */
export interface RetrievalSummary {
  checks: number;
  /** Checks that errored (agent timed out or could not start) and were counted as zero. */
  errored: number;
  /** The k used, or null when cases used different values. */
  k: number | null;
  recall_at_k: number;
  mrr: number;
  ndcg_at_k: number;
}

export interface SuiteCase {
  id: string;
  /** Passed to the command via the MARKSCHEME_INPUT env var and stdin. */
  input: string;
  /** Alternative to running a command: a fixed output (useful for snapshot suites and tests). */
  output?: string;
  vars?: Record<string, string>;
  assert: Assertion[];
}

export interface SuiteConfig {
  version: 1;
  name: string;
  /** Overall score in 0..1 needed to pass CI. */
  threshold: number;
  /** e.g. "anthropic:claude-haiku-5-5". Omit for deterministic only. */
  judge?: string;
  /** When true, a skipped judge fails the run (use on the default branch). */
  requireJudge?: boolean;
  run?: { command: string; timeoutMs?: number; cwd?: string };
  cases: SuiteCase[];
}

export interface CaseResult {
  caseId: string;
  output: string;
  exitCode: number | null;
  durationMs: number;
  checks: CheckResult[];
}

export interface RunResult {
  schema: "markscheme.run/v1";
  suite: string;
  startedAt: string;
  finishedAt: string;
  harnessVersion: string;
  judge: { id: string | null; available: boolean };
  threshold: number;
  passed: boolean;
  /** Why the run failed, if it did (threshold, judge required but skipped, config error). */
  failureReasons: string[];
  summary: ScoreSummary;
  cases: CaseResult[];
  /** Present when the suite has retrieval checks. A new optional key; the schema string stays v1 because v1 readers ignore it. */
  retrieval?: RetrievalSummary;
}

/** shields.io endpoint badge JSON. */
export interface ShieldsBadge {
  schemaVersion: 1;
  label: string;
  message: string;
  color: string;
  isError?: boolean;
}

// ---------------------------------------------------------------------------
// Loop (b): agent handbacks and outcomes (JSONL, one object per line)
// ---------------------------------------------------------------------------

export interface TestRun {
  command: string;
  result: "pass" | "fail" | "not_run";
  summary?: string;
}

export interface Handback {
  schema: "markscheme.handback/v1";
  /** Unique id, e.g. "hb_2026-12-05_a1b2c3". */
  id: string;
  /** ISO 8601 timestamp. */
  ts: string;
  /** Agent or tool, e.g. "claude-code", "claude-ai", "grok". */
  agent: string;
  /** Model id, e.g. "claude-opus-5-5". */
  model: string;
  /** Free-text client label (e.g. "claude-work"). */
  client?: string;
  repo?: string;
  task: string;
  /** Claims the agent made when handing back, one per item ("all tests pass", "fixed the login bug"). */
  claims: string[];
  tests_run: TestRun[];
  files_changed?: string[];
  commit?: string;
}

export type OutcomeKind = "accepted" | "bug" | "rework" | "revert" | "claim_false";

export interface Outcome {
  schema: "markscheme.outcome/v1";
  handback_id: string;
  ts: string;
  kind: OutcomeKind;
  severity?: "low" | "medium" | "high";
  note?: string;
}

export interface HandbackScore {
  handbackId: string;
  agent: string;
  model: string;
  /** 0..1, or null while pending (no outcome and still inside the observation window). */
  score: number | null;
  pending: boolean;
  checks: CheckResult[];
}

/** A lesson ready to append to memory (topics/agent-lessons.md). */
export interface Lesson {
  /** The fact, one line, no trailing tag. */
  text: string;
  /** Formatted memory line: "- [observed] <text> <!-- by:markscheme at:YYYY-MM-DD -->". */
  line: string;
  /** Evidence: handback ids. */
  evidence: string[];
  agent: string;
  model: string;
}

export interface WeeklyReport {
  schema: "markscheme.weekly/v1";
  /** ISO week, e.g. "2026-W49". */
  week: string;
  generatedAt: string;
  byAgentModel: Array<{
    agent: string;
    model: string;
    handbacks: number;
    scored: number;
    meanScore: number | null;
    bugRate: number;
    reworkRate: number;
    unverifiedClaimRate: number;
  }>;
  lessons: Lesson[];
  markdown: string;
}

// ---------------------------------------------------------------------------
// Loop (c): copy and claims
// ---------------------------------------------------------------------------

export interface SourceEntry {
  id: string;
  title: string;
  url?: string;
  /** The text the claim must be supported by (abstract, excerpt or summary written by a human). */
  text: string;
}

export interface Claim {
  id: string;
  text: string;
  file: string;
  line: number;
}

export type ClaimVerdict = "supported" | "partially_supported" | "unsupported" | "contradicted" | "unclear";

export interface ClaimResult {
  claim: Claim;
  verdict: ClaimVerdict | null;
  sourceId?: string;
  quote?: string;
  /** True when the quote appears verbatim (after whitespace normalisation) in the cited source. */
  quoteVerified: boolean;
  reasoning?: string;
  check: CheckResult;
}
