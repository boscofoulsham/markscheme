// The stderr line that names variables kept from the agent folds families of settings and caps its length.
import { describe, expect, it } from "vitest";
import { summariseNames } from "../src/cli.ts";

describe("summariseNames", () => {
  it("lists a few names as they are", () => {
    expect(summariseNames(["B_PASSWORD", "SSHPASS", "ZED_TOKEN"])).toBe("B_PASSWORD, SSHPASS, ZED_TOKEN");
  });
  it("folds two or more of a family of settings, and keeps a lone one", () => {
    expect(summariseNames(["AWS_CA_BUNDLE", "AWS_REGION", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "AZURE_X", "NPM_TOKEN"])).toBe(
      "AWS_* (2), AZURE_X, GIT_CONFIG_* (3), NPM_TOKEN",
    );
  });
  it("shows at most 10 entries and counts the rest", () => {
    const names = Array.from({ length: 14 }, (_, i) => `T${String(i).padStart(2, "0")}_TOKEN`);
    expect(summariseNames(names)).toBe(`${names.slice(0, 10).join(", ")} and 4 more`);
  });
});
