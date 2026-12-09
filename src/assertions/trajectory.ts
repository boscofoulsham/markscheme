// Trajectory assertions on traces. CONTRACT stub by the lead; the traces builder implements it.
// Outcome checks stay primary: these check the path an agent took and are documented as secondary.

import type { AssertionContext } from "../assertions.ts";
import type { AssertionType } from "../types.ts";
import type { Verdict } from "./verdict.ts";

export const TRAJECTORY_TYPES = [
  "tool-called",
  "tool-not-called",
  "tool-order",
  "tool-args",
  "step-budget",
  "token-budget",
  "cost-budget",
  "latency-budget",
  "no-loop",
  "no-error-unhandled",
] as const satisfies readonly AssertionType[];

export type TrajectoryType = (typeof TRAJECTORY_TYPES)[number];

export function isTrajectoryType(type: string): type is TrajectoryType {
  return (TRAJECTORY_TYPES as readonly string[]).includes(type);
}

/**
 * Validates an assertion's `value` at config load. Returns one problem message, or null when valid.
 * The value forms are documented in docs/DESIGN.md (v2, trajectory assertions).
 */
export function validateTrajectoryValue(type: TrajectoryType, value: unknown): string | null {
  void type;
  void value;
  return null;
}

/** Evaluates one trajectory assertion against ctx.traces. Never throws. */
export async function evaluateTrajectory(a: { type: AssertionType; value?: unknown }, ctx: AssertionContext): Promise<Verdict> {
  void a;
  void ctx;
  return { status: "error", message: "trajectory assertions are not implemented yet" };
}
