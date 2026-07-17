import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isAuthed: vi.fn(),
  flush: vi.fn(),
  updateStep: vi.fn(),
  resume: vi.fn(),
  resumeCross: vi.fn(),
  record: {
    recordId: "inv_held",
    approval: { status: "pending" },
    steps: [{ stepId: "step_2", actionId: "gone.action", status: "held" }],
  },
}));

vi.mock("@/lib/dashboard-auth", () => ({ isAuthed: mocks.isAuthed }));
vi.mock("@/steerable/ledger", () => ({
  DbActionLedger: {
    load: vi.fn(async () => ({
      getRecord: vi.fn(() => mocks.record),
      updateStep: mocks.updateStep,
      flush: mocks.flush,
    })),
  },
}));
vi.mock("@/steerable/registry.server", () => ({
  createServerRegistry: vi.fn(() => ({ getAction: vi.fn(() => undefined) })),
}));
vi.mock("@/steerable/runtime", () => ({
  encodeNdjson: (event: unknown) => `${JSON.stringify(event)}\n`,
  NDJSON_HEADERS: { "Content-Type": "application/x-ndjson" },
  resumeCrossSurfaceInvocation: mocks.resumeCross,
  resumeHeldInvocation: mocks.resume,
}));

import { POST } from "./route";

function request(decision: "approve" | "decline" = "approve") {
  return new Request("http://localhost/api/steer/resume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invocationId: "inv_held", decision }),
  });
}

function continuationRequest(body: Record<string, unknown>) {
  return new Request("http://localhost/api/steer/resume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invocationId: "inv_held", ...body }),
  });
}

describe("POST /api/steer/resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isAuthed.mockResolvedValue(true);
    mocks.flush.mockResolvedValue(undefined);
    mocks.resume.mockImplementation(async ({ emit }) =>
      emit({ type: "done", invocationId: "inv_held", mutated: true }),
    );
    mocks.resumeCross.mockImplementation(async ({ emit }) =>
      emit({ type: "done", invocationId: "inv_held", mutated: false }),
    );
  });

  it("streams the same event contract and flushes on approval success", async () => {
    const response = await POST(request());
    expect(await response.text()).toContain('"type":"done"');
    expect(mocks.flush).toHaveBeenCalledTimes(1);
  });

  it("marks held scope failed on revalidation error, executes nothing, and flushes", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.resume.mockRejectedValue(new Error("Unknown action gone.action"));
    const response = await POST(request());
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(mocks.updateStep).toHaveBeenCalledWith(
      "inv_held",
      "step_2",
      expect.objectContaining({
        status: "failed",
        executionResult: expect.objectContaining({ errorCode: "resume_revalidation_failed" }),
      }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: "step", status: "failed" }));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("not executed"),
    });
    expect(mocks.flush).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith("steering error", {
      message: expect.stringContaining("not executed"),
      invocationId: "inv_held",
    });
    errorLog.mockRestore();
  });

  it("dispatches declared registration and timeout continuation modes", async () => {
    await POST(continuationRequest({ surfaceRegistered: "watchlist" }));
    expect(mocks.resumeCross).toHaveBeenLastCalledWith(
      expect.objectContaining({
        invocationId: "inv_held",
        mode: "registered",
        surfaceRegistered: "watchlist",
      }),
    );
    await POST(continuationRequest({ surfaceTimeout: true }));
    expect(mocks.resumeCross).toHaveBeenLastCalledWith(
      expect.objectContaining({ invocationId: "inv_held", mode: "timeout" }),
    );
  });

  it("rejects ambiguous resume modes before touching the ledger", async () => {
    const response = await POST(
      continuationRequest({ decision: "approve", surfaceTimeout: true }),
    );
    expect(response.status).toBe(400);
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(mocks.resumeCross).not.toHaveBeenCalled();
  });
});
