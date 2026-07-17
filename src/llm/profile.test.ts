import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assertProfileReady, ProfileNotReadyError } from "./profile";

const realProfile = readFileSync("operator/operator-profile.md", "utf8");

describe("operator profile gate (PR-4 hard stop)", () => {
  it("the committed profile is ready", () => {
    expect(() => assertProfileReady(realProfile)).not.toThrow();
  });

  it("rejects TODO-stubbed profiles", () => {
    expect(() => assertProfileReady("# Profile\n\n> STATUS: TODO\n\nTODO\n")).toThrow(
      ProfileNotReadyError,
    );
  });
});
