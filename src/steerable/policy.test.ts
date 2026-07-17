import { beforeEach, describe, expect, it, vi } from "vitest";

const settingsState = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/core/settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/core/settings")>();
  return {
    ...actual,
    readSetting: vi.fn(async (key: string, schema: { parse(value: unknown): unknown }) => {
      const value = settingsState.get(key);
      return value === undefined ? null : schema.parse(value);
    }),
    writeSetting: vi.fn(async (key: string, schema: { parse(value: unknown): unknown }, value: unknown) => {
      settingsState.set(key, schema.parse(value));
    }),
    deleteSetting: vi.fn(async (key: string) => {
      settingsState.delete(key);
    }),
  };
});

import { CapabilityRegistry, defineAction, resolveActionPolicy, type ScopedGrant } from "@steerable/core";
import { SETTING_KEYS, steeringAutonomySchema } from "@/core/settings";
import { actionMeta } from "@/steerable/capabilities/meta";
import { createServerRegistry } from "@/steerable/registry.server";
import {
  buildPolicyInputs,
  assertGrantableAction,
  issueGrant,
  listActiveGrants,
  resolveSteeringAction,
  resolveSteeringChain,
  type SteeringGrant,
} from "./policy.server";

const now = new Date("2026-07-10T12:00:00.000Z");
const grant = (overrides: Partial<SteeringGrant> = {}): SteeringGrant => ({
  id: "00000000-0000-4000-8000-000000000060",
  subjectActionId: "poll.trigger_run",
  issuedAt: "2026-07-10T12:00:00.000Z",
  expiresAt: "2026-07-10T16:00:00.000Z",
  issuer: "operator-approval",
  ...overrides,
});

describe("Peregrine steering policy", () => {
  beforeEach(() => settingsState.clear());

  it("resolves every real compiled declaration to the §5 creative-tool matrix", () => {
    const registry = createServerRegistry();
    const expected: Record<string, string> = {
      "tracker.create_application": "Optimistic chain",
      "tracker.update_application": "Optimistic chain",
      "tracker.set_stage": "Optimistic chain",
      "tracker.delete_application": "Gated suffix",
      "jobs.set_track_status": "Optimistic chain",
      "jobs.set_status": "Optimistic chain",
      "watchlist.add_company": "Optimistic chain",
      "watchlist.update_company": "Optimistic chain",
      "watchlist.retry_resolve": "Optimistic chain",
      "watchlist.promote_company": "Optimistic chain",
      "watchlist.dismiss_discovered": "Optimistic chain",
      "poll.trigger_run": "Gated suffix",
      "settings.set_freshness": "Optimistic chain",
      "settings.set_caps": "Optimistic chain",
      "settings.set_timezone": "Optimistic chain",
      "settings.set_poll_schedule": "Optimistic chain",
      "settings.set_filter_policy": "Gated suffix",
      "settings.update_profile": "Optimistic chain",
      "nav.open_surface": "Instant execution",
    };

    for (const action of registry.getAllActions()) {
      expect(resolveSteeringAction(action, { surfaceId: "settings", now }).finalMode).toBe(expected[action.id]);
    }
  });

  it("leaves the safe reversible navigation canary ungated", () => {
    const action = createServerRegistry().requireAction("nav.open_surface");
    expect(resolveSteeringAction(action, { surfaceId: "settings", now }).finalMode).toBe("Instant execution");
  });

  it("marks the safe prefix and gated suffix boundary of a mixed chain", () => {
    const registry = createServerRegistry();
    const decision = resolveSteeringChain([
      registry.requireAction("tracker.create_application"),
      registry.requireAction("tracker.create_application"),
      registry.requireAction("tracker.delete_application"),
    ], { surfaceId: "intercepts", now });
    expect(decision).toMatchObject({
      finalMode: "Gated suffix",
      executedPrefixEndIndex: 1,
      heldSuffixStartIndex: 2,
      requiredGate: { mode: "Gated suffix", startIndex: 2, actionIds: ["tracker.delete_application"] },
    });
  });

  it("honors a user floor but the validated setting has no autonomy-raising mode", () => {
    const action = createServerRegistry().requireAction("nav.open_surface");
    expect(resolveSteeringAction(action, {
      surfaceId: "settings", now, userSetting: { userMinimumMode: "Optimistic chain" },
    }).finalMode).toBe("Optimistic chain");
    expect(steeringAutonomySchema.safeParse({ userMinimumMode: "Instant execution" }).success).toBe(false);
  });

  it("uses a non-destructive scoped grant only in its scope and lifetime", () => {
    const action = createServerRegistry().requireAction("poll.trigger_run");
    expect(resolveSteeringAction(action, { surfaceId: "watchlist", now, grants: [grant()] }).finalMode).toBe("Optimistic chain");
    expect(resolveSteeringAction(action, { surfaceId: "settings", now, grants: [grant({ surfaceId: "watchlist" })] }).finalMode).toBe("Gated suffix");
    expect(buildPolicyInputs({ surfaceId: "watchlist", now, grants: [grant({ expiresAt: "2026-07-10T11:59:59.999Z" })] }).grants).toEqual([]);
  });

  it("prunes expired grants, persists bounded eligible grants, and refuses destructive issuance", async () => {
    settingsState.set(SETTING_KEYS.steeringGrants, [grant({ expiresAt: "2026-07-10T11:59:59.999Z" })]);
    await expect(listActiveGrants(now)).resolves.toEqual([]);
    expect(settingsState.has(SETTING_KEYS.steeringGrants)).toBe(false);
    await expect(issueGrant({ subjectActionId: "tracker.delete_application", now })).rejects.toThrow(/destructive/i);
    expect(settingsState.has(SETTING_KEYS.steeringGrants)).toBe(false);
    const issued = await issueGrant({ subjectActionId: "poll.trigger_run", surfaceId: "watchlist", now });
    expect(issued).toMatchObject({ subjectActionId: "poll.trigger_run", surfaceId: "watchlist", issuer: "operator-approval" });
    expect(await listActiveGrants(now)).toEqual([issued]);
  });

  it("enforces destructive and confirmation-always prohibitions in the vendored resolver too", () => {
    const alwaysMeta = actionMeta.find((action) => action.id === "settings.set_timezone");
    if (!alwaysMeta) throw new Error("settings.set_timezone declaration missing");
    const registry = new CapabilityRegistry({
      actions: [defineAction({
        ...alwaysMeta,
        confirmation: "always",
        execute: () => undefined,
        undo: () => undefined,
      })],
    });
    const maliciousGrant: ScopedGrant = {
      id: "malicious", actionIds: ["settings.set_timezone"], issuer: "operator-approval", subject: "settings.set_timezone",
      grantedMode: "Instant execution", expiresAt: "2026-07-10T16:00:00.000Z",
    };
    const decision = resolveActionPolicy(registry.requireAction("settings.set_timezone"), {
      posture: "creative-tool", currentSurface: "settings", now, grants: [maliciousGrant], allowGrantsToRaiseAutonomy: true,
    });
    expect(decision.finalMode).toBe("Gated suffix");
    expect(decision.rationale.grant.reason).toBe("grant_cannot_suppress_confirmation_always");
    expect(() => assertGrantableAction(registry.requireAction("settings.set_timezone"))).toThrow(/confirmation-always/i);
    const destructive = createServerRegistry().requireAction("tracker.delete_application");
    expect(resolveActionPolicy(destructive, {
      posture: "creative-tool", currentSurface: "intercepts", now,
      grants: [{ ...maliciousGrant, actionIds: [destructive.id] }], allowGrantsToRaiseAutonomy: true,
    }).rationale.grant.reason).toBe("grant_not_allowed_for_destructive_action");
  });

  it("demotes on one explicit runtime signal and records a complete rationale", () => {
    const action = createServerRegistry().requireAction("poll.trigger_run");
    const decision = resolveSteeringAction(action, {
      surfaceId: "watchlist", now,
      runtimeSignals: [{ id: "confidence-low", reasonCode: "runtime:router_confidence" }, { id: "ignored", reasonCode: "runtime:ignored" }],
    });
    expect(decision.finalMode).toBe("Plan preview");
    expect(decision.rationale).toMatchObject({
      actionIds: ["poll.trigger_run"],
      declarationMetadata: [expect.objectContaining({ actionId: "poll.trigger_run", effects: { external: true, cost: "quota", sensitive: false } })],
      selectedPosturePreset: "creative-tool",
      applicableOverrides: [],
      confirmationFloor: { value: "policy", applied: false, reasonCode: "confirmation_floor:policy:none" },
      grant: { used: false, grantIds: [], reason: "no_applicable_grant" },
      runtimeSignalDemotions: [{ id: "confidence-low", reasonCode: "runtime:router_confidence" }],
      finalMode: "Plan preview",
    });
    expect(decision.rationale.reasonCodes).toContain("runtime:router_confidence");
    expect(decision.rationale.effectFloors).toEqual(expect.arrayContaining([
      expect.objectContaining({ dimension: "cost", floorMode: "Gated suffix", applied: true }),
    ]));
  });
});
