/**
 * Which Remote Rocketship "pages" may be fetched. A page is configuration
 * (the filter policy's `sourcing.remoteRocketshipPages`, or a hand-edited
 * feed row), and it becomes a server-side fetch, so it must never name
 * another host. One validator, used by the policy schema, the /ops editor and
 * the adapter itself right before fetching.
 *
 * Accepted: a path starting with a single "/" ("/jobs/<category>/?filter"),
 * or an absolute URL whose origin is exactly https://remoterocketship.com or
 * https://www.remoterocketship.com. Rejected: anything else, including
 * protocol-relative "//host", backslashes (which URL parsing treats as
 * slashes), credentials, ports and look-alike hosts.
 *
 * No imports, so core/types.ts can use it without a cycle.
 */

export const REMOTEROCKETSHIP_ORIGIN = "https://remoterocketship.com";
const ALLOWED_HOSTS = new Set(["remoterocketship.com", "www.remoterocketship.com"]);
const ABSOLUTE = /^https:\/\/(?:www\.)?remoterocketship\.com(?:[/?#]|$)/i;

/** The page's URL when it is allowed, else null. */
export function remoteRocketshipPageUrl(page: string): URL | null {
  const value = page.trim();
  if (!value || value.includes("\\")) return null;
  const relative = value.startsWith("/") && !value.startsWith("//");
  if (!relative && !ABSOLUTE.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, REMOTEROCKETSHIP_ORIGIN);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname)) return null;
  if (url.username || url.password || url.port) return null;
  return url;
}

export function isRemoteRocketshipPage(page: string): boolean {
  return remoteRocketshipPageUrl(page) !== null;
}

export const REMOTEROCKETSHIP_PAGE_RULE =
  'a path starting with "/" or a full https://remoterocketship.com URL';
