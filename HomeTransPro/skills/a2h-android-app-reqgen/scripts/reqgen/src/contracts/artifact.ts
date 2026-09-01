import type {
  AnalysisTarget
} from "./common.ts";
import type {
  SemanticCompleteness,
  SemanticLimitation
} from "./semantic-completeness.ts";

export type StructuredArtifactKind =
  | "source-facts"
  | "area-graph"
  | "req-model";

export type SchemaVersion = "1.0.0" | "2.0.0";

export interface AnalysisContext extends AnalysisTarget {
  readonly sourceSnapshot?: string;
}

export interface ResolvedValue<T = unknown> {
  readonly status: "resolved";
  readonly value: T;
  readonly confidence: "high" | "medium" | "low";
  readonly supportRefs: readonly string[];
}

export interface UnresolvedValue {
  readonly status: "unresolved";
  readonly unresolvedRef: string;
}

export type SupportedValue<T = unknown> =
  | ResolvedValue<T>
  | UnresolvedValue;

export interface UnresolvedCandidate {
  readonly value: unknown;
  readonly supportRefs: readonly string[];
  readonly note?: string;
}

export interface UnresolvedItem {
  readonly id: string;
  readonly ownerRef: string;
  readonly fieldPath: string;
  readonly reasonCode: string;
  readonly message: string;
  readonly evidenceRefs: readonly string[];
  readonly candidates: readonly UnresolvedCandidate[];
  readonly impact: readonly string[];
  readonly originRef?: string;
}

export interface CommonArtifact<
  K extends StructuredArtifactKind = StructuredArtifactKind,
  V extends SchemaVersion = "1.0.0"
> {
  readonly $schema?: string;
  readonly schemaVersion: V;
  readonly artifactKind: K;
  readonly caseId: string;
  readonly analysisContext: AnalysisContext;
  /**
   * Optional for reading artifacts created before the semantic gate.
   */
  readonly semanticCompleteness?: SemanticCompleteness;
  readonly limitations?: readonly SemanticLimitation[];
}
