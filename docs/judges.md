# Judges

Some checks need a language model to decide, for example whether a claim is supported by a source. A judge is the model that makes that decision. You choose one with a spec string, either in the suite config or in the environment variable `MARKSCHEME_JUDGE`. The variable wins over the config.

| Spec | Use it for | Configuration |
| --- | --- | --- |
| `anthropic[:<model>]` | CI and any run with an API key. This is the default provider. The default model is `claude-haiku-5-5`. | `ANTHROPIC_API_KEY`. Optional `ANTHROPIC_BASE_URL`. |
| `openai-compatible:<model>` | OpenAI and servers that speak the same API, including local ones. The model is required. | `OPENAI_API_KEY` (any value works for local servers that ignore it). Optional `OPENAI_BASE_URL`. |
| `claude-cli[:<model>]` | Local runs by people with a Claude subscription and no API key. | A signed-in `claude` binary. See below. |
| `mock[:<fixture.json>]` | Tests and demos. Makes no network calls. | Optional fixture file with canned answers. |
| `none` | Runs with no judge. Judged checks are skipped. | Nothing. |

## claude-cli

`claude-cli` runs the Claude Code CLI in headless mode (`claude -p`) and uses your Claude subscription. It starts one process per judgement, so it is slower than the API and is meant for local use, not CI.

- The binary is `claude` on your `PATH`. Set `MARKSCHEME_CLAUDE_BIN` to use a different path.
- Without a model (`claude-cli`) the CLI chooses its own default. With one (`claude-cli:claude-haiku-5-5`) the model is passed to `--model`. The judge id includes the model, so cached answers for different models are never mixed.
- The CLI is started with no tools, no saved session and `--permission-mode dontAsk`.
- The material to judge is sent on standard input, not on the command line.
- Set `MARKSCHEME_CLAUDE_MAX_BUDGET_USD` to pass `--max-budget-usd` and cap spending per call.
- Each call has a 120 second limit. The process is killed when it runs out.
- If the binary is missing, or you are not signed in, the judgement is skipped with a message saying so. Run `claude` once and sign in to fix that.

## Privacy

Every judge except `mock` and `none` sends the material being judged (agent output, retrieved text, labels) and the rubric to the provider. With `claude-cli` that provider is Anthropic, through your own account. With `openai-compatible` it is whichever server `OPENAI_BASE_URL` points at. Do not judge material you are not allowed to share with that provider.

## Skipped is not a pass

When a judge is unavailable (no key, no binary, not signed in, or spec `none`), judged checks are reported as skipped. A skipped check never counts as a pass. A judge that is reachable but returns something unusable gives an error, which also does not count as a pass.

## Calibration

A judge is a measuring instrument, so `markscheme calibrate` measures it against human pass/fail labels. It works with any judge in the table above except `none`, and with verdicts recorded elsewhere (`--verdicts`). `claude-cli` is the way to calibrate without an API key, at one process per item. With `judge.require_calibration` in the suite config, a judged check becomes an error, not a pass, in three cases. The rubric has no calibration; the calibration is stale (the rubric text or the judge id changed); or the test TPR or TNR is under your minimum. A minimum also needs at least 10 test items of its class (human passes for TPR, human fails for TNR) before it counts. Because the judge id is part of the match, a calibration made with one model never covers another. The bundled example and its caveats are in [examples/calibration/README.md](../examples/calibration/README.md).
