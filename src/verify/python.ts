// Packages of the repository that a Python outside it was told to import from there (`pip install -e`). A virtual
// environment inside the repository is copied and pointed at the copy (workspace.ts). One outside is the person's own and
// is left as it is, so the copy's folders are put on PYTHONPATH, which Python searches first.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findBinary, isUnder } from "../agents/program.ts";

type Env = Record<string, string | undefined>;

const MAX_BYTES = 256 * 1024;

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
const read = (path: string): string => {
  try {
    return statSync(path).size > MAX_BYTES ? "" : readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Where Poetry, pipenv, virtualenvwrapper and conda keep environments, under the home folder. A proof may name one that is not active. */
const KEPT = [
  ".cache/pypoetry/virtualenvs", "Library/Caches/pypoetry/virtualenvs", ".local/share/virtualenvs", ".virtualenvs",
  ...["miniconda3", "anaconda3", "miniforge3", "mambaforge", "micromamba", ".conda"].map((name) => `${name}/envs`),
];

/** Every folder of packages that a Python a proof may start can load from, except those in the repository. */
function sitePackages(env: Env, repo: string): string[] {
  const prefixes = [env.VIRTUAL_ENV, env.CONDA_PREFIX];
  for (const name of ["python", "python3"]) {
    const found = findBinary(name, env);
    if (found === undefined) continue;
    prefixes.push(dirname(dirname(found)), dirname(dirname(real(found))));
    // pyenv and asdf put one script on PATH for every version they hold.
    if (basename(dirname(found)) === "shims") {
      const root = dirname(dirname(found));
      for (const versions of [join(root, "versions"), join(root, "installs", "python")]) prefixes.push(...list(versions).map((version) => join(versions, version)));
    }
  }
  const kept = [env.POETRY_VIRTUALENVS_PATH, env.WORKON_HOME, ...(env.HOME ? KEPT.map((dir) => join(env.HOME!, dir)) : [])];
  for (const dir of kept) if (dir) prefixes.push(...list(dir).map((name) => join(dir, name)));
  if (env.HOME) prefixes.push(join(env.HOME, ".local"), ...list(join(env.HOME, "Library", "Python")).map((version) => join(env.HOME!, "Library", "Python", version)));
  const sites = prefixes.flatMap((prefix) => {
    if (!prefix || !isAbsolute(prefix)) return [];
    const libs = list(join(prefix, "lib")).filter((name) => /^(python|pypy)[\d.]*$/.test(name));
    return [join(prefix, "Lib", "site-packages"), ...libs.flatMap((lib) => ["site-packages", "dist-packages"].map((name) => join(prefix, "lib", lib, name)))];
  });
  return [...new Set(sites.filter((site) => existsSync(site)).map(real))].filter((site) => !isUnder([repo], site));
}

/** The folder to search so that `name` is found at `path`, or undefined when no folder does that. */
function folderFor(name: string, path: string): string | undefined {
  const parts = name.split(".");
  const at = path.replace(/\.py$/, "").split(sep);
  return parts.length < at.length && at.slice(-parts.length).join(".") === name ? at.slice(0, -parts.length).join(sep) : undefined;
}

export interface OutsideInstalls {
  /** Folders of the repository to search first. */
  folders: string[];
  /** Packages whose code could still come from the repository itself. */
  unsure: string[];
}

export function outsideInstalls(env: Env, repository: string): OutsideInstalls {
  const repo = real(repository);
  const folders = new Set<string>();
  const unsure = new Set<string>();
  const inRepo = (path: string): boolean => isAbsolute(path) && isUnder([repo], path);
  const add = (folder: string): void => void folders.add(join(resolve(repository), relative(repo, real(folder))));

  for (const site of sitePackages(env, repo)) {
    const names = list(site);
    for (const name of names) {
      const path = join(site, name);
      const label = name.replace(/^_*editable_*\.?|\.(pth|py|egg-link)$/g, "").replace(/_finder$|[-_]\d.*$/, "");
      if (/\.(pth|egg-link)$/.test(name)) {
        for (const line of read(path).split(/\r?\n/)) if (line !== "" && !/^(#|import\s)/.test(line) && inRepo(resolve(site, line.trim()))) add(resolve(site, line.trim()));
      } else if (/editable.*\.py$/i.test(name)) {
        const text = read(path);
        // setuptools: MAPPING = {'package': '/its/folder'}, NAMESPACES = {'name': ['/folder']}
        const mapped = [...text.matchAll(/(['"])([\w.]+)\1\s*:\s*\[?\s*(['"])(.+?)\3/g)].filter((m) => inRepo(m[4]!.replaceAll("\\\\", "\\")));
        for (const m of mapped) {
          const folder = folderFor(m[2]!, real(m[4]!.replaceAll("\\\\", "\\")));
          if (folder !== undefined && inRepo(folder)) add(folder);
          else unsure.add(m[2]!);
        }
        if (mapped.length === 0 && [repo, resolve(repository)].some((root) => text.includes(root))) unsure.add(label);
      } else if (name.endsWith(".dist-info")) {
        const text = read(join(path, "direct_url.json"));
        if (!/"editable"\s*:\s*true/.test(text)) continue;
        try {
          if (!inRepo(fileURLToPath((JSON.parse(text) as { url: string }).url))) continue;
        } catch {
          continue;
        }
        const top = name.replace(/-.*$/, "");
        const same = (other: string): boolean => /editable|\.pth$|\.egg-link$/i.test(other) && other.toLowerCase().includes(top.toLowerCase());
        if (!names.some(same)) unsure.add(top);
      } else if (!name.includes(".") || name.endsWith(".py")) {
        // A package that is only a link into the repository.
        const target = real(path);
        if (target === path || !inRepo(target)) continue;
        const folder = folderFor(name.replace(/\.py$/, ""), target);
        if (folder !== undefined && inRepo(folder)) add(folder);
        else unsure.add(name);
      }
    }
  }
  return { folders: [...folders], unsure: [...unsure].sort() };
}

/** Where version managers that keep one program on PATH for every version write which one is meant. */
const CHOSEN = [".pyenv/version", ".tool-versions", ".volta/tools/user/platform.json", ".nodenv/version"];

/** Changes with the version of node or python that a proof would find. Nothing is started to find out. */
export function toolVersions(env: Env): string[] {
  const found = ["node", "python", "python3"].flatMap((name) => {
    const path = findBinary(name, env);
    if (path === undefined) return [`${name}: none`];
    const file = real(path);
    const prefix = dirname(dirname(path));
    const info = statSync(file);
    return [`${name}: ${file} ${info.size} ${info.mtimeMs}${existsSync(join(prefix, "pyvenv.cfg")) ? ` ${real(prefix)}` : ""}`];
  });
  return [...found, env.PYENV_VERSION ?? "", env.NODENV_VERSION ?? "", ...(env.HOME ? CHOSEN.map((file) => read(join(env.HOME!, file))) : [])];
}
