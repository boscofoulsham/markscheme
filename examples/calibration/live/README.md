# Live judge runs

On 26 December 2026, `markscheme calibrate` called a real judge on the example data: Claude Haiku 5.5 through a signed-in Claude Code CLI, with no API key. One call per item, 140 calls per rubric (dev, test and unlabelled items), about 80 to 100 seconds each rubric. The full output of each run is beside this file.

| Rubric | Test TPR | Test TNR | Kappa | Judge passed | Corrected pass rate (95% interval) | Hidden true rate |
|---|---|---|---|---|---|---|
| With the facts | 1.00 | 1.00 | 1.00 | 0.53 | 0.53 (0.40 to 0.65) | 0.55 |
| Half the facts | 0.50 | 1.00 | 0.47 | 0.30 | 0.60 (0.33 to 1.00) | 0.55 |
| No facts | 0.23 | 1.00 | 0.21 | 0.12 | 0.51 (0.15 to 1.00) | 0.55 |

What it shows: the live judge path works from end to end, and the verdicts recorded earlier in agent sessions were close to what the live judge says. With no facts, the live judge guessed right a little more often than the recorded one (test TPR 0.23 against 0.00).

What it does not show: how a judge does on real data. The 160 answers are synthetic, their labels are known by construction, and 40 test items give wide intervals. It is one model, one run per rubric, and no judge from another lab was signed in, so OpenAI and Google judges are **not run live**. The direct API path (`anthropic:` and `openai-compatible:`) is also not run live.

Run it yourself from the repository root:

```sh
node src/cli.ts calibrate --labels examples/calibration/labels.jsonl --rubric examples/calibration/rubric.md --judge claude-cli:claude-haiku-5-5 --out .markscheme/calibration-live.json
```
