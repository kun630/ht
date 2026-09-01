import type {
  CommonArtifact,
  SchemaVersion,
  SupportedValue,
  UnresolvedItem,
  UnresolvedValue
} from "./artifact.ts";
import type { EffectKind } from "./common.ts";

export interface DescriptionFact {
  readonly id: string;
  readonly kind: string;
  readonly value: SupportedValue;
  readonly sourceFactRefs: readonly string[];
}

export interface Area {
  readonly id: string;
  readonly identityAnchors: readonly string[];
  readonly kind: string;
  readonly name: SupportedValue<string>;
  readonly descriptionFacts: readonly DescriptionFact[];
  readonly controlRefs: readonly string[];
  readonly conditions: readonly string[];
  readonly sourceFactRefs: readonly string[];
  readonly canonicalPathRef?: string;
  readonly unresolvedRefs: readonly string[];
  /** Crawler-oriented UTG nodes proven to describe this Area. */
  readonly navigationAnchors?: readonly string[];
}

export interface Control {
  readonly id: string;
  readonly areaRef: string;
  readonly kind: string;
  readonly name: SupportedValue<string>;
  /**
   * A statically resolved enabled value. Runtime enabled expressions remain
   * represented by enabledConditions instead of being guessed here.
   */
  readonly enabled?: SupportedValue<boolean>;
  readonly actionRefs: readonly string[];
  readonly visibilityConditions: readonly string[];
  readonly enabledConditions: readonly string[];
  readonly sourceFactRefs: readonly string[];
  readonly unresolvedRefs: readonly string[];
}

export interface Action {
  readonly id: string;
  readonly controlRef: string;
  readonly trigger: string;
  readonly effectRefs: readonly string[];
  readonly preconditionRefs: readonly string[];
  /**
   * Alternative guard sets preserve disjunction. Every inner array is a
   * conjunction; the outer array is an OR. `preconditionRefs` contains only
   * guards common to every alternative for v1 consumers.
   */
  readonly preconditionAlternatives?: readonly ConditionAlternative[];
  readonly sourceFactRefs: readonly string[];
}

export interface ConditionAlternative {
  readonly conditionRefs: readonly string[];
  readonly sourceFactRefs: readonly string[];
}

export interface Effect {
  readonly id: string;
  readonly actionRef: string;
  readonly kind: EffectKind;
  readonly description: SupportedValue<string>;
  readonly conditionAlternatives?: readonly ConditionAlternative[];
  /**
   * Distinguishes an in-app history operation from leaving an Activity host
   * or dismissing an overlay. This prevents `Activity.finish()` from being
   * projected as an invented edge to every known predecessor.
   */
  readonly closePolicy?:
    | "history-pop"
    | "host-exit"
    | "overlay-dismiss";
  /** Automatic startup transitions establish topology and canonical paths,
   * but are not user operations. An Action whose Effects are all
   * `startup-auto` is therefore not projected into ReqModel Features. */
  readonly transitionMode?: "startup-auto" | "user";
  readonly stateKey?: SupportedValue<string>;
  readonly value?: SupportedValue;
  readonly sourceFactRefs: readonly string[];
  readonly unresolvedRefs?: readonly string[];
}

/**
 * Shared AreaGraph → ReqModel projection rule. Missing Actions/Effects remain
 * visible so validation reports the broken reference instead of hiding it.
 */
export function isReqProjectedAction(
  action: Action,
  effectById: ReadonlyMap<string, Effect>
): boolean {
  return action.effectRefs.length === 0 || action.effectRefs.some((effectRef) =>
    effectById.get(effectRef)?.transitionMode !== "startup-auto"
  );
}

export interface ResolvedTarget {
  readonly kind: "area" | "external";
  readonly ref: string;
}

export interface Edge {
  readonly id: string;
  readonly sourceAreaRef: string;
  readonly controlRef: string;
  readonly actionRef: string;
  readonly target: ResolvedTarget | UnresolvedValue;
  readonly conditions: readonly string[];
  readonly conditionAlternatives?: readonly ConditionAlternative[];
  readonly preconditions: readonly string[];
  readonly sourceFactRefs: readonly string[];
  /** Structural UTG navigation corroborating this semantic edge. */
  readonly navigationEvidence?: readonly NavigationEvidence[];
}

export interface ExternalEndpoint {
  readonly id: string;
  readonly kind: string;
  readonly name: SupportedValue<string>;
  readonly presentation?: "direct" | "chooser";
  readonly intentAction?: SupportedValue<string>;
  readonly mimeType?: SupportedValue<string>;
  readonly uri?: SupportedValue<string>;
  readonly sourceFactRefs: readonly string[];
  readonly unresolvedRefs: readonly string[];
}

export interface EntryPoint {
  readonly id: string;
  readonly kind: string;
  readonly category: "normal" | "alternate";
  readonly rootAreaRefs: readonly string[];
  readonly conditions: readonly string[];
  readonly preconditions?: readonly string[];
  readonly startupRole?: "default" | "conditional" | "override";
  /** Structural Activity/shell Area hidden behind a visible startup Area. */
  readonly launcherAreaRef?: string;
  readonly sourceFactRefs: readonly string[];
}

export interface PathStep {
  readonly edgeRef: string;
  readonly sourceAreaRef: string;
  readonly controlRef: string;
  readonly actionRef: string;
  readonly targetAreaRef: string;
}

export interface AreaPath {
  readonly id: string;
  readonly kind: "canonical" | "equivalent" | "alternate" | "unreachable";
  /**
   * A conditional path is a real, feasible path whose preconditions must hold
   * (for example, a runtime-backed list must contain an item to click).
   */
  readonly reachability: "unconditional" | "conditional" | "unreachable";
  readonly targetAreaRef: string;
  readonly rootEntryRef?: string;
  readonly preconditions: readonly string[];
  readonly steps: readonly PathStep[];
  readonly selectionReasons: readonly string[];
  readonly unresolvedRefs: readonly string[];
}

export interface ExcludedAreaCandidate {
  readonly componentRef: string;
  readonly status: "excluded-with-reason";
  readonly reasonCode: string;
  readonly reason: string;
  readonly sourceFactRefs: readonly string[];
}

/** Additive provenance from the crawler-oriented static UTG. */
export interface NavigationEvidence {
  readonly source: "utg";
  readonly utgEdgeId: string;
  readonly mechanism: string;
  readonly trigger?: string;
  readonly guard?: unknown;
  readonly confidence?: number;
}

/** Static UI structure, including the entities that describe what a user can
 * see and operate. Control.actionRefs cross into ActionEffectGraph. */
export interface AreaControlGraph {
  readonly areas: readonly Area[];
  readonly controls: readonly Control[];
  readonly externalEndpoints: readonly ExternalEndpoint[];
  readonly entryPoints: readonly EntryPoint[];
  /** Deliberate non-Area decisions retained instead of silently disappearing. */
  readonly excludedAreaCandidates?: readonly ExcludedAreaCandidate[];
}

/** User-triggered behavior and its results. Action.controlRef crosses back
 * into AreaControlGraph; Edges and Paths connect the two layers. */
export interface ActionEffectGraph {
  readonly actions: readonly Action[];
  readonly effects: readonly Effect[];
  readonly edges: readonly Edge[];
  readonly paths: readonly AreaPath[];
}

/** JSON form written by the StageM finalizer. It deliberately has no duplicate
 * flattened collections: consumers can choose a layer before traversing it. */
export interface AreaGraphDocument extends CommonArtifact<"area-graph", "2.0.0"> {
  readonly areaControl: AreaControlGraph;
  readonly actionEffect: ActionEffectGraph;
  /** Shared because unresolved items can be referenced by either layer. */
  readonly unresolved: readonly UnresolvedItem[];
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Runtime gate for every JSON entry point. It deliberately requires the
 * v2 layers, so a hash-valid v1 or future artifact cannot be treated as a
 * compatible area graph merely by being cast to the TypeScript type. */
export function isAreaGraphDocument(value: unknown): value is AreaGraphDocument {
  const hasLegacyFlatCollection = isObjectRecord(value) && [
    "areas",
    "controls",
    "actions",
    "effects",
    "edges",
    "externalEndpoints",
    "entryPoints",
    "paths",
    "excludedAreaCandidates"
  ].some((field) => Object.hasOwn(value, field));
  if (
    !isObjectRecord(value) ||
    hasLegacyFlatCollection ||
    value.schemaVersion !== "2.0.0" ||
    value.artifactKind !== "area-graph" ||
    typeof value.caseId !== "string" ||
    !isObjectRecord(value.analysisContext) ||
    !isObjectRecord(value.areaControl) ||
    !Array.isArray(value.areaControl.areas) ||
    !Array.isArray(value.areaControl.controls) ||
    !Array.isArray(value.areaControl.externalEndpoints) ||
    !Array.isArray(value.areaControl.entryPoints) ||
    (value.areaControl.excludedAreaCandidates !== undefined &&
      !Array.isArray(value.areaControl.excludedAreaCandidates)) ||
    !isObjectRecord(value.actionEffect) ||
    !Array.isArray(value.actionEffect.actions) ||
    !Array.isArray(value.actionEffect.effects) ||
    !Array.isArray(value.actionEffect.edges) ||
    !Array.isArray(value.actionEffect.paths) ||
    !Array.isArray(value.unresolved)
  ) return false;
  return true;
}

/** Public JSON contract for an area graph. It always has the v2 layers. */
export interface AreaGraphArtifact extends AreaGraphDocument {}

/**
 * In-memory graph used by existing algorithms. The flattened fields are a
 * read view over the two layers, never part of the serialized artifact.
 *
 * AreaGraphView is created from a verified AreaGraphArtifact. Its optional
 * layers also permit the legacy v1 fixtures that are still local to analysis
 * algorithms while public JSON readers accept only AreaGraphArtifact.
 */
export interface AreaGraphView
  extends CommonArtifact<"area-graph", SchemaVersion> {
  readonly areaControl?: AreaControlGraph;
  readonly actionEffect?: ActionEffectGraph;
  /** @deprecated Read `areaControl.areas` in new code. */
  readonly areas: readonly Area[];
  /** @deprecated Read `areaControl.controls` in new code. */
  readonly controls: readonly Control[];
  /** @deprecated Read `actionEffect.actions` in new code. */
  readonly actions: readonly Action[];
  /** @deprecated Read `actionEffect.effects` in new code. */
  readonly effects: readonly Effect[];
  /** @deprecated Read `actionEffect.edges` in new code. */
  readonly edges: readonly Edge[];
  /** @deprecated Read `areaControl.externalEndpoints` in new code. */
  readonly externalEndpoints: readonly ExternalEndpoint[];
  /** @deprecated Read `areaControl.entryPoints` in new code. */
  readonly entryPoints: readonly EntryPoint[];
  /** @deprecated Read `actionEffect.paths` in new code. */
  readonly paths: readonly AreaPath[];
  /** @deprecated Read `areaControl.excludedAreaCandidates` in new code. */
  readonly excludedAreaCandidates?: readonly ExcludedAreaCandidate[];
  readonly unresolved: readonly UnresolvedItem[];
}

function layeredCollections(graph: AreaGraphArtifact | AreaGraphView): {
  readonly areaControl: AreaControlGraph;
  readonly actionEffect: ActionEffectGraph;
} {
  if (graph.areaControl !== undefined && graph.actionEffect !== undefined) {
    return {
      areaControl: graph.areaControl,
      actionEffect: graph.actionEffect
    };
  }

  const legacyGraph = graph as AreaGraphView;
  return {
    areaControl: {
      areas: legacyGraph.areas,
      controls: legacyGraph.controls,
      externalEndpoints: legacyGraph.externalEndpoints,
      entryPoints: legacyGraph.entryPoints,
      ...(legacyGraph.excludedAreaCandidates === undefined
        ? {}
        : { excludedAreaCandidates: legacyGraph.excludedAreaCandidates })
    },
    actionEffect: {
      actions: legacyGraph.actions,
      effects: legacyGraph.effects,
      edges: legacyGraph.edges,
      paths: legacyGraph.paths
    }
  };
}

/** Materializes the legacy read view after a v2 JSON reader has verified the
 * layered envelope. The duplicate fields exist only in memory. */
export function withAreaGraphFlatViews(
  document: AreaGraphDocument
): AreaGraphView {
  const { areaControl, actionEffect } = document;
  return {
    ...document,
    areas: areaControl.areas,
    controls: areaControl.controls,
    actions: actionEffect.actions,
    effects: actionEffect.effects,
    edges: actionEffect.edges,
    externalEndpoints: areaControl.externalEndpoints,
    entryPoints: areaControl.entryPoints,
    paths: actionEffect.paths,
    ...(areaControl.excludedAreaCandidates === undefined
      ? {}
      : { excludedAreaCandidates: areaControl.excludedAreaCandidates })
  };
}

/** Removes the in-memory read view before serializing an AreaGraph. */
export function toAreaGraphDocument(
  graph: AreaGraphArtifact | AreaGraphView
): AreaGraphDocument {
  const { areaControl, actionEffect } = layeredCollections(graph);
  return {
    $schema: graph.$schema,
    schemaVersion: "2.0.0",
    artifactKind: "area-graph",
    caseId: graph.caseId,
    analysisContext: graph.analysisContext,
    ...(graph.semanticCompleteness === undefined
      ? {}
      : { semanticCompleteness: graph.semanticCompleteness }),
    ...(graph.limitations === undefined ? {} : { limitations: graph.limitations }),
    areaControl,
    actionEffect,
    unresolved: graph.unresolved
  };
}

/** Selects the two layers from a verified v2 artifact. */
export function areaGraphLayers(
  graph: AreaGraphArtifact | AreaGraphView
): Readonly<{ areaControl: AreaControlGraph; actionEffect: ActionEffectGraph }> {
  return layeredCollections(graph);
}
