// Statistics used by calibration, reliability and comparison. Pure functions, no dependencies.
// CONTRACT written by the lead: the exported names and signatures are fixed. Implementations live in the files
// below, each with full JSDoc on the method, defaults and edge cases. Every function is tested against textbook
// or hand-computed values in tests/stats*.test.ts.

export type { Rng } from "./rng.ts";
export { seededRng } from "./rng.ts";
export { mean, variance, quantile } from "./descriptive.ts";
export { wilson, choose, passAtK, passHatK } from "./proportions.ts";
export type { Confusion } from "./agreement.ts";
export { confusion, classify, cohensKappa, roganGladen, correctedPassRate } from "./agreement.ts";
export { stratifiedSplit } from "./split.ts";
export { mcnemar, pairedBootstrap } from "./significance.ts";
export { erfc } from "./special.ts";
