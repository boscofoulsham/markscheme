// Coverage simulation for the suite pass-rate intervals in src/reliability (docs/DESIGN.md 7.4).
//
// Each case has its own true pass rate, drawn from Beta(a, b) with mean 0.75; the spread of that Beta sets
// how alike the attempts of one case are (the intra-class correlation, ICC = 1 / (a + b + 1)). Each case runs
// m attempts. The estimand is the mean pass rate over cases like these (0.75). We count how often each 95%
// interval contains it: the Wilson interval on all attempts (attempts treated as independent), and
// passRateInterval (a bootstrap over whole cases, widened to cover the Wilson interval).
//
// Run: node scripts/interval-coverage.ts [runs]   (default 2000 runs per setting; seeded, so reproducible).
// With the default, `node scripts/interval-coverage.ts > scripts/interval-coverage.txt` rebuilds the committed file.

import { passRateInterval } from "../src/reliability/index.ts";
import { seededRng, wilson } from "../src/stats/index.ts";
import type { AttemptResult, CaseResult } from "../src/types.ts";

const runs = Number(process.argv[2] ?? 2000);
const rng = seededRng(20261209);
const MEAN = 0.75;

/** Beta(a, b) draw from two gamma draws (Marsaglia and Tsang), using the seeded generator. */
function gamma(shape: number): number {
  if (shape < 1) return gamma(shape + 1) * rng() ** (1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      // Box-Muller normal from the seeded generator.
      x = Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}
const beta = (a: number, b: number) => {
  const x = gamma(a);
  return x / (x + gamma(b));
};

function attempt(i: number, passed: boolean): AttemptResult {
  return { attempt: i + 1, output: "", exitCode: 0, durationMs: 0, score: passed ? 1 : 0, passed };
}

function simulate(cases: number, m: number, icc: number): { wilson: number; caseInterval: number } {
  const total = 1 / icc - 1; // a + b
  const a = MEAN * total;
  const b = (1 - MEAN) * total;
  let coveredWilson = 0;
  let coveredCase = 0;
  for (let r = 0; r < runs; r++) {
    const results: CaseResult[] = [];
    let passes = 0;
    for (let c = 0; c < cases; c++) {
      const p = beta(a, b);
      const attempts = Array.from({ length: m }, (_, i) => attempt(i, rng() < p));
      passes += attempts.filter((x) => x.passed).length;
      results.push({ caseId: `c${c}`, output: "", exitCode: 0, durationMs: 0, checks: [], attempts });
    }
    const w = wilson(passes, cases * m);
    if (w.lo <= MEAN && MEAN <= w.hi) coveredWilson += 1;
    const ci = passRateInterval(results);
    if (ci && ci.lo <= MEAN && MEAN <= ci.hi) coveredCase += 1;
  }
  return { wilson: coveredWilson / runs, caseInterval: coveredCase / runs };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
console.log(`Coverage of nominal 95% intervals for the suite pass rate (true mean ${MEAN}, ${runs} runs per row)\n`);
console.log("cases  attempts  ICC   Wilson on attempts  passRateInterval");
for (const cases of [4, 10, 30]) {
  for (const m of [5, 10]) {
    for (const icc of [0.05, 0.2, 0.5]) {
      const r = simulate(cases, m, icc);
      console.log(`${String(cases).padStart(5)}  ${String(m).padStart(8)}  ${icc.toFixed(2)}  ${pct(r.wilson).padStart(18)}  ${pct(r.caseInterval).padStart(16)}`);
    }
  }
}
