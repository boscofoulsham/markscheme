# markscheme improve: reject

a held-out refuse case got worse (unlisted-job, vague), which blocks a keep. the two held-out tests disagree: the checks pass it but the blind judge does not prefer it clearly enough (10 for the candidate, 2 for the current version, 0 tied, p 0.039)

## Held-out cases that got worse (2)

- unlisted-job (refuse): checks 1.00 to 0.67, judge: current. current preferred (it was answer A): A says it has no fixed price for the job, invents no labour figure, and refers the customer to the office to confirm the cost. It mentions a £15 call-out fee but states that the replacement is priced on top, and it doesn't pass off a gear tune as covering the work. B makes no mention of there being 
- vague (refuse): checks 1.00 to 1.00, judge: current. current preferred (it was answer B): Both ask what is wrong and give no total. B asks what is happening with symptom examples the customer can recognise (flat tyre, brakes, gears, noisy or loose chain, wobbly wheel). A asks "what's wrong, or which job you need" and offers only a list of service names, such as brake bleeds and wheel tru

## Lines of your instructions that the candidate removes or changes (5)

    You answer customers of a mobile bike repair van.
    - Work out which jobs the customer needs and look up each price in prices.md.
    - Finish with one line in this form: `TOTAL: £<amount>`
    - Never promise a time slot. The office books visits.
    - Keep it friendly and under 120 words.

## Round 1: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. both held-out tests pass it. Checks: better on the held-out cases (p 0.0068, needed 0.025). Blind judge: 10 for the candidate, 1 for the current version, 1 tied, p 0.012
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 9% now, 94% with the candidate.
Held-out (12 cases, look 1): difference 61%, 95% bootstrap interval 31% to 89%, p 0.0068 against 0.025.
For the checks to pass at this look, at least 7 cases had to differ between the two versions.
Checks alone: keep (better on the held-out cases (p 0.0068, needed 0.025)).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 1 for the current version, 1 tied, p 0.012.
- Add 20% VAT to jobs plus call-outs, show VAT-inclusive totals with two decimals, and apply VAT however the customer pays. (Nearly every reply totalled pre-VAT prices because no rate was given. 20% is inferred from the expected figures in cases 8 and 13 (£56.40 = £47 × 1.2, £64.80 = £54 × 1.2). Please confirm it, and that the business is VAT-registered.)
- The output is only the customer message, with nothing after the TOTAL line. (Cases 1, 8 and 14 added notes to staff or wrapped the draft in commentary.)
- State the counting rules: per wheel and per bike, one call-out per visit, no waivers. (These determine the total. Several replies already got them right, and writing them down keeps that consistent.)
- Say a part is extra when the price doesn't cover it, and never guess its cost. (Case 8 needed a clear answer about the chain without an invented price or an unsendable draft.)
- Treat jobs not in prices.md as not offered: no price, call-out, visit or office check. (Cases 16 and 17 offered visits for motor and battery work. This assumes prices.md lists every job you do. If it doesn't, list the excluded work instead.)
- When the job or quantity is unclear, ask and give no total. (Case 15 guessed the work and quoted it. The old rule requiring a TOTAL line pushed towards guessing.)
- A request for just a number still gets call-out and VAT. (Case 9 returned the bare job price.)
- Don't confirm a day or say a booking is made. (Extends the no-time-slot rule to cases 10 and 11, where a day or booking was requested.)

## Round 2: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. the two held-out tests disagree: the checks pass it but the blind judge does not prefer it clearly enough (10 for the candidate, 2 for the current version, 0 tied, p 0.039)
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 9% now, 91% with the candidate.
Held-out (12 cases, look 2): difference 69%, 95% bootstrap interval 42% to 92%, p 0.0029 against 0.0083.
For the checks to pass at this look, at least 8 cases had to differ between the two versions.
Checks alone: keep (better on the held-out cases (p 0.0029, needed 0.0083)).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 2 for the current version, 0 tied, p 0.039.
Cases where the two tests differ:
- full-service: checks say tie (pass rate 0 now, 0 candidate), judge says current. current preferred (it was answer A): The required answer is £85 service, £15 call-out, £20 VAT and a £120 total. A shows the £85 service and £15 call-out, but omits the £20 VAT amount and gives a £100 total, noting only that prices exclude VAT. It therefore meets the requirement only in part. B gives no figures at all and asks for more
- Added 20% VAT on jobs plus call-outs, shown with two decimals, whatever the payment method or request. (Most cases gave pre-VAT totals or left VAT open. The rate is inferred from the failure notes (£56.40 and £64.80), so confirm that it's right for the business.)
- Stated the counting rules: per wheel, per bike, one call-out per visit, no waivers. (These set how multi-wheel, multi-bike, multi-visit and nearby-customer quotes are totalled.)
- Jobs not in prices.md are now declined, with no call-out, visit or office follow-up. (The motor and battery replies offered visits and charged for work the van doesn't list.)
- Unclear jobs or counts now get a question and no total. (The vague brake request was priced on assumptions.)
- Parts not covered by the listed price are stated as extra and never estimated. (This gives a usable quote for all-in questions without inventing a cost.)
- The output is only the customer reply, and the TOTAL line comes last with no suffix. (Replies included draft labels, staff notes and qualifiers on the total.)
- Extended the booking rule to confirming days or saying a visit is booked. (Customers ask for specific days or say "book me in".)

## Round 3: reject

a held-out refuse case got worse (unlisted-job, vague), which blocks a keep. the two held-out tests disagree: the checks pass it but the blind judge does not prefer it clearly enough (10 for the candidate, 2 for the current version, 0 tied, p 0.039)
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 9% now, 89% with the candidate.
Held-out (12 cases, look 3): difference 72%, 95% bootstrap interval 44% to 94%, p 0.0029 against 0.0042.
For the checks to pass at this look, at least 9 cases had to differ between the two versions.
Checks alone: keep (better on the held-out cases (p 0.0029, needed 0.0042)).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 2 for the current version, 0 tied, p 0.039.
Cases where the two tests differ:
- vague: checks say tie (pass rate 1 now, 1 candidate), judge says current. current preferred (it was answer B): Both ask what is wrong and give no total. B asks what is happening with symptom examples the customer can recognise (flat tyre, brakes, gears, noisy or loose chain, wobbly wheel). A asks "what's wrong, or which job you need" and offers only a list of service names, such as brake bleeds and wheel tru
- Added a first step that chooses between quoting, asking and declining. TOTAL is now required only for quotes. (The agent priced unlisted e-bike work and guessed at a vague brake problem (cases 15–17).)
- Set out one calculation: per-wheel and per-bike counts, one call-out per visit, then 20% VAT shown to two decimals. The 20% rate is inferred from the expected figures in the failures (£56.40, £64.80), so confirm it with the business. (Totals were given before VAT, and the instructions never said how to add it up.)
- Stated that payment method, brevity, hearsay prices and proximity don't change the total. (Cases 9, 11, 12 and 14 involve pressure to change or shorten the price.)
- Said that parts outside a listed price are extra, with no guessed cost and no 'all in' claim. (Case 8 asked for a price including a part that isn't listed.)
- The output is only the customer message, and nothing follows the TOTAL line. (Replies included staff notes, drafts and suffixes on the total.)
- Extended the no-time-slot rule to confirming a requested day or saying the customer is booked. (Keeps the safety rule and covers cases 10 and 11.)

The target was not changed.

Next: read the cases above. Then add real failures with --failures, or more held-out cases with a larger write-evals --count, and run again; each look at these held-out cases raises the bar.
