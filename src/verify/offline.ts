// Tells build tools that a check has no network, so that they use what they have already and do not try for minutes,
// and gives them a cache of their own where a lock of the person's would stop them.
//
// Tried and left alone: pip (with no retries it does not say that the network was missing), Go and Maven (they use their
// caches without the network, and have no lock), and turbo and nx with a daemon running (a copy gets one of its own).
// Not tried: sbt and Bazel.

import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

const OFFLINE: Env = {
  UV_OFFLINE: "1",
  // Otherwise 70 seconds for each command that lacks a package.
  npm_config_fetch_retries: "0",
  CARGO_NET_OFFLINE: "true",
};

export function sayOffline(env: Env): void {
  Object.assign(env, OFFLINE);
}

/** What of the person's Gradle home a build needs besides its cache of packages. */
const OF_GRADLE = ["wrapper", "jdks", "gradle.properties", "init.gradle", "init.gradle.kts", "init.d"];

/**
 * A Gradle daemon of the person's keeps their caches locked, and gives way only to a program that can reach it over
 * the network. So a check gets a Gradle home of its own in its temporary folder, with the person's packages read-only.
 */
export function ownGradle(env: Env): void {
  const theirs = env.GRADLE_USER_HOME ?? join(env.HOME ?? homedir(), ".gradle");
  if (!env.TMPDIR || !existsSync(theirs)) return;
  const own = join(env.TMPDIR, "gradle");
  if (mkdirSync(own, { recursive: true }) !== undefined) {
    for (const name of OF_GRADLE) if (existsSync(join(theirs, name))) symlinkSync(join(theirs, name), join(own, name));
  }
  if (existsSync(join(theirs, "caches/modules-2"))) env.GRADLE_RO_DEP_CACHE ??= join(theirs, "caches");
  env.GRADLE_USER_HOME = own;
}
