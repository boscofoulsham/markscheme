# Bench: bench-example

36 cases, 1 attempt each, seed 1. Means over cases with 95% intervals that resample whole cases. An interval of zero width means every case gave the same figure, not that the figure is certain.

## Arms

| arm | what | status | attempts | quality | time | input tokens (all) | of which cached | output tokens |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| opus | claude, claude-opus-5-6 | complete | 36/36 | 0.97 &#91;0.92, 1.00&#93; | 5.9 s &#91;4.5 s, 7.3 s&#93; | 8512 &#91;5807, 11436&#93; | 6989 &#91;4522, 9692&#93; | 614 &#91;429, 808&#93; |
| sonnet | claude, claude-sonnet-5-6 | complete | 36/36 | 0.97 &#91;0.91, 1.00&#93; | 5.9 s &#91;4.7 s, 7.1 s&#93; | 10685 &#91;7140, 14543&#93; | 9662 &#91;6304, 13311&#93; | 609 &#91;434, 790&#93; |
| haiku | claude, claude-haiku-5-5 | complete | 36/36 | 0.97 &#91;0.91, 1.00&#93; | 7.8 s &#91;5.7 s, 10.1 s&#93; | 11381 &#91;7610, 15318&#93; | 10402 &#91;6924, 14086&#93; | 1756 &#91;1177, 2387&#93; |
| sonnet-low | claude, claude-sonnet-5-6, effort low | complete | 36/36 | 0.97 &#91;0.91, 1.00&#93; | 5.3 s &#91;4.2 s, 6.4 s&#93; | 9945 &#91;6637, 13372&#93; | 8697 &#91;5520, 11969&#93; | 531 &#91;373, 697&#93; |
| sonnet-high | claude, claude-sonnet-5-6, effort high | complete | 36/36 | 0.94 &#91;0.86, 1.00&#93; | 7.1 s &#91;5.7 s, 8.6 s&#93; | 11059 &#91;7194, 15290&#93; | 9979 &#91;6361, 13923&#93; | 825 &#91;602, 1074&#93; |
| haiku-skill | claude, claude-haiku-5-5, with skill | complete | 36/36 | 1.00 &#91;1.00, 1.00&#93; | 7.5 s &#91;5.7 s, 9.4 s&#93; | 10914 &#91;7250, 14916&#93; | 9169 &#91;5707, 12977&#93; | 1633 &#91;1143, 2181&#93; |
| astra | codex, gpt-6.3-astra | skipped: codex CLI is not installed | 0/36 | n/a | n/a | n/a | n/a | n/a |
| gemini | gemini, default model | skipped: gemini CLI is not installed | 0/36 | n/a | n/a | n/a | n/a | n/a |

Token counts are not comparable between labs: each tool counts in its own way. Compare them only within one lab.

## Notes

- haiku-skill: the skill's SKILL.md text was placed in the prompt; other files of the skill were not provided

## Paired differences: all cases

Shared cases only. Sign-flip test, p adjusted by Holm over the pairs of arms for each measure. "Could have shown" is the difference these cases had about an 80% chance of detecting.

| pair | measure | cases | difference | adjusted p | verdict | could have shown |
| --- | --- | --- | --- | --- | --- | --- |
| sonnet minus opus | quality | 36 | -0.01 &#91;-0.09, 0.07&#93; | 1.000 | no clear difference | 0.15 |
| haiku minus opus | quality | 36 | -0.01 &#91;-0.09, 0.07&#93; | 1.000 | no clear difference | 0.15 |
| sonnet-low minus opus | quality | 36 | -0.01 &#91;-0.09, 0.07&#93; | 1.000 | no clear difference | 0.15 |
| sonnet-high minus opus | quality | 36 | -0.03 &#91;-0.08, 0.00&#93; | 1.000 | no clear difference | 0.10 |
| haiku-skill minus opus | quality | 36 | 0.03 &#91;0.00, 0.08&#93; | 1.000 | no clear difference | 0.10 |
| haiku minus sonnet | quality | 36 | 0.00 &#91;-0.08, 0.08&#93; | 1.000 | no clear difference | 0.15 |
| sonnet-low minus sonnet | quality | 36 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.10 |
| sonnet-high minus sonnet | quality | 36 | -0.02 &#91;-0.08, 0.02&#93; | 1.000 | no clear difference | 0.11 |
| haiku-skill minus sonnet | quality | 36 | 0.03 &#91;0.00, 0.09&#93; | 1.000 | no clear difference | 0.11 |
| sonnet-low minus haiku | quality | 36 | 0.00 &#91;-0.08, 0.08&#93; | 1.000 | no clear difference | 0.15 |
| sonnet-high minus haiku | quality | 36 | -0.02 &#91;-0.13, 0.07&#93; | 1.000 | no clear difference | 0.18 |
| haiku-skill minus haiku | quality | 36 | 0.03 &#91;0.00, 0.09&#93; | 1.000 | no clear difference | 0.11 |
| sonnet-high minus sonnet-low | quality | 36 | -0.02 &#91;-0.08, 0.02&#93; | 1.000 | no clear difference | 0.11 |
| haiku-skill minus sonnet-low | quality | 36 | 0.03 &#91;0.00, 0.09&#93; | 1.000 | no clear difference | 0.11 |
| haiku-skill minus sonnet-high | quality | 36 | 0.06 &#91;0.00, 0.14&#93; | 1.000 | no clear difference | 0.15 |
| sonnet minus opus | time | 36 | -0.0 s &#91;-0.6 s, 0.5 s&#93; | 1.000 | no clear difference | 1.1 s |
| haiku minus opus | time | 36 | 1.9 s &#91;0.7 s, 3.3 s&#93; | 0.045 | opus is better | 2.6 s |
| sonnet-low minus opus | time | 36 | -0.6 s &#91;-1.2 s, -0.0 s&#93; | 0.307 | no clear difference | 1.2 s |
| sonnet-high minus opus | time | 36 | 1.2 s &#91;0.6 s, 1.9 s&#93; | 0.017 | opus is better | 1.3 s |
| haiku-skill minus opus | time | 36 | 1.6 s &#91;0.4 s, 2.9 s&#93; | 0.098 | no clear difference | 2.5 s |
| haiku minus sonnet | time | 36 | 1.9 s &#91;0.6 s, 3.4 s&#93; | 0.071 | no clear difference | 2.8 s |
| sonnet-low minus sonnet | time | 36 | -0.6 s &#91;-0.9 s, -0.2 s&#93; | 0.071 | no clear difference | 0.8 s |
| sonnet-high minus sonnet | time | 36 | 1.3 s &#91;0.7 s, 2.0 s&#93; | 0.001 | sonnet is better | 1.3 s |
| haiku-skill minus sonnet | time | 36 | 1.6 s &#91;0.4 s, 2.9 s&#93; | 0.098 | no clear difference | 2.5 s |
| sonnet-low minus haiku | time | 36 | -2.5 s &#91;-4.0 s, -1.1 s&#93; | 0.010 | sonnet-low is better | 3.0 s |
| sonnet-high minus haiku | time | 36 | -0.7 s &#91;-2.0 s, 0.7 s&#93; | 1.000 | no clear difference | 2.6 s |
| haiku-skill minus haiku | time | 36 | -0.3 s &#91;-1.0 s, 0.4 s&#93; | 1.000 | no clear difference | 1.4 s |
| sonnet-high minus sonnet-low | time | 36 | 1.8 s &#91;1.2 s, 2.6 s&#93; | 0.001 | sonnet-low is better | 1.4 s |
| haiku-skill minus sonnet-low | time | 36 | 2.2 s &#91;0.9 s, 3.6 s&#93; | 0.021 | sonnet-low is better | 2.7 s |
| haiku-skill minus sonnet-high | time | 36 | 0.3 s &#91;-0.8 s, 1.5 s&#93; | 1.000 | no clear difference | 2.3 s |
| sonnet minus opus | tokens | 36 | 2168 &#91;851, 3759&#93; | 0.001 | opus is better | 3001 |
| haiku minus opus | tokens | 36 | 4011 &#91;2668, 5476&#93; | 0.001 | opus is better | 2833 |
| sonnet-low minus opus | tokens | 36 | 1350 &#91;52, 2855&#93; | 0.374 | no clear difference | 2716 |
| sonnet-high minus opus | tokens | 36 | 2758 &#91;883, 4837&#93; | 0.068 | no clear difference | 3907 |
| haiku-skill minus opus | tokens | 36 | 3421 &#91;2312, 4708&#93; | 0.001 | opus is better | 2345 |
| haiku minus sonnet | tokens | 36 | 1844 &#91;597, 3094&#93; | 0.050 | no clear difference | 2485 |
| sonnet-low minus sonnet | tokens | 36 | -818 &#91;-1633, -68&#93; | 0.002 | sonnet-low is better | 1601 |
| sonnet-high minus sonnet | tokens | 36 | 590 &#91;-467, 2032&#93; | 1.000 | no clear difference | 2426 |
| haiku-skill minus sonnet | tokens | 36 | 1253 &#91;-46, 2638&#93; | 0.394 | no clear difference | 2629 |
| sonnet-low minus haiku | tokens | 36 | -2661 &#91;-4285, -1279&#93; | 0.002 | sonnet-low is better | 3016 |
| sonnet-high minus haiku | tokens | 36 | -1254 &#91;-3243, 755&#93; | 1.000 | no clear difference | 3922 |
| haiku-skill minus haiku | tokens | 36 | -590 &#91;-1754, 574&#93; | 1.000 | no clear difference | 2379 |
| sonnet-high minus sonnet-low | tokens | 36 | 1408 &#91;389, 2867&#93; | 0.001 | sonnet-low is better | 2511 |
| haiku-skill minus sonnet-low | tokens | 36 | 2071 &#91;600, 3853&#93; | 0.075 | no clear difference | 3290 |
| haiku-skill minus sonnet-high | tokens | 36 | 663 &#91;-1347, 2734&#93; | 1.000 | no clear difference | 3998 |

## Paired differences: kind debug

Shared cases only. Sign-flip test, p adjusted by Holm over the pairs of arms for each measure. "Could have shown" is the difference these cases had about an 80% chance of detecting.

| pair | measure | cases | difference | adjusted p | verdict | could have shown |
| --- | --- | --- | --- | --- | --- | --- |
| sonnet minus opus | quality | 12 | -0.08 &#91;-0.25, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku minus opus | quality | 12 | -0.08 &#91;-0.25, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus opus | quality | 12 | -0.08 &#91;-0.25, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus opus | quality | 12 | -0.08 &#91;-0.25, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus opus | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku minus sonnet | quality | 12 | 0.00 &#91;-0.25, 0.25&#93; | 1.000 | no clear difference | 0.46 |
| sonnet-low minus sonnet | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus sonnet | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus haiku | quality | 12 | 0.00 &#91;-0.25, 0.25&#93; | 1.000 | no clear difference | 0.46 |
| sonnet-high minus haiku | quality | 12 | 0.00 &#91;-0.25, 0.25&#93; | 1.000 | no clear difference | 0.46 |
| haiku-skill minus haiku | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus sonnet-low | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet-low | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet-high | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| sonnet minus opus | time | 12 | -0.1 s &#91;-1.2 s, 1.0 s&#93; | 1.000 | no clear difference | 2.2 s |
| haiku minus opus | time | 12 | -0.1 s &#91;-1.2 s, 1.2 s&#93; | 1.000 | no clear difference | 2.4 s |
| sonnet-low minus opus | time | 12 | -0.9 s &#91;-2.4 s, 0.3 s&#93; | 1.000 | no clear difference | 2.8 s |
| sonnet-high minus opus | time | 12 | 1.0 s &#91;-0.6 s, 2.5 s&#93; | 1.000 | no clear difference | 3.1 s |
| haiku-skill minus opus | time | 12 | -1.2 s &#91;-1.9 s, -0.6 s&#93; | 0.082 | no clear difference | 1.3 s |
| haiku minus sonnet | time | 12 | 0.0 s &#91;-1.8 s, 2.1 s&#93; | 1.000 | no clear difference | 3.9 s |
| sonnet-low minus sonnet | time | 12 | -0.7 s &#91;-1.7 s, 0.1 s&#93; | 1.000 | no clear difference | 1.9 s |
| sonnet-high minus sonnet | time | 12 | 1.1 s &#91;0.1 s, 2.4 s&#93; | 0.598 | no clear difference | 2.2 s |
| haiku-skill minus sonnet | time | 12 | -1.1 s &#91;-2.2 s, 0.0 s&#93; | 1.000 | no clear difference | 2.2 s |
| sonnet-low minus haiku | time | 12 | -0.8 s &#91;-2.8 s, 1.0 s&#93; | 1.000 | no clear difference | 3.8 s |
| sonnet-high minus haiku | time | 12 | 1.1 s &#91;-1.4 s, 3.4 s&#93; | 1.000 | no clear difference | 4.8 s |
| haiku-skill minus haiku | time | 12 | -1.1 s &#91;-2.2 s, -0.2 s&#93; | 0.598 | no clear difference | 2.1 s |
| sonnet-high minus sonnet-low | time | 12 | 1.8 s &#91;0.8 s, 3.3 s&#93; | 0.051 | no clear difference | 2.4 s |
| haiku-skill minus sonnet-low | time | 12 | -0.3 s &#91;-1.5 s, 1.0 s&#93; | 1.000 | no clear difference | 2.4 s |
| haiku-skill minus sonnet-high | time | 12 | -2.2 s &#91;-4.0 s, -0.5 s&#93; | 0.470 | no clear difference | 3.5 s |
| sonnet minus opus | tokens | 12 | 5727 &#91;2019, 9657&#93; | 0.019 | opus is better | 7826 |
| haiku minus opus | tokens | 12 | 8332 &#91;5357, 11050&#93; | 0.007 | opus is better | 5776 |
| sonnet-low minus opus | tokens | 12 | 3430 &#91;-560, 7824&#93; | 0.580 | no clear difference | 7870 |
| sonnet-high minus opus | tokens | 12 | 6996 &#91;1864, 12689&#93; | 0.199 | no clear difference | 10511 |
| haiku-skill minus opus | tokens | 12 | 6227 &#91;3525, 9104&#93; | 0.007 | opus is better | 5659 |
| haiku minus sonnet | tokens | 12 | 2605 &#91;-960, 6134&#93; | 1.000 | no clear difference | 7155 |
| sonnet-low minus sonnet | tokens | 12 | -2297 &#91;-4648, -35&#93; | 0.580 | no clear difference | 4492 |
| sonnet-high minus sonnet | tokens | 12 | 1269 &#91;-2016, 5576&#93; | 1.000 | no clear difference | 7417 |
| haiku-skill minus sonnet | tokens | 12 | 500 &#91;-3045, 4448&#93; | 1.000 | no clear difference | 7744 |
| sonnet-low minus haiku | tokens | 12 | -4902 &#91;-9392, -941&#93; | 0.317 | no clear difference | 8359 |
| sonnet-high minus haiku | tokens | 12 | -1336 &#91;-7243, 5246&#93; | 1.000 | no clear difference | 11903 |
| haiku-skill minus haiku | tokens | 12 | -2105 &#91;-5572, 1365&#93; | 1.000 | no clear difference | 6977 |
| sonnet-high minus sonnet-low | tokens | 12 | 3566 &#91;453, 7897&#93; | 0.019 | sonnet-low is better | 7123 |
| haiku-skill minus sonnet-low | tokens | 12 | 2797 &#91;-1781, 8194&#93; | 1.000 | no clear difference | 9845 |
| haiku-skill minus sonnet-high | tokens | 12 | -769 &#91;-6798, 5583&#93; | 1.000 | no clear difference | 12046 |

## Paired differences: kind extract

Shared cases only. Sign-flip test, p adjusted by Holm over the pairs of arms for each measure. "Could have shown" is the difference these cases had about an 80% chance of detecting.

| pair | measure | cases | difference | adjusted p | verdict | could have shown |
| --- | --- | --- | --- | --- | --- | --- |
| sonnet minus opus | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| haiku minus opus | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus opus | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus opus | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus opus | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| haiku minus sonnet | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus sonnet | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus sonnet | quality | 12 | -0.08 &#91;-0.25, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus haiku | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus haiku | quality | 12 | -0.08 &#91;-0.25, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus haiku | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus sonnet-low | quality | 12 | -0.08 &#91;-0.25, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet-low | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet-high | quality | 12 | 0.08 &#91;0.00, 0.25&#93; | 1.000 | no clear difference | 0.31 |
| sonnet minus opus | time | 12 | -0.5 s &#91;-1.4 s, 0.3 s&#93; | 0.901 | no clear difference | 1.7 s |
| haiku minus opus | time | 12 | 3.5 s &#91;1.0 s, 6.9 s&#93; | 0.041 | opus is better | 5.9 s |
| sonnet-low minus opus | time | 12 | -0.7 s &#91;-1.8 s, 0.2 s&#93; | 0.873 | no clear difference | 2.0 s |
| sonnet-high minus opus | time | 12 | 1.3 s &#91;0.4 s, 2.5 s&#93; | 0.189 | no clear difference | 2.1 s |
| haiku-skill minus opus | time | 12 | 2.3 s &#91;0.1 s, 5.4 s&#93; | 0.636 | no clear difference | 5.3 s |
| haiku minus sonnet | time | 12 | 4.0 s &#91;1.1 s, 7.6 s&#93; | 0.132 | no clear difference | 6.5 s |
| sonnet-low minus sonnet | time | 12 | -0.2 s &#91;-0.6 s, 0.2 s&#93; | 0.901 | no clear difference | 0.9 s |
| sonnet-high minus sonnet | time | 12 | 1.8 s &#91;0.7 s, 3.6 s&#93; | 0.007 | sonnet is better | 3.0 s |
| haiku-skill minus sonnet | time | 12 | 2.8 s &#91;0.3 s, 6.1 s&#93; | 0.431 | no clear difference | 5.8 s |
| sonnet-low minus haiku | time | 12 | -4.2 s &#91;-8.1 s, -1.1 s&#93; | 0.129 | no clear difference | 6.9 s |
| sonnet-high minus haiku | time | 12 | -2.1 s &#91;-5.1 s, 0.0 s&#93; | 0.636 | no clear difference | 5.0 s |
| haiku-skill minus haiku | time | 12 | -1.2 s &#91;-1.9 s, -0.5 s&#93; | 0.129 | no clear difference | 1.4 s |
| sonnet-high minus sonnet-low | time | 12 | 2.0 s &#91;0.6 s, 4.1 s&#93; | 0.051 | no clear difference | 3.5 s |
| haiku-skill minus sonnet-low | time | 12 | 3.0 s &#91;0.3 s, 6.6 s&#93; | 0.379 | no clear difference | 6.3 s |
| haiku-skill minus sonnet-high | time | 12 | 1.0 s &#91;-0.7 s, 3.5 s&#93; | 0.901 | no clear difference | 4.2 s |
| sonnet minus opus | tokens | 12 | 409 &#91;316, 513&#93; | 0.007 | opus is better | 198 |
| haiku minus opus | tokens | 12 | 2316 &#91;1293, 3598&#93; | 0.007 | opus is better | 2293 |
| sonnet-low minus opus | tokens | 12 | 335 &#91;216, 437&#93; | 0.007 | opus is better | 224 |
| sonnet-high minus opus | tokens | 12 | 709 &#91;505, 973&#93; | 0.007 | opus is better | 466 |
| haiku-skill minus opus | tokens | 12 | 2152 &#91;1257, 3318&#93; | 0.007 | opus is better | 2080 |
| haiku minus sonnet | tokens | 12 | 1907 &#91;891, 3170&#93; | 0.007 | sonnet is better | 2264 |
| sonnet-low minus sonnet | tokens | 12 | -74 &#91;-139, -14&#93; | 0.082 | no clear difference | 126 |
| sonnet-high minus sonnet | tokens | 12 | 300 &#91;102, 598&#93; | 0.007 | sonnet is better | 508 |
| haiku-skill minus sonnet | tokens | 12 | 1744 &#91;850, 2902&#93; | 0.007 | sonnet is better | 2056 |
| sonnet-low minus haiku | tokens | 12 | -1981 &#91;-3282, -933&#93; | 0.007 | sonnet-low is better | 2354 |
| sonnet-high minus haiku | tokens | 12 | -1607 &#91;-2684, -734&#93; | 0.007 | sonnet-high is better | 1947 |
| haiku-skill minus haiku | tokens | 12 | -163 &#91;-366, 45&#93; | 0.166 | no clear difference | 417 |
| sonnet-high minus sonnet-low | tokens | 12 | 374 &#91;126, 730&#93; | 0.007 | sonnet-low is better | 604 |
| haiku-skill minus sonnet-low | tokens | 12 | 1817 &#91;876, 3043&#93; | 0.007 | sonnet-low is better | 2151 |
| haiku-skill minus sonnet-high | tokens | 12 | 1444 &#91;722, 2432&#93; | 0.007 | sonnet-high is better | 1715 |

## Paired differences: kind rewrite

Shared cases only. Sign-flip test, p adjusted by Holm over the pairs of arms for each measure. "Could have shown" is the difference these cases had about an 80% chance of detecting.

| pair | measure | cases | difference | adjusted p | verdict | could have shown |
| --- | --- | --- | --- | --- | --- | --- |
| sonnet minus opus | quality | 12 | -0.02 &#91;-0.05, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku minus opus | quality | 12 | -0.02 &#91;-0.05, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus opus | quality | 12 | -0.02 &#91;-0.05, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus opus | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus opus | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| haiku minus sonnet | quality | 12 | 0.00 &#91;-0.05, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus sonnet | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus sonnet | quality | 12 | 0.02 &#91;0.00, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet | quality | 12 | 0.02 &#91;0.00, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-low minus haiku | quality | 12 | 0.00 &#91;-0.05, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus haiku | quality | 12 | 0.02 &#91;0.00, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus haiku | quality | 12 | 0.02 &#91;0.00, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| sonnet-high minus sonnet-low | quality | 12 | 0.02 &#91;0.00, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet-low | quality | 12 | 0.02 &#91;0.00, 0.05&#93; | 1.000 | no clear difference | 0.31 |
| haiku-skill minus sonnet-high | quality | 12 | 0.00 &#91;0.00, 0.00&#93; | 1.000 | no clear difference | 0.31 |
| sonnet minus opus | time | 12 | 0.5 s &#91;-0.3 s, 1.3 s&#93; | 0.844 | no clear difference | 1.6 s |
| haiku minus opus | time | 12 | 2.3 s &#91;0.5 s, 4.6 s&#93; | 0.199 | no clear difference | 4.0 s |
| sonnet-low minus opus | time | 12 | -0.2 s &#91;-0.9 s, 0.3 s&#93; | 0.844 | no clear difference | 1.3 s |
| sonnet-high minus opus | time | 12 | 1.4 s &#91;0.6 s, 2.2 s&#93; | 0.063 | no clear difference | 1.6 s |
| haiku-skill minus opus | time | 12 | 3.6 s &#91;1.9 s, 5.5 s&#93; | 0.013 | opus is better | 3.5 s |
| haiku minus sonnet | time | 12 | 1.8 s &#91;0.3 s, 3.6 s&#93; | 0.254 | no clear difference | 3.2 s |
| sonnet-low minus sonnet | time | 12 | -0.7 s &#91;-1.3 s, -0.2 s&#93; | 0.160 | no clear difference | 1.0 s |
| sonnet-high minus sonnet | time | 12 | 0.9 s &#91;0.4 s, 1.4 s&#93; | 0.070 | no clear difference | 1.1 s |
| haiku-skill minus sonnet | time | 12 | 3.1 s &#91;1.8 s, 4.5 s&#93; | 0.007 | sonnet is better | 2.6 s |
| sonnet-low minus haiku | time | 12 | -2.6 s &#91;-4.7 s, -0.7 s&#93; | 0.160 | no clear difference | 3.8 s |
| sonnet-high minus haiku | time | 12 | -0.9 s &#91;-2.8 s, 0.7 s&#93; | 0.844 | no clear difference | 3.4 s |
| haiku-skill minus haiku | time | 12 | 1.3 s &#91;0.1 s, 2.6 s&#93; | 0.297 | no clear difference | 2.5 s |
| sonnet-high minus sonnet-low | time | 12 | 1.6 s &#91;1.0 s, 2.3 s&#93; | 0.032 | sonnet-low is better | 1.2 s |
| haiku-skill minus sonnet-low | time | 12 | 3.8 s &#91;2.3 s, 5.5 s&#93; | 0.007 | sonnet-low is better | 3.1 s |
| haiku-skill minus sonnet-high | time | 12 | 2.2 s &#91;1.0 s, 3.5 s&#93; | 0.029 | sonnet-high is better | 2.4 s |
| sonnet minus opus | tokens | 12 | 368 &#91;278, 454&#93; | 0.007 | opus is better | 173 |
| haiku minus opus | tokens | 12 | 1386 &#91;878, 1983&#93; | 0.007 | opus is better | 1068 |
| sonnet-low minus opus | tokens | 12 | 285 &#91;193, 365&#93; | 0.009 | opus is better | 173 |
| sonnet-high minus opus | tokens | 12 | 569 &#91;446, 696&#93; | 0.007 | opus is better | 247 |
| haiku-skill minus opus | tokens | 12 | 1883 &#91;1463, 2354&#93; | 0.007 | opus is better | 869 |
| haiku minus sonnet | tokens | 12 | 1019 &#91;548, 1578&#93; | 0.007 | sonnet is better | 996 |
| sonnet-low minus sonnet | tokens | 12 | -83 &#91;-148, -28&#93; | 0.021 | sonnet-low is better | 122 |
| sonnet-high minus sonnet | tokens | 12 | 201 &#91;119, 282&#93; | 0.012 | sonnet is better | 163 |
| haiku-skill minus sonnet | tokens | 12 | 1516 &#91;1127, 1944&#93; | 0.007 | sonnet is better | 799 |
| sonnet-low minus haiku | tokens | 12 | -1102 &#91;-1703, -585&#93; | 0.007 | sonnet-low is better | 1074 |
| sonnet-high minus haiku | tokens | 12 | -818 &#91;-1357, -353&#93; | 0.012 | sonnet-high is better | 975 |
| haiku-skill minus haiku | tokens | 12 | 497 &#91;199, 810&#93; | 0.021 | haiku is better | 635 |
| sonnet-high minus sonnet-low | tokens | 12 | 284 &#91;170, 394&#93; | 0.012 | sonnet-low is better | 219 |
| haiku-skill minus sonnet-low | tokens | 12 | 1599 &#91;1176, 2055&#93; | 0.007 | sonnet-low is better | 847 |
| haiku-skill minus sonnet-high | tokens | 12 | 1315 &#91;966, 1707&#93; | 0.007 | sonnet-high is better | 722 |
