import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isAuthed: vi.fn(),
  flush: vi.fn(),
  routeIntent: vi.fn(),
  execute: vi.fn(),
  loop: vi.fn(),
}));

vi.mock("@/lib/dashboard-auth", () => ({ isAuthed: mocks.isAuthed }));
vi.mock("@/steerable/ledger", () => ({
  DbActionLedger: { load: vi.fn(async () => ({ flush: mocks.flush })) },
}));
vi.mock("@/steerable/registry.server", () => ({
  createServerRegistry: vi.fn(() => ({
    registerSurface: vi.fn(),
    getLiveFacts: vi.fn(() => [{ publish: vi.fn(async () => ({})) }]),
  })),
}));
vi.mock("@/steerable/router", () => ({
  routeSteeringIntent: mocks.routeIntent,
  SteeringCapExhaustedError: class SteeringCapExhaustedError extends Error {},
}));
vi.mock("@/steerable/runtime", () => ({
  encodeNdjson: (event: unknown) => `${JSON.stringify(event)}\n`,
  NDJSON_HEADERS: { "Content-Type": "application/x-ndjson" },
  executeRoutedIntent: mocks.execute,
  runWorkflowLoop: mocks.loop,
}));

import { POST } from "./route";

function request() {
  return new Request("http://localhost/api/steer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "hello", history: [], surfaceId: "intercepts", facts: {} }),
  });
}

describe("POST /api/steer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isAuthed.mockResolvedValue(true);
    mocks.flush.mockResolvedValue(undefined);
    mocks.routeIntent.mockResolvedValue({
      routeClass: "answer",
      source: "deterministic",
      answer: "Ready.",
    });
    mocks.execute.mockImplementation(async ({ emit }) =>
      emit({ type: "done", mutated: false }),
    );
  });

  it("requires auth before reading a body", async () => {
    mocks.isAuthed.mockResolvedValue(false);
    const response = await POST(new Request("http://localhost/api/steer", { method: "POST" }));
    expect(response.status).toBe(401);
    expect(mocks.routeIntent).not.toHaveBeenCalled();
  });

  it("awaits ledger.flush before completing a successful NDJSON stream", async () => {
    let flushed = false;
    mocks.flush.mockImplementation(async () => {
      await Promise.resolve();
      flushed = true;
    });
    const response = await POST(request());
    const text = await response.text();
    expect(text).toContain('"type":"done"');
    expect(flushed).toBe(true);
    expect(mocks.flush).toHaveBeenCalledTimes(1);
  });

  it("emits a legible error and still awaits ledger.flush when routing throws", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.routeIntent.mockRejectedValue(new Error("model parse failed"));
    const response = await POST(request());
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("model parse failed"),
    });
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.flush).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith("steering error", {
      message: expect.stringContaining("model parse failed"),
      invocationId: undefined,
    });
    errorLog.mockRestore();
  });
});
