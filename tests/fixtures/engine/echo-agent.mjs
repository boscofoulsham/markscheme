/* global process */
// Test agent: reads stdin and prints a JSON summary of what it received.
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const out = {
    stdin: input,
    envInput: process.env.MARKSCHEME_INPUT ?? null,
    caseId: process.env.MARKSCHEME_CASE_ID ?? null,
    tone: process.env.MARKSCHEME_VAR_TONE ?? null,
    userName: process.env.MARKSCHEME_VAR_USER_NAME ?? null,
  };
  process.stdout.write(JSON.stringify(out));
  if (input.includes("fail-exit")) process.exitCode = 3;
});
