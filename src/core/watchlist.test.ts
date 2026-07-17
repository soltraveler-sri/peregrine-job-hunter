import { describe, expect, it } from "vitest";
import { normalizeCompanyName, normalizeCareersUrl } from "./watchlist";

describe("watchlist dedup normalizers (master-list re-upload safety)", () => {
  it.each([
    ["Linear", "linear"],
    ["Owner.com", "ownercom"],
    ["Method Financial", "methodfinancial"],
    ["Acme Inc", "acme"],
    ["Acme, Inc.", "acme"],
    ["Gojiberry AI", "gojiberryai"],
  ])("name %s → %s", (input, expected) => {
    expect(normalizeCompanyName(input)).toBe(expected);
  });

  it.each([
    ["https://jobs.ashbyhq.com/Linear", "jobs.ashbyhq.com/linear"],
    ["http://www.jobs.ashbyhq.com/linear/", "jobs.ashbyhq.com/linear"],
    ["https://boards.greenhouse.io/stripe///", "boards.greenhouse.io/stripe"],
  ])("url %s → %s", (input, expected) => {
    expect(normalizeCareersUrl(input)).toBe(expected);
  });

  it("name OR url match means duplicate", () => {
    // mirrors the ingest logic's two-set check
    const knownNames = new Set([normalizeCompanyName("Linear")]);
    const knownUrls = new Set([normalizeCareersUrl("https://jobs.ashbyhq.com/Linear")]);
    // same name, different url → dup
    expect(knownNames.has(normalizeCompanyName("LINEAR"))).toBe(true);
    // different name, same url (case/protocol drift) → dup
    expect(knownUrls.has(normalizeCareersUrl("http://jobs.ashbyhq.com/linear/"))).toBe(true);
    // genuinely new → not dup
    expect(knownNames.has(normalizeCompanyName("Granola"))).toBe(false);
    expect(knownUrls.has(normalizeCareersUrl("https://www.granola.ai/jobs"))).toBe(false);
  });
});
