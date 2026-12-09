# Recorded synth run: real model answers, replayed with no key

The main synth example (`examples/synth/fixture.json`) uses hand-written inputs. This folder holds a run where a model wrote the inputs. Its answers were recorded once and are replayed with the mock judge, so anyone can repeat the run without an API key.

## What was recorded

The run is this command, with a live judge:

```sh
node src/cli.ts synth --dimensions examples/synth/dimensions.yml --count 12 --seed 1
```

It samples 12 of the 24 combinations in `examples/synth/dimensions.yml` and sends one request per combination. `scripts/dump-prompts.ts` builds those 12 requests with markscheme's own code: it runs the real synth pipeline against a judge that only records what it is asked. Each request is written to `prompts/<case id>.txt` with the system prompt, the user message (escaped and wrapped in `<material>` tags, as the adapters send it), the JSON schema of the answer, and the line "Answer with only the JSON object."

The answers came from Claude Haiku 5.5 on 9 December 2026. Each prompt went to its own fresh agent session. Each session was told to read its prompt file, answer it as the model it addresses would, and save only the JSON answer, with no other file or context: no other prompt and no other answer. Each session saved its reply to `answers/<case id>.json`, which was kept as given.

This is close to a live call, but not the same:

- The system prompt arrived inside the session's message, not in the API's system field.
- No temperature was set, and the session did not enforce the JSON schema. `scripts/build-recorded-fixtures.ts` checks every answer against the schema instead.

## Files

| File | What it is |
|---|---|
| `prompts/<case id>.txt` | The exact request for one combination (12 files). |
| `answers/<case id>.json` | The model's answer to that request, as given. |
| `fixture.json` | Mock judge fixture built from the answers by `scripts/build-recorded-fixtures.ts`. |
| `review.yml` | The review file that the replay writes. |

`fixture.json` keys each answer by the sha256 of its request's material (`byHash`), so each combination gets its own answer and no other. A request that matches no recording gets an error, never a made-up answer.

## Replay

From the repository root:

```sh
node src/cli.ts synth --dimensions examples/synth/dimensions.yml --count 12 --seed 1 --judge mock:examples/synth/recorded/fixture.json --out .markscheme/synth-recorded.yml
diff .markscheme/synth-recorded.yml examples/synth/recorded/review.yml
```

The `diff` prints nothing: the replay writes the same review file as the one committed here.

Use exactly these flags. Another `--count`, `--seed` or dimensions file sends requests that were never recorded. The fixture answers those with an error, synth lists them as failed and exits 1.

## The numbers

The replay prints this:

```text
markscheme synth: 12 tuples from 3 dimensions (persona x scenario x difficulty)
Sampling: stratified sample of 12 from 24 combinations, seed 1

Coverage of the sampled tuples
  persona (3 values): busy-parent 4, student 4, shop-owner 4
  scenario (4 values): repeat-task 3, share-list 3, restore-list 3, set-reminder 3
  difficulty (2 values): plain 6, ambiguous 6
  value pairs: 26 of 26 (100%)
    persona x scenario: 12 of 12
    persona x difficulty: 6 of 6
    scenario x difficulty: 8 of 8

Generation: 12 of 12 inputs written by mock:examples/synth/recorded/fixture.json

Near-duplicates (word 3-gram Jaccard at or above 0.8): 0 removed

Diversity of the 12 kept inputs
  mean pairwise distance: 0.84 (1 - Jaccard of word sets: 0 identical, 1 no shared words)
  distinct-1: 0.42, distinct-2: 0.81 (distinct word n-grams / all word n-grams)
  mean length: 34.0 words
  value pairs after near-duplicate removal: 26 of 26 (100%)
  every value still appears after near-duplicate removal

Wrote 12 candidates to examples/synth/recorded/review.yml. Review them before you copy any into markscheme.yml.
```

| | Recorded answers (this folder) | Hand-written fixture, same 12 combinations |
|---|---|---|
| Inputs written | 12 of 12 | 12 of 12 |
| Near-duplicates removed | 0 | 0 |
| Mean pairwise distance | 0.84 | 0.91 |
| distinct-1 and distinct-2 | 0.42 and 0.81 | 0.59 and 0.91 |
| Mean length (words) | 34.0 | 14.2 |

The second column comes from the same command with `--judge mock:examples/synth/fixture.json`.

What the recorded answers show, read by hand:

- The model wrote longer messages than the hand-written fixture (34 words on average against 14) and repeated more of its wording across combinations, so the diversity numbers are lower.
- The "ambiguous" combinations came back vague as asked: missing times, an unnamed list, an unsure "the school one or the clubs one".
- The model invented names and details that the dimensions did not give, such as two staff members called Sam and Priya. One message includes an email address at `example.com`. Read candidates before you copy them, for this reason among others.
- Twelve answers from one model on one day are an example, not a measurement of synth's quality.

## Rebuild from the answers

```sh
node scripts/dump-prompts.ts --check
node scripts/build-recorded-fixtures.ts
```

The first command checks that every prompt file still matches what synth sends now. The second refuses to write a fixture if any prompt has changed, or if any answer is missing, over 64 KB, not JSON, or does not fit the schema. If synth's prompt or the dimensions file changes, the recording is stale: run `node scripts/dump-prompts.ts` and record new answers.

## Limits

- 12 answers from one model on one day. They show that synth works on real model output, not how good a given model is at writing test inputs.
- The answers came from agent sessions, not from the API with the settings that synth uses.
- Tickly and its users are invented.
