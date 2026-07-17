/** Tiny class combiner — joins truthy class fragments. No dependency. */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}
