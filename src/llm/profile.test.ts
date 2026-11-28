import { describe, expect, it } from "vitest";
import { assertProfileReady, ProfileNotReadyError } from "./profile";

// A representative populated profile, inline so the test never depends on a
// user's local profile file.
const readyProfile = [
  "# Candidate profile",
  "",
  "## Background",
  "A data scientist with six years of experience shipping forecasting models.",
  "",
  "## What the candidate wants",
  "Remote individual-contributor ML roles on an existing team.",
].join("\n");

describe("candidate profile gate (hard stop on a stub)", () => {
  it("a populated profile is ready", () => {
    expect(() => assertProfileReady(readyProfile)).not.toThrow();
  });

  it("rejects TODO-stubbed profiles", () => {
    expect(() => assertProfileReady("# Profile\n\n> STATUS: TODO\n\nTODO\n")).toThrow(
      ProfileNotReadyError,
    );
  });
});
