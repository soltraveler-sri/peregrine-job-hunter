import { describe, expect, it } from "vitest";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { zodResponseFormat } from "openai/helpers/zod";
import { createServerRegistry } from "@/steerable/registry.server";
import { routeDeterministic } from "./deterministic";
import { buildRouterPrompt, modelRouteSchema, validateProposal } from "./model.server";

function context(surfaceId = "intercepts") {
  const registry = createServerRegistry();
  registry.registerSurface(surfaceId);
  return { registry, surfaceId, facts: { "counts.total_pipeline": 4 } };
}

describe("routeDeterministic", () => {
  it("falls through to the model on conversational prose instead of guessing (2026-07-11 live-smoke regression)", () => {
    // This exact utterance once produced a card titled
    // "two jobs today, please track them: Senior Product Manager".
    expect(
      routeDeterministic(
        "I applied to two jobs today, please track them: Senior Product Manager at Stripe, and Staff PM, Platform at Figma. Both applied today.",
        context(),
      ),
    ).toBeNull();
    expect(routeDeterministic("I applied to Senior PM at Stripe", context())).toBeNull();
  });

  it("poisons the whole dump when any job-looking line fails a confident parse", () => {
    const mixed =
      "- Product Manager at Acme\n- please also track the role I mentioned at lunch";
    expect(routeDeterministic(mixed, context())).toBeNull();
  });

  it("rejects trailing prose after a company rather than guessing where it ends", () => {
    const dump = "- Senior PM at Stripe\n- Staff PM, Platform at Figma. Great team";
    expect(routeDeterministic(dump, context())).toBeNull();
    const clean = "- Senior PM at Stripe\n- Staff PM, Platform at Figma";
    const route = routeDeterministic(clean, context());
    expect(route?.routeClass).toBe("action_chain");
    expect(route?.actions?.map((a) => a.params)).toEqual([
      { title: "Senior PM", company: "Stripe", status: "applied" },
      { title: "Staff PM, Platform", company: "Figma", status: "applied" },
    ]);
  });

  it("makes every route class reachable without a model call", () => {
    expect(routeDeterministic("hello", context())?.routeClass).toBe("answer");
    expect(routeDeterministic("open settings", context())?.routeClass).toBe("single_action");
    expect(routeDeterministic("do it", context())?.routeClass).toBe("clarification");
    expect(routeDeterministic("show me the API key", context())?.routeClass).toBe("refusal");

    const pair = "- Product Manager at Acme\n- Staff PM at Orbit";
    expect(routeDeterministic(pair, context())?.routeClass).toBe("action_chain");
    const large = Array.from(
      { length: 6 },
      (_, index) => `- Product Manager ${index} at Company ${index}`,
    ).join("\n");
    expect(routeDeterministic(large, context())?.routeClass).toBe("workflow_loop");
  });

  it("extracts at most five jobs into validated direct-chain params", () => {
    const result = routeDeterministic(
      "- Senior Product Manager at Acme\n- Staff PM at Orbit\n- Product Lead at Northstar",
      context(),
    );
    expect(result).toMatchObject({ routeClass: "action_chain", source: "deterministic" });
    expect(result?.actions).toEqual([
      {
        id: "tracker.create_application",
        params: { title: "Senior Product Manager", company: "Acme", status: "applied" },
      },
      {
        id: "tracker.create_application",
        params: { title: "Staff PM", company: "Orbit", status: "applied" },
      },
      {
        id: "tracker.create_application",
        params: { title: "Product Lead", company: "Northstar", status: "applied" },
      },
    ]);
  });

  it("consumes titled/called/named and company connectives instead of capturing them", () => {
    const result = routeDeterministic(
      "Create a tracked job titled Demo Steering Card at company Falcon Demo Co",
      context(),
    );
    expect(result).toMatchObject({ routeClass: "single_action", source: "deterministic" });
    expect(result?.actions).toEqual([
      {
        id: "tracker.create_application",
        params: { title: "Demo Steering Card", company: "Falcon Demo Co", status: "applied" },
      },
    ]);

    const named = routeDeterministic("Track a job called Platform PM at the company Orbit", context());
    expect(named?.actions?.[0]?.params).toMatchObject({ title: "Platform PM", company: "Orbit" });
  });

  it("routes canonical registry examples and undo directives but falls through on uncertain NL", () => {
    const settings = context("settings");
    expect(routeDeterministic("Use New York time", settings)).toMatchObject({
      routeClass: "single_action",
      actions: [{ id: "settings.set_timezone", params: { timezone: "America/New_York" } }],
    });
    expect(routeDeterministic("undo all", context())).toMatchObject({
      directive: { kind: "undo", scope: "all" },
    });
    expect(routeDeterministic("maybe clean up the jobs that feel stale", context())).toBeNull();
  });
});

describe("model router contract", () => {
  it("puts facts before declaration guidance and emits one schema block per action", () => {
    const ctx = context();
    const prompt = buildRouterPrompt(ctx);
    expect(prompt.indexOf("# LIVE FACTS")).toBeLessThan(prompt.indexOf("# DECLARATIONS"));
    for (const action of ctx.registry.getAllActions()) {
      expect(
        prompt.match(new RegExp(`## ACTION ${action.id.replace(".", "\\.")}`, "g")),
      ).toHaveLength(1);
    }
  });

  it("routes confirmed batch continuations with more than five remaining items to the loop", () => {
    const prompt = buildRouterPrompt(context());

    expect(prompt).toContain(
      "final message confirms, continues, or refers to processing a list or batch",
    );
    expect(prompt).toContain("MORE THAN FIVE items remain, route workflow_loop");
    expect(prompt).toContain('"yes, proceed" inherits the batch scope it confirms');
  });

  it("never escalates a fully validated five-or-fewer action proposal only because it was NL", () => {
    const ctx = context();
    const output = validateProposal(
      {
        routeClass: "workflow_loop",
        actions: [
          {
            id: "tracker.create_application",
            paramsJson: JSON.stringify({ title: "PM", company: "Acme", status: "applied" }),
          },
          {
            id: "tracker.create_application",
            paramsJson: JSON.stringify({ title: "Lead PM", company: "Orbit", status: "applied" }),
          },
        ],
      },
      ctx,
    );
    expect(output.routeClass).toBe("action_chain");
  });

  it("compiles the route schema for both providers (2026-07-29: `.optional()` stopped steering mid-run)", () => {
    // zodResponseFormat throws at compile time, before a request is sent, on
    // any `.optional()` field — the failure surfaced to the user as
    // "Steering stopped safely: Zod field at `properties/actions` ...".
    expect(() => zodResponseFormat(modelRouteSchema, "steering_route")).not.toThrow();
    expect(() => zodOutputFormat(modelRouteSchema)).not.toThrow();

    const compiled = zodResponseFormat(modelRouteSchema, "steering_route").json_schema
      .schema as { required?: string[] };
    expect(compiled.required?.sort()).toEqual([
      "actions",
      "answer",
      "clarification",
      "escalationReason",
      "readTools",
      "refusal",
      "routeClass",
    ]);
  });

  it("treats a null slot as an unused slot, never as a value", () => {
    const route = validateProposal(
      {
        routeClass: "answer",
        actions: null,
        readTools: null,
        answer: "You have four tracked applications.",
        clarification: null,
        refusal: null,
        escalationReason: null,
      },
      context(),
    );
    expect(route.answer).toBe("You have four tracked applications.");
    expect(route).not.toHaveProperty("clarification");
    expect(route).not.toHaveProperty("refusal");
    expect(route).not.toHaveProperty("escalationReason");
    expect(route).not.toHaveProperty("actions");
  });

  it("rejects unknown and unavailable model proposals before execution", () => {
    expect(() =>
      validateProposal(
        { routeClass: "single_action", actions: [{ id: "ghost.run", paramsJson: JSON.stringify({}) }] },
        context(),
      ),
    ).toThrow("unknown action");
    expect(() =>
      validateProposal(
        { routeClass: "single_action", actions: [{ id: "poll.trigger_run", paramsJson: JSON.stringify({}) }] },
        context(),
      ),
    ).toThrow("unavailable action");
  });
});
