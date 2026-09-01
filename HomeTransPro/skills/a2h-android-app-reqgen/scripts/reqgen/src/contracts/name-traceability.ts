import type {
  AnalysisContext,
  SupportedValue
} from "./artifact.ts";
import type {
  SourceKind,
  SourceRange
} from "./common.ts";

export const NAME_TRACEABILITY_CONTRACT_VERSION = "1.0.0" as const;

export type NameTraceEntityKind = "area" | "control";

export interface NameTraceAttempt {
  readonly strategy: string;
  readonly candidateKind: "literal" | "structural" | "code";
  readonly outcome: "selected" | "rejected" | "absent" | "skipped";
  readonly rawValue?: string;
  readonly normalizedValue?: string;
  readonly confidence: "high" | "medium" | "low";
  readonly supportRefs: readonly string[];
  readonly reasonCode?: string;
  readonly reason?: string;
}

export interface RejectedNameCandidate {
  readonly strategy: string;
  readonly rawValue: string;
  readonly normalizedValue?: string;
  readonly reasonCode: string;
  readonly reason: string;
  readonly supportRefs: readonly string[];
}

export interface NameTraceSourceLocation {
  readonly evidenceRef: string;
  readonly sourceFactRefs: readonly string[];
  readonly usage: "selected" | "candidate" | "unresolved" | "related";
  readonly sourceKind: SourceKind;
  readonly path: string;
  readonly anchor: string;
  readonly range: SourceRange;
  readonly symbol?: string;
  readonly supportRoles: readonly string[];
}

export interface NameTraceEntry {
  readonly entityKind: NameTraceEntityKind;
  readonly entityRef: string;
  readonly ownerAreaRef?: string;
  readonly reqRefs: readonly string[];
  readonly finalName: SupportedValue<string>;
  readonly selectedStrategy?: string;
  readonly attempts: readonly NameTraceAttempt[];
  readonly rejectedCandidates: readonly RejectedNameCandidate[];
  readonly sourceLocations: readonly NameTraceSourceLocation[];
  /** One-based line numbers in the generated REQ draft. */
  readonly reqLineNumbers: readonly number[];
}

export interface NameTraceabilityArtifact {
  readonly contractVersion: typeof NAME_TRACEABILITY_CONTRACT_VERSION;
  readonly artifactKind: "name-traceability";
  readonly caseId: string;
  readonly analysisContext: AnalysisContext;
  readonly summary: {
    readonly areas: number;
    readonly controls: number;
    readonly resolved: number;
    readonly unresolved: number;
    readonly rejectedCandidates: number;
  };
  readonly entries: readonly NameTraceEntry[];
}

/**
 * Shared `NameTraceEntry` indexing convention: every consumer (Stage 2's
 * agent-render grounding, the dump module's Symbol/@Anchor resolution) looks
 * entries up the same way, keyed by `{entityKind}:{entityRef}` — defined here
 * once so neither consumer invents its own scheme.
 */
export type NameTraceLookup = ReadonlyMap<string, NameTraceEntry>;

export function nameTraceKey(kind: NameTraceEntityKind, ref: string): string {
  return `${kind}:${ref}`;
}

export function buildNameTraceLookup(
  entries: readonly NameTraceEntry[]
): NameTraceLookup {
  return new Map(
    entries.map((entry) => [nameTraceKey(entry.entityKind, entry.entityRef), entry])
  );
}

/**
 * Strategies that read real, user-visible UI text — never a translation
 * candidate (agent-render) and never a code Symbol (dump). Anything else
 * (content-description, component-identifier, resource-id, symbol,
 * icon-resource, dynamic-list-item) is not visible UI text and may happen
 * to be English purely because the identifier is.
 */
export const LITERAL_NAME_STRATEGIES: ReadonlySet<string> = new Set([
  "visible-title",
  "visible-text",
  "associated-label",
  "variant-display-name"
]);
