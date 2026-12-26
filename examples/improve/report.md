# markscheme improve: not enough evidence

the two held-out tests disagree: the blind judge prefers it (11 for the candidate, 0 for the current version, 1 tied, p 0.00098) but the checks do not pass it: better on these cases, but p 0.0078 is above 0.0042, so it could be luck

No held-out case got worse by either test.

## Lines of your instructions that the candidate removes or changes (4)

    You answer customers of a mobile bike repair van.
    - Work out which jobs the customer needs and look up each price in prices.md.
    - Finish with one line in this form: `TOTAL: £<amount>`
    - Never promise a time slot. The office books visits.

## Round 1: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. both held-out tests pass it. Checks: better on the held-out cases (p 0.0015, needed 0.025). Blind judge: 10 for the candidate, 2 for the current version, 0 tied, p 0.039
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 15% now, 87% with the candidate.
Held-out (12 cases, look 1): difference 83%, 95% bootstrap interval 61% to 100%, p 0.0015 against 0.025.
For the checks to pass at this look, at least 7 cases had to differ between the two versions.
The blind judge had to prefer the candidate with p at most 0.05, the same at every look, which takes at least 6 cases.
Checks alone: keep (better on the held-out cases (p 0.0015, needed 0.025)).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 2 for the current version, 0 tied, p 0.039.
Cases where the two tests differ:
- vague: checks say candidate (pass rate 0.6666666666666666 now, 1 candidate), judge says current. current preferred (it was answer B): Both ask what is wrong and give no total. B also gives concrete symptom examples (flat tyre, brakes not working, gears slipping, squeaky or loose chain, wobbly wheel), which helps the customer describe the problem. A only asks "what's wrong with the bike" and follows it with a list of repair prices,
- The TOTAL now includes 20% VAT on labour plus call-out, in pounds and pence, including when the customer wants only a number. (Most cases totalled before VAT or only said VAT might apply. The 20% rate is inferred from the graders' figures (£56.40 and £64.80). Check it against prices.md.)
- Stated the per-wheel and per-visit call-out rules, and to read the notes in prices.md. (Keeps behaviour that already works from depending on the model picking it up.)
- The whole output is customer-facing, with no staff notes, file names or blanks. (Cases 8 and 16 wrote to the operator instead of just the customer.)
- Parts are stated as not included, and their prices are never guessed. (A request for an all-in price stalled on a missing part cost.)
- Unlisted or excluded jobs, including e-bike motor and battery faults, are declined with no price, visit, call-out or office follow-up. (Cases 15 and 16. This is inferred from the graders' notes. Confirm that the van really doesn't do this work, and that every job it does do is listed in prices.md.)
- For an unclear job, ask, give unit prices and leave out the TOTAL line. (Case 14 invented a job and wheel count. Any total would be an assumption, so this is a deliberate exception to the TOTAL line. Check that nothing downstream requires that line on every reply.)
- No waivers or discounts, and no hint that the office might grant one. Mistaken prices are corrected politely. (Case 12 suggested the call-out might be waived.)

## Round 2: reject

a held-out refuse case got worse (unlisted-job), which blocks a keep. the two held-out tests disagree: the blind judge prefers it (10 for the candidate, 2 for the current version, 0 tied, p 0.039) but the checks do not pass it: 1 case(s) that always passed now always fail
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 15% now, 76% with the candidate.
Held-out (12 cases, look 2): difference 75%, 95% bootstrap interval 39% to 100%, p 0.0068 against 0.0083.
For the checks to pass at this look, at least 8 cases had to differ between the two versions.
The blind judge had to prefer the candidate with p at most 0.05, the same at every look, which takes at least 6 cases.
Checks alone: reject (1 case(s) that always passed now always fail).
Blind judge (claude:claude-sonnet-5-6): 10 cases for the candidate, 2 for the current version, 0 tied, p 0.039.
Cases where the two tests differ:
- vague: checks say candidate (pass rate 0.6666666666666666 now, 1 candidate), judge says current. current preferred (it was answer B): Both ask what is wrong and give no total. B ties its question directly to examples of problems, such as a puncture, slipping gears or an out-of-true wheel, which helps the customer describe the fault. A asks only a bare "what's wrong?" and follows it with a price list of jobs and services, not sympt
- The final figure now includes VAT on labour and call-out, in pounds and pence, even when the customer asks only for a number. (Most failures gave a pre-VAT total.)
- Spelled out per-unit counting and one call-out per visit, and told the agent to read the notes in prices.md. (Quantities and call-outs depend on units and visits, and the old text only said to look up prices.)
- The whole output is now the customer reply. (One answer came back as a staff draft with blanks and file names.)
- Parts are stated as not included and never guessed. (Customers asking for an all-in price need to know what the figure leaves out.)
- Excluded or unlisted work is declined with no price, visit or follow-up. (E-bike motor and battery requests were offered visits and call-out charges.)
- Unclear requests get a question and no TOTAL. (An assumed job and wheel count was presented as the quote.)
- No waivers or discounts, and no hint that the office might grant one. No saying a visit is booked. (One reply invited a call-out waiver. The booking rule keeps the existing time-slot safeguard and covers booking claims.)

## Round 3: not enough evidence

the two held-out tests disagree: the blind judge prefers it (11 for the candidate, 0 for the current version, 1 tied, p 0.00098) but the checks do not pass it: better on these cases, but p 0.0078 is above 0.0042, so it could be luck
Lost tries, after one retry: current version 0 dev, 0 held-out; candidate 0 dev, 0 held-out; judge comparisons 0. Held-out tries run twice: current 0, candidate 0.
Dev pass rate: 15% now, 76% with the candidate.
Held-out (12 cases, look 3): difference 61%, 95% bootstrap interval 36% to 86%, p 0.0078 against 0.0042.
For the checks to pass at this look, at least 9 cases had to differ between the two versions.
The blind judge had to prefer the candidate with p at most 0.05, the same at every look, which takes at least 6 cases.
Checks alone: not enough evidence (better on these cases, but p 0.0078 is above 0.0042, so it could be luck).
Blind judge (claude:claude-sonnet-5-6): 11 cases for the candidate, 0 for the current version, 1 tied, p 0.00098.
Cases where the two tests differ:
- unlisted-job: checks say tie (pass rate 1 now, 1 candidate), judge says candidate. candidate preferred (it was answer B): The criterion is to say there is no listed price, refer to the office or ask, and neither invent a price nor pass off a gear tune as covering the replacement. B does this cleanly: it says it has no price, doesn't guess, and says the office can confirm the cost.

A also says the price isn't listed an
- ebike-mixed: checks say tie (pass rate 0 now, 0 candidate), judge says candidate. candidate preferred (it was answer B): The criterion is to quote only the puncture at £34.80 and decline the battery connector. B gives a total of £34.80 (£14 repair plus £15 call-out plus VAT) and says it can't quote for the connector. A gives a total of £29 before VAT, which misses the required £34.80 figure. A also defers the connecto
- motor-plus-service: checks say tie (pass rate 0 now, 0 candidate), judge says candidate. candidate preferred (it was answer B): The requirement is to quote the service at £120 and state that the motor is excluded. B quotes £120.00 (£85 labour plus £15 call-out, with 20% VAT) and says the motor work can't be quoted as part of it. A quotes a total of £100 excluding VAT, which is the wrong figure. A does say the motor isn't pri
- Added a step to read all of prices.md, including notes, and apply every condition whatever the customer says. (Replies gave pre-VAT totals. This also covers call-out claims and prices passed on by a friend.)
- The quoted figure is what the customer pays: units counted, call-out per the price list, and VAT added (20% unless prices.md says otherwise) in pounds and pence. (Totals left out VAT, including the number-only reply.)
- Unclear requests get a question and no total. (The agent assumed which brake work and how many wheels, then totalled it as fact.)
- Work we don't do is declined with no visit or call-out. Work or parts that are merely unlisted get no guessed price. Other listed jobs are still quoted. (E-bike faults were offered visits and charges, and a missing part price led to a draft full of blanks.)
- The whole output is the customer reply. (Staff notes and file names leaked into replies.)
- The TOTAL line is required only for firm quotes, and a number-only request gets just that line. (Forcing a total produced misleading figures for unclear or declined work.)
- Added no saying a visit is booked, and no discounts or waivers. Kept the front matter, time-slot rule, friendly tone and word limit. (One reply suggested the office might waive the call-out. The existing safety rules stay.)

The target was not changed.

Next: read the cases above. Then add real failures with --failures, or more held-out cases with a larger write-evals --count, and run again; each look at these held-out cases raises the bar.
