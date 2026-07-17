import { describe, expect, it, vi } from "vitest";
import { CapabilityRegistry, defineAction, emptyParamsSchema } from "@steerable/core";
import type { DbActionLedger } from "@/steerable/ledger";
import { withPreExecutionLedgerBarrier } from "./execution.server";

// Audit finding SA-CONF-079: queued ledger writes must be durable before any
// executor mutates real state; a persistence failure must abort the step
// BEFORE its executor runs, never after.
function stubRegistry(execute: () => Promise<unknown>) {
  return new CapabilityRegistry({
    actions: [
      defineAction({
        id: "test.touch_state",
        title: "Touch state",
        description: "Test-only stub action.",
        params: emptyParamsSchema,
        reads: [],
        writes: ["test.state"],
        risk: "mutating",
        reversibility: { kind: "irreversible" },
        effects: { external: true, cost: "none", sensitive: false },
        confirmation: "never",
        preconditions: [],
        execute,
        guidance: "Test only.",
        examples: [{ user: "touch state", params: {} }],
      }),
    ],
    surfaces: [
      {
        id: "test-surface",
        title: "Test",
        description: "Test surface.",
        capabilities: ["test.touch_state"],
      },
    ],
  });
}

describe("withPreExecutionLedgerBarrier", () => {
  it("blocks the executor when the pre-execution flush fails", async () => {
    const executor = vi.fn(async () => "mutated");
    const ledger = { flush: vi.fn(async () => Promise.reject(new Error("neon down"))) };
    const wrapped = withPreExecutionLedgerBarrier(
      stubRegistry(executor),
      ledger as unknown as DbActionLedger,
    );
    const action = wrapped.requireAction("test.touch_state");
    await expect(action.execute({}, {} as never)).rejects.toThrow(
      /Ledger persistence failed before execution.*neon down/,
    );
    expect(executor).not.toHaveBeenCalled();
  });

  it("runs the executor after a successful flush", async () => {
    const executor = vi.fn(async () => "mutated");
    const ledger = { flush: vi.fn(async () => undefined) };
    const wrapped = withPreExecutionLedgerBarrier(
      stubRegistry(executor),
      ledger as unknown as DbActionLedger,
    );
    const action = wrapped.requireAction("test.touch_state");
    await expect(action.execute({}, {} as never)).resolves.toBe("mutated");
    expect(ledger.flush).toHaveBeenCalledTimes(1);
    expect(executor).toHaveBeenCalledTimes(1);
  });
});
