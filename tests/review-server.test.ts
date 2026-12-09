import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewItem } from "../src/review/items.ts";
import { cmdReview } from "../src/review/index.ts";
import { MAX_BODY_BYTES, startReviewServer, TOKEN_HEADER, type ReviewServer } from "../src/review/server.ts";
import type { LabelRecord } from "../src/types.ts";

const ITEMS: ReviewItem[] = [
  { id: "case:a", input: "How do I add a task?", output: "<img src=x onerror=alert(1)>", checks: ["contains (fail): missing"], steps: [], source: { kind: "results", caseId: "a" } },
  { id: "case:b", output: "fine", checks: [], steps: [], source: { kind: "results", caseId: "b" } },
];

let open: ReviewServer[] = [];
afterEach(async () => {
  await Promise.all(open.map((s) => s.close()));
  open = [];
});

async function start(existing: LabelRecord[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "ms-srv-"));
  const labelsPath = join(dir, "labels.jsonl");
  if (existing.length > 0) writeFileSync(labelsPath, existing.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const server = await startReviewServer({ items: ITEMS, labelsPath, port: 0 });
  open.push(server);
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${server.url}api/label`, {
      method: "POST",
      headers: { "content-type": "application/json", [TOKEN_HEADER]: server.token, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const stored = () => readFileSync(labelsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LabelRecord);
  return { server, labelsPath, post, stored };
}

describe("review server pages and items", () => {
  it("binds to loopback and prints a loopback URL", async () => {
    const { server } = await start();
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  });

  it("serves one self-contained page with no external URLs", async () => {
    const { server } = await start();
    const res = await fetch(server.url);
    const html = await res.text();
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/<(script|link|img)[^>]+(src|href)=/);
    expect(html).not.toContain("innerHTML");
    expect(html).toContain(`content="${server.token}"`);
  });

  it("lists items merged with existing labels", async () => {
    const existing: LabelRecord = { schema: "markscheme.label/v1", id: "case:a", output: "x", label: "fail", critique: "wrong menu", ts: "t" };
    const { server } = await start([existing]);
    const { items } = (await (await fetch(`${server.url}api/items`, { headers: { [TOKEN_HEADER]: server.token } })).json()) as { items: Array<ReviewItem & { label: string | null; critique: string; notes: string }> };
    expect(items.map((i) => [i.id, i.label, i.critique])).toEqual([
      ["case:a", "fail", "wrong menu"],
      ["case:b", null, ""],
    ]);
    expect(items[0]?.checks).toEqual(["contains (fail): missing"]);
  });

  it("answers 404 and 405 for other routes", async () => {
    const { server } = await start();
    expect((await fetch(`${server.url}nope`)).status).toBe(404);
    expect((await fetch(`${server.url}api/label`)).status).toBe(405);
  });
});

describe("review server label endpoint", () => {
  it("saves a label with a server-side timestamp and returns the record", async () => {
    const { post, stored } = await start();
    const before = Date.now();
    const res = await post({ id: "case:a", label: "fail", critique: "Wrong menu path", notes: "n" });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as LabelRecord;
    expect(saved).toMatchObject({ schema: "markscheme.label/v1", id: "case:a", input: "How do I add a task?", label: "fail", critique: "Wrong menu path", notes: "n", source: { kind: "results", caseId: "a" } });
    expect(Date.parse(saved.ts)).toBeGreaterThanOrEqual(before - 1000);
    expect(stored()).toEqual([saved]);
  });

  it("upserts: one record per id, others kept, other fields preserved", async () => {
    const other: LabelRecord = { schema: "markscheme.label/v1", id: "case:zzz", output: "z", label: "pass", ts: "t" };
    const mine: LabelRecord = { schema: "markscheme.label/v1", id: "case:a", output: "old", label: "fail", critique: "c", failureModes: ["menu path"], labeller: "bosco", ts: "t" };
    const { post, stored } = await start([other, mine]);
    await post({ id: "case:a", label: "pass", critique: "" });
    await post({ id: "case:b", label: "fail" });
    await post({ id: "case:a", label: "pass", notes: "ok now" });
    const records = stored();
    expect(records.map((r) => r.id)).toEqual(["case:zzz", "case:a", "case:b"]);
    expect(records[1]).toMatchObject({ label: "pass", notes: "ok now", failureModes: ["menu path"], labeller: "bosco", output: "<img src=x onerror=alert(1)>" });
    expect(records[1]).not.toHaveProperty("critique");
    expect(records[0]).toEqual(other);
  });

  it("clears a label with null", async () => {
    const { post, stored } = await start();
    await post({ id: "case:a", label: "pass" });
    await post({ id: "case:a", label: null });
    expect(stored()).toHaveLength(1);
    expect(stored()[0]?.label).toBeNull();
  });

  it("survives many concurrent saves", async () => {
    const { post, stored } = await start();
    await Promise.all(Array.from({ length: 20 }, (_, i) => post({ id: i % 2 ? "case:a" : "case:b", label: "fail", notes: `n${i}` })));
    expect(stored().map((r) => r.id).sort()).toEqual(["case:a", "case:b"]);
  });

  it("rejects a missing or wrong token", async () => {
    const { post, stored } = await start();
    expect((await post({ id: "case:a", label: "pass" }, { [TOKEN_HEADER]: "nope" })).status).toBe(403);
    expect((await post({ id: "case:a", label: "pass" }, { [TOKEN_HEADER]: "" })).status).toBe(403);
    expect(() => stored()).toThrow();
  });

  it("rejects the wrong content type", async () => {
    const { post } = await start();
    const res = await post("id=case:a", { "content-type": "text/plain" });
    expect(res.status).toBe(415);
  });

  it("rejects bodies over 1 MB", async () => {
    const { post } = await start();
    const res = await post({ id: "case:a", label: "fail", notes: "x".repeat(MAX_BODY_BYTES + 10) });
    expect(res.status).toBe(413);
  });

  it("rejects unknown ids and invalid bodies", async () => {
    const { post } = await start();
    expect((await post({ id: "case:nope", label: "pass" })).status).toBe(404);
    expect((await post({ id: "case:a", label: "maybe" })).status).toBe(400);
    expect((await post({ id: "case:a" })).status).toBe(400);
    expect((await post({ id: "case:a", label: "pass", ts: "1999-01-01T00:00:00Z" })).status).toBe(400);
    expect((await post("{not json")).status).toBe(400);
  });
});

describe("review server host and bind guards", () => {
  it("rejects a wrong Host header (DNS rebinding)", async () => {
    const { server } = await start();
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: Number(new URL(server.url).port), path: "/api/items", headers: { host: "evil.example:80" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("refuses non-loopback hosts unless allowed", async () => {
    await expect(startReviewServer({ items: ITEMS, labelsPath: "x", host: "0.0.0.0", port: 0 })).rejects.toThrow("not a loopback address");
  });

  it("reports a busy port clearly", async () => {
    const { server } = await start();
    const port = Number(new URL(server.url).port);
    await expect(startReviewServer({ items: ITEMS, labelsPath: "x", port })).rejects.toThrow(`port ${port} is already in use`);
  });

  it("allows a non-loopback host when asked, and reports it", async () => {
    const server = await startReviewServer({ items: ITEMS, labelsPath: "x", host: "0.0.0.0", port: 0, allowRemote: true });
    open.push(server);
    const res = await fetch(`http://127.0.0.1:${new URL(server.url).port}/`);
    expect(res.status).toBe(403);
  });
});

describe("cmdReview", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "ms-cmd-"));
    writeFileSync(join(dir, "results.json"), JSON.stringify({ schema: "markscheme.run/v1", cases: [{ caseId: "a", output: "o", checks: [] }] }));
    const out: string[] = [];
    const err: string[] = [];
    return { dir, out, err, io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd: dir } };
  }

  it("serves until interrupted, then exits 0", async () => {
    const { io, out } = setup();
    const done = cmdReview(["results.json", "--port", "0", "--no-open"], io);
    await waitFor(() => out.join("").includes("Open http://"));
    const url = /Open (http:\/\/\S+)/.exec(out.join(""))?.[1] ?? "";
    expect((await fetch(url)).status).toBe(200);
    process.emit("SIGINT");
    expect(await done).toBe(0);
    expect(out.join("")).toContain("Labels are saved to");
    await expect(fetch(url)).rejects.toThrow();
  });

  it("warns when --host is not loopback", async () => {
    const { io, err, out } = setup();
    const done = cmdReview(["results.json", "--port", "0", "--no-open", "--host", "0.0.0.0", "--allow-remote"], io);
    await waitFor(() => out.join("").includes("Open http://"));
    process.emit("SIGTERM");
    await done;
    expect(err.join("")).toContain("0.0.0.0 is not a loopback address");
  });

  it("rejects bad usage", async () => {
    const { io } = setup();
    await expect(cmdReview([], io)).rejects.toThrow("exactly one path");
    await expect(cmdReview(["results.json", "--port", "abc"], io)).rejects.toThrow("--port");
    await expect(cmdReview(["missing.json"], io)).rejects.toThrow("not found");
  });
});

async function waitFor(test: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("timed out");
}
