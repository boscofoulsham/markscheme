# Judges

Some checks need a language model to decide, for example whether a claim is supported by a source. A judge is the model that makes that decision. You choose one with a spec string, either in the suite config or in the environment variable `MARKSCHEME_JUDGE`. The variable wins over the config.

| Spec | Use it for | Configuration |
| --- | --- | --- |
| `anthropic[:<model>]` | CI and any run with an API key. This is the default provider. The default model is `claude-haiku-5-5`. | `ANTHROPIC_API_KEY`. Optional `ANTHROPIC_BASE_URL`. |
| `openai-compatible:<model>` | OpenAI and servers that speak the same API, including local ones. The model is required. | `OPENAI_API_KEY` (any value works for local servers that ignore it). Optional `OPENAI_BASE_URL`. |
| `claude-cli[:<model>]` | Local runs by people with a Claude subscription and no API key. | A signed-in `claude` binary. See below. |
| `mock[:<fixture.json>]` | Tests and demos. Makes no network calls. A run it judged says "(mock judge)" in its headline, summary, report and badge. | Optional fixture file with canned answers. |
| `none` | Runs with no judge. Judged checks are skipped. | Nothing. |

## claude-cli

`claude-cli` runs the Claude Code CLI in headless mode (`claude -p`) and uses your Claude subscription, not an API key (see Billing below). It starts one process per judgement, so it is slower than the API and is meant for local use, not CI.

- The binary is `claude` on your `PATH`. Set `MARKSCHEME_CLAUDE_BIN`, or `programs.claude` in `~/.markscheme/config.yml`, to use a different path.
- Without a model (`claude-cli`) the CLI chooses its own default. With one (`claude-cli:claude-haiku-5-5`) the model is passed to `--model`. The judge id includes the model, so cached answers for different models are never mixed. Under `judge.require_calibration` the gate refuses `claude-cli` with no model. It also refuses a model that is not a versioned Claude model id, such as the aliases `sonnet` and `sonnet[1m]` (see Calibration).
- The material to judge is sent on standard input. The system prompt (which can hold few-shot agent outputs) is written to a file readable only by you, in a new temporary folder, and passed with `--system-prompt-file`. Nothing untrusted goes on the command line, where other users could see it with `ps`. The folder is deleted after each call.
- Set `MARKSCHEME_CLAUDE_MAX_BUDGET_USD` to pass `--max-budget-usd` and cap spending per call.
- Each call has a 120 second limit. When it runs out, the CLI and every process it started are killed (the whole process group).

What is isolated. Each call runs in that new temporary folder as its working directory, so no project settings, `.mcp.json` or `CLAUDE.md` from your repository are found. The flags are:

- `--tools ""`: no tools, so the judge cannot read files, run commands or fetch pages.
- `--strict-mcp-config` with no `--mcp-config`: no MCP servers.
- `--setting-sources ""`: no user, project or local settings files, so none of their hooks, permissions or environment settings apply.
- `--safe-mode`: no `CLAUDE.md`, skills, installed plugins, hooks, custom commands or agents.
- `--disable-slash-commands`, `--no-session-persistence` and `--permission-mode dontAsk`.

What is not isolated. The CLI still uses your own sign-in and account, and sends the material to Anthropic. It sees the environment markscheme runs in, with its own sign-in but less API keys and other variables that look like secrets. Variables that change how git, a shell or node starts, and `PATH` entries inside the current project, are removed as well. Settings and hooks that your organisation manages (policy settings, managed plugins) still apply, because the CLI does not let a user turn them off. This is not a sandbox: it limits what the judge loads, not what the binary could do. These flags were checked against Claude Code 2.1.340. An older CLI that does not know one of them exits with an error, which markscheme reports as a judge error.
- If the binary is missing, or you are not signed in, the judgement is skipped with a message saying so. Run `claude` once and sign in to fix that.

**Billing.** Since v3 the CLI is not given `ANTHROPIC_API_KEY` or the settings for Bedrock, Vertex and Foundry, so a judge never bills by use without you asking for it. The done check has the same rule.

- If you relied on a key, the judgement is skipped as "not signed in" and the message names the variable.
- With `ANTHROPIC_AUTH_TOKEN`, or an `ANTHROPIC_BASE_URL` outside `anthropic.com`, it is skipped and the CLI is not started.
- To allow both, set `allow_api_keys: true` in `~/.markscheme/config.yml`, or `MARKSCHEME_ALLOW_API_KEYS=1`. In CI, the `anthropic` judge takes a key without this.
- If the CLI itself is signed in to a Console account, that is not checked here, and it bills that account.

## Cache

Judge answers can be cached on disk, keyed by the judge, the rubric, the material and the schema. A cached answer is trusted as it is, so whoever can write to the cache folder can decide what the judge "said".

- `markscheme run` uses no cache unless you pass `--judge-cache <dir>`. Choose a folder the agent under test cannot write to: not the suite folder, not `run.cwd` and not the output folder inside them. markscheme warns when the folder is inside the agent's folder.
- `calibrate`, `copy` and `weekly` run no agent, so they cache in `.markscheme/cache` by default.
- The summary says how many judged answers came from the cache, and each judged check records `cached: true` or `false`.

## Privacy

Every judge except `mock` and `none` sends the material being judged (agent output, retrieved text, labels) and the rubric to the provider. With `claude-cli` that provider is Anthropic, through your own account. With `openai-compatible` it is whichever server `OPENAI_BASE_URL` points at. Do not judge material you are not allowed to share with that provider.

## Skipped is not a pass

When a judge is unavailable (no key, no binary, not signed in, or spec `none`), judged checks are reported as skipped. A skipped check never counts as a pass. A judge that is reachable but returns something unusable gives an error, which also does not count as a pass.

## Calibration

A judge is a measuring instrument, so `markscheme calibrate` measures it against human pass/fail labels. It works with any judge in the table above except `none`, and with verdicts recorded elsewhere (`--verdicts`). A calibration of a `mock` judge says `source: "mock"`, because its answers come from a fixture file, not a model. `claude-cli` is the way to calibrate without an API key, at one process per item. With `judge.require_calibration` in the suite config, a judged check becomes an error, not a pass, in five cases. The judge may name no fixed model (below). The rubric may have no calibration, or a stale one (the rubric text or the judge id changed). The calibration may come from recorded verdicts or a `mock` judge when the suite does not allow that. Or the test TPR or TNR may be under your minimum. Because the judge id is part of the match, a calibration made with one model name never covers another. Some names do not fix the model, though. `claude-cli` with no model uses whatever the CLI defaults to, and Claude Code aliases such as `claude-cli:sonnet` and `claude-cli:sonnet[1m]` and model names ending in `-latest` or `:latest` move to newer models. So the gate refuses these judge ids. A `claude-cli` model must be a versioned Claude model id: `claude-` with a version number after it, such as `claude-haiku-5-5`. Name such a model, and calibrate and run with that judge. An `openai-compatible` model name means whatever its server says it means, so the gate refuses only the `latest` endings there. A name such as `gpt-4o` can point to a newer snapshot later, so use a dated snapshot name where the server has one. The gate cannot see a change behind a fixed name either, such as a different server in `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL`: the calibration does not record the server. The gate does not measure an `escalate_to` judge. Under `require_calibration`, every `unknown` answer from the calibrated judge goes to the escalation judge, which no calibration checked, so leave `escalate_to` unset if every verdict must come from a calibrated judge. A rubric is hashed with its surrounding white space removed and its line endings made LF, so a rubric checked out with CRLF line endings still matches its calibration.

A calibration made with `--verdicts` only claims its judge id. Anyone can write a verdicts file that copies the labels and names any judge, so the gate refuses such a report unless the suite sets `require_calibration: { allow_recorded: true }` (with or without `min_tpr` and `min_tnr`). With that set, the gate takes the recorded numbers as given, and every check it lets through says "calibration from recorded verdicts, trusted as given" in its message. A `mock` judge's fixture is a verdicts file under another name, so its calibration needs `allow_recorded` too. The gate knows a mock judge by its id as well as by the source, so a mock judge's file edited to say `live` is still refused. Each check it lets through then says "calibration of a mock judge, whose answers come from a fixture file, trusted as given". Even with no minimums, the gate also refuses three things. The first is a report that disagrees with itself. Its test TPR or TNR may not match its counts, its counts may not add up to its test items, or it may have more unknown verdicts than items. The second is a test split with fewer than 10 human passes or fewer than 10 human fails. That includes a split with only one class, where only one rate can be measured and a judge that always says pass would look perfect. The third is a judge no better than chance (TPR plus TNR not above 1). It reads the source from the calibration file itself, so keep calibration files where your reviews cover them, as you would the suite file. The bundled example and its caveats are in [examples/calibration/README.md](../examples/calibration/README.md).
