import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { axialCode } from "../src/review/axial.ts";
import { cmdTaxonomy } from "../src/review/index.ts";
import type { Judge, LabelRecord } from "../src/types.ts";

function rec(id: string, critique: string): LabelRecord {
  return { schema: "markscheme.label/v1", id, output: "out", label: "fail", critique, ts: "2026-12-08T00:00:00.000Z" };
}

const RECORDS = [rec("a", "one"), rec("b", "two"), rec("c", "three")];

function answering(output: unknown): Judge {
  return { id: "fixed", available: () => true, judge: async () => ({ status: "ok", output: output as never, model: "fixed", cached: false }) };
}

describe("axial coding handle formats", () => {
  it("accepts handles with or without brackets and stray spaces", async () => {
    const out = await axialCode(RECORDS, answering({ modes: [{ name: "Mixed", definition: "d", ids: ["[n1]", " n2 ", "[ n3 ]"] }] }));
    expect(out.status).toBe("ok");
    if (out.status !== "ok") return;
    expect(out.coding.modes[0]?.ids).toEqual(["a", "b", "c"]);
    expect(out.coding.unassigned.count).toBe(0);
    expect(out.coding.dropped.unknownIds).toBe(0);
  });

  it("still drops handles that match no note", async () => {
    const out = await axialCode(RECORDS, answering({ modes: [{ name: "M", definition: "d", ids: ["[n9]", "[n1]", "n2"] }] }));
    if (out.status !== "ok") throw new Error("expected ok");
    expect(out.coding.modes[0]?.ids).toEqual(["a", "b"]);
    expect(out.coding.dropped.unknownIds).toBe(1);
  });
});

describe("axial coding with a hostile answer", () => {
  it("prints names and definitions without bidi, zero-width, tag or separator characters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-axial-hostile-"));
    const fixture = join(dir, "hostile.json");
    const hostile = {
      default: {
        modes: [{ name: "Wrong\u202E menu\u200B path\u{E0041}", definition: "Bad\u2028path\u2029here\u0007", ids: ["[n1]", "n2"] }],
      },
    };
    writeFileSync(fixture, JSON.stringify(hostile));
    const labels = join(dir, "labels.jsonl");
    writeFileSync(labels, RECORDS.map((r) => JSON.stringify(r)).join("\n"));
    const out: string[] = [];
    const code = await cmdTaxonomy(["--labels", labels, "--judge", `mock:${fixture}`], { stdout: (t) => out.push(t), stderr: () => {}, env: {}, cwd: dir });
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("Wrong menu path: 2");
    expect(text).toContain("Bad path here");
    expect(text).not.toMatch(/[\p{Cf}\u2028\u2029]/u);
    expect(text).not.toContain("\u0007");
  });
});
