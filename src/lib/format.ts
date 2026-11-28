/** Small display formatters shared by the dashboard surfaces. */

export function timeAgo(date: Date | null | undefined, now = new Date()): string {
  if (!date) return "never";
  const seconds = Math.max(0, (now.getTime() - date.getTime()) / 1000);
  if (seconds < 60) return "<1m";
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

export function fmtDateTime(date: Date | null | undefined, timeZone: string): string {
  if (!date) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

/**
 * Posted pay for the dashboard. Annual pay reads in thousands; any other period
 * reads as posted with its unit.
 */
export function fmtComp(
  compMin: number | null | undefined,
  compMax: number | null | undefined,
  currency: string | null | undefined,
  period?: string | null,
): string | null {
  if (!compMin && !compMax) return null;
  const annual = !period || period === "year";
  const fmt = (n: number) => (annual ? `${Math.round(n / 1000)}k` : `${Number(n.toFixed(2))}`);
  const unit = annual ? "" : `/${period === "hour" ? "hr" : period === "month" ? "mo" : period === "week" ? "wk" : period}`;
  const cur = currency && currency !== "USD" ? `${currency} ` : "$";
  if (compMin && compMax && compMin !== compMax) return `${cur}${fmt(compMin)}–${fmt(compMax)}${unit}`;
  return `${cur}${fmt(compMax ?? compMin ?? 0)}${unit}`;
}

export function stripHtml(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when the ISO timestamp is older than maxAgeMs. */
export function olderThan(iso: string, maxAgeMs: number): boolean {
  return Date.now() - new Date(iso).getTime() > maxAgeMs;
}
