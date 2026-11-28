import { z } from "zod";
import { parseConfigText } from "./config-file";
import { dealbreakerListSchema, trackPolicyOverridesSchema, type Dealbreaker } from "./scoring-gates";

/**
 * Tracks: user-defined job types, each with its own description, what makes
 * a role excellent on it, soft negatives, priority, routing thresholds,
 * dealbreakers and gate-policy overrides.
 *
 * The model chooses exactly one enabled track per posting (or "none" when the
 * posting fits no track). The default is a single "main" track, so scoring
 * works before a user has defined any.
 *
 * Pure: schemas and rendering only. Persistence lives in core/settings.ts.
 */

export const TRACK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const trackRoutingSchema = z
  .strictObject({
    instantMin: z.number().int().min(1).max(10).optional(),
    digestMin: z.number().int().min(1).max(10).optional(),
  })
  .refine((r) => r.instantMin === undefined || r.digestMin === undefined || r.digestMin <= r.instantMin, {
    message: "digestMin must be at most instantMin",
    path: ["digestMin"],
  });

export type TrackRouting = z.infer<typeof trackRoutingSchema>;

export const trackSchema = z.strictObject({
  id: z
    .string()
    .regex(TRACK_ID_PATTERN, "lowercase letters, digits and '-', starting with a letter or digit, at most 32 characters")
    .refine((id) => id !== "none", "\"none\" is reserved for postings that fit no track"),
  name: z.string().min(1).max(60),
  /** Which roles belong on this track. */
  description: z.string().min(1).max(1500),
  /** What makes a role excellent on this track. */
  wants: z.string().max(1500).default(""),
  /** Soft negatives: lower the fit, never a gate. */
  avoid: z.string().max(1500).default(""),
  /** 1 is most important. Orders the digest and breaks ties between tracks. */
  priority: z.number().int().min(1).max(9),
  /** Applied to the fit score before ceilings, for every posting on this track. */
  scoreDelta: z.number().int().min(-3).max(1).default(0),
  routing: trackRoutingSchema.default({}),
  dealbreakers: dealbreakerListSchema.default([]),
  policy: trackPolicyOverridesSchema.default({}),
  enabled: z.boolean().default(true),
});

export type Track = z.infer<typeof trackSchema>;
export type TrackInput = z.input<typeof trackSchema>;

export const tracksSchema = z
  .array(trackSchema)
  .min(1)
  .max(8)
  .superRefine((tracks, ctx) => {
    const seen = new Set<string>();
    tracks.forEach((track, index) => {
      if (seen.has(track.id)) ctx.addIssue({ code: "custom", message: `duplicate track id "${track.id}"`, path: [index, "id"] });
      seen.add(track.id);
    });
    if (!tracks.some((track) => track.enabled))
      ctx.addIssue({ code: "custom", message: "at least one track must be enabled", path: [] });
  });

export type Tracks = z.infer<typeof tracksSchema>;

/** The shipped default: one track that takes everything the profile targets. */
export const DEFAULT_TRACKS: Tracks = tracksSchema.parse([
  {
    id: "main",
    name: "Main",
    description: "Roles that match the candidate profile and the scoring directives.",
    priority: 1,
  },
]);

/** `tracks.json` holds either a bare array or `{ "tracks": [...] }`. */
const tracksFileSchema = z.union([tracksSchema, z.strictObject({ tracks: tracksSchema })]).transform((value) =>
  Array.isArray(value) ? value : value.tracks,
);

/** Validate `tracks.json` text. Throws ConfigFileError listing every issue. */
export function parseTracksFile(text: string): Tracks {
  return parseConfigText(text, tracksFileSchema, "tracks.json");
}

/** Enabled tracks, most important first (priority, then id for stability). */
export function enabledTracks(tracks: readonly Track[]): Track[] {
  return tracks
    .filter((track) => track.enabled)
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

/** The ids the model may choose: every enabled track. */
export function enabledTrackIds(tracks: readonly Track[]): string[] {
  return enabledTracks(tracks).map((track) => track.id);
}

/** Every dealbreaker id the model may report: global ones plus each enabled track's. */
export function dealbreakerIds(tracks: readonly Track[], global: readonly Dealbreaker[]): string[] {
  const ids = new Set<string>(global.map((d) => d.id));
  for (const track of enabledTracks(tracks)) for (const d of track.dealbreakers) ids.add(d.id);
  return [...ids];
}

function dealbreakerLine(d: Dealbreaker): string {
  return `- \`${d.id}\`: ${d.description}`;
}

/**
 * The tracks and dealbreakers as the scorer reads them. Consequences (score
 * deltas, ceilings, routing) are left out on purpose: the scorer records
 * findings and scores fit; the policy prices them.
 */
export function renderTracksBlock(tracks: readonly Track[], globalDealbreakers: readonly Dealbreaker[]): string {
  const enabled = enabledTracks(tracks);
  const lines: string[] = [
    "# Tracks",
    "",
    `Set \`track\` to exactly one of these ids: ${enabled.map((t) => `\`${t.id}\``).join(", ")}, or \`none\` when the posting fits no track.`,
    "When a posting fits more than one, choose the track with the lower priority number.",
  ];
  for (const track of enabled) {
    lines.push("", `## \`${track.id}\`: ${track.name} (priority ${track.priority})`, "", `Belongs here: ${track.description.trim()}`);
    if (track.wants.trim()) lines.push(`Excellent on this track: ${track.wants.trim()}`);
    if (track.avoid.trim()) lines.push(`Weighs against fit on this track: ${track.avoid.trim()}`);
    if (track.dealbreakers.length > 0) {
      lines.push("Dealbreakers on this track (report in `dealbreakersHit` only when this track is chosen):");
      lines.push(...track.dealbreakers.map(dealbreakerLine));
    }
  }
  lines.push("", "# Dealbreakers", "");
  if (globalDealbreakers.length === 0) {
    lines.push("No global dealbreakers are configured.");
  } else {
    lines.push("These apply on every track. Report each one the posting clearly meets in `dealbreakersHit`:");
    lines.push(...globalDealbreakers.map(dealbreakerLine));
  }
  return lines.join("\n");
}
