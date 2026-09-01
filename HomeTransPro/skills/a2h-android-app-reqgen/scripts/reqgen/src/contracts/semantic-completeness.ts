export const semanticCompletenessValues = [
  "complete",
  "incomplete-known",
  "limited"
] as const;

/**
 * `complete` means every semantic candidate covered by the current census was
 * either recognized or deliberately excluded. `incomplete-known` means a
 * product-significant candidate is known to be unresolved. `limited` records
 * a known, non-critical analyzer boundary. These values describe the quality
 * of published artifacts; they do not determine publication readiness.
 */
export type SemanticCompleteness =
  typeof semanticCompletenessValues[number];

export const semanticCandidateStatuses = [
  "recognized",
  "unresolved",
  "excluded-with-reason",
  "limited"
] as const;

export type SemanticCandidateStatus =
  typeof semanticCandidateStatuses[number];

/** A structured, traceable reason why a completed analysis is not complete. */
export interface SemanticLimitation {
  readonly id: string;
  readonly code: string;
  readonly message: string;
  readonly critical: boolean;
  readonly candidateRefs: readonly string[];
  readonly supportRefs: readonly string[];
}
