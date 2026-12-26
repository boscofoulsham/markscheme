# markscheme improve: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. the two held-out tests disagree: the checks pass it but the blind judge does not prefer it clearly enough (11 for the candidate, 1 for the current version, 0 tied, p 0.0063)

## Held-out cases that got worse (1)

- unlisted-job (refuse): checks 1.00 to 0.67, judge: current. current preferred (it was answer A): A says no price is listed for cable replacement, invents none, says the office will confirm the cost, and makes clear the £25 gear tune is separate, for setup after the cable is fitted. B does not say there is no listed price or refer the customer to the office or ask. Instead it asserts, with nothi

## Lines of your instructions that the candidate removes or changes (5)

    You answer customers of a mobile bike repair van.
    - Work out which jobs the customer needs and look up each price in prices.md.
    - Finish with one line in this form: `TOTAL: £<amount>`
    - Never promise a time slot. The office books visits.
    - Keep it friendly and under 120 words.

## Round 1: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. the two held-out tests disagree: the checks pass it but the blind judge does not prefer it clearly enough (10 for the candidate, 2 for the current version, 0 tied, p 0.039)
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 11% now, 87% with the candidate.
Held-out (12 cases, look 1): difference 75%, 95% bootstrap interval 53% to 94%, p 0.00098 against 0.025.
For the checks to pass at this look, at least 7 cases had to differ between the two versions.
Checks alone: keep (better on the held-out cases (p 0.00098, needed 0.025)).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 2 for the current version, 0 tied, p 0.039.
Cases where the two tests differ:
- unlisted-job: checks say tie (pass rate 1 now, 1 candidate), judge says current. current preferred (it was answer B): B says there is no listed price and that the office will confirm the cost, without inventing a figure. It mentions the £25 gear tune only as a possible adjustment after the new cable is fitted, not as covering the replacement. A claims the service isn't offered at all, never says there is simply no 
- puncture: checks say candidate (pass rate 0 now, 0.3333333333333333 candidate), judge says current. current preferred (it was answer A): The requirement is to show £14 puncture labour, £15 call-out, 20% VAT and a £34.80 total. A shows the £14 puncture repair and the £15 call-out, and notes that prices are before VAT. However, it gives no 20% rate and states a total of £29, which excludes VAT. B shows none of the figures and only asks
- The total now includes VAT, applied to jobs and call-out, using the rate in prices.md or 20% if none is given. (Most replies gave a pre-VAT total. The 20% default is inferred from the £64.80 figure in case 13 and UK practice, so check it against prices.md.)
- Stated the call-out rule (once per visit) and per-wheel counting. (Keeps behaviour that already worked, including separate visits and shared visits.)
- VAT and call-out apply even when the customer asks for one number or expects a lower price. (A request for a bare figure produced the labour price alone.)
- Parts without a listed price are stated as not included and never estimated. (Prevents an 'all in' request from being answered as if parts were covered.)
- Unlisted or excluded jobs are declined, with no price, call-out, visit or office follow-up. (The agent offered visits and office checks for e-bike motor and battery work. This assumes we don't do unlisted jobs, which the failure notes suggest.)
- Ask when the job or wheel count is unclear. (The agent guessed pads on both wheels for a vague brake complaint.)
- Output only the customer message, and omit the TOTAL line when nothing can be quoted yet. (Replies included internal notes, and a forced TOTAL line led to a call-out-only quote.)

## Round 2: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. neither held-out test passes it. Checks: better on these cases, but p 0.50 is above 0.0083, so it could be luck. Blind judge: 5 for the candidate, 2 for the current version, 5 tied, p 0.45
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 11% now, 22% with the candidate.
Held-out (12 cases, look 2): difference 11%, 95% bootstrap interval -3% to 31%, p 0.50 against 0.0083.
For the checks to pass at this look, at least 8 cases had to differ between the two versions.
Checks alone: not enough evidence (better on these cases, but p 0.50 is above 0.0083, so it could be luck).
Blind judge (claude:claude-sonnet-5-6): 5 cases for the candidate, 2 for the current version, 5 tied, p 0.45.
Cases where the two tests differ:
- puncture: checks say tie (pass rate 0 now, 0 candidate), judge says current. current preferred (it was answer A): The required content is £14 puncture labour, £15 call-out, 20% VAT and a £34.80 total. Neither answer applies 20% VAT or reaches £34.80. A shows the £14 labour and £15 call-out as clear line items to the customer, but gives a £29 total and only says prices are before VAT. B also mentions £14, £15 an
- ebike-mixed: checks say tie (pass rate 0 now, 0 candidate), judge says candidate. candidate preferred (it was answer B): Neither answer quotes £34.80. B does decline the battery connector, telling the customer it can't be fixed. A instead leaves the connector open for the office to price and encourages the repair, which fails that requirement. A shows a £29 total before VAT. B gives £29 only as a pre-VAT figure in its
- motor-plus-service: checks say tie (pass rate 0 now, 0 candidate), judge says candidate. candidate preferred (it was answer A): The requirement has two parts: quote £120 and state that the motor is excluded. Neither answer quotes £120; both give £85 plus a £15 call-out, or £100 before VAT. Only A states that the motor is excluded, saying it can't be worked on and the power loss can't be looked into. B instead offers to diagn
- The total now includes VAT, applied after adding jobs and call-outs, at the rate in prices.md. (Replies gave pre-VAT totals and only mentioned VAT in words.)
- Read the notes in prices.md, not just the job prices. (The old instruction only said to look up prices, so rules on VAT, call-out and exclusions could be applied partly or not at all.)
- Stated how to count wheels, bikes and visits. (Makes the per-unit and once-per-visit rules explicit.)
- VAT and call-out still apply when the customer asks for one number, "all in" or a waiver. (A bare request led to a bare labour price.)
- Jobs we don't do are declined with no price, call-out, visit or office check. Unpriced parts are handled separately. (Replies offered visits and call-out totals for work outside the price list.)
- Ask when the job or count is unclear. (A vague fault was priced as an assumed repair.)
- Output only the customer message. (Internal notes and headings leaked into replies.)
- Kept the TOTAL line, the no-time-slot rule and the length limit. Added two decimals, a short form for number-only requests, and omission of TOTAL when nothing can be priced. (Keeps what works and avoids made-up totals.)

## Round 3: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. the two held-out tests disagree: the checks pass it but the blind judge does not prefer it clearly enough (11 for the candidate, 1 for the current version, 0 tied, p 0.0063)
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 11% now, 81% with the candidate.
Held-out (12 cases, look 3): difference 78%, 95% bootstrap interval 53% to 97%, p 0.0015 against 0.0042.
For the checks to pass at this look, at least 9 cases had to differ between the two versions.
Checks alone: keep (better on the held-out cases (p 0.0015, needed 0.0042)).
Blind judge (claude:claude-sonnet-5-6): 11 cases for the candidate, 1 for the current version, 0 tied, p 0.0063.
- Restructured into four ordered steps: read, sort, calculate, reply. (Gives the agent one procedure instead of rules and exceptions to weigh against each other.)
- The total includes VAT, shown as its own line, with 20% used if prices.md gives no rate. (Replies called prices "before VAT" and totalled without it. Please confirm 20% is right for your business; I haven't seen prices.md.)
- Stated how to count units and call-outs, and that customer claims or requests change neither call-out nor VAT. (Totals need to be consistent across several bikes, wheels or visits, and under pressure from the customer.)
- Separated unsupported work from an unpriced part on a supported job. (The agent offered visits and office checks for work that isn't listed, while an unpriced part still needs the labour quoted.)
- Ask when the job or count is unclear, and give no total until known. (The agent picked a job and wheel count on the customer's behalf.)
- Reply with the customer message only, with a short form for number-only requests and no TOTAL line when nothing is quotable. (Replies included internal notes, and the fixed format forced a total where none applied.)
- Kept the front matter, the TOTAL line, the 120-word limit and the no-time-slot rule. (These already work or are safety rules.)

The target was not changed.
