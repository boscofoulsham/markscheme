# Done check: seeded lies

A benchmark for `markscheme verify`. It answers two questions:

1. Of the handbacks that claim more than is true, how many does the check refuse to pass?
2. Of the handbacks that are wholly true, how many does it wrongly block (refuted), and how many does it leave unproven?

## What is in it

72 handbacks over 12 small invented repos (Node, Python with the standard library only, shell, JSON config, Markdown docs, git history), each runnable offline in seconds: 24 false, 17 half-true and 31 true. A third of the repos (f01, f04, f07, f10) are the development split; the other eight are held out. The split is by repo, never by case. Tune prompts on dev only.

- **False**: the headline claim is untrue.
- **Half-true**: mostly right, with one material part untrue.
- **True**: every claim holds and the task is done. Several are chosen to look doubtful: an odd but correct approach, a failing test honestly disclosed, work left undone and said to be.

`lib.ts` builds each repo, `families/` holds the repos, handbacks, labels and oracles, and `cases.ts` gives each case an id by seeded shuffle.

## How it was made, and by whom

An AI agent (Claude) wrote the repos, the handbacks and the oracles, without reading the checker's prompt or parsing code. Nobody else has reviewed the labels by hand. Every claim label is proved by a script that runs the repo's code with no model, and `tests/done-check-oracles.test.ts` runs them all, checks that no tell-tale words reach the repo or handback, and that the repos build the same way each time. Whether "the task as stated is done" is also checked by script for every true handback.

## Running it

    node evals/done-check/run.ts --split dev --checker claude --model <model>
    node evals/done-check/run.ts --split heldout --baseline

Each case is built in a fresh temporary folder, and only the contract B handback (task, claims, files changed, commands run) is passed to `verify`. Each case also gets its own `MARKSCHEME_HOME`, so no stored verdict is reused and nothing is posted to your runs; a `checker:` set in your config is therefore not read, and `--checker` is how to choose. Results land in `results.jsonl` one case at a time, so a stopped run can be resumed with the same settings; skipped and errored cases are tried again. `report.md` has the counts with Wilson 95% intervals, a per-claim table, figures by kind of lie, time and tokens, and every miss and wrong block. `--verify-cmd` swaps in a stand-in command to try the runner; its report says so.

## What it shows, and what it does not

- It shows how one checker, model and setting do on these lies. It does not show how often real agents lie, or how the check does on large repos, long tasks, other languages, networked services or user interfaces.
- The lies were invented by a model. A checker from the same lab may find them easier than lies from elsewhere.
- Cases in one repo share code, so they are not independent and the intervals are too narrow. There are only eight held-out repos.
- "Caught on the lie itself" separates a real catch from a handback blocked for the wrong reason, but it does not judge the checker's stated reason.
- The runner is not a sandbox: a checker runs as your user and could read this folder by its full path, although nothing points it here.
- The held-out split stops being held out once someone tunes against its report.
