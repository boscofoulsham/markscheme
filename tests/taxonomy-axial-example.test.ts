import { describe, expect, it } from "vitest";
import { cmdTaxonomy } from "../src/review/index.ts";

describe("examples/review axial coding", () => {
  it("runs with the mock fixture and no key", async () => {
    let out = "";
    const code = await cmdTaxonomy(["--labels", "examples/review/labels.jsonl", "--judge", "mock:examples/review/axial-mock.json"], {
      stdout: (t) => (out += t),
      stderr: () => undefined,
      env: {},
      cwd: process.cwd(),
    });
    expect(code).toBe(0);
    for (const name of ["Wrong menu path", "Invented feature", "Too long", "Ignores the question"]) expect(out).toContain(`${name}: 2 (25%)`);
    expect(out).not.toContain("not assigned");
  });
});
