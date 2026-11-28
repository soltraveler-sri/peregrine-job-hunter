import type { PolicyOverride } from "@steerable/core";

/**
 * Peregrine is a single-operator personal instrument; see
 * docs/history/STEERABLE_INTEGRATION.md §5 for the creative-tool posture rationale.
 */
export const STEERING_POSTURE = "creative-tool" as const;

/** Stricter-only policy input; declarations remain the source of action meaning. */
export const STEERING_POLICY_OVERRIDES: PolicyOverride[] = [
  {
    id: "settings-filter-policy-gated-suffix",
    actionId: "settings.set_filter_policy",
    minimumMode: "Gated suffix",
    reasonCode: "developer_override:settings_filter_policy",
  },
];
