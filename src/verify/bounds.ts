// What a command of a check may reach, the same for the checker's shell (guard.ts) and for the proofs that markscheme
// runs again (settle.ts): whether it is run at all, and the wall round it.

import { basename } from "node:path";
import { COPY_VARIABLE } from "./holder.ts";
import { actsOutside, type Seen } from "./outside.ts";
import { closeOff, socketsToClose, through, type Wall } from "./wall.ts";

type Env = Record<string, string | undefined>;

export interface Bounds {
  wall?: Wall | undefined;
  /** The temporary folder of the copy (holder.ts). */
  holder: string;
}

export const whyRefused = (why: string): string => `this would act on the outside (${why}), and a check may not push, publish, deploy or send`;

export interface Bounded {
  /** Why it may not be run. */
  refused?: string;
  /** Whether a command that uses Docker was seen in it. */
  docker: boolean;
  /** Changes the variables that the command gets, and says what to start instead of its shell. */
  enclose: (env: Env) => (argv: string[]) => string[];
}

/** `env` holds the variables as the text would see them, and `also` further folders whose scripts are read. */
export function boundsOf(text: string, repo: string, { wall, holder }: Bounds, opts: { env: Env; also?: string[] }): Bounded {
  const seen: Seen = {};
  let refused: string | undefined;
  try {
    refused = actsOutside(text, repo, { ...opts, reach: !wall ? "all" : wall.closes === "machine" ? "none" : "machine", seen });
  } catch {
    // A command that cannot be read is run, behind the wall.
  }
  return {
    ...(refused === undefined ? {} : { refused }),
    docker: seen.docker === true,
    enclose: (env) => {
      const sockets = wall ? socketsToClose(env) : [];
      closeOff(env, { wall, tests: seen.tests });
      env[COPY_VARIABLE] = basename(holder);
      return (argv) => (wall ? through(wall, argv, sockets) : argv);
    },
  };
}
