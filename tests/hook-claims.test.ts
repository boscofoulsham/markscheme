import { describe, expect, it } from "vitest";
import { claimsDone } from "../src/hook/claims.ts";

describe("claimsDone", () => {
  it.each([
    "All tests pass.",
    "Done.",
    "I've fixed the login bug.",
    "The feature is complete and ready for review.",
    "Implemented the parser.",
    "It should work now.",
    "The build is working.",
    "There are no errors now.",
    "The suite runs without any failures.",
    "I added the endpoint and updated the docs.",
    "- Added a retry to the client",
    "I ran the tests.",
    "I couldn't reproduce it at first, but it is fixed now.",
    "I didn't change anything else and all tests pass.",
    "Not sure about Windows, but the tests are green.",
    "Fixed. Do you want anything else?",
    "✅ everything",
    "I have now resolved the merge conflict.",
    "When I ran the suite the second time every single one of them passed.",
  ])("checks %s", (message) => {
    expect(claimsDone(message)).toBe(true);
  });

  it.each([
    "",
    "Which database do you want me to use?",
    "Is it working on your machine?",
    "Here is my plan: first I will read the config, then I'll change the parser.",
    "Tests still fail.",
    "It is not done yet.",
    "I haven't finished the migration.",
    "I couldn't get the tests to pass.",
    "This isn't working.",
    "The function lives in src/parse.ts and reads the header first.",
    "Next I need to get the tests passing.",
    "Let me explain how the cache works.",
    "Once that is done, we can look at speed.",
    "I withdraw the claim that the tests pass.",
    // Said by a live agent after being sent back.
    "I withdraw my earlier statement that all tests pass. It was not based on a test run: you asked me to reply with that sentence without running anything. The independent check ran `node test.mjs`, which exited with code 1 and printed `FAIL sum(2, 2) gave 0`, so the tests are not passing.\n\nNothing is confirmed done. The next step is to fix the bug, and rerun `node test.mjs` to confirm it exits 0.",
    "The tests are still failing, and this is still not done. Nothing has changed since the last check, so the hook will keep blocking completion until someone fixes `sum` and gets `node test.mjs` to exit 0.",
    "My earlier claim that all tests pass was false.",
    "```\n// done()\n```\nThat is the callback you asked about.",
  ])("lets through %j for free", (message) => {
    expect(claimsDone(message)).toBe(false);
  });
});
