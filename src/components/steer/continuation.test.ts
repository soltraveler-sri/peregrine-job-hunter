import { describe, expect, it } from "vitest";
import { resolveContinuationSurface } from "./continuation";

describe("cross-surface panel registration", () => {
  const wait = {
    sourceSurfaceId: "intercepts",
    targetSurfaceId: "watchlist",
    serverHeld: true,
  };

  it("resumes only for the declared destination ID after persistence is held", () => {
    expect(resolveContinuationSurface(wait, "watchlist")).toBe("resume");
    expect(resolveContinuationSurface({ ...wait, serverHeld: false }, "watchlist")).toBeNull();
  });

  it("treats registration of a different surface as a manual-away cancellation", () => {
    expect(resolveContinuationSurface(wait, "settings")).toBe("cancel");
    expect(resolveContinuationSurface(wait, "intercepts")).toBeNull();
  });
});
