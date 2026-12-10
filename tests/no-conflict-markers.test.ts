// No tracked file holds a merge conflict marker (the docs checks would not notice one).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("tracked files", () => {
  it("hold no merge conflict markers", () => {
    const files = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter((f) => /\.(md|ts|mjs|ya?ml|json|sh)$/.test(f));
    const marked = files.filter((f) => {
      try {
        return /^(<{7}|>{7}) /m.test(readFileSync(f, "utf8"));
      } catch {
        return false;
      }
    });
    expect(marked).toEqual([]);
  });
});
