import { getOperatorProfile } from "@/core/settings";

/**
 * Operator-profile access for enrichment (DESIGN.md §8, PR-4). The profile
 * is DB-backed (settings key `operatorProfile`); the repo file is only its
 * seed. Enrichment hard-stops on a missing or still-stubbed profile —
 * scoring against an empty profile would produce confident nonsense.
 */

export class ProfileNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileNotReadyError";
  }
}

export function assertProfileReady(markdown: string): void {
  if (/^\s*TODO\s*$/m.test(markdown) || /STATUS:\s*TODO/i.test(markdown)) {
    throw new ProfileNotReadyError(
      "operator profile is still TODO-stubbed — fill /operator/operator-profile.md, run `npm run profile:push`, then retry (PR-4 hard-stops without it)",
    );
  }
}

export interface ReadyProfile {
  markdown: string;
}

export async function loadReadyProfile(): Promise<ReadyProfile> {
  const profile = await getOperatorProfile();
  if (!profile) {
    throw new ProfileNotReadyError(
      "no operator profile in settings — seed it with `npm run profile:push` (reads /operator/operator-profile.md)",
    );
  }
  assertProfileReady(profile.markdown);
  return { markdown: profile.markdown };
}
