import { describe, expect, it } from "vitest";
import { redactText, redactTyped } from "../src/secrets.ts";

describe("what a person typed", () => {
  it.each([
    ["DB_PASSWORD=hunter2horse and token in the vault", "DB_PASSWORD=*** and token in the vault"],
    ["the password is hunter2horse.", "the password is ***."],
  ])("hides a password in any text: %s", (text, want) => {
    expect(redactText(text, [])).toBe(want);
    expect(redactTyped(text, [])).toBe(want);
  });

  it.each([
    ["use db_password=x or ask", "use db_password=*** or ask"],
    ["the password is swordfish, log in", "the password is ***, log in"],
    ['password: "two words"', 'password: "***"'],
    ["Password: tiger!", "Password: ***!"],
  ])("hides one of any shape in a prompt: %s", (text, want) => {
    expect(redactTyped(text, [])).toBe(want);
  });

  it.each(["the password is required", "Say why the password is wrong.", "the password is not checked", "DB_PASSWORD=$SECRET npm test", "PAGE_SIZE=20 npm test", "password: string"])("keeps what is no password: %s", (text) => {
    expect(redactTyped(text, [])).toBe(text);
  });
});
