import { describe, expect, it } from "vitest";
import { axialCode, renderAxial } from "../src/review/axial.ts";
import type { Judge, JudgeResponse, LabelRecord } from "../src/types.ts";

function rec(id: string, critique: string): LabelRecord {
  return { schema: "markscheme.label/v1", id, output: "out", label: "fail", critique, ts: "2026-12-08T00:00:00.000Z" };
}

const RECORDS = [rec("a", "one"), rec("b", "two"), rec("c", "three")];

function answering(output: unknown): Judge {
  return {
    id: "spy",
    available: () => true,
    async judge<T>(): Promise<JudgeResponse<T>> {
      return { status: "ok", output: output as T, model: "spy", cached: false };
    },
  };
}

async function code(modes: Array<{ name: string; ids: string[] }>, max: number) {
  const out = await axialCode(RECORDS, answering({ modes: modes.map((m) => ({ definition: "d", ...m })) }), max);
  if (out.status !== "ok") throw new Error("expected ok");
  return out.coding;
}

describe("axialCode --max-modes counts only modes with a usable note", () => {
  it("keeps the real mode when an earlier mode has only invented ids (max 1)", async () => {
    const c = await code([{ name: "Ghost", ids: ["n99"] }, { name: "Real", ids: ["n1", "n2"] }], 1);
    expect(c.modes.map((m) => [m.name, m.ids])).toEqual([["Real", ["a", "b"]]]);
    expect(c.emptyModes).toBe(1);
    expect(c.dropped).toEqual({ unknownIds: 1, repeatIds: 0, extraModes: 0 });
    expect(c.unassigned.ids).toEqual(["c"]);
  });

  it("does not let a mode made only of repeated ids take a slot", async () => {
    const c = await code([{ name: "First", ids: ["n1"] }, { name: "Echo", ids: ["n1"] }, { name: "Second", ids: ["n2"] }], 2);
    expect(c.modes.map((m) => m.name)).toEqual(["First", "Second"]);
    expect(c.emptyModes).toBe(1);
    expect(c.dropped).toEqual({ unknownIds: 0, repeatIds: 1, extraModes: 0 });
  });

  it("still drops a real mode over the limit, leaves its notes unassigned and does not call it empty", async () => {
    const c = await code([{ name: "Ghost", ids: [] }, { name: "A", ids: ["n1"] }, { name: "B", ids: ["n2"] }], 1);
    expect(c.modes.map((m) => m.name)).toEqual(["A"]);
    expect(c.emptyModes).toBe(1);
    expect(c.dropped.extraModes).toBe(1);
    expect(c.unassigned.ids).toEqual(["b", "c"]);
  });

  it("ignores an id repeated inside one mode once, and counts it", async () => {
    const c = await code([{ name: "A", ids: ["n1", "n1"] }], 1);
    expect(c.modes[0]?.ids).toEqual(["a"]);
    expect(c.dropped.repeatIds).toBe(1);
    expect(c.emptyModes).toBe(0);
  });

  it("merges a repeated mode name into one mode that takes one slot", async () => {
    const c = await code([{ name: "A", ids: ["n1"] }, { name: "a", ids: ["n2"] }, { name: "B", ids: ["n3"] }], 1);
    expect(c.modes.map((m) => [m.name, m.count])).toEqual([["A", 2]]);
    expect(c.dropped.extraModes).toBe(1);
  });

  it("reports empty modes in the text output, and says nothing when there are none", async () => {
    const withEmpty = await code([{ name: "Ghost", ids: ["n99"] }, { name: "Real", ids: ["n1"] }], 1);
    expect(renderAxial(withEmpty)).toContain("1 mode with no valid note ids dropped.");
    const two = await code([{ name: "G1", ids: ["x"] }, { name: "G2", ids: [] }, { name: "Real", ids: ["n1"] }], 3);
    expect(renderAxial(two)).toContain("2 modes with no valid note ids dropped.");
    const none = await code([{ name: "Real", ids: ["n1"] }], 3);
    expect(renderAxial(none)).not.toContain("no valid note ids");
  });
});
