# Recorded axial coding on hand-coded notes

`labels-coded.jsonl` holds 24 fictional labels for the Tickly to-do app, 20 of them failure notes, each with a failure mode set by hand by the author (not by independent reviewers). The notes are written so that matching words is not enough: they paraphrase, mix the critique and notes fields, and two of the modes share words such as "menu" and "settings".

The answer in `answer.json` came from Claude Haiku 5.5 on 9 December 2026, in a fresh agent session. The session was told to read `prompt.txt` and answer it as the model it addresses would. It saved only the JSON answer, and saw no other file. The prompt holds the notes only, never the hand-set modes.

Replay it with no key:

```sh
node src/cli.ts taxonomy --labels examples/review/labels-coded.jsonl --judge mock:examples/review/recorded-coded/fixture.json
```

The agreement block it prints:

```text
Agreement with your failure modes (20 failed items, 5 modes).
                ARI     pair precision    pair recall       not grouped
keyword groups  0.06    0.25 (3 of 12)    0.10 (3 of 30)    4
model modes     1.00    1.00 (30 of 30)   1.00 (30 of 30)   0
```

On this example the model's grouping matched the hand coding exactly, and the keyword grouping did little better than chance. This is one answer on 20 notes written for the purpose, so it shows what the measurement looks like, not how well a model codes your notes. Code a sample of your own notes by hand and run the same command on them before you trust a model's grouping.
