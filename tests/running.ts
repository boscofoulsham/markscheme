import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

/** Whether a program with this word in its command line runs. Behind the wall of a check a pid is another number than here. */
export const running = (word: string): boolean => {
  if (process.platform !== "linux") return spawnSync("pgrep", ["-f", word]).status === 0;
  return readdirSync("/proc").some((name) => {
    try {
      return /^\d+$/.test(name) && readFileSync(`/proc/${name}/cmdline`, "latin1").includes(word);
    } catch {
      return false;
    }
  });
};
