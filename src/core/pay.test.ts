import { describe, expect, it } from "vitest";
import { annualizePay, formatAnnualPay } from "./pay";

describe("annualizePay", () => {
  it("annualizes each period", () => {
    expect(annualizePay({ min: 50, max: 60, period: "hour" })).toEqual({ min: 104_000, max: 124_800, mid: 114_400 });
    expect(annualizePay({ min: 2_000, period: "week" })?.max).toBe(104_000);
    expect(annualizePay({ max: 10_000, period: "month" })?.max).toBe(120_000);
    expect(annualizePay({ min: 600, max: 800, period: "day" })?.min).toBe(156_000);
  });

  it("reads a bare salary-sized figure as annual and drops anything implausible", () => {
    expect(annualizePay({ min: 120_000, max: 150_000 })?.mid).toBe(135_000);
    expect(annualizePay({ min: 60, max: 70 })).toBeNull();
    expect(annualizePay({ min: 1, max: 2, period: "year" })).toBeNull();
    expect(annualizePay({ min: 100_000, max: 120_000, period: "hour" })).toBeNull();
    expect(annualizePay({ min: 100_000, currency: "GBP", period: "year" })).toBeNull();
    expect(annualizePay({})).toBeNull();
  });

  it("formats in thousands", () => {
    expect(formatAnnualPay({ min: 150_000, max: 180_000, mid: 165_000 })).toBe("$150k-$180k");
    expect(formatAnnualPay({ min: 150_000, max: 150_000, mid: 150_000 })).toBe("$150k");
  });
});
