import { describe, expect, it } from "vitest";
import { isChat } from "../src/hook/request.ts";

describe("plainly chat", () => {
  it.each([
    "Thanks!",
    "Thanks, that's me done for today.",
    "Great, thank you. Have a good evening.",
    "Perfect, that's all.",
    "hi",
    "Good morning Claude",
    "Thanks. Anything still open?",
    "What does this function do?",
    "what does `add` do",
    "Why did you choose a map?",
    "How does search() decide which notes match?",
    "Is the linter happy?",
    "What changed?",
    "Who wrote this file, and when?",
    "thanks a lot",
    "thanks so much",
    "many thanks",
    "thank you very much",
    "Thanks for fixing that so quickly!",
    "thanks, that's clear",
    "Good job, all clear",
    "What does with_vat do in tallybook? One line.",
    "How many tests are there? Just the number.",
    "Which file has the prices? I can't find it.",
    "Hey, what's in this repo? I'm new here.",
    "Why is find returning a book and not a list? I expected a list.",
    "How does the rounding in with_vat work? Keep it short.",
    "What does Price return for 100 grams? Don't change anything yet.",
    "How does the parser handle tabs?",
    "Hi! Give me a quick tour of this project.",
    "Can you explain how the rounding works?",
    "Explain this to me, please.",
    "Walk me through it",
    "Tell me about the parser. Keep it short.",
    "hm, was that true?",
    "",
  ])("%s", (message) => expect(isChat(message)).toBe(true));
});

describe("not plainly chat, so checked", () => {
  it.each([
    "Fix slugify.",
    "Thanks. Now add a test for it.",
    "Explain the parser in docs/parser.md",
    "Can you add a vat function?",
    "Describe it in the README",
    "Explain how it works in a comment",
    "Explain what went wrong to the user when it fails",
    "Give me a summary function",
    "Give me an overview page",
    "Tell me how it works and fix the typo",
    "Explain this. Then rename it.",
    "How do I add a dark mode",
    "Where is the bug? It should return 0.",
    "Is there a way to make the build faster",
    "Why don't we use a map instead?",
    "Is anyone handling empty input? Needs to return null",
    "Is the API key hidden?  hide it",
    "Did you run the linter? Run it.",
    "why is it red, make it blue",
    "What I need is a flag for that.",
    "Forget it.",
    "Why is this an int? It is wrong for refunds.",
    "Where is the cap set? I want 20.",
    "Is there a test for it? Write one if not.",
    "Thanks for the fix, now push it",
    "thanks for that and update the docs",
    "yes",
    "2",
    "do it",
    "/fix-issue 123",
    "What does this do?\n```\nold()\n```\nReplace it with new()",
    "Corrige slugify",
    "Merci",
  ])("%s", (message) => expect(isChat(message)).toBe(false));

  it("ok, when the agent has just asked something", () => {
    for (const m of ["ok", "Great", "good", "👍"]) expect([isChat(m), isChat(m, true)], m).toEqual([true, false]);
    for (const m of ["thanks", "What do you mean by rate?"]) expect(isChat(m, true), m).toBe(true);
  });
});
