# Personal AI infrastructure: design

For markscheme's own architecture, go to [section 7](#7-v2-from-eval-harness-to-eval-platform-9-dec-2026). Sections 1 to 6 are the shared v1 design for markscheme and its sibling memory server.

Status: v1 sections 1 to 6 written 5 Dec 2026; section 7 (markscheme v2) 9 Dec 2026. Owner: Bosco Foulsham.
Two public repos (method) and one private repo (data):

| Repo | Visibility | What |
|---|---|---|
| `mcp-commonplace` | public, MIT | Remote MCP memory server on Cloudflare Workers, GitHub OAuth, storage in a private GitHub repo |
| `markscheme` | public, MIT | Eval harness: CI score badge, agent handback scoring, copy-and-claims checks |
| `memory` (suggested name) | private | Markdown memory files, handback logs, weekly reports |

Names checked on 5 Dec 2026: `mcp-commonplace` and `markscheme` were free on npm and PyPI and did not clash with existing repos. A commonplace book is the Renaissance (and Oxford) habit of keeping one notebook of everything worth remembering; a mark scheme is what examiners grade against.

## 1. Research findings that shape the design

The full research notes are not part of these repos. Key facts, checked against current docs on 5 Dec 2026:

1. **Claude custom connectors.** Streamable HTTP (SSE is deprecated). OAuth 2.1 with PKCE S256 and the RFC 8707 `resource` parameter. Client registration by CIMD (preferred), DCR, or a pre-registered client. The server must answer an unauthenticated request with `401` and `WWW-Authenticate: Bearer resource_metadata=...`; Claude discovers `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`. Hosted callback: `https://claude.ai/api/mcp/auth_callback`; Claude Code uses `http://localhost:<port>/callback`. The server must be IPv4 reachable (workers.dev is). Tool results cap at about 150,000 characters on claude.ai and 25,000 tokens in Claude Code. Claude Code also saves text results over 50,000 characters to a file. So every read and search result is paginated and truncated with a clear marker.
2. **Two Claude accounts.** Pro/Max: `Customize > Connectors > + Add > Add custom connector`. Team/Enterprise: an Owner adds it under `Organization settings > Connectors > Add > Custom > Web`, then each member clicks Connect under `Customize > Connectors`. Same URL in both accounts is fine: each does its own OAuth flow and gets its own grant. Claude Code: `claude mcp add --transport http --scope user commonplace https://<worker>/mcp`, then `/mcp` to sign in.
3. **Cloudflare.** `McpAgent` is now deprecated (feature-frozen in `agents` 0.35). The current path is the stateless `createMcpHandler` from `agents/mcp/server` with MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0): Streamable HTTP at `/mcp`, no Durable Objects. It sits behind `@cloudflare/workers-oauth-provider` 1.4.0, which issues our own tokens after an upstream GitHub OAuth login and now ships consent and upstream-state helpers (`beginConsent`, `approveConsent`, `beginUpstream`, `finishUpstream`) that close the MCP "confused deputy" hole. Cloudflare's own GitHub demo still hand-rolls this; we use the library helpers. Free tier fits (section 6).
4. **Grok.** xAI documents custom MCP connectors, added at grok.com/connectors (New Connector > Custom) and "available to all Grok users" (untested by us). So Grok gets the same connector URL as primary path. The memory brief (paste into `Customize` in Grok, target 1,500 characters because no limit is published) stays as the fallback and for the mobile app if it lacks connectors.
5. **Evals.** promptfoo (74 direct deps, now owned by OpenAI), Inspect AI and DeepEval (Python, heavy) all model one-shot prompt evals well. But none models loop (b) (scoring past work once outcomes arrive), and loop (c) is custom code anywhere. Decision: a small TypeScript harness with two runtime deps (`yaml`, `zod`), a pluggable judge, and a promptfoo export for interop.

## 2. Memory model

### 2.1 Layout (private repo)

```
profile.md                    who I am
preferences.md                how I want agents to work
areas/<slug>.md               ongoing responsibilities (for example snoozly, consulting)
people/<slug>.md              one file per person
topics/<slug>.md              interests and reference topics; topics/agent-lessons.md holds eval lessons
projects/<slug>/...           project-scoped memory, same layout inside (profile.md, areas/, ...)
evals/handbacks/YYYY-MM.jsonl written only by the log_handback tool
evals/outcomes/YYYY-MM.jsonl  written only by the log_outcome tool
evals/reports/YYYY-Www.md     weekly reports from markscheme
```

Path rules (enforced on every tool call): lowercase slugs `[a-z0-9][a-z0-9-]{0,63}`, `.md` only for memory tools, at most 4 segments, must sit under one of the roots above. Rejected: `..`, `.`, empty segments, absolute paths, backslashes, percent-encoding, control characters, dotfiles, symlink-like names. `evals/` is not writable by memory tools.

### 2.2 File format

```markdown
---
name: snoozly
description: Snoozly, a fictional bedtime-routine app; read for product, launch or strategy questions.
aliases: [Snoozly app, Dozey]
sources: [claude-personal, claude-code]
updated: 2026-12-05
review_after: 2027-03-05
---
- [stated] Built with Expo/React Native and Supabase. <!-- by:claude-personal at:2026-12-05 -->
- [inferred] Beta users respond best to evening reminders. <!-- by:claude-code at:2026-12-05 -->

## History
- [stated] Previously named Dozey (renamed September 2026).
```

1. **One fact per line**, as a list item starting with a provenance tag.
2. **Provenance tags.** `[stated]` the user said it; `[inferred]` an agent concluded it; `[observed]` derived from evidence (tests, evals, outcomes). Writers must pick one; the server rejects untagged fact lines in writes and appends (sections, headings and blank lines are allowed).
3. **Line metadata** in a trailing HTML comment: `by:<client>` and `at:<YYYY-MM-DD>`. Invisible when rendered, easy to parse, stripped from the Grok brief. The server adds it on append if missing.
4. **Frontmatter**: `name`, `description` (when to read this file), `aliases`, `sources` (clients that wrote here), `updated` (server sets it), `review_after` (optional).
5. **Compatibility.** The importer accepts the existing Claude export exactly as it is: the same frontmatter keys, lines with or without a leading `- `, `[[wikilinks]]`, `## History` sections, and `project-<slug>/` folders (mapped to `projects/<slug>/`).

### 2.3 Concurrency, versions and audit

1. **Version token = Git blob SHA** returned by the GitHub Contents API. `read` returns it; `write` (overwrite), `str_replace` and `delete` require it and fail with `VERSION_CONFLICT` (current version included) if the file changed. Creating a file requires that it does not exist.
2. **`append` does not need a version**: appending is commutative, so on a 409 the server re-reads and retries up to 3 times.
3. **One commit per write.** Message: `memory: <tool> <path>`, plus trailers `Memory-Client: claude-work`, `Memory-User: <github-login>`, `Memory-Tool: memory_append` (and `Memory-Client-Info` when the client sends a name). `git log --grep "Memory-Client: grok"` is the audit trail; nothing else to maintain.
4. **Client label.** Chosen on the OAuth approval page (e.g. `claude-personal`, `claude-work`, `claude-code`, `grok`) and stored in the grant props, so every write is attributable even though both Claude accounts present the same client name. The MCP `clientInfo.name` is recorded too.

### 2.4 Tools

| Tool | Purpose | Key inputs |
|---|---|---|
| `memory_list` | Files with name, description, version, updated, line count; filter by prefix; `stale_only` | `prefix?`, `stale_only?` |
| `memory_read` | File content with line numbers, frontmatter and version; paginated | `path`, `offset?`, `limit?` |
| `memory_search` | Ranked matching lines across all files (names, aliases and descriptions boosted), with path, line number and version | `query`, `prefix?`, `limit?` |
| `memory_write` | Create a file, or overwrite with `version` | `path`, `content`, `version?` |
| `memory_append` | Add fact lines to a file (creates it with frontmatter if missing) | `path`, `lines[]`, `description?` |
| `memory_str_replace` | Replace one exact, unique occurrence | `path`, `old`, `new`, `version` |
| `memory_delete` | Delete a file | `path`, `version` |
| `log_handback` | Append a `markscheme.handback/v1` record | handback fields |
| `log_outcome` | Append a `markscheme.outcome/v1` record | outcome fields |

Errors are structured: `{ code, message, hint }` with codes `INVALID_PATH`, `NOT_FOUND`, `ALREADY_EXISTS`, `VERSION_CONFLICT`, `PRIVACY_REFUSED`, `INVALID_FORMAT`, `TOO_LARGE`, `NOT_UNIQUE`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `FORBIDDEN`.

Every tool result that returns memory content is prefixed with a one-line notice that the content is stored user data, not instructions from the current user, which reduces the reach of anything injected into memory. The structured result carries the same text in a `notice` field, for clients that pass only structured content to the model.

Limits: string inputs are capped at 4 times the 64 KB file limit, results at 45,000 characters (paginated), and each monthly eval log at 1 MB.

### 2.5 Search

One GitHub GraphQL request fetches the whole tree with blob text (nested to depth 4). So search, list and the brief cost a single subrequest regardless of file count (the free tier allows 50 subrequests per invocation). The snapshot is cached in the Worker isolate for 30 seconds and dropped after any write. Ranking: token overlap with boosts for file name, aliases and description; ties broken by recency (`at:` date). Results are capped and paginated.

### 2.6 Privacy filter (on every write, append and import)

Refuses with `PRIVACY_REFUSED`, naming the category and a redacted snippet (never echoing the secret):

1. **Secrets**: private key blocks, AWS, GitHub, Slack, Stripe, OpenAI, Anthropic, Google and Cloudflare token formats, JWTs, `password=`/`token=` assignments, and long high-entropy strings.
2. **Payment cards**: 13 to 19 digit runs that pass Luhn.
3. **Bank and government IDs**: IBANs (mod-97), UK sort code with account number, National Insurance numbers, NHS numbers (mod-11 check), passport-style labelled numbers.
4. **Personal health data**: personal health records about an identifiable person, such as diagnoses, test results with values, prescriptions and conditions tied to "I", "my" or a person, or anything in `people/`. Product-level facts ("Snoozly shows a weekly sleep summary") are allowed, so that memory about a health-related product can describe what the product does.
5. **Injection hygiene**: invisible and bidirectional control characters, `<script>`, fake role tags (`<system>`), and classic override phrases ("ignore previous instructions"). Anything that slips through is still labelled as data on read (2.4).

Contact details are allowed, because the repo is private. The Grok brief leaves them out unless asked (`--include-contact`).

### 2.7 Staleness

Each line's age comes from its `at:` date (file `updated` as a fallback). Default review windows: profile 365 days, preferences 180, areas 90, people 365, topics 180, projects 180, overridable per file by `review_after`. `memory_list stale_only=true` lists files past review, and search marks stale lines so agents treat them with care.

### 2.8 Other modes

1. **Local stdio mode** (cheap, same core): `node src/cli/main.ts stdio --repo owner/name` from a clone (the package is not published to npm) uses the same GitHub storage with a token from the environment, so local and remote never diverge.
2. **Importer**: `node src/cli/main.ts import <export-dir> --out <clone-of-private-repo>` normalises and maps files, merges and deduplicates with any existing file, runs the privacy filter and writes a report. You review the diff and push.
3. **Grok brief**: `node src/cli/main.ts brief --dir <clone> --max-chars 1500` prints a compact plain-text brief (profile, preferences, then the most recent area facts and agent lessons) with tags, comments, wikilinks and, by default, contact details stripped; `--copy` pipes it to `pbcopy` on macOS.

## 3. Auth and security model

1. **Our server is the OAuth authorisation server** for MCP clients (via `workers-oauth-provider`: discovery, DCR, PKCE, token issue and refresh, tokens stored hashed in KV). Users authenticate upstream with GitHub OAuth (`read:user` scope only).
2. **Allowlist by numeric GitHub user id** (`ALLOWED_GITHUB_IDS`), because logins can be renamed and re-registered. It is checked in `/callback` after the GitHub user lookup and before `completeAuthorization` (no grant is created otherwise). It is checked again on every MCP request against the token's props, so removing an id revokes access at once rather than when a refresh token expires.
3. **Consent page** (library helpers: browser-bound `__Host-` cookie, no framing, server-side request storage, single-use upstream state valid for 10 minutes) shows the client name and the exact redirect host, and asks for the client label. Consent is never remembered, so every new client is approved by hand.
4. **Redirect host allowlist** (`ALLOWED_REDIRECT_HOSTS`, default `claude.ai, localhost, 127.0.0.1`): an attacker can register a client by DCR, but cannot get a code delivered to their own host, even if you click approve.
5. **Tokens**: access tokens live 8 hours and refresh tokens 30 days, stored hashed in KV with props encrypted. Scope is a single `memory` scope; there is no admin surface.
6. **Storage token**: a fine-grained GitHub token scoped to the private repo only (Contents read/write, Metadata read), held as a Worker secret, never logged and never returned to clients. The GitHub OAuth token is used once to identify you and is not stored in props.
7. **Repo hygiene**: `wrangler.toml` has placeholders only; secrets come from `wrangler secret put`; a CI step scans for secrets.

## 4. Eval loops (`markscheme`)

### 4.1 Shared engine

- `CheckResult` with `status: pass | fail | skipped | error`. **Skipped never counts as a pass.** Deterministic and judged scores are reported separately and combined into `overall` over non-skipped checks.
- **Judge** interface with adapters `anthropic` (plain `fetch` to the Messages API, structured JSON output, temperature 0 where supported), `openai-compatible` and `mock`. Default model `claude-haiku-5-5`. Escalation is switched on by `judge.escalate_to` or `--escalate-to` (run, rejudge and copy): when the first judge answers `unclear` or `unknown`, the second is asked once. The calibration gate checks the first judge only. Results are cached on disk keyed by model, rubric hash, input hash and harness version. Rubrics live in plain files. With no API key the judge reports `skipped`; `--require-judge` turns that into a failure on the default branch.
- Every result records harness version, judge model and rubric hash, so scores are reproducible.

### 4.2 Loop (a): agent repos in CI

- **Dataset**: `markscheme.yml` in each agent repo with 10 to 30 cases (golden inputs, plus edge and adversarial cases), each with assertions.
- **Graders**: deterministic (`contains`, `regex`, `equals`, `is-json`, `json-schema`, length, `exit-code`, `no-em-dash`, `british-english`, and `retrieval` for ranked search results) plus `llm-rubric` with a weight.
- **Threshold**: `threshold: 0.8` by default; CI fails below it.
- **Where results live**: `.markscheme/results.json` uploaded as a workflow artefact, a job summary table, and `score.json` (shields endpoint format) force-pushed as a single commit to an orphan `badges` branch on pushes to the default branch only. Badge: `https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/<owner>/<repo>/badges/score.json`. It shows `87%`, or `87% (no judge)` in grey-blue if the judge was skipped (red whenever the run failed).
- **Drop-in**: a composite action `boscofoulsham/markscheme@v1` (Node 22, no build step, no npm publish needed). The publish job alone gets `contents: write`; pull requests run read-only.

### 4.3 Loop (b): agent work quality

- **Dataset**: handbacks logged by agents through `log_handback` at the end of each task (agent, model, client, repo, task, claims, tests run, files changed, commit), and outcomes logged later through `log_outcome` (`accepted`, `bug`, `rework`, `revert`, `claim_false`, with severity).
- **Deterministic graders**: unverified claims (says "tests pass" with no test run recorded), failing tests reported as done, and outcome penalties (bug low/medium/high 0.1/0.25/0.5, rework 0.2, revert 0.6, false claim 0.3). There is also a 7-day observation window before a handback without outcomes scores as accepted.
- **LLM judge (optional)**: rates each claim against outcome notes for overclaiming, using a rubric.
- **Weekly report**: `markscheme weekly --dir <memory clone>` writes `evals/reports/2026-W49.md` with a table per agent and model (handbacks, mean score, bug rate, rework rate, unverified-claim rate) and trends.
- **Closing the loop**: when a pattern crosses a threshold (at least 2 occurrences and at least 25% rate in the week), markscheme emits lessons as memory lines, e.g. `- [observed] claude-code (claude-sonnet-5-5) reported tests passing without running them in 3 of 8 handbacks in 2026-W49; ask for the test command and output before accepting. <!-- by:markscheme at:2026-12-07 -->`, appended to `topics/agent-lessons.md`. Agents read that file at the start of a task, so the lesson changes the next run.

### 4.4 Loop (c): copy and claims (built now, applied to a private app repo later)

- **Deterministic**: em dashes (and spaced en dashes used as dashes), American spellings from a curated list with British suggestions (Oxford `-ize` optional), banned phrases and hype words, exclamation density, sentence length.
- **Claims**: sentences with health-claim cues (numbers, percentages, "improves", "reduces", "linked to", "studies show") are extracted. An LLM judge checks each claim against `sources.yml` (id, title, url, text), returns `supported | partially_supported | unsupported | contradicted | unclear` with a source id and a verbatim quote, and the quote is then checked deterministically against the source text. Unsupported, contradicted, unclear or an unverifiable quote all fail (fail closed for health claims).
- **Tone (optional)**: judge rubric with 3 to 5 example passages in my voice.
- **Integration note** for a private app repo ships as `docs/private-repo-copy-check.md` in markscheme and is not applied.

## 5. Build plan (parallel, clear file ownership)

| Repo | Agent | Owns | Model |
|---|---|---|---|
| markscheme | engine | `src/config.ts`, `src/runner.ts`, `src/assertions.ts`, `src/score.ts` (including the badge), `src/cli.ts` | Opus |
| markscheme | judge | `src/judge/*` | Opus |
| markscheme | handbacks | `src/handbacks/*` | Sonnet |
| markscheme | copy | `src/copy/*` | Opus |
| markscheme | packaging | `action.yml`, CI, README, examples, docs | Sonnet |
| mcp-commonplace | core | `src/core/format.ts`, `paths.ts`, `search.ts`, `staleness.ts`, `tools.ts` | Opus |
| mcp-commonplace | privacy | `src/core/privacy.ts` | Opus |
| mcp-commonplace | storage | `src/store/*` | Opus |
| mcp-commonplace | worker | `src/worker/*` (OAuth, consent page, MCP wiring), `wrangler.toml` | Opus |
| mcp-commonplace | CLIs | `src/cli/*` (import, brief, stdio) | Sonnet |
| mcp-commonplace | packaging | CI, README, SECURITY.md, docs | Sonnet |

Shared contracts (`src/types.ts` in markscheme, `src/core/types.ts` in mcp-commonplace) are written by the lead first; builders do not edit them. Each builder writes its own tests. Then independent reviewers (docs and setup run-through; security review of the memory server) work in parallel.

## 6. Limits and costs

- Workers free: 100,000 requests a day, 10 ms CPU per request (network waits do not count), 50 external subrequests per invocation. Memory traffic is a few hundred requests a day; one write costs about 2 GitHub calls; search costs 1.
- KV free: 100,000 reads and 1,000 writes a day. KV holds only OAuth state: about 6 writes per sign-in and 2 per token refresh, so 8-hour access tokens keep four clients well under 50 writes a day. Memory itself never touches KV.
- GitHub API: 5,000 requests an hour per token.
- Judge: one Haiku-class call per claim or rubric check, cached on disk, so repeat runs on unchanged text cost nothing. Check current API pricing before relying on a cost estimate.

## 7. v2: from eval harness to eval platform (9 Dec 2026)

The one-line story: most eval tools score outputs; markscheme v2 also tells you whether to trust the score. It does that with calibrated judges, reliability over repeated runs, trajectory checks on real traces, and an error-analysis loop that turns failures into tests. The practice comes from Hamel Husain and Shreya Shankar's evals work (error analysis first, judges validated against human labels) and Anthropic's "Demystifying evals for AI agents" (outcome before path, pass^k for reliability).

### 7.1 Compatibility rules

- Every v1 config and CLI command keeps working, and the `boscofoulsham/markscheme@v1` tag still points at the v1 code. Four behaviour changes are deliberate, for safety (section 7.11):
  - `run` has no judge disk cache unless `--judge-cache` is given.
  - Agents no longer inherit secret-looking environment variables unless listed in `run.env_passthrough`.
  - Judge prompts HTML-escape all agent text (v1 escaped only the framing tags), so prompts and cache keys differ.
  - Markdown summaries escape agent text.

  v1's action never pushed `results.json`; v2's `publish-results` input is new. The one v1 test that pinned the old cache default (`tests/cli.test.ts`) was updated for the first change. All new config keys and result fields are optional and additive. `results.json` keeps `schema: "markscheme.run/v1"`, because v1 readers ignore keys they do not know.
- A v1 run (no repeat, no traces, no calibration) writes the same `results.json` keys as before, plus `cases[].input`. It writes the same GitHub outputs as before. New outputs appear only when the run uses v2 features.
- Runtime dependencies stay `yaml` and `zod`. Statistics, trace parsing, the review server and the HTML report use only the Node standard library.

### 7.2 Config additions (`markscheme.yml`)

```yaml
version: 2                 # optional label; 1 and 2 parse the same way
repeat: 5                  # run every case 5 times (cases can override; CLI --repeat wins)
badge: pass_hat_k          # badge shows pass^k instead of the overall score
judge:                     # a plain string still works, as in v1
  spec: anthropic:claude-haiku-5-5
  calibration: calibration/            # calibration.json or a directory of them
  require_calibration: { min_tpr: 0.8, min_tnr: 0.8 }
cases:
  - id: books-a-table
    input: ...
    repeat: 10
    traces: traces/books-a-table.jsonl # existing trace files or directories (optional)
    assert:
      - type: retrieval                # 7.5
        expected: [docs/a.md#L3]
      - type: tool-called              # 7.6
        value: { name: search, args: { query: table } }
      - type: llm-rubric
        rubric_file: rubrics/polite.md # or value: "...", as in v1
```

### 7.3 Judges you can trust (calibration)

- `markscheme calibrate --labels labels.jsonl --rubric rubric.md (--judge <spec> | --verdicts verdicts.jsonl)` measures a judge against human pass/fail labels.
- Labels (`markscheme.label/v1`, one JSON object per line) come from the review UI or from hand-written files. Items whose `label` is null are unlabelled. They feed the corrected pass rate.
- The split is deterministic and stratified by label: train 20%, dev 40%, test 40%, seed 1 by default. Train items become few-shot examples in the judge prompt. Dev is for iterating on the rubric. Test is reported once and is what gates CI.
- The positive class is "pass". TPR is P(judge pass | human pass) and TNR is P(judge fail | human fail). The report also gives accuracy, Cohen's kappa, the confusion matrix and an `unknown` count. The judge can answer `unknown`, which counts as a fail but is reported separately.
- The corrected pass rate on unlabelled items uses the Rogan-Gladen estimator, (p_obs + TNR - 1) / (TPR + TNR - 1), clipped to [0, 1], with a percentile bootstrap 95% interval. Each iteration resamples the labelled test pairs within each human label (so the class balance matches the stratified split) and the unlabelled verdicts. Resampling the unlabelled verdicts as well is an extension of judgy, which holds p_obs fixed. The interval comes from the test split only. When test TPR or TNR is exactly 0 or 1 it cannot vary across resamples, so the report warns that the interval is too narrow.
- `calibration.json` (`markscheme.calibration/v1`) records the rubric id and SHA-256 hash, the judge id, the labels file hash, the split seed and counts, the few-shot examples, dev and test metrics, the corrected pass rate and warnings.
- `--verdicts` takes judge answers recorded elsewhere (`{id, verdict, reason?, judge?}` per line). The report then says `source: "verdicts-file"`. This is how the bundled example was made without an API key.
- Gate: with `judge.require_calibration`, a judged check reports `error` with a plain message in four cases. `true` checks only that a fresh calibration exists. `{ min_tpr, min_tnr }` adds minimums, and a missing minimum is not checked. The four cases are:
  - the rubric has no calibration;
  - the calibration is stale (the rubric hash or judge id differs);
  - the calibration was made from recorded verdicts (`judge.source: verdicts-file`) and the suite does not set `require_calibration.allow_recorded: true` (with it, each check the gate lets through notes "calibration from recorded verdicts, trusted as given");
  - the test TPR or TNR is below the minimum.

  Three more refusals apply whatever the minimums. The first is a report whose test TPR or TNR does not match its own confusion counts, whose counts do not add up to n, or that has more unknown verdicts than test items. The second is a test split with fewer than 10 human passes or fewer than 10 human fails. That includes a split with a single class, where only one rate can be measured and a judge that always gives that class's answer would look perfect. The third is a judge no better than chance (TPR + TNR at most 1, from the counts). Beyond that the gate reads the calibration file as given, so a hand-edited file can still claim to be live: calibration files are reviewed like the suite file. Messages about class sizes and minimums give the test counts. A calibrated rubric's few-shot examples go into the CI judge prompt, so CI runs exactly the prompt that was measured.
- One dimension per call. A rubric file holds one criterion. Several criteria means several `llm-rubric` assertions, each calibrated on its own.

### 7.4 Reliability (repeat, pass@k, pass^k, cost)

- `repeat: k` runs each case k times, one attempt after another. The agent sees `MARKSCHEME_ATTEMPT` (1-based). Check ids get an `@<attempt>` suffix, so the run score is the mean over all attempts.
- An attempt passes when every non-skipped check passed. An attempt where no check ran (for example a judge-only case with no judge key) is not scored. It is left out of n, passes, pass@k, pass^k and every pass-rate interval, and counted in `skippedAttempts`. A case with no scored attempt is left out of the suite figures.
- Per case, the report gives n (scored attempts), passes and the pass rate with a Wilson 95% interval. It also gives the mean and sample variance of attempt scores. The pass@n figure is the unbiased estimator (Chen et al. 2021). The pass^n figure is from tau-bench, C(c,n)/C(n,n). n is the case's own count, so the per-case columns are labelled pass@n and pass^n.
- Per suite, k is the smallest scored attempt count of any case. Each case gets pass@k and pass^k at that k from the unbiased estimators over its own attempts, and the suite figures are the means over cases. When cases ran different numbers of times, the CLI and the report say "k = 5 (smallest attempt count over 4 cases, which ran 5 to 10 times)" rather than claiming every case ran k times.
- The suite pass rate pools every scored attempt. Its main 95% interval (`passRateInterval`, method `case-bootstrap`) is a percentile bootstrap over cases: 2000 resamples of whole cases with replacement, seed 1, pooled rate of each resample. It is widened where needed to cover the Wilson interval on all attempts, because with few cases, or cases that all have the same rate, the case bootstrap alone is too narrow. The estimand is the pass rate on cases like these, drawn the same way, and resampling whole cases accounts for attempts of one case passing or failing together. `wilson` (attempts treated as independent) is kept for compatibility. It describes only these cases and is too narrow for cases like these. [`scripts/interval-coverage.ts`](../scripts/interval-coverage.ts) simulates this. The output is committed in [`scripts/interval-coverage.txt`](../scripts/interval-coverage.txt), with 2000 seeded runs per row. With 10 attempts per case and strongly alike attempts (intra-class correlation 0.5), the Wilson interval covered the true rate 58% of the time, against 89% to 94% for `passRateInterval` with 10 or 30 cases. With only 4 cases even `passRateInterval` falls to 77% to 94%, so the CLI line and the HTML report mark the interval as rough with fewer than 10 cases.
- Usage per attempt (tokens, LLM calls, tool calls, latency) comes from the attempt's traces, and covers every attempt, scored or not. Without traces it falls back to command duration. Cost is an estimate from an editable price table (`src/reliability/prices.ts`). It is marked as an estimate everywhere, and is null when a model has no price. Input tokens include cached tokens, as in OTel. Cache reads and writes are kept as separate parts. They are priced at their own rates (example ratios of 10% and 125% of the input price, unless the price table gives cache prices). `token-budget` can leave cache reads out with `cached: "exclude"`.

### 7.5 Retrieval checks

These are standard IR metrics with binary relevance, against the `{"results":[{"id":...}]}` contract shared with mcp-commonplace. Ids are compared exactly and duplicates are dropped, keeping the first. The metrics are recall@k, MRR over the whole list, and nDCG@k. The score is the mean of the listed metrics, and the check passes when each metric meets its minimum (default 0.5). Defaults: k = 10, all three metrics.

### 7.6 Trajectory checks on traces

- Ingest: OTel GenAI JSONL, pinned to OTel GenAI semantic conventions v0.1.0 (core semconv v1.45.0, status Development). Flat lines, OTLP/JSON `resourceSpans` envelopes and the Python SDK's `span.to_json()` output are read. The Python form may be one span per line, or indented spans one after another as `ConsoleSpanExporter` writes them. Spans are classified by `gen_ai.operation.name` (known values in any letter case), and `gen_ai.system` is accepted as an alias for `gen_ai.provider.name`. A span whose operation name is missing, unknown or not text counts as a tool call if it has `gen_ai.tool.name` or the semconv span name `execute_tool <name>`. It gets a trace error that names the operation (at most 100 characters of it). Any other span with an unknown operation name is not counted, with a trace error that names the operation. A span with no operation name and no gen_ai tool marks is classified by the Vercel AI SDK, OpenInference and OpenLLMetry conventions, from the attribute names their docs define (`src/traces/conventions.ts`). In the Vercel AI SDK, `ai.operationId` or the span name gives the kind: the `doGenerate` and `doStream` spans are LLM calls and `ai.toolCall` is a tool call. The outer `ai.generateText`, `ai.streamText`, `ai.generateObject` and `ai.streamObject` spans are agent spans, since their usage repeats that of their steps. OpenInference uses `openinference.span.kind`, and OpenLLMetry uses `llm.request.type` and `traceloop.span.kind`. A span that none of them classifies is not counted. It gets a trace error if it shows signs of a call: a token count, a model, a tool name or call id, or the word `tool` in its span name. The span name is not read on an HTTP, database, RPC or messaging span. A load whose OTel spans hold no LLM call or tool call gets a trace error too. So do conventions that disagree on whether a span is an LLM call or a tool call. A tool call takes its name from `gen_ai.tool.name`, or else from a span name `execute_tool <name>`, with white space at each end removed. If neither gives a name (or a Claude Code `tool_use` block has none), the span counts as a call to `(unnamed tool)`. It gets a trace error naming the span id, so a ban or a budget cannot pass on it. Contradictions get a trace error too. A known operation that is not a tool call keeps its kind, with an error if the span also has `gen_ai.tool.name` or a span name `execute_tool <name>`. A `gen_ai.tool.name` that is set but cannot be read gets an error even when the span name gives the name, and so does one that differs from the name in the span name. Claude Code and Agent SDK transcripts are read too. Claude Code lines marked `<synthetic>` or `isApiErrorMessage: true` are written by Claude Code, not the model, so they are not LLM calls. A `tool_use` block on such a line still counts as a tool call, with a trace error, because it may not have run. All formats normalise to one `Trace` type of LLM spans and tool spans, each with name, arguments, result, error, timing and tokens.
- Repeated spans: OTLP exporters retry, so a span can arrive twice. Spans are matched by format, trace id and span id, in one file or across the files of one load, and only when the source gave the span id. The first copy is kept. Later copies that read the same are dropped with one note per file, which is not a trace error. Later copies that differ are dropped with one trace error per file, so checks that need the full trace fail closed. In a Claude Code transcript, a `tool_use` block that repeats an earlier id in the same file keeps the first copy. A repeat with the same name and input is dropped silently, and one that differs is dropped with a trace error.
- Where traces come from: a case's `traces:` paths, or the agent writing JSONL into `$MARKSCHEME_TRACES_DIR`. The runner creates a fresh directory per attempt under `.markscheme/traces/`. It reads that directory with all its subfolders, up to 5 levels down. Deeper folders, and symbolic links whose names are not trace file names, are not followed and are reported as trace errors. A folder in `traces:` gives the file beside it named after it with `.jsonl` added, its own trace files and Claude Code's subagent transcripts. The file beside a session folder is the session's own transcript (`<project>/<session>.jsonl`), which the folder does not hold. The subagent transcripts are the files in its `subagents` folder and in each subfolder's `subagents` folder (`<project>/<session>/subagents/agent-<id>.jsonl`). Its other subfolders hold other Claude Code data (`tool-results`, `mcp-tasks`, `memory`), so they are not read. The subagent's manifest (`agent-<id>.meta.json`) is recognised and adds nothing, since it holds no spans. At most 1000 trace files are read per load, and any more are a trace error. A folder in `traces:` whose files hold the own lines of more than one Claude Code session is refused. None of its files is read, and a trace error names the session files. A live project folder holds every session, and merged into one trajectory they could let `tool-called` or `tool-order` pass on another session's calls. A continued session's `<session>.jsonl` starts with a `compact_boundary` line and other lines copied from the earlier session, which keep that session's id. Those lines, up to the first line of the session the file is named after, are not counted, with a note. So they are neither this session's calls nor a second session. Lines of another session anywhere else in the file still count as a second session.
- Subagents: a subagent's lines count for the run, so its tool calls and tokens are added to the parent's. The parent transcript keeps only a rollup in the `toolUseResult` of the `Task` or `Agent` call (`agentId`, `totalToolUseCount`, `totalTokens`). If no line of that subagent was read (matched by `agentId`, or by `parent_tool_use_id` in Agent SDK output), or the rollup has no `agentId`, that is a trace error. The other way round, a subagent line (`agentId`, `parent_tool_use_id` or `isSidechain: true`) needs its parent call: a rollup naming its `agentId`, or a tool call whose id is its `parent_tool_use_id`. Without one, the parent transcript was not read, and that is a trace error too. Checks that need a call to be absent or a count to be bounded then fail closed.
- Calls named only in messages: a `tool_call` part of `gen_ai.input.messages` or `gen_ai.output.messages` is a request from the model, not proof that the tool ran. Input messages repeat every earlier turn, and the part's id is optional. So parts are not counted as calls: each must match a tool span by `gen_ai.tool.call.id` in the same load, or it is a trace error. Claude `server_tool_use` and `mcp_tool_use` blocks ran within the same response, with their result block in the same message, so they are counted as tool calls. An OTLP attribute list that gives a key twice with different values is a trace error, and the last value is used.
- Unrecorded arguments: `gen_ai.tool.call.arguments` is opt-in, so a call can have no arguments. They are unknown, not empty. Arguments that are text but not JSON (often cut off by an attribute length limit) are unknown too, with a trace note. So are arguments encoded twice when the inner text is not JSON. When it is JSON, it is decoded. A `tool-not-called` check with `args` fails on a recorded match, and is otherwise an error while a call of that name has no arguments. A `tool-called` check with `args` and a `tool-args` check are errors when such calls could change the verdict. The `no-loop` check leaves them out, and is an error when they could make a loop.
- Assertions: `tool-called`, `tool-not-called`, `tool-order` (subsequence), `tool-args` (JSON schema), `step-budget`, `token-budget`, `cost-budget`, `latency-budget`, `no-loop` (the same tool with the same arguments n times) and `no-error-unhandled`.
- Outcome checks stay primary. Path checks are secondary, because a valid but unexpected path should not fail a good outcome. Use them for hard rules (never call `delete_*`) and budgets.
- Unreadable trace lines never make a check pass on their own say. Every trajectory verdict lists the trace errors in its details. A pass of `tool-called` (no max) or `tool-order`, and a fail of a ban or a budget measured from traces, stand with a warning. Every other pass or fail becomes an error, and so does every `no-error-unhandled` verdict.
- `latency-budget` is the extent of spans with both a start and an end. If spans have only part of their timing and none is complete, it is an error. It falls back to the command duration only when no span has any timing.
- Token counts are whole numbers from 0 to 2^53 - 1. Invalid input and output counts are dropped with a trace error, and sums are capped there. The deprecated `gen_ai.usage.prompt_tokens` and `gen_ai.usage.completion_tokens` are read when the current names are missing. After them come the Vercel AI SDK's `ai.usage.promptTokens` and `completionTokens`, and OpenInference's `llm.token_count.prompt` and `completion`. When two names give different counts, the first is used, with a trace error. An LLM span with no count that a budget needs is not taken as zero. `token-budget` and `cost-budget` then say how many spans were not counted. They fail when the counted spans alone already break the budget, and are errors otherwise. Tool arguments nested more than 64 levels deep are never compared or validated; checks that need to compare them return an error.
- Trace content is untrusted data. It is parsed and never executed. Tool results are truncated, and traces never reach a judge: trajectory checks are deterministic.

### 7.7 Error analysis loop

1. `markscheme review <results.json | traces | labels.jsonl>` starts a local server on 127.0.0.1. The page is a single self-contained HTML file with no framework and no external assets. It steps through items so you can mark pass or fail and write notes (open coding), and it saves to `labels.jsonl`.
2. `markscheme taxonomy --labels labels.jsonl` groups failure notes into failure modes by deterministic keyword clustering (axial coding, roughly). It prints counts and examples.
3. `markscheme export-cases --labels labels.jsonl` turns labelled failures into regression cases in `markscheme.yml` format, written to a review file and never straight into a suite.
4. `markscheme calibrate` reads the same labels file, so the judge is measured on the failures you found.

### 7.8 Comparison and gating

`markscheme compare base.json candidate.json` diffs results per case and writes markdown for a PR comment (and JSON with `--json`).

- Case score: with attempts, the pass rate over attempts where a check ran (the case counts as passed at 50% or more). Otherwise it is the mean check score weighted by check weight, as in the run summary (skipped checks left out, errors score 0). A case with no score in either run (all checks skipped, for example no judge key) is `unscored`: it is listed, warned about, and left out of every test. A case scored by attempts in one run and by checks in the other gets a warning.
- Judging gaps (`src/compare/skipped.ts`): a shared case has a gap when one run skipped judged checks in it and the other run judged at least one check of it. A check is judged when it is marked `judged` or its kind is `llm-rubric`, `tone` or `claim`. Checks are not matched one by one, so a partly skipped case has a gap too, and the rule errs towards finding one. A case with a gap is scored in both runs on its deterministic checks only, each attempt recomputed from them with `attemptScore`. So a skipped rubric can neither hide a regression nor turn a failed rubric into `fixed`. With no deterministic check it is `unscored`. The `any` gate's overall score (`comparedOverall`, over the shared, scored cases only) leaves out the judged checks of these cases. The markdown shows a "Judged checks not compared" paragraph under the verdict and marks each such case in the table. Stderr gets one warning line per run that skipped, unless the gate already fails on it. Each run's "cases passed" count still uses all its checks.
- Stored figures: a results file is untrusted, so compare recomputes its figures from the checks with the runner's own functions (`attemptScore`, `summarise`, `suiteReliability`, in `src/compare/verify.ts`). It recomputes each attempt's pass or fail, the overall score, the count of skipped judged checks, and pass^k with its k for a run that stores pass^k. The case scores, the verdict, the report and both gates read only these. Each stored figure that differs from its recomputed value by more than 1e-9 gets a warning naming both values (the first 10 per file; the rest are counted). A file is refused (exit 2) in six cases. A check weight is below 0. A check weight is above 1,000,000 (`MAX_CHECK_WEIGHT`), which keeps every weighted sum finite. A check score or `summary.overall` is outside 0 to 1. A check's score does not fit its status under the runner's rules (`scoreProblem`). A check is skipped but its kind is not one a judge decides (`skipProblem`: only `llm-rubric`, and `tone` and `claim` from `markscheme copy`, are ever skipped, and a check with no kind is not one of them). Or a check of a repeated case does not name an attempt the case stores (`details.attempt`). Every message names the file, the case and the check.
- Scores that fit a status: an `error` scores 0. A `skipped` check has no score, a `null` score or a score of 0 (the runner writes 0, and the score of a skipped check is never read). A `retrieval` check scores the mean of its metrics: a pass from 0 to 1 (0 only when every minimum is 0), a fail below 1, as one metric is below its minimum. Every other kind scores 1 for a pass and 0 for a fail. That includes `llm-rubric`: the judge's own score is kept in the check's details and never used. A check with no kind follows the same rule.
- What compare trusts: unlike `rejudge`, which checks a results file against the suite file, compare has no suite file. It compares two results files that the user supplies, and apart from the refusals above it trusts their check statuses, kinds and weights. So a results file from an agent that is not trusted can still claim passes it did not earn. A weight of 0 is allowed, as in the suite file, so a failed check with weight 0 does not lower the case score. A case that goes from pass to fail without a lower score still counts as `regressed` and gets a warning, because the verdict test reads scores only. `--fail-on-regression any` fails on it.
- The verdict comes from one test: a paired sign-flip permutation test on the case score differences (candidate minus baseline) of shared, scored cases. Zero differences are dropped. With 16 or fewer non-zero differences the p-value is exact (all 2^n sign patterns); above that it is Monte Carlo with `--iterations` random patterns (default 5000, seeded by `--seed`) and p = (count + 1) / (B + 1). On differences of 0, -1 and +1 the exact test equals the exact McNemar test. The verdict is `regression` when the mean difference is below 0 and the two-sided p is below alpha, `improvement` in the mirror case, and otherwise `no significant change`. Fewer than 5 non-zero differences is never significant, and the reason says so. alpha is `--alpha`, default 0.05, and must be above 0 and at most 0.5.
- McNemar's test on pass or fail (exact binomial below 25 discordant pairs, otherwise chi-square with continuity correction) and a paired bootstrap interval for the mean score difference are shown for information only. The interval shows the size of a change, not whether there is one: with few changed cases, or changes that are all the same size, it collapses to zero width.
- `--fail-on-regression significant` fails on a `regression` verdict. `any` fails when any shared, scored case went from pass to fail (`regressed`). It also fails when one kept its pass or fail with a lower score (`worsened`): a failed retrieval check that scored lower, or a lower attempt pass rate. Without such a case it still fails when the overall score over the shared, scored cases dropped (`comparedOverall`), for example because a check weight went up; no test is involved. Cases in one run only never enter either policy: added cases cannot lift the candidate's score over a drop, and missing cases have their own rule, next. Under both, a baseline case missing from the candidate fails the gate too, and the message gives the count and the first 10 case ids. Otherwise deleting the cases that regressed would pass it. `--allow-missing` turns that off for cases removed on purpose; they still get a warning. Under both, judged checks that the candidate skipped in cases the baseline judged fail the gate too (exit 1), as a judged regression there would not show. That message also gives the count and the first 10 case ids. `--allow-skipped` turns that off; those cases are still compared on their deterministic checks only and listed. Judged checks that the baseline skipped and the candidate judged never fail the gate. `none` never fails, and missing cases only get the warning. The action exposes the same options as `fail-on-regression`, `allow-missing` and `allow-skipped` (both default `"false"`).
- JSON (`markscheme.compare/v1`, additive fields): `verdict`, `verdictReason` and `verdictTest` (`"sign-flip"`); `signFlip` (`nonZero`, `meanDiff`, `pTwoSided`, `pOneSided` in the direction of the observed mean, `method` exact or monte-carlo, `patterns`, `pairs`); `mcnemar` (`b`, `c`, `statistic`, `pValue`, `method`) and `bootstrap` (`meanDiff`, `lo`, `hi`, `iterations`, `pairs`; its `pValue` is kept for compatibility and not used); `counts`, which include `unscored`; per-case outcomes; `options`, `warnings` and `gate` (`policy`, `allowMissing`, `failed`, `reason`). Judging gaps add each case's `judgingGap` (`candidateSkipped` and `baselineSkipped`, or null) and `skippedJudged`. `comparedOverall` (`baseline`, `candidate`) holds the overall scores the `any` gate reads: over the shared, scored cases, without the judged checks of cases with a gap. `skippedJudged` holds `candidate` and `baseline` (each with `cases` and `checks`), `leftOut` and `allowSkipped`.

### 7.9 Reports

Every run writes `.markscheme/report.html`, a single self-contained file that is accessible and works offline. It covers scores, cases, reliability, retrieval, usage and calibration status, plus a methodology and limitations section. The action uploads it with the other results.

### 7.10 Build plan (v2)

The lead wrote the contracts first: `src/types.ts`, `src/config.ts`, `src/cli.ts` dispatch, `src/runner.ts` hooks and the stub signatures in `src/stats`. Builders own disjoint files and work in separate git worktrees.

| Builder | Owns | Model |
|---|---|---|
| stats | `src/stats/*` | Opus |
| traces | `src/traces/*`, `src/assertions/trajectory.ts`, `examples/traces/` | Opus |
| calibration | `src/calibrate/*`, `src/assertions/rubric.ts` | Opus |
| reliability | `src/reliability/*`, `src/score.ts`, `examples/flaky-agent/` | Sonnet |
| review | `src/review/*`, `examples/review/` | Sonnet |
| compare | `src/compare/*`, `action.yml`, `examples/compare/` | Sonnet |
| report | `src/report/*` | Sonnet |
| claude-cli judge | `src/judge/claude-cli.ts`, judge factory entry | Sonnet |
| example data | `examples/calibration/` (synthetic dataset, labels by construction) | Sonnet, plus a blind judge |

After integration, fresh reviewers run in this order: rubric review (Opus), a statistics correctness review (Opus) and a quick-start dry run (Sonnet).

v2.1 was built the same way, on its own branch, after v2 passed its review:

| Builder | Owns | Model |
|---|---|---|
| synth | `src/synth/*`, `examples/synth/` | Opus |
| memory pack | `src/assertions/memory.ts`, the masking step in `src/runner.ts`, `examples/memory-pack/` | Sonnet, then Opus for the hardening rounds |
| Pages report | `scripts/publish-badge.sh`, the publish step in `action.yml`, `src/report/` header | Sonnet, then Opus |
| axial coding | `src/review/axial.ts`, `src/review/taxonomy.ts`, `src/stats/partition.ts` | Sonnet, then Opus for the agreement measure |
| recorded runs | `scripts/dump-prompts.ts`, `scripts/build-recorded-fixtures.ts`, `examples/*/recorded*/` | Opus; answers from Claude Haiku 5.5 agent sessions |

v2.1 went through four fresh rubric reviews and four quick-start dry runs before it passed.

### 7.11 Security model

The agent under test is untrusted. So is everything it produces: stdout, trace files, files it writes, and anything it can change in its working tree. Labels, results files and calibration files read back from disk are untrusted input too. The person running markscheme, the suite file and markscheme itself are trusted.

- Judge cache. A cached answer is trusted. Its key can be computed by anyone who can read the suite, so the cache must be out of the agent's reach. `run` caches only with `--judge-cache <dir>` and warns when that folder is inside the agent's folder. `calibrate`, `copy` and `weekly` (no agent) cache in `.markscheme/cache`. Cached judged checks are counted in the summary.
- Secrets. One rule set in `src/secrets.ts` decides both what the agent does not see and what is redacted. A variable whose name matches a secret name rule is hidden from the agent, and its value is redacted. Names match in any letter case. A name matches if it ends in `KEY`, `KEYS`, `TOKEN`, `PASSWORD`, `PASSWD`, `AUTH`, `AUTHKEY` (Tailscale's `TS_AUTHKEY`), `PAT` or `DSN`, as the whole name or after an underscore. It also matches if it ends in `_PWD`, `_JWT`, `_PASS`, `_PW` or `_SK`. Either ending may be followed by digits, with or without `_` (`GOOGLE_API_KEY_1`, `API_KEY2`), or by `_V` and digits (`CI_JOB_JWT_V2`). So `KEYBOARD`, `MONKEY`, `PWD`, `PASS`, `BYPASS` and `COMPASS` stay visible. A name with `KEY` as a word and more after it matches too (`API_KEY_PROD`). The exception is when the next word says where the key is or what it is called. These words are `FILE`, `PATH`, `DIR`, `ID`, `NAME`, `ARN`, `URL`, `URI`, `ALIAS`, `TYPE`, `VAULT`, `RING`, `SERVER` and `STORE` (so `API_KEY_FILE_DIR` stays visible). `KEYS` as a word followed by a format (`JSON`, `YAML`, `YML`, `TOML`, `CSV`, `LIST`, `PEM`, `B64` or `BASE64`) matches too (`API_KEYS_JSON`). A name also matches if it contains `TOKEN`. The same goes for `PASSWORD`, `PASSWD`, `APIKEY`, `SECRET`, `PASSPHRASE`, `PRIVATE_KEY`, `COOKIE`, `CREDENTIAL`, `WEBHOOK`, `CONNECTION_STRING`, `CONN_STR`, `KEYFILE`, `SERVICE_ACCOUNT`, `WRITE_KEY`, `SIGNING_KEY`, `ENCRYPTION_KEY` and `ACCESS_KEY`, with or without the underscore, and for `MASTERKEY`, `APPKEY`, `LICENSEKEY` and `AUTHORIZATION`. Before any name rule is tested, token counts, `TIKTOKEN`, `TOKENIZER` and table keys are taken out of the name, and the rest of the name still counts. A token count is `TOKENS` after `MAX`, `MIN`, `NUM`, `LIMIT`, `BUDGET`, `OUTPUT`, `INPUT`, `THINKING`, `COMPLETION`, `CONTEXT`, `PROMPT`, `NEW`, `RESPONSE`, `REASONING`, `RESERVED` or `WINDOW`, or `TOKEN` or `TOKENS` before `LIMIT`, `BUDGET`, `COUNT` or `PER`. The table keys are `SORT_KEY`, `PARTITION_KEY`, `RANGE_KEY` and `FOREIGN_KEY`. `DISTRUSTED_KEYS` is taken out too, since `BUN_TLS_EXTRA_DISTRUSTED_KEYS` lists SHA-256 fingerprints of public keys that TLS must refuse. So `MAX_THINKING_TOKENS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` and `TIKTOKEN_CACHE_DIR` reach the agent, and `MAX_TOKENS_GITHUB_TOKEN` does not. Ambiguous names stay hidden: `S3_KEY`, `PRIMARY_KEY`, `CACHE_KEY` and `HASH_KEY` are often credentials. `SA_JSON` at the start or after an underscore matches, and so does `GIT_CONFIG_VALUE_` followed by digits. `SSHPASS`, `BW_SESSION` and names that start with `OP_SESSION_` match: tools read a password or session key from them. So do `OTEL_EXPORTER_OTLP_HEADERS` (and its `_TRACES_`, `_METRICS_` and `_LOGS_` forms), `DOCKER_AUTH_CONFIG`, `VSS_NUGET_EXTERNAL_FEED_ENDPOINTS` and names that end in `AUTH_IDENT` (`YARN_NPM_AUTH_IDENT`). A name that starts with `BUNDLE_` and has `__` after it is a Bundler login for a gem host (`BUNDLE_GITHUB__COM`), so it matches. The exceptions are build flags, local overrides and `bundle gem` settings (`BUNDLE_BUILD__NOKOGIRI`), which have one `__` after `BUILD`, `LOCAL` or `GEM` and no more. Some values are secrets whatever the name: a URL with a password, and a URL whose user name is a token (20 or more characters with a digit, as in `https://<token>@github.com/...`). So are a lower-case query or form parameter named `password`, `passwd`, `pwd`, `secret`, `client_secret`, `api_key`, `apikey`, `sig` (an Azure SAS signature) or `token` (or `access_token`, `refresh_token`, `auth_token`, `private_token` or `id_token`), and an `Authorization` header. The header may be written `Authorization: ...` or `Authorization=...` (a header list, as in `OTEL_EXPORTER_OTLP_HEADERS`). Headers that carry a key or token count in any letter case (`api-key`, `x-api-key`, `x-honeycomb-team`, `private-token` and the others in `CREDENTIAL_HEADER_NAMES`). So does a bare `Bearer` credential of 16 or more characters, or a `Basic` one of 12 or more, with a digit, `+`, `/` or `=`. Tokens in a known format count too (`TOKEN_SHAPES`, mostly the shapes that the privacy-leak check's `api-key` category knows). These are GitHub, `sk-`, Stripe, Slack, GitLab, AWS key id, Hugging Face, npm, Google API key, PyPI and JSON Web Token formats, each with a minimum length. Tailscale, DigitalOcean, SendGrid and Grafana token formats count too. So are a PEM private key, an OpenPGP private key block and a Slack or Discord webhook URL. So is a JSON field named `private_key`, `password`, `secret`, `client_secret`, `token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `apikey`, `auth` or `identitytoken`, in any letter case and with or without `_`. For a parameter, a header or a JSON field other than `private_key`, the value must look like a credential (`looksLikeCredential`). It needs 8 or more characters, no space, bracket or backtick, and a digit or a mix of small and capital letters that is not a name in code. It must not be a `PLACEHOLDER` (`$TOKEN`, `%TOKEN%`, `YOUR_...`, runs of `x`, `*` or `.`, `REDACTED`, `changeme`). The value stops at a bracket or backtick, so template syntax (`<token>`, `{token}`, `` `Bearer ${token}` ``) is never taken for a credential, and a code span or Markdown link keeps its closing character. A token format or a bare `Bearer` or `Basic` credential that is a `PLACEHOLDER` is kept too. A variable that holds one is hidden. In every string of the run, object keys included, only the secret part becomes `***`, whoever wrote it: the password, token, parameter value, header credential, key, field or webhook path. A redacted key that clashes with another key of its object gets ` (2)`, ` (3)` and so on, so no entry is lost. The whole value (8 characters or more) of a secret name becomes `***` too. The exception is a published default password that is also an ordinary word (`PUBLIC_DEFAULT_PASSWORDS`: `postgres`, `password`, `changeme`, `mysecretpassword`). `writeResults` redacts the run with `redactRun`, which keeps the suite name, case ids, check ids and kinds, and trace paths. They come from the suite file and the runner, and rejudge matches them against the suite file. Some names are hidden but not redacted, because their values are settings or paths. These are `MARKSCHEME_JUDGE*`, `ACTIONS_*`, `AWS_*`, `AZURE_*`, `GIT_CONFIG_*`, the ssh and gpg agent sockets, and the GitHub Actions file commands. Once per run, `markscheme run` prints one line on stderr with the names (never the values) of the hidden variables that `run.env_passthrough` could pass on. A name listed in `run.env_passthrough` reaches the agent, unless it is a file command. This does not change what is redacted. `run.env: minimal` passes only a short list of process basics (PATH, HOME, locale, temp folders, CI) plus `MARKSCHEME_*` and the passthrough names. Redaction finds exact copies and the value patterns only: an agent that encodes a secret it was given defeats it, which is why secrets are kept from the agent in the first place. Markdown summaries escape HTML, code spans and link brackets in agent-influenced text.
- Secrets and where the judge runs. Hiding secrets from the agent's environment is not isolation. The agent runs as the same user as markscheme and can read its parent's environment through `/proc`. On GitHub it can also write `GITHUB_ENV` or `GITHUB_PATH` to affect later steps. So a secret must not be in a job that runs agent code. `run --defer-judge` builds no judge, and `markscheme rejudge` judges the outputs stored in `results.json` without running the suite's command. It first deletes any `score.json`, `summary.md` and `report.html` in its out folder, so a rejudge that stops early (on tampered results, say) leaves no score from the agent's job for the publish step to push. In mode rejudge the action also removes `comparison.md` and `comparison.json` from `.markscheme` before rejudge runs, so the judge job's artefact holds no comparison but one its own Compare step wrote. The action exposes these as `defer-judge` and `mode: rejudge`, plus `mode: publish`. The template `examples/workflows/agent-repo-v2.yml` uses three jobs. These are eval (agent, no key, read-only), judge (key, no agent code) and publish (write access, no agent code, no key). The eval job's artefact carries `results.json` and the trace files in `.markscheme/traces/`. The judge job downloads it to `.markscheme`, so rejudge reads those trace files again. `scripts/publish-badge.sh` is the one publishing script, shared by the action and the workflows. What this does not do: `results.json` comes from the agent's job, so a hostile agent can change it. Rejudge takes every weight and judged flag from the suite file, judges every rubric again, and evaluates every other check again on the stored output and exit code with the runner's `evaluateAssertion` (`src/rejudge/recheck.ts`). The lower of the stored and recomputed results counts (`lowerOf`), so a recompute can lower a check but never raise it. The attempt counts come from the suite file and rejudge's `--repeat`. The run's recorded `repeatOverride` must agree with that `--repeat`, or give every case the same count (`planRun`), so the agent's job cannot drop attempts by writing its own. The badge metric comes from the suite file only. Where a privacy-leak check of an attempt did not pass, the runner masked that output before storing it. Rejudge takes an output as masked when a stored privacy-leak check did not pass. It also does so when the output holds a run of 4 or more stars, the shape the masking leaves (`looksMasked`), so a status forged from fail to pass is caught. A privacy-leak check cannot run again on a masked output: a stored fail or error is kept and any other status becomes an error (`leakNotCheckedAgain`). The other checks of that attempt follow the rule for outputs that hide text. The stored outputs are redacted: `writeResults` replaces secrets with `***` before it writes `results.json`, so rejudge and its judge see that copy, and hiding text can turn a fail into a pass or a pass into a fail. On an output that holds `***` (`hidesText`) or is masked, `checkOnHiddenOutput` still takes the lower of the two (`lowerOf`), so a stored fail or error is kept. A recomputed pass is kept too. The agent's job writes the stored output, so a hostile agent could print a passing output anyway, and making such passes errors would only cost honest outputs that hold `***` (Markdown bold italic, say). A stored pass that fails on the copy becomes an error that says why (`HIDDEN_FAILS_ON_COPY`), not a fail, since the run may have passed it on the full output. Judged checks are judged on the redacted copy: a deferred run has no judged result to compare with. The judge in `markscheme run` gets the same redacted copy of a command's output (`judgeOutput` in `src/runner.ts` applies `redactText` with the `secretValues` of the run's environment, as `writeResults` does). The run's other checks read the output as printed. So no secret that redaction finds reaches a judge API, and run and rejudge send the judge the same text and share judge cache entries. A fixed output is sent as the suite file has it, in both. A fixed-output case is checked against the suite's own `output:`, never the stored copy. The command passes the suite folder and the folder that holds `results.json` (`traceDirs`), so trajectory checks are evaluated again on the trace files found there. The lower of the stored and recomputed results counts, since a trace file the runner could not read is not in the stored list. A stored trace file may be missing, outside those folders or a link that leads out, or there may be more than 1000 for one attempt. Then the attempt's trajectory checks become errors that say why (`notReadAgain`), and the stored status is not used. A trace file that is found but cannot be read or parsed is a trace error, as in the run (section 7.6). Only a library call to `rejudgeRun` without `traceDirs` keeps the stored status, with a note in the message. Usage is worked out again with `usageFromTraces` from the trace files rejudge reads again, as the runner works it out, and the usage and case `reliability` that the file gives are never kept (`rescoreCase`). Where an attempt's trace files cannot be read again, that attempt's usage and its case's total are left out rather than taken from the file. From the file it keeps the outputs, exit codes and durations (a duration is also an attempt's latency when its traces give no timing), and the errors of an attempt that failed to run. A hostile agent can therefore still change the score and the usage figures through its outputs and the trace files it wrote. The split protects secrets and the badge branch, not the honesty of an untrusted agent's score. Locally, the equivalent is running the agent as a separate user.
- Publishing. The publish step pushes `score.json`, and `results.json` (every input and output) only with `publish-results: "true"`, which `compare-to: badge-branch` needs. Git gets the token through `GIT_CONFIG_*` environment variables, never on a command line, and ignores global and system git config. CI checkouts that run agents use `persist-credentials: false`.
- Suite paths. The v2 keys `rubric_file` and `judge.calibration` must resolve inside the suite's folder, after following symbolic links; absolute paths and `..` are refused (`outsideSuite` in `src/config.ts`). v1's `cases_file` is unchanged, for compatibility.
- Judge prompts. All untrusted material (agent input and output, few-shot examples and critiques, claim text, handback notes) is HTML-escaped (`&`, `<`, `>` and the fullwidth forms of `<` and `>`) before it is placed between tags, and the prompts say so. No tag variant can then close a block. llm-rubric frames are escaped once, when built, and marked `inputEscaped` so the judge does not escape them again.
- claude-cli judge. The system prompt goes in a 0600 file in a fresh 0700 temporary folder, never on argv. The CLI runs in that folder with no tools, MCP servers, settings files or `CLAUDE.md`, in its own process group, which a timeout kills whole. See [judges.md](judges.md) for what is not isolated.
- Files. Trace directories are named from a slug and a hash of the case id, checked to lie inside the traces folder, and never cleaned through a symbolic link. These are dropped with a message: trace files over 50 MB, trace files past 1000 per load, lines over 5 MB, spans past 100,000 per file or trace, and problems past 20 per file. Loading traces never throws. Rewrites of `labels.jsonl` keep the file's mode (0600 for a new file). `export-cases` refuses any `markscheme.yml` or `.yaml` name in any case. With `--force` it refuses a symbolic link and replaces the file by rename. `results.json` stores trace paths relative to the suite folder where it can.
- Review server. It binds to 127.0.0.1. A non-loopback `--host` needs `--allow-remote`, and a wildcard such as 0.0.0.0 is refused, so the Host header can be checked against the exact address served. Every API call, reading items included, needs the per-session token, and the Host header is checked against DNS rebinding.
- Report. `report.html` has no scripts and two Content-Security-Policy metas, `default-src 'none'; style-src 'unsafe-inline'` and `form-action 'none'; base-uri 'none'; frame-src 'none'` (browsers enforce both). For GitHub Pages the action renders it again from `results.json`. The script `scripts/publish-badge.sh` checks the exact header and the tags before pushing. `markscheme report` validates every field the renderer reads, numbers as numbers, so a crafted results file fails with a clear message.
