import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/dashboard-auth", () => ({ isAuthed: vi.fn() }));
vi.mock("@/steerable/ledger/undo-service", () => ({
  UndoInvocationError: class UndoInvocationError extends Error {},
  undoInvocation: vi.fn(),
}));

import { isAuthed } from "@/lib/dashboard-auth";
import { undoInvocation } from "@/steerable/ledger/undo-service";
import { POST } from "./route";

describe("POST /api/steer/undo", () => {
  beforeEach(() => vi.clearAllMocks());

  it("requires the dashboard session before reading the body", async () => {
    vi.mocked(isAuthed).mockResolvedValue(false);
    const response = await POST(
      new Request("http://localhost/api/steer/undo", { method: "POST" }),
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(undoInvocation).not.toHaveBeenCalled();
  });

  it("validates the request shape", async () => {
    vi.mocked(isAuthed).mockResolvedValue(true);
    const response = await POST(
      new Request("http://localhost/api/steer/undo", {
        method: "POST",
        body: JSON.stringify({ invocationId: "" }),
      }),
    );
    expect(response.status).toBe(400);
    expect(undoInvocation).not.toHaveBeenCalled();
  });

  it("returns the durable undo outcome", async () => {
    vi.mocked(isAuthed).mockResolvedValue(true);
    vi.mocked(undoInvocation).mockResolvedValue({
      invocationId: "inv_1",
      requestedStepId: "step_1",
      status: "succeeded",
      perHandleResults: [{ stepId: "step_1", handleId: "handle_1", status: "succeeded" }],
      disclosures: [],
    });
    const response = await POST(
      new Request("http://localhost/api/steer/undo", {
        method: "POST",
        body: JSON.stringify({ invocationId: "inv_1", stepId: "step_1" }),
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "succeeded",
      disclosures: [],
    });
    expect(undoInvocation).toHaveBeenCalledWith({ invocationId: "inv_1", stepId: "step_1" });
  });
});
