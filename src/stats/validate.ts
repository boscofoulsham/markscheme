// Argument checks shared by the statistics functions. Each throws a RangeError with a plain message.

import type { Rng } from "./rng.ts";
import { seededRng } from "./rng.ts";

/** Throws unless value is an integer in [min, max]. */
export function requireInteger(name: string, value: number, min: number, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    const upper = max === Number.MAX_SAFE_INTEGER ? "" : ` and at most ${max}`;
    throw new RangeError(`${name} must be an integer of at least ${min}${upper}, got ${value}`);
  }
}

/** Throws unless value is a number in [0, 1]. */
export function requireProbability(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${name} must be a number between 0 and 1, got ${value}`);
  }
}

/** Throws unless every value is a finite number. */
export function requireFinite(name: string, values: readonly number[]): void {
  if (!values.every(Number.isFinite)) throw new RangeError(`${name} must contain only finite numbers`);
}

export interface BootstrapSettings {
  iterations: number;
  alpha: number;
  rng: Rng;
}

/** Fills in bootstrap defaults (seededRng(1) when no rng is given) and checks iterations and alpha. */
export function bootstrapSettings(
  opts: { iterations?: number; alpha?: number; rng?: Rng },
  defaultIterations: number,
): BootstrapSettings {
  const iterations = opts.iterations ?? defaultIterations;
  const alpha = opts.alpha ?? 0.05;
  requireInteger("iterations", iterations, 1);
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError(`alpha must be greater than 0 and less than 1, got ${alpha}`);
  }
  return { iterations, alpha, rng: opts.rng ?? seededRng(1) };
}

/** A uniform random index in [0, length). */
export function randomIndex(rng: Rng, length: number): number {
  return Math.floor(rng() * length);
}
