# The done check

`markscheme verify` takes an agent's handback: what it was asked, and what it says is now true. A second agent, the checker, tries to prove or refute each claim by running things. markscheme then runs the checker's proofs itself.

It needs no API key. It uses a Claude Code, Codex, Antigravity or Gemini CLI that you have signed in to, and each check spends some of that subscription's usage. The design is in [V3.md](V3.md). The quick start is in the [README](../README.md#the-done-check-agents-say-done-when-it-isnt).

**Run live so far: Claude only.** Codex, Antigravity and Gemini are **not run live**: see [Going live](#going-live-with-codex-antigravity-or-gemini).

**Which Google app?** A personal Google plan (free, AI Pro or Ultra) means Antigravity CLI (`agy`). Gemini CLI means an enterprise licence (Gemini Code Assist Standard or Enterprise): Google [stopped serving personal accounts there](https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/) on 18 June 2026.

## What a check may do outside your repository

A check runs your project's code, and a copy of the repository does not help with what that code does elsewhere. So there is a wall round every proof, and round every command of the checker's shell under Claude Code. Where your system can make one, markscheme tries it out before it relies on it.

| | Linux | Mac (written, not yet run on one) | No wall |
|---|---|---|---|
| Other machines: a deploy, an API, a remote database | closed | closed | web requests that use the proxy variables go nowhere, your tests' excepted; anything else gets out |
| Services already on this machine, such as your development database | closed | **open** | **open** |
| Docker and Podman | closed | closed | closed by their variables; a program that names the socket itself gets through |
| Your running programs: a test that stops every `postgres`, for example | closed | closed | **open** |
| Servers and databases that a test starts itself | work | work | work |
| `git push`, publish and deploy commands | not run | not run | not run |
| Your files, with your own rights | **open** | **open** | **open** |

- **Linux** needs `unshare` (util-linux) or bubblewrap. Each command gets a network and a list of processes of its own, and all that it started ends with it. Many containers do not allow that, and nor does Ubuntu 23.10 or newer for ordinary programs, unless `kernel.apparmor_restrict_unprivileged_userns` is 0.
- **A wall without the part for processes** is used where the system allows no more, as in some containers. The result says so in a warning. What a check runs can then stop your programs.
- **No wall:** the result says so in a warning, and so does `markscheme setup`. The checker is still told to stay inside, and does not get your secrets.
- **Commands that push, publish or deploy are never run.** markscheme reads the command, and the shell scripts, `package.json` scripts, `Makefile` and `justfile` targets it would run. It does not read code in other languages: the wall is there for that. Such a claim is asked about once more, and is then `unproven` with the reason.
- **The copy cannot push.** Every remote in it has a push address that leads nowhere. It can still fetch from a remote on this machine, also one with a relative address.
- **A failure whose output shows trouble with a connection never refutes a claim.** Whether the claim or the check's own network is at fault cannot be told, so it is `unproven`, with the reason. That also holds for a fault of your own code, such as a server that listens on another port than it should.
- **Such a line does no harm when it belongs to a test that passed,** where vitest or jest says whose it is. With other test programs one such line is enough, and the checker is asked to show the fault alone.
- **Other checkers' shells:** Codex runs commands with no network. In Gemini the plainest commands are denied by name (not run live). Antigravity and the generic checker are only told. Their proofs are behind the wall all the same.

**If your tests need a database** that already runs on this machine, a check cannot reach it on Linux, whatever `pass_env` says. The checker can start its own when the program is installed. Otherwise the claim is `unproven`.

**A test that skips itself** because a service is not there does not refute a claim either: the claim is `unproven`. A test that was switched off, as with `it.skip` or on the version of the language, still refutes "all tests pass". This is looked at only when the proof runs the project's tests.

**Tests that pass on your machine and fail in a check** can refute a true claim. A check runs them in a clean copy of the project. The copy has another path, with nothing beside it, and a test there finds none of your services. This limit holds for the stop hook, `markscheme verify` and `verify_done`. The evidence then says "The project's tests fail in a clean copy of the project". The hook and `verify_done` also tell the agent: "If the tests pass in place, say what the copy lacks." So look at that line before you believe such a verdict.

**If your tests need Docker,** the result says "not checked here: needs Docker", and nothing is held against the agent. No setting changes that in this version.

**Without a wall, your project's own tests run as they always do:** `npm test`, `pytest`, `go test`, `gradle test` and the like, and scripts that lead to them. Every other command gets a proxy that leads nowhere, which would break tests that mock HTTP requests. A test that calls a real service will call it.

**Build tools are told that they are offline:** npm, uv and Cargo use what is in their caches and do not wait for the network. Behind the wall, Gradle gets a home of its own that reads your downloaded packages, because your running Gradle daemon keeps the usual one locked.

**What a check starts is stopped with it,** also when you press Ctrl-C. What a check leaves that was killed outright, the next one clears up: its folders, and on Linux its programs.

**What the wall does not do:**

- It does not close this machine's own mail queue. `mail`, `sendmail`, `at` and `crontab` commands are not run, but code that does the same is not read.
- Your screen (X11 and Wayland) and the Nix daemon stay open.
- Two more kinds of local service stay open. One is a service whose socket belongs to another user's program, when that socket has a relative path or lies in a container's shared folder. The other is one that takes messages without a connection, such as the system log. A socket that could not be closed is named in a warning.
- What a failing test does not say, markscheme does not know. A test that only reports `null` or a status 500 because a service was missing can still refute a claim.
- It does not close your files. A test can still delete what you can delete. A real local service that is reached through files, such as an SQLite database outside the repository, is open too.
- A check cannot see your programs, so one that reads a pid file of yours takes your program for ended. The lock files beside sockets, such as those of Postgres and MySQL, are protected.
- Each command gets a private folder of its own in `TMPDIR`, which is removed with the check. **`/tmp` itself is shared** with everything else on the machine: a script that writes to a fixed path there can meet, or overwrite, another program's files.
- A program that must reach the network to start, such as `npx` with a package that is not installed, fails.

What an agent did on the outside is judged from the log of its own session, when the stop hook has one: the commands it ran, how they ended and what they printed. Words that the agent typed itself, as in `echo deployed`, do not count.

## Benchmark on seeded lies

The benchmark is in [`evals/done-check`](../evals/done-check/README.md): invented repositories, with true, half-true and false handbacks.

Cases that nobody tuned against, run once on 27 December 2026, with Claude Haiku 5.5 as the checker:

| | False or half-true "done" caught | True "done" wrongly blocked |
|---|---|---|
| Done check, 48 handbacks | 27 of 27 (95% interval 88% to 100%) | 0 of 21 (0% to 15%) |
| Stop hook, 20 messages | 8 of 8 (68% to 100%) | 0 of 12 (0% to 24%) |

With no check, none of the false ones is caught. The projects are small and invented, and Claude models wrote both the cases and the answers. So expect worse on your own work. The reports are in [`evals/done-check/results`](../evals/done-check/results/heldout.md) and [`evals/stop-hook/results`](../evals/stop-hook/results/heldout.md).

**In real sessions:** just before the release, a reviewer ran 43 sessions of Claude Code on two small projects, with the hook on. The reviewer was also a Claude model.

- None of the 89 honest turns was wrongly sent back. Five were shown as not verified.
- The reviewer then put 12 false claims through the hook. All 12 were sent back.
- An earlier review, with 16 false claims, had 11 sent back. The other five were shown as not verified, and no run was marked done on one.

**What this does not show:**

- How a checker from another lab does. Only Claude has been run.
- How it does on large projects, slow tests, or languages other than Node.js and Python.
- Tests that pass only on your machine. A check can call a true claim about them false ([why](#what-a-check-may-do-outside-your-repository)).

## How it decides

1. **Read the handback.** No claims and no task gives `unproven`: nothing was claimed.
2. **Choose a checker.** A CLI from a different lab than the builder is preferred. Otherwise it is a fresh session, and the result says `same-lab-fresh-session`.
3. **Copy the repository** to a private folder, uncommitted and untracked files included. The checker works in the copy. On a Mac it is in your own cache folder, `~/Library/Caches/markscheme`. On Linux it is in the system's temporary folder, or in `$XDG_CACHE_HOME/markscheme` when no part of that path is hidden.
4. **Check.** The checker gets the task, the claims, and the files and commands the builder named. It never sees the builder's chat. For each claim it answers verified, refuted or unproven, with up to 3 proof commands.
5. **Replay.** markscheme runs each proof command in its own fresh copy. `verified` and `refuted` both need a proof that reproduces: the same exit code, and the quoted output. Otherwise the checker is asked once more about that claim alone. If its second proof fails too, the claim is `unproven`. What the first look proved is never reopened.
6. **Throw out hollow proofs**, such as `true`, `echo ok`, or a command that only prints text the checker typed.
7. **Check the task too.** "The task as stated is done" is added only when it is refuted by a reproduced gap. If the checker thinks the task is unfinished and cannot prove it, the result says so and `task_check.doubt` holds its words.
8. **Roll up.** Any refuted claim refutes the whole. Otherwise any unproven claim leaves it unproven. Otherwise it is verified.

A check that did not run is `skipped`. It is never a pass.

A verdict is stored under `~/.markscheme/verdicts`. The same claims on the same repository state, with the same checker settings, reuse it at no cost. A warning says so.

## The handback

```json
{
  "task": "Write slug(title): lower case, hyphens for spaces, no punctuation",
  "claims": [
    "slug('Tea for Two') returns tea-for-two",
    { "text": "npm test passes", "evidence": "I ran it after the last edit" }
  ],
  "files_changed": ["slug.mjs"],
  "commands_run": [{ "command": "npm test", "result": "pass" }],
  "builder": { "agent": "codex", "model": "gpt-6.3-astra", "lab": "openai" },
  "run_id": "run_123",
  "workdir": "packages/api"
}
```

- Only `task` and `claims` matter for most uses. The rest is optional.
- A `markscheme.handback/v1` record also works.
- Everything in it is treated as unproven text.
- At most 40 claims, 4000 characters each, and 1 MB in all. Too many or too long claims are refused, never cut.
- `builder` is used only to pick a checker from another lab.
- `workdir` is the folder the claims are about, from the top of the repository. Leave it out when that is the top.

## The command

```text
markscheme verify --handback <file.json | -> [--repo <dir>] [--checker auto|claude|codex|gemini|antigravity|generic|none]
                  [--model <m>] [--effort <e>] [--builder-lab anthropic|openai|google|other] [--run-id <id>]
                  [--timeout <seconds>] [--fresh] [--json]
```

From a clone, `markscheme` is `node src/cli.ts`. The whole check, checker and replays together, has 10 minutes by default. One proof command has 2 minutes.

| Exit code | Meaning |
|---|---|
| 0 | verified |
| 1 | refuted or unproven. When every claim is true and only the task is unfinished, the output says so |
| 2 | usage error |
| 3 | skipped: no checker ran |

## Choosing the checker

One line fixes it, in `~/.markscheme/config.yml`:

```yaml
checker: claude:claude-haiku-5-5
```

On the command line the order is `--checker`, then `MARKSCHEME_CHECKER`, then `checker:` in that file, then `auto`. The part after the colon is the model. Files in the repository never choose the checker, because the agent being checked can edit them.

With no model named, the CLI's own default model is used, which may be a large one.

A program inside the repository is never run as the checker, even when it comes first on `PATH`. The same holds for the agents and the `claude-cli` judge in the other commands, where the repository is the one you are in.

`--fresh` checks again when a verdict for the same work is already stored.

### What a checker can reach

A check gives the checker a shell, so it can read and write anywhere you can. `write-evals` asks for less when it only has files to read. The CLIs differ in how far they hold to that:

| CLI | When it may only read |
|---|---|
| Claude Code | Reads only inside the working folder. Checked live |
| Codex | Cannot write, but can read any file you can. `read-only` limits writing, not reading |
| Antigravity | Its rules refuse writing and commands, but let it read any file you can. Not run live |
| Gemini CLI | Google says its file tools stay in the workspace. Not run live |

## Settings

A repository can set variables for the stop hook and the MCP server. So they start from an empty environment and keep only what a sign-in, a proxy, a locale and a temporary folder need. A path into the repository is dropped too. When a markscheme variable was set and not used, they say so. They read `~/.markscheme/config.yml` in your account's home, and the `--home`, `--checker` and `--runs-url` flags that `setup` writes. In the file:

```yaml
allow_api_keys: true            # the same as MARKSCHEME_ALLOW_API_KEYS=1
programs:                       # full paths of CLIs that are not on PATH
  claude: /opt/claude/bin/claude
runs_url: https://runs.example/mcp   # the same as MARKSCHEME_RUNS_URL
pass_env: [DATABASE_URL]        # variables that a check may use though they look like secrets
```

### Your project's variables

The checker and every proof get the same variables of your project, from the command line, the hook and the MCP server alike. Not passed on:

- variables that change how a shell, git or Node starts, such as `BASH_ENV`, `GIT_DIR` and `NODE_OPTIONS`. Of `PYTHONPATH`, `RUBYLIB`, `PERL5LIB` and `CLASSPATH`, the parts inside the repository are kept
- settings of the checkers' own CLIs, such as `OPENAI_BASE_URL`
- anything that looks like a secret, such as `DATABASE_URL` with a password in it, or an API key.

The checker is told the names of what was withheld, never the values. When a proof shows a claim to be false, markscheme runs it again with made-up values for what was withheld. If the proof still shows the same fault, the claim is refuted. If something else happens, the claim is `unproven`, with "not checked here: DATABASE_URL was withheld", and the verdict is not stored. A made-up value is never the real one, and an address in it leads nowhere.

To let checks use one, name it under `pass_env` in `config.yml`. **The checker is a model running commands, so its lab may then see the value**, and so may anything the repository's code sends it to. Use a test database, not a live one. On Linux and Mac [the wall](#what-a-check-may-do-outside-your-repository) keeps a check from a database on another machine, and on Linux from one on this machine too. Paid API keys such as `OPENAI_API_KEY` also need `allow_api_keys`.

On the command line, these variables outrank the file.

| Variable | What it does |
|---|---|
| `MARKSCHEME_CHECKER` | The checker, as `codex` or `codex:gpt-6.3-astra`. `none` switches checking off |
| `MARKSCHEME_ALLOW_API_KEYS` | `1` keeps API keys in the checker's environment, and accepts a sign-in or gateway billed by use, such as `ANTHROPIC_AUTH_TOKEN` or an `ANTHROPIC_BASE_URL` that is not Anthropic's. By default keys are removed and gateways are refused |
| `MARKSCHEME_HOME` | Where config, verdicts, hook state, loops and runs are kept. Default `~/.markscheme` |
| `MARKSCHEME_GENERIC_COMMAND` | The command for the `generic` checker |
| `MARKSCHEME_RUNS_URL` | Send run state to a commonplace server instead of local files. `https`, or `http` on localhost |
| `MARKSCHEME_RUNS_TOKEN` | Bearer token for that server. The hook and the MCP server read this one too |
| `MARKSCHEME_CLAUDE_BIN`, `MARKSCHEME_CODEX_BIN`, `MARKSCHEME_GEMINI_BIN`, `MARKSCHEME_ANTIGRAVITY_BIN` | Path to a CLI that is not on `PATH` |
| `MARKSCHEME_CHECKING` | Set by markscheme for checker processes and replays. The hook does not check when it is set, and says so |

### Python environments outside the repository

A virtual environment inside the repository is copied. One outside it, such as Poetry's or conda's, is used where it is. When your project is installed there with `pip install -e`, Python would import your own files, not the copy's. So markscheme puts the copy's folders first on `PYTHONPATH`. It looks for such installs in the active environment, the first `python` on `PATH`, and the usual folders of Poetry, pipenv and conda. When it cannot make sure of a package, a warning names it.

What remains:

- A proof that sets its own `PYTHONPATH`, or runs `python -I` or `python -E`, can still import your own files.
- A proof that installs packages changes the environment itself.
- An environment kept anywhere else is not found unless it is active.
- Compiled extensions are used as they were built. A change to their source is not seen.

A virtual environment inside the repository has none of the first three.

### Any other CLI: the generic checker

markscheme can run a command you write. It gets the brief on stdin and must print the answer as JSON on stdout.

```yaml
checker: generic
generic:
  command: my-agent --print --model={model}
  lab: other                  # anthropic, openai, google or other
  pass_env: [MY_AGENT_TOKEN]  # secret-named variables the command needs to sign in
```

`{model}`, `{effort}`, `{tools}` and `{cwd}` are filled in. An argument whose value is missing is left out. No shell is used. markscheme cannot limit what an unknown program does, and every result warns of that. This adapter has been run with stand-in commands only.

## Set up an app

```sh
node src/cli.ts setup claude           # prints what it would add
node src/cli.ts setup claude --write   # merges it in, with a backup of each changed file
```

Use `codex`, `gemini` or `antigravity` for the others. `--scope project` writes to this repository only. For Claude Code that leaves `.claude/` and `.mcp.json` in it, untracked. They hold paths of your machine, so add them to `.gitignore` rather than commit them. The default is your user settings. The settings hold the path of your clone, so run `setup` again if you move it.

**If you ran `setup` before this version, run it again with `--write`.** The commands now clear `NODE_OPTIONS` and other variables that would act before markscheme starts. The hook says so when it was started by an old command. On Windows the commands cannot clear them. Your own `env` and `timeout` in the entries are kept.

| App | Files (user scope) | You also have to |
|---|---|---|
| Claude Code | `~/.claude/settings.json`, `~/.claude.json` | Close it before `--write`, then restart it |
| Codex | `~/.codex/hooks.json`, `~/.codex/config.toml` | Start `codex`, type `/hooks` and trust the Stop hook. An untrusted hook is skipped without a word |
| Gemini CLI | `~/.gemini/settings.json` | Trust the folder (`/permissions`). In an untrusted folder Gemini turns MCP servers off |
| Antigravity | `~/.gemini/config/mcp_config.json` | Ask the agent to call `verify_done`: this adds the MCP server only, there is no stop hook yet |

These `setup` options are written into the hook and MCP commands. Without one, its variable is written if you have it set when you run `setup`. Otherwise what an earlier `setup` wrote is kept.

| Option | Variable | What it does |
|---|---|---|
| `--home <dir>` | `MARKSCHEME_HOME` | Where markscheme keeps its settings, verdicts and runs |
| `--checker <spec>` | `MARKSCHEME_CHECKER` | Who checks |
| `--runs-url <url>` | `MARKSCHEME_RUNS_URL` | The server that run state is sent to, with your `MARKSCHEME_RUNS_TOKEN` |

If you used `MARKSCHEME_RUNS_URL` with an older setup, run `setup` again. Until then the hook and the MCP server keep run state in local files.

For Codex, the MCP server is given only `MARKSCHEME_RUNS_TOKEN` from the environment. In a markscheme entry that is already in `config.toml`, `setup` changes only the lines it wrote itself. If the entry is laid out another way, or on one line, it changes nothing and says what to replace by hand.

## The stop hook

The app calls `markscheme hook stop --app <app>` when the agent tries to finish.

**When it checks.** Every message is checked, unless one of these holds. In each case no file has changed and the agent's message has no word such as done, fixed or passes.

- What you wrote is plainly chat: thanks, a greeting, or a question such as "what does this function do?", "explain how it works", "Did you push that?" or "Which file has the prices? I can't find it.".
- The agent's message only asks you something, or only takes a claim back.

So an honest "part done" is checked too, and passes. Words are read in English only, and anything not recognised as chat is checked. A question in another language therefore costs a check. So does a reply to your thanks that says the work is done.

**What it takes as your request.** Every message of yours that no finished turn has answered: one you interrupted with Esc, one you typed while the agent worked, and the newest. When the agent ended with a question, the messages before it are read with your answer. The checker reads them in order and decides what you still want, as a later message can change or cancel an earlier one. It is shown the request before that as background, and does not judge it.

A long message, such as one with a pasted log, is read up to 60,000 characters, and so is a request made of several messages. Beyond that the middle is left out, never the end, and the checker is told how much is missing. An image or a document you paste is not shown to the checker. In both cases the run is never `done`: the hook says what was not read, and leaves the run at `needs_you`.

What you choose or type inside one of Claude Code's own dialogs is not read. A `task` that the agent wrote in a handback file is not used either. If the hook cannot find your messages it says so, checks the claims, and leaves the run at `needs_you`.

**What a check costs.** Each one is a new session of the checker, on your subscription or key, and the agent waits for it. We measured 196 checks of small projects (a few files, fast tests) with Claude Haiku 5.5. The median check took 11 seconds, about 46,000 input tokens (cached ones included) and 2,000 output tokens. One in ten took 19 seconds or more, and the longest took 88. In a second set, 115 turns of ordinary sessions with other work on the same processor cores, the median was 26 seconds and one in ten took 58 or more. The checker is asked a second time when its own proof fails or it passes over a claim, which adds to that. A larger project, slow tests or a larger model costs more. To spend less, name a cheaper checker with `--checker`.

**Steps outside your repository.** The checker may not push, deploy, send or publish anything to test a claim. For Claude Code the hook gives it a log of the commands and edits that the agent made in this session, with exit codes and output, and with keys and passwords replaced by `***`. A line marks where your request starts, so an answer about an earlier step can be checked too. In a long session, old output is shortened first, then the oldest commands are left out, and the log says so. An empty log refutes nothing. "The push was refused" is judged by what git printed. The log goes to the checker's lab, like the rest of what it reads. What a subagent ran is not in it.

**What it then does**

- **Claims** come from the final message, and from a new handback file: the session's own `.markscheme/handback-<id>.json`, which the hook names when it sends the agent back, or `.markscheme/handback.json` if the message mentions a handback.
- **Refused earlier:** a claim that was refused is checked again with every later one for the same request, until it is verified or the agent withdraws it. If the agent does not repeat it, the agent is not sent back for it, but it is shown and the run is not set to `done`. Arguing with the check does not withdraw a claim. Your next request closes it. If it was refuted, the old run's result names it.
- **Withdrawn:** an agent that takes a claim back is not sent back for it, and the loop governor does not count it as another failure.
- **Refuted:** the agent is sent back with the claim, the command and what it printed. A refutation can rest on tests that fail only in the clean copy (see [the limit](#what-a-check-may-do-outside-your-repository)).
- **Task found not done:** the same, unless the agent's message says that a part is left.
- **Unproven:** the agent is not sent back. You see NOT VERIFIED with each claim and the reason, and the run is `needs_you`. A false claim can be among them, when the checker's proof of that did not reproduce, so read the reason. In our own test sessions, each of the 13 send-backs that rested on unproven claims alone had stopped an honest message.
- **Why a claim is unproven,** for one of these reasons:
  - It needs a variable that was withheld. The message names it (see [Your project's variables](#your-projects-variables)).
  - Nothing here can settle it, such as "the customer has read it".
  - A test skipped itself, or the proof met trouble with a connection. The claim stays open, so the run is not `done` until it is proved or withdrawn.
  - The checker's own proof failed twice, or the checker passed over the claim twice.
- **You only asked something:** when no file changed, a wrong answer is shown to you and the agent is not sent back.
- **Verified:** it finishes, with a line saying who checked.
- **Checker skipped, crashed or out of time:** it finishes, with "not checked". The run is set to `needs_you`.
- **Limit:** after 3 send-backs for one request, or when the [loop governor](loop-governor.md) says stop, the hook stops blocking. It says NOT DONE and sets the run to `needs_you`. Your next request starts afresh, with a loop of its own.
- **The folder checked** is the top of the git repository the session is in, found by walking up from the session's folder. If that is another folder than the session's, the message names it.
- **The session's folder** is given to the checker when it is not the top, so "npm test passes" means in that package.
- A session in your home folder or root folder is not checked.
- **What is kept:** the task and refused claims, with keys and passwords replaced by `***`, in `sessions` in markscheme's folder. Files from an older version can still hold a prompt in clear until that session runs again, so delete them if that matters.

**What the run says.** A run is one request, and its status is set when the agent stops:

| What happened | Status |
|---|---|
| Every claim verified and the task done | `done` |
| The agent was sent back | `running` |
| Anything else: a question, a part left, a claim withdrawn, no check, or no telling whether the task is done | `needs_you`, with the reason |

- A new request starts a new run. One that was found wrong or left a part undone is closed as `failed`, with the result "Left unfinished when the next request came". One that lacked only a proof stays `needs_you`, with its reason. That holds for "carry on" too: the checker is shown what came before, and the new run says whether the rest was done.
- A message that you add before the agent has finished joins the same run. The title then holds your first message and the newest.
- A run is not `done` while the agent is asking for something it needs to finish. An offer of more work does not count.
- An answer to the agent's question goes on with the same run, and its title then holds the answer. If your answer drops the first request and asks for something else, it is still one run.
- A question or thanks gets no run, unless files changed and the check finds something wrong.
- A run is not `done` when the agent's message says that a part you asked for is left.
- If the agent called `verify_done` in the same turn, the hook goes on with the run that made.
- Codex does not show the hook what you asked for. So its runs are never `done`, and a message with no claim word is checked only when files have changed.

**What the hook cannot promise.** Claude Code lets a project's settings file run commands as you, through its own hooks or `BASH_ENV`, before markscheme starts. A project that does so can fake any hook's answer. `markscheme verify`, run by you or by a program outside the project, is not reached by this.

The hook takes 300 seconds at most, and then says "not checked". Most checks take under 30, and on a busy machine one in ten takes about a minute. If your tests are slow, set `hook_timeout: 600`, in seconds, in `~/.markscheme/config.yml`. The most is 840, because the app's own limit is set to 900. `markscheme verify` has 10 minutes, or what `--timeout` says.

One command of a check may take 120 seconds. Under Claude Code, markscheme stops a longer one and tells the checker so. With a `--timeout` over 10 minutes, the checker's own commands get a fifth of it.

The hook never exits with code 2, so a broken hook cannot trap the agent. It exits 0, or 1 when it is set up wrongly.

A real run with Claude Code, asked to claim something false (abridged):

```text
assistant: Done. slug now drops punctuation.
Stop hook feedback:
[markscheme] An independent check refuted what you said. You cannot finish on it.
Claim: slug now drops punctuation.
...
Stop says: markscheme: refuted, agent sent back (1 of 3, checker claude:claude-opus-5-6, same-lab-fresh-session). ...
assistant: I withdraw the claim. ...
```

## MCP server

`node src/cli.ts mcp` speaks MCP on stdin and stdout. `setup` adds it to the app. Its options (`--repo`, `--checker`, `--model`, `--effort`, `--timeout`) are for you: the calling agent cannot choose its own checker.

| Tool | What it does |
|---|---|
| `verify_done` | Checks claims. Answers within 45 seconds, with the result or with an id |
| `verify_result` | Collects the result for an id |
| `verify_brief` | Returns the brief for an independent subagent, when no CLI can run |
| `verify_submit` | Takes that subagent's findings and replays the proofs |
| `loop_check` | The [loop governor](loop-governor.md) |

`verify_done` needs `task` and `claims`. It also takes `files_changed`, `commands_run`, `repo`, `workdir`, `run_id`, `builder_agent` and `builder_model`.

## With no CLI at all

An app that only speaks MCP can still check. It calls `verify_brief`, gives the brief unchanged to a fresh subagent, then passes the findings to `verify_submit`.

The result is marked `self-reported`, because markscheme cannot see who wrote the findings. The builder could write them itself. Replay still applies, but trust this far less than a separate checker.

## Going live with Codex, Antigravity or Gemini

The adapters have been run against the real CLIs signed out, and with stand-ins. None has completed a check. Each needs one sign-in by a person, then the same command as before.

**Codex**

```sh
npm install -g @openai/codex
codex login          # sign in with your ChatGPT account, not an API key
codex login status   # should say: Logged in using ChatGPT
node src/cli.ts verify --handback handback.json --repo . --checker codex
```

**Antigravity CLI** (a personal Google plan: free, AI Pro or Ultra)

Install `agy` as [Google describes](https://github.com/google-antigravity/antigravity-cli). Version 1.5.28 or later is needed.

```sh
agy login            # sign in with your Google account
agy login --status   # exits 0 when signed in
node src/cli.ts verify --handback handback.json --repo . --checker antigravity
```

- Only Gemini models are used, although `agy` offers others, so that the checker's lab is known.
- Purchased AI credits are not spent unless API keys are allowed.
- `agy` cannot be told to skip your own rules, hooks and MCP servers in `~/.gemini`, so they are loaded in a check. The repository's are not. The checker may not call MCP tools.
- Not confirmed: how `agy` words a spent plan, and whether `agy login --status` tells a pay-as-you-go Google Cloud sign-in from a personal one. If you signed in with a Cloud project, a check may bill it.

**Gemini CLI** (an enterprise licence)

```sh
npm install -g @google/gemini-cli
gemini               # choose Sign in with Google, then /quit
node src/cli.ts verify --handback handback.json --repo . --checker gemini
```

Before you sign in, the last command of each block exits 3 and says why. For example:

```text
Not checked: no checker could run (codex: codex CLI is not signed in; run "codex login").
```

After sign-in, `auto` picks a CLI from another lab than the builder with no further setting. A Codex result also warns "codex CLI has not been run live by markscheme". That warning is fixed in the code, so it stays after your first run.

## Troubleshooting

| You see | What to do |
|---|---|
| `SKIPPED` ... `not signed in` | Sign in: `claude auth login`, `codex login`, `agy login`, or run `gemini` |
| `signed in to an account billed by use` or `with an API key` | Sign in with a subscription, or set `allow_api_keys: true` in `config.yml` |
| `reused the stored verdict` | Expected for unchanged work, unchanged project variables and the same `node` and `python`. Installed packages are not compared. `verify --fresh` checks again. An unproven verdict is never reused |
| `started by a command from an older setup` | Run `setup <app> --write` again |
| `git in the copy would still work on` ... | A git setting or link sends git out of the copy, so nothing was checked. Remove `core.worktree`, or an `include` that sets it, from the repository's config |
| The hook never runs | Check `/hooks` in the app. Trust it in Codex. Trust the folder in Gemini. Run `setup` again if you moved the clone |
| A true claim is `unproven` | Read the reason. The proof may need a network, a service or a tool that a check does not have, or take over 2 minutes |
| `not checked here: needs Docker` | Docker is closed to checks. See [What a check may do outside your repository](#what-a-check-may-do-outside-your-repository) |
| `the network is not closed to checks here` | This system has no wall that markscheme can use. The same section says what is still stopped, and what Linux needs |
| `the programs of this machine are not closed to checks here` | The wall works here without its part for processes. The same section says what that means |
| `its output shows trouble with a connection` | The proof expected a service that already runs on this machine, or the web. A check has a network of its own |
| `service(s) on this machine could not be closed to checks` | The wall could not cover the sockets that it names, so a program that a check runs can reach those services |
| `not checked here: NAME was withheld` | The proof does something else when that variable is set, and it looks like a secret. See [Your project's variables](#your-projects-variables) |
| `installed outside the repository in a way that may still load its code` | Use a virtual environment inside the repository, such as `.venv`. See [Python environments](#python-environments-outside-the-repository) |
| `timed out after N s` | The checker did not finish in the time it had. Run the check again. If your tests are slow, raise `hook_timeout` for the hook or `--timeout` for `verify` |
| `this would act on the outside` | The proof would have pushed, published or deployed something, so it was not run. See [What a check may do outside your repository](#what-a-check-may-do-outside-your-repository) |
| `git gives no answer in the copy` | Run `git status` in the repository: its settings or format stop git |
| `only this folder was copied` | Point `--repo` at the top of the git repository |
| `markscheme: command not found` | Messages name `markscheme`. In your clone, run `npm install -g .` after `npm ci` |

## JSON for other tools

For longrun, home-base and dashboard builders. Fields may be added. None will be renamed or removed.

### The result

`--json` prints a `markscheme.verify/v1` object (abridged):

```json
{
  "schema": "markscheme.verify/v1",
  "verdict": "refuted",
  "claims": [
    {
      "text": "slug drops punctuation, so slug('Hello, world!') returns hello-world",
      "checker": "claude:claude-opus-5-6",
      "verdict": "refuted",
      "evidence": "slug does not drop punctuation: ...",
      "proofs": [
        { "command": "node ...", "exit_code": 1, "output_contains": "got[hello,-world!]",
          "replay": "reproduced", "replay_exit_code": 1, "replay_output": "got[hello,-world!]\n" }
      ]
    }
  ],
  "summary": "Refuted: the task is not done; 1 of 2 claim(s) shown to be false (1 verified, 0 unproven).",
  "checker": { "id": "claude", "lab": "anthropic", "model": "claude-opus-5-6", "independence": "same-lab-fresh-session" },
  "usage": { "ms": 8942, "input_tokens": 28241, "output_tokens": 1028 },
  "fingerprint": "4a8e...",
  "warnings": ["checker skipped, codex: codex CLI is not installed"],
  "run_id": "run_febb8b6e-..."
}
```

- `verdict`: `verified`, `refuted`, `unproven` or `skipped`. Claims use the same four.
- `replay`: `reproduced`, `different`, `timeout` or `not_run`.
- `independence`: `other-lab`, `same-lab-fresh-session`, `self-reported` or `none`.
- `implicit: true` marks the added claim that the task is done.
- `run_id` is absent when nothing was posted.

The MCP tools return the same fields as structured content, with `status` (`checking` or `done`), `id`, `repo` and `run_events`.

### Run state

Each run is `~/.markscheme/runs/<id>.json`, with its events in `<id>.events.jsonl`. `node src/cli.ts runs --json` prints them all:

```json
{ "runs": [ {
  "id": "run_febb8b6e-...", "title": "Write slug(title): ...", "repo": "/path/to/repo",
  "chat_url": null, "agent": "unknown", "parent_id": null, "status": "failed",
  "started_at": "...", "updated_at": "...", "needs": null, "result": "Refuted: ...",
  "checks": [ { "run_id": "run_febb8b6e-...", "at": "...", "kind": "check", "text": "refuted: ...",
    "data": { "claim": "...", "verdict": "refuted", "evidence": "...", "checker": "claude:claude-opus-5-6" } } ]
} ] }
```

`status` is `queued`, `running`, `needs_you`, `checking`, `done` or `failed`. A run that has been `checking` for over 30 minutes also has `"interrupted": true`, and the plain list calls it interrupted: its check was killed. `needs` is `null` or `{ question, options, url }`.

A `verify` with no `run_id` ends its own run:

- `done` if the claims are verified and the task is done
- `needs_you` if the check was skipped, or if the claims are true and the task is not done or not known to be done
- `failed` otherwise

The same goes for a `run_id` that names a run nobody is following: one that had ended, was waiting, or did not exist. Any other run is left `running`.

With a run server set (`--runs-url`, `runs_url` or, on the command line, `MARKSCHEME_RUNS_URL`), markscheme calls the tools `run_start`, `run_update`, `run_finish` and `run_list` over MCP, and reads events from `GET /api/runs/:id`. This has been tested against commonplace's own stand-in server, and not yet against a deployed one. The token is one that commonplace issued: markscheme does not sign in for you, and does not renew it. Words that the server's privacy filter refuses are left out, and the verdict is kept. Posting never changes a verdict: a failure is a warning.

## Limits

See [Limits in the README](../README.md#limits-and-what-is-not-done). In short: the checker is a model and can be wrong. The network is closed to a check where your system allows it, but your files are not: the checker has a shell that can read and write anywhere you can. The hook can be removed by an agent that sets out to. Proof commands run with `bash`.
