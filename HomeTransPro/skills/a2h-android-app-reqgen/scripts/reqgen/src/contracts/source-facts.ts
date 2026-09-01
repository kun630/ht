import type {
  CommonArtifact,
  UnresolvedItem
} from "./artifact.ts";
import type {
  NonEmptyReadonlyArray,
  SourceLocation
} from "./common.ts";
import type {
  RawConfidence,
  RawFactDataByKind,
  RawFactKind
} from "./raw-fact.ts";

export interface SourceEvidence extends SourceLocation {
  readonly id: string;
}

export interface SourceSupportLink {
  readonly evidenceRef: string;
  readonly role: string;
}

interface SourceFactShape<K extends RawFactKind> {
  readonly id: string;
  readonly kind: K;
  readonly confidence: RawConfidence;
  readonly support: NonEmptyReadonlyArray<SourceSupportLink>;
  readonly data: RawFactDataByKind[K];
  readonly relatedFactRefs?: readonly string[];
  readonly unresolvedRefs?: readonly string[];
}

export type SourceFact<K extends RawFactKind = RawFactKind> =
  K extends RawFactKind ? SourceFactShape<K> : never;

/**
 * `unresolved` is reserved for facts the source does not determine. A failed
 * analyzer run is represented by run diagnostics instead and must not publish
 * a partial SourceFactsArtifact.
 */
export type SourceFactUnresolved = UnresolvedItem;

export interface SourceFactsArtifact extends CommonArtifact<"source-facts"> {
  readonly evidence: readonly SourceEvidence[];
  readonly facts: readonly SourceFact[];
  readonly unresolved: readonly SourceFactUnresolved[];
}
