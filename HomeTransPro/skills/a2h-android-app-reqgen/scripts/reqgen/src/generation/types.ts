import type {
  ReqModelArtifact,
  SemanticCompleteness
} from "../contracts/index.ts";

export type { ReqModelArtifact };

/** Contract for deterministic artifacts written under generation/. */
export const GENERATION_CONTRACT_VERSION = "1.0.0" as const;

export interface QualityReportReasonCount {
  readonly reasonCode: string;
  readonly count: number;
}

export interface QualityReportImpactCount {
  readonly impact: string;
  readonly count: number;
}

export interface QualityReportLimitationMessage {
  readonly message: string;
  readonly count: number;
  readonly criticalCount: number;
  readonly nonCriticalCount: number;
}

/**
 * Deterministic quality metadata derived only from req-model.json. It stays
 * outside the draft prose so downstream consumers can assess analyzer gaps
 * without asking a language model to reinterpret them.
 */
export interface QualityReportArtifact {
  readonly contractVersion: typeof GENERATION_CONTRACT_VERSION;
  readonly artifactKind: "quality-report";
  readonly caseId: string;
  readonly reqModelSchemaVersion: ReqModelArtifact["schemaVersion"];
  readonly completeness: SemanticCompleteness | "unknown";
  readonly analysisContext: ReqModelArtifact["analysisContext"];
  readonly areas: {
    readonly total: number;
    readonly unknownNameCount: number;
    readonly withUnresolvedCount: number;
    readonly canonicalPathStatus: {
      readonly resolved: number;
      readonly unreachable: number;
      readonly unresolved: number;
    };
  };
  readonly features: {
    readonly total: number;
    readonly unknownNameCount: number;
    readonly unknownEffectCount: number;
    readonly withUnresolvedCount: number;
  };
  readonly unresolved: {
    readonly total: number;
    readonly byReason: readonly QualityReportReasonCount[];
    readonly byImpact: readonly QualityReportImpactCount[];
  };
  readonly limitations: {
    readonly total: number;
    readonly criticalCount: number;
    readonly nonCriticalCount: number;
    readonly uniqueMessageCount: number;
    readonly duplicateMessageCount: number;
    readonly messages: readonly QualityReportLimitationMessage[];
  };
}
