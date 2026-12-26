// What a command of a check may reach, the same for the checker's shell (guard.ts) and for the proofs that markscheme
// runs again (settle.ts): whether it is run at all, the wall round it, and Docker.
//
// Docker is closed unless the person opens it with `allow_docker: true`. Then each copy of the repository gets a compose
// project of its own, and a command that uses Docker has no wall round it: the ports of a container are on this
// machine's own network, and a container can reach the web in any case.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findBinary } from "../agents/program.ts";
import { killMarked } from "../util/process-tree.ts";
import { actsOutside, type DockerUse, type Reach } from "./outside.ts";
import { closeOff, socketsToClose, through, type Wall } from "./wall.ts";

type Env = Record<string, string | undefined>;

export interface Bounds {
  wall?: Wall | undefined;
  /** With allow_docker: the names of the containers, volumes and networks that were there before the check. */
  docker?: string[] | undefined;
  /** The compose project of this copy. Every process of its commands has the name in its variables. */
  project: string;
}

export const newProject = (): string => `markscheme-${randomBytes(4).toString("hex")}`;
export const PROJECT = /\bmarkscheme-[0-9a-f]{8}\b/g;

export const whyRefused = (why: string): string => `this would act on the outside (${why}), and a check may not push, publish, deploy or send, nor touch containers it did not start`;

/** Tests that start containers themselves, whose ports are then on this machine's own network. */
const STARTS_CONTAINERS = ["package.json", "pyproject.toml", "requirements.txt", "requirements-dev.txt", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts", "Cargo.toml", "Gemfile"];
const usesTestcontainers = (repo: string): boolean => STARTS_CONTAINERS.some((file) => { try { return /testcontainers/i.test(readFileSync(join(repo, file), "utf8")); } catch { return false; } });

export interface Bounded {
  /** Why it may not be run. */
  refused?: string;
  /** Whether a command that uses Docker was seen in it. */
  docker: boolean;
  /** Changes the variables that the command gets, and says what to start instead of its shell. */
  enclose: (env: Env) => (argv: string[]) => string[];
}

/** `env` holds the variables as the text would see them, and `also` further folders whose scripts are read. */
export function boundsOf(text: string, repo: string, bounds: Bounds, opts: { env: Env; also?: string[] }): Bounded {
  const use: DockerUse = bounds.docker ? { existing: bounds.docker, project: bounds.project } : {};
  const look = (reach: Reach): string | undefined => {
    try {
      return actsOutside(text, repo, { ...opts, reach, docker: use });
    } catch {
      // A command that cannot be read is run, behind the wall.
      return undefined;
    }
  };
  let refused = look(!bounds.wall ? "all" : bounds.wall.closes === "machine" ? "none" : "machine");
  const open = bounds.docker !== undefined && (use.used === true || usesTestcontainers(repo));
  const wall = open ? undefined : bounds.wall;
  if (open && bounds.wall) refused ??= look("all");
  return {
    ...(refused === undefined ? {} : { refused }),
    docker: use.used === true || open,
    enclose: (env) => {
      const sockets = wall ? socketsToClose(env, bounds.docker !== undefined) : [];
      closeOff(env, { wall, docker: bounds.docker !== undefined, project: bounds.project });
      return (argv) => (wall ? through(wall, argv, sockets) : argv);
    },
  };
}

const PROGRAMS = ["docker", "podman"];
const ask = (program: string, args: string[], env: Env): string[] => {
  const ran = spawnSync(program, args, { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  return ran.status === 0 ? ran.stdout.split(/\s+/).filter(Boolean) : [];
};

/** What is there now, by name and id. */
export function dockerNow(env: Env, avoid: readonly string[]): string[] {
  return PROGRAMS.flatMap((name) => {
    const program = findBinary(name, env, avoid);
    return program ? [["ps", "-a", "--format", "{{.Names}} {{.ID}}"], ["volume", "ls", "-q"], ["network", "ls", "--format", "{{.Name}} {{.ID}}"]].flatMap((args) => ask(program, args, env)) : [];
  });
}

/** Stops what the commands of a copy left running, daemons among them. */
export const stopLeftovers = (project: string): void => killMarked(`COMPOSE_PROJECT_NAME=${project}`);

/** Removes the containers, volumes and networks of a compose project that a check was given. */
export function removeProject(project: string, env: Env, avoid: readonly string[]): void {
  const label = `label=com.docker.compose.project=${project}`;
  for (const name of PROGRAMS) {
    const program = findBinary(name, env, avoid);
    if (!program) continue;
    for (const [list, remove] of [[["ps", "-aq"], ["rm", "-fv"]], [["volume", "ls", "-q"], ["volume", "rm", "-f"]], [["network", "ls", "-q"], ["network", "rm"]], [["image", "ls", "-q"], ["image", "rm", "-f"]]] as const) {
      const found = ask(program, [...list, "--filter", label], env);
      if (found.length > 0) ask(program, [...remove, ...new Set(found)], env);
    }
  }
}
