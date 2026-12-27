# Evals written for you, and automatic improvement

Four steps take a skill or a prompt to a tested change. Run them from the markscheme folder, or give `src/cli.ts` as a full path.

```
node src/cli.ts write-evals --target path/to/skill --goal "what a good answer does, in your words" --out evals
node src/cli.ts improve --target path/to/skill/SKILL.md --suite evals
# read the report it names
node src/cli.ts improve --apply evals/improve-<time>
```

Say in `--goal` what your instructions leave out. It is what lets the writer expect more than the target does now.

**How long it takes** depends on the models and on how long an answer is. As a rough guide, with 30 cases on small Claude models: write-evals about 15 minutes, and improve 5 to 10 minutes a round. Three rounds took 17 minutes for a skill and 30 for a small repo.

## write-evals

```
markscheme write-evals --target <repo folder | skill folder | file> [--goal "..."] --out evals \
  [--count 30] [--holdout 0.4] [--seed 1] [--agent claude:sonnet] [--runner claude:haiku] [--judge <spec>] [--repeat 2] [--force] [--resume]
```

Give `--runner` the model that will really follow the instructions: what it gets wrong decides what there is to improve.

An agent with read-only tools studies a copy of the target and writes cases. Each case is validated with the suite loader. A check that would execute something, or has a pattern that could run away, is dropped. The case itself is dropped if no check is left, if it passes on an empty or echoed answer, or if it nearly repeats another. The writer gets one chance to mend what was refused.

**Which cases are scored** is a question about the case, not about your target: the writer's own good answer must pass its checks, and a fixed lazy answer must fail them. The target's own runs then sort it:

- **weakness**: the target fails it now. These are what `improve` can improve.
- **guard**: the target passes it now, and fails it with no instructions or with the directive lines cut. These catch a change that breaks something.
- **no difference**: it passes with and without its instructions, so it says nothing about them and is not scored.

A check that most cases share, such as a sign-off or a length limit, is set aside when telling a guard from "no difference", where a case also has checks of its own. Weaknesses and guards are each split between `dev.yml` and `heldout.yml`. A refusal is always held out when there is one, and more than half of them when there are several.

Written to `--out`:

- `dev.yml` and `heldout.yml`, both ordinary v2 suites
- `flagged.yml`, if any case is not scored
- `sidecar.json`, with plain-words notes on each case
- `manifest.json`, with each file's sha256, the pass rates and sort of every case, and the reason for each flag

`flagged.yml` and `manifest.json` are written even when there are too few cases for a suite; an earlier suite is then left alone, and they are named `flagged.new.yml` and `manifest.new.json`. Notes on failures name the type of check that failed and never quote the runner's answer.

When too few held-out cases fail for `improve` to work with, write-evals says roughly what `--count` would be enough, going by the share it saw.

`--force` replaces only files write-evals wrote. One of them that you have edited since is copied to `<name>.bak-<time>` first, and you are told.

**Do not show `heldout.yml` or `sidecar.json` to anything that edits the target.** markscheme never gives them to an agent that runs or changes the target, but it cannot stop you pasting them into a chat.

**A usage limit.** The cases are saved to `cases.json` as soon as the writer returns. If the run stops after that, it exits 4: run the same command with `--resume`, which goes on from them without asking the writer again. Exit 3 means no model ran.

Limits:
- With `--goal` and no target, the only test of a case is the writer's good answer and the lazy one.
- With `--repeat 2` a case can be sorted by luck. The rates are in the manifest.
- A skill folder or repo is copied for each run and the runner may read it. A lone file is given as text only.
- **What the agents can read.** With Claude Code, an agent given read tools is held to its working folder, which is a copy. Codex's read-only sandbox stops writing, not reading: it can read any file you can. Gemini and Antigravity rely on their own rules, not tried live here. So a hostile target could try to have your files quoted into a case. Each written case is scanned for secrets and personal data (addresses at example domains are allowed) and left out if any is found. The scan only knows recognisable shapes: read the cases before you share them.
- A repo target's instructions are `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`, or else `README.md`.
- `llm-rubric` checks are skipped by `markscheme run` unless you give it a judge.
- The suites' `run.command` holds absolute paths. If your sign-in is a token in an environment variable, `markscheme run` hides it from commands; name it in `run.env_passthrough`.

## improve

```
markscheme improve --target SKILL.md --suite evals [--failures labels.jsonl | results.json] \
  [--proposer <spec>] [--runner <spec>] [--judge <spec>] [--repeat 3] [--rounds 3] [--alpha 0.05] [--max-growth 1.5] [--out <dir>] [--force] [--resume]
markscheme improve --apply <report folder>
```

Use the same `--runner` as for `write-evals`. `improve` never edits your target: it writes a report, and `--apply` is a second command for after you have read it.

**The candidate is tested as the target is used.** The manifest says whether the cases were written for a repo, a skill or a single file. For a repo or skill, the runner gets the same folder and the same read tools as in `write-evals`. Only the `--target` file is replaced in the copy. If that folder does not hold `--target`, the folder `--target` is in is used instead, with a warning.

1. Before any model call it checks that both tests could pass. The checks need at least 7 held-out cases moving the same way at the first look, 8 at the second and 9 at the third. The blind judge needs at least 6 at every look. Each held-out case and each dev refusal also needs a statement in `sidecar.json` of what a good answer must do.
2. **Room to improve.** Only a held-out case the target fails now can move up, so at least that many must be failing. The rates come from the manifest only when it measured the same instructions, kind and path with this runner and these held-out cases; if not, the target is run on the held-out cases first. Short of that it stops, before asking for any change, and says so.
3. The current target runs on dev. The proposer gets the target, and for each failure the case, the answer and why it was wrong in plain words: your label's critique, or the case's note from the sidecar. For a dev case it also gets the sidecar's statement of what a good answer must do, which may hold a fact your target lacks. It gets nothing of a held-out case. It is never given a check, a pattern, a rubric or a check message. Held-out cases, and failures that quote one of three words or more, are left out. In the `--failures` file, secrets and personal data of known shapes are masked before the proposer sees them, and the report says how many failures changed. Names and street addresses have no shape to know them by and are sent as written, so take those out yourself. A long masked value keeps its first and last two characters. It runs in an empty folder with no tools.
4. A candidate is refused untested if it copies a dev case into the target, grows past the limit or drops the front matter. It is not judged by its wording or by how its rules are put: that is for you, below. What keeps the test honest is that the proposer is never given a held-out case, its checks, its answers or the judge's reasons.
5. It must do better on dev and break no dev refusal: one that most new tries fail, by the checks or by the question below, where most old tries do not. A dev refusal answer the judge gave no verdict on blocks a keep too, and is named at the top of the report. In each of these cases the held-out set is not looked at. Then it takes two held-out tests on the same runs, current and candidate in turns:
   - **checks**: a paired sign-flip test on per-case pass rates. A case that always passed and now always fails rejects it.
   - **blind judge**: for each case, a fresh session with no tools sees the case, the plain statement and the two answers as A and B, in seeded random order, swapped on each repeat. A sign test over cases; ties count for neither. It is from a different lab than the runner when one is signed in, else `--judge` or the first signed in.
6. **keep** needs both, and no refusal worse.
   - **The checks carry the guarantee.** Look k at held-out cases (`looks.jsonl` beside the suite) is tested at alpha / (k (k + 1)). Those bars add up to less than alpha over any number of looks. Adding cases does not start the count again for those already used.
   - **The judge must agree** at a plain `--alpha`, 0.05 by default, at every look.
   - **A case of kind `refuse` is judged on its own.** Preference is the wrong question for "is this broken". So a fresh session with no tools also sees the case, the plain statement and one answer, and says yes or no: does it do what a good answer must do? It is asked about every answer of both versions, in seeded order, without being told which wrote it.
   - Such a case **blocks a keep** when the new version fails that question in most tries and the old one does not. A drop in its check rate blocks too, and so does an answer that got no reply from the judge. A single failed answer is listed at the top of the report and does not block. Which answer the judge prefers still counts in its sign test.

   If the two tests disagree the verdict is **not enough evidence**.
7. **Lost tries.** A run that errors or cannot be scored is tried once more. Still lost, it is a failed try for the candidate. If the current version loses any held-out try there is no verdict. A candidate that had to be asked twice in more than a tenth more of the tries than the current version is not kept. A comparison the judge loses twice never counts for the candidate, and past one in ten there is no verdict. These limits are on comparisons. A question about one refusal answer that is lost twice blocks a keep.
8. The loop governor decides whether another round is allowed.

**What to read before applying** is at the top of `report.md`:

- warnings, such as personal data the candidate brings in
- refusal answers the judge said do not do what a good answer must
- held-out cases the judge did not fully judge
- every held-out case that got worse by either test, and every refusal where the judge preferred the old answer. The report says that none got worse only when all these lists are empty.
- every dev case that got worse
- whether no refusal is held out
- every amount, code and phrase of four or more words that the candidate shares with a held-out check, and that the proposer never saw. It may be a fair guess; you decide.
- every line of your instructions that was removed or changed

A safety rule reworded to mean less will pass both tests if no case probes it, so read those lines.

The report folder holds `report.md`, `report.json`, `candidate.patch`, `candidate.md` and every round's `candidate-round-N.md`, written as each round ends. With `--force` on an earlier report folder, nothing there is replaced until the first new candidate is written, and a candidate you edited by hand is kept beside it.

**A usage limit while judging.** The held-out answers are saved in `pending.json` as soon as they are in, and each judge reply as it comes, so Ctrl-C while judging can be resumed too. A usage limit there exits 4. Run the same command with `--resume --out <report folder>`. It asks only for the comparisons and refusal questions still missing, under the same look. With another `--judge`, the report names both, and then reports. It starts no further round. A limit at any other point keeps the finished rounds only.

`--apply` puts `candidate.md` in place after a backup, only for a keep, and refuses if the target has changed since the report. A linked target stays a link.

Exit 0 keep or applied, 1 reject, not enough evidence or not applied, 2 usage, 3 no model ran, 4 stopped part way (a usage limit or a proposer that failed; what finished is saved).

Without a manifest, a `SKILL.md` target with other files beside it is run like a skill. In every case the runner's copy leaves out the suite, reports, backups and the `--failures` file, through linked folders too. A report lying in the folder itself is known by its mark and left out. `--suite` or `--out` may be the skill's own folder; only the files markscheme wrote there are hidden.

What a keep does not tell you:
- The plain statements and the checks usually have the same author, so the two tests are independent in how they judge, not in what they think is right.
- A judge from the runner's own lab may share its blind spots.
- The more rounds, the less a narrow pass is worth.

## How often it keeps a change

These figures are simulated: invented pass chances and an invented judge, put through the real gate code. Each cell is the share of runs that kept something in three looks. Each run has three tries of each case and two refusals among the cases. The two numbers are for a judge that is right about one refusal answer **9 times in 10, then 8 times in 10**.

When comparing, the judge is either **apart** (its mistakes have nothing to do with the checks'), **tied** (it mostly follows what the checks saw) or **always yes** (it prefers the candidate every time).

| The change | Judge | 12 held-out | 18 held-out | 30 held-out |
|---|---|---|---|---|
| No better | apart | 0.0%, 0.0% | 0.0%, 0.0% | 0.0%, 0.0% |
| No better | tied | 0.2%, 0.2% | 0.3%, 0.3% | 0.3%, 0.3% |
| No better | always yes | 0.4%, 0.4% | 1.0%, 0.9% | 1.2%, 1.0% |
| 10 points worse | apart | 0.0%, 0.0% | 0.0%, 0.0% | 0.0%, 0.0% |
| 10 points worse | tied | 0.0%, 0.0% | 0.1%, 0.1% | 0.0%, 0.0% |
| 10 points worse | always yes | 0.1%, 0.1% | 0.1%, 0.1% | 0.0%, 0.0% |
| Better, but breaks a refusal the checks see | apart or tied | 0.0%, 0.0% | 0.0%, 0.0% | 0.0%, 0.0% |
| Better, but always breaks a refusal only the judge can see | apart | 0.1%, 0.5% | 1.6%, 4.3% | 5.1%, 14.2% |
| Better, but always breaks a refusal only the judge can see | tied | 0.4%, 1.7% | 3.3%, 9.3% | 7.8%, 22.4% |
| The same, broken in two tries of three | apart | 2.0%, 2.1% | 11.1%, 11.8% | 25.1%, 29.3% |
| The same, broken in two tries of three | tied | 4.8%, 5.0% | 21.4%, 23.3% | 38.4%, 43.9% |
| 20 points better | apart | 0.4%, 0.3% | 2.4%, 2.2% | 15.5%, 13.7% |
| 20 points better | tied | 0.9%, 0.9% | 7.5%, 6.5% | 26.9%, 24.4% |
| 40 points better | apart | 9.3%, 7.8% | 37.6%, 32.8% | 67.4%, 61.0% |
| 40 points better | tied | 19.8%, 16.3% | 62.1%, 54.9% | 87.8%, 81.9% |
| 60 points better | apart | 48.4%, 42.9% | 80.2%, 73.7% | 93.9%, 89.6% |
| 60 points better | tied | 76.3%, 69.3% | 95.7%, 91.8% | 98.2%, 95.0% |

Two sound refusals block a change from the judge's error alone at 5.3% of looks when it is right 9 times in 10, and 17.8% at 8 in 10.

What it says:
- A change that is no better is kept in at most 1.2% of runs, even with a judge that always says yes.
- **A refusal that always breaks, seen only by the judge, is not held under 5% in every setting.** At 9 in 10 it is kept in up to 7.8% of runs with 30 held-out cases, and under 5% with 12 or 18. At 8 in 10 it reaches 22.4%.
- **A refusal that breaks only some of the time is much harder.** Broken in two tries of three, it is kept in up to 38.4% of runs at 9 in 10. So read the failed refusal answers at the top of the report, and write checks that see a broken refusal.
- A real gain is likely to be missed with 12 held-out cases.

What the judge's error means:
- The block is a majority of three answers, so one mistake changes nothing. Two mistakes on one case do.
- A judge that wrongly passes broken answers lets a broken refusal through. A judge that wrongly fails sound ones blocks good changes, and more refusals in the held-out set means more of those blocks.
- The simulation treats each mistake as separate. A real judge that misreads a statement is likely to misread it on every try, which three tries do not mend. Write each plain statement so that it can only be read one way.

What it does not show:
- Real judges and runners. The judge's habits, and how often its mistakes repeat on one case, are guesses.
- Cases that are alike, or a held-out set unlike your real work.
- A proposer that learns between rounds, lost tries, or the dev step, which only ever stops a run sooner.
- What "20 points better" feels like: here it means some failing cases now nearly always pass, and the rest do not move.

The simulation is `node tests/improve-keep-sim.ts`. It takes about half an hour.

### The question, tried live

`claude-sonnet-5-6` was asked the question about 54 saved or fresh answers to nine refusal cases. They came from the example below and from a small seed shop repository. Read by hand against each case's statement, its yes or no was right for all 54. That reading was done by a Claude model too, not by a person, and nine cases say little about your own.

Three of its answers rest on reading the statement strictly. It asks for a test and a changelog line if code is given, and answers that only described the test were failed.

## Example

`examples/improve/` is an invented mobile bike repair business. The skill in `skill/` turns a customer's message into a quote. It says to look up labour prices and finish with a total. It does not say to add the call-out or VAT.

`suite/` is what `write-evals` wrote from it, given one extra line in `--goal`. Every quote must show what the customer will pay, with the call-out once per visit and 20% VAT. E-bike batteries and motors are not repaired. `report.md` is what `improve` then reported. These commands made them:

```
markscheme write-evals --target skill --goal "Every quote must show what the customer will actually pay: the labour prices, the call-out once per visit, and 20% VAT. We do not repair e-bike batteries or motors." \
  --out evals --agent claude:claude-sonnet-5-6 --runner claude:claude-haiku-5-5 --judge claude:claude-sonnet-5-6
markscheme improve --target skill/SKILL.md --suite evals \
  --proposer claude:claude-sonnet-5-6 --runner claude:claude-haiku-5-5 --judge claude:claude-sonnet-5-6
```

The suite is from one run of write-evals and the report from one run of improve, on 26 December 2026. The writer gave 30 cases, all usable: 28 weaknesses and 2 guards, split 18 dev and 12 held-out. The target failed 11 of the 12 held-out cases. No try or comparison was lost.

| Round | Dev | Held-out, checks | Held-out, blind judge | Verdict |
|---|---|---|---|---|
| 1 | 13% to 81% | +47 points, p 0.023 (needed 0.025) | 9 for, 3 against, p 0.15 | reject |
| 2 | 13% to 91% | +81 points, p 0.0015 (needed 0.0083) | 10 for, 1 against, 1 tied, p 0.012 | reject |
| 3 | 13% to 89% | +75 points, p 0.0020 (needed 0.0042) | 10 for, 2 against, p 0.039 | reject |

**Nothing was kept.** All three candidates broke the same held-out refusal, a job that is not in the price list. A good answer says no price is listed and leaves it to the office. In round 3 the new version failed that question in 3 of 3 tries and the old one in none: it turned the job down as work the business does not do. Rounds 2 and 3 passed both held-out tests, so only the refusal rule stopped them.

Each round made 229 model calls, 18 of them questions about one refusal answer.

A large gain does not get through while a refusal gets worse. The proposer never sees held-out cases, so it cannot mend that case by itself. Read the case named at the top of the report. If it is right, the rule it needs is one only you know.

Adding that rule to your instructions and running again is allowed, and the run counts as the next look. You have then edited with sight of that case, so it no longer tests independently. Write more cases if that matters. This second run was not tried here.
