import { randomUUID } from "node:crypto";
import {
  resolveActionPolicy,
  resolveChainPolicy,
  type AnyCompiledActionDeclaration,
  type PolicyAvailability,
  type PolicyDecision,
  type PolicyInputs,
  type RuntimeSignalDemotion,
  type ScopedGrant,
  type SurfaceId,
} from "@steerable/core";
import { STEERING_POLICY_OVERRIDES, STEERING_POSTURE } from "@/steerable/policy-config";
import {
  deleteSetting,
  readSetting,
  SETTING_KEYS,
  type SteeringAutonomySetting,
  writeSetting,
} from "@/core/settings";
import { createServerRegistry } from "@/steerable/registry.server";
import { z } from "zod";

/**
 * Peregrine is a single-operator personal instrument; see
 * docs/history/STEERABLE_INTEGRATION.md §5 for the creative-tool posture rationale.
 */
export { STEERING_POLICY_OVERRIDES, STEERING_POSTURE };

export const DEFAULT_STEERING_GRANT_TTL_MS = 4 * 60 * 60 * 1000;

export const steeringGrantSchema = z
  .object({
    id: z.uuid(),
    subjectActionId: z.string().min(1),
    surfaceId: z.string().min(1).optional(),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    issuer: z.literal("operator-approval"),
  })
  .strict();

const steeringGrantsSchema = z.array(steeringGrantSchema);

export type SteeringGrant = z.infer<typeof steeringGrantSchema>;

export interface BuildPolicyInputsArgs {
  surfaceId: SurfaceId;
  userSetting?: SteeringAutonomySetting | null;
  grants?: SteeringGrant[];
  runtimeSignals?: RuntimeSignalDemotion[];
  availability?: PolicyAvailability;
  now?: Date;
  sessionId?: string;
  recordable?: boolean;
}

/**
 * Assembles every application-owned input for the pure vendored resolver.
 * Stored grants are TTL-bounded and treated as session-scoped because this is
 * a single-operator cookie-session application; they are not portable grants.
 */
export function buildPolicyInputs({
  surfaceId,
  userSetting,
  grants = [],
  runtimeSignals = [],
  availability,
  now = new Date(),
  sessionId,
  recordable,
}: BuildPolicyInputsArgs): PolicyInputs {
  return {
    posture: STEERING_POSTURE,
    currentSurface: surfaceId,
    availability,
    overrides: STEERING_POLICY_OVERRIDES,
    grants: grants
      .filter((grant) => Date.parse(grant.expiresAt) > now.getTime())
      .map(toScopedGrant),
    // Signals are a single explicit confidence demotion, never a stack of
    // hidden universal gates (SA-POL-122..125).
    runtimeSignalDemotions: runtimeSignals.slice(0, 1),
    userMinimumMode: userSetting?.userMinimumMode ?? undefined,
    now,
    sessionId,
    allowGrantsToRaiseAutonomy: true,
    recordable,
  };
}

export function resolveSteeringAction(
  action: AnyCompiledActionDeclaration,
  args: BuildPolicyInputsArgs,
): PolicyDecision {
  return resolveActionPolicy(action, buildPolicyInputs(args));
}

export function resolveSteeringChain(
  actions: AnyCompiledActionDeclaration[],
  args: BuildPolicyInputsArgs,
): PolicyDecision {
  return resolveChainPolicy(actions, buildPolicyInputs(args));
}

function toScopedGrant(grant: SteeringGrant): ScopedGrant {
  return {
    id: grant.id,
    actionIds: [grant.subjectActionId],
    surfaceId: grant.surfaceId as SurfaceId | undefined,
    expiresAt: grant.expiresAt,
    issuer: grant.issuer,
    subject: grant.subjectActionId,
    // A grant removes one repeat approval, but does not restore instant mode.
    grantedMode: "Optimistic chain",
    source: "developer",
  };
}

/** Reads active grants and removes expired records before returning them. */
export async function listActiveGrants(now = new Date()): Promise<SteeringGrant[]> {
  const stored = (await readSetting(SETTING_KEYS.steeringGrants, steeringGrantsSchema)) ?? [];
  const active = stored.filter((grant) => Date.parse(grant.expiresAt) > now.getTime());
  if (active.length !== stored.length) {
    if (active.length === 0) await deleteSetting(SETTING_KEYS.steeringGrants);
    else await writeSetting(SETTING_KEYS.steeringGrants, steeringGrantsSchema, active);
  }
  return active;
}

export interface IssueGrantInput {
  subjectActionId: string;
  surfaceId?: SurfaceId;
  now?: Date;
  ttlMs?: number;
}

/**
 * Issues a bounded approval only for registry-declared actions that can
 * legally consume grants. The vendored resolver repeats these prohibitions.
 */
export async function issueGrant({
  subjectActionId,
  surfaceId,
  now = new Date(),
  ttlMs = DEFAULT_STEERING_GRANT_TTL_MS,
}: IssueGrantInput): Promise<SteeringGrant> {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > DEFAULT_STEERING_GRANT_TTL_MS) {
    throw new Error("Grant TTL must be greater than zero and no more than four hours.");
  }
  assertGrantableAction(createServerRegistry().requireAction(subjectActionId));
  const active = await listActiveGrants(now);
  const grant = steeringGrantSchema.parse({
    id: randomUUID(),
    subjectActionId,
    ...(surfaceId ? { surfaceId } : {}),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    issuer: "operator-approval",
  });
  await writeSetting(SETTING_KEYS.steeringGrants, steeringGrantsSchema, [...active, grant]);
  return grant;
}

/** Validation shared by the persisted issuer and focused policy tests. */
export function assertGrantableAction(action: AnyCompiledActionDeclaration): void {
  if (action.risk === "destructive") {
    throw new Error(`Cannot issue a scoped grant for destructive action ${action.id}.`);
  }
  if (action.confirmation === "always") {
    throw new Error(`Cannot issue a scoped grant for confirmation-always action ${action.id}.`);
  }
}

export async function revokeGrant(id: string): Promise<void> {
  const active = await listActiveGrants();
  const remaining = active.filter((grant) => grant.id !== id);
  if (remaining.length === 0) await deleteSetting(SETTING_KEYS.steeringGrants);
  else await writeSetting(SETTING_KEYS.steeringGrants, steeringGrantsSchema, remaining);
}
