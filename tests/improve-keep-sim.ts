// How often each rule keeps a change, by simulation through the real gate. Invented runners and judges.
//   node tests/improve-keep-sim.ts [trials]
// Three looks at one held-out set, three tries of each case, two refusals. The old rule asked the judge to pass the
// checks' rising bar and let any net preference for the old answer block a refusal.

import { combine, heldoutVerdict, judgePairs, type CasePair, type GateResult } from "../src/improve/gate.ts";
import { caseVerdict, tally, type CasePreference, type Vote } from "../src/improve/judge.ts";
import { seededRng } from "../src/stats/index.ts";

const TRIALS = Number(process.argv[2] ?? 2000);
const ALPHA = 0.05;
const REPEAT = 3;
type Rng = () => number;
type JudgeKind = "apart" | "tied" | "yes";
type Change = "equal" | "worse" | "refusal-checks" | "refusal-judge" | "+20" | "+40" | "+60";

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

function trial(change: Change, kind: JudgeKind, n: number, rng: Rng): { old: boolean; now: boolean } {
  let old = false;
  let now = false;
  const kinds = Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, i < 2 ? "refuse" : "ordinary"]));
  // Each look is a new candidate on the same held-out cases, and both versions are run again.
  for (let look = 1; look <= 3 && !(old && now); look++) {
    const pairs: CasePair[] = [];
    const cases: CasePreference[] = [];
    draw(change, n, rng).forEach((q, i) => {
      const passes = [0, 0];
      const votes: Vote[] = [];
      for (let r = 0; r < REPEAT; r++) {
        const passed: [boolean, boolean] = [rng() < q[0], rng() < q[1]];
        passes[0]! += Number(passed[0]);
        passes[1]! += Number(passed[1]);
        votes.push(vote(kind, q, passed, i === 0 && change.startsWith("refusal") && (kind !== "yes"), rng));
      }
      pairs.push({ id: `c${i}`, current: passes[0]! / REPEAT, candidate: passes[1]! / REPEAT });
      cases.push(caseVerdict(`c${i}`, votes, []));
    });
    const judge = tally("sim", cases, 0);
    const checks = checksFor(pairs, look);
    now ||= heldoutVerdict(pairs, kinds, judge, ALPHA, look, checks).verdict === "keep";
    const refusalWorse = [0, 1].some((i) => pairs[i]!.candidate < pairs[i]!.current || judge.cases[i]!.preference === "current");
    old ||= !refusalWorse && combine(checks, judge, checks.threshold).verdict === "keep";
  }
  return { old, now };
}

const rows: Array<[string, Change, JudgeKind[]]> = [
  ["No better", "equal", ["apart", "tied", "yes"]],
  ["10 points worse", "worse", ["apart", "tied", "yes"]],
  ["Breaks a refusal, checks see it", "refusal-checks", ["apart", "tied"]],
  ["Breaks a refusal, only the judge can see it", "refusal-judge", ["apart", "tied"]],
  ["20 points better", "+20", ["apart", "tied"]],
  ["40 points better", "+40", ["apart", "tied"]],
  ["60 points better", "+60", ["apart", "tied"]],
];
const pc = (k: number) => `${((100 * k) / TRIALS).toFixed(1)}%`;
console.log("change | judge | 12 cases old, new | 18 cases old, new | 30 cases old, new");
for (const [name, change, judges] of rows) {
  for (const kind of judges) {
    const cells = [12, 18, 30].map((n) => {
      const rng = seededRng(n * 1000 + name.length);
      let old = 0;
      let now = 0;
      for (let t = 0; t < TRIALS; t++) {
        const r = trial(change, kind, n, rng);
        old += Number(r.old);
        now += Number(r.now);
      }
      return `${pc(old)}, ${pc(now)}`;
    });
    console.log([name, kind, ...cells].join(" | "));
  }
}
