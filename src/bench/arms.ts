// Loads arms.yml, the kinds sidecar and skill texts.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { AdapterId } from "../agents/types.ts";
import { UsageError } from "../errors.ts";

export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

const armSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "arm ids are letters, digits, dot, underscore and hyphen, at most 64"),
  adapter: z.enum(["claude", "codex", "gemini", "antigravity", "generic", "fake"]),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  /** Path to a SKILL.md, or a folder that holds one, relative to the arms file. */
  skill: z.string().min(1).optional(),
  token_weight: z.number().positive().optional(),
});

const armsSchema = z.strictObject({ arms: z.array(armSchema).min(1).max(32) });

export interface Arm {
  id: string;
  adapter: AdapterId;
  model?: string;
  effort?: string;
  tokenWeight?: number;
  skill?: { path: string; name: string; text: string; sha256: string };
}

function readYaml(file: string): unknown {
  try {
    return parseYaml(readFileSync(file, "utf8"));
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${(err as Error).message}`);
  }
}

function issues(file: string, error: z.ZodError): UsageError {
  return new UsageError(`${file}: ${error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
}

export function loadArms(file: string): Arm[] {
  const r = armsSchema.safeParse(readYaml(file));
  if (!r.success) throw issues(file, r.error);
  const seen = new Set<string>();
  return r.data.arms.map((raw) => {
    if (seen.has(raw.id)) throw new UsageError(`${file}: duplicate arm id "${raw.id}"`);
    seen.add(raw.id);
    const arm: Arm = { id: raw.id, adapter: raw.adapter };
    if (raw.model !== undefined) arm.model = raw.model;
    if (raw.effort !== undefined) arm.effort = raw.effort;
    if (raw.token_weight !== undefined) arm.tokenWeight = raw.token_weight;
    if (raw.skill !== undefined) {
      let path = resolve(dirname(file), raw.skill);
      if (existsSync(path) && statSync(path).isDirectory()) path = join(path, "SKILL.md");
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch (err) {
        throw new UsageError(`${file}: arm "${raw.id}": cannot read the skill ${raw.skill} (${(err as Error).message})`);
      }
      arm.skill = { path: raw.skill, name: /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? raw.skill, text, sha256: sha256(text) };
    }
    return arm;
  });
}

/** kinds.yml: case id to job kind. A sidecar, so the v2 suite format does not change. */
export function loadKinds(file: string, required: boolean): Map<string, string> {
  if (!required && !existsSync(file)) return new Map();
  const r = z.record(z.string(), z.string().min(1)).safeParse(readYaml(file));
  if (!r.success) throw issues(file, r.error);
  if (Object.values(r.data).includes("all")) throw new UsageError(`${file}: a kind cannot be called "all", which stands for every case`);
  return new Map(Object.entries(r.data));
}

/** What an adapter reports when it does not know which model ran, such as "codex-default". */
export const isPlaceholderModel = (model: string): boolean => /^[a-z]+-default$/.test(model);

export const FOLDER_NOTE =
  "Everything you need for this task is in the current folder. Stay inside it: do not read, search or write anywhere else on this machine. If something you need is missing, say so.";

/** The prompt an arm's agent gets. A skill goes in the prompt as plain text, so it works with any app. */
export function promptFor(arm: Arm, task: string, workspace = false): string {
  const input = workspace ? `${FOLDER_NOTE}\n\n${task}` : task;
  if (!arm.skill) return input;
  return [
    "Follow the instructions in the skill below while you do the task that comes after it.",
    "",
    "----- SKILL START -----",
    arm.skill.text.trim(),
    "----- SKILL END -----",
    "",
    "Task:",
    input,
  ].join("\n");
}
