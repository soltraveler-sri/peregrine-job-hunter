import type { CapabilityRegistry } from "@steerable/core";

/** Returns registry-owned persona guidance only for the currently live surface. */
export function getLiveSurfacePromptFragment(
  registry: CapabilityRegistry,
  surfaceId: string,
): string {
  if (!registry.isSurfaceLive(surfaceId)) return "";
  return registry.getSurface(surfaceId)?.promptFragment?.trim() ?? "";
}
