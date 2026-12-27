import { describe, expect, it } from "vitest";
import { connectionTrouble } from "../src/verify/connection.ts";

describe("trouble with a connection", () => {
  it.each([
    "PrismaClientInitializationError: Can't reach database server at `localhost:5432`",
    "ConnectionRefusedError: [Errno 111] Connect call failed ('127.0.0.1', 5432)\n/usr/lib/python3.11/asyncio/selector_events.py:683: ConnectionRefusedError",
    "pymysql.err.OperationalError: (2003, \"Can't connect to MySQL server on 'localhost' ([Errno 111] Connection refused)\")",
    'psql: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: Connection refused',
    'connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: No such file or directory',
    "Error: connect ECONNREFUSED 127.0.0.1:41523",
    "Error: connect ECONNREFUSED ::1:4000",
    "MongooseServerSelectionError: connect ENOENT",
    "MongooseError: Operation `users.find()` buffering timed out after 10000ms",
    "MaxRetriesPerRequestError: Reached the max retries per request limit (which is 20).",
    "redis.exceptions.ConnectionError: Error 99 connecting to localhost:6379. Cannot assign requested address.",
    "dial tcp [::1]:5432: connect: connection refused",
    "Error: Connection refused (os error 111)",
    "called `Result::unwrap()` on an `Err` value: PoolTimedOut",
    "HikariPool-1 - Connection is not available, request timed out after 30000ms.",
    "com.mysql.cj.jdbc.exceptions.CommunicationsException: Communications link failure",
    "org.postgresql.util.PSQLException: Connection to localhost:5432 refused. Check that the hostname and port are correct",
    "java.net.ConnectException: Connection refused",
    "KnexTimeoutError: Knex: Timeout acquiring a connection. The pool is probably full.",
    "SQLSTATE[HY000] [2002] No such file or directory",
    "PG::ConnectionBad: could not connect to server",
    "kafka.errors.NoBrokersAvailable: NoBrokersAvailable",
    "neo4j.exceptions.ServiceUnavailable: Couldn't connect to localhost:7687",
    "grpc: 14 UNAVAILABLE: No connection established. Last error: null.",
    "httpx.ConnectError: All connection attempts failed",
    "HTTPConnectionPool(host='localhost', port=8000): Max retries exceeded with url: /",
    "TypeError: fetch failed",
    "AxiosError: Network Error",
    "Error: socket hang up",
    "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/",
    "Error: getaddrinfo ENOTFOUND db",
    "Error: Hook timed out in 10000ms.",
    "thrown: \"Exceeded timeout of 5000 ms for a hook.",
    "Error: Connection terminated unexpectedly",
    "curl: (7) Failed to connect to localhost port 4000 after 0 ms: Couldn't connect to server",
    "localhost:5432 - no response",
    "Packages were unavailable because the network was disabled. When the network is disabled, registry packages may only be read from the cache.",
    "npm error code ENOTCACHED",
    "error: no matching package named `ryu` found\nnote: offline mode (via `--offline`) can sometimes cause surprising resolution failures",
    "java.net.BindException: Cannot assign requested address (Bind failed)",
    "thread 'main' panicked: Os { code: 99, kind: AddrNotAvailable }",
    "psql: error: server closed the connection unexpectedly",
    "Error: Connection closed",
    "WebSocket connection to 'ws://localhost:1/' closed before it was open: unexpected end",
    "A network-related or instance-specific error occurred while establishing a connection to SQL Server.",
  ])("is seen in: %s", (output) => { expect(connectionTrouble(output, "npm test")).toBe(true); });

  it.each([
    "AssertionError: expected 41 to equal 42", "✓ test/connection.test.js (3 tests | 1 failed)\nAssertionError: expected 1 to be 2", "❯ test/connect.test.js (3 tests | 1 failed)", "Tests  1 failed | 3 passed", "TypeError: db.connect is not a function", "5 connections open, 1 job failed", "Error: should not reach here",
    "/usr/lib/python3.11/asyncio/selector_events.py:683: KeyError", "Error: Test timed out in 5000ms.", "FAILED test_app.py::test_total - assert 4 == 5",
    // Said when all is well.
    "Database connection established\nexpected 4 to be 5", "Knex: connection available\nexpected 4 to be 5", "WebSocket connection closed\nexpected 4 to be 5", "* Closing connection 0\n{\"total\":4}", "Redis connection closed",
    "# Subtest: says so on a network error\nok 1 - says so on a network error\n# Subtest: total\nnot ok 2 - total\n  expected 4 to be 5", "=== RUN   TestConnectionRefused\n--- PASS: TestConnectionRefused (0.00s)\n=== RUN   TestTotal\n--- FAIL: TestTotal (0.00s)",
    "* connect to ::1 port 3000 from ::1 port 44444 failed: Connection refused\n*   Trying 127.0.0.1:3000...\n* Connected to localhost (127.0.0.1) port 3000 (#0)\n{\"total\":4}",
    // The names of tests that passed.
    "  ✓ says so when the connection is refused (2 ms)\n  ✕ adds\n    expected 4 to be 5", "ok 1 - retries after ECONNREFUSED\nnot ok 2 - adds", "test net::connection_refused ... ok\ntest adds ... FAILED", "test_a.py::test_connection_refused PASSED\ntest_a.py::test_adds FAILED", "--- PASS: TestConnectionRefused (0.00s)\n--- FAIL: TestAdds (0.00s)",
  ])("is not seen in: %s", (output) => { expect(connectionTrouble(output, "npm test")).toBe(false); });

  it("is seen where curl reached no address, or no longer", () => {
    const refused = "* connect to 127.0.0.1 port 3000 from 127.0.0.1 port 1 failed: Connection refused";
    expect(connectionTrouble(refused, "curl -v localhost:3000")).toBe(true);
    expect(connectionTrouble(`* Connected to localhost (127.0.0.1) port 3001\n${refused}`, "./calls.sh")).toBe(true);
  });

  it("is told by curl in numbers too", () => {
    expect(connectionTrouble("000", "curl -s -o /dev/null -w '%{http_code}' localhost:3000")).toBe(true);
    expect(connectionTrouble("404", "curl -s -o /dev/null -w '%{http_code}' localhost:3000")).toBe(false);
    expect(connectionTrouble("000", "cat zeros.txt")).toBe(false);
  });

  it("is only a word in a file that a command reads", () => {
    for (const command of ["grep -rn ECONNREFUSED src", "cat src/retry.js | head -20", "cd src && git diff HEAD~1 -- retry.js", "sed -n 1,20p a.js; ls", "bash -c 'grep -A5 deploy \"$MARKSCHEME_SESSION_LOG\"'"]) expect(connectionTrouble("if (e.code === 'ECONNREFUSED') retry();", command), command).toBe(false);
    for (const command of ["node a.js; cat out.log", "git fetch", "cat $(node a.js)", "bash -c 'npm test'", "./test.sh | grep x"]) expect(connectionTrouble("connect ECONNREFUSED", command), command).toBe(true);
  });

  describe("printed by a test that passes", () => {
    const vitest = (failing: string) => `
stderr | test/feed.test.js > feed > falls back to the cache
Error: connect ECONNREFUSED 127.0.0.1:9100

    at TCPConnectWrap.afterConnect
 ❯ test/feed.test.js (2 tests | 1 failed) 8ms
   × ${failing} 3ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  test/feed.test.js > ${failing}
AssertionError: expected 4 to be 5
`;
    it("does not count, where vitest says whose it is", () => {
      expect(connectionTrouble(vitest("total > adds"), "npx vitest run")).toBe(false);
      expect(connectionTrouble(vitest("feed > falls back to the cache"), "npx vitest run")).toBe(true);
      // Set-up belongs to every test.
      expect(connectionTrouble(vitest("total > adds").replace(" > feed > falls back to the cache", ""), "npx vitest run")).toBe(true);
      expect(connectionTrouble(`${vitest("total > adds")}Error: connect ECONNREFUSED 127.0.0.1:5432\n`, "npx vitest run")).toBe(true);
    });
    const jest = (noisy: string) => `
${noisy} test/feed.test.js
  ● Console

    console.error
      Error: connect ECONNREFUSED 127.0.0.1:9100

FAIL test/total.test.js
  ● adds

    expect(received).toBe(expected)
`;
    it("does not count, where jest says that its file passed", () => {
      expect(connectionTrouble(jest("PASS"), "npx jest")).toBe(false);
      expect(connectionTrouble(jest("FAIL"), "npx jest")).toBe(true);
    });
  });
});
