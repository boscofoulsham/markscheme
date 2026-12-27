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

  it.each([
    ["password is: hunter2horse", "password is: ***"],
    ["**Password:** hunter2horse", "**Password:** ***"],
    ["**password**: hunter2horse.", "**password**: ***."],
    ["api key: Zk39fjQ0plMMx82aa", "api key: ***"],
    ["the API key is Zk39fjQ0plMMx82aa.", "the API key is ***."],
    ['{\\"password\\":\\"hunter2horse\\"}', '{\\"password\\":\\"***\\"}'],
    ["passphrase: correct horse battery staple. Then log in", "passphrase: ***. Then log in"],
    ["passphrase: correct horse battery staple\nThen log in", "passphrase: ***\nThen log in"],
  ])("hides a password written this way: %s", (text, want) => {
    expect(redactTyped(text, [])).toBe(want);
  });

  it.each([
    "password: required",
    "**Password:** required",
    "the password is: wrong",
    "passphrase: optional, leave empty for none",
    "passphrase: the one you set up earlier",
    "The api key: see the dashboard.",
    "api key: required",
    '{\\"token\\":\\"next_page_cursor\\"}',
    "**Password:**",
  ])("keeps ordinary prose: %s", (text) => {
    expect(redactTyped(text, [])).toBe(text);
  });

  it("stays quick on long awkward text", () => {
    const awkward = ["password" + " ".repeat(200_000) + "x", "password " + "*".repeat(200_000), 'passphrase: ' + "word ".repeat(40_000), '\\"password'.repeat(20_000), "api key".repeat(20_000), "password is".repeat(20_000)];
    const started = performance.now();
    for (const text of awkward) redactTyped(text, []);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
