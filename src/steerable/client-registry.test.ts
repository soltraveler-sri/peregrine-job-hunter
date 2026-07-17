import { describe, expect, it } from "vitest";
import { CapabilityRegistry } from "@steerable/core";
import { buildClientDeclarations } from "@/steerable/client";
import { surfaceMeta } from "@/steerable/capabilities/meta";

// Regression (2026-07-11 browser E2E): the client registry declares no
// actions, so unfiltered surface capability lists made CapabilityRegistry
// throw unknown_surface_capability on every dashboard page load.
describe("client-side registry declarations", () => {
  it("compiles for all six surfaces without action declarations", () => {
    const registry = new CapabilityRegistry(buildClientDeclarations({ current: {} }));
    expect(registry.getAllSurfaces().map((surface) => surface.id).sort()).toEqual(
      surfaceMeta.map((surface) => surface.id).sort(),
    );
  });

  it("keeps read tools and facts live per surface after filtering", () => {
    const registry = new CapabilityRegistry(buildClientDeclarations({ current: {} }));
    registry.registerSurface("intercepts");
    expect(registry.getLiveFacts("intercepts").map((facts) => facts.id)).toEqual([
      "intercepts.facts",
    ]);
    expect(registry.getLiveReadTools("intercepts").length).toBeGreaterThan(0);
  });
});
