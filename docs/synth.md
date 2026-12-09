# Synthetic inputs: `markscheme synth`

`markscheme synth` helps you write test inputs that cover the people and situations your agent will meet. You list dimensions (for example persona, scenario and difficulty), each with a few named values. It picks combinations of values, asks a model for one realistic input per combination, removes near-duplicates, and writes the candidates to a review file. You read them, keep the good ones and copy them into your suite yourself. It never writes into `markscheme.yml`.

Synthetic inputs are a starting point. Real inputs from your logs, and failures you found in review, are still the best test cases.

## Try it without a key

The example in `examples/synth/` is for Tickly, the fictional to-do app used across the examples. Its mock fixture holds a canned answer for every combination, so it runs with no API key:

```text
$ node src/cli.ts synth --dimensions examples/synth/dimensions.yml --judge mock:examples/synth/fixture.json --out synth-review.yml
markscheme synth: 24 tuples from 3 dimensions (persona x scenario x difficulty)
Sampling: all 24 combinations (the full cross product is within --count 30)

Coverage of the sampled tuples
  persona (3 values): busy-parent 8, student 8, shop-owner 8
  scenario (4 values): repeat-task 6, share-list 6, restore-list 6, set-reminder 6
  difficulty (2 values): plain 12, ambiguous 12
  value pairs: 26 of 26 (100%)
    persona x scenario: 12 of 12
    persona x difficulty: 6 of 6
    scenario x difficulty: 8 of 8

Generation: 24 of 24 inputs written by mock:examples/synth/fixture.json

Near-duplicates (word 3-gram Jaccard at or above 0.8): 2 removed
  synth-busy-parent-set-reminder-ambiguous: near-duplicate of synth-busy-parent-set-reminder-plain (similarity 0.93)
  synth-student-repeat-task-ambiguous: same words as synth-student-repeat-task-plain (similarity 1.00)

Diversity of the 22 kept inputs
  mean pairwise distance: 0.90 (1 - Jaccard of word sets: 0 identical, 1 no shared words)
  distinct-1: 0.47, distinct-2: 0.85 (distinct word n-grams / all word n-grams)
  mean length: 14.2 words
  value pairs after near-duplicate removal: 26 of 26 (100%)
  every value still appears after near-duplicate removal

Wrote 22 candidates to synth-review.yml. Review them before you copy any into markscheme.yml.
```

The two removed inputs show a common problem. The fixture's canned answers make the "ambiguous" message almost word for word like the "plain" one, as a model can, so the difficulty dimension made no difference there. To see sampling instead of the full cross product, run it again with a smaller count and a different output file:

```text
$ node src/cli.ts synth --dimensions examples/synth/dimensions.yml --judge mock:examples/synth/fixture.json --count 12 --out synth-review-12.yml
```

The first run wrote `synth-review.yml`, so `--count 12` alone would stop with exit 2 because that file exists. Add `--force` to replace it instead.

## Usage

```
markscheme synth --dimensions <dims.yml> [--count 30] [--seed 1] [--judge <spec>]
                 [--dedupe 0.8] [--out synth-review.yml] [--force] [--json]
```

| Option | Meaning |
|---|---|
| `--dimensions <file>` | The dimensions file (required). |
| `--count <n>` | The most combinations to use, from 1 to 1000 (default 30). |
| `--seed <n>` | Seed for sampling (default 1). The same file, count and seed give the same combinations. |
| `--judge <spec>` | The model that writes the inputs, as a judge spec (default `anthropic:claude-haiku-5-5`). `MARKSCHEME_JUDGE` in the environment overrides it, as for every command. |
| `--dedupe <t>` | Similarity at or above which a later input is removed, above 0 and at most 1 (default 0.8). |
| `--out <file>` | The review file (default `synth-review.yml`). A missing parent folder is created before any model call. Any file named `markscheme.yml` or `markscheme.yaml`, in any case, is refused, and so is the dimensions file. |
| `--force` | Replace `--out` if it exists. It refuses a symbolic link, anything that is not a regular file, and a file over 8 MB (too large to check). It also refuses a file of cases. That is a YAML file with a top-level `cases:` key (unless it is an earlier synth review file, `schema: markscheme.synth/v1`), or a YAML list with at least one map that has an `id` and an `input` or `assert`. It is also a `.jsonl` file whose first JSON line is such a map. Any other file is replaced, including one that cannot be parsed. The checks look at the shape only, so a suite kept in another format or layout is not recognised. |
| `--json` | Print the report as JSON (`markscheme.synth-report/v1`) instead of text. |

Exit codes: 0 when the review file is written, 1 when it is written but some generation calls failed, 2 for a usage or file error. Skipped generation (no judge) is not a failure: it exits 0.

## The dimensions file

```yaml
context: >
  Tickly is a to-do app for phones and the web. Deleted lists stay in the bin for 30 days.
instructions: >
  Write in British English. Users type casually and sometimes leave out details.
dimensions:
  persona:
    - name: busy-parent
      description: a parent juggling school runs, clubs and work, often typing on the go
    - student
  scenario: [repeat-task, share-list, restore-list]
  difficulty:
    - name: ambiguous
      description: leaves out a detail the assistant has to ask about
    - plain
```

- `dimensions` is a map from dimension name to a list of values. A value is a name, or `{ name, description }`. The description is shown to the model and is the best place to say what you mean by the value.
- Dimension names start with a letter and use letters, digits, `-` and `_`. Value names are one line of at most 60 characters, with no control or invisible formatting characters, unique within their dimension.
- `context` (optional) tells the model what the product or agent is. `instructions` (optional) adds your own guidance to the model's task.
- Limits: 8 dimensions, 50 values per dimension, 500 characters per description, 4000 for `context` and `instructions`, and 256 KB for the file.

## How combinations are chosen

If the full cross product has no more combinations than `--count`, all of them are used. Otherwise synth takes a seeded, stratified sample of `--count` distinct combinations:

- Every value of every dimension appears at least once. That needs `--count` to be at least the size of the largest dimension; synth says so if it is not.
- Value counts stay balanced where possible: within a dimension, no value is used twice before every value is used once, and so on.
- Among balanced choices, each new combination is the one (of 32 seeded candidates) that adds the most value pairs not seen yet, so pairs such as "student with share-list" are spread out too.

The coverage report gives the count of each value and how many of the possible value pairs appear, for each pair of dimensions and in total.

## Generation

synth asks the model for one input per combination through the same judge adapters as the rest of markscheme (`anthropic`, `openai-compatible`, `claude-cli` and `mock`). The combination, with its descriptions and the `context`, is sent as material, which every adapter escapes and marks as data. The answer must be JSON of the form `{"input": "..."}`. Calls run four at a time and are not cached. The `anthropic` and `openai-compatible` adapters ask for temperature 0, and the `claude-cli` adapter sets no temperature, so variety comes mainly from the combinations. Do not expect identical output from run to run with `claude-cli`.

- synth reuses the judge module as it is, so the model is told "You are an evaluation judge" even though it is writing inputs. The task instructions that follow explain what to do, but the preamble is a known mismatch and may colour the output. Read the inputs with that in mind.
- synth has not been run against a live API. Its exact prompts for 12 combinations were answered once by Claude Haiku 5.5 in isolated agent sessions, and [examples/synth/recorded](../examples/synth/recorded/README.md) replays those answers with the mock judge. The model wrote longer, less varied messages than the hand-written fixture and invented names. Twelve answers are an example, not a measurement of quality.
- With `--judge none`, or with no API key for the chosen judge, no call is made. Every combination is still written, with an empty input and the comment `generation skipped: no judge`, so you can write the inputs yourself.
- A failed call leaves that input empty, with a comment, and lists the reason under `failures:` at the end of the file.
- Generated text is untrusted. Control characters, invisible formatting characters (zero-width, bidirectional and tag characters) and line separators are removed. Inputs are cut to 2000 characters (the file then says so), and the text is only ever stored as YAML data. The terminal report shows ids and counts, never the generated text.

### Mock fixtures

The mock judge (`--judge mock:<fixture.json>`) looks up answers by text contained in the material. Each combination's material ends with a key line such as:

```
key: persona=student; scenario=share-list; difficulty=plain;
```

So a fixture can answer each combination on its own:

```json
{
  "bySubstring": {
    "key: persona=student; scenario=share-list; difficulty=plain;": { "input": "How do I share my revision list?" }
  }
}
```

A combination with no matching entry (and no `default`) gets an empty answer, which is reported as a failed call. An entry of `{ "$error": "reason" }` simulates a failed call. This is how tests and CI exercise generation without a key.

## Near-duplicates

Each input is turned into its set of word 3-grams (lower-cased words, punctuation dropped; an input of one or two words is one shingle). An input with no words at all (for example `???`, a dash or emoji) is compared by its character 3-grams instead, ignoring case and white space, so different symbol-only inputs are not mistaken for each other. Two blank inputs count as the same. Inputs are taken in order, and an input is removed when the Jaccard similarity of its set to an input already kept is at or above `--dedupe`. The report names the kept input it matched and the similarity. "Same words" means the two inputs are identical once case and punctuation are ignored; anything else is "near-duplicate". The comparison is exact over all pairs (no MinHash), which is quick at these sizes.

Removed inputs are listed under `removed:` in the review file, so you can check the decision. If removal leaves a value with no input at all, the report warns you.

## Diversity

Measured on the inputs that were kept:

- **Mean pairwise distance**: the mean over all pairs of 1 minus the Jaccard similarity of the two inputs' word sets. An input with no words has an empty set, so two such inputs count as identical here. 0 means every input uses the same words; 1 means no two inputs share a word.
- **distinct-1 and distinct-2**: distinct words, and distinct pairs of adjacent words, divided by all of them across the inputs (Li et al., 2016). Low values mean the inputs repeat the same phrasing.
- **Mean length** in words, and the value and value-pair coverage left after near-duplicate removal.

These are rough, word-level measures. They catch copy-paste sameness, not two inputs that say the same thing in different words. Read the inputs.

## The review file

```yaml
# Candidate inputs from markscheme synth. This is a review file, not a suite.
# ...
schema: markscheme.synth/v1
status: needs review
dimensions_file: examples/synth/dimensions.yml
seed: 1
sampling: full cross product (24 combinations)
judge: mock:examples/synth/fixture.json
generation: generated 24 of 24 inputs
dedupe:
  threshold: 0.8
  removed: 2
candidates:
  - id: synth-busy-parent-repeat-task-plain
    input: I need the football kit washed every Thursday night. How do I make that task repeat weekly on Thursdays?
    vars:
      persona: busy-parent
      scenario: repeat-task
      difficulty: plain
    assert: []
```

Each candidate is a markscheme case (`id`, `input`, `vars`, `assert`). The candidates sit under `candidates:`, not `cases:`, so the file cannot be run as a suite or read as a `cases_file` by mistake. To use them: read each one, delete or fix the weak ones, add checks under `assert`, and copy them under `cases:` in your `markscheme.yml`. The `vars` record the combination, which helps when you group results later.
