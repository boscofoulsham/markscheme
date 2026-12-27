# Settings

Later sources override earlier ones, key by key, at any depth: config/default.json, then
config/<environment>.json, then environment variables (a double underscore separates levels, so
HTTP__RETRIES sets http.retries). Lists are replaced whole. An empty environment variable means "not set".
The request budget is timeoutMs x (retries + 1) plus backoffMs x retries.
