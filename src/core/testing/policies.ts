import { DEFAULT_FILTER_POLICY, type FilterPolicy } from "../types";

/**
 * An illustrative filter policy for mechanism tests: a product-manager title
 * net, seniority terms that flag rather than exclude, three illustrative
 * states (one eligible, one soft, one exceptional-only) and 6/4/9 routing.
 * It exists so the rules engine's branches have something to bite on; the
 * shipped DEFAULT_FILTER_POLICY is deliberately neutral and names no titles.
 * Test-only: nothing in the app imports it.
 */
export const ILLUSTRATIVE_POLICY: FilterPolicy = {
  ...DEFAULT_FILTER_POLICY,
  title: {
    ...DEFAULT_FILTER_POLICY.title,
    include: ["product", "apm", "pm,"],
    softExclude: [
      "senior",
      "sr.",
      "lead",
      "principal",
      "staff",
      "group product",
      "head of",
      "director",
      "vp",
      "vice president",
      "chief",
    ],
    corePatterns: ["product\\s+manager"],
  },
  location: {
    ...DEFAULT_FILTER_POLICY.location,
    hybridOrOnsiteStates: { CA: "eligible", NY: "soft", MA: "exceptional_only" },
  },
  routing: { instantMin: 6, digestMin: 4, exceptionalOnlyMin: 9 },
};

/** A remote data-science policy, the shape of operator/examples/targeting.json. */
export const DATA_SCIENCE_POLICY: FilterPolicy = {
  ...DEFAULT_FILTER_POLICY,
  title: {
    ...DEFAULT_FILTER_POLICY.title,
    include: ["data scientist", "machine learning engineer", "ml engineer", "applied scientist", "mlops"],
    hardExclude: ["data entry"],
  },
  employmentTypes: ["full_time", "contract"],
  sourcing: { ...DEFAULT_FILTER_POLICY.sourcing, excludeLeadership: true, excludeInternships: true },
};
