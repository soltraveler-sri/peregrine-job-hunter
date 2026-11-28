/**
 * The job body from a hosted posting page's schema.org `JobPosting` JSON-LD.
 * Breezy's per-posting JSON endpoint redirects to
 * HTML and Ashby's hosted-board GraphQL list carries no body, but both hosted
 * posting pages embed the posting as JSON-LD for search engines, with the
 * full description as HTML. Verified live on cal-com.breezy.hr and
 * jobs.ashbyhq.com/whatnot. Returns null when the page has no
 * JobPosting block or its description is empty.
 */
export function jobPostingDescriptionFromHtml(html: string): string | null {
  const scripts = html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const [, body] of scripts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.trim());
    } catch {
      continue;
    }
    const nodes = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { "@graph"?: unknown })?.["@graph"])
        ? ((parsed as { "@graph": unknown[] })["@graph"])
        : [parsed];
    for (const node of nodes) {
      const record = node as { "@type"?: unknown; description?: unknown } | null;
      const type = record?.["@type"];
      const isPosting = type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"));
      if (isPosting && typeof record?.description === "string" && record.description.trim()) {
        return record.description;
      }
    }
  }
  return null;
}
