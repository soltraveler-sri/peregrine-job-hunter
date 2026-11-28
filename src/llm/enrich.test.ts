import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTracksFile } from "@/core/tracks";
import { buildEnrichmentOutputSchema } from "@/core/types";
import { buildEnrichmentSystemBlocks, buildJsonOutputContract } from "./enrich";

const multi = parseTracksFile(readFileSync("operator/examples/tracks.multi.example.json", "utf8"));

describe("enrichment system blocks", () => {
  it("omits the directives block when directives are absent or empty", () => {
    for (const directives of [undefined, "", "  \n\t "]) {
      const blocks = buildEnrichmentSystemBlocks({ profileMarkdown: "# Example profile", scoringDirectives: directives });
      expect(blocks.map((b) => b.text.split("\n")[0])).toEqual([
        "# Role",
        "# Candidate profile",
        "# Tracks",
        "# Location context",
      ]);
    }
  });

  it("injects the profile, delimited directives, rendered tracks, dealbreakers and location context in order", () => {
    const blocks = buildEnrichmentSystemBlocks({
      profileMarkdown: "# Example profile",
      scoringDirectives: "Prefer production roles.",
      tracks: multi,
      dealbreakers: [{ id: "clearance-required", description: "Requires a clearance.", effect: "fail" }],
      locationContext: "Lives in Denver, Colorado; remote in the US only.",
    });
    expect(blocks).toHaveLength(5);
    expect(blocks[1].text).toBe("# Candidate profile\n\n# Example profile");
    expect(blocks[2].text).toBe(
      "# Scoring directives (authoritative for calibration)\n\nPrefer production roles.\n\n# End of scoring directives",
    );
    expect(blocks[3].text).toContain("`applied-ml`: Applied ML (priority 1)");
    expect(blocks[3].text).toContain("`contract`: Contract (priority 3)");
    expect(blocks[3].text).toContain("- `clearance-required`: Requires a clearance.");
    expect(blocks[4].text).toContain("Denver, Colorado");
    // One cache breakpoint, on the last stable block.
    expect(blocks.filter((b) => b.cache_control)).toEqual([blocks[4]]);
  });

  it("renders the output schema for JSON-in-prompt providers", () => {
    const contract = buildJsonOutputContract(buildEnrichmentOutputSchema(multi));
    expect(contract).toContain('"enum":["applied-ml","analytics-ds","contract","none"]');
    expect(contract.indexOf('"dealbreakersHit"')).toBeLessThan(contract.indexOf('"score"'));
  });

  it("keeps the base prompt neutral: no domain or personal vocabulary", () => {
    const prompt = buildEnrichmentSystemBlocks({ profileMarkdown: "x" })[0].text;
    expect(prompt).toMatch(/fill|record/i);
    expect(prompt).toContain("at most 60 words");
    expect(prompt).not.toMatch(
      /marketing|content[- ]track|copywrit|editorial|fractional|venture|track ?[abc]\b|operator|\bhe\b|\bshe\b|\bhis\b|\bher\b|minPmYears|product manager/i,
    );
  });
});
