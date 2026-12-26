# Bench: bench-example

- 6 of 8 arms were measured on 36 cases, 1 attempt each; astra was skipped (codex CLI is not installed); gemini was skipped (gemini CLI is not installed).
- There was no clear difference in quality between any two arms over all cases.
- That does not show the arms are equal: the smallest gap in quality these cases had an 80% chance of showing is 0.39 (about 14 of 36 cases lost); within one kind, 0.88.
- Clearly faster: opus than sonnet-high; sonnet than sonnet-high; sonnet-low than haiku, sonnet-high and haiku-skill. Clearly fewer tokens: opus than sonnet, haiku, sonnet-low, sonnet-high and haiku-skill; sonnet-low than sonnet, haiku and sonnet-high; sonnet than sonnet-high.

## Arms

| arm | what | status | quality | time | errors | input tokens (all) | of which cached | output tokens |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| opus | claude, claude-opus-5-6 | complete 36/36 | 0.97 (0.86 to 1.00) | 5.8 s (4.5 s to 7.3 s) | 0 | 8254 (5774 to 11654) | 6760 (4466 to 9924) | 602 (429 to 828) |
| sonnet | claude, claude-sonnet-5-6 | complete 36/36 | 0.99 (0.89 to 1.00) | 5.8 s (4.7 s to 7.1 s) | 0 | 10452 (7101 to 15064) | 9431 (6270 to 13727) | 612 (442 to 837) |
| haiku | claude, claude-haiku-5-5 | complete 36/36 | 0.94 (0.81 to 0.98) | 7.6 s (5.8 s to 10.6 s) | 0 | 10459 (7325 to 14740) | 9598 (6631 to 13656) | 1714 (1217 to 2630) |
| sonnet-low | claude, claude-sonnet-5-6, effort low | complete 36/36 | 0.99 (0.89 to 1.00) | 5.3 s (4.3 s to 6.6 s) | 0 | 9971 (6816 to 14300) | 8703 (5788 to 12843) | 540 (383 to 744) |
| sonnet-high | claude, claude-sonnet-5-6, effort high | complete 36/36 | 0.97 (0.86 to 1.00) | 7.1 s (5.7 s to 9.0 s) | 0 | 11085 (7411 to 16511) | 9986 (6456 to 15012) | 830 (621 to 1167) |
| haiku-skill | claude, claude-haiku-5-5, with skill | complete 36/36 | 1.00 (0.90 to 1.00) | 7.3 s (5.8 s to 10.1 s) | 0 | 10331 (7248 to 14859) | 8627 (5700 to 12857) | 1605 (1180 to 2462) |
| astra | codex, gpt-6.3-astra | skipped | n/a | n/a | n/a | n/a | n/a | n/a |
| gemini | gemini, default model | skipped | n/a | n/a | n/a | n/a | n/a | n/a |

Means over cases, with a 95% interval in brackets from 6 cases up. Each interval is for its own figure and is not adjusted for looking at many pairs.
Token counts are not comparable between labs: each tool counts in its own way. Compare them only within one lab.

## Problems

`choose` will not pick an arm for a kind it is listed with here:

- astra, every kind: none of the 12 attempts were made (codex CLI is not installed)
- gemini, every kind: none of the 12 attempts were made (gemini CLI is not installed)

## Clear differences between pairs

| cases of | measure | pair | shared cases | difference | adjusted p |
| --- | --- | --- | --- | --- | --- |
| all cases | time | opus better than sonnet-high | 36 | -1.4 s (-2.0 s to -0.8 s) | 0.001 |
| all cases | time | sonnet better than sonnet-high | 36 | -1.4 s (-2.0 s to -0.7 s) | 0.001 |
| all cases | time | sonnet-low better than haiku | 36 | -2.2 s (-3.8 s to -0.7 s) | 0.029 |
| all cases | time | sonnet-low better than sonnet-high | 36 | -1.8 s (-2.6 s to -1.0 s) | 0.001 |
| all cases | time | sonnet-low better than haiku-skill | 36 | -2.0 s (-3.4 s to -0.5 s) | 0.044 |
| all cases | tokens | opus better than sonnet | 36 | -2208 (-3815 to -601) | 0.001 |
| all cases | tokens | opus better than haiku | 36 | -3317 (-4498 to -2137) | 0.001 |
| all cases | tokens | opus better than sonnet-low | 36 | -1655 (-2954 to -356) | 0.001 |
| all cases | tokens | opus better than sonnet-high | 36 | -3059 (-5031 to -1087) | 0.001 |
| all cases | tokens | opus better than haiku-skill | 36 | -3080 (-4155 to -2005) | 0.001 |
| all cases | tokens | sonnet-low better than sonnet | 36 | -553 (-1246 to 140) | 0.003 |
| all cases | tokens | sonnet better than sonnet-high | 36 | -851 (-2023 to 320) | 0.001 |
| all cases | tokens | sonnet-low better than haiku | 36 | -1663 (-2758 to -567) | 0.013 |
| all cases | tokens | sonnet-low better than sonnet-high | 36 | -1404 (-2755 to -54) | 0.001 |

Where an interval crosses zero, nearly every case leans the same way but a few large ones decide the mean, so its size is uncertain.

Time and tokens within one kind:

- debug, faster: sonnet than sonnet-high; sonnet-low than sonnet-high
- debug, fewer tokens: opus than sonnet, haiku, sonnet-low, sonnet-high and haiku-skill; sonnet than sonnet-high; sonnet-low than sonnet-high
- extract, faster: opus than haiku; sonnet than sonnet-high
- extract, fewer tokens: opus than sonnet, haiku, sonnet-low, sonnet-high and haiku-skill; sonnet than haiku, sonnet-high and haiku-skill; sonnet-low than haiku, sonnet-high and haiku-skill; sonnet-high than haiku and haiku-skill
- rewrite, faster: opus than haiku-skill; sonnet than haiku-skill; sonnet-low than sonnet-high and haiku-skill; sonnet-high than haiku-skill
- rewrite, fewer tokens: opus than sonnet, haiku, sonnet-low, sonnet-high and haiku-skill; sonnet than haiku, sonnet-high and haiku-skill; sonnet-low than sonnet, haiku, sonnet-high and haiku-skill; sonnet-high than haiku and haiku-skill; haiku than haiku-skill

No clear difference: 60 of 60 for quality, 46 of 60 for time and 16 of 60 for tokens, counting each pair over all cases and within each of 3 kinds. They are in bench.json.
Sign-flip test on shared cases, p adjusted by Holm over the pairs for each measure. Time and tokens use only cases that both arms answered.

## Notes

- haiku-skill: the skill's SKILL.md text was placed in the prompt; other files of the skill were not provided
