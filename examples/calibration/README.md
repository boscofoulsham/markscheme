# Calibration example: Tickly support answers

This is a small synthetic dataset for trying `markscheme calibrate`. Everything in it is invented. Tickly is a fictional to-do app, and the items are answers from its fictional support assistant.

Read the numbers with care. They show that the workflow runs end to end and that the gate catches a judge that cannot check the facts. They do not show how well any API judge does on real data. The section [What this does and does not show](#what-this-does-and-does-not-show) says more.

## How the labels were made

The labels are known by construction. A seeded script (`generate.mjs`) wrote a correct answer for each question, then injected a defect into some of them. The label of every item is therefore certain: it did not come from a human or a model. The defects are:

- wrong menu path or shortcut, wrong number or limit, wrong price or plan detail
- an invented feature, or an existing feature said not to exist
- an answer to a different question
- a wrong claim about how something behaves
- subtle versions of the above (a limit one too high, a menu name that is nearly right)

About 45% of the items have a defect. Some defects are obvious and some are small. Passing items vary in wording, polite filler, extra correct detail and British or US spelling.

## Files

| File | What it is |
|---|---|
| `facts.md` | The 30 invented Tickly help facts. |
| `rubric.md` | One criterion (accuracy) with pass and fail definitions. It includes a copy of the facts, so a judge has what it needs. |
| `rubric-ungrounded.md` | The same criterion with the facts taken out. A judge using it cannot check what the answers say about Tickly. |
| `rubric-partial.md` | The same criterion with only the odd-numbered facts (15 of 30), like an incomplete knowledge base. |
| `generate.mjs` | Builds `items.jsonl`, `labels.jsonl` and `truth-unlabelled.json`. Deterministic: the same seed gives byte-identical files. |
| `items.jsonl` | 160 items with only `id`, `input` and `output`. This is what a blind judge sees. |
| `labels.jsonl` | The same 160 items in `markscheme.label/v1` format. The first 100 (`tickly-001` to `tickly-100`) have a label. The last 60 have `label: null`. This is the unlabelled pool. |
| `truth-unlabelled.json` | The hidden construction labels of the 60 unlabelled items, so you can compare the corrected pass rate with the truth. Do not show it to a judge. |
| `verdicts.jsonl` | Judge verdicts recorded with `rubric.md` (the facts included). 88 pass, 72 fail. |
| `verdicts-ungrounded.jsonl` | Judge verdicts recorded with `rubric-ungrounded.md`. 145 unknown, 15 fail, no pass. |
| `calibration.json` | The report for `rubric.md` and `verdicts.jsonl`. |
| `calibration-ungrounded.json` | The report for `rubric-ungrounded.md` and `verdicts-ungrounded.jsonl`. |
| `verdicts-partial.jsonl` | Judge verdicts recorded with `rubric-partial.md`. 45 pass, 115 fail. |
| `calibration-partial.json` | The report for `rubric-partial.md` and `verdicts-partial.jsonl`. |
| `recording/` | The prompt each judge session received and the list of item ids in each batch. |
| `gated.yml` | A suite that shows the CI gate refusing a calibration made with a different judge, and a rubric with no calibration. To see the gate refuse a report on its numbers, run `node scripts/gate-check.ts` on `calibration-ungrounded.json` (no better than chance) or on `calibration-partial.json` with `--min-tpr 0.8` (TPR 0.50 is under the minimum). |

## Where the verdicts came from

No API key was available when this example was built. The verdicts did not go through the API. They were recorded by Claude Haiku 5.5 acting as a blind judge inside agent sessions. The judge was given a rubric and `items.jsonl` only. It never saw the labels, the critiques or `truth-unlabelled.json`.

**Isolated batches.** The final verdicts were recorded in isolated batches, with one item per question template in each batch. The first attempt judged all 160 items in one context. The judge could compare near-duplicate items with each other, and it scored perfectly even without the facts. That run measured the comparison trick, not the rubric, so it was discarded. Isolating the batches removed the trick: in the ungrounded run the judge answers `unknown` instead of guessing.

## The numbers

Both reports use seed 1 and the default split: 20 train, 40 dev and 40 test items out of the 100 labelled. The train items become few-shot examples (8 of them are used in the judge prompt). Test is what the gate checks.

| | With the facts (`calibration.json`) | Without the facts (`calibration-ungrounded.json`) |
|---|---|---|
| Test TPR | 1.00 | 0.00 |
| Test TNR | 1.00 | 1.00 |
| Test accuracy | 1.00 | 0.45 |
| Test kappa | 1.00 | 0.00 |
| Test `unknown` | 0 of 40 | 36 of 40 |
| Dev TPR and TNR | 1.00 and 1.00 | 0.00 and 1.00 |
| Corrected pass rate (60 unlabelled) | 0.55, 95% interval 0.42 to 0.67 | not computed |

- With the facts, the judge agreed with every label: 22 true passes and 18 true fails on the 40 test items, no errors. The report warns that a perfect score needs independent checking, and that the verdicts came from a file and so cannot show they were made with the few-shot prompt that CI sends.
- Without the facts, `unknown` counts as a judge fail, so TNR is trivially 1.00 and TPR is 0.00. Kappa is 0.00, which is no better than chance. The corrected pass rate is not computed, because TPR 0.00 plus TNR 1.00 is not above 1, so the verdicts carry no information to correct with.
- The corrected pass rate of 0.55 matches `truePassRate` in `truth-unlabelled.json`, which is 0.55. The judge's observed pass rate on those 60 items is also 0.55, so the correction had nothing to fix here, and this run is not evidence that it works.

**With half the facts** (`calibration-partial.json`), the judge fails many correct answers whose facts it lacks, because the rubric treats an unchecked claim as invented. Test TPR is 0.50 and TNR 1.00 (kappa 0.47); dev TPR is 0.36 and TNR 0.94. On the 60 unlabelled items it passes 0.32, against a true rate of 0.55. Rogan-Gladen corrects 0.32 to 0.63, with a 95% interval of 0.37 to 1.00 that contains the truth. This is the run that tests the correction: it moves a biased estimate a long way towards the truth, and its interval is honestly wide for 40 test items. The self-eval suite checks these bounds on every push.

## What this does and does not show

It shows that the pipeline works: split, few-shot selection, metrics, the corrected pass rate and its interval, the warnings, and the gate. It shows that a judge with no way to check the facts is caught: it says `unknown`, the metrics collapse, and the gate refuses it.

It does not show how well a live API judge would do. A perfect score on 40 items is weak evidence. The defects were injected by me, and a judge that does well on them may still miss other kinds of error. Real answers are messier. Labels by construction have no labelling error, which real human labels do. Run your own judge on your own labels before you trust a number.

## See the gate refuse a judge

```sh
node src/cli.ts run --config examples/calibration/gated.yml --out .markscheme/gated
```

Exit code 1 is expected. The suite has two cases with a judged check each, and `judge.require_calibration` asks for a TPR and TNR of at least 0.8:

- `bin-retention` uses `rubric.md`. Its report is stale for this run, because it was made with a different judge than the `mock` judge in the suite. The check is an error that says so. With the judge whose id `calibration.json` records, the check would run with the calibrated prompt. That judge was an agent session, so you cannot re-run it here.
- `export-format` uses `rubric-ungrounded.md`, which has no report in the `calibration.json` the suite points at, so the check is an error that says "no calibration for this rubric". Its own report is `calibration-ungrounded.json`. With a directory that holds both reports and the judge that report records, the gate would refuse it as no better than chance. You can see both refusals on the numbers without that judge:

```sh
node scripts/gate-check.ts examples/calibration/calibration-ungrounded.json examples/calibration/rubric-ungrounded.md
node scripts/gate-check.ts examples/calibration/calibration-partial.json examples/calibration/rubric-partial.md --min-tpr 0.8
```

Each prints `refused:` and the reason, and exits with code 1.

The deterministic checks pass, which shows that the judged errors are what fail the run.

## Re-run the calibration

From the repository root, with the recorded verdicts:

```sh
node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --verdicts examples/calibration/verdicts.jsonl --out .markscheme/calibration.json
node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric-ungrounded.md --verdicts examples/calibration/verdicts-ungrounded.jsonl --out .markscheme/calibration-ungrounded.json
node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric-partial.md --verdicts examples/calibration/verdicts-partial.jsonl --out .markscheme/calibration-partial.json
```

The third is the run that tests the correction: the judge passes 0.32, corrected to 0.63 (0.37 to 1.00).

To regenerate the committed files byte for byte, as the `reproducible-examples` job in `.github/workflows/ci.yml` does, run these from the repository root. `SOURCE_DATE_EPOCH`, set for each command only, fixes the `createdAt` time in the reports (1796817600 is 2026-12-09 12:00:00 UTC):

```sh
node examples/calibration/generate.mjs
SOURCE_DATE_EPOCH=1796817600 node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --verdicts examples/calibration/verdicts.jsonl --out examples/calibration/calibration.json
SOURCE_DATE_EPOCH=1796817600 node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric-ungrounded.md --verdicts examples/calibration/verdicts-ungrounded.jsonl --out examples/calibration/calibration-ungrounded.json
SOURCE_DATE_EPOCH=1796817600 node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric-partial.md --verdicts examples/calibration/verdicts-partial.jsonl --out examples/calibration/calibration-partial.json
git diff --exit-code -- examples/
```

## Re-run with a live judge

With no key, use the recorded runs above. With an API key:

```sh
export ANTHROPIC_API_KEY=YOUR-API-KEY
node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --judge anthropic:claude-haiku-5-5 --out .markscheme/calibration-live.json
```

With a signed-in Claude Code CLI and no API key (one process per item, so it is slow):

```sh
node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --judge claude-cli:claude-haiku-5-5 --out .markscheme/calibration-live.json
```

A live run writes `source: "live"` in the report, and the judge sees the same few-shot prompt that CI would send. Expect lower numbers than the recorded ones, and please compare them with the table above. Judges send the items and the rubric to the provider, which is fine here because the data is invented.

## Limits

- The data is synthetic and small. Real answers are messier than these.
- The defects are ones I chose to inject. A judge that does well here may still miss other kinds of error.
- Labels by construction remove labelling error, which real human labels do not.
- The recorded verdicts come from agent sessions, not from the API or from the prompt that CI sends.
