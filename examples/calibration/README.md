# Calibration example: Tickly support answers

This is a small synthetic dataset for trying `markscheme calibrate`. Everything in it is invented. Tickly is a fictional to-do app, and the items are answers from its fictional support assistant.

## How the labels were made

The labels are known by construction. A script wrote a correct answer for each question, then injected a defect into some of them. The label of every item is therefore certain: it did not come from a human or a model. The defects are:

- wrong menu path or shortcut, wrong number or limit, wrong price or plan detail
- an invented feature, or an existing feature said not to exist
- an answer to a different question
- a wrong claim about how something behaves
- subtle versions of the above (a limit one too high, a menu name that is nearly right)

About 45% of the items have a defect. Some defects are obvious and some are small, so a good judge should not be perfect. Passing items vary in wording, polite filler, extra correct detail and British or US spelling.

## Files

| File | What it is |
|---|---|
| `facts.md` | The 30 invented Tickly help facts. |
| `rubric.md` | One criterion (accuracy) with pass and fail definitions. It includes a copy of the facts, so a judge has what it needs. |
| `generate.mjs` | Builds the data below. Deterministic: the same seed gives byte-identical files. |
| `labels.jsonl` | 160 items in `markscheme.label/v1` format. The first 100 (`tickly-001` to `tickly-100`) have a label. The last 60 have `label: null`. This is the unlabelled pool. |
| `truth-unlabelled.json` | The hidden construction labels of the 60 unlabelled items, so you can compare the corrected pass rate with the truth. |
| `items.jsonl` | The same 160 items with only `id`, `input` and `output`. This is what a blind judge sees. |
| `verdicts.jsonl` | Judge verdicts, added later (see below). |

To regenerate: `node examples/calibration/generate.mjs`. It checks counts, label balance, unique ids and empty fields, then prints a summary.

## Where the verdicts came from

`verdicts.jsonl` was recorded from a Claude model acting as a blind judge in an agent session. The judge was given `rubric.md` and `items.jsonl` only. It did not see the labels, the critiques or `truth-unlabelled.json`. The verdicts did not go through the API, so they show how the workflow runs end to end. They say little about how any particular API judge would score.

The results of that run are in `calibration.json` (see calibration.json): the judge's true positive rate and true negative rate on the labelled test split, and the corrected pass rate on the unlabelled pool with its interval. Compare the corrected pass rate with `truePassRate` in `truth-unlabelled.json`.

## Re-run with your own judge

```
markscheme calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --judge anthropic:claude-haiku-5-5
```

To score verdicts recorded elsewhere, pass `--verdicts verdicts.jsonl` in place of `--judge`.

## Limits

- The data is synthetic and small. Real answers are messier than these.
- The defects are ones we chose to inject. A judge that does well here may still miss other kinds of error.
- Labels by construction remove labelling error, which real human labels do not.
