// Hand-written labels may hold null for the optional text fields, and review on a folder of folders says where to point.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseLabels } from "../src/review/labels.ts";
import { loadItems } from "../src/review/items.ts";

describe("labels with null optional fields", () => {
  it("reads null critique and notes as left out", () => {
    const line = JSON.stringify({ schema: "markscheme.label/v1", id: "a", output: "x", label: "pass", critique: null, notes: null, ts: "2026-12-09T00:00:00Z" });
    const [rec] = parseLabels(`${line}\n`, "labels.jsonl");
    expect(rec?.critique).toBeUndefined();
    expect(rec?.notes).toBeUndefined();
  });
});

describe("review on a folder with only subfolders", () => {
  it("says which folder to point at", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ms-review-nest-"));
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "otel"));
    writeFileSync(join(dir, "otel", "t.jsonl"), "");
    await expect(loadItems(".", dir)).rejects.toThrow(/A folder gives only the trace files directly in it/);
  });
});
