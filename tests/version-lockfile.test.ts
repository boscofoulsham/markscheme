// package.json, package-lock.json and src/version.ts name the same version, so a release never ships a lockfile that
// says another one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HARNESS_VERSION } from "../src/version.ts";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8")) as Record<string, unknown>;

describe("the version", () => {
  it("is the same in package.json, both version fields of package-lock.json and src/version.ts", () => {
    const pkg = read("package.json");
    const lock = read("package-lock.json") as { version: string; packages: Record<string, { version?: string }> };
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""]?.version).toBe(pkg.version);
    expect(HARNESS_VERSION).toBe(pkg.version);
  });
});
