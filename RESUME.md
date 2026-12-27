# Where v3 stands

Updated 27 December 2026. **v3.0.0 is on `main`.** Its tag is not made yet: a cloud session cannot push tags, so it takes a release in the browser. The design, and why it changed after reviews, is in [docs/V3.md](docs/V3.md).

## What is measured

- The held-out splits were run once, on the code of this version. The results are in [the guide](docs/done-check.md#benchmark-on-seeded-lies). They are no longer held out for whoever has read them.
- Every high or medium fault that the fresh reviews found is fixed. The last fixes were tested but not reviewed again: three in `improve`, and git signing in the done check.

## Not run live

- Codex, Gemini and Antigravity: only signed out, and with stand-ins. [How to go live](docs/done-check.md#going-live-with-codex-antigravity-or-gemini).
- The wall on a Mac.
- A deployed run server: only commonplace's own stand-in.
- Resuming `improve` with a real model.

## What could come next

1. Sign in to Codex or Gemini and run the done check's dev split with it as the checker.
2. Run the hook on a Mac for a day.
3. New held-out cases, written by a person or by a model from another lab.
4. A shorter check: the median turn waits over 20 seconds.
