import { describe, expect, it } from "vitest";
import { parseCsv, parseCsvRecords } from "./csv";

describe("parseCsv", () => {
  it("parses simple rows", () => {
    expect(parseCsv("a,b,c\n1,2,3")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("handles quoted fields with commas and escaped quotes", () => {
    expect(parseCsv('name,notes\nAcme,"Hello, ""world"""')).toEqual([
      ["name", "notes"],
      ["Acme", 'Hello, "world"'],
    ]);
  });

  it("handles CRLF and trailing newlines", () => {
    expect(parseCsv("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("skips blank lines", () => {
    expect(parseCsv("a,b\n\n1,2\n\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
});

describe("parseCsvRecords", () => {
  it("keys rows by header and trims cells", () => {
    const records = parseCsvRecords("name, tier \nAcme, A ");
    expect(records).toEqual([{ name: "Acme", tier: "A" }]);
  });

  it("fills missing trailing cells with empty strings", () => {
    const records = parseCsvRecords("a,b,c\n1,2");
    expect(records).toEqual([{ a: "1", b: "2", c: "" }]);
  });

  it("parses the committed starter watchlist shape", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync("fixtures/starter-watchlist.csv", "utf8");
    const records = parseCsvRecords(text);
    expect(records).toHaveLength(10);
    for (const record of records) {
      expect(record.name).toBeTruthy();
      expect(record.careers_url).toMatch(/^https:\/\//);
      expect(["A", "B"]).toContain(record.tier);
      expect(["greenhouse", "lever", "ashby"]).toContain(record.ats_type);
      expect(record.ats_slug).toBeTruthy();
    }
    const byAts = Object.groupBy(records, (r) => r.ats_type);
    expect(byAts.greenhouse).toHaveLength(5);
    expect(byAts.lever).toHaveLength(2);
    expect(byAts.ashby).toHaveLength(3);
    // The URL shape each board adapter's resolver recognises.
    for (const record of records) {
      const expected = {
        greenhouse: `https://boards.greenhouse.io/${record.ats_slug}`,
        lever: `https://jobs.lever.co/${record.ats_slug}`,
        ashby: `https://jobs.ashbyhq.com/${record.ats_slug}`,
      }[record.ats_type as "greenhouse" | "lever" | "ashby"];
      expect(record.careers_url).toBe(expected);
    }
  });
});
