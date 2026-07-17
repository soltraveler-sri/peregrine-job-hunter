import type { StateKey, StateSnapshot, StateSnapshotAdapter } from "@steerable/core";
import { getDb, type Db } from "@/db/client";
import { trackedApplications, type NewTrackedApplicationRecord } from "@/db/schema";
import { restoreTrackedApplicationRows } from "@/core/mutations/tracker";

export const TRACKER_APPLICATIONS_STATE_KEY = "tracker.applications";

/** Trusted server adapter for the isolated manual tracker table. */
export function createTrackerSnapshotAdapter(
  db?: Db,
  now: () => Date = () => new Date(),
): StateSnapshotAdapter {
  const database = () => (db ??= getDb());
  return {
    async capture(keys: StateKey[]): Promise<StateSnapshot> {
      const values: Record<StateKey, unknown> = {};
      if (keys.includes(TRACKER_APPLICATIONS_STATE_KEY)) {
        values[TRACKER_APPLICATIONS_STATE_KEY] = await database()
          .select()
          .from(trackedApplications);
      }
      return { capturedAt: now().toISOString(), keys: [...keys], values };
    },

    async restore(snapshot: StateSnapshot): Promise<void> {
      const unsupported = snapshot.keys.find((key) => key !== TRACKER_APPLICATIONS_STATE_KEY);
      if (unsupported)
        throw new Error(
          `Tracker snapshot adapter cannot restore unsupported state key ${unsupported}.`,
        );
      if (!snapshot.keys.includes(TRACKER_APPLICATIONS_STATE_KEY)) return;
      const captured = snapshot.values[TRACKER_APPLICATIONS_STATE_KEY];
      if (!Array.isArray(captured)) throw new Error("Invalid tracker applications snapshot.");

      const current = await database().select().from(trackedApplications);
      const currentById = new Map(current.map((row) => [row.id, row]));
      const capturedRows = captured as NewTrackedApplicationRecord[];
      for (const row of capturedRows) {
        if (typeof row?.id !== "string")
          throw new Error("Invalid tracker application row in snapshot.");
        const occupied = currentById.get(row.id);
        if (occupied && !sameTrackerRow(occupied, row)) {
          throw new Error(
            `Cannot restore tracker application ${row.id}: its id is occupied by different state.`,
          );
        }
      }
      const missing = capturedRows.filter((row) => !currentById.has(row.id as string));
      await restoreTrackedApplicationRows(missing, database());
    },
  };
}

function sameTrackerRow(
  left: NewTrackedApplicationRecord,
  right: NewTrackedApplicationRecord,
): boolean {
  const normalize = (value: unknown) => (value instanceof Date ? value.toISOString() : value);
  return (
    [
      "id",
      "title",
      "company",
      "status",
      "description",
      "sortOrder",
      "createdAt",
      "updatedAt",
    ] as const
  ).every((key) => normalize(left[key]) === normalize(right[key]));
}
