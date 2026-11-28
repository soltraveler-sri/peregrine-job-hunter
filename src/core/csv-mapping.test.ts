import { describe, expect, it } from "vitest";
import {
  coerceStage,
  coerceTier,
  coerceUrl,
  mapHeadersDeterministic,
  remapRecords,
} from "./csv-mapping";

/** A representative rich research-export header row. */
const RESEARCH_HEADERS = [
  "company_name",
  "website",
  "careers_url",
  "ats_platform",
  "ats_token",
  "hq_location",
  "remote_policy",
  "bonus_geo",
  "stage",
  "last_round_date",
  "total_raised",
  "lead_investors",
  "employee_estimate",
  "sector_tags",
  "product_one_liner",
  "tier",
  "fit_rationale",
  "pm_hiring_signal",
  "confidence",
  "notes",
];

describe("mapHeadersDeterministic", () => {
  it("maps the representative research format without any LLM", () => {
    const { map, complete } = mapHeadersDeterministic(RESEARCH_HEADERS);
    expect(complete).toBe(true);
    expect(map.name).toBe("company_name");
    expect(map.careers_url).toBe("careers_url");
    expect(map.ats_type).toBe("ats_platform");
    expect(map.ats_slug).toBe("ats_token");
    expect(map.industry_tags).toBe("sector_tags");
    expect(map.tier).toBe("tier");
    expect(map.stage).toBe("stage");
    expect(map.notes).toBe("notes");
  });

  it("tolerates case and space/dash variants", () => {
    const { map, complete } = mapHeadersDeterministic(["Company Name", "Careers-URL", "Tier"]);
    expect(complete).toBe(true);
    expect(map.name).toBe("Company Name");
    expect(map.careers_url).toBe("Careers-URL");
  });

  it("incomplete without a name or careers column", () => {
    expect(mapHeadersDeterministic(["foo", "bar"]).complete).toBe(false);
  });
});

describe("value coercions", () => {
  it.each([
    ["1", "A"], ["2A", "A"], ["a", "A"], ["Tier 1", "A"],
    ["2B", "B"], ["3", "B"], ["b", "B"], ["", "B"], ["??", "B"],
    ["W", "W"], ["w", "W"], ["watch", "W"], ["Tier W", "W"],
  ])("tier %s → %s", (input, expected) => {
    expect(coerceTier(input)).toBe(expected);
  });

  it.each([
    ["seed", "seed"], ["A", "series_a"], ["Series B", "series_b"],
    ["C+", "growth"], ["public", "public"], ["unknown", ""], ["", ""],
  ])("stage %s → %s", (input, expected) => {
    expect(coerceStage(input)).toBe(expected);
  });

  it("urls get a protocol when missing; custom ats drops to resolver", () => {
    expect(coerceUrl("jobs.lever.co/acme")).toBe("https://jobs.lever.co/acme");
    expect(coerceUrl("https://x.com/jobs")).toBe("https://x.com/jobs");
    const { map } = mapHeadersDeterministic(RESEARCH_HEADERS);
    const [row] = remapRecords(
      [
        Object.fromEntries(
          RESEARCH_HEADERS.map((h) => [
            h,
            { company_name: "Acme", careers_url: "jobs.acme.example", ats_platform: "custom", ats_token: "acme", tier: "2A", stage: "C+", sector_tags: "ai-native; gtm-tools", notes: "n" }[h] ?? "",
          ]),
        ),
      ],
      map,
    );
    expect(row).toMatchObject({
      name: "Acme",
      careers_url: "https://jobs.acme.example",
      tier: "A",
      stage: "growth",
      ats_type: "", // custom → resolver decides
      ats_slug: "", // token without a pollable platform is dropped
    });
  });
});

describe("the owner column", () => {
  it("maps owner or ownership and keeps only the judge's ownership values", async () => {
    const { mapHeadersDeterministic, remapRecords, coerceOwner } = await import("./csv-mapping");
    const { map } = mapHeadersDeterministic(["name", "careers_url", "Ownership"]);
    expect(map.owner).toBe("Ownership");
    const [row] = remapRecords([{ name: "Optro", careers_url: "optro.example", Ownership: "PE_Lean_Cut" }], map);
    expect(row.owner).toBe("pe_lean_cut");
    expect(coerceOwner("Vista")).toBe("");
  });
});
