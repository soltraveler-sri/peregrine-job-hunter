import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ConfigFileError } from "./config-file";
import { PASSING_GATES } from "./scoring-gates";
import {
  DEFAULT_TRACKS,
  dealbreakerIds,
  enabledTrackIds,
  parseTracksFile,
  renderTracksBlock,
  tracksSchema,
} from "./tracks";
import { buildEnrichmentOutputSchema } from "./types";

const sample = {
  companyScale: "midsize",
  gates: PASSING_GATES,
  dealbreakersHit: [],
  score: 7,
  rationale: "Fits.",
  flags: [],
};

describe("DEFAULT_TRACKS", () => {
  it("is one enabled 'main' track with neutral defaults", () => {
    expect(DEFAULT_TRACKS).toHaveLength(1);
    expect(DEFAULT_TRACKS[0]).toMatchObject({
      id: "main",
      priority: 1,
      scoreDelta: 0,
      routing: {},
      dealbreakers: [],
      policy: {},
      enabled: true,
      wants: "",
      avoid: "",
    });
  });
});

describe("parseTracksFile", () => {
  it("parses the shipped examples, bare array or wrapped", () => {
    const single = parseTracksFile(readFileSync("operator/examples/tracks.json", "utf8"));
    expect(single.map((t) => t.id)).toEqual(["main"]);
    const multi = parseTracksFile(readFileSync("operator/examples/tracks.multi.example.json", "utf8"));
    expect(multi.map((t) => t.id)).toEqual(["applied-ml", "analytics-ds", "contract"]);
    expect(multi[2].routing).toEqual({ instantMin: 9, digestMin: 6 });
    expect(parseTracksFile(JSON.stringify([{ id: "a", name: "A", description: "d", priority: 1 }]))).toHaveLength(1);
  });

  it("reports every problem with its path", () => {
    const bad = JSON.stringify({
      tracks: [
        { id: "Bad Id", name: "x", description: "d", priority: 12 },
        { id: "none", name: "y", description: "d", priority: 1, scoreDelta: 4 },
      ],
    });
    try {
      parseTracksFile(bad);
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigFileError);
      expect((error as ConfigFileError).message).toContain("tracks.json is invalid");
    }
  });

  it("rejects duplicate ids, all-disabled lists, too many tracks and unknown keys", () => {
    const t = (id: string, extra: object = {}) => ({ id, name: id, description: "d", priority: 1, ...extra });
    expect(() => parseTracksFile(JSON.stringify([t("a"), t("a")]))).toThrow(/duplicate track id/);
    expect(() => parseTracksFile(JSON.stringify([t("a", { enabled: false })]))).toThrow(/at least one track must be enabled/);
    expect(() => parseTracksFile(JSON.stringify(Array.from({ length: 9 }, (_, i) => t(`t${i}`))))).toThrow(ConfigFileError);
    expect(() => parseTracksFile(JSON.stringify([t("a", { prority: 2 })]))).toThrow(ConfigFileError);
    expect(() => parseTracksFile(JSON.stringify([t("a", { routing: { instantMin: 5, digestMin: 6 } })]))).toThrow(
      /digestMin must be at most instantMin/,
    );
    expect(() => parseTracksFile(JSON.stringify([t("a", { policy: { hardFailScore: 2 } })]))).toThrow(ConfigFileError);
  });
});

describe("dynamic enrichment output schema", () => {
  const tracks = tracksSchema.parse([
    { id: "applied-ml", name: "Applied ML", description: "d", priority: 2 },
    {
      id: "contract",
      name: "Contract",
      description: "d",
      priority: 1,
      dealbreakers: [{ id: "bench", description: "bench requisition", effect: "fail" }],
    },
    { id: "off", name: "Off", description: "d", priority: 3, enabled: false },
  ]);
  const schema = buildEnrichmentOutputSchema(tracks, [{ id: "clearance", description: "c", effect: "fail" }]);

  it("allows exactly the enabled track ids plus none", () => {
    expect(enabledTrackIds(tracks)).toEqual(["contract", "applied-ml"]);
    for (const track of ["contract", "applied-ml", "none"]) expect(schema.safeParse({ ...sample, track }).success).toBe(true);
    for (const track of ["off", "main", "A"]) expect(schema.safeParse({ ...sample, track }).success).toBe(false);
  });

  it("allows only configured dealbreaker ids", () => {
    expect(dealbreakerIds(tracks, [{ id: "clearance", description: "c", effect: "fail" }]).sort()).toEqual(["bench", "clearance"]);
    expect(schema.safeParse({ ...sample, track: "none", dealbreakersHit: ["bench", "clearance"] }).success).toBe(true);
    expect(schema.safeParse({ ...sample, track: "none", dealbreakersHit: ["other"] }).success).toBe(false);
  });

  it("generates findings before the score in the JSON Schema", () => {
    const json = z.toJSONSchema(schema) as { properties: Record<string, { enum?: string[] }> };
    expect(Object.keys(json.properties)).toEqual(["track", "companyScale", "gates", "dealbreakersHit", "score", "rationale", "flags"]);
    expect(json.properties.track.enum).toEqual(["contract", "applied-ml", "none"]);
  });

  it("falls back to a free string list when no dealbreakers exist", () => {
    const plain = buildEnrichmentOutputSchema(DEFAULT_TRACKS);
    expect(plain.safeParse({ ...sample, track: "main", dealbreakersHit: ["anything"] }).success).toBe(true);
  });
});

describe("renderTracksBlock", () => {
  it("lists enabled tracks by priority with descriptions, wants, avoid and dealbreakers", () => {
    const tracks = parseTracksFile(readFileSync("operator/examples/tracks.multi.example.json", "utf8"));
    const text = renderTracksBlock(tracks, [{ id: "clearance", description: "Requires a clearance.", effect: "fail" }]);
    expect(text.indexOf("`applied-ml`")).toBeLessThan(text.indexOf("`analytics-ds`"));
    expect(text).toContain("or `none` when the posting fits no track");
    expect(text).toContain("Excellent on this track:");
    expect(text).toContain("`reporting-only`");
    expect(text).toContain("- `clearance`: Requires a clearance.");
    // Consequences stay out of the prompt.
    expect(text).not.toMatch(/scoreDelta|instantMin|cap 4/);
  });

  it("says when no global dealbreakers exist", () => {
    expect(renderTracksBlock(DEFAULT_TRACKS, [])).toContain("No global dealbreakers are configured.");
  });
});
