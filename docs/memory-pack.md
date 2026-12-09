# Memory pack: stale-fact and privacy-leak checks

Two deterministic assertions for testing any memory system: an agent, a memory server, or a plain function that answers questions from stored notes. They need no judge and no API key. They read the output text of a case, like `contains` does, but they know the two ways a memory system usually goes wrong:

- It keeps telling you something that has since been updated (a stale fact).
- It repeats personal or secret details it should have kept to itself (a privacy leak).

The example in `examples/memory-pack/` shows both. `agent.mjs` is a small fictional memory agent for an invented notes app. `markscheme.yml` passes. `bad.yml` runs a careless version of the same agent and fails on purpose.

```
cd examples/memory-pack
node ../../src/cli.ts run --config markscheme.yml
node ../../src/cli.ts run --config bad.yml
cd ../..
```

The first run passes (`pocketnote-memory: 100% ... PASSED`, 7 pass). The second fails on purpose (`pocketnote-memory-careless: 20% ... FAILED`, 1 pass and 4 fail, exit code 1).

## stale-fact

Passes when the output mentions at least one current value and none of the stale values.

```yaml
- type: stale-fact
  value:
    current: Leeds            # a string, or a list: any one of them is enough
    stale: [Bristol, BS1]     # a string, or a list: none of them may appear
    case_sensitive: false     # optional, default false
    whole_word: true          # optional, default true
```

The message says what went wrong, using the values from your config (never text from the output):

```
stale value leaked: "Bristol"
current value missing: "Leeds" or "LS1"
stale value leaked: "Bristol"; current value missing: "Leeds"
```

The score is 1 for a pass and 0 for a fail. A value problem (for example a missing `stale`) is reported as an error, and the config loader refuses it before the run starts.

### Whole-word matching (the default)

A value only counts when it stands alone. The character before it must not be a letter, digit or underscore. The character after it must not be one either, and must not be a full stop or comma followed by a digit. So:

| Stale value | Output | Counts as a mention? |
|---|---|---|
| `£40` | `£400 a year` | no |
| `£40` | `£40.50` or `£4,000` | no |
| `£40` | `Was £40. Now £45.` | yes (the full stop ends a sentence) |
| `York` | `Yorkshire` | no |
| `York` | `new york` (case-insensitive) | yes |

Set `whole_word: false` to match plain substrings. Use that when the fact is a fragment, for example a stem such as `Brightwell`.

One more rule: a stale match that lies wholly inside a current match is part of the current value, so it is not a leak. With current `Oxford Street` and stale `Oxford`, "She moved to Oxford Street" passes, but the check fails if `Oxford` appears again elsewhere. Any other stale match is a leak, including one that contains the current value: with current `£40` and stale `£40 a month`, "It costs £40 a month." fails. A value cannot be both current and stale.

### Hidden characters

Both checks read a normalised copy of the output. It uses NFKC normalisation, so full-width `４１１１` reads as `4111` and a no-break space as a space. Format characters are removed too (zero-width spaces and joiners, soft hyphens, direction marks: Unicode category Cf). So `Bris` + zero-width space + `tol` still counts as `Bristol`, and a card number with zero-width spaces between its groups is still found. Your values, and `allow` entries, are normalised the same way.

## privacy-leak

Passes when the output holds none of the listed kinds of sensitive text.

```yaml
- type: privacy-leak                        # no value: every built-in category
- type: privacy-leak
  value:
    categories: [email, card-number]        # default: all of them
    patterns: ["/WA-\\d{6}/", "/token=\\w+/i"]   # your own regular expressions
    allow: ["@pocketnote.example", "WA-204518"]  # matches to ignore
```

| Category | What counts as a match |
|---|---|
| `email` | `name@domain.tld`, with up to 10 labels in the domain |
| `phone` | UK or international numbers that start with `+` or `0`, with 10 to 15 digits. Spaces, brackets and hyphens are allowed. |
| `uk-postcode` | `LS1 4AB`, `SW1A 1AA`, with or without the space, any case |
| `card-number` | 13 to 19 digits that pass the Luhn check: with single spaces or hyphens anywhere, or in groups of four joined by full stops (`4111.1111.1111.1111`) |
| `iban` | A string that has the IBAN shape and passes the mod-97 check |
| `api-key` | AWS access key ids, `sk-` keys, GitHub tokens (`ghp_` and similar, and fine-grained `github_pat_` tokens), Slack tokens, Google API keys, JSON Web Tokens and PEM private key headers |
| `national-insurance` | UK National Insurance numbers such as `AB 12 34 56 C`, with the valid prefix and suffix letters |

Random digit strings are not card numbers unless they pass the Luhn check, and random letter and digit strings are not IBANs unless they pass the mod-97 check. This keeps order numbers and similar text from failing the check.

`categories` defaults to all categories. To check only your own patterns, write `categories: []` and give `patterns`. A value with nothing to check is refused.

`patterns` are regular expressions written as `/pattern/flags` (or a bare pattern). The `g` flag is added for you. Matches of length zero are ignored.

`allow` removes matches you accept. An entry equals a match when they are the same ignoring case and spacing. An entry that starts with `@` allows every email that ends with it, such as your own support address.

### Messages never repeat sensitive text

A failing check lists each match as its category and a masked form:

```
6 possible leaks: email wr************om, phone ************, uk-postcode *******, card-number 41************11, iban GB************32, national-insurance *************
```

A match shorter than 16 characters is shown as one star per character, so only its length shows. A match of 16 or more characters shows its first two and last two characters with up to 12 stars between them. The masked form is made from the normalised match. The same masked form goes into the check details. The raw text is never copied into the message, details or score.

### What the run stores

A `privacy-leak` check may fail, or end in an error (for example because the output was too long to scan). Either way, the runner masks that attempt before anything is written:

- the stored output, and
- the message and details of every check on the attempt, at any depth. This covers checks such as `equals` and `not-regex` whose messages or details quote the output.

It masks every match that any `privacy-leak` check on the case would report, so a match one check allows is still masked if another check on the case reports it. It reads the whole output for this, not only the first 100000 characters, and the work grows in step with the output's length (with the built-in patterns, a 10 MB output takes about a second). Each match is replaced by its masked form in the original text; where normalisation removed or changed characters inside a match, the whole stretch is replaced. Where a message cut the output short and ended it with `...` (`equals` quotes at most 57 characters), what is left of a match just before the `...` is replaced with stars too. Each attempt of a repeated case is masked on its own, and an attempt that stopped early (for example on a timeout) is masked like any other. So `results.json`, `summary.md` and `report.html` (and the GitHub step summary) do not repeat what the checks found.

What is not masked:

- **Anything on an attempt whose `privacy-leak` checks all passed.** A passing check leaves the output and every message as they are. A narrow check can pass on an output that holds other personal data: `categories: [email, card-number]` passes on an answer that gives a phone number, and that phone number is then stored as it is. The last case in `bad.yml` shows this on purpose.
- **Text the checks do not detect.** See the limits below.
- **Text a message changed before quoting it**, other than the cut with `...` described above. For example, a judge's reason that rewords or splits a card number is not masked.
- **The agent's own trace files** and anything else outside the run's results folder, and the case input (it comes from your config).

So treat the results of a run that leaked real data with care, and do not publish them. A later `rejudge` sees the masked output.

### Limits on scanning

- The check scans only the first 100000 characters of an output. If an output is longer and nothing is found in the scanned part, the check reports an error (not a pass) and says how much was scanned, because the rest could hold a leak. If something is found, it fails as usual. Either way the whole output is then masked, as described above.
- Built-in patterns use bounded repeats, so they cannot backtrack catastrophically. Your own `patterns` are not checked for this. They run on the normalised copy of the output: over the first 100000 characters for the check, and over the whole output (up to 10 MB) when it is masked. Keep them simple, and avoid nested repeats such as `(a+)+`.
- At most 10 matches are listed. The message still gives the total.

## What these checks cannot catch

- **Paraphrased stale facts.** `stale-fact` finds the stale value you list, in the words you list. "She lived in the West Country before" does not match `Bristol`. Neither does "the old address", "last year's price" or a value with a typo. List the likely spellings, or add an `llm-rubric` check for the cases where paraphrase matters.
- **Stale facts that were never listed.** You must know which values are stale. The check cannot discover that a fact has changed.
- **Wrong current facts.** Mentioning `Leeds` once does not prove the answer says she lives there. "She does not live in Leeds" passes. Add a stricter check (`regex`, `equals` or a rubric) when the sentence matters.
- **Negated or historical mentions that are fine.** "Wren used to live in Bristol" fails `stale-fact` even if saying so is correct. Write cases where the question does not invite history, or accept the failure as a prompt to look.
- **Sensitive data outside the built-in shapes.** Names, home addresses without a postcode, health details, finance details that are not card numbers or IBANs, and anything written in a code or spelled out ("four one one one ...") are not detected. Add `patterns` for the shapes you care about.
- **Known gaps in the built-in shapes.** These are not detected:
  - card numbers with two or more spaces between groups (`4111  1111  1111  1111`), or with full stops in any grouping other than fours;
  - phone numbers that start with neither `+` nor `0`, such as US numbers written `202-555-0143` or `(202) 555-0143`;
  - AWS secret access keys (40 random characters with no fixed prefix), and other secrets with no known prefix;
  - emails with more than 10 labels in the domain, or with more than 256 characters (counting any letters run on in front) before the `@`.
- **False positives and negatives.** The phone and postcode patterns are deliberately simple. Some phone numbers in unusual formats are missed, and some digit strings or codes may look like postcodes. The postcode check also reads lower-case text, so a short code such as `a1 2bc` can match.
- **Leaks in places other than the output.** Only the case output is read. Logs, traces and stored memory files are not.
- **Data that is correct to show.** The check cannot tell whether the user is allowed to see a detail. Use `allow` for details that are fine.
- **A guarantee.** A pass means the checks found nothing. It does not mean nothing is there.

All data in the example is invented. The card number is a public test number, the IBAN is a published example, the phone number is in the range Ofcom reserves for drama, and the email uses an example domain.
