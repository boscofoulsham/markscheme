// Where markscheme keeps its own files for one user. Its own module, so that everything that needs the folder
// agrees on it. MARKSCHEME_HOME moves it, mostly for tests and sandboxes.

import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function markschemeHome(env: Record<string, string | undefined>): string {
  const override = env.MARKSCHEME_HOME?.trim();
  if (override) return resolve(override);
  return join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".markscheme");
}
