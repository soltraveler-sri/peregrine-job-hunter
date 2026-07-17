import { describe, expect, it } from "vitest";
import { buildEnrichmentSystemBlocks } from "./enrich";

describe("enrichment scoring-directives system block", () => {
  it("omits the block entirely when directives are absent or empty", () => {
    for (const directives of [undefined, "", "  \n\t "]) {
      const blocks = buildEnrichmentSystemBlocks("# Example profile", directives);
      expect(blocks).toHaveLength(2);
      expect(blocks.some((block) => block.text.includes("Operator scoring directives"))).toBe(
        false,
      );
      expect(blocks[1].cache_control).toEqual({ type: "ephemeral" });
    }
  });

  it("appends a clearly delimited authoritative block next to the profile", () => {
    const blocks = buildEnrichmentSystemBlocks(
      "# Example profile",
      "Prefer platform roles over consumer roles.",
    );
    expect(blocks).toHaveLength(3);
    expect(blocks[1].text).toContain("# Operator profile");
    expect(blocks[2].text).toBe(
      "## Operator scoring directives (authoritative for calibration)\n\n" +
        "Prefer platform roles over consumer roles.\n\n" +
        "## End operator scoring directives",
    );
    expect(blocks[1].cache_control).toBeUndefined();
    expect(blocks[2].cache_control).toEqual({ type: "ephemeral" });
  });
});
