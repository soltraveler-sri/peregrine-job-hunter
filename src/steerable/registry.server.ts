import { CapabilityRegistry, defineAction, defineFacts, defineReadTool, type ActionExecutionContext, type ActionUndoInput, type ReadToolContext, type RegistryDeclarations } from "@steerable/core";
import {
  deleteTrackedApplicationMutation,
  createTrackedApplicationMutation,
  restoreJobTrackStatus,
  restoreTrackedApplicationFields,
  restoreTrackedApplicationStage,
  setJobTrackStatusMutation,
  setTrackedApplicationStageMutation,
  updateTrackedApplicationMutation,
} from "@/core/mutations/tracker";
import { restoreJobStatus, setJobStatusMutation } from "@/core/mutations/jobs";
import {
  addCompanyMutation,
  deleteCompanyMutation,
  dismissDiscoveredMutation,
  promoteCompanyMutation,
  restoreCompanyFields,
  retryResolveMutation,
  updateCompanyMutation,
} from "@/core/mutations/watchlist";
import { triggerPollMutation } from "@/core/mutations/poll";
import { openSurfaceMutation, type SurfaceId } from "@/core/mutations/navigation";
import {
  restoreSetting,
  setCapsMutation,
  setFilterPolicyMutation,
  setFreshnessMutation,
  setPollScheduleMutation,
  setTimezoneMutation,
  timezoneSchema,
  updateProfileMutation,
} from "@/core/mutations/settings";
import { filterPolicySchema, freshnessPolicySchema, llmCapsSchema, operatorProfileSchema } from "@/core/types";
import { pollScheduleSchema } from "@/core/poll-schedule";
import { SETTING_KEYS } from "@/core/settings";
import { actionMeta, factsMeta, readToolMeta, surfaceMeta, validateFactsSnapshot, type ActionMeta, type ReadToolMeta } from "@/steerable/capabilities/meta";
import * as queries from "@/steerable/queries";

export type FactsSnapshotByCapability = Partial<Record<(typeof factsMeta)[number]["id"], Record<string, unknown>>>;

export type QueryBinding = (params: never, context: ReadToolContext) => Promise<unknown>;
export interface ActionBinding {
  execute(params: never, context: ActionExecutionContext): Promise<unknown>;
  undo?(input: ActionUndoInput, context: ActionExecutionContext): Promise<unknown>;
}

const queryBindings: Record<string, QueryBinding> = {
  "jobs.list_opportunities": (params) => queries.listOpportunities(params),
  "jobs.get_job": (params) => queries.getJob(params),
  "tracker.list_applications": (params) => queries.listApplications(params),
  "watchlist.list_companies": (params) => queries.listCompanies(params),
  "ops.get_poll_status": (params) => queries.getPollStatus(params),
  "ops.get_usage": () => queries.getUsage(),
  "settings.get_settings": () => queries.getSettings(),
};

function requireMutationResult<T>(result: T | null, actionId: string): T {
  if (!result) throw new Error(`${actionId} target was not found.`);
  return result;
}

const actionBindings: Record<string, ActionBinding> = {
  "tracker.create_application": {
    execute: (params) => createTrackedApplicationMutation(params),
    undo: async ({ result }) => requireMutationResult(
      await deleteTrackedApplicationMutation((result as Awaited<ReturnType<typeof createTrackedApplicationMutation>>).id),
      "tracker.create_application undo",
    ),
  },
  "tracker.update_application": {
    execute: async (params) => requireMutationResult(await updateTrackedApplicationMutation(params), "tracker.update_application"),
    undo: async ({ params, result }) => requireMutationResult(
      await restoreTrackedApplicationFields(
        (params as Parameters<typeof updateTrackedApplicationMutation>[0]).id,
        (result as NonNullable<Awaited<ReturnType<typeof updateTrackedApplicationMutation>>>).prior,
      ),
      "tracker.update_application undo",
    ),
  },
  "tracker.set_stage": {
    execute: async (params) => requireMutationResult(await setTrackedApplicationStageMutation(params), "tracker.set_stage"),
    undo: async ({ params, result }) => requireMutationResult(
      await restoreTrackedApplicationStage(
        (params as Parameters<typeof setTrackedApplicationStageMutation>[0]).id,
        (result as NonNullable<Awaited<ReturnType<typeof setTrackedApplicationStageMutation>>>).prior,
      ),
      "tracker.set_stage undo",
    ),
  },
  "tracker.delete_application": {
    execute: async (params) => requireMutationResult(
      await deleteTrackedApplicationMutation((params as { id: string }).id),
      "tracker.delete_application",
    ),
  },
  "jobs.set_track_status": {
    execute: async (params) => requireMutationResult(await setJobTrackStatusMutation(params), "jobs.set_track_status"),
    undo: async ({ params, result }) => requireMutationResult(
      await restoreJobTrackStatus(
        (params as Parameters<typeof setJobTrackStatusMutation>[0]).id,
        (result as NonNullable<Awaited<ReturnType<typeof setJobTrackStatusMutation>>>).prior,
      ),
      "jobs.set_track_status undo",
    ),
  },
  "jobs.set_status": {
    execute: async (params) => requireMutationResult(await setJobStatusMutation(params), "jobs.set_status"),
    undo: async ({ params, result }) => requireMutationResult(
      await restoreJobStatus(
        (params as Parameters<typeof setJobStatusMutation>[0]).id,
        (result as NonNullable<Awaited<ReturnType<typeof setJobStatusMutation>>>).prior,
      ),
      "jobs.set_status undo",
    ),
  },
  "watchlist.add_company": {
    execute: (params) => addCompanyMutation(params),
    undo: async ({ result }) => requireMutationResult(await deleteCompanyMutation((result as Awaited<ReturnType<typeof addCompanyMutation>>).row.id), "watchlist.add_company undo"),
  },
  "watchlist.update_company": {
    execute: async (params) => requireMutationResult(await updateCompanyMutation(params), "watchlist.update_company"),
    undo: async ({ params, result }) => requireMutationResult(await restoreCompanyFields((params as { id: string }).id, (result as NonNullable<Awaited<ReturnType<typeof updateCompanyMutation>>>).prior), "watchlist.update_company undo"),
  },
  "watchlist.retry_resolve": {
    execute: (params) => retryResolveMutation(params),
    undo: async ({ params, result }) => {
      const mutation = result as Awaited<ReturnType<typeof retryResolveMutation>>;
      if (!mutation.row || !mutation.prior) return { skipped: "probe_did_not_update_company" };
      return requireMutationResult(await restoreCompanyFields((params as { id: string }).id, mutation.prior), "watchlist.retry_resolve undo");
    },
  },
  "watchlist.promote_company": {
    execute: async (params) => requireMutationResult(await promoteCompanyMutation(params), "watchlist.promote_company"),
    undo: async ({ params, result }) => requireMutationResult(await restoreCompanyFields((params as { id: string }).id, (result as NonNullable<Awaited<ReturnType<typeof promoteCompanyMutation>>>).prior), "watchlist.promote_company undo"),
  },
  "watchlist.dismiss_discovered": {
    execute: async (params) => requireMutationResult(await dismissDiscoveredMutation(params), "watchlist.dismiss_discovered"),
    undo: async ({ params, result }) => requireMutationResult(await restoreCompanyFields((params as { id: string }).id, (result as NonNullable<Awaited<ReturnType<typeof dismissDiscoveredMutation>>>).prior), "watchlist.dismiss_discovered undo"),
  },
  "poll.trigger_run": { execute: () => triggerPollMutation() },
  "settings.set_freshness": {
    execute: (params) => setFreshnessMutation(params),
    undo: ({ result }) => restoreSetting(SETTING_KEYS.freshnessPolicy, freshnessPolicySchema, (result as Awaited<ReturnType<typeof setFreshnessMutation>>).prior),
  },
  "settings.set_caps": {
    execute: (params) => setCapsMutation(params),
    undo: ({ result }) => restoreSetting(SETTING_KEYS.llmCaps, llmCapsSchema, (result as Awaited<ReturnType<typeof setCapsMutation>>).prior),
  },
  "settings.set_timezone": {
    execute: (params) => setTimezoneMutation((params as { timezone: string }).timezone),
    undo: ({ result }) => restoreSetting(SETTING_KEYS.timezone, timezoneSchema, (result as Awaited<ReturnType<typeof setTimezoneMutation>>).prior),
  },
  "settings.set_poll_schedule": {
    execute: (params) => setPollScheduleMutation(params),
    undo: ({ result }) => restoreSetting(SETTING_KEYS.pollSchedule, pollScheduleSchema, (result as Awaited<ReturnType<typeof setPollScheduleMutation>>).prior),
  },
  "settings.set_filter_policy": {
    execute: (params) => setFilterPolicyMutation(params),
    undo: ({ result }) => restoreSetting(SETTING_KEYS.filterPolicy, filterPolicySchema, (result as Awaited<ReturnType<typeof setFilterPolicyMutation>>).prior),
  },
  "settings.update_profile": {
    execute: (params) => updateProfileMutation((params as { markdown: string }).markdown),
    undo: ({ result }) => restoreSetting(SETTING_KEYS.operatorProfile, operatorProfileSchema, (result as Awaited<ReturnType<typeof updateProfileMutation>>).prior),
  },
  "nav.open_surface": {
    execute: async (params, context) => openSurfaceMutation((params as { surface: SurfaceId }).surface, context.surfaceId as SurfaceId),
    undo: async ({ result }) => ({ kind: "navigate", surface: (result as ReturnType<typeof openSurfaceMutation>).priorSurface }),
  },
};

/** Compiles server-only queries and request-scoped fact publishers around isomorphic meta. */
export function createServerRegistryDeclarations(
  factsSnapshot: FactsSnapshotByCapability = {},
  bindings: Partial<Record<string, QueryBinding>> = {},
  actions: Partial<Record<string, ActionBinding>> = {},
  actionDeclarations: readonly ActionMeta[] = actionMeta,
  readToolDeclarations: readonly ReadToolMeta[] = readToolMeta,
): RegistryDeclarations {
  const declaredCapabilityIds = new Set([...actionDeclarations.map((meta) => meta.id), ...readToolDeclarations.map((meta) => meta.id), ...factsMeta.map((meta) => meta.id)]);
  return {
    actions: actionDeclarations.map((meta) => defineAction({
      ...meta,
      ...(actions[meta.id] ?? actionBindings[meta.id]),
    })),
    readTools: readToolDeclarations.map((meta) => defineReadTool({
      ...meta,
      query: (bindings[meta.id] ?? queryBindings[meta.id]) as never,
    })),
    facts: factsMeta.map((meta) => defineFacts({
      ...meta,
      publish: () => {
        const snapshot = factsSnapshot[meta.id];
        if (!snapshot) throw new Error(`No request-scoped facts snapshot supplied for ${meta.id}.`);
        return validateFactsSnapshot(meta, snapshot);
      },
    })),
    surfaces: surfaceMeta.map((surface) => ({ ...surface, capabilities: surface.capabilities.filter((id) => declaredCapabilityIds.has(id)) })),
  };
}

export function createServerRegistry(
  factsSnapshot: FactsSnapshotByCapability = {},
  bindings: Partial<Record<string, QueryBinding>> = {},
  actions: Partial<Record<string, ActionBinding>> = {},
  actionDeclarations: readonly ActionMeta[] = actionMeta,
  readToolDeclarations: readonly ReadToolMeta[] = readToolMeta,
): CapabilityRegistry {
  return new CapabilityRegistry(createServerRegistryDeclarations(factsSnapshot, bindings, actions, actionDeclarations, readToolDeclarations));
}
