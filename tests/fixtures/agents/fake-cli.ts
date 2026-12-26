// Stands in for a lab's CLI in tests: an executable that records argv, environment, working folder and stdin, then
// answers from a list of rules. Not a copy of any CLI's behaviour; the recorded real outputs are the JSON files here.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Rule {
  /** Matches when this text is among the arguments joined with spaces. Absent: matches anything. */
  match?: string;
  /** Matches when stdin contains this text. */
  stdin?: string;
  stdout?: string;
  stderr?: string;
  code?: number;
  /** Written to the path that follows -o, as codex writes its last message. */
  lastMessage?: string;
}

export interface Call {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  stdin: string;
  /** Contents of side files, read while they still exist. */
  schemaFile?: string;
  settingsFile?: string;
}

export interface FakeCli {
  path: string;
  calls(): Call[];
}

const SCRIPT = `
const fs = require("node:fs");
const argv = process.argv.slice(2);
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  const stdin = Buffer.concat(chunks).toString("utf8");
  const call = { argv, env: process.env, cwd: process.cwd(), stdin };
  const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  if (after("--output-schema")) call.schemaFile = fs.readFileSync(after("--output-schema"), "utf8");
  const settings = process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  if (settings && fs.existsSync(settings)) call.settingsFile = fs.readFileSync(settings, "utf8");
  fs.appendFileSync(RECORD, JSON.stringify(call) + "\\n");
  const line = argv.join(" ");
  const rule = RULES.find((r) => (r.match === undefined || line.includes(r.match)) && (r.stdin === undefined || stdin.includes(r.stdin)));
  if (!rule) { process.stderr.write("fake cli: no rule for " + line); process.exit(99); }
  if (rule.lastMessage !== undefined && after("-o")) fs.writeFileSync(after("-o"), rule.lastMessage);
  process.stdout.write(rule.stdout || "");
  process.stderr.write(rule.stderr || "");
  process.exitCode = rule.code || 0;
});
`;

export function fakeCli(folder: string, name: string, rules: Rule[]): FakeCli {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  const record = join(dirname(path), `${name}.calls.jsonl`);
  writeFileSync(path, `#!${process.execPath}\nconst RECORD = ${JSON.stringify(record)};\nconst RULES = ${JSON.stringify(rules)};\n${SCRIPT}`);
  chmodSync(path, 0o755);
  return {
    path,
    calls: () => (existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call) : []),
  };
}

/** A real CLI's recorded behaviour as a rule. */
export function recorded(name: string, match?: string): Rule {
  const data = JSON.parse(readFileSync(new URL(`./${name}.json`, import.meta.url), "utf8")) as { code: number; stdout: string; stderr: string };
  return { ...(match ? { match } : {}), stdout: data.stdout, stderr: data.stderr, code: data.code };
}
