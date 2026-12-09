// An unreadable trace directory is reported, never thrown. readdir is made to fail with EACCES through a
// module mock, so the test also runs as root (where chmod 000 would not stop reads).
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    readdir: async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    },
  };
});

const { loadTraces } = await import("../src/traces/index.ts");

describe("loadTraces on an unreadable directory", () => {
  it("reports the directory in errors instead of throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-noread-"));
    mkdirSync(join(dir, "locked"));
    const r = await loadTraces(["locked"], dir);
    expect(r.traces).toEqual([]);
    expect(r.errors[0]).toMatch(/^locked: directory could not be read/);
  });
});
