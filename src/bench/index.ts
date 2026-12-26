// `markscheme bench` and `markscheme choose`.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { getAdapter } from "../agents/index.ts";
import { currentRepositories, isUnder, systemPath } from "../agents/program.ts";
import type { AdapterId, AgentAdapter } from "../agents/types.ts";
import { loadCalibrationGate } from "../assertions/rubric.ts";
import { loadSuite, MAX_REPEAT } from "../config.ts";
import { UsageError } from "../errors.ts";
import { createJudge } from "../judge/index.ts";
import type { CliIo } from "../types.ts";
import { accountHome } from "../util/account.ts";
import { changesStart } from "../util/start-variables.ts";
import { measured } from "./analyse.ts";
import { appIdentity, filesNamed } from "./app.ts";
import { loadArms, loadKinds } from "./arms.ts";
import { chooseArm, type Choice } from "./choose.ts";
import { refusedSetting } from "./problems.ts";
import { renderBench } from "./report.ts";
import { runBench, type BenchOptions } from "./run.ts";
import { parseBench } from "./schema.ts";
import { writeResult } from "./store.ts";
import { projectFolders } from "./workspace.ts";

export interface BenchDeps {
  /** Injected by tests; the real adapters otherwise. */
  getAdapter?: (id: AdapterId, env: CliIo["env"]) => AgentAdapter;
  appIdentity?: (id: AdapterId, env: CliIo["env"]) => Promise<string | null>;
  filesNamed?: (env: CliIo["env"]) => Record<string, string>;
}

function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
  } catch (err) {
    throw new UsageError((err as Error).message.split("\n")[0]!);
  }
}

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value === "") throw new UsageError(`${flag} is required`);
  return value;
}

function numberFlag(value: string | undefined, flag: string, fallback: number, min: number, max: number, wholeOnly = true): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || (wholeOnly && !Number.isInteger(n)) || n < min || n > max) {
    throw new UsageError(`${flag} must be a ${wholeOnly ? "whole " : ""}number from ${min} to ${max}`);
  }
  return n;
}

/** Variables that would lead an agent from its copy back to the suite or the project, or set an effort no arm asked for. */
const KEPT_FROM_AGENTS = /^(CLAUDE_CODE_EFFORT_LEVEL|PWD|OLDPWD|INIT_CWD|CLAUDE_PROJECT_DIR|npm_package_.*|npm_lifecycle_.*|npm_config_local_prefix)$/;

const BENCH_HELP = `markscheme bench --suite <markscheme.yml or its folder> --arms <arms.yml>

  --suite <file|folder>  the cases
  --arms <file>          the apps, models, effort levels and skills to compare
  --kinds <file>         case id to job kind (default: kinds.yml beside the suite)
  --repeat <k>           attempts per case and arm (default: the suite's repeat, or 1)
  --concurrency <n>      attempts at once (default 2)
  --seed <n>             seed of the order and the intervals (default 1)
  --timeout <seconds>    limit for one attempt (default 600)
  --judge <spec>         judge for llm-rubric checks, or none; MARKSCHEME_JUDGE outranks it
  --out <folder>         where bench.json, bench.md and the attempts go (default .markscheme/bench);
                         one comparison each; run the same command again to
                         fill in attempts that never started or were cut off
  --json                 print bench.json

It runs on your own sign-ins and spends real usage. Arms that are not signed in are skipped, never ranked.
See docs/bench.md.
`;
const CHOOSE_HELP = `markscheme choose --bench <bench.json> --kind <job kind>

  --prefer quality|speed|tokens   what decides between arms that tie on quality
  --min-quality <0 to 1>          leave out arms below this
  --available <claude,codex>      only these apps
  --not-lab <lab>                 leave out one lab, for example the builder's
  --json                          the answer as JSON, for longrun

See docs/bench.md.
`;

export async function cmdBench(args: string[], io: CliIo, deps: BenchDeps = {}): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(BENCH_HELP);
    return 0;
  }
  const v = parse(args, {
    suite: { type: "string" },
    arms: { type: "string" },
    kinds: { type: "string" },
    repeat: { type: "string" },
    out: { type: "string" },
    concurrency: { type: "string" },
    seed: { type: "string" },
    timeout: { type: "string" },
    judge: { type: "string" },
    json: { type: "boolean" },
  });
  const given = resolve(io.cwd, required(v.suite, "--suite <markscheme.yml>"));
  const suiteFile = existsSync(given) && statSync(given).isDirectory() ? join(given, "markscheme.yml") : given;
  const armsFile = resolve(io.cwd, required(v.arms, "--arms <arms.yml>"));
  const suiteDir = dirname(suiteFile);
  const suite = await loadSuite(suiteFile);
  const kindsFile = v.kinds === undefined ? join(suiteDir, "kinds.yml") : resolve(io.cwd, v.kinds);
  const kinds = loadKinds(kindsFile, v.kinds !== undefined);
  const unknown = [...kinds.keys()].filter((id) => !suite.cases.some((c) => c.id === id));
  if (unknown.length > 0) io.stderr(`warning: ${kindsFile} names cases that are not in the suite: ${unknown.join(", ")}\n`);
  const outDir = resolve(io.cwd, v.out ?? ".markscheme/bench");
  const get = deps.getAdapter ?? getAdapter;
  // A program or a git setting from the project must reach neither an agent nor the judge.
  const avoid = [...projectFolders(suiteDir), resolve(io.cwd), ...currentRepositories()].filter((dir) => !isUnder([dir], accountHome()));
  const env = Object.fromEntries(Object.entries(io.env).filter(([name]) => !changesStart(name)));
  if (env.PATH !== undefined) env.PATH = systemPath(env, avoid);
  // A benched agent must not set off a stop hook of ours, which would spend usage checking it.
  const agentEnv = { ...Object.fromEntries(Object.entries(env).filter(([name]) => !KEPT_FROM_AGENTS.test(name))), MARKSCHEME_CHECKING: "1" };
  // Injected adapters are not the apps on this machine, so they have no version to look up.
  const identity = deps.appIdentity ?? (deps.getAdapter ? async () => null : appIdentity);
  const files = deps.filesNamed ?? (deps.getAdapter ? () => ({}) : filesNamed);

  const arms = loadArms(armsFile);
  for (const arm of arms) {
    const refused = refusedSetting(arm, agentEnv);
    if (refused) throw new UsageError(`${armsFile}: arm "${arm.id}": ${refused}`);
  }
  const own = suite.cases.filter((c) => c.repeat !== undefined).map((c) => c.id);
  if (own.length > 0) io.stderr(`warning: the repeat set on ${own.join(", ")} is not used; every case gets the same number of attempts (--repeat)\n`);
  const options: BenchOptions = {
    suite,
    suiteDir,
    suiteFile,
    arms,
    kinds,
    outDir,
    repeat: numberFlag(v.repeat, "--repeat", suite.repeat ?? 1, 1, MAX_REPEAT),
    seed: numberFlag(v.seed, "--seed", 1, 0, 2 ** 31),
    concurrency: numberFlag(v.concurrency, "--concurrency", 2, 1, 16),
    timeoutMs: numberFlag(v.timeout, "--timeout", 600, 1, 7200, false) * 1000,
    getAdapter: (id) => get(id, agentEnv),
    appIdentity: (id) => identity(id, agentEnv),
    filesNamed: () => (arms.some((a) => a.adapter === "generic") ? files(agentEnv) : {}),
    progress: (line) => io.stderr(`${line}\n`),
  };
  if (suite.cases.some((c) => c.assert.some((a) => a.type === "llm-rubric"))) {
    options.judge = createJudge(v.judge ?? suite.judge, env);
    if (suite.calibration) options.calibration = loadCalibrationGate(suite.calibration, suiteDir);
  }

  const bench = await runBench(options);
  const report = renderBench(bench);
  writeResult(outDir, bench, report);
  io.stdout(v.json === true ? `${JSON.stringify(bench)}\n` : `${report}\nWritten: ${join(outDir, "bench.json")} and bench.md\n`);
  if (bench.arms.some(measured)) return 0;
  io.stderr("no arm could be measured\n");
  return 1;
}

function renderChoice(c: Choice): string {
  const picked = c.adapter === null ? "no choice" : [c.adapter, c.model ?? "default model", ...(c.effort ? [`effort ${c.effort}`] : []), ...(c.skill ? [`skill ${c.skill}`] : [])].join(", ");
  const lines = [`${c.kind}: ${picked} (confidence ${c.confidence}: quality ${c.confidenceQuality}${c.confidenceCost === null ? "" : `, time or tokens ${c.confidenceCost}`})`, c.reason, ...(c.judge === null ? [] : [`Judge: ${c.judge}`]), ...c.alternatives.map((a) => `  ${a.arm}: ${a.reason}`)];
  return `${lines.join("\n")}\n`;
}

/** Exit 0 with a choice, 1 when the evidence gives none. */
export async function cmdChoose(args: string[], io: CliIo): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(CHOOSE_HELP);
    return 0;
  }
  const v = parse(args, {
    bench: { type: "string" },
    kind: { type: "string" },
    prefer: { type: "string" },
    "min-quality": { type: "string" },
    available: { type: "string" },
    "not-lab": { type: "string" },
    json: { type: "boolean" },
  });
  const file = resolve(io.cwd, required(v.bench, "--bench <bench.json>"));
  const kind = required(v.kind, "--kind <job kind>");
  const prefer = v.prefer ?? "quality";
  if (prefer !== "quality" && prefer !== "speed" && prefer !== "tokens") throw new UsageError("--prefer must be quality, speed or tokens");
  const list = v.available?.split(",").map((s) => s.trim()).filter(Boolean);
  const notLab = v["not-lab"];
  if (notLab !== undefined && !["anthropic", "openai", "google", "other"].includes(notLab)) throw new UsageError("--not-lab must be anthropic, openai, google or other");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new UsageError(`cannot read the bench file ${file}: ${(err as Error).message}`);
  }
  const choice = chooseArm(parseBench(text, file), {
    kind,
    prefer,
    minQuality: numberFlag(v["min-quality"], "--min-quality", 0.8, 0, 1, false),
    ...(list === undefined ? {} : { available: list }),
    ...(notLab === undefined ? {} : { notLab }),
  });
  io.stdout(v.json === true ? `${JSON.stringify(choice, null, 2)}\n` : renderChoice(choice));
  return choice.confidence === "none" ? 1 : 0;
}
