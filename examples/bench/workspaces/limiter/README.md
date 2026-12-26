# Send limiter

For each sender, a request at time t (seconds) is allowed only when both hold:

1. fewer than 5 requests from that sender were allowed in the 60 seconds before it: times after t - 60,
   up to and including t;
2. fewer than 3 were allowed in the last 10 seconds: times after t - 10, up to and including t.

Refused requests do not count towards either limit. A sender marked `trusted` has limit 1 raised to 8;
limit 2 stays.
