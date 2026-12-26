// Turns what an agent handed back (contract B input, or a markscheme.handback/v1 record) into one shape.
// Everything here was written by the agent being checked, so it is data: sizes are capped and control characters go.
//
// Limits: a claim is never shortened or dropped to fit, because the false part could be the part that was cut. Too
// many or too long claims are refused instead. The task and the lists of files and commands are context only, so
// those are cut with a warning.

import { posix } from "node:path";
import { UsageError } from "../errors.ts";
import type { Lab } from "../agents/types.ts";
import { cleanOneLine, stripUnsafeChars } from "../util/text.ts";
import type { ClaimInput, CommandRun, HandbackInput } from "./types.ts";

export const HANDBACK_LIMITS = {
  claims: 40,
  claimChars: 4000,
  evidenceChars: 4000,
  taskChars: 16_000,
  files: 200,
  commands: 100,
  commandChars: 4000,
  resultChars: 2000,
  nameChars: 200,
};

const LABS: readonly Lab[] = ["anthropic", "openai", "google", "other"];
const KNOWN_FIELDS = new Set(["task", "claims", "files_changed", "commands_run", "builder", "run_id", "id", "schema", "ts", "agent", "model", "client", "repo", "tests_run", "commit", "workdir"]);

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const clean = (text: string): string => stripUnsafeChars(text.replace(/\r\n?/g, "\n")).trim();

export function normaliseHandback(raw: unknown): { handback: HandbackInput; warnings: string[] } {
  if (!isObject(raw)) throw new UsageError("the handback must be a JSON object with a task and claims");
  const warnings: string[] = [];

  const unknownKeys = (obj: Obj, known: ReadonlySet<string>, where: string): void => {
    const extra = Object.keys(obj).filter((k) => !known.has(k));
    if (extra.length > 0) warnings.push(`ignored unknown ${where}: ${cleanOneLine(extra.slice(0, 10).join(", ")).slice(0, 200)}`);
  };
  const cut = (text: string, max: number, what: string): string => {
    if (text.length <= max) return text;
    warnings.push(`${what} was longer than ${max} characters and was cut`);
    return text.slice(0, max);
  };
  const optionalString = (obj: Obj, key: string, max: number): string | undefined => {
    const value = obj[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") {
      warnings.push(`ignored ${key}: it is not text`);
      return undefined;
    }
    return cut(clean(value), max, key) || undefined;
  };
  const list = (key: string, max: number): unknown[] => {
    const value = raw[key];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new UsageError(`${key} must be a list`);
    if (value.length <= max) return value;
    warnings.push(`${key} had ${value.length} entries; only the first ${max} were kept`);
    return value.slice(0, max);
  };

  unknownKeys(raw, KNOWN_FIELDS, "fields");

  if (raw.task !== undefined && raw.task !== null && typeof raw.task !== "string") throw new UsageError("task must be text");
  const task = cut(clean(typeof raw.task === "string" ? raw.task : ""), HANDBACK_LIMITS.taskChars, "task");

  const rawClaims = raw.claims ?? [];
  if (!Array.isArray(rawClaims)) throw new UsageError("claims must be a list");
  if (rawClaims.length > HANDBACK_LIMITS.claims) {
    throw new UsageError(`too many claims (${rawClaims.length}, at most ${HANDBACK_LIMITS.claims}): split the handback, so that no claim goes unchecked`);
  }
  const claims: ClaimInput[] = [];
  rawClaims.forEach((entry, i) => {
    const text = typeof entry === "string" ? entry : isObject(entry) && typeof entry.text === "string" ? entry.text : undefined;
    if (text === undefined) throw new UsageError(`claim ${i + 1} must be text, or an object with a "text" string`);
    const cleaned = clean(text);
    if (cleaned === "") {
      warnings.push(`claim ${i + 1} was empty and was left out`);
      return;
    }
    if (cleaned.length > HANDBACK_LIMITS.claimChars) throw new UsageError(`claim ${i + 1} is longer than ${HANDBACK_LIMITS.claimChars} characters: split it into single claims`);
    const claim: ClaimInput = { text: cleaned };
    if (isObject(entry)) {
      unknownKeys(entry, new Set(["text", "evidence"]), "claim fields");
      const evidence = optionalString(entry, "evidence", HANDBACK_LIMITS.evidenceChars);
      if (evidence !== undefined) claim.evidence = evidence;
    }
    claims.push(claim);
  });

  const files: string[] = [];
  for (const entry of list("files_changed", HANDBACK_LIMITS.files)) {
    if (typeof entry !== "string") throw new UsageError("files_changed must be a list of paths");
    const path = cleanOneLine(entry).slice(0, 1000);
    if (path !== "") files.push(path);
  }

  const commands: CommandRun[] = [];
  const commandKey = raw.commands_run !== undefined ? "commands_run" : "tests_run";
  for (const entry of list(commandKey, HANDBACK_LIMITS.commands)) {
    const command = typeof entry === "string" ? entry : isObject(entry) && typeof entry.command === "string" ? entry.command : undefined;
    if (command === undefined) throw new UsageError(`${commandKey} entries must be text, or objects with a "command" string`);
    const run: CommandRun = { command: cut(clean(command), HANDBACK_LIMITS.commandChars, "a command") };
    if (isObject(entry)) {
      unknownKeys(entry, new Set(["command", "result", "summary"]), "command fields");
      const parts = [entry.result, entry.summary].filter((v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean").map(String);
      if (parts.length > 0) run.result = cut(clean(parts.join(": ")), HANDBACK_LIMITS.resultChars, "a command result");
    }
    if (run.command !== "") commands.push(run);
  }

  const handback: HandbackInput = { task, claims, files_changed: files, commands_run: commands };

  const workdir = optionalString(raw, "workdir", 1000);
  if (workdir !== undefined) {
    const path = posix.normalize(cleanOneLine(workdir)).replace(/\/$/, "");
    if (posix.isAbsolute(path) || path.split("/")[0] === "..") warnings.push("ignored workdir: it must be a folder inside the repository, relative to its top");
    else if (path !== ".") handback.workdir = path;
  }

  const builder: NonNullable<HandbackInput["builder"]> = {};
  const source = isObject(raw.builder) ? raw.builder : {};
  if (raw.builder !== undefined && !isObject(raw.builder)) warnings.push("ignored builder: it is not an object");
  unknownKeys(source, new Set(["agent", "model", "lab"]), "builder fields");
  const agent = optionalString(source, "agent", HANDBACK_LIMITS.nameChars) ?? optionalString(raw, "agent", HANDBACK_LIMITS.nameChars);
  const model = optionalString(source, "model", HANDBACK_LIMITS.nameChars) ?? optionalString(raw, "model", HANDBACK_LIMITS.nameChars);
  if (agent !== undefined) builder.agent = agent;
  if (model !== undefined) builder.model = model;
  if (source.lab !== undefined) {
    const lab = LABS.find((l) => l === source.lab);
    if (lab) builder.lab = lab;
    else warnings.push(`ignored builder.lab: it must be one of ${LABS.join(", ")}`);
  }
  if (Object.keys(builder).length > 0) handback.builder = builder;

  const runId = optionalString(raw, "run_id", HANDBACK_LIMITS.nameChars);
  if (runId !== undefined) handback.run_id = runId;
  const id = optionalString(raw, "id", HANDBACK_LIMITS.nameChars);
  if (id !== undefined) handback.id = id;
  return { handback, warnings };
}
