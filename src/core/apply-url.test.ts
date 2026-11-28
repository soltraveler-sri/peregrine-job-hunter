import { describe, expect, it } from "vitest";
import {
  atsTenantFromUrl,
  employerNameFromTenant,
  isAggregatorUrl,
  isEmployerBoardUrl,
} from "./apply-url";

describe("employer board verification", () => {
  it("accepts an ATS tenant board", () => {
    for (const url of [
      "https://boards.greenhouse.io/pingidentity/jobs/8731505002",
      "https://job-boards.greenhouse.io/censys/jobs/4567",
      "https://jobs.lever.co/veeva/2f1b0f2a-1111-2222-3333-444455556666",
      "https://jobs.ashbyhq.com/posthog/693ba66a",
      "https://workiva.wd503.myworkdayjobs.com/en-US/careers/job/Lead-Writer",
      "https://ats.rippling.com/verra-opportunities/jobs/9f1",
    ]) {
      expect(isEmployerBoardUrl(url), url).toBe(true);
    }
  });

  it("accepts an employer's own careers site", () => {
    expect(isEmployerBoardUrl("https://careers.veeva.com/job/12345")).toBe(true);
  });

  it("rejects the aggregators the instant tier fired on", () => {
    // SentiLink, Epiq and IRIS all fired instant alerts in the 2026-08 audit
    // with no employer board behind them. Epiq's role could not be found on the
    // employer's board at all.
    for (const url of [
      "https://www.linkedin.com/jobs/view/4464423846/",
      "https://jobicy.com/jobs/152264-senior-technical-writer",
      "https://www.indeed.com/viewjob?jk=abc",
      "https://builtin.com/job/content-writer/123",
      "https://remoterocketship.com/job/456",
    ]) {
      expect(isEmployerBoardUrl(url), url).toBe(false);
    }
  });

  it("rejects a missing or unparseable URL rather than assuming the best", () => {
    expect(isEmployerBoardUrl(null)).toBe(false);
    expect(isEmployerBoardUrl(undefined)).toBe(false);
    expect(isEmployerBoardUrl("")).toBe(false);
    expect(isEmployerBoardUrl("not a url")).toBe(false);
  });

  it("recognises an aggregator on a subdomain", () => {
    expect(isAggregatorUrl("https://uk.linkedin.com/jobs/view/1")).toBe(true);
  });
});

describe("ATS tenant extraction", () => {
  it("names the real employer behind an ATS host", () => {
    // Two 2026-08 postings hosted on ats.rippling.com were filed under
    // "Rippling". They belonged to American College of Education and to Verra.
    expect(atsTenantFromUrl("https://ats.rippling.com/verra-opportunities/jobs/1")).toEqual({
      vendor: "rippling",
      tenant: "verra-opportunities",
    });
    expect(atsTenantFromUrl("https://ats.rippling.com/ace/jobs/2")).toEqual({
      vendor: "rippling",
      tenant: "ace",
    });
  });

  it("reads a Workday tenant from the host, not the path", () => {
    expect(
      atsTenantFromUrl("https://workiva.wd503.myworkdayjobs.com/en-US/careers/job/X"),
    ).toEqual({ vendor: "workday", tenant: "workiva" });
  });

  it("returns null for a routing prefix rather than inventing an employer", () => {
    expect(atsTenantFromUrl("https://boards.greenhouse.io/embed/job_board?for=acme")).toBeNull();
  });

  it("returns null for a non-ATS URL", () => {
    expect(atsTenantFromUrl("https://www.linkedin.com/jobs/view/1")).toBeNull();
    expect(atsTenantFromUrl("https://acme.com/careers/writer")).toBeNull();
  });

  it("turns a tenant slug into something a human can read", () => {
    expect(employerNameFromTenant("verra-opportunities")).toBe("Verra Opportunities");
    expect(employerNameFromTenant("ace")).toBe("ACE");
    expect(employerNameFromTenant("sundays_for_dogs")).toBe("Sundays FOR Dogs");
  });
});
