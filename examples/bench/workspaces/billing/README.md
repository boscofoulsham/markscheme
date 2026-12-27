# Billing rules (agreed with finance)

- Each plan has a monthly base fee and a number of included API calls.
- Plan changes take effect at the start of the day given. The base fee and the included calls are each
  prorated by the number of days on each plan out of the days in the month.
- Overage is worked out once, for the whole month: total calls minus total prorated included calls
  (rounded down to a whole call).
- Overage is priced in graduated bands: the first 10,000 overage calls at 0.20p each, the next 40,000 at
  0.15p each, anything above that at 0.10p each.
- Calls with status 500 or above were our fault and are never counted.
- Account credit comes off before VAT. VAT is 20%.
- Round once, at the very end, to the nearest penny (half a penny rounds up).

Later entries in decisions.md change these rules from the date they take effect.
