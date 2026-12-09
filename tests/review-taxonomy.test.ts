import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cmdTaxonomy } from "../src/review/index.ts";
import { buildTaxonomy, stem, tokenise } from "../src/review/taxonomy.ts";
import type { LabelRecord } from "../src/types.ts";

function rec(id: string, label: LabelRecord["label"], critique?: string, extra: Partial<LabelRecord> = {}): LabelRecord {
  return { schema: "markscheme.label/v1", id, output: "out", label, ...(critique ? { critique } : {}), ts: "2026-12-08T00:00:00.000Z", ...extra };
}

const SAMPLE = [
  rec("a", "fail", "Wrong menu path for export"),
  rec("b", "fail", "The menu path is wrong again"),
  rec("c", "fail", "Invented a feature that does not exist"),
  rec("d", "fail", "Invented features, none exist", { notes: "made up" }),
  rec("e", "fail", "Ignores the question"),
  rec("f", "pass"),
  rec("g", "fail"),
];

describe("tokenise and stem", () => {
  it("lowercases, strips punctuation, drops stopwords, short tokens and numbers", () => {
    expect(tokenise("The Menu's path, it is 42 on UI!")).toEqual(["menus", "path"]);
  });
  it("joins plural, ing and ed forms", () => {
    expect(stem("menus")).toBe(stem("menu"));
    expect(stem("invented")).toBe(stem("invent"));
    expect(stem("removing")).toBe(stem("removed"));
    expect(stem("categories")).toBe("category");
    expect(stem("boxes")).toBe("box");
    expect(stem("running")).toBe("run");
    expect(stem("class")).toBe("class");
  });
});

describe("buildTaxonomy", () => {
  it("groups by phrase, ranks by count and puts the rest in unclustered", () => {
    const { taxonomy } = buildTaxonomy(SAMPLE);
    expect(taxonomy.schema).toBe("markscheme.taxonomy/v1");
    expect(taxonomy.failures).toBe(6);
    expect(taxonomy.modes.map((m) => [m.name, m.count])).toEqual([
      ["invented feature", 2],
      ["menu path", 2],
    ]);
    expect(taxonomy.modes[0]?.share).toBeCloseTo(0.333, 3);
    expect(taxonomy.unclustered.count).toBe(2);
    expect(taxonomy.unclustered.examples.map((e) => e.id)).toEqual(["e", "g"]);
  });

  it("puts every failure in exactly one mode", () => {
    const { taxonomy } = buildTaxonomy(SAMPLE);
    const ids = [...taxonomy.modes.flatMap((m) => m.examples.map((e) => e.id)), ...taxonomy.unclustered.examples.map((e) => e.id)];
    expect(new Set(ids).size).toBe(ids.length);
    expect(taxonomy.modes.reduce((n, m) => n + m.count, 0) + taxonomy.unclustered.count).toBe(taxonomy.failures);
  });

  it("is deterministic whatever the input order", () => {
    const forward = buildTaxonomy(SAMPLE).taxonomy;
    const backward = buildTaxonomy([...SAMPLE].reverse()).taxonomy;
    expect(backward.modes.map((m) => [m.name, m.count])).toEqual(forward.modes.map((m) => [m.name, m.count]));
  });

  it("respects min-count", () => {
    expect(buildTaxonomy(SAMPLE, 3).taxonomy.modes).toEqual([]);
    expect(buildTaxonomy(SAMPLE, 3).taxonomy.unclustered.count).toBe(6);
    expect(buildTaxonomy(SAMPLE, 1).taxonomy.unclustered.examples.map((e) => e.id)).toEqual(["g"]);
  });

  it("falls back to single words when no phrase repeats", () => {
    const { taxonomy } = buildTaxonomy([rec("a", "fail", "Rambling answer"), rec("b", "fail", "Too rambling overall")]);
    expect(taxonomy.modes.map((m) => m.name)).toEqual(["rambling"]);
  });

  it("lets hand-assigned modes win and form their own groups", () => {
    const records = [rec("a", "fail", "Wrong menu path", { failureModes: ["navigation"] }), ...SAMPLE.slice(1)];
    const { taxonomy, autoAssignments } = buildTaxonomy(records);
    const hand = taxonomy.modes.find((m) => m.name === "navigation");
    expect(hand).toMatchObject({ count: 1, source: "hand", keyword: null });
    expect(autoAssignments.has("a")).toBe(false);
    expect(taxonomy.modes.find((m) => m.name === "menu path")).toBeUndefined();
  });

  it("returns an empty taxonomy when nothing failed", () => {
    const { taxonomy } = buildTaxonomy([rec("a", "pass")]);
    expect(taxonomy).toMatchObject({ failures: 0, modes: [], unclustered: { count: 0, share: 0 } });
  });

  it("limits examples to three with a short excerpt", () => {
    const many = ["a", "b", "c", "d"].map((id) => rec(id, "fail", `Invented feature ${"x".repeat(200)}`));
    const mode = buildTaxonomy(many).taxonomy.modes[0];
    expect(mode?.examples).toHaveLength(3);
    expect(mode?.examples[0]?.excerpt.length).toBeLessThanOrEqual(100);
  });
});

describe("cmdTaxonomy", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "ms-tax-"));
    const file = join(dir, "labels.jsonl");
    writeFileSync(file, SAMPLE.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const out: string[] = [];
    const err: string[] = [];
    return { dir, file, out, err, io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd: dir } };
  }

  it("prints a table with the honesty note", async () => {
    const { io, out } = setup();
    expect(await cmdTaxonomy(["--labels", "labels.jsonl"], io)).toBe(0);
    const text = out.join("");
    expect(text).toContain("not a substitute for reading the traces");
    expect(text).toContain("menu path: 2 (33%)");
    expect(text).toContain("unclustered: 2 (33%)");
  });

  it("prints the json shape", async () => {
    const { io, out } = setup();
    await cmdTaxonomy(["--labels", "labels.jsonl", "--json"], io);
    const json = JSON.parse(out.join(""));
    expect(Object.keys(json)).toEqual(["schema", "failures", "modes", "unclustered"]);
    expect(json.modes[0]).toMatchObject({ name: "invented feature", keyword: "invented feature", count: 2, share: 0.333 });
    expect(json.modes[0].examples[0]).toHaveProperty("excerpt");
  });

  it("writes mode names into failureModes and keeps other records", async () => {
    const { io, file, err } = setup();
    await cmdTaxonomy(["--labels", file, "--write"], io);
    const written = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LabelRecord);
    expect(written).toHaveLength(SAMPLE.length);
    expect(written.find((r) => r.id === "a")?.failureModes).toEqual(["menu path"]);
    expect(written.find((r) => r.id === "e")?.failureModes).toBeUndefined();
    expect(written.find((r) => r.id === "f")?.label).toBe("pass");
    expect(err.join("")).toContain("wrote failure modes for 4 items");
    // A second run now sees them as set by hand and reports the same counts.
    const again = setup();
    writeFileSync(again.file, readFileSync(file, "utf8"));
    await cmdTaxonomy(["--labels", again.file, "--json"], again.io);
    expect(JSON.parse(again.out.join("")).modes.map((m: { name: string; count: number }) => [m.name, m.count])).toEqual([["invented feature", 2], ["menu path", 2]]);
  });

  it("rejects missing options, bad min-count and missing files", async () => {
    const { io } = setup();
    await expect(cmdTaxonomy([], io)).rejects.toThrow("--labels");
    await expect(cmdTaxonomy(["--labels", "labels.jsonl", "--min-count", "0"], io)).rejects.toThrow("--min-count");
    await expect(cmdTaxonomy(["--labels", "nope.jsonl"], io)).rejects.toThrow("not found");
  });

  it("says so when there are no failures", async () => {
    const { io, dir, out } = setup();
    writeFileSync(join(dir, "p.jsonl"), JSON.stringify(rec("a", "pass")) + "\n");
    await cmdTaxonomy(["--labels", "p.jsonl"], io);
    expect(out.join("")).toContain("nothing to group");
  });
});
