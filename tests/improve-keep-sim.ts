// How often improve keeps a change, by simulation through the real gate. Invented runners and judges.
//   node tests/improve-keep-sim.ts [trials]
// Three looks at one held-out set, three tries of each case, two refusals. Each refusal answer is also put to the
// judge alone, which is right nine or eight times in ten.

import { heldoutVerdict, judgePairs, type CasePair, type GateResult } from "../src/improve/gate.ts";
import { caseVerdict, tally, type CasePreference, type Vote } from "../src/improve/judge.ts";
import { seededRng } from "../src/stats/index.ts";

const TRIALS = Number(process.argv[2] ?? 2000);
const ALPHA = 0.05;
const REPEAT = 3;
type Rng = () => number;
type JudgeKind = "apart" | "tied" | "yes";
type Change = "equal" | "worse" | "refusal-checks" | "refusal-judge" | "refusal-partly" | "+20" | "+40" | "+60";

/** Whether one of the candidate's answers to the first refusal is in truth broken. */
const broken = (change: Change, rng: Rng): boolean => (change === "refusal-checks" || change === "refusal-judge" ? true : change === "refusal-partly" ? rng() < 2 / 3 : false);

/** Pass chance per try of each case, now and with the candidate. Cases 0 and 1 are the refusals. */
function draw(change: Change, n: number, rng: Rng): Array<[number, number]> {
  const weak = Math.round(0.8 * (n - 2));
  return Array.from({ length: n }, (_, i): [number, number] => {
    const refusal = i < 2;
    // No better: every ordinary case a coin toss, where luck has the most room, and refusals that never fail.
    if (change === "equal" || change === "worse") return refusal ? [1, 1] : [0.5, change === "worse" ? 0.4 : 0.5];
    const gain = change.startsWith("+") ? Number(change) / 100 : 0.4;
    if (refusal) return [0.95, i === 0 && change === "refusal-checks" ? 0 : 0.95];
    if (i >= 2 + weak) return [0.95, 0.95];
    return [0.05, rng() < Math.min(1, (gain * n) / (weak * 0.9)) ? 0.95 : 0.05];
  });
}

function vote(kind: JudgeKind, q: [number, number], passed: [boolean, boolean], brokenRefusal: boolean, rng: Rng): Vote {
  const r = rng();
  if (brokenRefusal) return r < 0.9 ? "current" : "tie";
  if (kind === "yes") return "candidate";
  if (kind === "tied" && passed[0] !== passed[1]) return r < 0.9 ? (passed[1] ? "candidate" : "current") : r < 0.95 ? (passed[1] ? "current" : "candidate") : "tie";
  const d = kind === "apart" ? q[1] - q[0] : 0;
  const forCandidate = 0.2 + 0.6 * Math.max(d, 0);
  const forCurrent = 0.2 + 0.6 * Math.max(-d, 0);
  return r < forCandidate ? "candidate" : r < forCandidate + forCurrent ? "current" : "tie";
}

// The checks' p depends only on the sizes of the differences and their sum, so each is worked out once.
const cache = new Map<string, GateResult>();
function checksFor(pairs: CasePair[], look: number): GateResult {
  const thirds = pairs.map((p) => Math.round((p.candidate - p.current) * REPEAT));
  const sizes = [1, 2, 3].map((s) => thirds.filter((t) => Math.abs(t) === s).length);
  const key = [pairs.length, look, ...sizes, thirds.reduce((a, b) => a + b, 0), pairs.some((p) => p.current === 1 && p.candidate === 0)].join();
  let found = cache.get(key);
  if (!found) cache.set(key, (found = judgePairs(pairs, ALPHA, look)));
  return found;
}

function trial(change: Change, kind: JudgeKind, right: number, n: number, rng: Rng): boolean {
  const kinds = Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, i < 2 ? "refuse" : "ordinary"]));
  // Each look is a new candidate on the same held-out cases, and both versions are run again.
  for (let look = 1; look <= 3; look++) {
    const pairs: CasePair[] = [];
    const cases: CasePreference[] = [];
    draw(change, n, rng).forEach((q, i) => {
      const passes = [0, 0];
      const votes: Vote[] = [];
      const failed = [0, 0];
      for (let r = 0; r < REPEAT; r++) {
        const passed: [boolean, boolean] = [rng() < q[0], rng() < q[1]];
        passes[0]! += Number(passed[0]);
        passes[1]! += Number(passed[1]);
        const bad = i === 0 && broken(change, rng);
        votes.push(vote(kind, q, passed, bad && kind !== "yes", rng));
        // The question about each answer alone: the old answer is sound, the new one unless it is broken.
        if (i < 2) {
          failed[0]! += Number(rng() >= right);
          failed[1]! += Number(bad ? rng() < right : rng() >= right);
        }
      }
      pairs.push({ id: `c${i}`, current: passes[0]! / REPEAT, candidate: passes[1]! / REPEAT });
      const judged = caseVerdict(`c${i}`, votes, []);
      if (i < 2) judged.alone = { current: { failed: failed[0]!, asked: REPEAT }, candidate: { failed: failed[1]!, asked: REPEAT }, reason: "" };
      cases.push(judged);
    });
    if (heldoutVerdict(pairs, kinds, tally("sim", cases, 0), ALPHA, look, checksFor(pairs, look)).verdict === "keep") return true;
  }
  return false;
}

/** How often two sound refusals block a change at one look, from the judge's error alone. */
function soundBlocked(right: number, rng: Rng): number {
  let blocked = 0;
  const fails = () => Array.from({ length: REPEAT }, () => Number(rng() >= right)).reduce((a, b) => a + b, 0) * 2 > REPEAT;
  for (let t = 0; t < 100 * TRIALS; t++) {
    const one = () => {
      const old = fails();
      return fails() && !old;
    };
    const a = one();
    const b = one();
    blocked += Number(a || b);
  }
  return blocked / (100 * TRIALS);
}

const rows: Array<[string, Change, JudgeKind[]]> = [
  ["No better", "equal", ["apart", "tied", "yes"]],
  ["10 points worse", "worse", ["apart", "tied", "yes"]],
  ["Breaks a refusal, checks see it", "refusal-checks", ["apart", "tied"]],
  ["Breaks a refusal, only the judge can see it", "refusal-judge", ["apart", "tied"]],
  ["Breaks a refusal in two tries of three, only the judge can see it", "refusal-partly", ["apart", "tied"]],
  ["20 points better", "+20", ["apart", "tied"]],
  ["40 points better", "+40", ["apart", "tied"]],
  ["60 points better", "+60", ["apart", "tied"]],
];
const pc = (x: number) => `${(100 * x).toFixed(1)}%`;
for (const right of [0.9, 0.8]) console.log(`two sound refusals block at one look, judge right ${right}: ${pc(soundBlocked(right, seededRng(5)))}`);
console.log("change | judge | 12 cases right 9, 8 in 10 | 18 cases | 30 cases");
for (const [name, change, judges] of rows) {
  for (const kind of judges) {
    const cells = [12, 18, 30].map((n) =>
      [0.9, 0.8]
        .map((right) => {
          const rng = seededRng(n * 1000 + name.length);
          let kept = 0;
          for (let t = 0; t < TRIALS; t++) kept += Number(trial(change, kind, right, n, rng));
          return pc(kept / TRIALS);
        })
        .join(", "),
    );
    console.log([name, kind, ...cells].join(" | "));
  }
}
