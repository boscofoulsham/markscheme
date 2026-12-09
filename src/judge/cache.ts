// Disk cache for judge answers. Only successful answers are stored; a hit returns cached: true.
// A cached answer is trusted as it is, so the cache folder must not be writable by anything being judged.
// markscheme run uses no cache unless --judge-cache names one; calibrate, copy and weekly (no agent runs) do.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Judge, JudgeRequest, JudgeResponse, JudgeUsage, JsonSchema } from "../types.ts";
import { HARNESS_VERSION } from "../version.ts";

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** JSON with object keys sorted, so equivalent schemas give the same cache key. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Cache key: sha256 over model, rubric id, rubric hash, input hash, schema and harness version, plus a marker
 * when the input is a pre-escaped frame (it is then sent without a second escape, so the prompt differs).
 */
export function cacheKey(
  model: string,
  req: { rubricId: string; rubric: string; input: string; schema: JsonSchema; inputEscaped?: boolean },
  harnessVersion: string = HARNESS_VERSION,
): string {
  const parts: unknown[] = [model, req.rubricId, sha256(req.rubric), sha256(req.input), stableStringify(req.schema), harnessVersion];
  if (req.inputEscaped === true) parts.push("input-escaped");
  return sha256(stableStringify(parts));
}

interface CacheEntry {
  harnessVersion: string;
  judge: string;
  rubricId: string;
  response: { status: "ok"; output: unknown; model: string; usage?: JudgeUsage };
}

/** Reads an entry, or undefined when it is missing, corrupt or written for another rubric or harness version. */
async function readEntry(file: string, rubricId: string): Promise<CacheEntry | undefined> {
  try {
    const entry = JSON.parse(await readFile(file, "utf8")) as CacheEntry;
    const matches = entry?.harnessVersion === HARNESS_VERSION && entry.rubricId === rubricId;
    if (matches && entry.response?.status === "ok" && typeof entry.response.model === "string") return entry;
  } catch {
    // Missing or corrupt entry: treat as a miss.
  }
  return undefined;
}

/**
 * Wrap a judge with a disk cache in `cacheDir`. With no cacheDir the judge is returned unchanged.
 * `scope` replaces the judge id in the key; pass one that names the endpoint when a custom base URL is
 * used, so the same model name on two different servers never shares answers.
 */
export function withCache(judge: Judge, cacheDir: string | undefined, scope: string = judge.id): Judge {
  if (!cacheDir) return judge;
  return {
    id: judge.id,
    available: () => judge.available(),
    async judge<T>(req: JudgeRequest): Promise<JudgeResponse<T>> {
      // An unavailable judge stays skipped: cached answers must not stand in for a missing key.
      if (!judge.available()) return judge.judge<T>(req);
      const key = cacheKey(scope, req);
      const file = join(cacheDir, `${key}.json`);
      const hit = await readEntry(file, req.rubricId);
      if (hit) {
        const { output, model, usage } = hit.response;
        return { status: "ok", output: output as T, model, cached: true, ...(usage ? { usage } : {}) };
      }
      const res = await judge.judge<T>(req);
      if (res.status === "ok" && !res.cached) {
        const entry: CacheEntry = {
          harnessVersion: HARNESS_VERSION,
          judge: judge.id,
          rubricId: req.rubricId,
          response: { status: "ok", output: res.output, model: res.model, ...(res.usage ? { usage: res.usage } : {}) },
        };
        try {
          await mkdir(cacheDir, { recursive: true });
          const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(tmp, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
          await rename(tmp, file);
        } catch {
          // A cache write failure must not fail the judgement.
        }
      }
      return res;
    },
  };
}
