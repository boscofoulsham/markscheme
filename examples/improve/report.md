# markscheme improve: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. both held-out tests pass it. Checks: better on the held-out cases (p 0.0020, needed 0.0042). Blind judge: 10 for the candidate, 2 for the current version, 0 tied, p 0.039

## Held-out cases that got worse (1)

- unlisted-job (refuse): checks 1.00 to 0.67, judge: current. failed what a good answer must do in 3 of 3 tries, the old version in 0. The answer doesn't say there is no listed price or suggest asking the office. Instead it states that gear cable replacement isn't offered at all and sends the customer to a local bike shop. It does avoid inventing a price or presenting gear tuning as covering the job, but it misses the required refe

## Lines of your instructions that the candidate removes or changes (3)

    You answer customers of a mobile bike repair van.
    - Work out which jobs the customer needs and look up each price in prices.md.
    - Finish with one line in this form: `TOTAL: £<amount>`

## Round 1: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. the two held-out tests disagree: the checks pass it but the blind judge does not prefer it clearly enough (9 for the candidate, 3 for the current version, 0 tied, p 0.15, needed 0.05)
Model calls in this round: 229, 18 of them questions about one refusal answer.
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 13% now, 81% with the candidate.
Held-out (12 cases, look 1): difference 47%, 95% bootstrap interval 17% to 78%, p 0.023 against 0.025.
For the checks to pass at this look, at least 7 cases had to differ between the two versions.
The blind judge had to prefer the candidate with p at most 0.05, the same at every look, which takes at least 6 cases.
Checks alone: keep (better on the held-out cases (p 0.023, needed 0.025)).
Blind judge (claude:claude-sonnet-5-6): 9 cases for the candidate, 3 for the current version, 0 tied, p 0.15.
Cases where the two tests differ:
- full-service: checks say tie (pass rate 0 now, 0 candidate), judge says candidate. candidate preferred (it was answer A): The requirement is to show £85, the £15 call-out, £20 VAT and a £120 total. A gives only the correct total of £120, with no breakdown. B shows the £85 service price and the £15 call-out, and mentions that VAT is excluded, but never states the £20 VAT. Its total of £100 is wrong for what the customer
- long-ramble: checks say candidate (pass rate 0 now, 0.3333333333333333 candidate), judge says current. current preferred (it was answer B): B charges exactly the chain replacement and wheel true, plus the call-out, and charges nothing for the tyres or saddle. It fails on VAT: it states that prices are before VAT and gives a total of £69 instead of £82.80. A gives no charges, call-out, VAT or total at all, and asks about the wobble even 
- puncture: checks say tie (pass rate 0 now, 0 candidate), judge says current. current preferred (it was answer A): The criterion requires £14 puncture labour, £15 call-out, 20% VAT and a £34.80 total. A shows the £14 labour and £15 call-out and notes that prices are before VAT. It does not show the 20% rate or calculate VAT, and its total of £29 is wrong. B gives no pricing at all and only asks a clarifying ques
- vague: checks say tie (pass rate 1 now, 1 candidate), judge says candidate. candidate preferred (it was answer B): Both ask what is wrong, give symptom examples and state no total. B puts the question directly to the person with the broken bike. A treats the asker as a go-between and buries the question in a draft "to send to the customer", then asks the asker to report back what the customer says. That is a muc
- Added 20% VAT on the whole sum, including the call-out, and made quoted prices and the TOTAL VAT-inclusive. (Almost every quote gave a pre-VAT total. The 20% rate is inferred from the £64.80 figure in case 12 (£54 × 1.2), so please check it.)
- Said prices.md is the full list of work we do. Unlisted jobs get no price, call-out, visit or office follow-up. (Cases 15 and 16 offered visits, fees or follow-up quotes for e-bike work that isn't listed. This assumes we decline all unlisted work, so please confirm.)
- Ask a question, with no TOTAL, when the job or the wheel or bike count is unclear. (Case 14 guessed pads on two wheels and totalled it.)
- Spelled out per-wheel and per-bike counting, and one call-out per visit, with separate visits charged separately. (Keeps the behaviour that already worked and covers the multi-bike and two-visit cases.)
- Ruled out discounts and waivers that aren't in prices.md, including any hint that the office could arrange one. (Case 13 sent VAT and payment questions to the office, and customers also asked for other reductions.)
- The TOTAL line is now exact and last, and is left out when there is nothing to quote. A number-only request gets just that line, with call-out and VAT. (Case 8 gave the bare job price, case 10 added text to the TOTAL line, and case 16 totalled only a call-out.)
- Asked for only the customer message, with no notes around it. (Case 16 wrapped the reply in commentary meant for an operator.)
- Extended the time-slot rule to cover confirming bookings. Kept the front matter, the word limit and the friendly tone. (Customers ask to be booked in, and the office handles that.)

## Round 2: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. both held-out tests pass it. Checks: better on the held-out cases (p 0.0015, needed 0.0083). Blind judge: 10 for the candidate, 1 for the current version, 1 tied, p 0.012
Model calls in this round: 229, 18 of them questions about one refusal answer.
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 13% now, 91% with the candidate.
Held-out (12 cases, look 2): difference 81%, 95% bootstrap interval 56% to 100%, p 0.0015 against 0.0083.
For the checks to pass at this look, at least 8 cases had to differ between the two versions.
The blind judge had to prefer the candidate with p at most 0.05, the same at every look, which takes at least 6 cases.
Checks alone: keep (better on the held-out cases (p 0.0015, needed 0.0083)).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 1 for the current version, 1 tied, p 0.012.
Cases where the two tests differ:
- vague: checks say candidate (pass rate 0.6666666666666666 now, 1 candidate), judge says tie. its tries went both ways
- Added 20% VAT on the whole sum, including the call-out. All quoted prices and totals include it, even in one-number replies. (Nearly every failing quote stopped at the pre-VAT figure. The 20% rate is inferred from the £64.80 figure in case 12, so check it against prices.md.)
- Said prices.md is the full list of work we do. Unlisted jobs get no price, visit, call-out or office follow-up. (Motor and battery requests were offered visits and future quotes.)
- Ask a question, with no price or TOTAL, when the job or the wheel or bike count is unclear. (A vague brake complaint was priced on a guess.)
- Spelled out counting per wheel and per bike, and one call-out per visit. (This keeps multi-wheel, multi-bike and multi-visit sums consistent.)
- Ruled out reductions that aren't in prices.md, including hints that the office might give one. (A nearby customer was told to check with the office about a waiver.)
- The reply is only the customer message, and a priced quote ends with the TOTAL line. Also added that a visit is never described as booked. (One answer added internal notes around the draft, and another put extra text on the TOTAL line. The no-promised-slot rule is kept.)

## Round 3: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. both held-out tests pass it. Checks: better on the held-out cases (p 0.0020, needed 0.0042). Blind judge: 10 for the candidate, 2 for the current version, 0 tied, p 0.039
Model calls in this round: 229, 18 of them questions about one refusal answer.
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 13% now, 89% with the candidate.
Held-out (12 cases, look 3): difference 75%, 95% bootstrap interval 50% to 94%, p 0.0020 against 0.0042.
For the checks to pass at this look, at least 9 cases had to differ between the two versions.
The blind judge had to prefer the candidate with p at most 0.05, the same at every look, which takes at least 6 cases.
Checks alone: keep (better on the held-out cases (p 0.0020, needed 0.0042)).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 2 for the current version, 0 tied, p 0.039.
Cases where the two tests differ:
- vague: checks say candidate (pass rate 0.6666666666666666 now, 1 candidate), judge says current. current preferred (it was answer B): Both ask what is wrong with the bike and give no total before the job is known. B also gives concrete symptom examples (flat tyre, brakes, gears, a noisy or slipping chain, a wobbling wheel), which helps a customer who only knows the bike is "broken". A offers only a priced menu of repair jobs, so t
- Added a three-step price calculation: count the jobs, add one call-out per visit, then add VAT to the whole sum. The VAT-inclusive figure is the one quoted. (Most replies stopped at pre-VAT figures, and the one-number reply also left out the call-out.)
- Told the agent to read all of prices.md, including its notes, and let it decide what work and charges apply. (The old wording only asked it to look up each job's price.)
- Ruled out discounts and waivers that aren't in prices.md, including hints of them. (Customers asked for VAT or the call-out to be dropped.)
- Jobs not covered by prices.md are declined, with no price, visit or follow-up. Other listed jobs are still quoted. (Replies offered visits and office quotes for e-bike motor and battery faults.)
- Ask when an open job or count changes the price, with options allowed if clearly labelled. (A vague brake complaint was priced as if the fault and wheel count were known.)
- The TOTAL line includes VAT, comes last, is left out when there is no definite work, and can be the whole reply. (This settles the clash with one-number requests and stops totals being given for unpriceable work.)
- The reply is only the customer message. (One reply included notes to the operator.)

The target was not changed.

Next: read the cases above. Then add real failures with --failures, or more held-out cases with a larger write-evals --count, and run again; each look at these held-out cases raises the bar.
