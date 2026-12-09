import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMockJudge } from "../src/judge/index.ts";
import type { JudgeRequest } from "../src/types.ts";
import { loadDimensions } from "../src/synth/dimensions.ts";
import { GENERATION_SCHEMA, generationRubric, SYNTH_RUBRIC_ID } from "../src/synth/generate.ts";
import { buildFixture, MAX_ANSWER_BYTES, NO_RECORDING, parseAnswer, readAnswer } from "../scripts/build-recorded-fixtures.ts";
import {
  ANSWER_LINE,
  AXIAL_PROMPT,
  axialRequest,
  allRequests,
  recordingJudge,
  REPO_ROOT,
  renderPromptFile,
  stalePrompts,
  SYNTH_PROMPTS_DIR,
  SYNTH_RUN,
  synthRequests,
} from "../scripts/dump-prompts.ts";

const SCHEMA = { type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false };

function request(input: string, extra: Partial<JudgeRequest> = {}): JudgeRequest {
  return { rubricId: "r", rubric: "Write one message.", input, schema: SCHEMA, ...extra };
}

describe("recordingJudge", () => {
  it("records each request and answers skipped", async () => {
    const { judge, requests } = recordingJudge();
    expect(judge.available()).toBe(true);
    const answer = await judge.judge(request("hello"));
    expect(answer.status).toBe("skipped");
    expect(requests).toEqual([request("hello")]);
  });
});

describe("synthRequests", () => {
  it("gives one request per sampled combination, named by synth's case id", async () => {
    const dumped = await synthRequests();
    expect(dumped).toHaveLength(SYNTH_RUN.count);
    expect(new Set(dumped.map((d) => d.id)).size).toBe(SYNTH_RUN.count);
    for (const d of dumped) {
      expect(d.id).toMatch(/^synth-[a-z-]+$/);
      expect(d.promptPath).toBe(`${SYNTH_PROMPTS_DIR}/${d.id}.txt`);
      const key = /key: persona=([a-z-]+); scenario=([a-z-]+); difficulty=([a-z-]+);/.exec(d.request.input);
      expect(key).not.toBeNull();
      expect(d.id).toBe(`synth-${key?.slice(1).join("-")}`);
    }
  });

  it("uses synth's own rubric and schema", async () => {
    const spec = loadDimensions(join(REPO_ROOT, SYNTH_RUN.dimensions));
    for (const d of await synthRequests()) {
      expect(d.request).toMatchObject({ rubricId: SYNTH_RUBRIC_ID, rubric: generationRubric(spec), schema: GENERATION_SCHEMA });
      expect(d.request.input.startsWith("Product or agent under test:\nTickly is a to-do app")).toBe(true);
    }
  });
});

describe("axialRequest", () => {
  it("gives the single taxonomy request with the eight failed notes, already escaped", async () => {
    const dumped = await axialRequest();
    expect(dumped.promptPath).toBe(AXIAL_PROMPT);
    expect(dumped.request.inputEscaped).toBe(true);
    expect(dumped.request.input.split("\n").map((line) => /^\[(n\d+)\]/.exec(line)?.[1])).toEqual(["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8"]);
    expect(dumped.request.rubric).toContain("at most 8 failure modes");
  });
});

describe("renderPromptFile", () => {
  it("holds the system prompt, the escaped user message, the schema and the answer line", () => {
    const text = renderPromptFile(request("a <b> & c"));
    expect(text).toContain("=== SYSTEM PROMPT ===\nYou are an evaluation judge.");
    expect(text).toContain("<rubric>\n\nWrite one message.\n\n</rubric>");
    expect(text).toContain("=== USER MESSAGE ===\n<material>\na &lt;b&gt; &amp; c\n</material>");
    expect(text).toContain(`=== JSON SCHEMA OF THE ANSWER ===\n${JSON.stringify(SCHEMA, null, 2)}`);
    expect(text.endsWith(`\n${ANSWER_LINE}\n`)).toBe(true);
  });

  it("does not escape a frame that is already escaped", () => {
    expect(renderPromptFile(request("[n1] x &lt; y", { inputEscaped: true }))).toContain("<material>\n[n1] x &lt; y\n</material>");
  });
});

describe("stalePrompts", () => {
  it("finds the committed prompt files up to date", async () => {
    expect(await stalePrompts(await allRequests())).toEqual([]);
  });

  it("lists files that are missing or differ", async () => {
    const root = mkdtempSync(join(tmpdir(), "ms-recorded-"));
    const dumped = await allRequests();
    mkdirSync(join(root, "examples/review/recorded"), { recursive: true });
    writeFileSync(join(root, AXIAL_PROMPT), "edited\n");
    const stale = await stalePrompts(dumped, root);
    expect(stale).toHaveLength(dumped.length);
    expect(stale).toContain(AXIAL_PROMPT);
  });
});

describe("parseAnswer", () => {
  it("accepts a JSON answer that fits the schema, with or without a code fence", () => {
    expect(parseAnswer('{"input": "hi"}', request("x"))).toEqual({ ok: true, value: { input: "hi" } });
    expect(parseAnswer('```json\n{"input": "hi"}\n```', request("x"))).toEqual({ ok: true, value: { input: "hi" } });
  });

  it("refuses prose, a missing key, a wrong type and the mock's reserved $error key", () => {
    expect(parseAnswer('Here you go: {"input": "hi"}', request("x"))).toEqual({ ok: false, reason: "judge answer is not valid JSON" });
    expect(parseAnswer("{}", request("x"))).toMatchObject({ ok: false, reason: expect.stringContaining("missing required keys: input") });
    expect(parseAnswer('{"input": 3}', request("x"))).toMatchObject({ ok: false, reason: expect.stringContaining('"input"') });
    expect(parseAnswer('{"input": "hi", "$error": "x"}', request("x"))).toMatchObject({ ok: false, reason: expect.stringContaining("$error") });
  });
});

describe("readAnswer", () => {
  const dir = mkdtempSync(join(tmpdir(), "ms-answers-"));

  it("reads and parses an answer file", async () => {
    writeFileSync(join(dir, "ok.json"), '{"input": "hi"}\n');
    expect(await readAnswer(join(dir, "ok.json"), request("x"))).toEqual({ ok: true, value: { input: "hi" } });
  });

  it("refuses a missing file, a directory and a file over the size cap", async () => {
    expect(await readAnswer(join(dir, "none.json"), request("x"))).toEqual({ ok: false, reason: "file not found" });
    expect(await readAnswer(dir, request("x"))).toEqual({ ok: false, reason: "not a file" });
    writeFileSync(join(dir, "big.json"), `{"input": "${"a".repeat(MAX_ANSWER_BYTES)}"}`);
    expect(await readAnswer(join(dir, "big.json"), request("x"))).toMatchObject({ ok: false, reason: expect.stringContaining("over the limit") });
  });
});

describe("buildFixture", () => {
  it("makes the mock judge return each answer for its own request and an error for any other", async () => {
    const a = request("key: persona=a;");
    const b = request("key: persona=b;");
    const judge = createMockJudge(buildFixture([{ request: a, answer: { input: "from a" } }, { request: b, answer: { input: "from b" } }]));
    expect(await judge.judge(b)).toMatchObject({ status: "ok", output: { input: "from b" } });
    expect(await judge.judge(a)).toMatchObject({ status: "ok", output: { input: "from a" } });
    expect(await judge.judge(request("key: persona=c;"))).toEqual({ status: "error", reason: `mock: ${NO_RECORDING.$error}`, model: "mock" });
  });

  it("refuses two requests with the same input", () => {
    expect(() => buildFixture([{ request: request("same"), answer: { input: "1" } }, { request: request("same"), answer: { input: "2" } }])).toThrow(/same input/);
  });
});
