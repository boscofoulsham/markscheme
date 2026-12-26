# Migrations

Files in migrations/ run once each, in the order of the number at the start of their name. run.js applies
them to an in-memory schema, to check them before they touch the real database.
