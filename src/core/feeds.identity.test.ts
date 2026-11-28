import { describe, expect, it } from "vitest";
import { lookupCompany, type CompanyIndex, type IndexedMatch } from "./feeds";
import { companyDomainKey, companyKeyCandidates, strictCompanyKey } from "./identity";

interface Row {
  id: string;
  name: string;
  origin: "watchlist" | "discovered";
  careersUrl: string;
  website?: string | null;
  status?: string;
}

/** Built the way buildCompanyIndex builds it: watchlist rows first. */
function index(rows: Row[]): CompanyIndex {
  const ordered = [...rows].sort(
    (a, b) => Number(a.origin !== "watchlist") - Number(b.origin !== "watchlist"),
  );
  const byDomain = new Map<string, IndexedMatch>();
  const byNameKey = new Map<string, IndexedMatch>();
  const strictKeys = new Set<string>();
  for (const r of ordered) {
    const domain = companyDomainKey(r.website) ?? companyDomainKey(r.careersUrl);
    const match: IndexedMatch = {
      id: r.id,
      boardCovered: (r.status ?? "active") === "active",
      origin: r.origin,
      domain,
    };
    if (domain && !byDomain.has(domain)) byDomain.set(domain, match);
    strictKeys.add(strictCompanyKey(r.name));
    for (const key of companyKeyCandidates(r.name)) if (!byNameKey.has(key)) byNameKey.set(key, match);
  }
  return { byAtsHint: new Map(), byDomain, byNameKey, strictKeys };
}

const veeva: Row = { id: "veeva", name: "Veeva", origin: "watchlist", careersUrl: "https://jobs.lever.co/veeva" };
const veevaTwin: Row = {
  id: "twin",
  name: "Veeva Systems",
  origin: "discovered",
  careersUrl: "https://veeva.com",
  status: "discovered",
};

describe("company resolution for feed postings", () => {
  it("reaches the watchlist Veeva from a feed posting that says Veeva Systems at veeva.com", () => {
    // The domain alone would resolve to the discovered twin, and the posting
    // would be filed there without the watchlist row's notes.
    const hit = lookupCompany({ name: "Veeva Systems", website: "https://veeva.com" }, index([veeva, veevaTwin]));
    expect(hit?.companyId).toBe("veeva");
    // A name-only match never drops the posting as board-covered.
    expect(hit?.boardCovered).toBe(false);
  });

  it("reaches the watchlist row even with no twin and no domain on file", () => {
    const hit = lookupCompany({ name: "Veeva Systems", website: "https://veeva.com" }, index([veeva]));
    expect(hit?.companyId).toBe("veeva");
  });

  it("prefers the watchlist row when both share a domain, whatever the storage order", () => {
    const arctic: Row = {
      id: "arctic",
      name: "Arctic Wolf",
      origin: "watchlist",
      careersUrl: "https://arcticwolf.com/company/careers/",
    };
    const twin: Row = {
      id: "twin",
      name: "Arctic Wolf Networks",
      origin: "discovered",
      careersUrl: "https://arcticwolf.com",
      status: "discovered",
    };
    for (const rows of [[arctic, twin], [twin, arctic]]) {
      expect(
        lookupCompany({ name: "Arctic Wolf Networks", website: "https://arcticwolf.com" }, index(rows))
          ?.companyId,
      ).toBe("arctic");
    }
  });

  it("never merges onto a watchlist row whose own domain contradicts the posting", () => {
    const mercury: Row = {
      id: "mercury",
      name: "Mercury",
      origin: "watchlist",
      careersUrl: "https://jobs.ashbyhq.com/mercury",
      website: "https://mercury.com",
    };
    expect(
      lookupCompany({ name: "Mercury Systems", website: "https://www.mrcy.com" }, index([mercury])),
    ).toBeNull();
  });

  it("keeps an exact domain match board-covered, so the free board poll still wins", () => {
    const acme: Row = { id: "acme", name: "Acme", origin: "watchlist", careersUrl: "https://acme.com/careers" };
    expect(lookupCompany({ name: "Acme", website: "https://acme.com" }, index([acme]))).toEqual({
      companyId: "acme",
      boardCovered: true,
    });
  });
});
