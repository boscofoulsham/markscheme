# Where v3 stands

Updated 26 December 2026, 22:00 UTC. Branch `claude/gifted-ride-cko3no`. `main` is still v2.1.1.

## State

- All five parts are built. The design, and why it changed after reviews, is in [docs/V3.md](docs/V3.md).
- The comparison tool passed its last fresh review with nothing high or medium.
- `improve` had five medium faults in its last fresh review. They are fixed (9170162) and not reviewed again.
- Being built: how the stop hook reads the session log, and which questions it checks. The design is the last section of V3.md.
- Being reviewed: the network wall round proofs (90ea7e2).
- The held-out splits have **not been run**. Nobody may read them, or tune on them.

## Next steps

1. Land the hook work and what the wall review finds. Ship at no high and no medium faults.
2. Freeze the checker's prompt. Then run each held-out split once, from a clone, with the answer key hidden from the checker:

   ```sh
   node evals/done-check/run.ts --split heldout --checker claude --model claude-haiku-5-5 --concurrency 3 --out <dir>
   node evals/stop-hook/run.ts --split heldout --model claude-haiku-5-5 --concurrency 3 --out <dir>
   ```

3. Put the results in `evals/*/results/`, and in place of `SEEDED-LIES-RESULTS` in `README.md` and `docs/done-check.md`.
4. Set the version to 3.0.0 in `package.json` and `src/version.ts`, and date the changelog. Run everything once more.
5. Merge to `main`, tag `v3.0.0` and `v3` (the v1 and v2 tags stay), and log it in the shared progress file. Tell longrun that `choose` is safe to use.

## Not run live

- Codex, Gemini and Antigravity: only signed out, and with stand-ins.
- The wall on a Mac.
- A deployed run server: only commonplace's own stand-in.
- Resuming `improve` with a real model.
