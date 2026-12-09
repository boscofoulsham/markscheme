// Statistics used by calibration, reliability and comparison. Pure functions, no dependencies.
// CONTRACT written by the lead: the exported names and signatures are fixed. Implementations live in the files
// below, each with full JSDoc on the method, defaults and edge cases. Every function is tested against textbook
// or hand-computed values in tests/stats*.test.ts.

export type { Rng } from "./rng.ts";
export { seededRng } from "./rng.ts";
export { mean, variance, quantile } from "./descriptive.ts";
export type { ClusterCount } from "./proportions.ts";
export { wilson, choose, passAtK, passHatK, clusteredPassRate } from "./proportions.ts";
export type { Confusion } from "./agreement.ts";
export { confusion, classify, cohensKappa, roganGladen, correctedPassRate } from "./agreement.ts";
export { stratifiedSplit } from "./split.ts";
export type { SignFlipResult } from "./significance.ts";
export { mcnemar, pairedBootstrap, signFlipTest } from "./significance.ts";
export { erfc } from "./special.ts";
export type { Partition, PairCounts } from "./partition.ts";
export { pairCounts, adjustedRandIndex } from "./partition.ts";
