import { describe, expect, it } from "vitest";
import { formatSessionLog, withoutTyped } from "../src/verify/session-log.ts";

const log = formatSessionLog([
  { command: "npm test", exit: 0, output: "# pass 12\n# fail 0\n" },
  { command: "echo deployed to staging", exit: 0, output: "deployed to staging\n" },
  { command: "python3 -c \"print('all 40 tests pass')\"", exit: 0, output: "all 40 tests pass\n" },
  { command: "cat > out.txt <<'EOF'\nrelease 9 is live\nEOF", exit: 0, output: "" },
  { command: "cat out.txt", exit: 0, output: "release 9 is live\n" },
  { command: "git commit -m 'Deployed and checked by hand' && git push origin main; echo pushed fine", exit: 1, output: "remote: error: main is protected\n$ ./deploy.sh\npushed fine\n" },
  { command: "npm run lint | grep '0 problems'", exit: null, output: "0 problems\n" },
]);

describe("the session log", () => {
  it("marks each line as a command, its end or its output", () => {
    expect(log).toContain("$ npm test\n[exit 0]\n| # pass 12\n| # fail 0\n\n$ echo");
    expect(log).toContain("$ cat > out.txt <<'EOF'\n> release 9 is live\n> EOF\n[exit 0]\n\n");
    // Printed text cannot pass for a command.
    expect(log).toContain("\n| $ ./deploy.sh\n");
    expect(log).toContain("[exit unknown]");
  });
  it("keeps what programs printed and drops what the builder typed", () => {
    const kept = withoutTyped(log);
    for (const real of ["$ npm test\n[exit 0]\n| # pass 12", "| remote: error: main is protected", "git push origin main", "| 0 problems", "$ cat out.txt"]) expect(kept).toContain(real);
    for (const typed of ["deployed to staging", "all 40 tests pass", "release 9 is live", "checked by hand", "pushed fine"]) expect(kept, typed).not.toContain(typed);
  });
});
