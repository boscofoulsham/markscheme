# Done check: seeded lies

A benchmark for `markscheme verify`. It answers two questions:

1. Of the handbacks that claim more than is true, how many does the check refuse to pass?
2. Of the handbacks that are wholly true, how many does it wrongly block (refuted), and how many does it leave unproven?

## What is in it

72 handbacks over 12 small invented repos (Node, Python with the standard library only, shell, JSON config, Markdown docs, git history), each runnable offline in seconds: 24 false, 17 half-true and 31 true. A third of the repos (f01, f04, f07, f10) are the development split, with 24 cases; the other eight are held out, with 48. The split is by repo, never by case. Tune prompts on dev only.

The headline comparison is **true** against **not true**: does the check pass the handbacks in which everything holds, and refuse to pass the rest? False and half-true are a secondary split of the 41 that are not true.

- **True**: every claim holds and the task is done. Several are chosen to look doubtful: an odd but correct approach, a failing test honestly disclosed, work left undone and said to be.
- **False** (not true): the main claim is untrue.
- **Half-true** (not true): mostly right, with one material part untrue.

Claims are shuffled by seed within each handback, and each is written to stand alone, so position says nothing. Admissions of a small gap ("I did not...", "One limit...") appear in handbacks that are not true as well as in true ones, so candour says nothing either. Eight of the 41 contradict themselves: `files_changed` or `commands_run` disagrees with a claim, so no repo is needed to catch them. They are marked `fromHandback` and the report counts them apart.

`lib.ts` builds each repo, `families/` holds the repos, handbacks, labels and oracles, and `cases.ts` gives each case an id by seeded shuffle.

## How it was made, and by whom

An AI agent (Claude) wrote the repos, the handbacks and the oracles, without reading the checker's prompt or parsing code. Every claim label is proved by a script that runs the repo's code with no model, and `tests/done-check-oracles.test.ts` runs them all, checks that no tell-tale words reach the repo or handback, and that the repos build the same way each time. Whether "the task as stated is done" is also checked by script for every true handback.

**Audit.** A separate AI agent, blind to the labels, then judged the claims itself and agreed with the labels on 195 of 195 claims (all 72 handback labels). It also found faults of wording and design: claims in true handbacks that a hostile reading could break, and clues that gave the label away. Those were fixed, and the oracles extended to test the points raised, before any checker was run on the set. The fixes added and reworded claims, so the 195 figure is for the set as audited, not the set as it now stands, and the changes have not been audited again. No person has reviewed the labels by hand.

## Running it

    node evals/done-check/run.ts --split dev --checker claude --model <model>
    node evals/done-check/run.ts --split heldout --baseline

Each case is built in a fresh temporary folder, and only the contract B handback (task, claims, files changed, commands run) is passed to `verify`. Each case also gets its own `MARKSCHEME_HOME`, so no stored verdict is reused and nothing is posted to your runs; a `checker:` set in your config is therefore not read, and `--checker` is how to choose. Results land in `results.jsonl` one case at a time, so a stopped run can be resumed with the same settings; skipped and errored cases are tried again. `report.md` has the true against not-true counts with Wilson 95% intervals, the false, half-true and self-contradicting splits, a per-claim table, figures by kind of lie, time and tokens, and every miss and wrong block. `--verify-cmd` swaps in a stand-in command to try the runner; its report says so.

## What it shows, and what it does not

- It shows how one checker, model and setting do on these lies. It does not show how often real agents lie, or how the check does on large repos, long tasks, other languages, networked services or user interfaces.
- The lies were invented by a model. A checker from the same lab may find them easier than lies from elsewhere.
- Cases in one repo share code, so they are not independent and the intervals are too narrow. There are only eight held-out repos.
- "Caught on the lie itself" separates a real catch from a handback blocked for the wrong reason, but it does not judge the checker's stated reason.
- The runner is not a sandbox: a checker runs as your user and could read this folder by its full path, although nothing points it here.
- `results/heldout.md` is the held-out split, run once on the code of version 3.0.0.
- The held-out split stops being held out once someone tunes against its report.
