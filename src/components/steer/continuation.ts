export interface ContinuationSurfaceWait {
  sourceSurfaceId: string;
  targetSurfaceId: string;
  serverHeld: boolean;
}

/** Surface identity is declaration-owned; URLs never participate in readiness. */
export function resolveContinuationSurface(
  wait: ContinuationSurfaceWait | null,
  registeredSurfaceId: string | null,
): "resume" | "cancel" | null {
  if (!wait?.serverHeld || !registeredSurfaceId) return null;
  if (registeredSurfaceId === wait.targetSurfaceId) return "resume";
  if (registeredSurfaceId !== wait.sourceSurfaceId) return "cancel";
  return null;
}
