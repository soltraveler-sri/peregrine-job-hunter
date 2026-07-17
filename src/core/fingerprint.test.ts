import { describe, expect, it } from "vitest";
import {
  canonicalizeUrl,
  fingerprintDraft,
  fingerprintFallback,
  fingerprintFromUrl,
  normalizeIdentityText,
} from "./fingerprint";
import type { CanonicalJobPostingDraft } from "./types";

const HEX_64 = /^[0-9a-f]{64}$/;

function draft(overrides: Partial<CanonicalJobPostingDraft>): CanonicalJobPostingDraft {
  return {
    source: "greenhouse",
    companyRef: "11111111-1111-1111-1111-111111111111",
    title: "Product Manager",
    locations: ["Remote - US"],
    workplaceType: "remote",
    employmentType: "full_time",
    descriptionHtml: "<p>desc</p>",
    applyUrl: "https://boards.greenhouse.io/acme/jobs/123",
    raw: {},
    ...overrides,
  };
}

describe("canonicalizeUrl (§4.2)", () => {
  it("lowercases the host", () => {
    expect(canonicalizeUrl("https://Boards.Greenhouse.IO/acme/jobs/123")).toBe(
      "https://boards.greenhouse.io/acme/jobs/123",
    );
  });

  it("preserves path case (slugs can be case-sensitive)", () => {
    expect(canonicalizeUrl("https://jobs.lever.co/Acme/ABC-123")).toBe(
      "https://jobs.lever.co/Acme/ABC-123",
    );
  });

  it("strips query params", () => {
    expect(
      canonicalizeUrl("https://boards.greenhouse.io/acme/jobs/123?gh_src=tracking&utm=x"),
    ).toBe("https://boards.greenhouse.io/acme/jobs/123");
  });

  it("strips trailing slashes (including repeated)", () => {
    expect(canonicalizeUrl("https://boards.greenhouse.io/acme/jobs/123///")).toBe(
      "https://boards.greenhouse.io/acme/jobs/123",
    );
  });

  it("collapses duplicate slashes inside the path", () => {
    expect(canonicalizeUrl("https://boards.greenhouse.io//acme//jobs/123")).toBe(
      "https://boards.greenhouse.io/acme/jobs/123",
    );
  });

  it("keeps the hash (SPA boards route jobs through it)", () => {
    expect(canonicalizeUrl("https://example.com/careers?src=x#/job/abc")).toBe(
      "https://example.com/careers#/job/abc",
    );
  });

  it("returns null for unparseable or non-http URLs", () => {
    expect(canonicalizeUrl("not a url")).toBeNull();
    expect(canonicalizeUrl("mailto:jobs@example.com")).toBeNull();
    expect(canonicalizeUrl("ftp://example.com/x")).toBeNull();
  });
});

describe("fingerprintFromUrl", () => {
  it("produces a stable sha256 hex digest", () => {
    const fp = fingerprintFromUrl("https://boards.greenhouse.io/acme/jobs/123");
    expect(fp).toMatch(HEX_64);
    expect(fingerprintFromUrl("https://boards.greenhouse.io/acme/jobs/123")).toBe(fp);
  });

  it("collides for URL variants that differ only in canonicalized parts", () => {
    const a = fingerprintFromUrl("https://BOARDS.greenhouse.io/acme/jobs/123?gh_src=abc");
    const b = fingerprintFromUrl("https://boards.greenhouse.io/acme/jobs/123/");
    expect(a).toBe(b);
  });

  it("differs across genuinely different jobs", () => {
    expect(fingerprintFromUrl("https://boards.greenhouse.io/acme/jobs/123")).not.toBe(
      fingerprintFromUrl("https://boards.greenhouse.io/acme/jobs/124"),
    );
  });
});

describe("normalizeIdentityText", () => {
  it("lowercases, trims, and collapses whitespace", () => {
    expect(normalizeIdentityText("  Product   Manager \n")).toBe("product manager");
  });
});

describe("fingerprintFallback", () => {
  it("is stable across title/location whitespace and case noise", () => {
    const a = fingerprintFallback("company-1", "Product  Manager", ["Austin,  TX"]);
    const b = fingerprintFallback("company-1", "product manager", ["austin, tx"]);
    expect(a).toBe(b);
    expect(a).toMatch(HEX_64);
  });

  it("differs across companies with identical titles", () => {
    expect(fingerprintFallback("company-1", "PM", ["Remote"])).not.toBe(
      fingerprintFallback("company-2", "PM", ["Remote"]),
    );
  });
});

describe("fingerprintDraft", () => {
  it("uses the applyUrl when canonicalizable", () => {
    const d = draft({ applyUrl: "https://boards.greenhouse.io/acme/jobs/123?gh_src=z" });
    expect(fingerprintDraft(d)).toBe(
      fingerprintFromUrl("https://boards.greenhouse.io/acme/jobs/123"),
    );
  });

  it("falls back to company+title+locations for unusable URLs", () => {
    const d = draft({ applyUrl: "not a url" });
    expect(fingerprintDraft(d)).toBe(
      fingerprintFallback(d.companyRef, d.title, d.locations),
    );
  });
});
