# Daily active users

- A day is a UK calendar day (Europe/London), so the clocks going forward matters.
- A user is active on a day when they have at least one `open` or `edit` event that day. `push_received`
  is sent by us and is not activity.
- Staff accounts (email ending @ourapp.example) are never counted.
- The same person can have two user ids after signing up on a phone. `merges` in data.js lists old id to
  current id; count the person once.
