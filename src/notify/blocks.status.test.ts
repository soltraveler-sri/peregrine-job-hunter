import { describe, expect, it } from "vitest";
import { buildDigestMessages, type DigestItem } from "./blocks";

const item = (n: number): DigestItem => ({
  jobId: `j${n}`,
  title: `Data Scientist ${n}`,
  companyName: "Acme",
  score: 5,
  locationEligibility: "eligible",
  applyUrl: `https://jobs.lever.co/acme/${n}`,
  track: "main",
});

const options = { dashboardBaseUrl: "https://example.test", timezone: "America/New_York", now: new Date("2026-01-05T14:00:00Z") };

function texts(blocks: unknown[]): string[] {
  return blocks.map((b) => (b as { text?: { text?: string } }).text?.text ?? "");
}

describe("the digest status line", () => {
  it("sits directly under the header, and repeats under every part of a split digest", () => {
    const [single] = buildDigestMessages([item(1)], { ...options, statusLine: "Status: ok" });
    expect(texts(single.blocks)[1]).toBe("_Status: ok_");

    const many = Array.from({ length: 1500 }, (_, n) => item(n));
    const parts = buildDigestMessages(many, { ...options, statusLine: "Status: ok" });
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(texts(part.blocks)[1]).toBe("_Status: ok_");
      expect(part.blocks.length).toBeLessThanOrEqual(50);
    }
  });

  it("is absent when no status line is given", () => {
    const [message] = buildDigestMessages([item(1)], options);
    expect(texts(message.blocks)).not.toContain("_Status: ok_");
  });
});
