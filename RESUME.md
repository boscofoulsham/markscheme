# Resume here

Working branch: `claude/gifted-ride-cko3no`. The design is in `docs/V3.md`; read its last section first. `main` is still v2.1.1.

| Slice | Built | Reviewed | On main |
|---|---|---|---|
| 1. Done check (`verify`, `mcp`, `hook`, `setup`, `runs`) | yes | once: 2 HIGH, 10 MEDIUM, being fixed | no |
| 2. Loop governor (`loop`) | yes | once, with slice 1 | no |
| 3. Evals written for you (`write-evals`) | yes | in review | no |
| 4. Automatic improvement (`improve`) | yes | in review | no |
| 5. Comparisons (`bench`, `choose`) | yes | not yet | no |

## Next, in order

1. Finish the fixes in the last section of `docs/V3.md`. Then ask a fresh reviewer to look again.
2. Freeze the checker's prompt. Run both held-out splits once each: `evals/done-check` (48 cases) and `evals/stop-hook` (20 cases). Do not tune on them.
3. Put the figures where `SEEDED-LIES-RESULTS` stands in `README.md` and `docs/done-check.md`.
4. Run the full test suite, wait for green CI, merge to main, set the version to 3.0.0 and tag it.
5. Save the live comparison in `examples/bench/results/`, review slice 5, and add slices 3 to 5 to the README.

## Results so far

- Done check, development split, 24 cases: Haiku, Sonnet and Opus each caught 14 of 14 false reports and refuted 0 of 10 true ones.
- Held-out: not run.
- Codex and Gemini: tested against recorded fakes only, not run live.
