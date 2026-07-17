import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry, RegistryCompileError } from "@steerable/core";
import {
  actionMeta,
  factsMeta,
  readToolMeta,
  surfaceMeta,
  validateFactsSnapshot,
} from "@/steerable/capabilities/meta";
import { createServerRegistry } from "@/steerable/registry.server";

const snapshots: Record<string, Record<string, unknown>> = {
  "intercepts.facts": {
    "view.current": "kanban",
    "layout.current": "sweep",
    "counts.by_temperature": {
      new: 1,
      alerted: 0,
      digested: 0,
      applied: 0,
      dismissed: 0,
      archived: 0,
    },
    "counts.by_funnel_stage": { saved: 1, applied: 0, interviewing: 0, offer: 0, rejected: 0 },
    "counts.total_pipeline": 1,
    "counts.total_manual": 0,
    "opportunities.top": [{ id: "job-1", title: "PM", company: "Acme", score: 8 }],
    "filters.active": { status: [], route: [], query: null },
    "poll.last_at": null,
  },
  "job_detail.facts": {
    "job.id": "00000000-0000-4000-8000-000000000001",
    "job.title": "PM",
    "job.company": "Acme",
    "job.score": 8,
    "job.status": "new",
    "job.track_status": null,
    "job.route": "instant",
    "job.apply_url_present": true,
  },
  "watchlist.facts": {
    "counts.by_status": { active: 1, paused: 0, resolve_failed: 0, discovered: 0, ignored: 0 },
    "counts.by_tier": { A: 1, B: 0 },
    "resolve_failed.count": 0,
    "discovered.count": 0,
    "poll.last_at": null,
    "poll_window.active_now": true,
  },
  "letters.facts": {
    "documents.count_by_kind": {
      resume: 1,
      cover_letter_example: 1,
      portfolio: 0,
      style_guide: 1,
      other: 0,
    },
    "instructions.present": true,
    "connected_job.id": "00000000-0000-4000-8000-000000000001",
    "conversation.model": "claude-sonnet-5",
    "draft.attached": false,
  },
  "settings.facts": {
    "caps.weekly": { classifier: 400, enrichment: 350 },
    "freshness.windows": { max_ingest_hours: 48, instant_max_hours: 24 },
    "seniority.policy": {
      escalate_accessible_roles: true,
      accessible_pm_max_years: 5,
      small_company_carve_out: true,
      small_company_max_employees: 20,
    },
    "settings.timezone": "America/New_York",
    "poll_schedule.window": {
      business_hours_only: true,
      start_hour: 9,
      end_hour: 21,
      timezone: "America/New_York",
      weekends: false,
    },
    "profile.present": true,
    "scoring_directives.present": true,
    "models.configured": ["classifier", "enrichment"],
  },
  "ops.facts": {
    "last_run.summary": { started_at: null, jobs_new: 0, errors: 0 },
    "errors.recent_count": 0,
    "usage.this_week": { classifier: { used: 1, cap: 400 }, enrichment: { used: 1, cap: 350 } },
    "health.status": "healthy",
  },
};

describe("steering context layer", () => {
  it("compiles all declared surfaces, facts, and read tools", () => {
    const registry = createServerRegistry(snapshots);
    expect(registry.getAllSurfaces().map((surface) => surface.id)).toEqual(
      surfaceMeta.map((surface) => surface.id),
    );
    expect(registry.getAllFacts().map((facts) => facts.id)).toEqual(
      factsMeta.map((facts) => facts.id),
    );
    expect(registry.getAllReadTools().map((tool) => tool.id)).toEqual(
      readToolMeta.map((tool) => tool.id),
    );
    expect(registry.getAllActions().map((action) => action.id)).toEqual(
      actionMeta.map((action) => action.id),
    );
  });

  it("publishes exactly the strict declared keys for each facts capability", async () => {
    const registry = createServerRegistry(snapshots);
    for (const meta of factsMeta) {
      const values = await registry.getFacts(meta.id)?.publish();
      expect(Object.keys(values ?? {}).sort()).toEqual(
        meta.facts.map((fact) => fact.key).sort(),
      );
      expect(validateFactsSnapshot(meta, snapshots[meta.id])).toBe(snapshots[meta.id]);
    }
  });

  it("rejects duplicate capability IDs and unknown surface references", () => {
    expect(
      () =>
        new CapabilityRegistry({
          surfaces: [{ ...surfaceMeta[0], capabilities: ["missing.tool"] }],
        }),
    ).toThrow(RegistryCompileError);
    expect(
      () => new CapabilityRegistry({ surfaces: [surfaceMeta[0], { ...surfaceMeta[0] }] }),
    ).toThrow(RegistryCompileError);
  });

  it("rejects extra and wrong read-tool params before their query bindings run", () => {
    for (const meta of readToolMeta) {
      const query = vi.fn();
      const registry = createServerRegistry(snapshots, { [meta.id]: query });
      const tool = registry.getReadTool(meta.id);
      expect(tool).toBeDefined();
      expect(() => tool?.params.parse({ unexpected: true })).toThrow();
      expect(query).not.toHaveBeenCalled();
      expect(() => tool?.params.parse("wrong type")).toThrow();
      expect(query).not.toHaveBeenCalled();
    }
  });

  it("rejects extra keys and wrong types before every action executor runs", () => {
    for (const meta of actionMeta) {
      const execute = vi.fn();
      const registry = createServerRegistry(
        snapshots,
        {},
        { [meta.id]: { execute, undo: vi.fn() } },
      );
      const action = registry.requireAction(meta.id);
      expect(() => registry.validateActionParams(action, { unexpected: true })).toThrow();
      const example = meta.examples[0].params as Record<string, unknown>;
      const firstField = Object.keys(example)[0];
      if (firstField)
        expect(() =>
          registry.validateActionParams(action, { ...example, [firstField]: null }),
        ).toThrow();
      else expect(() => registry.validateActionParams(action, "wrong type")).toThrow();
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it("preserves the plan-of-record classifications for every action", () => {
    const registry = createServerRegistry(snapshots);
    const expected = {
      "tracker.create_application": ["mutating", "undoable", "never"],
      "tracker.update_application": ["mutating", "undoable", "never"],
      "tracker.set_stage": ["mutating", "undoable", "never"],
      "tracker.delete_application": ["destructive", "snapshot", "policy"],
      "jobs.set_track_status": ["mutating", "undoable", "never"],
      "jobs.set_status": ["mutating", "undoable", "never"],
      "watchlist.add_company": ["mutating", "undoable", "never"],
      "watchlist.update_company": ["mutating", "undoable", "never"],
      "watchlist.retry_resolve": ["mutating", "undoable", "never"],
      "watchlist.promote_company": ["mutating", "undoable", "never"],
      "watchlist.dismiss_discovered": ["mutating", "undoable", "never"],
      "poll.trigger_run": ["mutating", "irreversible", "policy"],
      "settings.set_freshness": ["mutating", "undoable", "never"],
      "settings.set_caps": ["mutating", "undoable", "never"],
      "settings.set_timezone": ["mutating", "undoable", "never"],
      "settings.set_poll_schedule": ["mutating", "undoable", "never"],
      "settings.set_filter_policy": ["mutating", "undoable", "policy"],
      "settings.update_profile": ["mutating", "undoable", "never"],
      "nav.open_surface": ["safe", "undoable", "never"],
    } as const;
    for (const [id, classification] of Object.entries(expected)) {
      const action = registry.requireAction(id);
      expect([action.risk, action.reversibility.kind, action.confirmation]).toEqual(
        classification,
      );
      expect(action.effects).toEqual(
        id === "poll.trigger_run"
          ? { external: true, cost: "quota", sensitive: false }
          : id === "nav.open_surface"
            ? { external: false, cost: "none", sensitive: false }
            : { external: true, cost: "none", sensitive: false },
      );
    }
  });

  it("toggles intercepts facts and read tools with surface registration", () => {
    const registry = createServerRegistry(snapshots);
    expect(registry.getLiveFacts("intercepts")).toEqual([]);
    expect(registry.getLiveReadTools("intercepts")).toEqual([]);
    registry.registerSurface("intercepts");
    expect(registry.getLiveFacts("intercepts").map((facts) => facts.id)).toEqual([
      "intercepts.facts",
    ]);
    expect(
      registry
        .getLiveReadTools("intercepts")
        .map((tool) => tool.id)
        .sort(),
    ).toEqual(["jobs.list_opportunities", "tracker.list_applications"]);
    expect(
      registry
        .getLiveActions("intercepts")
        .map((action) => action.id)
        .sort(),
    ).toEqual(
      [
        "tracker.create_application",
        "tracker.update_application",
        "tracker.set_stage",
        "tracker.delete_application",
        "jobs.set_track_status",
        "jobs.set_status",
        "nav.open_surface",
      ].sort(),
    );
    registry.deregisterSurface("intercepts");
    expect(registry.getLiveFacts("intercepts")).toEqual([]);
    expect(registry.getLiveReadTools("intercepts")).toEqual([]);
    expect(registry.getLiveActions("intercepts")).toEqual([]);
  });

  it("lists job actions on both surfaces and activates jobs.set_status on either", () => {
    const registry = createServerRegistry(snapshots);
    expect(registry.getSurface("intercepts")?.capabilities).toContain("jobs.set_status");
    expect(registry.getSurface("job-detail")?.capabilities).toContain("jobs.set_status");
    registry.registerSurface("intercepts");
    expect(registry.isActionAvailableOnSurface("jobs.set_status", "intercepts")).toBe(true);
    registry.deregisterSurface("intercepts");
    registry.registerSurface("job-detail");
    expect(registry.isActionAvailableOnSurface("jobs.set_status", "job-detail")).toBe(true);
  });
});
