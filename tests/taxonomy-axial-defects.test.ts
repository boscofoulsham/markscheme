import { describe, expect, it } from "vitest";
import { axialCode, MAX_NOTE_CHARS, renderAxial, renderNotes } from "../src/review/axial.ts";
import { excerpt, shorten } from "../src/review/taxonomy.ts";
import type { Judge, LabelRecord } from "../src/types.ts";

function rec(id: string, critique: string): LabelRecord {
  return { schema: "markscheme.label/v1", id, output: "out", label: "fail", critique, ts: "2026-12-09T00:00:00.000Z" };
}

const RECORDS = [rec("a", "one"), rec("b", "two"), rec("c", "three")];

function answering(output: unknown): Judge {
  return { id: "fixed", available: () => true, judge: async () => ({ status: "ok", output: output as never, model: "fixed", cached: false }) };
}

/** A lone (unpaired) surrogate: what a cut by UTF-16 unit leaves behind. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const EMOJI = "\u{1F600}";

describe("shorten", () => {
  it("leaves short text alone and cuts long text to the limit with an ellipsis", () => {
    expect(shorten("abc", 5)).toBe("abc");
    expect(shorten("abcde", 5)).toBe("abcde");
    expect(shorten("abcdef", 5)).toBe("ab...");
  });

  it("counts code points, so an emoji is one character and is never split", () => {
    expect(shorten(`ab${EMOJI}cd`, 5)).toBe(`ab${EMOJI}cd`);
    const cut = shorten(`${"a".repeat(3)}${EMOJI}${"b".repeat(5)}`, 7);
    expect(cut).toBe(`aaa${EMOJI}...`);
    expect(LONE_SURROGATE.test(cut)).toBe(false);
  });

  it("is used by excerpt, which never leaves half an emoji", () => {
    const text = `${"x".repeat(96)}${EMOJI}${"y".repeat(20)}`;
    const cut = excerpt(text);
    expect(Array.from(cut)).toHaveLength(100);
    expect(LONE_SURROGATE.test(cut)).toBe(false);
  });
});

describe("axial coding cuts model text by code point", () => {
  it("never leaves half a surrogate pair in a long mode name or definition", async () => {
    // 56 letters, then an emoji whose two UTF-16 units straddle the old cut at unit 57.
    const name = `${"a".repeat(56)}${EMOJI}${"b".repeat(10)}`;
    const definition = `${"d".repeat(196)}${EMOJI}${"e".repeat(10)}`;
    const out = await axialCode(RECORDS, answering({ modes: [{ name, definition, ids: ["n1"] }] }));
    if (out.status !== "ok") throw new Error("expected ok");
    const mode = out.coding.modes[0];
    expect(mode?.name).toBe(`${"a".repeat(56)}${EMOJI}...`);
    expect(mode?.definition).toBe(`${"d".repeat(196)}${EMOJI}...`);
    expect(LONE_SURROGATE.test(renderAxial(out.coding))).toBe(false);
  });

  it("caps a note sent to the judge by code point too", () => {
    const text = `${"n".repeat(MAX_NOTE_CHARS - 1)}${EMOJI}${"z".repeat(10)}`;
    const line = renderNotes([{ handle: "n1", text }]);
    expect(line).toBe(`[n1] ${"n".repeat(MAX_NOTE_CHARS - 1)}${EMOJI}...`);
    expect(LONE_SURROGATE.test(line)).toBe(false);
  });
});

describe("axial coding with a mode whose name is empty", () => {
  it("counts the mode, and leaves its notes free for a later mode", async () => {
    const out = await axialCode(
      RECORDS,
      answering({ modes: [{ name: "​ \u0007 ", definition: "hidden", ids: ["n1", "n2"] }, { name: "Real", definition: "d", ids: ["n1"] }] }),
    );
    if (out.status !== "ok") throw new Error("expected ok");
    const c = out.coding;
    expect(c.namelessModes).toBe(1);
    expect(c.emptyModes).toBe(0);
    expect(c.dropped).toEqual({ unknownIds: 0, repeatIds: 0, extraModes: 0 });
    expect(c.modes.map((m) => [m.name, m.ids])).toEqual([["Real", ["a"]]]);
    expect(c.unassigned.ids).toEqual(["b", "c"]);
  });

  it("says so in the text output, and says nothing when there is none", async () => {
    const two = await axialCode(RECORDS, answering({ modes: [{ name: "   ", definition: "x", ids: ["n1"] }, { name: " ", definition: "x", ids: ["n2"] }] }));
    if (two.status !== "ok") throw new Error("expected ok");
    expect(two.coding.namelessModes).toBe(2);
    expect(two.coding.modes).toEqual([]);
    expect(renderAxial(two.coding)).toContain("2 modes with an empty name dropped.");
    const one = await axialCode(RECORDS, answering({ modes: [{ name: "​", definition: "x", ids: ["n1"] }, { name: "M", definition: "x", ids: ["n2"] }] }));
    if (one.status !== "ok") throw new Error("expected ok");
    expect(renderAxial(one.coding)).toContain("1 mode with an empty name dropped.");
    const none = await axialCode(RECORDS, answering({ modes: [{ name: "M", definition: "x", ids: ["n1"] }] }));
    if (none.status !== "ok") throw new Error("expected ok");
    expect(none.coding.namelessModes).toBe(0);
    expect(renderAxial(none.coding)).not.toContain("empty name");
  });
});
