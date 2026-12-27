// The one place that says what makes an arm's results doubtful. `choose` refuses every arm with an entry here, and
// knows no list of its own. An error, a time-out or a refusal is not doubtful: it is a failure and scores 0.

import { loadUserConfig } from "../agents/config.ts";
import { isPlaceholderModel, type Arm } from "./arms.ts";
import type { Attempt } from "./run.ts";
import type { BenchArm, BenchCase } from "./schema.ts";

/** Without a provider, a context size such as [1m] or a "latest", and with one spelling of version numbers. */
const plain = (model: string): string =>
  model.toLowerCase().replace(/\[[^\]]*\]$/, "").replace(/^.*(?:\/|\banthropic\.)/, "").replace(/-v\d+(?::\d+)?$/, "").replace(/-latest$/, "").replace(/[.@]/g, "-");

/** True for a name that may lead to another model tomorrow: none at all, or an alias such as "opus" or "sonnet[1m]". */
export const isFloating = (model: string | undefined): boolean => model === undefined || !/\d/.test(plain(model)) || /-latest$/i.test(model);

const DATE = /-20\d{6}$/;

/** A full id must be the one that answered; a date only one side gives is ignored. An alias must be part of the name. */
export function modelMatches(asked: string, reported: string): boolean {
  const [a, r] = [plain(asked), plain(reported)];
  if (a === r || a === "default" || a === "best") return true;
  if (isFloating(a)) return a.split("-").every((word) => r.split(/[^a-z0-9]+/).includes(word));
  return DATE.test(a) !== DATE.test(r) && a.replace(DATE, "") === r.replace(DATE, "");
}

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** Why an arm's model or effort would not take effect, as far as that is known before a call. */
export function refusedSetting(arm: Arm, env: Record<string, string | undefined>): string | undefined {
  const { adapter, effort, model } = arm;
  if (adapter === "claude" && effort !== undefined && !CLAUDE_EFFORTS.includes(effort)) return `claude has no effort level "${effort}"; it has ${CLAUDE_EFFORTS.join(", ")}`;
  if (adapter === "gemini" && effort !== undefined) return "gemini has no effort setting";
  const command = adapter === "generic" ? loadUserConfig(env).generic?.command : undefined;
  if (command) {
    for (const [name, value] of [["model", model], ["effort", effort]] as const) {
      if (value !== undefined && !command.some((arg) => arg.includes(`{${name}}`))) return `the generic command has no {${name}} in it, so the ${name} would not be passed on`;
    }
  }
  return undefined;
}

/** True when a check gave no verdict, or its verdict is not from the judge this run asked for. */
const unsettled = (a: Attempt, judge: string | null): boolean =>
  (a.checks ?? []).some((k) => (k.status !== "pass" && k.status !== "fail") || (k.judged && (judge === null || judge === "none" || a.judge !== judge)));

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** True when the app stopped at a usage limit, by the reason the adapters give. */
export const atLimit = (reason: string | null): boolean => /usage limit/i.test(reason ?? "");
export const WAIT = "Wait until the limit resets, then run the same command again";

const SERVICE =
  /\bE(?:CONN\w+|NOTFOUND|AI_AGAIN|TIMEDOUT|NETUNREACH|HOSTUNREACH|PIPE)\b|\bnetwork\b|socket hang up|fetch failed|unable to connect|connection (?:error|refused|reset|closed|lost)|stream disconnected|overloaded|(?:service|temporarily) unavailable|internal server error|bad gateway|gateway time-?out|\b(?:error|status)\W{1,3}5\d\d\b/i;
/** True when every error of an arm reads like the network or the service, and not like the arm. */
export const serviceErrors = (a: Pick<BenchArm, "errorReasons">): boolean => a.errorReasons.length > 0 && a.errorReasons.every((e) => SERVICE.test(e.reason));

export interface KindWork {
  arm: Arm;
  planned: number;
  /** Attempts made at cases of this kind. */
  attempts: readonly Attempt[];
  cases: readonly BenchCase[];
  judge: string | null;
  /** Why no more attempts were made. */
  stopped?: string | undefined;
  /** Set when every attempt of the arm, over all kinds, ended in an error. */
  failed?: string | undefined;
  /** The change, when the app became another one while attempts ran. */
  moved?: string | undefined;
}

export function problemsOf(w: KindWork): string[] {
  const out: string[] = [];
  const because = (why: string | undefined) => (why ? ` (${why})` : "");
  const missing = w.planned - w.attempts.length;
  if (missing >= w.planned) return [`none of the ${w.planned} attempts were made${because(w.stopped)}`];
  if (missing > 0) out.push(`${missing} of ${w.planned} attempts ${missing === 1 ? "was" : "were"} not made${because(w.stopped)}`);
  if (w.failed !== undefined) out.push(`every attempt failed${because(w.failed)}`);

  if (w.moved !== undefined) out.push(`${w.moved} during the run, so its attempts may be from two versions`);

  const answered = w.attempts.filter((a) => a.status === "ok");
  const open = answered.filter((a) => unsettled(a, w.judge)).length;
  if (open > 0) out.push(`a check was not run or not judged on ${plural(open, "answer")}`);

  const named = answered.flatMap((a) => (a.model !== undefined && !isPlaceholderModel(a.model) ? [a.model] : []));
  const asked = w.arm.model;
  if (asked !== undefined) {
    const others = named.filter((m) => !modelMatches(asked, m));
    if (others.length > 0) out.push(`${asked} was asked for but ${[...new Set(others)].join(" and ")} answered ${others.length} of ${answered.length}`);
    const unnamed = answered.length - named.length;
    if (unnamed > 0) out.push(`${asked} was asked for but the app did not say which model gave ${plural(unnamed, "answer")}`);
  }
  const models = [...new Set(named)].sort();
  if (models.length > 1 && isFloating(asked)) out.push(`its answers came from more than one model: ${models.join(", ")}`);

  const ignored = answered.filter((a) => a.notApplied?.length);
  if (ignored.length > 0) out.push(`a setting was not applied on ${plural(ignored.length, "answer")}: ${ignored[0]!.notApplied![0]}`);
  const strayed = answered.filter((a) => a.outside?.length);
  if (strayed.length > 0) {
    const shown = strayed.slice(0, 3).map((a) => `${a.caseId} (${a.outside!.join(", ")})`).join(", ");
    out.push(`named a path in the suite's or project's own folder, or in another attempt's, on ${plural(strayed.length, "answer")}: ${shown}${strayed.length > 3 ? " and more" : ""}`);
  }

  const unscored = w.cases.filter((c) => c.quality === null).length;
  if (out.length === 0 && unscored > 0) out.push(`${plural(unscored, "case")} ${unscored === 1 ? "has" : "have"} no score`);
  return out;
}
