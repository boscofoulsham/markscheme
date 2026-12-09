import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { cleanText } from "../src/synth/generate.ts";
import { reviewTargetProblem, REVIEW_SCHEMA } from "../src/synth/review-file.ts";
import type { CliIo } from "../src/types.ts";
import { cleanOneLine, stripUnsafeChars } from "../src/util/text.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIMS = "examples/synth/dimensions.yml";
const FIXTURE = "examples/synth/fixture.json";

function io(): CliIo & { err: () => string } {
  const err: string[] = [];
  return { stdout: () => {}, stderr: (t) => err.push(t), env: {}, cwd: ROOT, err: () => err.join("") };
}

const tempDir = (): string => mkdtempSync(join(tmpdir(), "ms-synth-fix-"));

describe("synth output folder", () => {
  it("creates a missing parent folder before generating", async () => {
    const out = join(tempDir(), "nodir", "deeper", "x.yml");
    expect(await main(["synth", "--dimensions", DIMS, "--judge", `mock:${FIXTURE}`, "--out", out], io())).toBe(0);
    expect(existsSync(out)).toBe(true);
  });

  it("fails with exit 2 before any generation call when the folder cannot be created", async () => {
    const dir = tempDir();
    const blocker = join(dir, "file");
    writeFileSync(blocker, "x");
    const cli = io();
    const code = await main(["synth", "--dimensions", DIMS, "--judge", "mock:/nonexistent-fixture.json", "--out", join(blocker, "sub", "x.yml")], cli);
    expect(code).toBe(2);
    expect(cli.err()).toContain("cannot create the folder");
  });
});

describe("synth --force and existing suites", () => {
  const suite = (extra = ""): string => `${extra}name: s\nversion: 2\ncases:\n  - id: a\n    input: hi\n    assert: []\n`;

  it("refuses to replace another suite file, even with --force", async () => {
    const path = join(tempDir(), "other-suite.yml");
    writeFileSync(path, suite());
    const cli = io();
    expect(await main(["synth", "--dimensions", DIMS, "--judge", `mock:${FIXTURE}`, "--out", path, "--force"], cli)).toBe(2);
    expect(cli.err()).toContain("looks like a markscheme suite");
    expect(readFileSync(path, "utf8")).toBe(suite());
  });

  it("replaces a synth review file and a plain YAML file with --force", async () => {
    const dir = tempDir();
    const review = join(dir, "review.yml");
    writeFileSync(review, `schema: ${REVIEW_SCHEMA}\ncases: []\n`);
    expect(await reviewTargetProblem(review, true)).toBeUndefined();
    const plain = join(dir, "notes.yml");
    writeFileSync(plain, "candidates: []\n");
    expect(await reviewTargetProblem(plain, true)).toBeUndefined();
    const text = join(dir, "notes.txt");
    writeFileSync(text, "not: [yaml");
    expect(await reviewTargetProblem(text, true)).toBeUndefined();
  });
});

describe("shared text cleaner", () => {
  const HOSTILE = "a\u202Eb\u200Bc\u{E0041}d\u2028e\u2029f\u0007g";

  it("strips bidi, zero-width, tag, separator and control characters but keeps newline, tab and ZWJ", () => {
    expect(stripUnsafeChars(HOSTILE)).toBe("abcdefg");
    expect(stripUnsafeChars("x\ny\tz\u200D")).toBe("x\ny\tz\u200D");
  });

  it("applies to synth inputs", () => {
    expect(cleanText(`  ${HOSTILE}  `)).toBe("abcdefg");
  });

  it("makes one clean line for axial names", () => {
    expect(cleanOneLine("a\nb\u2028c\t d\u202E")).toBe("a b c d");
  });
});
