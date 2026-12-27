// Invented suite and injected fake adapters for the bench tests. No lab CLI is ever started.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterId, AgentAdapter, AgentRequest, AgentResult, Lab, SignIn } from "../src/agents/types.ts";
import type { CliIo } from "../src/types.ts";

export interface Project {
  dir: string;
  suite: string;
  arms: string;
}

/** A suite of `n` cases per kind: case "<kind>-<i>" passes when the answer is "ok <kind>-<i>". */
export function project(arms: string, opts: { kinds?: string[]; n?: number } = {}): Project {
  const dir = mkdtempSync(join(tmpdir(), "bench-test-"));
  const kinds = opts.kinds ?? ["sort", "count"];
  const cases: string[] = [];
  const kindLines: string[] = [];
  for (const kind of kinds) {
    for (let i = 1; i <= (opts.n ?? 4); i++) {
      cases.push(`  - id: ${kind}-${i}\n    input: "case ${kind}-${i}"\n    assert:\n      - type: equals\n        value: "ok ${kind}-${i}"`);
      kindLines.push(`${kind}-${i}: ${kind}`);
    }
  }
  writeFileSync(join(dir, "markscheme.yml"), `name: invented\nrun:\n  command: "exit 2"\ncases:\n${cases.join("\n")}\n`);
  writeFileSync(join(dir, "kinds.yml"), `${kindLines.join("\n")}\n`);
  writeFileSync(join(dir, "arms.yml"), arms);
  mkdirSync(join(dir, "skill"));
  writeFileSync(join(dir, "skill", "SKILL.md"), "# Invented skill\nAlways answer briefly.\n");
  return { dir, suite: join(dir, "markscheme.yml"), arms: join(dir, "arms.yml") };
}

export interface FakeArm {
  lab?: Lab;
  labKnown?: boolean;
  signIn?: SignIn;
  /** Answers for one request; `call` counts from 1. */
  answer?: (req: AgentRequest, call: number) => Partial<Extract<AgentResult, { status: "ok" }>> | AgentResult;
}

export const caseIdOf = (req: AgentRequest): string => /case (\S+)$/.exec(req.prompt.trim())?.[1] ?? "?";

export function fakes(table: Record<string, FakeArm>): { getAdapter: (id: AdapterId) => AgentAdapter; calls: Array<{ adapter: string; req: AgentRequest }> } {
  const calls: Array<{ adapter: string; req: AgentRequest }> = [];
  const count: Record<string, number> = {};
  return {
    calls,
    getAdapter(id: AdapterId): AgentAdapter {
      const f = table[id];
      if (!f) throw new Error(`no adapter ${id}`);
      return {
        id,
        lab: f.lab ?? "other",
        ...(f.labKnown === undefined ? {} : { labKnown: f.labKnown }),
        provenLive: false,
        signIn: async () => f.signIn ?? { state: "ready" },
        async run(req) {
          calls.push({ adapter: id, req });
          count[id] = (count[id] ?? 0) + 1;
          const a = f.answer?.(req, count[id]!) ?? {};
          if ("status" in a && a.status !== "ok") return a as AgentResult;
          return { status: "ok", text: `ok ${caseIdOf(req)}`, model: req.model ?? "fake-model", ms: 100, usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3 }, notes: [], ...a } as AgentResult;
        },
      };
    },
  };
}

export function io(cwd: string): CliIo & { out: () => string; err: () => string } {
  let out = "";
  let err = "";
  return { stdout: (t) => (out += t), stderr: (t) => (err += t), env: {}, cwd, out: () => out, err: () => err };
}
