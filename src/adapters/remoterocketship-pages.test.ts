import { describe, expect, it } from "vitest";
import { isRemoteRocketshipPage, remoteRocketshipPageUrl } from "./remoterocketship-pages";
import { filterPolicySchema, DEFAULT_FILTER_POLICY } from "@/core/types";

describe("remoteRocketshipPageUrl", () => {
  it.each([
    ["/jobs/data-science/", "https://remoterocketship.com/jobs/data-science/"],
    ["/jobs/ml/?employmentType=contract", "https://remoterocketship.com/jobs/ml/?employmentType=contract"],
    ["https://remoterocketship.com/jobs/ml/", "https://remoterocketship.com/jobs/ml/"],
    ["https://www.remoterocketship.com/jobs/ml/", "https://www.remoterocketship.com/jobs/ml/"],
  ])("accepts %s", (page, url) => {
    expect(remoteRocketshipPageUrl(page)?.toString()).toBe(url);
  });

  it.each([
    "https://evil.example/jobs/",
    "//evil.example/jobs/",
    "/\\evil.example/jobs/",
    "\\\\evil.example",
    "http://remoterocketship.com/jobs/",
    "https://remoterocketship.com.evil.example/",
    "https://remoterocketship.com@evil.example/",
    "https://user:pw@remoterocketship.com/jobs/",
    "https://remoterocketship.com:8443/jobs/",
    "https://sub.remoterocketship.com/jobs/",
    "file:///etc/passwd",
    "jobs/data-science/",
    "",
  ])("rejects %s", (page) => {
    expect(remoteRocketshipPageUrl(page)).toBeNull();
    expect(isRemoteRocketshipPage(page)).toBe(false);
  });

  it("is the rule the filter policy schema enforces", () => {
    const withPages = (pages: string[]) =>
      filterPolicySchema.safeParse({ ...DEFAULT_FILTER_POLICY, sourcing: { ...DEFAULT_FILTER_POLICY.sourcing, remoteRocketshipPages: pages } });
    expect(withPages(["/jobs/data-science/"]).success).toBe(true);
    expect(withPages(["//evil.example/"]).success).toBe(false);
    expect(withPages(["https://evil.example/"]).success).toBe(false);
  });
});
