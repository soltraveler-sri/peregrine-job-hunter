import { describe, expect, it } from "vitest";
import { ExecutionEngine, InMemoryLedger } from "@steerable/core";
import type { Db } from "@/db/client";
import { jobs, trackedApplications, type TrackedApplicationRecord } from "@/db/schema";
import {
  createTrackedApplicationMutation,
  deleteTrackedApplicationMutation,
  restoreJobTrackStatus,
  restoreTrackedApplicationFields,
  restoreTrackedApplicationStage,
  setJobTrackStatusMutation,
  setTrackedApplicationStageMutation,
  updateTrackedApplicationMutation,
} from "@/core/mutations/tracker";
import { restoreJobStatus, setJobStatusMutation } from "@/core/mutations/jobs";
import { createServerRegistry, type ActionBinding } from "@/steerable/registry.server";
import { createTrackerSnapshotAdapter } from "@/steerable/snapshot.server";

type FakeTrackerRow = TrackedApplicationRecord;
type FakeJobRow = {
  id: string;
  status: "new" | "alerted" | "digested" | "applied" | "dismissed" | "archived";
  trackStatus: "saved" | "applied" | "interviewing" | "offer" | "rejected" | null;
  statusChangedAt: Date;
};

interface FakeState {
  tracker: FakeTrackerRow[];
  jobs: FakeJobRow[];
}

const TRACKER_ID = "00000000-0000-4000-8000-000000000001";
const JOB_ID = "00000000-0000-4000-8000-000000000002";
const EARLIER = new Date("2026-07-01T12:00:00.000Z");

function initialState(): FakeState {
  return {
    tracker: [{
      id: TRACKER_ID,
      title: "Product Manager",
      company: "Acme",
      status: "applied",
      description: "Initial note",
      sortOrder: 0,
      createdAt: EARLIER,
      updatedAt: EARLIER,
    }],
    jobs: [{ id: JOB_ID, status: "new", trackStatus: null, statusChangedAt: EARLIER }],
  };
}

function fakeDb(state: FakeState): Db {
  let created = 100;
  const tableRows = (table: unknown): Record<string, unknown>[] => {
    if (table === trackedApplications) return state.tracker as unknown as Record<string, unknown>[];
    if (table === jobs) return state.jobs as unknown as Record<string, unknown>[];
    throw new Error("Unexpected fake table.");
  };
  const project = (row: Record<string, unknown>, projection?: Record<string, unknown>) =>
    projection ? Object.fromEntries(Object.keys(projection).map((key) => [key, row[key]])) : { ...row };
  const whereId = (condition: unknown): string => {
    const chunks = (condition as { queryChunks?: { value?: unknown }[] })?.queryChunks ?? [];
    const value = chunks.find((chunk) => typeof chunk.value === "string")?.value;
    if (typeof value !== "string") throw new Error("Fake DB expected an id equality condition.");
    return value;
  };

  const db = {
    select(projection?: Record<string, unknown>) {
      let table: unknown;
      let id: string | undefined;
      let limit: number | undefined;
      const run = () => tableRows(table)
        .filter((row) => id === undefined || row.id === id)
        .slice(0, limit)
        .map((row) => project(row, projection));
      const chain = {
        from(next: unknown) { table = next; return chain; },
        where(condition: unknown) { id = whereId(condition); return chain; },
        limit(next: number) { limit = next; return chain; },
        then(resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
          return Promise.resolve(run()).then(resolve, reject);
        },
      };
      return chain;
    },
    insert(table: unknown) {
      return {
        values(input: Record<string, unknown> | Record<string, unknown>[]) {
          const values = Array.isArray(input) ? input : [input];
          let inserted: Record<string, unknown>[] | undefined;
          const run = () => {
            if (inserted) return inserted;
            const rows = tableRows(table);
            inserted = values.map((value) => {
              const now = new Date("2026-07-10T12:00:00.000Z");
              const row = table === trackedApplications
                ? { company: "", status: "saved", description: "", sortOrder: 0, createdAt: now, updatedAt: now, id: `00000000-0000-4000-8000-${String(++created).padStart(12, "0")}`, ...value }
                : { ...value };
              if (rows.some((existing) => existing.id === row.id)) throw new Error("duplicate id");
              rows.push(row);
              return row;
            });
            return inserted;
          };
          return {
            returning(projection?: Record<string, unknown>) {
              return Promise.resolve(run().map((row) => project(row, projection)));
            },
            then(resolve: (rows: unknown[]) => unknown, reject?: (reason: unknown) => unknown) {
              return Promise.resolve(run()).then(resolve, reject);
            },
          };
        },
      };
    },
    update(table: unknown) {
      return {
        set(values: Record<string, unknown>) {
          let id: string;
          return {
            where(condition: unknown) {
              id = whereId(condition);
              return {
                returning(projection?: Record<string, unknown>) {
                  const row = tableRows(table).find((candidate) => candidate.id === id);
                  if (!row) return Promise.resolve([]);
                  Object.assign(row, values);
                  return Promise.resolve([project(row, projection)]);
                },
              };
            },
          };
        },
      };
    },
    delete(table: unknown) {
      return {
        where(condition: unknown) {
          const id = whereId(condition);
          return {
            returning(projection?: Record<string, unknown>) {
              const rows = tableRows(table);
              const index = rows.findIndex((row) => row.id === id);
              if (index < 0) return Promise.resolve([]);
              const [row] = rows.splice(index, 1);
              return Promise.resolve([project(row, projection)]);
            },
          };
        },
      };
    },
  };
  return db as unknown as Db;
}

function required<T>(value: T | null): T {
  if (!value) throw new Error("Expected fake row to exist.");
  return value;
}

function bindings(db: Db): Record<string, ActionBinding> {
  return {
    "tracker.create_application": {
      execute: (params) => createTrackedApplicationMutation(params, db),
      undo: async ({ result }) => required(await deleteTrackedApplicationMutation((result as FakeTrackerRow).id, db)),
    },
    "tracker.update_application": {
      execute: async (params) => required(await updateTrackedApplicationMutation(params, db)),
      undo: async ({ params, result }) => restoreTrackedApplicationFields(
        (params as { id: string }).id,
        (result as NonNullable<Awaited<ReturnType<typeof updateTrackedApplicationMutation>>>).prior,
        db,
      ),
    },
    "tracker.set_stage": {
      execute: async (params) => required(await setTrackedApplicationStageMutation(params, db)),
      undo: async ({ params, result }) => restoreTrackedApplicationStage(
        (params as { id: string }).id,
        (result as NonNullable<Awaited<ReturnType<typeof setTrackedApplicationStageMutation>>>).prior,
        db,
      ),
    },
    "tracker.delete_application": {
      execute: async (params) => required(await deleteTrackedApplicationMutation((params as { id: string }).id, db)),
    },
    "jobs.set_track_status": {
      execute: async (params) => required(await setJobTrackStatusMutation(params, db)),
      undo: async ({ params, result }) => restoreJobTrackStatus(
        (params as { id: string }).id,
        (result as NonNullable<Awaited<ReturnType<typeof setJobTrackStatusMutation>>>).prior,
        db,
      ),
    },
    "jobs.set_status": {
      execute: async (params) => required(await setJobStatusMutation(params, db)),
      undo: async ({ params, result }) => restoreJobStatus(
        (params as { id: string }).id,
        (result as NonNullable<Awaited<ReturnType<typeof setJobStatusMutation>>>).prior,
        db,
      ),
    },
  };
}

describe("tracker and jobs core mutations", () => {
  it("applies all six mutations and returns the prior state required by undo", async () => {
    const state = initialState();
    const db = fakeDb(state);

    const created = await createTrackedApplicationMutation({ title: "Staff PM", company: "Orbit", status: "applied", description: "Applied" }, db);
    expect(state.tracker.find((row) => row.id === created.id)).toMatchObject({ title: "Staff PM", company: "Orbit" });

    const updated = required(await updateTrackedApplicationMutation({ id: TRACKER_ID, title: "Principal PM", company: "Acme", status: "interviewing", description: "Screen booked" }, db));
    expect(updated.prior).toEqual({ title: "Product Manager", company: "Acme", status: "applied", description: "Initial note", updatedAt: EARLIER });
    expect(updated.row).toMatchObject({ title: "Principal PM", status: "interviewing" });

    const staged = required(await setTrackedApplicationStageMutation({ id: TRACKER_ID, status: "offer" }, db));
    expect(staged.prior.status).toBe("interviewing");
    expect(staged.row.status).toBe("offer");

    const tracked = required(await setJobTrackStatusMutation({ id: JOB_ID, status: "applied" }, db));
    expect(tracked.prior.trackStatus).toBeNull();
    expect(tracked.trackStatus).toBe("applied");

    // JOB_ID was filed into the funnel (trackStatus="applied") just above, so
    // the prior snapshot now carries it — undo restores the funnel stage too.
    const triaged = required(await setJobStatusMutation({ id: JOB_ID, status: "dismissed" }, db));
    expect(triaged.prior).toEqual({ status: "new", statusChangedAt: EARLIER, trackStatus: "applied" });
    expect(triaged.status).toBe("dismissed");

    const deleted = required(await deleteTrackedApplicationMutation(TRACKER_ID, db));
    expect(deleted.id).toBe(TRACKER_ID);
    expect(state.tracker.some((row) => row.id === TRACKER_ID)).toBe(false);
  });

  it("materializes a funnel stage when a job is flipped to applied (one-way sync, §B)", async () => {
    const state = initialState();
    const db = fakeDb(state);
    const row = state.jobs.find((j) => j.id === JOB_ID)!;

    // new → applied with no prior funnel stage: auto-enter the Applied column.
    required(await setJobStatusMutation({ id: JOB_ID, status: "applied" }, db));
    expect(row.trackStatus).toBe("applied");
  });

  it("never clobbers an existing funnel stage on the apply flip (§B)", async () => {
    const state = initialState();
    state.jobs[0].trackStatus = "interviewing";
    const db = fakeDb(state);
    const row = state.jobs.find((j) => j.id === JOB_ID)!;

    // An operator already advanced this to Interviewing — the sync must not
    // reset it back to Applied.
    required(await setJobStatusMutation({ id: JOB_ID, status: "applied" }, db));
    expect(row.trackStatus).toBe("interviewing");
  });

  it("reverting applied → new clears only the auto-materialized stage (§B symmetric)", async () => {
    const state = initialState();
    const db = fakeDb(state);
    const row = state.jobs.find((j) => j.id === JOB_ID)!;

    // Mis-click path: applied (auto-enters funnel) then reverted to new — the
    // funnel card must leave with it.
    required(await setJobStatusMutation({ id: JOB_ID, status: "applied" }, db));
    expect(row.trackStatus).toBe("applied");
    required(await setJobStatusMutation({ id: JOB_ID, status: "new" }, db));
    expect(row.status).toBe("new");
    expect(row.trackStatus).toBeNull();
  });

  it("reverting applied → new keeps an explicit later stage (§B symmetric)", async () => {
    const state = initialState();
    const db = fakeDb(state);
    const row = state.jobs.find((j) => j.id === JOB_ID)!;

    required(await setJobStatusMutation({ id: JOB_ID, status: "applied" }, db));
    row.trackStatus = "interviewing"; // operator advanced the stage explicitly
    required(await setJobStatusMutation({ id: JOB_ID, status: "new" }, db));
    expect(row.trackStatus).toBe("interviewing");
  });

  it("does not touch the funnel for dismissed/archived flips (§B)", async () => {
    const state = initialState();
    const db = fakeDb(state);
    const row = state.jobs.find((j) => j.id === JOB_ID)!;

    required(await setJobStatusMutation({ id: JOB_ID, status: "dismissed" }, db));
    expect(row.trackStatus).toBeNull();
  });
});

describe("tracker and jobs executable undo", () => {
  const cases: { actionId: string; params: Record<string, unknown> }[] = [
    { actionId: "tracker.create_application", params: { title: "Staff PM", company: "Orbit" } },
    { actionId: "tracker.update_application", params: { id: TRACKER_ID, title: "Principal PM", company: "Acme", status: "interviewing", description: "Screen booked" } },
    { actionId: "tracker.set_stage", params: { id: TRACKER_ID, status: "offer" } },
    { actionId: "tracker.delete_application", params: { id: TRACKER_ID } },
    { actionId: "jobs.set_track_status", params: { id: JOB_ID, status: "applied" } },
    { actionId: "jobs.set_status", params: { id: JOB_ID, status: "archived" } },
  ];

  for (const testCase of cases) {
    it(`round-trips ${testCase.actionId} through ExecutionEngine`, async () => {
      const state = initialState();
      const before = structuredClone(state);
      const db = fakeDb(state);
      const registry = createServerRegistry({}, {}, bindings(db));
      registry.registerSurface("intercepts");
      const ledger = new InMemoryLedger();
      const engine = new ExecutionEngine({
        registry,
        ledger,
        snapshotStore: createTrackerSnapshotAdapter(db),
        approvalHook: async () => ({ status: "approved" }),
      });

      const run = engine.executeChain({
        intent: testCase.actionId,
        surfaceId: "intercepts",
        posture: "creative-tool",
        steps: [{ actionId: testCase.actionId, params: testCase.params }],
      });
      await expect(run.done).resolves.toMatchObject({ status: "succeeded" });
      if (testCase.actionId === "tracker.delete_application") expect(state.tracker).toHaveLength(0);
      if (testCase.actionId === "jobs.set_track_status") expect(state.jobs[0].trackStatus).toBe("applied");
      await expect(run.undoAll()).resolves.toMatchObject({ status: "succeeded", undoneStepIds: ["step_1"] });
      expect(state).toEqual(before);
    });
  }
});
