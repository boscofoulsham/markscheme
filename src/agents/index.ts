// One way in to every lab's agent CLI. Code outside src/agents/ uses only this and types.ts.

import { UsageError } from "../errors.ts";
import { createAntigravityAdapter } from "./antigravity.ts";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { loadUserConfig } from "./config.ts";
import { fakeFromEnvironment } from "./fake.ts";
import { createGeminiAdapter } from "./gemini.ts";
import { createGenericAdapter } from "./generic.ts";
import { detectHostLab } from "./lab.ts";
import { isSearchPath } from "../util/start-variables.ts";
import type { AdapterId, AgentAdapter, Lab, SignIn } from "./types.ts";
import type { CheckerInfo } from "../verify/types.ts";

export { createFakeAdapter, type FakeAdapter, type FakeAnswer, type FakeOptions } from "./fake.ts";
export { loadUserConfig } from "./config.ts";
export { detectHostLab, labOf } from "./lab.ts";
export { accountHome, ignoredNote, setupNote, trustedEnvironment, useEnvironment } from "./trusted.ts";
export type * from "./types.ts";

type Env = Record<string, string | undefined>;

const FACTORIES: Record<AdapterId, (env: Env, avoid?: readonly string[]) => AgentAdapter> = {
  claude: createClaudeAdapter,
  codex: createCodexAdapter,
  gemini: createGeminiAdapter,
  antigravity: createAntigravityAdapter,
  generic: createGenericAdapter,
  fake: fakeFromEnvironment,
};

/** Nothing inside the folders in `avoid` is ever run as the checker: pass the repository under check. */
export function getAdapter(id: string, env: Env, avoid: readonly string[] = []): AgentAdapter {
  if (!Object.hasOwn(FACTORIES, id)) throw new UsageError(`unknown checker "${id.slice(0, 40)}"; use one of ${Object.keys(FACTORIES).join(", ")}`);
  // The generic command may itself be a Python or Ruby program, and these would load the repository's code into it.
  const own = id === "generic" ? Object.fromEntries(Object.entries(env).filter(([name]) => !isSearchPath(name))) : env;
  return FACTORIES[id as AdapterId](own, avoid);
}

/** The adapters to choose from: every lab's, and the generic one when the user has set it up. */
export function createAdapters(env: Env, avoid: readonly string[] = []): AgentAdapter[] {
  const config = loadUserConfig(env);
  const ids: AdapterId[] = ["claude", "codex", "gemini", "antigravity", ...(config.generic || config.error ? (["generic"] as const) : [])];
  return ids.map((id) => getAdapter(id, env, avoid));
}

/** "codex" or "codex:gpt-6.3-astra". The model is everything after the first colon, which may hold more colons. */
export function parseCheckerSpec(spec: string): { id: AdapterId; model?: string } {
  const text = spec.trim();
  const colon = text.indexOf(":");
  const id = colon === -1 ? text : text.slice(0, colon);
  if (!Object.hasOwn(FACTORIES, id)) throw new UsageError(`unknown checker "${id.slice(0, 40)}"; use auto, none or one of ${Object.keys(FACTORIES).join(", ")}`);
  if (colon === -1) return { id: id as AdapterId };
  const model = text.slice(colon + 1).trim();
  if (!model) throw new UsageError(`checker "${text.slice(0, 80)}" names no model after the colon`);
  return { id: id as AdapterId, model };
}

export interface CheckerCandidate {
  adapter: AgentAdapter;
  model?: string;
  independence: CheckerInfo["independence"];
}

export interface PickedCheckers {
  /** Best first. When one is skipped at run time, try the next. */
  candidates: CheckerCandidate[];
  skipped: { id: string; reason: string }[];
}

/**
 * "other-lab" only when both labs are known and differ. Otherwise the weaker "same-lab-fresh-session", which also
 * stands for a builder or checker whose lab is not known: independence is never claimed on a guess.
 */
export function independenceOf(checker: { lab: Lab; labKnown?: boolean }, builder: Lab | undefined): CheckerInfo["independence"] {
  return builder && checker.labKnown !== false && builder !== checker.lab ? "other-lab" : "same-lab-fresh-session";
}

async function signInOf(adapter: AgentAdapter): Promise<SignIn> {
  try {
    return await adapter.signIn();
  } catch {
    return { state: "unknown", reason: "the sign-in check failed" };
  }
}

export interface PickOptions {
  env: Env;
  spec?: string;
  builderLab?: Lab;
  /** Used instead of the real ones, by tests. */
  adapters?: AgentAdapter[];
  /** Folders whose programs are never run as the checker. */
  avoid?: readonly string[];
  /** Set by the stop hook and the MCP server: there the stand-in checker would only ever be a way to cheat. */
  refuseFake?: boolean;
}

export async function pickCheckers(opts: PickOptions): Promise<PickedCheckers> {
  const { env } = opts;
  // "auto" defers to what the user configured, so a caller that passes it by default does not hide that setting.
  const asked = [opts.spec, env.MARKSCHEME_CHECKER].map((s) => s?.trim()).find((s) => s && s !== "auto");
  let chosen = asked;
  if (!chosen) {
    const config = loadUserConfig(env);
    // A broken config may have named a checker; choosing another without saying so would ignore the user.
    if (config.error && !config.checker) throw new UsageError(config.error);
    chosen = config.checker ?? "auto";
  }
  if (chosen === "none") return { candidates: [], skipped: [{ id: "none", reason: "the checker is set to none" }] };
  const builder = opts.builderLab ?? detectHostLab(env);

  if (chosen !== "auto") {
    const { id, model } = parseCheckerSpec(chosen);
    if (id === "fake" && opts.refuseFake && !opts.adapters) return { candidates: [], skipped: [{ id, reason: "the fake checker is for tests and is refused here" }] };
    const adapter = opts.adapters ? opts.adapters.find((a) => a.id === id) : getAdapter(id, env, opts.avoid);
    if (!adapter) return { candidates: [], skipped: [{ id, reason: "this checker is not available here" }] };
    const signIn = await signInOf(adapter);
    if (signIn.state === "not_installed" || signIn.state === "not_signed_in") return { candidates: [], skipped: [{ id, reason: signIn.reason }] };
    const use = model ?? adapter.checkerModel;
    return { candidates: [{ adapter, ...(use ? { model: use } : {}), independence: independenceOf(adapter, builder) }], skipped: [] };
  }

  const adapters = opts.adapters ?? createAdapters(env, opts.avoid);
  const checked = await Promise.all(adapters.map(async (adapter) => ({ adapter, signIn: await signInOf(adapter) })));
  const skipped: PickedCheckers["skipped"] = [];
  const usable: (CheckerCandidate & { rank: number[] })[] = [];
  for (const { adapter, signIn } of checked) {
    if (signIn.state === "not_installed" || signIn.state === "not_signed_in") {
      skipped.push({ id: adapter.id, reason: signIn.reason });
      continue;
    }
    const independence = independenceOf(adapter, builder);
    // Another lab first; then sure sign-ins before uncertain ones; then adapters that have been run live.
    const rank = [independence === "other-lab" ? 0 : 1, signIn.state === "ready" ? 0 : 1, adapter.provenLive ? 0 : 1];
    usable.push({ adapter, independence, rank });
  }
  usable.sort((a, b) => a.rank.reduce((order, value, i) => order || value - b.rank[i]!, 0));
  return { candidates: usable.map(({ adapter, independence }) => ({ adapter, ...(adapter.checkerModel ? { model: adapter.checkerModel } : {}), independence })), skipped };
}
