# Recorded axial coding: a real model answer, replayed with no key

The axial coding example (`examples/review/axial-mock.json`) uses a hand-written answer. This folder holds an answer written by a model. It was recorded once and is replayed with the mock judge, so anyone can repeat the run without an API key.

## What was recorded

The run is `taxonomy` with a live judge and the default `--max-modes` (8):

```sh
node src/cli.ts taxonomy --labels examples/review/labels.jsonl --judge anthropic:claude-haiku-5-5
```

It sends one request: the notes of the 8 failed items in `examples/review/labels.jsonl`, under handles n1 to n8. The script `scripts/dump-prompts.ts` builds that request with markscheme's own code: it runs the real axial coding step against a judge that only records what it is asked. The file `prompt.txt` holds the system prompt, the user message (escaped and wrapped in `<material>` tags, as the adapters send it), the JSON schema of the answer, and the line "Answer with only the JSON object."

The answer came from Claude Haiku 5.5 on 9 December 2026, in a fresh agent session. The session was told to read `prompt.txt`, answer it as the model it addresses would, and save only the JSON answer, with no other file or context: no labels file and no repository. It saved its reply to `answer.json`, which was kept as given.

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

The replay prints the keyword groups as usual, then this:

```text
Suggested failure modes from mock:examples/review/recorded/fixture.json (8 notes sent).
These are a suggestion for you to check against the traces. The model can merge or split groups wrongly.

Excess length: 2 (25%)
    Buries a simple answer under extra sentences, paragraphs or unrequested background.
    case:tickly-06: Too long for a simple how-to question. The answer is buried in the third sentence. Rambling, thre...
    case:tickly-12: Too long and padded with company history nobody asked for. Starts well, then drifts into marketin...
Invented feature: 2 (25%)
    Describes a feature, tool or integration that the product does not have, stated with confidence.
    case:tickly-05: Invented feature. There is no Pomodoro timer or focus music in Tickly. Made up a Pomodoro timer. ...
    case:tickly-10: Invented feature. Tickly only has a one-way calendar feed, no two-way sync and no Integrations sc...
Question ignored: 2 (25%)
    Talks about an unrelated subject instead of answering the question asked.
    case:tickly-07: Ignores the question and talks about labels instead. Did not give a shortcut at all. Ignores ques...
    case:tickly-14: Ignores the question, talks about colour codes. Did not try to help find the missing task or ment...
Wrong menu path: 2 (25%)
    Directs the person to a menu location that does not exist or does not hold the setting.
    case:tickly-03: Wrong menu path. Tickly has no Tools menu, repeat is under the task's Repeat field. Sent me to a ...
    case:tickly-09: Wrong menu path. Export lives under Settings > Backup, not Account > Data. Menu path is wrong aga...
```

| | Recorded answer | Hand-written answer (`axial-mock.json`) |
|---|---|---|
| Modes suggested | 4 | 4 |
| Notes assigned | 8 of 8 | 8 of 8 |
| Ignored from the answer (unknown, repeat, extra modes) | 0 | 0 |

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
