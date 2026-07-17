import { describe, expect, it } from "vitest";
import {
  buildInteractiveInterceptFacts,
  type InterceptsLedgerFilters,
} from "./intercepts-facts";

const emptyFilters: InterceptsLedgerFilters = {
  status: "active",
  origin: "",
  route: "",
  eligibility: "",
  company: "",
  minScore: "",
};

describe("buildInteractiveInterceptFacts", () => {
  it("publishes the layout the operator actually selected", () => {
    expect(buildInteractiveInterceptFacts({}, "kanban", "funnel", emptyFilters)).toMatchObject({
      "view.current": "kanban",
      "layout.current": "funnel",
    });
  });

  it("publishes active ledger filters instead of the server defaults", () => {
    const facts = buildInteractiveInterceptFacts({}, "ledger", "strata", {
      ...emptyFilters,
      route: "instant",
      company: "Acme",
      minScore: "7",
    });

    expect(facts["filters.active"]).toEqual({
      status: ["new", "alerted", "digested"],
      route: ["instant"],
      query: "company:Acme min-score:7",
    });
  });
});
