/**
 * Pay arithmetic, shared by the gate policy and anything that displays pay.
 * Pure: no clock, no I/O.
 */

export const PAY_PERIODS = ["hour", "day", "week", "month", "year"] as const;
export type PayPeriod = (typeof PAY_PERIODS)[number];

/** Working units in a year, for annualizing a stated rate. */
export const PAY_PERIOD_FACTORS: Record<PayPeriod, number> = {
  hour: 2080,
  day: 260,
  week: 52,
  month: 12,
  year: 1,
};

export interface AnnualPay {
  min: number;
  max: number;
  mid: number;
}

/**
 * A stated pay range as annual US dollars, or null when it cannot be read as
 * one: no figure, a currency other than USD (the floor is in USD), or an
 * unknown period. A bare figure with no period counts as annual only when it
 * is plainly a salary (20,000 or more). Results outside a plausible annual
 * range are treated as a misread period and dropped.
 */
export function annualizePay(input: {
  min?: number | null;
  max?: number | null;
  period?: string | null;
  currency?: string | null;
}): AnnualPay | null {
  if (input.currency && input.currency.toUpperCase() !== "USD") return null;
  const lo = input.min ?? input.max ?? null;
  const hi = input.max ?? input.min ?? null;
  if (lo === null || hi === null || lo <= 0 || hi <= 0) return null;
  const factor = input.period
    ? PAY_PERIOD_FACTORS[input.period as PayPeriod]
    : Math.min(lo, hi) >= 20_000
      ? 1
      : undefined;
  if (!factor) return null;
  const min = Math.min(lo, hi) * factor;
  const max = Math.max(lo, hi) * factor;
  if (max < 5_000 || min > 5_000_000) return null;
  return { min, max, mid: (min + max) / 2 };
}

/** "$120k" or "$95k-$130k" for display. */
export function formatAnnualPay(pay: AnnualPay): string {
  const k = (n: number) => `$${Math.round(n / 1000)}k`;
  return pay.min === pay.max ? k(pay.mid) : `${k(pay.min)}-${k(pay.max)}`;
}
