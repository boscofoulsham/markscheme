# Axial coding with a judge

`markscheme taxonomy` groups the notes you wrote on failed items into failure modes. By default it does this by keyword. With `--judge` it can also ask a model to suggest the groups. In these docs `markscheme` means `node src/cli.ts`, run from the root of your clone.

```
markscheme taxonomy --labels labels.jsonl --judge anthropic:claude-haiku-5-5 [--max-modes 8] [--json]
```

The judge spec is the same as for `run` and `calibrate`: `anthropic[:model]`, `openai-compatible:model`, `claude-cli[:model]`, `mock[:fixture.json]` or `none`. `MARKSCHEME_JUDGE`, when set, wins over the spec, as everywhere else.

## What you get

The keyword groups print first, exactly as before. Below them comes a second section of suggested failure modes. Each has a short name, a one-line definition, a count and two example notes. Notes the model did not place are listed as "not assigned".

Putting the two side by side shows where they disagree. A keyword group that the model split in two, or two groups it merged, is worth a look at the traces.

With `--json` and a judge that ran, the output is `{"keywords": ..., "axial": ...}`. The `axial` part (`markscheme.axial/v1`) holds the full list of label ids for each mode.

## When the judge does not run

With `--judge none`, with no API key, or when the judge fails, the LLM step is skipped. One line on stderr says why, and the keyword output is the same as it would be without `--judge`. The exit code is 0. With no `--judge` flag nothing changes.

`--write` still saves only the keyword groups. It never saves the model's suggestion.

## What has been tested

The model step has not been run against a live API. Its exact prompt for the bundled notes was answered once by Claude Haiku 5.5 in an isolated agent session, and [examples/review/recorded](../examples/review/recorded/README.md) replays that answer with the mock judge: 4 modes, all 8 notes assigned. One answer is an example, not a measurement. The judge module's preamble says "You are an evaluation judge", which does not quite fit grouping notes, so real output may differ from the mock. Check the first live run closely.

## Why the grouping is a suggestion

A model can merge failures that differ, split ones that match, and give a tidy name to a group that is not tidy. It only sees the short notes you wrote, not the traces. Your notes may also be thin or biased towards the first failures you saw. Axial coding is how you learn what goes wrong, so the final grouping should be yours: read a few traces from each suggested mode before you keep its name.

## What is sent, and how it is protected

- Only failed items with a critique or notes are sent, and only those two fields. Inputs and outputs are not sent.
- At most 200 notes are sent, each cut to 400 characters. The output says how many items were left out.
- Notes go under handles (n1, n2, and so on) on one line each, HTML-escaped, and the prompt says they are data to group, not instructions.
- The model may answer with a handle as shown (`[n3]`) or bare (`n3`); both are accepted. Handles the model invents are dropped and counted. A note placed in two modes counts once, in the first. Only a mode with at least one usable note id uses one of the `--max-modes` places, so a mode whose ids are all invented or repeated cannot push out a real one. It is dropped and reported as `N mode(s) with no valid note ids dropped` (`emptyModes` in the JSON). Real modes beyond `--max-modes` are dropped, and their notes stay unassigned.
- Names and definitions are stripped of control, zero-width, bidirectional and tag characters and line separators, and shortened before they are printed.

These steps reduce the risk from a hostile note. They do not remove it, and your notes leave your machine for the judge you choose.

## Try it without a key

```
node src/cli.ts taxonomy --labels examples/review/labels.jsonl --judge mock:examples/review/axial-mock.json
```

The mock fixture returns a fixed answer for the fictional notes in that folder. The handles in the fixture follow the order of the failed items in the file.
