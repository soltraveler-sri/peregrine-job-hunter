import { getOperatorProfile } from "@/core/settings";

/**
 * Candidate-profile access for enrichment. The profile is DB-backed
 * (settings key `operatorProfile`); operator/local/operator-profile.md is
 * only pushed into it. Enrichment hard-stops on a missing or still-stubbed
 * profile: scoring against an empty profile would produce confident nonsense.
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
      "candidate profile is still TODO-stubbed: fill in operator/local/operator-profile.md and run `npm run profile:push` (it pushes only the local file), then retry; scoring stays off until then",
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
      "no candidate profile in settings: write operator/local/operator-profile.md and push it with `npm run profile:push` (the fictional example is pushed only with `-- --allow-example`)",
    );
  }
  assertProfileReady(profile.markdown);
  return { markdown: profile.markdown };
}
