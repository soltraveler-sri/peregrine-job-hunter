/**
 * Pure precedence logic for the two-authors-one-slot reconciliation (V5 §3.4).
 * Extracted DB-free so the honest-overwrite contract is unit-testable without a
 * database: approving a workspace draft always stamps workspace provenance and
 * clears the assembled config, and it truthfully reports when it displaced a
 * block-assembled draft.
 */

export interface WorkspaceApprovePlan {
  values: {
    content: string;
    source: "workspace";
    conversationId: string;
    approvedAt: Date;
    assembledFrom: null;
  };
  /** True iff this overwrote an existing block-assembled draft (§2.E confirm copy). */
  replacedAssembled: boolean;
}

export function planWorkspaceApprove(params: {
  content: string;
  conversationId: string;
  priorSource?: string | null;
  now?: Date;
}): WorkspaceApprovePlan {
  return {
    values: {
      content: params.content,
      source: "workspace",
      conversationId: params.conversationId,
      approvedAt: params.now ?? new Date(),
      assembledFrom: null,
    },
    replacedAssembled: params.priorSource === "assembled",
  };
}

/**
 * The re-assemble button's guard (§3.4): re-assembling from block config
 * discards an approved workspace letter, so the UI must warn only in that case.
 */
export function reassembleDiscardsWorkspace(priorSource: string | null | undefined): boolean {
  return priorSource === "workspace";
}
