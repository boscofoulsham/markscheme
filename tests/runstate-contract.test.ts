// Contract A, checked from the outside. The text below is copied from the shared brief; if a name or a value drifts
// in the types, the stores or the fake server, this fails.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openRunStore, postVerdict } from "../src/runstate/index.ts";
import * as fake from "./fixtures/runstate/fake-commonplace.ts";
import { result } from "./runstate-result.ts";

const CONTRACT = `
Tools: run_start, run_update, run_finish, run_list.
Run: { id, title, repo, chat_url, agent, parent_id, status, started_at, updated_at, needs, result }
status: queued | running | needs_you | checking | done | failed
needs: null, or { question, options, url }
Event: { run_id, at, kind, text, data }      kind: progress | decision | check | handback | error
check data: { claim, verdict, evidence, checker }   verdict: verified | refuted | unproven | skipped
`;

const fields = (label: string) => new RegExp(`${label}: (?:null, or )?\\{ ([^}]*) \\}`).exec(CONTRACT)![1]!.split(", ");
const values = (label: string) => new RegExp(`\\b${label}: ([a-z_]+(?: \\| [a-z_]+)+)`).exec(CONTRACT)![1]!.split(" | ");

const types = readFileSync("src/runstate/types.ts", "utf8");
const verifyTypes = readFileSync("src/verify/types.ts", "utf8");
const union = (source: string, name: string) => [...new RegExp(`type ${name} =([^;]*);`).exec(source)![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const members = (name: string) => [...new RegExp(`interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(types)![1]!.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]);

describe("contract A", () => {
  it("matches the types", () => {
    expect(members("Run")).toEqual(fields("Run"));
    expect(members("RunEvent")).toEqual(fields("Event"));
    expect(members("RunNeeds")).toEqual(fields("needs"));
    expect(members("CheckData")).toEqual(fields("check data"));
    expect(union(types, "RunStatus")).toEqual(values("status"));
    expect(union(types, "EventKind")).toEqual(values("kind"));
    expect(union(verifyTypes, "Verdict")).toEqual(values("verdict"));
  });

  it("matches the fake server", () => {
    expect([...fake.RUN_FIELDS]).toEqual(fields("Run"));
    expect([...fake.EVENT_FIELDS]).toEqual(fields("Event"));
    expect([...fake.NEEDS_FIELDS]).toEqual(fields("needs"));
    expect([...fake.CHECK_DATA_FIELDS]).toEqual(fields("check data"));
    expect([...fake.STATUSES]).toEqual(values("status"));
    expect([...fake.KINDS]).toEqual(values("kind"));
    expect([...fake.VERDICTS]).toEqual(values("verdict"));
    expect([...fake.TOOLS]).toEqual(/Tools: ([^.]*)\./.exec(CONTRACT)![1]!.split(", "));
  });

  it("is what the local store writes", async () => {
    const home = mkdtempSync(join(tmpdir(), "ms-contract-"));
    try {
      const store = openRunStore({ MARKSCHEME_HOME: home });
      const { runId } = await postVerdict(store, undefined, result("unproven"), { task: "t", claims: [], files_changed: [], commands_run: [] }, {
        status: "needs_you",
        needs: { question: "q", options: [], url: null },
      });
      const stored = JSON.parse(readFileSync(join(home, "runs", `${runId}.json`), "utf8"));
      expect(Object.keys(stored)).toEqual(fields("Run"));
      expect(Object.keys(stored.needs)).toEqual(fields("needs"));
      const event = JSON.parse(readFileSync(join(home, "runs", `${runId}.events.jsonl`), "utf8").trim());
      expect(Object.keys(event)).toEqual(fields("Event"));
      expect(Object.keys(event.data)).toEqual(fields("check data"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
