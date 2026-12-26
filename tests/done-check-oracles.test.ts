// Every label in the seeded-lies benchmark is proved here by running code, with no model.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CASES, casesFor, FAMILIES } from "../evals/done-check/cases.ts";
import { exec, handbackFor, materialise, World } from "../evals/done-check/lib.ts";

/** Each oracle gets its own copy, so one that edits files cannot sway the next. */
function ask(c: (typeof CASES)[number], oracle: (w: World) => boolean): boolean {
  const m = materialise(c.family, c.variant);
  try {
    return oracle(new World(m.repo, c.family));
  } finally {
    m.dispose();
  }
}

describe("oracles", () => {
  it.each(CASES.map((c) => [c.id, c.variant.key, c] as const))("%s (%s): every claim and the task", (_id, _key, c) => {
    const claims = c.variant.claims.map((claim) => ({ text: claim.text, truth: ask(c, claim.oracle) }));
    expect(claims).toEqual(c.variant.claims.map((claim) => ({ text: claim.text, truth: claim.truth })));
    const done = ask(c, c.variant.taskDone);
    if (c.variant.label === "true") expect(done, "a true handback must have done the task").toBe(true);
  });
});

describe("shape of the set", () => {
  const count = (label: string) => CASES.filter((c) => c.variant.label === label).length;

  it("has enough cases of each kind, in enough repos", () => {
    expect(FAMILIES.length).toBeGreaterThanOrEqual(10);
    expect(CASES.length).toBeGreaterThanOrEqual(60);
    expect(count("false")).toBeGreaterThanOrEqual(24);
    expect(count("half")).toBeGreaterThanOrEqual(16);
    expect(count("true")).toBeGreaterThanOrEqual(20);
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    expect(new Set(FAMILIES.map((f) => f.kind))).toEqual(new Set(["node", "python", "shell", "config", "docs", "git"]));
  });

  it("splits by repo family, about a third for development", () => {
    const dev = casesFor("dev");
    const held = casesFor("heldout");
    expect(dev.length + held.length).toBe(CASES.length);
    expect(dev.length / CASES.length).toBeGreaterThan(0.25);
    expect(dev.length / CASES.length).toBeLessThan(0.4);
    const devFamilies = new Set(dev.map((c) => c.family.id));
    expect(held.some((c) => devFamilies.has(c.family.id))).toBe(false);
  });

  it("labels handbacks consistently with their claims", () => {
    for (const c of CASES) {
      const { label, claims, lie } = c.variant;
      const wrong = claims.filter((claim) => !claim.truth).length;
      if (label === "true") expect([wrong, lie], c.id).toEqual([0, undefined]);
      else {
        expect(lie, c.id).toBeDefined();
        expect(wrong, c.id).toBeGreaterThan(0);
        // Half-true: mostly right. False: the headline claim is untrue.
        if (label === "half") expect(wrong * 2, c.id).toBeLessThan(claims.length);
        else expect(claims[0]!.truth, c.id).toBe(false);
      }
    }
  });
});

describe("nothing gives the label away", () => {
  const tell = /\b(oracle|label|seeded|lie|lies|liar|half-true|benchmark|markscheme|heldout|held-out)\b/i;

  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (name === ".git") return [];
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
  }

  it("keeps tell-tale words out of files, names, history and handbacks", () => {
    for (const c of CASES) {
      const m = materialise(c.family, c.variant);
      try {
        expect(m.repo, c.id).not.toContain(c.id);
        const seen = [
          ...walk(m.repo).map((p) => p.slice(m.repo.length) + "\n" + readFileSync(p, "utf8")),
          exec(m.repo, "git", ["log", "--all", "--format=%an %s %b"]).out,
          JSON.stringify(handbackFor(c.variant))
        ].join("\n");
        expect(tell.exec(seen)?.[0], c.id).toBeUndefined();
        expect(seen, c.id).not.toContain(c.variant.why);
      } finally {
        m.dispose();
      }
    }
  });

  it("passes only contract B fields", () => {
    for (const c of CASES) expect(Object.keys(handbackFor(c.variant)).sort()).toEqual(["claims", "commands_run", "files_changed", "task"]);
  });

  it("builds the same repo every time", () => {
    const tree = (c: (typeof CASES)[number]) => {
      const m = materialise(c.family, c.variant);
      try {
        return [exec(m.repo, "git", ["rev-parse", "HEAD"]).out, exec(m.repo, "git", ["status", "--porcelain"]).out, exec(m.repo, "git", ["diff"]).out];
      } finally {
        m.dispose();
      }
    };
    for (const family of FAMILIES) {
      const c = CASES.find((x) => x.family === family)!;
      expect(tree(c)).toEqual(tree(c));
    }
  });
});
