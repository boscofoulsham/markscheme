import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Trace } from "../src/types.ts";

const traceState: { traces: Trace[]; errors: string[]; calls: Array<[readonly string[], string]> } = { traces: [], errors: [], calls: [] };
vi.mock("../src/traces/index.ts", () => ({
  loadTraces: async (paths: readonly string[], baseDir: string) => {
    traceState.calls.push([paths, baseDir]);
    return { traces: traceState.traces, files: [], errors: traceState.errors };
  },
}));

const { itemsFromResults, itemsFromTraces, loadItems } = await import("../src/review/items.ts");

const check = (id: string, status: string, message = "m") => ({ id, kind: "contains", status, score: status === "pass" ? 1 : 0, weight: 1, judged: false, message });
const run = (cases: unknown[]) => ({ schema: "markscheme.run/v1", suite: "s", cases });

beforeEach(() => {
  traceState.traces = [];
  traceState.errors = [];
  traceState.calls = [];
});

describe("itemsFromResults", () => {
  it("makes one item per case with failed checks only", () => {
    const items = itemsFromResults(
      run([{ caseId: "a", input: "q", output: "o", checks: [check("case:a/contains#0", "pass"), check("case:a/regex#1", "fail", "no match"), check("case:a/x", "error", "boom"), check("case:a/y", "skipped")] }]),
      "results.json",
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "case:a", input: "q", output: "o", source: { kind: "results", file: "results.json", caseId: "a" } });
    expect(items[0]?.checks).toEqual(["contains (fail): m".replace("m", "no match"), "contains (error): boom"]);
  });

  it("makes one item per attempt, with that attempt's checks", () => {
    const items = itemsFromResults(
      run([
        {
          caseId: "a",
          output: "last",
          checks: [check("case:a/contains#0@1", "pass"), check("case:a/contains#0@2", "fail", "bad two")],
          attempts: [
            { attempt: 1, output: "first" },
            { attempt: 2, output: "second" },
          ],
        },
      ]),
      "r.json",
    );
    expect(items.map((i) => i.id)).toEqual(["case:a@1", "case:a@2"]);
    expect(items.map((i) => i.output)).toEqual(["first", "second"]);
    expect(items[0]?.checks).toEqual([]);
    expect(items[1]?.checks).toEqual(["contains (fail): bad two"]);
    expect(items[1]?.source.attempt).toBe(2);
    expect(items[0]).not.toHaveProperty("input");
  });

  it("rejects a malformed results file with a clear message", () => {
    expect(() => itemsFromResults({ schema: "markscheme.run/v1", cases: [{ caseId: 1 }] }, "r.json")).toThrow(/r\.json: not a markscheme results file \(cases\.0\.caseId/);
  });

  it("caps very long outputs", () => {
    const [item] = itemsFromResults(run([{ caseId: "a", output: "x".repeat(300_000), checks: [] }]), "r.json");
    expect(item?.output.length).toBeLessThan(200_100);
    expect(item?.output).toContain("[truncated");
  });
});

describe("itemsFromTraces", () => {
  it("renders llm and tool spans as steps", () => {
    const [item] = itemsFromTraces([
      {
        id: "t1",
        format: "otel-genai",
        file: "t.jsonl",
        spans: [
          { id: "1", kind: "llm", name: "chat m", startMs: null, endMs: null, model: "claude-x", inputTokens: 10, outputTokens: 5 },
          { id: "2", kind: "tool", name: "execute_tool search", startMs: null, endMs: null, tool: { name: "search", args: { q: "tickly" }, result: "3 hits" }, error: "timeout" },
          { id: "3", kind: "agent", name: "planner", startMs: null, endMs: null },
        ],
      },
    ]);
    expect(item?.id).toBe("t1");
    expect(item?.steps).toEqual([
      { title: "LLM call: claude-x (10 tokens in, 5 out)" },
      { title: "Tool call: search", detail: 'Arguments: {"q":"tickly"}\nResult: 3 hits\nError: timeout' },
      { title: "agent: planner" },
    ]);
    expect(item?.output).toContain("2. Tool call: search");
    expect(item?.source).toEqual({ kind: "traces", file: "t.jsonl" });
  });

  it("keeps string arguments and truncates huge ones", () => {
    const [item] = itemsFromTraces([{ id: "t", format: "claude-code", spans: [{ id: "1", kind: "tool", name: "n", startMs: null, endMs: null, tool: { name: "bash", args: "y".repeat(5000) } }] }]);
    expect(item?.steps[0]?.detail).toContain("[truncated]");
  });
});

describe("loadItems format detection", () => {
  function dir(): string {
    return mkdtempSync(join(tmpdir(), "ms-items-"));
  }
  const label = { schema: "markscheme.label/v1", id: "x", input: "i", output: "o", label: "fail", ts: "t" };

  it("detects results", async () => {
    const d = dir();
    writeFileSync(join(d, "results.json"), JSON.stringify(run([{ caseId: "a", output: "o", checks: [] }])));
    const loaded = await loadItems("results.json", d);
    expect(loaded).toMatchObject({ kind: "results", ownLabelsPath: null });
    expect(loaded.items[0]?.id).toBe("case:a");
  });

  it("detects labels and offers the file as its own labels path", async () => {
    const d = dir();
    writeFileSync(join(d, "l.jsonl"), `${JSON.stringify(label)}\n`);
    const loaded = await loadItems("l.jsonl", d);
    expect(loaded.kind).toBe("labels");
    expect(loaded.ownLabelsPath).toBe(join(d, "l.jsonl"));
    expect(loaded.items[0]).toMatchObject({ id: "x", input: "i", output: "o", source: { kind: "manual" } });
  });

  it("sends anything else, and directories, to the traces loader", async () => {
    const d = dir();
    mkdirSync(join(d, "traces"));
    writeFileSync(join(d, "t.jsonl"), '{"trace_id":"a"}\n');
    traceState.traces = [{ id: "t1", format: "otel-genai", spans: [] }];
    traceState.errors = ["line 3 unreadable"];
    for (const p of ["t.jsonl", "traces"]) {
      const loaded = await loadItems(p, d);
      expect(loaded).toMatchObject({ kind: "traces", warnings: ["line 3 unreadable"] });
    }
    expect(traceState.calls).toEqual([[["t.jsonl"], d], [["traces"], d]]);
  });

  it("explains when nothing can be read", async () => {
    const d = dir();
    writeFileSync(join(d, "junk.txt"), "hello");
    await expect(loadItems("junk.txt", d)).rejects.toThrow("no items found in junk.txt");
    await expect(loadItems("missing.json", d)).rejects.toThrow("not found: missing.json");
  });
});
