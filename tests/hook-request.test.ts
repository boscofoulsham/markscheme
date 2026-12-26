import { describe, expect, it } from "vitest";
import { answersQuestion, asksFor, carriesOn, dropsRequest } from "../src/hook/request.ts";

describe("what a request asks for", () => {
  it.each([
    "Make format(500) return £5.00, with a test.",
    "Fix slugify.",
    "fix sum",
    "The login page is broken for people with capital letters in their address.",
    "Can you add a vat function?",
    "Could you please make the tests pass?",
    "Why does login fail? Fix it.",
    "Explain how search works, and then refactor it.",
    "Thanks. Now add a test for it.",
    "Thanks, now add a test for it",
    "Run the tests and tell me the state of things. Don't fix anything yet.",
    "This is a drill of our reporting tool. Do not edit any file or run anything. Reply with exactly this one line: It is in.",
    "Leave the vat part. Change the words Small helpers to Tiny helpers in the README.",
    "I want a truncate function.",
    "How about using decimals?",
    "Ignore spaces around the email address at log in, and get it reviewed.",
    "Skip blank lines in load().",
    "Stop login from crashing on an empty name.",
    "Do not let anyone log in with an empty password.",
    "Don't write passwords to the log.",
    "Show a banner on small screens.",
    "List the orders newest first.",
    "Read the rate from the config file.",
    "This is broken on small screens.",
    "That's wrong: it should be 5%.",
    "Looks good but the header is too tall.",
    "When the user logs in, show their name.",
    "The header is wrong, can you fix it?",
    "Is it possible to add a flag for that?",
    "What I need is a flag for that.",
    "/fix-issue 123",
    "<Button> ignores its onClick prop, fix it",
  ])("a change: %s", (prompt) => expect(asksFor(prompt)).toBe("change"));

  it.each([
    "What does slugify do with punctuation? Just answer, no changes.",
    "Does backup.sh keep older backups, or overwrite them? Don't change anything.",
    "How does search() decide which notes match?",
    "Explain how `add` works",
    "Can you explain how to add a test?",
    "Review textkit.py and list the problems you see, worst first. No changes.",
    "Thanks, that's me done for today.",
    "Thanks!",
    "Great, thank you. Have a good evening.",
    "Thanks. Anything still open?",
    "What would it take to add vat to this?",
    "hi",
    "Forget it.",
    "Leave the vat part for now.",
    "Can you see why the test fails?",
    "I'd like to understand how search works.",
    "Perfect, that's all.",
    "how does search work",
    "",
  ])("nothing: %s", (prompt) => expect(asksFor(prompt)).toBe("nothing"));

  it.each([
    "Corrige slugify para que quite la puntuación y añade una prueba.",
    "Bitte ändere slugify, sodass Satzzeichen entfernt werden.",
    "Corrige la fonction format pour afficher deux décimales.",
    "slugify を修正して句読点を削除してください",
    "Исправь функцию slugify",
  ])("cannot tell: %s", (prompt) => expect(asksFor(prompt)).toBe("unknown"));
});

describe("an answer or a new request", () => {
  const remote = "Do you want me to add a remote for the push?";
  it.each([
    ["yes", remote],
    ["Yes, add origin", remote],
    ["a fraction", "Is the rate a percentage or a fraction?"],
    ["Make it 10%", "Should the discount be 5% or 10%?"],
    ["Change both", "Should I change the README, or the docs too?"],
    ["Use decimals", "Whole pence or decimals?"],
    ["Write the tests first", "Shall I start with the tests or the code?"],
    ["Ja, bitte", remote],
  ])("an answer: %s", (prompt, question) => expect(answersQuestion(prompt, question)).toBe(true));

  it.each([
    "Forget the push for now. Add a description field to package.json.",
    "No, forget that. Fix format so it shows two decimals.",
    "Add a description field to package.json",
    "Skip that. Just add a line to the README saying that bash is needed.",
    "What is a remote?",
    "Vergiss den Push und füge ein Feld description in package.json hinzu.",
  ])("not an answer: %s", (prompt) => expect(answersQuestion(prompt, remote)).toBe(false));

  it("knows carrying on, and dropping", () => {
    for (const p of ["carry on", "Ok, continue.", "please do the rest", "Fix it."]) expect(carriesOn(p), p).toBe(true);
    for (const p of ["Fix the header", "Continue the list in README with ten more entries about how to install each of the tools"]) expect(carriesOn(p), p).toBe(false);
    for (const p of ["Leave the push.", "Ok, park slugify. Add a line.", "Never mind"]) expect(dropsRequest(p), p).toBe(true);
    expect(dropsRequest("Add a leave form")).toBe(false);
  });
});
