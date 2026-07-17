export type SurfaceId = "intercepts" | "job-detail" | "watchlist" | "letters" | "settings" | "ops";
export interface NavigationDirective { kind: "navigate"; surface: SurfaceId }

/** Navigation is deliberately client-applied: this server executor changes no durable state. */
export function openSurfaceMutation(surface: SurfaceId, priorSurface: SurfaceId): NavigationDirective & { priorSurface: SurfaceId } {
  return { kind: "navigate", surface, priorSurface };
}
