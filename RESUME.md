# Where v3 stands

Updated 26 December 2026, 17:25 UTC. Branch `claude/gifted-ride-cko3no`. `main` is still v2.1.1.

## State

- All five parts are built. The design, and why it changed after reviews, is in [docs/V3.md](docs/V3.md).
- The full test suite passes on this branch (5,090 tests), with types, lint, the self-eval and the docs check.
- Comparisons: the last fresh review found nothing high and four medium faults. Those are fixed and not reviewed again.
- Running now: a third fresh review of `write-evals` and `improve`, and two final fresh reviews of the done check.
- The held-out splits have **not been run**. Nobody may read them, or tune on them.

## Next steps

1. Fix what the running reviews find: ship at no high and no medium faults.
2. Freeze the checker's prompt. Then run each held-out split once, from a clone, with the answer key hidden from the checker:

   ```sh
   node evals/done-check/run.ts --split heldout --checker claude --model claude-haiku-5-5 --concurrency 3 --out <dir>
   node evals/stop-hook/run.ts --split heldout --model claude-haiku-5-5 --concurrency 3 --out <dir>
   ```

3. Put the results in `evals/*/results/`, and in place of `SEEDED-LIES-RESULTS` in `README.md` and `docs/done-check.md`.
4. Set the version to 3.0.0 in `package.json` and `src/version.ts`, and date the changelog. Run everything once more.
5. Merge to `main`, tag `v3.0.0` and `v3` (the v1 and v2 tags stay), and log it in the shared progress file.

## Not run live

- Codex, Gemini and Antigravity: only signed out, and with stand-ins.
- Stopping a checker that hangs, with a real model.
- A real run server: only a local stand-in.
