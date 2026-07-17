import { describe, expect, it } from "vitest";
import { llmCapsSchema } from "./types";
import { IMPORT_STALE_MS, importReportView, writeSetting, type ImportReport } from "./settings";

describe("writeSetting validation", () => {
  it("rejects invalid values before touching the database", async () => {
    // No DATABASE_URL is set in unit tests — if validation didn't run first,
    // this would fail with an env error instead of a Zod error.
    await expect(
      writeSetting("llmCaps", llmCapsSchema, {
        classifierWeekly: -1,
        enrichmentWeekly: 40,
      }),
    ).rejects.toThrow(/(too_small|greater than|positive|expected number)/i);
  });
});

describe("importReportView", () => {
  const now = new Date("2026-07-17T12:00:00.000Z");

  it("keeps the import form closed when there is no report", () => {
    expect(importReportView(null, now)).toEqual({ formOpen: false, staleRunning: false });
  });

  it("opens the form after a completed import so another can start immediately", () => {
    const report: ImportReport = {
      status: "complete",
      startedAt: new Date(now.getTime() - 60_000).toISOString(),
      finishedAt: now.toISOString(),
      totalRows: 3,
      inserted: 3,
    };
    // The completed report is information, not a gate — the form stays reachable.
    expect(importReportView(report, now)).toEqual({ formOpen: true, staleRunning: false });
  });

  it("opens the form during an in-progress import without marking it stale", () => {
    const report: ImportReport = {
      status: "running",
      startedAt: new Date(now.getTime() - 30_000).toISOString(),
    };
    expect(importReportView(report, now)).toEqual({ formOpen: true, staleRunning: false });
  });

  it("opens the form for a stuck 'running' report so a cut-off import never blocks re-upload", () => {
    const report: ImportReport = {
      status: "running",
      startedAt: new Date(now.getTime() - IMPORT_STALE_MS - 1).toISOString(),
    };
    expect(importReportView(report, now)).toEqual({ formOpen: true, staleRunning: true });
  });
});
