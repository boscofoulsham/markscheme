// Variables that act before a program's own first line, or that point git at another folder.

/** What acts on Node before markscheme's own code. `markscheme setup` clears these in the commands it writes. */
export const BEFORE_NODE: readonly string[] = [
  "NODE_OPTIONS",
  "NODE_PATH",
  // A cache of compiled code is code.
  "NODE_COMPILE_CACHE",
  "NODE_V8_COVERAGE",
  "NODE_ICU_DATA",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "OPENSSL_CONF",
  "OPENSSL_MODULES",
  "OPENSSL_ENGINES",
  "LD_PRELOAD",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
];

const SHELL = /^(BASH_ENV|BASH_FUNC_.*|SHELLOPTS|BASHOPTS|BASH_COMPAT|BASH_XTRACEFD|PS4|IFS|CDPATH|GLOBIGNORE|PROMPT_COMMAND|ZDOTDIR|GREP_OPTIONS)$/;
/** Who a commit is by changes nothing about how git starts. */
const GIT = /^GIT_(?!(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)$|TERMINAL_PROMPT$)/;
const RUNTIME =
  /^(LD_.*|DYLD_.*|NPM_CONFIG_(NODE_OPTIONS|SCRIPT_SHELL)|BUN_OPTIONS|TS_NODE_.*|PYTHON(PATH|HOME|STARTUP|INSPECT|USERBASE|PLATLIBDIR|BREAKPOINT)|RUBY(OPT|LIB)|PERL5(OPT|LIB|DB)|PERLLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|LUA_(INIT|PATH|CPATH).*|PHPRC|PHP_INI_SCAN_DIR|DOTNET_STARTUP_HOOKS)$/i;

/**
 * Where a language looks for the project's modules. A test may need the parts that point into the repository, so
 * those are kept for the project's commands (partsInside in src/verify/environment.ts).
 */
export const isSearchPath = (name: string): boolean => /^(PYTHONPATH|RUBYLIB|PERL5LIB|CLASSPATH)$/.test(name);

/** True for a variable that changes how a shell, git or a language runtime starts. */
export function changesStart(name: string): boolean {
  return BEFORE_NODE.includes(name) || SHELL.test(name) || GIT.test(name) || RUNTIME.test(name);
}

/** A commit that git is set to sign fails where the key's agent cannot be reached. These come after any setting that is there already. */
export function signNothing(env: Record<string, string | undefined>): void {
  let count = Number(env.GIT_CONFIG_COUNT) || 0;
  for (const key of ["commit.gpgsign", "tag.gpgsign"]) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count++}`] = "false";
  }
  env.GIT_CONFIG_COUNT = String(count);
}
