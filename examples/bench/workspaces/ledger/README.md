# Wallet ledger

The payment provider posts events to us. Rules:

- The provider may deliver one event several times. Each delivery has its own delivery id; the event id
  stays the same. An event counts once.
- `topup` adds its amount. `spend` takes it. `refund` gives back all or part of one spend (`of` names it);
  refunds of a spend can never total more than that spend, so anything over is ignored.
- A `spend` that would take the wallet below zero at the time it happened is declined and counts for
  nothing, and so do refunds of it.
- Order events by `at` (when they happened), not by when they arrived.
- `test: true` events come from the provider's sandbox and are ignored.
- `reversal` cancels one top-up (`of` names it) because the bank took the money back. It takes the amount
  off even if that leaves the wallet below zero.
- Customers who changed their id keep one wallet: accounts.js maps old ids to current ones.
