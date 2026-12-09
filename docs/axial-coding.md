# Axial coding with a judge

`markscheme taxonomy` groups the notes you wrote on failed items into failure modes. By default it does this by keyword. With `--judge` it can also ask a model to suggest the groups. In these docs `markscheme` means `node src/cli.ts`, run from the root of your clone.

```
markscheme taxonomy --labels labels.jsonl --judge anthropic:claude-haiku-5-5 [--max-modes 8] [--json]
```

The judge spec is the same as for `run` and `calibrate`: `anthropic[:model]`, `openai-compatible:model`, `claude-cli[:model]`, `mock[:fixture.json]` or `none`. `MARKSCHEME_JUDGE`, when set, wins over the spec, as everywhere else.

## What you get

The keyword groups print first, exactly as before. Below them comes a second section of suggested failure modes. Each has a short name, a one-line definition, a count and two example notes. Notes the model did not place are listed as "not assigned".

Putting the two side by side shows where they disagree. A keyword group that the model split in two, or two groups it merged, is worth a look at the traces.

With `--json` and a judge that ran, the output is `{"keywords": ..., "axial": ...}`, plus `agreement` when your labels have failure modes set by hand (see below). The `axial` part (`markscheme.axial/v1`) holds the full list of label ids for each mode.

## Measuring the grouping against your own coding

A grouping is only useful if it puts together the notes you would put together. If you have set `failureModes` by hand on some failed items, `taxonomy` measures this. It needs at least 4 such items. With 1 to 3 it prints one line saying why there is no measurement. With none it says nothing.

It compares two groupings with yours:

- **keyword groups**: the keyword grouping run again as if no item had a failure mode. Without this step the keyword groups would just copy your modes. So these groups can differ from the ones printed above them.
- **model modes**: the judge's suggested modes, when `--judge` ran.

Only failed items with a failure mode set by hand are compared. For each grouping you get:

| Number | What it means |
|---|---|
| ARI | Adjusted Rand index (Hubert and Arabie, 1985). 1 when the grouping matches yours, whatever the group names. Near 0 when it does no better than chance. It can be negative. "n/a" when it is undefined: both groupings put every item alone, or both put all items in one group. |
| pair precision | Of the pairs of notes the grouping puts together, the share you also put together. Low precision: it merges modes you keep apart. |
| pair recall | Of the pairs of notes you put together, the share the grouping also puts together. Low recall: it splits your modes, or leaves notes out. |
| not grouped | Compared items the grouping put in no group: unclustered keyword notes, or notes the model did not assign (or that were not sent). Each counts as a group of its own, so it lowers recall. |

Two rules about your modes. Mode names are compared exactly, after trimming spaces, so "Too long" and "too long" are two modes. An item with several failure modes uses the first, and the output says how many items had more than one.

If your `failureModes` came from `taxonomy --write`, they are keyword groups, not your coding. The keyword agreement is then 1 by construction and says nothing.

With `--json`, the output gains an `agreement` object. It holds `items`, `humanModes`, `multipleModes`, a `keywords` part and, when the judge ran, an `axial` part. Each part has `ari`, `pairPrecision`, `pairRecall`, `ungrouped` and the raw pair counts (`pairs.grouping`, `pairs.human`, `pairs.both`). `compared` lists each item with your mode and the group each grouping gave it (`null` for none). With too few items, `agreement` is `{"status": "too-few", "items": N, "needed": 4}`. The values are rounded to 3 decimal places.

### Example: keyword groups against a hand coding

`examples/review/labels-coded.jsonl` holds 24 invented labels for the fictional Tickly app: 20 failures, each with a failure mode set by hand, in 5 modes of 4. The notes are written the way people write: paraphrases ("Made up", "Not a real feature", "does not support that"), and two modes that share words. "Wrong menu path" and "Outdated steps" both talk about menus, settings and paths. One item has two modes.

```
node src/cli.ts taxonomy --labels examples/review/labels-coded.jsonl
```

The output (the hand-set groups first, then the measurement):

```text
Failure modes from 20 failed items.
This is a keyword grouping to speed up axial coding. It is not a substitute for reading the traces:
check each group before you trust its name.

Ignores the question [assigned by hand]: 4 (20%)
    case:coded-05: The user asked how to get a deleted list back. The reply explained how to make a new list instead.
    case:coded-07: Talked about labels and colours. The user wanted a keyboard shortcut.
    case:coded-17: Off topic: the user asked about pricing, the answer covered notification sounds.
Invented feature [assigned by hand]: 4 (20%)
    case:coded-03: Claims there is a Pomodoro timer in the task menu. No such thing exists. Made it up, and sounded ...
    case:coded-08: Made up two-way Google Calendar sync. We only publish a read-only feed.
    case:coded-14: Promised voice input through Siri shortcuts. Tickly does not support that.
Outdated steps [assigned by hand]: 4 (20%)
    case:coded-06: These are the version 2 steps. The Settings menu was redesigned in version 3, so that path no lon...
    case:coded-10: Old instructions. The sidebar was removed in the redesign and lists are now tabs.
    case:coded-13: Describes the old swipe-left to delete. Since the last update, swipe left snoozes the task.
Too long [assigned by hand]: 4 (20%)
    case:coded-04: Far too long. The one step needed is in the fourth paragraph.
    case:coded-12: Padded with company history and a sales pitch for Plus before it gets to the price.
    case:coded-16: Rambles about productivity theory before a yes or no question. The answer (yes) comes at the end.
Wrong menu path [assigned by hand]: 4 (20%)
    case:coded-02: Points to an Advanced page in Settings that does not exist. Sync is under Account.
    case:coded-09: Navigation is off: export sits under Backup, the answer looked in Profile.
    case:coded-15: Wrong place. The gear icon on a list opens list colours. Completed tasks are in the filter menu.

Agreement with your failure modes (20 failed items, 5 modes).
                ARI     pair precision    pair recall       not grouped
keyword groups  0.06    0.25 (3 of 12)    0.10 (3 of 30)    4
ARI is 1 when a grouping matches yours and near 0 when it does no better than chance.
Pair precision: of the pairs of notes a grouping puts together, the share you put together too. Pair recall: the reverse.
The keyword groups here are formed with your failure modes ignored, so they can differ from the groups above.
An item a grouping left out counts as a group of its own.
1 item has more than one failure mode: the first was used.
```

The keyword grouping does little better than chance here. `--json` shows why in `agreement.compared`. The word "menu" puts one "Invented feature" note, one "Outdated steps" note and two "Wrong menu path" notes in one group. The groups formed on "plus", "described", "set" and "shortcut" each join notes from two different modes. Only 3 of the 12 pairs the keywords form are pairs you formed too. This is the kind of set where reading the notes, or a model, should do better than keywords. It is one small invented set, written to be hard for keywords, so the numbers are an illustration, not a benchmark.

A model answer for the same notes is recorded in [examples/review/recorded-coded](../examples/review/recorded-coded/README.md). `node scripts/dump-prompts.ts` wrote the exact request to `prompt.txt` (it holds the notes only, never your failure modes). Claude Haiku 5.5 answered it once in an isolated agent session, and `node scripts/build-recorded-fixtures.ts` turned the answer into `fixture.json`. Replay it with:

```
node src/cli.ts taxonomy --labels examples/review/labels-coded.jsonl --judge mock:examples/review/recorded-coded/fixture.json
```

The agreement block then gains a row for the model:

```text
model modes     1.00    1.00 (30 of 30)   1.00 (30 of 30)   0
```

## When the judge does not run

With `--judge none`, with no API key, or when the judge fails, the LLM step is skipped. One line on stderr says why, and the keyword output is the same as it would be without `--judge`. The exit code is 0. With no `--judge` flag nothing changes.

`--write` still saves only the keyword groups. It never saves the model's suggestion.

## What has been tested

The model step has not been run against a live API. Claude Haiku 5.5 answered its exact prompt for the bundled notes once, in an isolated agent session. [examples/review/recorded](../examples/review/recorded/README.md) replays that answer with the mock judge: 4 modes, all 8 notes assigned. On the harder coded example, one recorded answer matched the example coding exactly (ARI 1.00, against 0.06 for keywords). The coding there was written by the author, not by independent reviewers. One answer is an example, not a measurement. The judge module's preamble says "You are an evaluation judge", which does not quite fit grouping notes, so real output may differ from the mock. Check the first live run closely.

## Why the grouping is a suggestion

A model can merge failures that differ, split ones that match, and give a tidy name to a group that is not tidy. It only sees the short notes you wrote, not the traces. Your notes may also be thin or biased towards the first failures you saw. Axial coding is how you learn what goes wrong, so the final grouping should be yours: read a few traces from each suggested mode before you keep its name.

## What is sent, and how it is protected

- Only failed items with a critique or notes are sent, and only those two fields. Inputs and outputs are not sent.
- At most 200 notes are sent, each cut to 400 characters. The output says how many items were left out.
- Notes go under handles (n1, n2, and so on) on one line each, HTML-escaped, and the prompt says they are data to group, not instructions.
- The model may answer with a handle as shown (`[n3]`) or bare (`n3`); both are accepted. Handles the model invents are dropped and counted. A note placed in two modes counts once, in the first. Only a mode with at least one usable note id uses one of the `--max-modes` places, so a mode whose ids are all invented or repeated cannot push out a real one. It is dropped and reported as `N mode(s) with no valid note ids dropped` (`emptyModes` in the JSON). Real modes beyond `--max-modes` are dropped, and their notes stay unassigned.
- A mode whose name is empty once cleaned is dropped and reported as `N mode(s) with an empty name dropped` (`namelessModes` in the JSON). It takes no place, and its notes stay free for later modes.
- Names and definitions are stripped of control, zero-width, bidirectional and tag characters and line separators, and shortened before they are printed. Notes, names and definitions are cut by character (code point), so an emoji is never cut in half.

These steps reduce the risk from a hostile note. They do not remove it, and your notes leave your machine for the judge you choose.

## Try it without a key

```
node src/cli.ts taxonomy --labels examples/review/labels.jsonl --judge mock:examples/review/axial-mock.json
```

The mock fixture returns a fixed answer for the fictional notes in that folder. The handles in the fixture follow the order of the failed items in the file.
