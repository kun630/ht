import type {
  EffectKind,
  JsonValue,
  NonEmptyReadonlyArray,
  SourceLocation
} from "../contracts/common.ts";
import type {
  InteractionTrigger,
  RawConfidence
} from "../contracts/raw-fact.ts";

// 4.2 adds source-backed UniApp observations without making HomeGraph a
// scanner prerequisite. Agent-written labels are still never used as final
// Control or Action identity.
export const INTERACTION_ANALYSIS_CONTRACT_VERSION = "4.2.0" as const;

export type InteractionFramework = "compose" | "view" | "xml" | "uniapp";
export type ProposedTrigger = InteractionTrigger | "unknown";
export type InteractionClosePolicy =
  | "history-pop"
  | "host-exit"
  | "overlay-dismiss";

/** A source anchor supplied by the frozen UTG import for one existing Area. */
export interface AreaSourceAnchor {
  readonly path: string;
  readonly symbol?: string;
  readonly line?: number;
  readonly role:
    | "declaration"
    | "route-registration"
    | "overlay-call"
    | "host"
    | "utg-trigger";
}

/** One frozen UTG link. Interaction analysis may bind to it but never create it. */
export interface UtgNavigationSeed {
  readonly edgeId: string;
  readonly sourceAreaRef: string;
  readonly targetAreaRef: string;
  readonly mechanism: string;
  readonly trigger?: string;
  readonly guard?: JsonValue;
}

/**
 * The complete page identity available to interaction analysis. The set of
 * these seeds is authoritative: the scanner and Agent cannot add an Area.
 */
export interface InteractionAreaSeed {
  readonly areaRef: string;
  readonly utgNodeId: string;
  readonly kind: string;
  readonly sourceAnchors: readonly AreaSourceAnchor[];
  readonly outgoingLinks: readonly UtgNavigationSeed[];
  /** Variants and directly-owned surfaces can share one Agent shard. */
  readonly semanticGroupRef?: string;
}

export interface SourceCallbackObservation {
  /** AST/symbol identity, stable across source line movement. */
  readonly semanticKey: string;
  readonly callableSymbol: string;
  readonly callbackKind:
    | "lambda"
    | "anonymous-class"
    | "method-reference"
    | "xml-handler"
    | "function";
  readonly parameterName?: string;
  readonly callbackName?: string;
  /** Used for project-local wrappers whose contract was resolved upstream. */
  readonly triggerHint?: InteractionTrigger;
  readonly evidence?: NonEmptyReadonlyArray<SourceLocation>;
  readonly conditions?: readonly InteractionConditionDraft[];
  readonly effects?: readonly SourceEffectObservation[];
}

export interface SourceControlObservation {
  /** Semantic UI-instance identity, not an array index or source line. */
  readonly semanticKey: string;
  readonly kind?: string;
  readonly visibleText?: string;
  readonly contentDescription?: string;
  readonly associatedLabel?: string;
  readonly resourceId?: string;
  readonly symbol?: string;
  readonly properties?: readonly InteractionControlPropertyDraft[];
}

export interface InteractionControlPropertyProvenance {
  readonly kind: "source" | "framework-contract";
  /** Stable resource identity or versioned framework-contract identifier. */
  readonly id: string;
}

export type InteractionControlPropertyDraft =
  | {
    readonly semanticKey: string;
    readonly property: string;
    readonly status: "resolved";
    readonly value: JsonValue;
    readonly confidence: RawConfidence;
    readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
    readonly provenance: InteractionControlPropertyProvenance;
  }
  | {
    readonly semanticKey: string;
    readonly property: string;
    readonly status: "unresolved";
    readonly reasonCode: string;
    readonly message: string;
    readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
    readonly provenance: InteractionControlPropertyProvenance;
  };

/**
 * Normalized output expected from a Tree-sitter/XML adapter. The core scanner
 * does not depend on a particular parser implementation.
 */
export interface SourceInteractionObservation {
  readonly semanticKey: string;
  readonly framework: InteractionFramework;
  readonly sourceApi: {
    readonly owner?: string;
    readonly name: string;
    readonly xmlKind?: "view" | "menu-item" | "preference";
    readonly attributeName?: string;
  };
  readonly control: SourceControlObservation;
  readonly callbacks: NonEmptyReadonlyArray<SourceCallbackObservation>;
  readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
  readonly explicitAreaRef?: string;
  readonly enclosingSymbol?: string;
  readonly sharedScopeKey?: string;
}

export interface InteractionConditionDraft {
  readonly semanticKey: string;
  readonly expression: string;
  readonly plainLanguage?: string;
  readonly valueKind: "static" | "runtime" | "configuration";
}

export type EffectTargetDraft =
  | {
    readonly kind: "area";
    readonly areaRef: string;
  }
  | {
    readonly kind: "external";
    readonly uri?: string;
    readonly intentAction?: string;
  }
  | {
    readonly kind: "unresolved";
    readonly reasonCode: string;
  };

/** A raw sink observation from syntax scanning or HomeGraph traversal. */
export interface SourceEffectObservation {
  readonly semanticKey: string;
  readonly source: "syntax" | "homegraph" | "framework-contract" | "utg";
  readonly calleeOwner?: string;
  readonly calleeName?: string;
  readonly semanticRole?:
    | "navigation"
    | "show-surface"
    | "close-surface"
    | "state-write"
    | "business-command"
    | "feedback"
    | "external"
    | "input";
  readonly effectKindHint?: EffectKind;
  /** Framework-level meaning of a close operation, when statically known. */
  readonly closePolicy?: InteractionClosePolicy;
  readonly target?: EffectTargetDraft;
  readonly stateKey?: string;
  readonly value?: JsonValue;
  readonly description?: string;
  /** Exact frozen edge supplied by an upstream UTG-backed adapter. */
  readonly utgEdgeRef?: string;
  readonly conditions?: readonly InteractionConditionDraft[];
  readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
}

export interface InteractionEffectDraft {
  readonly semanticKey: string;
  readonly kind: EffectKind;
  readonly target?: EffectTargetDraft;
  readonly stateKey?: string;
  readonly value?: JsonValue;
  readonly description?: string;
  /** Preserved into behavior-effect so history-pop is not confused with exit. */
  readonly closePolicy?: InteractionClosePolicy;
  readonly conditionKeys: readonly string[];
  readonly confidence: RawConfidence;
  readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
  /** Present only when this navigation is corroborated by the frozen UTG. */
  readonly utgEdgeRef?: string;
}

export interface InteractionControlDraft {
  readonly semanticKey: string;
  readonly kind: string;
  /** Framework that produced this control; `uniapp` controls fall back to the
   * component tag name as a translatable name when no literal text survives. */
  readonly framework?: InteractionFramework;
  readonly visibleText?: string;
  readonly contentDescription?: string;
  readonly associatedLabel?: string;
  readonly resourceId?: string;
  readonly symbol?: string;
  /** Source/framework-backed static Control configuration. */
  readonly properties?: readonly InteractionControlPropertyDraft[];
}

export interface InteractionActionDraft {
  readonly semanticKey: string;
  readonly trigger: ProposedTrigger;
  readonly bindingApi: string;
  readonly callableSymbol: string;
  readonly callbackKind: SourceCallbackObservation["callbackKind"];
  readonly conditions: readonly InteractionConditionDraft[];
  readonly effects: readonly InteractionEffectDraft[];
}

/**
 * A source-backed fact used to locate one logical Control. This is not a final
 * ID: Node canonicalizes the fact and derives the stable Control ID.
 */
export interface ControlIdentityAnchor {
  readonly kind:
    | "resource-id"
    | "preference-key"
    | "menu-id"
    | "test-tag"
    | "binding-symbol"
    | "ast-binding";
  readonly value: string;
  readonly sourcePath?: string;
  readonly ownerSymbol?: string;
}

/** Source-backed callback/binding fact used to derive one Action ID. */
export interface ActionIdentityAnchor {
  readonly kind: "callback-symbol" | "xml-handler" | "binding-site";
  readonly value: string;
  readonly sourcePath?: string;
  readonly ownerSymbol?: string;
}

export interface InteractionIdentityAnchors {
  readonly control: ControlIdentityAnchor;
  readonly action: ActionIdentityAnchor;
}

/** One candidate represents one concrete Control + Action slot. */
export interface InteractionDraft {
  readonly areaRef?: string;
  readonly areaCandidates: readonly string[];
  readonly control: InteractionControlDraft;
  readonly action: InteractionActionDraft;
  readonly utgEdgeRef?: string;
}

export type InteractionCandidateDiagnosticCode =
  | "AREA_UNRESOLVED"
  | "AREA_AMBIGUOUS"
  | "UNKNOWN_INTERACTION_API"
  | "UNKNOWN_TRIGGER"
  | "EFFECT_UNRESOLVED"
  | "CONTROL_PROPERTY_UNRESOLVED"
  | "CALLBACK_FLOW_LIMIT"
  | "UTG_NAV_CONFLICT";

export interface InteractionCandidateDiagnostic {
  readonly code: InteractionCandidateDiagnosticCode;
  readonly message: string;
  readonly evidence: readonly SourceLocation[];
}

export interface InteractionCandidate {
  readonly contractVersion: typeof INTERACTION_ANALYSIS_CONTRACT_VERSION;
  readonly candidateKey: string;
  /** Scanner-owned record identity. It remains provenance, never Control ID. */
  readonly sourceRecordKey: string;
  readonly observationKey: string;
  readonly framework: InteractionFramework;
  readonly interaction: InteractionDraft;
  readonly identityAnchors: InteractionIdentityAnchors;
  readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
  readonly confidence: RawConfidence;
  readonly sharedScopeKey?: string;
  readonly diagnostics: readonly InteractionCandidateDiagnostic[];
}

export interface AreaOwnershipQuery {
  readonly path: string;
  readonly enclosingSymbol?: string;
  readonly callbackSymbol: string;
  readonly knownAreas: readonly InteractionAreaSeed[];
}

export interface AreaOwnershipMatch {
  readonly areaRef: string;
  readonly confidence: RawConfidence;
  readonly reason: string;
}

export interface CallbackTraceQuery {
  readonly callbackSymbol: string;
  readonly areaCandidates: readonly string[];
  readonly maxDepth: number;
  readonly maxVisitedSymbols: number;
  /** Exact syntax callsite used to disambiguate overloads and same-name APIs. */
  readonly callSite?: {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly calleeName: string;
    /** Syntax receiver used to reject impossible same-name HomeGraph targets. */
    readonly receiverHint?: string;
  };
}

export interface CallbackTraceResult {
  readonly effects: readonly SourceEffectObservation[];
  readonly truncated: boolean;
  readonly visitedSymbols: number;
}

/** Injectable boundary around the external HomeGraph implementation. */
export interface HomeGraphQuery {
  findAreaOwners(query: AreaOwnershipQuery): Promise<readonly AreaOwnershipMatch[]>;
  traceCallback(query: CallbackTraceQuery): Promise<CallbackTraceResult>;
}

export interface InteractionScanOptions {
  readonly maxCallbackDepth?: number;
  readonly maxVisitedSymbols?: number;
}

export interface InteractionScanInput {
  readonly caseId: string;
  readonly areas: readonly InteractionAreaSeed[];
  readonly observations: readonly SourceInteractionObservation[];
  /** Android callback traversal uses HomeGraph when available. Observations
   * with direct Area ownership and source/UTG effects remain scannable without
   * it, which is the normal UniApp path. */
  readonly homeGraph?: HomeGraphQuery;
  readonly options?: InteractionScanOptions;
}

export type AgentCandidateDisposition = "accept" | "correct" | "exclude";

export interface AgentCitation {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
}

export interface InteractionShardExpected {
  readonly contractVersion: typeof INTERACTION_ANALYSIS_CONTRACT_VERSION;
  readonly taskKind: "candidate-review";
  readonly taskId: string;
  readonly inputFingerprint: string;
  /** Review tasks are always scoped to exactly one frozen Area. */
  readonly areaRef: string;
  readonly areaRefs: readonly string[];
  readonly candidateKeys: readonly string[];
  readonly reviewUnits: readonly {
    readonly reviewUnitKey: string;
    readonly controlAnchor: ControlIdentityAnchor;
    readonly candidateKeys: readonly string[];
  }[];
  readonly allowedUtgEdgeRefs: readonly string[];
  /** Compact census; full candidates are available through the scoped query. */
  readonly candidateSummaries: readonly {
    readonly candidateKey: string;
    readonly resolvedAreaRef?: string;
    readonly areaCandidateCount: number;
    readonly controlKind: string;
    readonly controlLabel?: string;
    readonly trigger: ProposedTrigger;
    readonly bindingApi: string;
    readonly effectKinds: readonly EffectKind[];
    readonly diagnosticCodes: readonly InteractionCandidateDiagnosticCode[];
    readonly evidence: readonly {
      readonly path: string;
      readonly startLine: number;
      readonly endLine: number;
    }[];
  }[];
  readonly allowedQueryCommands: readonly [
    "query-area",
    "query-candidate",
    "query-source"
  ];
  readonly outputPath: string;
}

export interface InteractionShardPlan {
  readonly shardId: string;
  readonly expected: InteractionShardExpected;
}

export interface InteractionAreaExpected {
  readonly contractVersion: typeof INTERACTION_ANALYSIS_CONTRACT_VERSION;
  readonly taskKind: "area-reconciliation";
  readonly taskId: string;
  readonly inputFingerprint: string;
  readonly areaRef: string;
  readonly candidateKeys: readonly string[];
  readonly reviewTaskIds: readonly string[];
  readonly allowedUtgEdgeRefs: readonly string[];
  readonly outputPath: string;
}

export interface InteractionAreaPlan {
  readonly areaTaskId: string;
  readonly expected: InteractionAreaExpected;
}

export interface InteractionShardManifest {
  readonly contractVersion: typeof INTERACTION_ANALYSIS_CONTRACT_VERSION;
  readonly caseId: string;
  readonly inputFingerprint: string;
  readonly candidateKeys: readonly string[];
  /** Candidate-review work. Each task belongs to one Area. */
  readonly shards: readonly InteractionShardPlan[];
  /** Exactly one reconciliation/discovery task for every frozen Area. */
  readonly areaPlans: readonly InteractionAreaPlan[];
}

export interface AgentCandidateDecision {
  readonly candidateKey: string;
  readonly disposition: AgentCandidateDisposition;
  readonly rationale: string;
  readonly reasonCode?: string;
  readonly correctedInteraction?: InteractionDraft;
  readonly citations?: readonly AgentCitation[];
}

export interface AgentInteractionDiscovery {
  /** Agent-owned local key; the final candidate key is derived by Node. */
  readonly discoveryKey: string;
  readonly interaction: InteractionDraft;
  readonly identityAnchors: InteractionIdentityAnchors;
  readonly rationale: string;
  readonly citations: NonEmptyReadonlyArray<AgentCitation>;
}

export interface AgentAreaCoverage {
  readonly status:
    | "extracted-with-interactions"
    | "extracted-no-interaction"
    | "incomplete";
  readonly rationale: string;
}

export interface InteractionShardOutput {
  readonly contractVersion: typeof INTERACTION_ANALYSIS_CONTRACT_VERSION;
  readonly taskId: string;
  readonly inputFingerprint: string;
  readonly finalized: true;
  readonly decisions: readonly AgentCandidateDecision[];
}

export interface AgentCandidateRestoration {
  readonly candidateKey: string;
  readonly rationale: string;
  readonly citations: NonEmptyReadonlyArray<AgentCitation>;
}

/** The authoritative Area pass may repair or reject an included review result. */
export interface AgentAreaCandidateOverride {
  readonly candidateKey: string;
  readonly disposition: "correct" | "exclude";
  readonly rationale: string;
  readonly reasonCode?: string;
  readonly correctedInteraction?: InteractionDraft;
  readonly citations: NonEmptyReadonlyArray<AgentCitation>;
}

export interface AgentAreaActionGroup {
  /** Agent-local label used only for references inside this output. */
  readonly actionGroupKey: string;
  readonly trigger: Exclude<ProposedTrigger, "unknown">;
  readonly identityAnchor: ActionIdentityAnchor;
  readonly candidateKeys: readonly string[];
  readonly discoveryKeys: readonly string[];
}

export interface AgentAreaControlGroup {
  /** Agent-local label used only for references inside this output. */
  readonly controlGroupKey: string;
  readonly identityAnchor: ControlIdentityAnchor;
  readonly candidateKeys: readonly string[];
  readonly discoveryKeys: readonly string[];
  readonly actions: NonEmptyReadonlyArray<AgentAreaActionGroup>;
}

export interface InteractionAreaOutput {
  readonly contractVersion: typeof INTERACTION_ANALYSIS_CONTRACT_VERSION;
  readonly taskId: string;
  readonly inputFingerprint: string;
  readonly finalized: true;
  /** Excluded review decisions may be restored only with new cited evidence. */
  readonly restorations: readonly AgentCandidateRestoration[];
  /** Included review decisions may be corrected or excluded with cited evidence. */
  readonly overrides: readonly AgentAreaCandidateOverride[];
  readonly discoveries: readonly AgentInteractionDiscovery[];
  readonly controlGroups: readonly AgentAreaControlGroup[];
  readonly coverage: AgentAreaCoverage;
}

export interface FinalizedActionPatch extends InteractionActionDraft {
  readonly candidateRefs: readonly string[];
  readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
  readonly confidence: RawConfidence;
}

export interface FinalizedControlPatch {
  readonly areaRef: string;
  readonly control: InteractionControlDraft;
  readonly actions: NonEmptyReadonlyArray<FinalizedActionPatch>;
}

export interface InteractionUnresolved {
  readonly candidateKey: string;
  readonly areaRefs: readonly string[];
  readonly reasonCode: string;
  readonly message: string;
}

export interface InteractionFinalizeDiagnostic {
  readonly code:
    | "SHARD_FAILED"
    | "INVALID_AGENT_OUTPUT"
    | "INTERACTION_CONFLICT"
    | "UTG_NAV_CONFLICT";
  readonly message: string;
  readonly shardId?: string;
  readonly candidateKey?: string;
  readonly areaRef?: string;
}

export interface InteractionConservationSummary {
  readonly candidateTotal: number;
  readonly agentAccepted: number;
  readonly corrected: number;
  readonly merged: number;
  readonly excluded: number;
  readonly unresolved: number;
  readonly discoveryAccepted: number;
}

export interface FinalizedInteractionAnalysis {
  readonly contractVersion: typeof INTERACTION_ANALYSIS_CONTRACT_VERSION;
  readonly caseId: string;
  readonly inputFingerprint: string;
  readonly controls: readonly FinalizedControlPatch[];
  readonly unresolved: readonly InteractionUnresolved[];
  readonly diagnostics: readonly InteractionFinalizeDiagnostic[];
  readonly failedShardIds: readonly string[];
  readonly incompleteAreaRefs: readonly string[];
  readonly utgNavConflicts: number;
  readonly conservation: InteractionConservationSummary;
  readonly semanticCompleteness: "complete" | "incomplete-known";
}
