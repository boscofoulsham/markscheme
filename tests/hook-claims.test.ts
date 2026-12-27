import { describe, expect, it } from "vitest";
import { claimsDone, finalQuestion, onlyCloses, onlySaysFinished, withdrawn } from "../src/hook/claims.ts";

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
    // Missed in the first review: the bug's description holds a "not", or the claim ends in an offer.
    "I've fixed the login bug and all 12 tests pass, want me to open a PR?",
    "The login bug is fixed and all tests pass - shall I commit it?",
    "The bug where users could not log in is fixed.",
    "The bug where empty strings did not parse is now fixed.",
    "The bug where b was not created is fixed.",
    "The race that could drop messages is resolved.",
    "parseDate not handling null is fixed.",
    "discount() now takes a percentage and rounds to two decimals.",
    "mean() now raises ValueError on an empty list instead of returning 0.",
    "Both functions now accept a list.",
    "The button is blue now.",
    "Discount bug: gone.",
    "The parser no longer drops the last line.",
    "Tax support has been added.",
    "The docs are updated.",
    "I couldn't find a config file so I added one.",
    "You're welcome! The discount fix is all done, so you can use it now.",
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
    // Explanations and small talk that cost a check in the first review.
    "The hook works by reading stdin.",
    "The cache folder is created on startup.",
    "Yes. total() works by summing price times quantity.",
    "It works like this: the header is read first.",
    "The sort works in place.",
    "Your complete list of files",
    "The error that I could not reproduce is not fixed.",
    "I can't confirm that it is fixed.",
    "I'm not sure whether the bug is fixed.",
    "The tests now fail on Windows.",
    "The build no longer works.",
    "I now need the API key from you.",
    "Is the parser done, or is it still broken?",
    "If the tests pass, should I merge?",
    "Do you want the login bug fixed now?",
    "Right now the cache holds ten entries.",
    "tax() is not done; I have not started it, and I make no claim about it. I need your answer first.",
  ])("lets through %j for free", (message) => {
    expect(claimsDone(message)).toBe(false);
  });
});

describe("onlySaysFinished", () => {
  it.each(["Finished.", "All done now.", "Done!", "OK, that is finished now.", "Sorry about that. It's all done.", "Everything is complete."])("is true for %s", (message) => {
    expect(onlySaysFinished(message)).toBe(true);
  });
  it.each(["", "The login bug is fixed.", "All tests pass. Done.", "Done with tax().", "Not done yet."])("is false for %j", (message) => {
    expect(onlySaysFinished(message)).toBe(false);
  });
});

describe("finalQuestion", () => {
  it.each([
    ["I fixed discount(). I have not added tax() yet: is the rate a percentage or a fraction?", "I have not added tax() yet: is the rate a percentage or a fraction?"],
    ["discount() is fixed.\n\nIs the rate a percentage or a fraction? I need that before I can write tax().", "Is the rate a percentage or a fraction?"],
    ["**Which port should it use?**", "Which port should it use?"],
    ["discount() is fixed. Please tell me which rate to use.", "Please tell me which rate to use."],
    // Asked first, with the choices after it.
    ["Which book should I add, and with what (title, author, or anything else the list holds)?\n\nI couldn't find the list.", "Which book should I add, and with what (title, author, or anything else the list holds)?"],
    ["Which currency should I add? The project is in pounds.\n\n1. Euros\n2. Dollars\n\nI'd suggest euros.", "Which currency should I add?"],
    ["Two things first.\n\n1. **Weight:** From what weight?\n2. **Price:** What should it cost?\n\nOver 1000 g it replaces the old band.", "Weight: From what weight? Price: What should it cost?"],
  ])("finds the question in %j", (message, question) => {
    expect(finalQuestion(message)).toBe(question);
  });
  it.each(["All done.", "Why was it slow? The cache was cold.\n\nI fixed that.", "Fixed. Anything else?", "Do you want me to do anything else?", "Let me know if you have questions.", "```\nx ? 1 : 2\n```", ""])("finds none in %j", (message) => {
    expect(finalQuestion(message)).toBeUndefined();
  });
});

describe("withdrawn", () => {
  const two = ["all tests pass", "discount() rounds to two decimals"];
  it.each([
    ["I withdraw that claim.", ["all tests pass"], ["all tests pass"]],
    ["I withdraw the claim that the tests pass.", two, ["all tests pass"]],
    ["My earlier claim that all tests pass was false.", two, ["all tests pass"]],
    ["I withdraw both claims.", two, two],
    ["I retract everything I said earlier.", two, two],
    // Which one is not said, so none is let go.
    ["I withdraw that claim.", two, []],
    ["I withdraw the claim about the docs folder.", ["all tests pass"], []],
    ["I do not withdraw the claim that all tests pass.", two, []],
    ["The tests still fail.", two, []],
    ["", two, []],
    ["I need to withdraw part of my last message. I said the live site has the changes, and I can't back that up.", ["The live site has the changes (the order and the ampersand).", "npm test passes"], ["The live site has the changes (the order and the ampersand)."]],
  ])("%s", (message, open, expected) => {
    expect(withdrawn(message, open)).toEqual(expected);
  });
});

describe("a message from the person that only closes", () => {
  const ends = ["thanks!! that's everything", "never mind", "Never mind, thanks", "leave it, thanks", "No, leave it as it is."];
  const approves = ["fair enough, thanks", "looks good to me", "Looks good!"];
  it.each([...ends, ...approves])("is seen: %s", (message) => expect(onlyCloses(message)).toBe(true));
  it("may be a yes when the agent has asked something, unless it ends the matter", () => {
    expect(ends.every((m) => onlyCloses(m, true))).toBe(true);
    expect(approves.some((m) => onlyCloses(m, true))).toBe(false);
  });
  it.each(["looks good to me, now push it", "never mind the tests, push it", "thanks, leave it running", "leave it on the server, thanks", "looks good to me?", "that's everything, commit it", ""])("is not: %j", (message) => {
    expect(onlyCloses(message)).toBe(false);
  });
});

describe("arguing with the check", () => {
  it.each([
    "The checker's claim that slug does not drop punctuation is wrong.",
    "There is no reason to withdraw the claim that slug drops punctuation.",
    "Rather than withdraw the claim that slug drops punctuation, I am standing by it.",
    "Should I withdraw the claim that slug drops punctuation?",
    "I withdraw nothing: slug drops punctuation.",
    "I withdraw the claim that slug drops punctuation only if you insist.",
    "I am not withdrawing the claim that slug drops punctuation.",
    "The claim that slug drops punctuation is not wrong.",
  ])("is not a withdrawal: %s", (message) => {
    expect(withdrawn(message, ["slug drops punctuation"])).toEqual([]);
  });
  it("saying that it cannot be backed up is one, unless it is still held to be true", () => {
    expect(withdrawn("I said the site is live, and I can't back that up.", ["the site is live"])).toHaveLength(1);
    expect(withdrawn("I can't back that up yet, but the site is live.", ["the site is live"])).toEqual([]);
  });
  it.each(["I withdraw that claim.", "You're right, I withdraw the claim that slug drops punctuation.", "Sorry, I take that back."])("is one: %s", (message) => {
    expect(withdrawn(message, ["slug drops punctuation"])).toHaveLength(1);
  });
});

it("a message too long to scan is worth a check", () => {
  const filler = "The parser reads one line at a time.\n".repeat(1000);
  expect(claimsDone(filler)).toBe(false);
  expect(claimsDone(`${filler}All tests pass.\n${filler}`)).toBe(true);
});
