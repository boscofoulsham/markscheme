import { describe, expect, it } from "vitest";
import { redactText } from "../src/secrets.ts";

const K = "Zq9vLm2pXr7t";
const REDACTED = "***";

describe("secrets that a session log showed", () => {
  it.each([
    [`db:\n  user: a\n  pass: ${K}\n`, `db:\n  user: a\n  pass: ${REDACTED}\n`],
    [`{ user: "a", pass: "${K}" }`, `{ user: "a", pass: "${REDACTED}" }`],
    [`"SessionToken": "${K}"`, `"SessionToken": "${REDACTED}"`],
    [`{"session_token":"${K}"}`, `{"session_token":"${REDACTED}"}`],
    [`redis-cli -a ${K} ping`, `redis-cli -a ${REDACTED} ping`],
    [`redis-cli -h db.acme.dev -p 6380 --pass '${K}' ping`, `redis-cli -h db.acme.dev -p 6380 --pass '${REDACTED}' ping`],
    [`echo ${K} | docker login --password-stdin -u x`, `echo ${REDACTED} | docker login --password-stdin -u x`],
    [`echo -n "${K}" | helm registry login ghcr.io -u x --password-stdin`, `echo -n "${REDACTED}" | helm registry login ghcr.io -u x --password-stdin`],
    [`printf '%s' '${K}' | docker login -u x --password-stdin`, `printf '%s' '${REDACTED}' | docker login -u x --password-stdin`],
  ])("redacts the secret in %j", (text, redacted) => { expect(redactText(text, [])).toBe(redacted); });

  it.each([
    "pass: 4\nfail: 0", "pass: true", "  pass: ${DB_PASS}", "pass: they all did", "redis-cli -a $REDIS_PASS ping", "redis-cli -p 7777 set a 1",
    "echo $PASS | docker login -u me --password-stdin", "cat token.txt | docker login --password-stdin", "echo done12345 | tee log", "echo building2024 | grep x; docker login --password-stdin < f",
  ])("keeps %j", (text) => { expect(redactText(text, [])).toBe(text); });

  it("is quick on long hostile text", () => {
    const started = performance.now();
    for (const text of ["echo ".repeat(40_000), `echo ${"a1".repeat(60_000)}`, `redis-cli${" -x".repeat(60_000)}`, "echo a | ".repeat(20_000)]) redactText(text, []);
    expect(performance.now() - started).toBeLessThan(4000);
  });
});
