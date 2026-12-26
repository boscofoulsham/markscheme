# Where the logs come from

- gateway.log: the gateway host. Its clock is correct (UTC).
- payments.log: the payments host. Its clock runs 6 minutes fast.
- stock.log: the stock host. Its clock runs 4 minutes slow.
- deploys.txt: written by the build server, correct (UTC). A deploy is live from the time shown.
- A rollback puts back the version before the deploy it names.
- Requests carry the same request id (req=) through every service.
