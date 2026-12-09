# Recorded axial coding: a real model answer, replayed with no key

The axial coding example (`examples/review/axial-mock.json`) uses a hand-written answer. This folder holds an answer written by a model. It was recorded once and is replayed with the mock judge, so anyone can repeat the run without an API key.

## What was recorded

The run is `taxonomy` with a live judge and the default `--max-modes` (8):

```sh
node src/cli.ts taxonomy --labels examples/review/labels.jsonl --judge anthropic:claude-haiku-5-5
```

It sends one request: the notes of the 8 failed items in `examples/review/labels.jsonl`, under handles n1 to n8. `scripts/dump-prompts.ts` builds that request with markscheme's own code: it runs the real axial coding step against a judge that only records what it is asked. `prompt.txt` holds the system prompt, the user message (escaped and wrapped in `<material>` tags, as the adapters send it), the JSON schema of the answer, and the line "Answer with only the JSON object."

The answer came from Claude Haiku 5.5 on 9 December 2026, in a fresh agent session. The text of `prompt.txt` was the session's only message: no repository, no labels file and no other context. The reply was saved as it was given, to `answer.json`.

This is close to a live call, but not the same:

- The system prompt arrived inside the session's message, not in the API's system field.
- No temperature was set, and the session did not enforce the JSON schema. `scripts/build-recorded-fixtures.ts` checks the answer against the schema instead.

## Files

| File | What it is |
|---|---|
| `prompt.txt` | The exact request. |
| `answer.json` | The model's answer, as given. |
| `fixture.json` | Mock judge fixture built from the answer by `scripts/build-recorded-fixtures.ts`. |

`fixture.json` keys the answer by the sha256 of the request's material (`byHash`). A request with other notes matches no recording and gets an error, never a made-up answer.

## Replay

From the repository root:

```sh
node src/cli.ts taxonomy --labels examples/review/labels.jsonl --judge mock:examples/review/recorded/fixture.json
```

It prints the keyword groups first, then the suggested failure modes from the recorded answer.

Keep the default `--max-modes`. The mock judge matches the notes, not the instructions, so another `--max-modes` still gets this answer, but the answer was recorded for a prompt that asked for at most 8 modes.

## The answer

TO FILL: the "Suggested failure modes" section that the replay prints.

```text
TO FILL
```

| | Recorded answer | Hand-written answer (`axial-mock.json`) |
|---|---|---|
| Modes suggested | TO FILL | 4 |
| Notes assigned | TO FILL of 8 | 8 of 8 |
| Ignored from the answer (unknown, repeat, extra modes) | TO FILL | 0 |

## Rebuild from the answer

```sh
node scripts/dump-prompts.ts --check
node scripts/build-recorded-fixtures.ts
```

The first command checks that `prompt.txt` still matches what `taxonomy --judge` sends now. The second refuses to write a fixture if any prompt has changed, or if the answer is missing, over 64 KB, not JSON, or does not fit the schema. If the axial prompt or the labels file changes, the recording is stale: run `node scripts/dump-prompts.ts` and record a new answer.

## Limits

- One answer from one model on one day, for 8 notes. It shows that axial coding works on real model output, not how well a given model groups failures.
- The answer came from an agent session, not from the API with the settings that `taxonomy --judge` uses.
- The notes are invented, about the fictional Tickly app.
