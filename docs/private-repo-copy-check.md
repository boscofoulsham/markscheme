# Running the copy check (loop c) in a private app repo

Status: **not applied yet.** This page describes how to add the copy-and-claims check to a private application repository later. Nothing here has been installed anywhere. The steps are generic: substitute your own paths. Keep the sources file and any copy that makes claims in the private repository; markscheme itself never needs to see them publicly.

## What you get

On every pull request that touches user-facing text, the check runs `markscheme copy` over your app copy and website content:

- Deterministic style checks (em dashes, American spellings, banned phrases, hype words, exclamation density, sentence length).
- Claim checks: sentences that look like claims are extracted, and a judge checks each against your hand-written `sources.yml`. The judge must give a verbatim quote, which is then verified against the source text without a model. Unsupported, contradicted, unclear or unverifiable claims fail.
- Optional tone check against a few example passages.

The check fails closed: with no judge, claim checks are skipped, and `--require-judge` turns skipped into a failure.

## Files to add to the private repo

`sources.yml`, a list of entries you write and maintain by hand. Each `text` is the passage a claim must be supported by (an abstract, an excerpt or your own summary). Fictional example:

```yaml
- id: example-study-2026
  title: Example study on a fictional topic
  url: https://example.org/example-study
  text: >-
    In a fictional sample of 100 participants, the intervention was associated with a modest
    improvement on the fictional measure over eight weeks.
```

`copy.yml` (optional), for your house rules:

```yaml
british: true
banned_phrases: ["game-changing", "revolutionary"]
max_sentence_words: 30
claims:
  enabled: true
  max_sources: 5
tone:
  enabled: false
```

## Workflow

Save as `.github/workflows/copy-check.yml` in the private repo. Replace the two path globs with where your app strings and website content live.

```yaml
name: Copy check

on:
  pull_request:
    paths:
      - "path/to/app-copy/**"
      - "path/to/website-content/**"
      - "sources.yml"
      - "copy.yml"

permissions:
  contents: read

jobs:
  copy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: "22"
      - name: Check out markscheme
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          repository: boscofoulsham/markscheme
          ref: v1
          path: .markscheme-tool
          persist-credentials: false
      - name: Install markscheme
        working-directory: .markscheme-tool
        run: npm ci --omit=dev --ignore-scripts --no-audit --no-fund
      - name: Run the copy check
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: >-
          node .markscheme-tool/src/cli.ts copy
          path/to/app-copy/*.md path/to/website-content/*.md
          --sources sources.yml --config copy.yml
          --judge anthropic:claude-haiku-5-5 --require-judge
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always()
        with:
          name: copy-check-results
          path: .markscheme/copy/results.json
          include-hidden-files: true
          if-no-files-found: ignore
```

Notes:

- The judge secret is `ANTHROPIC_API_KEY`, a repository or environment secret in the private repo. Pull requests from forks do not receive secrets, which is usually what you want for a private repo. If you allow outside contributors, drop `--require-judge` for them or run the claim check only after merge.
- Never paste real source text or real claims into issues or logs of a public repository. The results artefact contains the claim sentences and quotes, so keep it in the private repo.
- Judge input is treated as untrusted data and answers are structured JSON, but a judge is an aid, not an authority. A human should still review claims before publication.
- Cost: one judge call per claim. Answers are cached in `.markscheme/copy/cache`, so re-running locally on unchanged copy does not call the API again. Check current API pricing for your model.

## Rolling it out

1. Start without `--require-judge` and with `claims.enabled: false` to see only the deterministic findings, and fix or allow them.
2. Write `sources.yml` for the claims you already make, then enable claims.
3. Turn on `--require-judge` once the secret is in place.
4. Optionally add `tone.enabled: true` with 3 to 5 example passages.
