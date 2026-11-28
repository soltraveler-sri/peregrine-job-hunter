import { describe, expect, it } from "vitest";
import { requisitionDecision, type RequisitionSibling } from "./pipeline";

const at = new Date("2026-09-21T13:01:15.186Z");
const board = "https://jobs.lever.co/veeva/8bc42ba2-b07e-4d68-bd57-9ab3a754aaaa";
const linkedin = (n: number) => `https://www.linkedin.com/jobs/view/44334459${n}/`;

function sibling(id: string, applyUrl: string, filterOutcome: string | null, firstSeenAt = at): RequisitionSibling {
  return { id, applyUrl, firstSeenAt, filterOutcome };
}

describe("requisition dedupe (2026-09-22)", () => {
  it("collapses same-batch copies whatever order they are processed in", () => {
    // The IRIS shape: four LinkedIn URLs, one batch, identical first_seen_at.
    // Before the fix, the copy with the larger id processed first saw nothing.
    const rows = ["b", "d", "a", "c"].map((id, i) => sibling(id, linkedin(i), null));
    const winners = rows.filter(
      (self) => requisitionDecision(self, rows.filter((r) => r.id !== self.id)).kind === "new",
    );
    expect(winners.map((r) => r.id)).toEqual(["a"]);
  });

  it("prefers the employer-board copy over an aggregator copy in the same batch", () => {
    const rows = [sibling("a", linkedin(1), null), sibling("z", board, null)];
    const decide = (self: RequisitionSibling) =>
      requisitionDecision(self, rows.filter((r) => r.id !== self.id));
    expect(decide(rows[0])).toEqual({ kind: "duplicate", of: "z" });
    expect(decide(rows[1])).toEqual({ kind: "new" });
  });

  it("dedupes against a copy that was already scored", () => {
    expect(
      requisitionDecision(sibling("b", linkedin(2), null), [sibling("a", linkedin(1), "passed")]),
    ).toEqual({ kind: "duplicate", of: "a" });
  });

  it("lets a board copy confirm a requisition only an aggregator had shown", () => {
    // A posting digested at 5 as unverified from a
    // LinkedIn copy. When the Lever copy arrives it is scored on its merits.
    expect(
      requisitionDecision(sibling("lever", board, null), [sibling("li", linkedin(1), "passed")]),
    ).toEqual({ kind: "confirms", supersedes: ["li"] });
  });

  it("does not re-score when a board copy was already scored", () => {
    expect(
      requisitionDecision(sibling("again", board.replace("aaaa", "bbbb"), null), [
        sibling("first", board, "passed"),
      ]),
    ).toEqual({ kind: "duplicate", of: "first" });
  });

  it("ignores siblings that are duplicates or failed a filter", () => {
    expect(
      requisitionDecision(sibling("b", linkedin(2), null), [
        sibling("a", linkedin(1), "duplicate"),
        sibling("c", linkedin(3), "stale"),
      ]),
    ).toEqual({ kind: "new" });
  });

  it("is not held hostage by a row a crash left unprocessed days ago", () => {
    const old = new Date(at.getTime() - 3 * 24 * 3600_000);
    expect(
      requisitionDecision(sibling("b", linkedin(2), null), [sibling("a", linkedin(1), null, old)]),
    ).toEqual({ kind: "new" });
  });
});
