import { mkdtempSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { cmdReview } from "../src/review/index.ts";
import type { ReviewItem } from "../src/review/items.ts";
import { expectedHostHeaders, isWildcardHost, startReviewServer, type ReviewServer } from "../src/review/server.ts";

const ITEMS: ReviewItem[] = [{ id: "case:a", output: "o", checks: [], steps: [], source: { kind: "results", caseId: "a" } }];

let open: ReviewServer[] = [];
afterEach(async () => {
  await Promise.all(open.map((s) => s.close()));
  open = [];
});

/** GET / with an explicit Host header, sent over a real socket to `address:port`. */
function statusFor(address: string, port: number, hostHeader: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: address, port, path: "/", headers: { host: hostHeader } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

const externalAddress = Object.values(networkInterfaces())
  .flat()
  .find((i) => i?.family === "IPv4" && !i.internal)?.address;

describe("isWildcardHost", () => {
  it.each(["", " ", "0.0.0.0", "0", "00.0.0.0", "::", "[::]", "0:0:0:0:0:0:0:0"])("treats %j as a wildcard", (host) => {
    expect(isWildcardHost(host)).toBe(true);
  });
  it.each(["127.0.0.1", "localhost", "192.168.1.20", "::1", "[::1]", "10.0.0.0", "fe80::1", "myhost.local"])("does not treat %j as a wildcard", (host) => {
    expect(isWildcardHost(host)).toBe(false);
  });
});

describe("expectedHostHeaders", () => {
  it("accepts the address and localhost on an IPv4 loopback bind", () => {
    expect(expectedHostHeaders("127.0.0.1", 4317)).toEqual(["127.0.0.1:4317", "localhost:4317"]);
  });
  it("accepts localhost alone when bound to localhost", () => {
    expect(expectedHostHeaders("localhost", 80)).toEqual(["localhost:80"]);
  });
  it("brackets IPv6 and accepts localhost on ::1", () => {
    expect(expectedHostHeaders("::1", 9)).toEqual(["[::1]:9", "localhost:9"]);
  });
  it("accepts only the exact address on a remote bind, lower-cased", () => {
    expect(expectedHostHeaders("192.168.1.20", 4317)).toEqual(["192.168.1.20:4317"]);
    expect(expectedHostHeaders("MyHost.Local", 4317)).toEqual(["myhost.local:4317"]);
    expect(expectedHostHeaders("fe80::1", 4317)).toEqual(["[fe80::1]:4317"]);
  });
});

describe("review server Host check", () => {
  it("accepts 127.0.0.1:port and localhost:port on a loopback bind, and nothing else", async () => {
    const server = await startReviewServer({ items: ITEMS, labelsPath: "x", port: 0 });
    open.push(server);
    const port = Number(new URL(server.url).port);
    expect(await statusFor("127.0.0.1", port, `127.0.0.1:${port}`)).toBe(200);
    expect(await statusFor("127.0.0.1", port, `localhost:${port}`)).toBe(200);
    expect(await statusFor("127.0.0.1", port, `LOCALHOST:${port}`)).toBe(200);
    expect(await statusFor("127.0.0.1", port, "127.0.0.1")).toBe(403);
    expect(await statusFor("127.0.0.1", port, `127.0.0.1:${port + 1}`)).toBe(403);
    expect(await statusFor("127.0.0.1", port, `0.0.0.0:${port}`)).toBe(403);
    expect(await statusFor("127.0.0.1", port, `evil.example:${port}`)).toBe(403);
  });

  it("expects the exact bound address on another loopback address", async () => {
    const server = await startReviewServer({ items: ITEMS, labelsPath: "x", host: "127.0.0.2", port: 0 });
    open.push(server);
    const port = Number(new URL(server.url).port);
    expect(server.url).toBe(`http://127.0.0.2:${port}/`);
    expect(await statusFor("127.0.0.2", port, `127.0.0.2:${port}`)).toBe(200);
    expect(await statusFor("127.0.0.2", port, `127.0.0.1:${port}`)).toBe(403);
  });

  it.runIf(externalAddress !== undefined)("works on a real non-loopback address with --allow-remote", async () => {
    const address = externalAddress ?? "";
    const server = await startReviewServer({ items: ITEMS, labelsPath: "x", host: address, port: 0, allowRemote: true });
    open.push(server);
    const port = Number(new URL(server.url).port);
    expect(server.url).toBe(`http://${address}:${port}/`);
    expect(await statusFor(address, port, `${address}:${port}`)).toBe(200);
    expect(await statusFor(address, port, `localhost:${port}`)).toBe(403);
    expect(await statusFor(address, port, `0.0.0.0:${port}`)).toBe(403);
  });
});

describe("review server bind refusals", () => {
  it.each(["0.0.0.0", "::", "", "[::]"])("refuses the wildcard %j even with allowRemote", async (host) => {
    await expect(startReviewServer({ items: ITEMS, labelsPath: "x", host, port: 0, allowRemote: true })).rejects.toThrow("listens on every interface");
  });

  it("refuses a non-loopback host without allowRemote", async () => {
    await expect(startReviewServer({ items: ITEMS, labelsPath: "x", host: "192.168.1.20", port: 0 })).rejects.toThrow("Add --allow-remote");
  });
});

describe("cmdReview --host", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "ms-remote-"));
    writeFileSync(join(dir, "results.json"), JSON.stringify({ schema: "markscheme.run/v1", cases: [{ caseId: "a", output: "o", checks: [] }] }));
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env: {}, cwd: dir } };
  }

  it.each(["0.0.0.0", "::", ""])("refuses wildcard --host %j and names the fix", async (host) => {
    const { io } = setup();
    const run = cmdReview(["results.json", "--port", "0", "--no-open", "--host", host, "--allow-remote"], io);
    await expect(run).rejects.toThrow("--host 192.168.1.20 --allow-remote");
  });

  it("refuses wildcard --host before the allow-remote check", async () => {
    const { io } = setup();
    await expect(cmdReview(["results.json", "--host", "0.0.0.0"], io)).rejects.toThrow("every interface");
  });

  it("refuses a non-loopback --host without --allow-remote", async () => {
    const { io } = setup();
    await expect(cmdReview(["results.json", "--host", "192.168.1.20"], io)).rejects.toThrow("Add --allow-remote");
  });

  it.runIf(externalAddress !== undefined)("serves on an explicit address with --allow-remote and warns", async () => {
    const { io, out, err } = setup();
    const done = cmdReview(["results.json", "--port", "0", "--no-open", "--host", externalAddress ?? "", "--allow-remote"], io);
    for (let i = 0; i < 200 && !out.join("").includes("Open http://"); i++) await new Promise((r) => setTimeout(r, 25));
    const url = /Open (http:\/\/\S+)/.exec(out.join(""))?.[1] ?? "";
    expect((await fetch(url)).status).toBe(200);
    process.emit("SIGINT");
    expect(await done).toBe(0);
    expect(err.join("")).toContain(`${externalAddress} is not a loopback address`);
  });
});
