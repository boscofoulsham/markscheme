// The action's "Compare with baseline" step in mode rejudge. rejudge writes results.json only when it exits 0 or 1,
// so after any other exit (2: it refused the results) the file is still the unjudged one from the agent's job. The
// step then compares nothing and sets no verdict. The step script runs with a fake node that records the compare call.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface Step {
  id?: string;
  run?: string;
  env?: Record<string, string>;
}
const action = parse(readFileSync(new URL("../action.yml", import.meta.url), "utf8")) as { runs: { steps: Step[] } };
const compareStep = action.runs.steps.find((s) => s.id === "compare") as Step;

/** Runs the compare step script against a local baseline file, with the given mode and run step exit code. */
function compare(env: Record<string, string>): { status: number | null; stdout: string; outputs: string; compared: boolean } {
  const dir = mkdtempSync(join(tmpdir(), "ms-rejudge-compare-"));
  const cwd = join(dir, "job");
  mkdirSync(join(cwd, ".markscheme"), { recursive: true });
  writeFileSync(join(cwd, ".markscheme/results.json"), JSON.stringify({ schema: "markscheme.run/v1", note: "unjudged" }));
  writeFileSync(join(cwd, "baseline.json"), JSON.stringify({ schema: "markscheme.run/v1" }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The fake node records a compare call and prints a comparison, as markscheme compare --json does. The step's own
  // "node -e" that reads the verdict goes to the real node.
  const fake = `if [ "$1" = "-e" ]; then exec "${process.execPath}" "$@"; fi\nprintf '%s\\n' "$@" >> "${join(dir, "args")}"\necho '{"verdict":"no significant change"}'\n`;
  writeFileSync(join(bin, "node"), `#!/usr/bin/env bash\n${fake}`);
  chmodSync(join(bin, "node"), 0o755);
  const out = join(dir, "out");
  writeFileSync(out, "");
  const r = spawnSync("bash", ["-c", compareStep.run as string], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      MS_COMPARE_TO: "baseline.json",
      MS_FAIL_POLICY: "any",
      MS_ALLOW_MISSING: "false",
      MS_ALLOW_SKIPPED: "false",
      MS_BADGE_BRANCH: "badges",
      MS_TOKEN: "unused",
      MS_ACTION_PATH: "/action",
      ...env,
    },
  });
  return { status: r.status, stdout: r.stdout, outputs: readFileSync(out, "utf8"), compared: existsSync(join(dir, "args")) };
}

describe("the compare step after mode rejudge", () => {
  it("compares nothing and sets no verdict when rejudge refused the results (exit code 2)", () => {
    const r = compare({ MS_MODE: "rejudge", MS_RUN_EXIT: "2" });
    expect(r).toEqual({
      status: 0,
      stdout: "::warning::markscheme rejudge wrote no judged results (exit code 2), so the comparison was skipped.\n",
      outputs: "",
      compared: false,
    });
  });

  it("compares nothing when the run step left no exit code, as when it stopped early", () => {
    const r = compare({ MS_MODE: "rejudge", MS_RUN_EXIT: "" });
    expect(r.compared).toBe(false);
    expect(r.stdout).toBe("::warning::markscheme rejudge wrote no judged results (exit code unknown), so the comparison was skipped.\n");
  });

  it("compares the judged results when rejudge passed or failed its gate", () => {
    for (const code of ["0", "1"]) {
      const r = compare({ MS_MODE: "rejudge", MS_RUN_EXIT: code });
      expect(r.compared, code).toBe(true);
      expect(r.outputs, code).toBe("compare-exit-code=0\nverdict=no significant change\n");
    }
  });

  it("leaves mode run alone, whatever the run step's exit code", () => {
    expect(compare({ MS_MODE: "run", MS_RUN_EXIT: "2" }).compared).toBe(true);
    expect(compare({}).compared).toBe(true);
  });

  it("reads the mode and the run step's exit code only through env", () => {
    expect(compareStep.env?.MS_MODE).toBe("${{ inputs.mode }}");
    expect(compareStep.env?.MS_RUN_EXIT).toBe("${{ steps.run.outputs.exit-code }}");
  });
});
