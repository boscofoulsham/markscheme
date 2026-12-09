// "markscheme run --help" and the other built-in commands print the main help instead of an unknown-option error.
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";

describe("--help after a built-in command", () => {
  for (const command of ["run", "rejudge", "badge", "weekly", "copy", "export-promptfoo", "compare", "report"]) {
    it(`${command} --help prints usage and exits 0`, async () => {
      let out = "";
      const code = await main([command, "--help"], { stdout: (t) => (out += t), stderr: () => {} });
      expect(code).toBe(0);
      expect(out).toContain("markscheme rejudge --results");
    });
  }

  it("-h works too", async () => {
    let out = "";
    expect(await main(["run", "-h"], { stdout: (t) => (out += t), stderr: () => {} })).toBe(0);
    expect(out).toContain("Usage:");
  });
});
