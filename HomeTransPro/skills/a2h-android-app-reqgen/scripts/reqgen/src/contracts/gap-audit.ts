import type {
  AnalysisTarget,
  SourceLocation
} from "./common.ts";
import type {
  RawFactKind
} from "./raw-fact.ts";
import type {
  SemanticCandidateStatus,
  SemanticCompleteness,
  SemanticLimitation
} from "./semantic-completeness.ts";

export const GAP_AUDIT_CONTRACT_VERSION = "2.0.0" as const;

export const gapAuditCategoryIds = [
  "utg-areas",
  "utg-links",
  "interaction-candidates",
  "interaction-area-coverage"
] as const;

export type GapAuditCategoryId =
  typeof gapAuditCategoryIds[number];

export type GapAuditAssessment =
  | "assessed"
  | "partially-assessed"
  | "unassessed";

export type GapAuditCandidateOutcome =
  | "normalized"
  | "possible-gap"
  | "unassessed";

/**
 * A candidate is an independently observed, deliberately broad source signal.
 * `possible-gap` is a review signal only: it does not prove that a normalized
 * fact should exist.
 */
export interface GapAuditCandidate {
  readonly id: string;
  readonly category: GapAuditCategoryId;
  readonly source:
    | "utg"
    | "tree-sitter"
    | "homegraph"
    | "agent";
  readonly semanticKey: string;
  readonly evidence?: SourceLocation;
  readonly rawRecordRef?: string;
  readonly expectedFactKinds: readonly RawFactKind[];
  readonly normalizedFactRefs: readonly string[];
  /** Semantic disposition used by the StageM completeness decision. */
  readonly status: SemanticCandidateStatus;
  readonly critical: boolean;
  readonly reason?: string;
  /** @deprecated Use `status`; retained for v1 audit consumers. */
  readonly outcome: GapAuditCandidateOutcome;
  readonly unassessedReason?: string;
}

export interface GapAuditCategory {
  readonly id: GapAuditCategoryId;
  readonly label: string;
  readonly assessment: GapAuditAssessment;
  readonly observed: number;
  readonly normalized: number;
  readonly possibleGap: number;
  readonly unassessed: number;
  readonly recognized: number;
  readonly unresolved: number;
  readonly excludedWithReason: number;
  readonly limited: number;
  readonly expectedFactKinds: readonly RawFactKind[];
  readonly candidates: readonly GapAuditCandidate[];
  readonly unassessedReason?: string;
}

export interface GapAuditSummary {
  readonly observed: number;
  readonly normalized: number;
  readonly possibleGap: number;
  readonly unassessed: number;
  readonly recognized: number;
  readonly unresolved: number;
  readonly excludedWithReason: number;
  readonly limited: number;
}

/**
 * Gap audit is intentionally separate from Source Facts. It compares a broad
 * census with the normalized layer but never adds facts to that layer.
 */
export interface GapAuditArtifact {
  readonly contractVersion: typeof GAP_AUDIT_CONTRACT_VERSION;
  readonly artifactKind: "gap-audit";
  readonly runId: string;
  readonly caseId: string;
  readonly target?: AnalysisTarget;
  readonly sourceAvailability: {
    readonly sourceFacts: boolean;
    readonly utg: boolean;
    readonly treeSitter: boolean;
    readonly homeGraph: boolean;
    readonly agentShards: boolean;
  };
  readonly categories: readonly GapAuditCategory[];
  readonly summary: GapAuditSummary;
  readonly semanticCompleteness: SemanticCompleteness;
  readonly semanticLimitations: readonly SemanticLimitation[];
  readonly limitations: readonly string[];
}
