// Takes secrets out of a result before it is stored, posted, printed or handed to the agent: a proof can print a .env.

import { redactDeep, secretValues } from "../secrets.ts";
import type { VerifyResult } from "./types.ts";

export function redactResult<T extends VerifyResult>(result: T, env: Record<string, string | undefined>): T {
  // The fingerprint is a hash that markscheme made, and must still match.
  return { ...redactDeep(result, secretValues(env)), fingerprint: result.fingerprint };
}
