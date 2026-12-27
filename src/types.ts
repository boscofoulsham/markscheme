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
  /**
   * True when `input` is a frame built by markscheme (llm-rubric) whose untrusted parts are already
   * HTML-escaped, so the judge wraps it without escaping it again. Absent or false: `input` is raw
   * untrusted text and the judge escapes all of it.
   */
  inputEscaped?: boolean;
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
  /** Why the judge is not available (such as a key that is not set), when that is known up front. */
  readonly unavailableReason?: string;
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
  | "max-words"
  | "min-words"
  | "exit-code"
  | "no-em-dash"
  | "british-english"
  | "llm-rubric"
  | "retrieval"
  // v2.1 memory pack (src/assertions/memory.ts).
  | "stale-fact"
  | "privacy-leak"
  // v2 trajectory assertions on traces (src/assertions/trajectory.ts). Outcome checks stay primary;
  // these check the path the agent took and are secondary.
  | "tool-called"
  | "tool-not-called"
  | "tool-order"
  | "tool-args"
  | "step-budget"
  | "token-budget"
  | "cost-budget"
  | "latency-budget"
  | "no-loop"
  | "no-error-unhandled";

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
  /** v2: run this case k times (overrides the suite's repeat). */
  repeat?: number;
  /** v2: existing trace files or directories for this case (resolved against the suite file's directory). */
  traces?: string[];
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
  /**
   * envPassthrough (suite key run.env_passthrough): names of variables the agent may see even though they
   * look like secrets (API keys, tokens, judge settings), which are otherwise removed from its environment.
   * env (suite key run.env): "inherit" (the default, as in v1) passes markscheme's environment without
   * secret-looking variables; "minimal" passes only a short list (PATH, HOME, locale, temp folders and the like,
   * see src/secrets.ts) plus MARKSCHEME_* and envPassthrough.
   */
  run?: { command: string; timeoutMs?: number; cwd?: string; envPassthrough?: string[]; env?: "inherit" | "minimal" };
  cases: SuiteCase[];
  /** v2: run every case k times (default 1) for reliability metrics. */
  repeat?: number;
  /** v2: what the badge shows. Default "overall". "pass_hat_k" needs repeat > 1. */
  badge?: "overall" | "pass_hat_k";
  /** v2: gate judged checks on a calibration report (see markscheme calibrate). */
  calibration?: CalibrationRequirement;
  /**
   * v2 (suite key judge.escalate_to): spec of a stronger judge asked once when the first judge cannot decide
   * (verdict "unknown" for a calibrated rubric, "unclear" for a claim). Its answer replaces the first one.
   */
  judgeEscalateTo?: string;
}

/** Suite YAML: judge: { spec, calibration: <file or dir>, require_calibration: { min_tpr, min_tnr, allow_recorded } }. */
export interface CalibrationRequirement {
  /** calibration.json file, or a directory of them, resolved against the run's cwd (the suite file's directory). */
  path: string;
  /** Minimum test-split TPR and TNR. When both are absent the calibration must exist and be fresh, with no minimum. */
  minTpr?: number;
  minTnr?: number;
  /**
   * v2 (require_calibration.allow_recorded): accept a calibration made from recorded verdicts (judge.source
   * "verdicts-file") or with a mock judge (source "mock", or a judge id "mock" or "mock:<fixture>"). Anyone can write
   * such a file, so by default the gate accepts only live calibrations of a real judge.
   */
  allowRecorded?: boolean;
}

export interface CaseResult {
  caseId: string;
  output: string;
  exitCode: number | null;
  durationMs: number;
  /**
   * Every check. With repeat > 1 this holds the checks of every attempt, each id suffixed "@<attempt>"
   * and details.attempt set, so the run score is the mean over all attempts.
   */
  checks: CheckResult[];
  /** v2: the case input, kept so results can be reviewed and labelled. */
  input?: string;
  /** v2: one entry per attempt when the case ran more than once. */
  attempts?: AttemptResult[];
  /** v2: reliability over attempts (present when repeat > 1). */
  reliability?: CaseReliability;
  /** v2: tokens, estimated cost and latency, from traces (summed over attempts). */
  usage?: Usage;
  /** v2: trace files read for this case (all attempts): relative to the suite folder, else to the results folder, else `[suite traces: entry N]` and the path from the folder that entry names, else the file name with a note. Never absolute. */
  traceFiles?: string[];
  /**
   * v2: true when the agent printed more than the output cap (10 MB), so `output` holds only the first part. Checks
   * that need the whole output report an error. Absent when the output was complete. With repeat > 1 this is the
   * first attempt; each attempt carries its own flag.
   */
  outputTruncated?: boolean;
}

export interface AttemptResult {
  /** 1-based. */
  attempt: number;
  output: string;
  exitCode: number | null;
  durationMs: number;
  /** Mean score of this attempt's non-skipped checks (errors count 0); null if none ran. */
  score: number | null;
  /**
   * True when every non-skipped check passed and at least one ran; false when a check failed or errored.
   * null when no check ran (all were skipped, for example judged checks with no judge): such an attempt is
   * neither a pass nor a fail, and reliability and comparison leave it out.
   */
  passed: boolean | null;
  usage?: Usage;
  traceFiles?: string[];
  /** v2: true when this attempt's output was cut at the output cap (see CaseResult.outputTruncated). */
  outputTruncated?: boolean;
}

/** Token, cost and latency accounting. Costs are estimates from an editable price table. */
export interface Usage {
  llmCalls: number;
  toolCalls: number;
  /** All input tokens, cached ones included. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens read from a prompt cache (a part of inputTokens). Set when any LLM span reported it. */
  cacheReadTokens?: number;
  /** Input tokens written to a prompt cache (a part of inputTokens). Set when any LLM span reported it. */
  cacheWriteTokens?: number;
  /** Estimated USD, or null when a model in the trace has no price in the table. */
  costUsd: number | null;
  /** Always true: cost comes from a hand-maintained price table, not a bill. */
  costIsEstimate: true;
  /** Wall-clock span of the traces, or the command duration when there are none. */
  latencyMs: number;
  /** Models seen with no price in the table. */
  unpricedModels?: string[];
}

export interface CaseReliability {
  /** Attempts run. */
  n: number;
  /** Attempts that passed. */
  passes: number;
  passRate: number;
  /** Wilson 95% interval on passRate. */
  wilson: { lo: number; hi: number };
  /** k used for pass@k and pass^k (equals n). */
  k: number;
  /** Probability that at least one of k attempts passes (unbiased estimator). */
  passAtK: number;
  /** Probability that all k attempts pass (pass^k). */
  passHatK: number;
  meanScore: number | null;
  /** Sample variance of attempt scores (n - 1 denominator); null when n < 2. */
  scoreVariance: number | null;
  /** Attempts left out because no check ran in them (for example a judge-only case with no key). */
  skippedAttempts?: number;
}

export interface SuiteReliability {
  k: number;
  cases: number;
  /** Mean over cases of pass@k and pass^k. */
  passAtK: number;
  passHatK: number;
  /** Pass rate over all attempts, with a Wilson 95% interval. */
  passRate: number;
  wilson: { lo: number; hi: number };
  meanScore: number | null;
  scoreVariance: number | null;
  usage: Usage;
  /** Mean per attempt. */
  perAttempt: { costUsd: number | null; latencyMs: number; inputTokens: number; outputTokens: number };
  /** Interval for the pass rate that accounts for attempts of one case being alike (resamples whole cases). */
  passRateInterval?: { lo: number; hi: number; method: "case-bootstrap" };
  /** Attempts left out because no check ran in them. */
  skippedAttempts?: number;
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
  /** v2: present when repeat > 1 anywhere in the suite. */
  reliability?: SuiteReliability;
  /** v2: what the badge shows (default overall). */
  badgeMetric?: "overall" | "pass_hat_k";
  /** v2: the k of `run --repeat <k>`, when the command line overrode the suite's repeat. Rejudge checks attempt counts against it. */
  repeatOverride?: number;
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

// ---------------------------------------------------------------------------
// v2: traces (OTel GenAI JSONL and Claude Code / Agent SDK transcripts), normalised
// ---------------------------------------------------------------------------

export type SpanKind = "llm" | "tool" | "agent" | "other";

export interface TraceSpan {
  /** Span id (OTel) or tool_use id / message id (transcripts). */
  id: string;
  parentId?: string;
  kind: SpanKind;
  /** OTel span name, or "chat <model>" / "execute_tool <name>" for transcripts. */
  name: string;
  /** Unix milliseconds; null when the source has no timing. */
  startMs: number | null;
  endMs: number | null;
  /** gen_ai.request.model or the transcript's message.model. */
  model?: string;
  provider?: string;
  /** All input tokens, cached ones included (as OTel gen_ai.usage.input_tokens). */
  inputTokens?: number;
  outputTokens?: number;
  /** Input tokens read from the provider's prompt cache. A part of inputTokens, never added to it. */
  cacheReadTokens?: number;
  /** Input tokens written to the provider's prompt cache. A part of inputTokens, never added to it. */
  cacheWriteTokens?: number;
  tool?: {
    name: string;
    callId?: string;
    /** Recorded arguments: parsed JSON, or the value as given. Left out when not recorded, or when they are text that is not JSON. */
    args?: unknown;
    /** Result text, truncated to 4,000 characters. Untrusted data: never executed or followed. */
    result?: string;
  };
  /** error.type, or the tool_result is_error text. Null or absent means no error. */
  error?: string | null;
}

export interface Trace {
  /** trace_id, or the transcript's sessionId, or the file name. */
  id: string;
  format: "otel-genai" | "claude-code";
  file?: string;
  /** In start-time order (file order breaks ties and orders untimed spans). */
  spans: TraceSpan[];
}

// ---------------------------------------------------------------------------
// v2: labels (review UI writes them, calibrate and export-cases read them)
// ---------------------------------------------------------------------------

export interface LabelRecord {
  schema: "markscheme.label/v1";
  /** Stable item id, e.g. "case:greets@2" or a trace id. */
  id: string;
  input?: string;
  output: string;
  /** Human verdict; null while unlabelled (unlabelled items feed the corrected pass rate). */
  label: "pass" | "fail" | null;
  /** Why it failed, in the reviewer's words (used as few-shot critique and in exported cases). */
  critique?: string;
  /** Free-text open-coding notes. */
  notes?: string;
  /** Failure modes assigned by markscheme taxonomy or by hand. */
  failureModes?: string[];
  source?: { kind: "results" | "traces" | "manual"; file?: string; caseId?: string; attempt?: number };
  labeller?: string;
  ts: string;
}

/** One recorded judge verdict, for calibrate --verdicts. */
export interface VerdictRecord {
  id: string;
  verdict: "pass" | "fail" | "unknown";
  reason?: string;
  /** Who produced it, e.g. "anthropic:claude-haiku-5-5". */
  judge?: string;
}

// ---------------------------------------------------------------------------
// v2: judge calibration report (markscheme calibrate writes calibration.json)
// ---------------------------------------------------------------------------

export interface ClassifierMetrics {
  n: number;
  /** Positive class is "pass": tp = judge pass and human pass. Unknown verdicts count as judge fail. */
  tp: number;
  fp: number;
  tn: number;
  fn: number;
  unknown: number;
  /** P(judge pass | human pass); null when there are no human passes. */
  tpr: number | null;
  /** P(judge fail | human fail); null when there are no human fails. */
  tnr: number | null;
  accuracy: number | null;
  kappa: number | null;
}

export interface CalibrationReport {
  schema: "markscheme.calibration/v1";
  createdAt: string;
  harnessVersion: string;
  rubric: { id: string; sha256: string; file?: string };
  /** source: "live" for a model judge run by calibrate, "mock" for a mock judge (answers from a fixture file), "verdicts-file" for --verdicts. */
  judge: { id: string; source: "live" | "mock" | "verdicts-file"; verdictsFile?: string };
  labels: { file: string; sha256: string; labelled: number; unlabelled: number };
  split: { seed: number; fractions: { train: number; dev: number; test: number }; counts: { train: number; dev: number; test: number } };
  /** Train-split examples placed in the judge prompt. */
  fewShot: Array<{ id: string; input?: string; output: string; label: "pass" | "fail"; critique?: string }>;
  metrics: { dev: ClassifierMetrics; test: ClassifierMetrics };
  /** Bias-corrected pass rate on the unlabelled items (Rogan-Gladen), with a bootstrap 95% interval. */
  correctedPassRate: {
    observed: number;
    corrected: number;
    lo: number;
    hi: number;
    n: number;
    iterations: number;
    method: "rogan-gladen-bootstrap";
  } | null;
  /** Plain-language warnings, e.g. "test split has only 4 human fails; TNR is unreliable". */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// v2: CLI plumbing shared by command modules
// ---------------------------------------------------------------------------

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  cwd: string;
}

/** A v2 command module: parses its own arguments and returns an exit code (0 ok, 1 failed gate, 2 usage). */
export type CommandHandler = (args: string[], io: CliIo) => Promise<number>;
