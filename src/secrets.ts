// Keeps secrets away from the agent under test, and out of everything markscheme writes.
// The agent's output, traces and error messages are untrusted, so they are treated as places a secret can leak to.

/** Always removed from the agent's environment, unless the suite lists them in run.env_passthrough. */
const HIDDEN_NAMES: ReadonlySet<string> = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN"]);
/** Judge settings (MARKSCHEME_JUDGE*) and the GitHub Actions runtime (ACTIONS_*, which holds runtime tokens). */
const HIDDEN_PREFIXES: readonly string[] = ["MARKSCHEME_JUDGE", "ACTIONS_"];
/** Names that end in API_KEY, TOKEN, SECRET or PASSWORD, alone or after an underscore. */
const SECRET_SUFFIX = /(^|_)(API_KEY|TOKEN|SECRET|PASSWORD)$/i;

/** Names whose values are redacted from results, summaries and reports. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;
/** Shorter values are too likely to be ordinary words or flags ("true", "1") to redact safely. */
export const MIN_SECRET_LENGTH = 8;
export const REDACTED = "***";

/** True when a variable is removed from the agent's environment by default. */
export function isHiddenFromAgent(name: string): boolean {
  const upper = name.toUpperCase();
  return HIDDEN_NAMES.has(upper) || HIDDEN_PREFIXES.some((p) => upper.startsWith(p)) || SECRET_SUFFIX.test(name);
}

/** The environment the agent runs with: `base` without secret-looking variables, except those in `passthrough`. */
export function agentEnvironment(base: NodeJS.ProcessEnv, passthrough: readonly string[] = []): NodeJS.ProcessEnv {
  const allowed = new Set(passthrough);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && (allowed.has(name) || !isHiddenFromAgent(name))) env[name] = value;
  }
  return env;
}

/** Values of secret-looking variables (at least MIN_SECRET_LENGTH characters), longest first, without duplicates. */
export function secretValues(env: Record<string, string | undefined>): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && value.length >= MIN_SECRET_LENGTH && SECRET_NAME.test(name)) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Replaces every occurrence of each secret with "***". Longer secrets go first, so one that contains another is caught whole. */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  return out;
}

/** A copy of `value` with every string redacted, at any depth. Numbers, booleans and null are kept as they are. */
export function redactDeep<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redactText(v, secrets);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, inner]) => [k, walk(inner)]));
    return v;
  };
  return walk(value) as T;
}
