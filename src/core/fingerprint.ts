import { createHash } from "node:crypto";
import type { CanonicalJobPostingDraft } from "./types";

/**
 * Fingerprint — the cross-source dedup key (docs/history/DESIGN.md §4.2).
 *
 * Primary: sha256(canonicalize(applyUrl)), canonicalize = lowercase host,
 * strip query params and trailing slashes. Fallback when applyUrl is
 * missing/unparseable: sha256(companyRef + "|" + normalize(title) + "|" +
 * normalize(locations.join(","))).
 *
 * When Layer 2 aggregators arrive, a job already caught via the watchlist
 * must collide here — keep this function stable.
 */

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Lowercase host/scheme, drop query params, drop trailing slashes. */
export function canonicalizeUrl(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const host = url.host.toLowerCase();
  let pathname = url.pathname.replace(/\/+$/, "");
  // Collapse duplicate slashes that some boards emit in apply links.
  pathname = pathname.replace(/\/{2,}/g, "/");
  // Query params (tracking codes, gh_src, lever-origin, etc.) are stripped;
  // the hash is kept because SPA boards route distinct jobs through it.
  return `${url.protocol}//${host}${pathname}${url.hash}`;
}

/** Whitespace-collapse + lowercase for fallback identity fields. */
export function normalizeIdentityText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

export function fingerprintFromUrl(applyUrl: string): string | null {
  const canonical = canonicalizeUrl(applyUrl);
  return canonical ? sha256(canonical) : null;
}

export function fingerprintFallback(
  companyRef: string,
  title: string,
  locations: string[],
): string {
  const parts = [
    companyRef,
    normalizeIdentityText(title),
    normalizeIdentityText(locations.join(",")),
  ];
  return sha256(parts.join("|"));
}

/** Compute the fingerprint for an adapter-emitted draft. */
export function fingerprintDraft(draft: CanonicalJobPostingDraft): string {
  const fromUrl = draft.applyUrl ? fingerprintFromUrl(draft.applyUrl) : null;
  if (fromUrl) return fromUrl;
  return fingerprintFallback(draft.companyRef, draft.title, draft.locations);
}
