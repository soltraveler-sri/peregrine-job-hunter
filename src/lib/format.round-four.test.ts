import { describe, expect, it } from "vitest";
import { fmtComp } from "./format";

/** The dashboard shows pay by its period. */
describe("fmtComp with a period", () => {
  it("shows hourly pay with its unit instead of '$0k' (before: $0k–0k)", () => {
    expect(fmtComp(35, 40, "USD", "hour")).toBe("$35–40/hr");
    // Without a stored period it falls back to thousands, which is why
    // adapters store the period whenever the source states one.
    expect(fmtComp(60, 65, "USD")).toBe("$0k–0k");
  });

  it("keeps annual pay in thousands", () => {
    expect(fmtComp(90000, 110000, "USD", "year")).toBe("$90k–110k");
    expect(fmtComp(90000, 110000, "USD", null)).toBe("$90k–110k");
  });
});
