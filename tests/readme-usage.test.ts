// The README's CLI reference block must be exactly the usage lines that `markscheme --help` prints.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";

describe("README usage block", () => {
  it("matches the usage lines of --help", async () => {
    let out = "";
    expect(await main(["--help"], { stdout: (t) => (out += t), stderr: () => {} })).toBe(0);
    const helpLines = out.split("\n");
    const start = helpLines.indexOf("Usage:") + 1;
    const end = helpLines.findIndex((line, i) => i > start && line.trim() === "");
    const usage = helpLines.slice(start, end).map((line) => line.replace(/^ {2}/, "").trimEnd());

    const readme = readFileSync("README.md", "utf8");
    const section = readme.slice(readme.indexOf("## CLI reference"));
    const block = section.slice(section.indexOf("```text\n") + 8, section.indexOf("\n```", section.indexOf("```text\n") + 8));
    expect(block.split("\n").map((line) => line.trimEnd())).toEqual(usage);
  });
});
