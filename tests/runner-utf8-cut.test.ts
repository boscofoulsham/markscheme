// A cut at the output cap never leaves half a character (decoded as U+FFFD) at the end.
import { describe, expect, it } from "vitest";
import { completeUtf8Length, runCommand } from "../src/runner.ts";

describe("completeUtf8Length", () => {
  it("drops a trailing partial character and keeps complete ones", () => {
    const euro = Buffer.from("a€", "utf8"); // 61 e2 82 ac
    expect(completeUtf8Length(euro)).toBe(4);
    expect(completeUtf8Length(euro.subarray(0, 3))).toBe(1);
    expect(completeUtf8Length(euro.subarray(0, 2))).toBe(1);
    const emoji = Buffer.from("x😀", "utf8"); // 78 f0 9f 98 80
    expect(completeUtf8Length(emoji)).toBe(5);
    expect(completeUtf8Length(emoji.subarray(0, 4))).toBe(1);
    expect(completeUtf8Length(Buffer.from("plain"))).toBe(5);
    expect(completeUtf8Length(Buffer.alloc(0))).toBe(0);
  });
});

describe("runCommand cut inside a character", () => {
  it("ends the kept output on a whole character", async () => {
    const r = await runCommand(`node -e "process.stdout.write('€'.repeat(10))"`, { cwd: process.cwd(), input: "", env: process.env, timeoutMs: 10_000, maxOutputBytes: 7 });
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stdout).toBe("€€");
    expect(r.stdout).not.toContain("�");
  });
});
