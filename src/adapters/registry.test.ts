import { afterEach, describe, expect, it } from "vitest";
import { clearAdapters, getAdapter, listAdapters, registerAdapter } from "./registry";
import type { BoardAdapter } from "./types";

const fakeAdapter: BoardAdapter = {
  id: "greenhouse",
  detect: async () => null,
  fetchPostings: async () => [],
  normalize: () => {
    throw new Error("not implemented");
  },
};

afterEach(() => clearAdapters());

describe("adapter registry (§5)", () => {
  it("registers and looks up by atsType", () => {
    registerAdapter(fakeAdapter);
    expect(getAdapter("greenhouse")).toBe(fakeAdapter);
    expect(listAdapters()).toHaveLength(1);
  });

  it("returns null for unknown ats types", () => {
    expect(getAdapter("workday")).toBeNull();
    expect(getAdapter("unknown")).toBeNull();
  });

  it("rejects duplicate registration", () => {
    registerAdapter(fakeAdapter);
    expect(() => registerAdapter(fakeAdapter)).toThrow(/already registered/);
  });
});
