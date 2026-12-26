// A checker that calls no model, for tests: it answers from a value, a function or a JSON fixture, and records what
// it was asked. It is never in the list that "auto" chooses from.

import { readFile } from "node:fs/promises";
import { parseAnswer, validate } from "./answer.ts";
import type { AdapterId, AgentAdapter, AgentRequest, AgentResult, Lab, SignIn } from "./types.ts";

type Env = Record<string, string | undefined>;

export const FAKE_FIXTURE_VARIABLE = "MARKSCHEME_FAKE_FIXTURE";

/** A string is the answer's text, any other object its JSON, and a whole AgentResult is returned as it is. */
export type FakeAnswer = string | object | AgentResult;

export interface FakeOptions {
  answer: FakeAnswer | ((req: AgentRequest) => FakeAnswer | Promise<FakeAnswer>) | { fixture: string };
  /** Lets a test stand a fake in for another adapter. */
  id?: AdapterId;
  lab?: Lab;
  signIn?: SignIn;
  provenLive?: boolean;
}

export interface FakeAdapter extends AgentAdapter {
  readonly requests: AgentRequest[];
}

const STATUSES = new Set(["ok", "skipped", "error"]);

function isResult(answer: unknown): answer is AgentResult {
  const status = (answer as { status?: unknown } | null)?.status;
  return typeof status === "string" && STATUSES.has(status) && ("text" in (answer as object) || "reason" in (answer as object));
}

export function createFakeAdapter(opts: FakeOptions): FakeAdapter {
  const requests: AgentRequest[] = [];
  const signedIn: SignIn = opts.signIn ?? { state: "ready" };

  async function answerFor(req: AgentRequest): Promise<FakeAnswer> {
    const { answer } = opts;
    if (typeof answer === "function") return (answer as (r: AgentRequest) => FakeAnswer)(req);
    if (typeof answer === "object" && "fixture" in answer && typeof answer.fixture === "string") {
      return JSON.parse(await readFile(answer.fixture, "utf8")) as FakeAnswer;
    }
    return answer;
  }

  async function run(req: AgentRequest): Promise<AgentResult> {
    requests.push(req);
    if (signedIn.state === "not_installed" || signedIn.state === "not_signed_in") return { status: "skipped", reason: signedIn.reason };
    const answer = await answerFor(req);
    if (isResult(answer)) return answer;
    const text = typeof answer === "string" ? answer : JSON.stringify(answer);
    let json: unknown;
    if (req.schema) {
      // The same check as the real adapters make, so a test cannot pass with an answer a real checker could not give.
      const checked = typeof answer === "string" ? parseAnswer(answer, req.schema) : validate(answer, req.schema);
      if (!checked.ok) return { status: "error", reason: `fake checker did not answer as asked: ${checked.reason}`, ms: 0 };
      json = checked.value;
    } else if (typeof answer !== "string") {
      json = answer;
    }
    return { status: "ok", text, ...(json === undefined ? {} : { json }), model: req.model ?? "fake-model", ms: 0, notes: [] };
  }

  return {
    id: opts.id ?? "fake",
    lab: opts.lab ?? "other",
    provenLive: opts.provenLive ?? false,
    signIn: async () => signedIn,
    run,
    requests,
  };
}

/** The "fake" checker by name: only works when a fixture file is pointed at. */
export function fakeFromEnvironment(env: Env): AgentAdapter {
  const fixture = env[FAKE_FIXTURE_VARIABLE]?.trim();
  if (!fixture) return createFakeAdapter({ answer: "", signIn: { state: "not_installed", reason: `the fake checker needs ${FAKE_FIXTURE_VARIABLE}` } });
  return createFakeAdapter({ answer: { fixture } });
}
