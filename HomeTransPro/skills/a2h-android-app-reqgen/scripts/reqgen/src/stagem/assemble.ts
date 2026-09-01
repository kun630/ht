import type {
  AnalysisContext,
  UnresolvedItem
} from "../contracts/artifact.ts";
import type {
  Action,
  Area,
  AreaGraphArtifact,
  AreaGraphView,
  AreaPath,
  Edge,
  Effect,
  EntryPoint,
  NavigationEvidence
} from "../contracts/area-graph.ts";
import {
  isReqProjectedAction,
  toAreaGraphDocument,
  withAreaGraphFlatViews
} from "../contracts/area-graph.ts";
import {
  GAP_AUDIT_CONTRACT_VERSION,
  type GapAuditArtifact,
  type GapAuditCandidate,
  type GapAuditCategory
} from "../contracts/gap-audit.ts";
import type {
  RawFactDataByKind,
  RawFactInput,
  RawFactKind
} from "../contracts/raw-fact.ts";
import type { ReqFeature, ReqModelArtifact } from "../contracts/req-model.ts";
import type { SemanticLimitation } from "../contracts/semantic-completeness.ts";
import type { SourceFactsArtifact } from "../contracts/source-facts.ts";
import type {
  ImportedUtgLink,
  ImportedUtgNode,
  ImportedUtgPath,
  ImportedUtgTopology,
  ImportedUtgWorkspace
} from "../contracts/utg.ts";
import { buildAreaGraph } from "../analysis/graph/index.ts";
import {
  assembleReqProjection,
  buildReqModel
} from "../analysis/req-model/index.ts";
import { SourceFactsBuilder } from "../analysis/source-facts/builder.ts";
import { createStableId } from "../core/stable-id.ts";
import type {
  FinalizedInteractionAnalysis,
  InteractionEffectDraft
} from "../interaction-analysis/contracts.ts";
import {
  buildInteractionRawFactPlan,
  type KeyedRawFactPatch
} from "../interaction-analysis/raw-facts.ts";
import { validateAreaGraph } from "../validation/area-graph.ts";

export interface AssembleStageMInput {
  readonly caseId: string;
  readonly analysisContext: AnalysisContext;
  readonly utg: ImportedUtgWorkspace;
  readonly interactions: FinalizedInteractionAnalysis;
  readonly sourceAvailability?: {
    readonly treeSitter: boolean;
    readonly homeGraph: boolean;
  };
  /** Stable identifier used by gap-audit; defaults to the input fingerprint. */
  readonly runId?: string;
}

export interface StageMAssemblyStatistics {
  readonly areas: number;
  readonly utgLinks: number;
  readonly utgLinksWithEvidence: number;
  readonly topologySeeds: number;
  readonly sourceControls: number;
  readonly visibleFeatures: number;
  readonly canonicalPaths: number;
  readonly unreachablePaths: number;
  readonly unresolvedPathAreas: number;
  readonly internalEdgesWithoutUtgEvidence: number;
}

export interface AssembledStageMArtifacts {
  readonly sourceFacts: SourceFactsArtifact;
  readonly areaGraph: AreaGraphView;
  readonly areaGraphArtifact: AreaGraphArtifact;
  readonly reqModel: ReqModelArtifact;
  readonly gapAudit: GapAuditArtifact;
  readonly statistics: StageMAssemblyStatistics;
}

interface SourceInteractionEffect {
  readonly areaRef: string;
  readonly actionSemanticKey: string;
  readonly effect: InteractionEffectDraft;
  readonly callbackKey: string;
  readonly effectKey: string;
  readonly callbackFactRef: string;
  readonly effectFactRef: string;
}

interface TopologySeed {
  readonly link: ImportedUtgLink;
  readonly callbackFactRef: string;
  readonly effectFactRef: string;
}

interface UtgFactIndex {
  readonly componentKeyByArea: ReadonlyMap<string, string>;
  readonly componentFactByArea: ReadonlyMap<string, string>;
  readonly titleFactByArea: ReadonlyMap<string, string>;
}

function stableId(
  caseId: string,
  namespace: string,
  entityKind: string,
  identity: string
): string {
  return createStableId({
    namespace,
    caseId,
    entityKind,
    identity: [{ kind: "semantic-key", value: identity }]
  });
}

function compareId(left: { readonly id: string }, right: { readonly id: string }): number {
  return left.id.localeCompare(right.id, "en");
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) =>
    left.localeCompare(right, "en")
  );
}

function encoded(value: string): string {
  return encodeURIComponent(value.normalize("NFC"));
}

function utgEvidence(index: number, anchor: string) {
  return {
    sourceKind: "generated" as const,
    path: "utg/utg.json",
    anchor,
    range: { startLine: index + 1, endLine: index + 1 }
  };
}

function componentType(node: ImportedUtgNode): RawFactDataByKind["component"]["componentType"] {
  switch (node.kind) {
    case "activity":
    case "activity-content":
    case "host-activity":
      return "activity";
    case "fragment":
      return "fragment";
    case "dialog":
      return "dialog";
    case "sheet":
    case "sheet-screen":
      return "bottom-sheet";
    case "menu":
      return "popup";
    case "pager-page":
      return "pager-page";
    case "app-widget":
      return "widget";
    default:
      // UTG nodes, including modes, variants, dynamic nodes and external
      // screens, are authoritative Areas. compose-destination is the generic
      // Area-capable source-fact type; the final Area.kind remains node.kind.
      return "compose-destination";
  }
}

function displayName(node: ImportedUtgNode): string {
  for (const value of [node.label, node.name, node.fqn, node.id]) {
    if (value?.trim()) return value.trim();
  }
  return node.id;
}

function addUtgNodeFacts(
  builder: SourceFactsBuilder,
  topology: ImportedUtgTopology,
  applicationModule: string
): UtgFactIndex {
  const componentKeyByArea = new Map<string, string>();
  const componentFactByArea = new Map<string, string>();
  const titleFactByArea = new Map<string, string>();
  topology.nodes.forEach((node, index) => {
    const semanticKey = `utg-component:${encoded(node.id)}`;
    const evidence = utgEvidence(index, `node:${node.id}`);
    const componentFactRef = builder.addFact("component", {
      identity: [{ kind: "component", value: node.id }],
      confidence: node.confidence !== undefined && node.confidence < 0.7
        ? "medium"
        : "high",
      support: [{ location: evidence, role: "frozen UTG Area" }],
      data: {
        componentType: componentType(node),
        qualifiedName: node.fqn ?? node.name ?? `utg:${node.id}`,
        applicationModule
      }
    });
    const titleFactRef = builder.addFact("ui-property", {
      identity: [
        { kind: "component", value: node.id },
        { kind: "semantic-key", value: "utg-display-name" }
      ],
      confidence: "high",
      support: [{ location: evidence, role: "frozen UTG Area label" }],
      data: {
        ownerKey: componentFactRef,
        property: "title",
        value: displayName(node)
      },
      relatedFactRefs: [componentFactRef]
    });
    componentKeyByArea.set(node.id, semanticKey);
    componentFactByArea.set(node.id, componentFactRef);
    titleFactByArea.set(node.id, titleFactRef);
  });
  return { componentKeyByArea, componentFactByArea, titleFactByArea };
}

function addEntryFacts(
  builder: SourceFactsBuilder,
  topology: ImportedUtgTopology,
  facts: UtgFactIndex
): void {
  topology.entryRootAreaRefs.forEach((root, index) => {
    const componentRef = facts.componentFactByArea.get(root);
    if (!componentRef) throw new Error(`UTG entry root has no Area: ${root}`);
    builder.addFact("entry-point", {
      identity: [
        { kind: "entry", value: root },
        { kind: "component", value: root }
      ],
      confidence: "high",
      support: [{
        location: utgEvidence(index, `entry-root:${root}`),
        role: "frozen UTG entry root"
      }],
      data: {
        entryKind: "launcher",
        category: root === topology.rootAreaRef ? "normal" : "alternate",
        componentKey: componentRef,
        conditionKeys: [],
        startupRole: "default"
      },
      relatedFactRefs: [componentRef]
    });
  });
}

function resolveRef(mapping: ReadonlyMap<string, string>, key: string): string {
  const ref = mapping.get(key);
  if (!ref) throw new Error(`Raw-fact plan references unknown key ${key}`);
  return ref;
}

function resolveFactData<K extends RawFactKind>(
  kind: K,
  data: RawFactDataByKind[K],
  mapping: ReadonlyMap<string, string>
): RawFactDataByKind[K] {
  switch (kind) {
    case "component":
    case "resource-value":
      return data;
    case "component-variant": {
      const value = data as RawFactDataByKind["component-variant"];
      return {
        ...value,
        componentKey: resolveRef(mapping, value.componentKey),
        conditionKeys: value.conditionKeys.map((key) => resolveRef(mapping, key)),
        entryCallbackKeys: value.entryCallbackKeys.map((key) => resolveRef(mapping, key)),
        ...(value.visibleElementKeys
          ? { visibleElementKeys: value.visibleElementKeys.map((key) => resolveRef(mapping, key)) }
          : {})
      } as unknown as RawFactDataByKind[K];
    }
    case "entry-point": {
      const value = data as RawFactDataByKind["entry-point"];
      return {
        ...value,
        componentKey: resolveRef(mapping, value.componentKey),
        conditionKeys: value.conditionKeys.map((key) => resolveRef(mapping, key)),
        ...(value.preconditionKeys
          ? { preconditionKeys: value.preconditionKeys.map((key) => resolveRef(mapping, key)) }
          : {}),
        ...(value.parentEntryKey
          ? { parentEntryKey: resolveRef(mapping, value.parentEntryKey) }
          : {})
      } as unknown as RawFactDataByKind[K];
    }
    case "ui-element":
    case "ui-property":
    case "callback":
    case "condition": {
      const value = data as RawFactDataByKind[
        "ui-element" | "ui-property" | "callback" | "condition"
      ];
      return { ...value, ownerKey: resolveRef(mapping, value.ownerKey) } as RawFactDataByKind[K];
    }
    case "container-binding": {
      const value = data as RawFactDataByKind["container-binding"];
      return {
        ...value,
        hostKey: resolveRef(mapping, value.hostKey),
        contentKeys: value.contentKeys.map((key) => resolveRef(mapping, key)) as unknown as
          RawFactDataByKind["container-binding"]["contentKeys"],
        ...(value.initialContentKey
          ? { initialContentKey: resolveRef(mapping, value.initialContentKey) }
          : {})
      } as RawFactDataByKind[K];
    }
    case "interaction-binding": {
      const value = data as RawFactDataByKind["interaction-binding"];
      return {
        ...value,
        elementKey: resolveRef(mapping, value.elementKey),
        callbackKey: resolveRef(mapping, value.callbackKey)
      } as RawFactDataByKind[K];
    }
    case "callback-flow": {
      const value = data as RawFactDataByKind["callback-flow"];
      return {
        ...value,
        fromCallbackKey: resolveRef(mapping, value.fromCallbackKey),
        toCallbackKey: resolveRef(mapping, value.toCallbackKey),
        ...(value.conditionKeys
          ? { conditionKeys: value.conditionKeys.map((key) => resolveRef(mapping, key)) }
          : {})
      } as RawFactDataByKind[K];
    }
    case "behavior-effect": {
      const value = data as RawFactDataByKind["behavior-effect"];
      return {
        ...value,
        callbackKey: resolveRef(mapping, value.callbackKey),
        ...(value.targetKey ? { targetKey: resolveRef(mapping, value.targetKey) } : {}),
        ...(value.conditionKeys
          ? { conditionKeys: value.conditionKeys.map((key) => resolveRef(mapping, key)) }
          : {})
      } as RawFactDataByKind[K];
    }
    case "navigation-target": {
      const value = data as RawFactDataByKind["navigation-target"];
      return {
        ...value,
        effectKey: resolveRef(mapping, value.effectKey),
        ...(value.targetKey ? { targetKey: resolveRef(mapping, value.targetKey) } : {})
      } as RawFactDataByKind[K];
    }
  }
}

function addPlannedFact<K extends RawFactKind>(
  builder: SourceFactsBuilder,
  patch: { readonly semanticKey: string; readonly fact: RawFactInput<K> },
  mapping: Map<string, string>
): string {
  const id = builder.addFact(patch.fact.kind, {
    identity: patch.fact.identity,
    confidence: patch.fact.confidence,
    support: patch.fact.evidence.map((location) => ({
      location,
      role: "Tree-sitter/HomeGraph interaction evidence"
    })) as [{
      readonly location: RawFactInput<K>["evidence"][number];
      readonly role: string;
    }, ...{
      readonly location: RawFactInput<K>["evidence"][number];
      readonly role: string;
    }[]],
    data: resolveFactData(patch.fact.kind, patch.fact.data, mapping),
    ...(patch.fact.relatedKeys
      ? { relatedFactRefs: patch.fact.relatedKeys.map((key) => resolveRef(mapping, key)) }
      : {})
  });
  mapping.set(patch.semanticKey, id);
  return id;
}

function applyInteractionPlan(
  builder: SourceFactsBuilder,
  interactions: FinalizedInteractionAnalysis,
  componentKeyByArea: ReadonlyMap<string, string>,
  componentFactByArea: ReadonlyMap<string, string>
): readonly SourceInteractionEffect[] {
  const mapping = new Map<string, string>();
  for (const [area, key] of componentKeyByArea) {
    mapping.set(key, resolveRef(componentFactByArea, area));
  }
  const plan = buildInteractionRawFactPlan({
    analysis: interactions,
    componentKeyByArea
  });
  for (const patch of plan) {
    addPlannedFact(
      builder,
      patch as KeyedRawFactPatch & { readonly fact: RawFactInput },
      mapping
    );
  }
  return interactions.controls.flatMap((control) =>
    control.actions.flatMap((action) => {
      const callbackKey = `interaction-callback:${encoded(control.areaRef)}:${encoded(action.semanticKey)}`;
      const callbackFactRef = resolveRef(mapping, callbackKey);
      return action.effects.map((effect): SourceInteractionEffect => {
        const effectKey = `interaction-effect:${encoded(control.areaRef)}:` +
          `${encoded(action.semanticKey)}:${encoded(effect.semanticKey)}`;
        return {
          areaRef: control.areaRef,
          actionSemanticKey: action.semanticKey,
          effect,
          callbackKey,
          effectKey,
          callbackFactRef,
          effectFactRef: resolveRef(mapping, effectKey)
        };
      });
    })
  );
}

const UTG_CONTROL_ID_ARGUMENTS = new Set([
  "controlid",
  "resourceid",
  "triggerid",
  "viewid",
  "widgetid"
]);

function normalizedControlIdentifier(value: string): string | undefined {
  const text = value.trim();
  for (const pattern of [
    /^@\+?id\/([A-Za-z_][A-Za-z0-9_]*)$/u,
    /(?:^|\.)R?\.id\.([A-Za-z_][A-Za-z0-9_]*)$/u,
    /(?:^|\.)binding\.([A-Za-z_][A-Za-z0-9_]*)$/u,
    /^([A-Za-z_][A-Za-z0-9_]*)$/u
  ]) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function controlIdentifiers(
  control: FinalizedInteractionAnalysis["controls"][number]["control"]
): ReadonlySet<string> {
  const result = new Set<string>();
  for (const value of [control.resourceId, control.symbol]) {
    if (!value) continue;
    const identifier = normalizedControlIdentifier(value);
    if (identifier) result.add(identifier);
  }
  const sourceId = /#id:([A-Za-z_][A-Za-z0-9_]*)/u.exec(
    control.semanticKey
  )?.[1];
  if (sourceId) result.add(sourceId);
  return result;
}

function normalizedArgumentName(value: string): string {
  return value.toLocaleLowerCase("en-US").replaceAll("_", "").replaceAll("-", "");
}

/**
 * Returns structural Android control ids carried by a frozen UTG link.
 * `label_key` is a control id only when the UTG producer explicitly says the
 * label came from a view id. A code-name or text label remains presentation
 * evidence and must not become an identity join.
 */
export function linkControlIdentifiers(link: ImportedUtgLink): ReadonlySet<string> {
  const result = new Set<string>();
  const labelSource = Object.entries(link.args).find(([key]) =>
    normalizedArgumentName(key) === "labelsource"
  )?.[1];
  const labelKeyIsViewId = typeof labelSource === "string" &&
    normalizedArgumentName(labelSource) === "viewid";
  for (const [key, value] of Object.entries(link.args)) {
    const normalizedKey = normalizedArgumentName(key);
    const isStructuralId = UTG_CONTROL_ID_ARGUMENTS.has(normalizedKey) ||
      (normalizedKey === "labelkey" && labelKeyIsViewId);
    if (!isStructuralId || typeof value !== "string") {
      continue;
    }
    const identifier = normalizedControlIdentifier(value);
    if (identifier) result.add(identifier);
  }
  return result;
}

function sameEvidenceRange(
  left: InteractionEffectDraft,
  right: InteractionEffectDraft
): boolean {
  const key = (location: InteractionEffectDraft["evidence"][number]): string =>
    JSON.stringify([
      location.path,
      location.range.startLine,
      location.range.endLine,
      location.range.startColumn ?? 0,
      location.range.endColumn ?? 0
    ]);
  const leftKeys = unique(left.evidence.map(key));
  const rightKeys = unique(right.evidence.map(key));
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((value, index) => value === rightKeys[index]);
}

/** True when source analysis has not already resolved a concrete target. */
export function hasNoResolvedInteractionTarget(effect: InteractionEffectDraft): boolean {
  return effect.target === undefined || effect.target.kind === "unresolved";
}

function effectCanCorroborateUtgLink(
  effect: InteractionEffectDraft,
  expectedKind: "navigate-area" | "show-surface",
  link: Pick<ImportedUtgLink, "targetAreaRef">
): boolean {
  if (effect.kind !== expectedKind || effect.utgEdgeRef !== undefined) return false;
  if (hasNoResolvedInteractionTarget(effect)) return true;
  return effect.target?.kind === "area" && effect.target.areaRef === link.targetAreaRef;
}

/** Expands one source navigation into the frozen conditional links
 * of the same structural Control while keeping every Effect identity unique. */
export function bindInteractionEffectToUtgLinks(
  effect: InteractionEffectDraft,
  links: readonly Pick<ImportedUtgLink, "id" | "targetAreaRef">[],
  evidence: InteractionEffectDraft["evidence"] = effect.evidence
): readonly InteractionEffectDraft[] {
  return links.map((link) => ({
    ...effect,
    semanticKey: links.length === 1
      ? effect.semanticKey
      : `${effect.semanticKey}#${link.id}`,
    target: { kind: "area" as const, areaRef: link.targetAreaRef },
    utgEdgeRef: link.id,
    evidence
  }));
}

function nonEmptySourceLocations(
  values: readonly InteractionEffectDraft["evidence"][number][]
): InteractionEffectDraft["evidence"] {
  const byKey = new Map(values.map((location) => [JSON.stringify([
    location.path,
    location.range.startLine,
    location.range.endLine,
    location.range.startColumn ?? 0,
    location.range.endColumn ?? 0,
    location.anchor,
    location.symbol ?? ""
  ]), location]));
  const result = [...byKey.values()].sort((left, right) =>
    JSON.stringify(left).localeCompare(JSON.stringify(right), "en")
  );
  if (result.length === 0) {
    throw new Error("An exact UTG trigger binding has no source evidence");
  }
  return [result[0] as InteractionEffectDraft["evidence"][number], ...result.slice(1)];
}

interface UtgTriggerSourceLocation {
  readonly path: string;
  readonly line: number;
}

/** Extracts the source call site carried by triggers such as
 * `onClick@app/src/main/Foo.java:42`. The source path may itself contain a
 * colon, so the final numeric segment is treated as the line number. */
export function utgTriggerSourceLocation(
  link: Pick<ImportedUtgLink, "trigger">
): UtgTriggerSourceLocation | undefined {
  const separator = link.trigger.lastIndexOf("@");
  if (separator < 0) return undefined;
  const source = link.trigger.slice(separator + 1);
  const match = /^(.+):(\d+)$/u.exec(source);
  if (!match?.[1] || !match[2]) return undefined;
  const line = Number.parseInt(match[2], 10);
  return Number.isSafeInteger(line) && line > 0
    ? { path: match[1].replaceAll("\\", "/"), line }
    : undefined;
}

function actionCoversTriggerSource(
  action: FinalizedInteractionAnalysis["controls"][number]["actions"][number],
  source: UtgTriggerSourceLocation
): boolean {
  return action.evidence.some((location) =>
    location.path.replaceAll("\\", "/") === source.path &&
    location.range.startLine <= source.line &&
    location.range.endLine >= source.line
  );
}

function compatibleActivationTrigger(
  source: FinalizedInteractionAnalysis["controls"][number]["actions"][number]["trigger"],
  topology: RawFactDataByKind["interaction-binding"]["trigger"]
): boolean {
  if (source === topology) return true;
  return (source === "select" && topology === "click") ||
    (source === "click" && topology === "select");
}

function sourceBindingKey(
  control: FinalizedInteractionAnalysis["controls"][number],
  action: FinalizedInteractionAnalysis["controls"][number]["actions"][number]
): string {
  return `${control.control.semanticKey}\u0000${action.semanticKey}`;
}

/**
 * Returns only unambiguous link-to-source Action matches. This is a second
 * structural join for UTG producers that do not expose a view id: the frozen
 * UTG call-site line must fall inside exactly one same-Area source Action that
 * also contains an unresolved navigation Effect of the required kind.
 */
function exactSourceActionBindings(
  interactions: FinalizedInteractionAnalysis,
  topology: ImportedUtgTopology,
  nodeById: ReadonlyMap<string, ImportedUtgNode>
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (const link of topology.links) {
    if (link.transitionClass !== "user") continue;
    const source = utgTriggerSourceLocation(link);
    if (!source) continue;
    const expectedKind = isSurface(nodeById.get(link.targetAreaRef))
      ? "show-surface" as const
      : "navigate-area" as const;
    const candidates = interactions.controls.flatMap((control) =>
      control.areaRef !== link.sourceAreaRef
        ? []
        : control.actions.flatMap((action) =>
          compatibleActivationTrigger(action.trigger, actionForLink(link)) &&
            actionCoversTriggerSource(action, source) &&
            action.effects.some((effect) =>
              effectCanCorroborateUtgLink(effect, expectedKind, link)
            )
            ? [sourceBindingKey(control, action)]
            : []
        )
    );
    if (candidates.length === 1) {
      result.set(link.id, candidates[0] as string);
    }
  }
  return result;
}

function canonicalControlHint(
  link: ImportedUtgLink,
  topology: ImportedUtgTopology
): string | undefined {
  for (const path of topology.canonicalPaths) {
    const step = path.steps.find((candidate) => candidate.linkRefs.includes(link.id));
    if (!step) continue;
    const values = step.labelSource?.trim().toLocaleLowerCase("en-US") === "code-name"
      ? [step.nlHint, step.labelAlt]
      : [step.nlHint, step.label, step.labelAlt];
    for (const value of values) {
      if (value?.trim()) return value.trim();
    }
  }
  for (const key of ["nl_hint", "nlHint"] as const) {
    const value = link.args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function isViewListenerBinding(bindingApi: string): boolean {
  return /^setOn[A-Za-z0-9_]*Listener$/u.test(bindingApi);
}

/**
 * Some upstream UTG producers expose an exact Android control id even when
 * source analysis cannot resolve the destination class expression. A unique
 * same-Area id match is a deterministic join: bind that source Action to the
 * frozen link so assembly does not also synthesize a topology-only Control.
 * Labels are deliberately excluded from this relation.
 */
export function bindExactUtgTriggerControls(
  interactions: FinalizedInteractionAnalysis,
  topology: ImportedUtgTopology
): FinalizedInteractionAnalysis {
  const nodeById = new Map(topology.nodes.map((node) => [node.id, node]));
  const sourceActionByLink = exactSourceActionBindings(
    interactions,
    topology,
    nodeById
  );
  return {
    ...interactions,
    controls: interactions.controls.map((controlPatch) => {
      const identifiers = controlIdentifiers(controlPatch.control);
      const actions = controlPatch.actions.map((action) => {
        let effects: readonly InteractionEffectDraft[] = action.effects;
        for (const expectedKind of ["navigate-area", "show-surface"] as const) {
          const matchingLinks = topology.links.filter((link) => {
            if (
              link.transitionClass !== "user" ||
              link.sourceAreaRef !== controlPatch.areaRef
            ) return false;
            const exactSourceAction = sourceActionByLink.get(link.id) ===
              sourceBindingKey(controlPatch, action);
            const exactControlId = action.trigger === actionForLink(link) &&
              [...linkControlIdentifiers(link)].some((identifier) =>
                identifiers.has(identifier)
              );
            return (exactSourceAction || exactControlId) &&
            !effects.some((effect) => effect.utgEdgeRef === link.id) &&
            (isSurface(nodeById.get(link.targetAreaRef))
              ? "show-surface"
              : "navigate-area") === expectedKind;
          });
          if (matchingLinks.length === 0) continue;
          const resolvedLinkIds = new Set<string>();
          const linksByResolvedEffect = new Map<
            InteractionEffectDraft,
            ImportedUtgLink[]
          >();
          for (const link of matchingLinks) {
            const candidates = effects.filter((effect) =>
              effect.kind === expectedKind && effect.utgEdgeRef === undefined &&
              effect.target?.kind === "area" &&
              effect.target.areaRef === link.targetAreaRef
            );
            if (candidates.length !== 1) continue;
            const selected = candidates[0] as InteractionEffectDraft;
            const links = linksByResolvedEffect.get(selected) ?? [];
            links.push(link);
            linksByResolvedEffect.set(selected, links);
            resolvedLinkIds.add(link.id);
          }
          if (linksByResolvedEffect.size > 0) {
            effects = effects.flatMap((effect) => {
              const links = linksByResolvedEffect.get(effect);
              return links
                ? bindInteractionEffectToUtgLinks(effect, links, effect.evidence)
                : [effect];
            });
          }
          const remainingLinks = matchingLinks.filter((link) =>
            !resolvedLinkIds.has(link.id)
          );
          if (remainingLinks.length === 0) continue;
          const unresolvedCandidates = effects.filter((effect) =>
            effect.kind === expectedKind && hasNoResolvedInteractionTarget(effect) &&
            effect.utgEdgeRef === undefined
          );
          if (unresolvedCandidates.length !== 1) continue;
          const selected = unresolvedCandidates[0] as InteractionEffectDraft;
          const redundant = new Set(effects.flatMap((effect) =>
            effect !== selected && hasNoResolvedInteractionTarget(effect) &&
              effect.utgEdgeRef === undefined &&
              (effect.kind === "navigate-area" || effect.kind === "show-surface") &&
              sameEvidenceRange(effect, selected)
              ? [effect.semanticKey]
              : []
          ));
          const redundantEvidence = effects
            .filter((effect) => redundant.has(effect.semanticKey))
            .flatMap((effect) => effect.evidence);
          const selectedEvidence = nonEmptySourceLocations([
            ...selected.evidence,
            ...redundantEvidence
          ]);
          effects = effects.flatMap((effect) => {
            if (redundant.has(effect.semanticKey)) return [];
            if (effect !== selected) return [effect];
            return bindInteractionEffectToUtgLinks(
              effect,
              remainingLinks,
              selectedEvidence
            );
          });
        }
        return {
          ...action,
          effects: effects as typeof action.effects
        };
      });
      const sourceBoundLinks = topology.links.filter((link) =>
        controlPatch.actions.some((action) =>
          sourceActionByLink.get(link.id) === sourceBindingKey(controlPatch, action)
        )
      );
      const sourceHints = unique(sourceBoundLinks.flatMap((link) => {
        const hint = canonicalControlHint(link, topology);
        return hint ? [hint] : [];
      }));
      const sourceHint = sourceHints.length === 1 ? sourceHints[0] : undefined;
      const removeCallbackLiteral = sourceHint !== undefined &&
        controlPatch.control.resourceId === undefined &&
        controlPatch.actions.every((action) => isViewListenerBinding(action.bindingApi));
      const control = sourceHint
        ? {
          ...controlPatch.control,
          ...(removeCallbackLiteral ? { visibleText: undefined } : {}),
          associatedLabel: sourceHint
        }
        : controlPatch.control;
      return {
        ...controlPatch,
        control,
        actions: [actions[0] as typeof actions[number], ...actions.slice(1)]
      };
    })
  };
}

function actionForLink(link: ImportedUtgLink): RawFactDataByKind["interaction-binding"]["trigger"] {
  const values = [link.args.action, link.args.gesture, link.trigger.split("@", 1)[0]];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const value = raw.toLocaleLowerCase("en-US").replaceAll("_", "-");
    if (value === "double-tap" || value === "double-click") return "click";
    if (value === "tap" || value === "onclick" || value === "click") return "click";
    if (value === "longpress" || value === "long-click") return "long-press";
    if (
      value === "long-press" || value === "select" || value === "toggle" ||
      value === "text-input" || value === "text-submit" || value === "back" ||
      value === "swipe" || value === "drag"
    ) return value;
  }
  return "click";
}

function controlName(link: ImportedUtgLink, topology: ImportedUtgTopology): string {
  for (const path of topology.canonicalPaths) {
    const step = path.steps.find((candidate) => candidate.linkRefs.includes(link.id));
    // `code-name` is an upstream locator such as a widget or symbol name. It
    // is useful evidence, but it is not proof of text visible to the user.
    const pathLabels = step?.labelSource?.trim().toLocaleLowerCase("en-US") === "code-name"
      ? [step.labelAlt, step.nlHint]
      : [step?.label, step?.labelAlt, step?.nlHint];
    for (const value of pathLabels) {
      if (value?.trim()) return value.trim();
    }
  }
  const widgetCodeName = Object.entries(link.args).some(([key, value]) =>
    key.toLocaleLowerCase("en-US").replaceAll("_", "").replaceAll("-", "") ===
      "labelkey" &&
    typeof value === "string" && /^\s*widget:/iu.test(value)
  );
  const argumentKeys = widgetCodeName
    ? ["label_alt", "labelAlt", "nl_hint", "nlHint", "text", "title"] as const
    : [
      "label",
      "label_base",
      "label_en",
      "label_alt",
      "labelAlt",
      "nl_hint",
      "nlHint",
      "text",
      "title"
    ] as const;
  for (const key of argumentKeys) {
    const value = link.args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const trigger = link.trigger.split("@", 1)[0]?.trim();
  if (trigger) return trigger;
  return `${link.mechanism}: ${link.targetAreaRef}`;
}

function isSurface(node: ImportedUtgNode | undefined): boolean {
  return node !== undefined && /dialog|sheet|menu|popup|drawer|overlay/iu.test(node.kind);
}

function addGuardFact(
  builder: SourceFactsBuilder,
  link: ImportedUtgLink,
  callbackFactRef: string,
  linkIndex: number
): string | undefined {
  if (!link.guard) return undefined;
  return builder.addFact("condition", {
    identity: [
      { kind: "component", value: link.sourceAreaRef },
      { kind: "semantic-key", value: `utg-guard:${link.id}` }
    ],
    confidence: link.confidence < 0.7 ? "medium" : "high",
    support: [{
      location: utgEvidence(linkIndex, `link:${link.id}:guard`),
      role: "frozen UTG transition guard"
    }],
    data: {
      ownerKey: callbackFactRef,
      expressionAnchor: link.guard.text,
      plainLanguage: link.guard.text,
      valueKind: /config|variant/iu.test(link.guard.kind)
        ? "configuration"
        : "runtime",
      pathRequirement: "runtime-availability"
    },
    relatedFactRefs: [callbackFactRef]
  });
}

function addTopologySeed(
  builder: SourceFactsBuilder,
  link: ImportedUtgLink,
  linkIndex: number,
  topology: ImportedUtgTopology,
  facts: UtgFactIndex
): TopologySeed {
  const ownerRef = resolveRef(facts.componentFactByArea, link.sourceAreaRef);
  const targetRef = resolveRef(facts.componentFactByArea, link.targetAreaRef);
  const location = utgEvidence(linkIndex, `link:${link.id}`);
  const uiRef = builder.addFact("ui-element", {
    identity: [
      { kind: "component", value: link.sourceAreaRef },
      { kind: "control", value: `utg:${link.id}` }
    ],
    confidence: link.confidence < 0.7 ? "medium" : "high",
    support: [{ location, role: "frozen UTG transition control" }],
    data: {
      ownerKey: ownerRef,
      elementType: link.transitionClass === "user" ? "utg-control" : "utg-transition",
      actionable: true,
      associatedLabel: controlName(link, topology),
      dynamicIdentity: link.id
    },
    relatedFactRefs: [ownerRef]
  });
  const callbackRef = builder.addFact("callback", {
    identity: [
      { kind: "component", value: link.sourceAreaRef },
      { kind: "callback", value: `utg:${link.id}` }
    ],
    confidence: link.confidence < 0.7 ? "medium" : "high",
    support: [{ location, role: "frozen UTG transition callback" }],
    data: {
      ownerKey: ownerRef,
      callableSymbol: `utg:${link.mechanism}:${link.id}`,
      callbackKind: "function"
    },
    relatedFactRefs: [ownerRef]
  });
  const bindingRef = builder.addFact("interaction-binding", {
    identity: [
      { kind: "control", value: `utg:${link.id}` },
      { kind: "callback", value: `utg:${link.id}` }
    ],
    confidence: link.confidence < 0.7 ? "medium" : "high",
    support: [{ location, role: "frozen UTG transition binding" }],
    data: {
      elementKey: uiRef,
      callbackKey: callbackRef,
      trigger: actionForLink(link),
      bindingApi: `utg:${link.mechanism}`
    },
    relatedFactRefs: [uiRef, callbackRef]
  });
  const guardRef = addGuardFact(builder, link, callbackRef, linkIndex);
  const targetNode = topology.nodes.find((node) => node.id === link.targetAreaRef);
  const effectRef = builder.addFact("behavior-effect", {
    identity: [
      { kind: "callback", value: `utg:${link.id}` },
      { kind: "semantic-key", value: `transition:${link.id}` }
    ],
    confidence: link.confidence < 0.7 ? "medium" : "high",
    support: [{ location, role: "frozen UTG transition effect" }],
    data: {
      callbackKey: callbackRef,
      effectKind: isSurface(targetNode) ? "show-surface" : "navigate-area",
      targetKey: targetRef,
      transitionMode: link.transitionClass === "user" ? "user" : "startup-auto",
      conditionKeys: guardRef ? [guardRef] : []
    },
    relatedFactRefs: [callbackRef, targetRef, ...(guardRef ? [guardRef] : [])]
  });
  builder.addFact("navigation-target", {
    identity: [
      { kind: "semantic-key", value: `transition:${link.id}` },
      { kind: "component", value: link.targetAreaRef }
    ],
    confidence: link.confidence < 0.7 ? "medium" : "high",
    support: [{ location, role: "frozen UTG transition target" }],
    data: {
      effectKey: effectRef,
      targetKind: "component",
      targetKey: targetRef
    },
    relatedFactRefs: [effectRef, targetRef]
  });
  void bindingRef;
  return { link, callbackFactRef: callbackRef, effectFactRef: effectRef };
}

function addCoveredLinkGuards(
  builder: SourceFactsBuilder,
  topology: ImportedUtgTopology,
  effectsByLink: ReadonlyMap<string, readonly SourceInteractionEffect[]>
): void {
  topology.links.forEach((link, index) => {
    const covered = effectsByLink.get(link.id) ?? [];
    if (covered.length === 0 || !link.guard) return;
    const guardRef = addGuardFact(
      builder,
      link,
      covered[0].callbackFactRef,
      index
    );
    if (!guardRef) return;
    for (const item of covered) {
      const fact = builder.fact(item.effectFactRef);
      if (fact?.kind !== "behavior-effect") {
        throw new Error(`Missing source behavior effect ${item.effectFactRef}`);
      }
      builder.mergeFactData("behavior-effect", item.effectFactRef, {
        conditionKeys: unique([...(fact.data.conditionKeys ?? []), guardRef])
      });
    }
  });
}

function navigationEvidence(link: ImportedUtgLink): NavigationEvidence {
  return {
    source: "utg",
    utgEdgeId: link.id,
    mechanism: link.mechanism,
    trigger: link.trigger,
    ...(link.guard ? { guard: link.guard } : {}),
    confidence: link.confidence
  };
}

function upstreamNonGestureAction(
  topology: ImportedUtgTopology,
  link: ImportedUtgLink
): string | undefined {
  for (const path of topology.canonicalPaths) {
    const step = path.steps.find((candidate) =>
      candidate.linkRefs.includes(link.id) && candidate.nonGesture === true
    );
    if (step) return step.action;
  }
  return link.transitionClass === "user"
    ? undefined
    : typeof link.args.action === "string"
      ? link.args.action
      : undefined;
}

function semanticLimitations(
  caseId: string,
  interactions: FinalizedInteractionAnalysis,
  pathGapAreaRefs: readonly string[]
): SemanticLimitation[] {
  const result: SemanticLimitation[] = [];
  const add = (
    code: string,
    message: string,
    critical: boolean,
    candidateRefs: readonly string[]
  ) => result.push({
    id: stableId(caseId, "limitation", code, candidateRefs.join("|") || code),
    code,
    message,
    critical,
    candidateRefs: unique(candidateRefs),
    supportRefs: []
  });
  if (interactions.failedShardIds.length > 0) {
    add(
      "INTERACTION_SHARD_FAILED",
      `${interactions.failedShardIds.length} interaction shard(s) failed; successful shards were retained.`,
      false,
      interactions.failedShardIds
    );
  }
  if (interactions.unresolved.length > 0) {
    add(
      "INTERACTION_CANDIDATE_UNRESOLVED",
      `${interactions.unresolved.length} interaction candidate(s) remain unresolved.`,
      false,
      interactions.unresolved.map((item) => item.candidateKey)
    );
  }
  if (interactions.incompleteAreaRefs.length > 0) {
    add(
      "INTERACTION_AREA_INCOMPLETE",
      `${interactions.incompleteAreaRefs.length} frozen UTG Area(s) have incomplete interaction coverage.`,
      false,
      interactions.incompleteAreaRefs
    );
  }
  const unknownEffects = interactions.controls.flatMap((control) =>
    control.actions.flatMap((action) =>
      action.effects.flatMap((effect) => effect.kind === "unknown"
        ? [{ effect, candidateRefs: action.candidateRefs }]
        : [])
    )
  );
  if (unknownEffects.length > 0) {
    add(
      "INTERACTION_EFFECT_UNRESOLVED",
      `${unknownEffects.length} retained interaction effect(s) have an unknown semantic result.`,
      false,
      unknownEffects.flatMap((item) => item.candidateRefs)
    );
  }
  if (interactions.utgNavConflicts > 0) {
    add(
      "UTG_NAV_CONFLICT",
      `${interactions.utgNavConflicts} source-backed navigation interaction(s) have no matching frozen UTG link; their existing-Area target is retained as a semantic Edge, while canonical breadcrumbs remain unchanged.`,
      false,
      interactions.diagnostics.flatMap((item) =>
        item.code === "UTG_NAV_CONFLICT" && item.candidateKey ? [item.candidateKey] : []
      )
    );
  }
  if (pathGapAreaRefs.length > 0) {
    add(
      "UTG_BREADCRUMB_UNAVAILABLE",
      `${pathGapAreaRefs.length} UTG Area(s) have no compilable upstream breadcrumb.`,
      false,
      pathGapAreaRefs
    );
  }
  return result.sort(compareId);
}

function exactAreaMapping(
  base: AreaGraphView,
  topology: ImportedUtgTopology,
  facts: UtgFactIndex
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (const node of topology.nodes) {
    const componentRef = resolveRef(facts.componentFactByArea, node.id);
    const matches = base.areas.filter((area) => area.sourceFactRefs.includes(componentRef));
    if (matches.length !== 1) {
      throw new Error(
        `Frozen UTG node ${node.id} maps to ${matches.length} Areas instead of exactly one`
      );
    }
    result.set(node.id, matches[0].id);
  }
  if (new Set(result.values()).size !== topology.nodes.length ||
      base.areas.length !== topology.nodes.length) {
    throw new Error(
      `UTG Area conservation failed: nodes=${topology.nodes.length}, areas=${base.areas.length}`
    );
  }
  return result;
}

function effectForFact(graph: AreaGraphView, factRef: string): Effect {
  const matches = graph.effects.filter((effect) => effect.sourceFactRefs.includes(factRef));
  if (matches.length !== 1) {
    throw new Error(`Source effect ${factRef} maps to ${matches.length} graph Effects`);
  }
  return matches[0];
}

function synthesizedEdge(
  caseId: string,
  link: ImportedUtgLink,
  effect: Effect,
  graph: AreaGraphView,
  areaRefByUtg: ReadonlyMap<string, string>
): Edge {
  const action = graph.actions.find((item) => item.id === effect.actionRef);
  const control = action
    ? graph.controls.find((item) => item.id === action.controlRef)
    : undefined;
  if (!action || !control) {
    throw new Error(`Cannot materialize UTG link ${link.id}: missing action/control`);
  }
  const sourceAreaRef = resolveRef(areaRefByUtg, link.sourceAreaRef);
  const targetAreaRef = resolveRef(areaRefByUtg, link.targetAreaRef);
  if (control.areaRef !== sourceAreaRef) {
    throw new Error(`UTG link ${link.id} source does not match its semantic Control`);
  }
  return {
    id: stableId(caseId, "edge", "utg", `${link.id}:${action.id}`),
    sourceAreaRef,
    controlRef: control.id,
    actionRef: action.id,
    target: { kind: "area", ref: targetAreaRef },
    conditions: unique(effect.conditionAlternatives?.flatMap((item) => item.conditionRefs) ?? []),
    preconditions: action.preconditionRefs,
    sourceFactRefs: unique(effect.sourceFactRefs),
    navigationEvidence: [navigationEvidence(link)]
  };
}

function entryPoints(
  caseId: string,
  topology: ImportedUtgTopology,
  areaRefByUtg: ReadonlyMap<string, string>,
  facts: UtgFactIndex,
  source: SourceFactsArtifact
): readonly EntryPoint[] {
  return topology.entryRootAreaRefs.map((root): EntryPoint => {
    const componentRef = resolveRef(facts.componentFactByArea, root);
    const entryFact = source.facts.find((fact) =>
      fact.kind === "entry-point" && fact.data.componentKey === componentRef
    );
    if (!entryFact) throw new Error(`Missing entry SourceFact for ${root}`);
    return {
      id: stableId(caseId, "entry", "utg", root),
      kind: "launcher",
      category: root === topology.rootAreaRef ? "normal" : "alternate",
      rootAreaRefs: [resolveRef(areaRefByUtg, root)],
      conditions: [],
      preconditions: [],
      startupRole: "default",
      sourceFactRefs: [entryFact.id]
    };
  }).sort(compareId);
}

interface CompiledPaths {
  readonly paths: readonly AreaPath[];
  readonly canonicalPathByArea: ReadonlyMap<string, string>;
  readonly unresolved: readonly UnresolvedItem[];
  readonly gapAreaRefs: readonly string[];
}

function compilePaths(
  caseId: string,
  topology: ImportedUtgTopology,
  areaRefByUtg: ReadonlyMap<string, string>,
  entryByUtg: ReadonlyMap<string, string>,
  edgeByUtgLink: ReadonlyMap<string, Edge>
): CompiledPaths {
  const paths: AreaPath[] = [];
  const canonicalPathByArea = new Map<string, string>();
  const unresolved: UnresolvedItem[] = [];
  const gapAreaRefs = new Set<string>();
  const importedByTarget = new Map(
    topology.canonicalPaths.map((path) => [path.targetAreaRef, path])
  );
  const unreachable = new Set(topology.unreachableAreaRefs);

  const markGap = (node: ImportedUtgNode, reason: string): void => {
    const areaRef = resolveRef(areaRefByUtg, node.id);
    const id = stableId(caseId, "unresolved", "utg-path", node.id);
    unresolved.push({
      id,
      ownerRef: areaRef,
      fieldPath: "canonicalPathRef",
      reasonCode: node.status === "dynamic-only"
        ? "UTG_DYNAMIC_BREADCRUMB_UNAVAILABLE"
        : "UTG_BREADCRUMB_UNAVAILABLE",
      message: reason,
      evidenceRefs: [],
      candidates: [],
      impact: ["area-path"]
    });
    gapAreaRefs.add(node.id);
  };

  for (const node of topology.nodes) {
    const targetAreaRef = resolveRef(areaRefByUtg, node.id);
    if (unreachable.has(node.id)) {
      const id = stableId(caseId, "path", "utg-unreachable", node.id);
      paths.push({
        id,
        kind: "unreachable",
        reachability: "unreachable",
        targetAreaRef,
        preconditions: [],
        steps: [],
        selectionReasons: ["classified unreachable by upstream UTG click_paths.json"],
        unresolvedRefs: []
      });
      canonicalPathByArea.set(targetAreaRef, id);
      continue;
    }
    const imported = importedByTarget.get(node.id);
    if (!imported) {
      markGap(
        node,
        node.status === "dynamic-only"
          ? "The reconciled dynamic-only UTG Area has no static breadcrumb."
          : "The upstream UTG did not provide a canonical breadcrumb for this Area."
      );
      continue;
    }
    const launch = imported.steps[0];
    const root = imported.entryRootAreaRef ?? launch?.targetAreaRef ?? topology.rootAreaRef;
    const rootEntryRef = entryByUtg.get(root);
    if (!rootEntryRef) {
      markGap(node, `The upstream path uses unknown entry root ${root}.`);
      continue;
    }
    const selected: Edge[] = [];
    let failedReason: string | undefined;
    for (const [index, step] of imported.steps.entries()) {
      if (index === 0 && step.action === "launch") continue;
      const compatible = step.linkRefs.flatMap((ref) => {
        const edge = edgeByUtgLink.get(ref);
        return edge ? [{ ref, edge }] : [];
      }).sort((left, right) => left.ref.localeCompare(right.ref, "en"));
      const chosen = compatible[0];
      if (!chosen) {
        failedReason =
          `The upstream breadcrumb step ${index} (${step.sourceAreaRef ?? "?"} -> ${step.targetAreaRef}) has no frozen UTG Edge.`;
        break;
      }
      selected.push(chosen.edge);
    }
    if (failedReason) {
      markGap(node, failedReason);
      continue;
    }
    const preconditions = unique(selected.flatMap((edge) => [
      ...edge.conditions,
      ...edge.preconditions
    ]));
    const id = stableId(
      caseId,
      "path",
      "utg-canonical",
      `${node.id}:${selected.map((edge) => edge.id).join("|")}`
    );
    const containsNonGesture = imported.steps.some((step) => step.nonGesture === true);
    paths.push({
      id,
      kind: "canonical",
      reachability: preconditions.length > 0 ? "conditional" : "unconditional",
      targetAreaRef,
      rootEntryRef,
      preconditions,
      steps: selected.map((edge) => {
        if ("status" in edge.target || edge.target.kind !== "area") {
          throw new Error(`Canonical UTG Edge ${edge.id} is not an internal Area transition`);
        }
        return {
          edgeRef: edge.id,
          sourceAreaRef: edge.sourceAreaRef,
          controlRef: edge.controlRef,
          actionRef: edge.actionRef,
          targetAreaRef: edge.target.ref
        };
      }),
      selectionReasons: unique([
        "copied from upstream UTG click_paths.json",
        imported.pathText,
        ...(containsNonGesture ? ["contains an upstream non-gesture transition"] : [])
      ]),
      unresolvedRefs: []
    });
    canonicalPathByArea.set(targetAreaRef, id);
  }
  return {
    paths: paths.sort(compareId),
    canonicalPathByArea,
    unresolved: unresolved.sort(compareId),
    gapAreaRefs: [...gapAreaRefs].sort()
  };
}

function filterTopologyOnlyFeatures(
  req: ReqModelArtifact,
  graph: AreaGraphView
): ReqModelArtifact {
  const effectById = new Map(graph.effects.map((effect) => [effect.id, effect]));
  const hiddenActions = new Set(graph.actions
    .filter((action) => !isReqProjectedAction(action, effectById))
    .map((action) => action.id));
  const filterFeature = (feature: ReqFeature): ReqFeature | undefined => {
    const interactions = feature.interactions?.filter((item) =>
      !hiddenActions.has(item.actionRef)
    );
    if (!interactions || interactions.length === 0) return undefined;
    const first = interactions[0];
    return {
      ...feature,
      interactions,
      trigger: first.trigger,
      conditions: first.conditions,
      effects: first.effects,
      ...(first.target ? { target: first.target } : { target: undefined })
    };
  };
  return {
    ...req,
    areas: req.areas.map((area) => ({
      ...area,
      features: area.features.flatMap((feature) => {
        const filtered = filterFeature(feature);
        return filtered ? [filtered] : [];
      })
    }))
  };
}

function category(
  id: GapAuditCategory["id"],
  label: string,
  candidates: readonly GapAuditCandidate[],
  expectedFactKinds: GapAuditCategory["expectedFactKinds"]
): GapAuditCategory {
  const recognized = candidates.filter((item) => item.status === "recognized").length;
  const unresolved = candidates.filter((item) => item.status === "unresolved").length;
  const excludedWithReason = candidates.filter(
    (item) => item.status === "excluded-with-reason"
  ).length;
  const limited = candidates.filter((item) => item.status === "limited").length;
  return {
    id,
    label,
    assessment: unresolved > 0 ? "partially-assessed" : "assessed",
    observed: candidates.length,
    normalized: recognized,
    possibleGap: unresolved,
    unassessed: 0,
    recognized,
    unresolved,
    excludedWithReason,
    limited,
    expectedFactKinds,
    candidates
  };
}

function buildGapAudit(
  input: AssembleStageMInput,
  source: SourceFactsArtifact,
  graph: AreaGraphView,
  effects: readonly SourceInteractionEffect[],
  limitations: readonly SemanticLimitation[],
  pathGapAreaRefs: readonly string[]
): GapAuditArtifact {
  const { topology } = input.utg;
  const areaByAnchor = new Map(graph.areas.flatMap((area) =>
    (area.navigationAnchors ?? []).map((anchor) => [anchor, area] as const)
  ));
  const edgeByLink = new Map<string, Edge[]>();
  for (const edge of graph.edges) {
    for (const evidence of edge.navigationEvidence ?? []) {
      const values = edgeByLink.get(evidence.utgEdgeId) ?? [];
      values.push(edge);
      edgeByLink.set(evidence.utgEdgeId, values);
    }
  }
  const componentByArea = new Map(topology.nodes.map((node) => {
    const area = areaByAnchor.get(node.id);
    const component = area?.sourceFactRefs.find((ref) =>
      source.facts.some((fact) => fact.id === ref && fact.kind === "component")
    );
    return [node.id, component] as const;
  }));
  const areaCandidates: GapAuditCandidate[] = topology.nodes.map((node) => ({
    id: `utg-area:${node.id}`,
    category: "utg-areas",
    source: "utg",
    semanticKey: node.id,
    rawRecordRef: node.id,
    expectedFactKinds: ["component"],
    normalizedFactRefs: unique([
      ...(componentByArea.get(node.id) ? [componentByArea.get(node.id) as string] : []),
      ...(areaByAnchor.get(node.id) ? [areaByAnchor.get(node.id)!.id] : [])
    ]),
    status: "recognized",
    critical: true,
    outcome: "normalized"
  }));
  const linkCandidates: GapAuditCandidate[] = topology.links.map((link) => ({
    id: `utg-link:${link.id}`,
    category: "utg-links",
    source: "utg",
    semanticKey: link.id,
    rawRecordRef: link.id,
    expectedFactKinds: ["behavior-effect", "navigation-target"],
    normalizedFactRefs: unique((edgeByLink.get(link.id) ?? []).flatMap((edge) => [
      edge.id,
      ...edge.sourceFactRefs
    ])),
    status: "recognized",
    critical: true,
    outcome: "normalized"
  }));

  const retainedCandidateRefs = unique(input.interactions.controls.flatMap((control) =>
    control.actions.flatMap((action) => action.candidateRefs)
  ));
  const unresolvedByKey = new Map(
    input.interactions.unresolved.map((item) => [item.candidateKey, item])
  );
  const discoveryRefs = retainedCandidateRefs.filter((ref) =>
    ref.startsWith("agent-discovery:")
  );
  const originalRetained = retainedCandidateRefs.filter((ref) =>
    !ref.startsWith("agent-discovery:")
  );
  const interactionCandidates: GapAuditCandidate[] = [
    ...originalRetained.map((ref): GapAuditCandidate => ({
      id: `interaction:${ref}`,
      category: "interaction-candidates",
      source: "tree-sitter",
      semanticKey: ref,
      expectedFactKinds: ["ui-element", "callback", "interaction-binding", "behavior-effect"],
      normalizedFactRefs: unique(effects.flatMap((item) =>
        item.effectFactRef.includes(ref) ? [item.effectFactRef] : []
      )),
      status: "recognized",
      critical: true,
      outcome: "normalized"
    })),
    ...input.interactions.unresolved
      .filter((item) => !originalRetained.includes(item.candidateKey))
      .map((item): GapAuditCandidate => ({
        id: `interaction:${item.candidateKey}`,
        category: "interaction-candidates",
        source: "agent",
        semanticKey: item.candidateKey,
        expectedFactKinds: ["ui-element", "callback", "interaction-binding", "behavior-effect"],
        normalizedFactRefs: [],
        status: "unresolved",
        critical: true,
        reason: item.message,
        outcome: "possible-gap"
      }))
  ];
  const originalCount = interactionCandidates.length;
  const missingOriginal = Math.max(
    0,
    input.interactions.conservation.candidateTotal - originalCount
  );
  for (let index = 0; index < missingOriginal; index += 1) {
    const excluded = index < input.interactions.conservation.excluded;
    interactionCandidates.push({
      id: `interaction:conservation-slot:${index + 1}`,
      category: "interaction-candidates",
      source: "agent",
      semanticKey: `conservation-slot:${index + 1}`,
      expectedFactKinds: ["ui-element", "callback", "interaction-binding", "behavior-effect"],
      normalizedFactRefs: [],
      status: excluded ? "excluded-with-reason" : "limited",
      critical: !excluded,
      reason: excluded
        ? "Agent deliberately excluded the candidate; the finalizer retains only the conservation count."
        : "The finalizer retains this disposition in aggregate conservation counts.",
      outcome: "normalized"
    });
  }
  for (const ref of discoveryRefs) {
    interactionCandidates.push({
      id: `interaction:${ref}`,
      category: "interaction-candidates",
      source: "agent",
      semanticKey: ref,
      expectedFactKinds: ["ui-element", "callback", "interaction-binding", "behavior-effect"],
      normalizedFactRefs: [],
      status: "recognized",
      critical: true,
      outcome: "normalized"
    });
  }
  void unresolvedByKey;
  const incomplete = new Set(input.interactions.incompleteAreaRefs);
  const pathGaps = new Set(pathGapAreaRefs);
  const coverageCandidates: GapAuditCandidate[] = topology.nodes.map((node) => {
    const interactionIncomplete = incomplete.has(node.id);
    const pathLimited = pathGaps.has(node.id);
    return {
      id: `interaction-area:${node.id}`,
      category: "interaction-area-coverage",
      source: "agent",
      semanticKey: node.id,
      expectedFactKinds: ["ui-element", "interaction-binding", "behavior-effect"],
      normalizedFactRefs: areaByAnchor.get(node.id)?.controlRefs ?? [],
      status: interactionIncomplete ? "unresolved" : pathLimited ? "limited" : "recognized",
      critical: interactionIncomplete,
      ...(interactionIncomplete
        ? { reason: "Agent interaction coverage is incomplete for this frozen UTG Area." }
        : pathLimited
          ? { reason: "Interaction coverage completed, but the upstream UTG breadcrumb is unavailable." }
          : {}),
      outcome: interactionIncomplete ? "possible-gap" : "normalized"
    } satisfies GapAuditCandidate;
  });
  const categories = [
    category("utg-areas", "Frozen UTG Areas", areaCandidates, ["component"]),
    category("utg-links", "Frozen UTG links", linkCandidates, ["behavior-effect", "navigation-target"]),
    category(
      "interaction-candidates",
      "Tree-sitter/HomeGraph/Agent interaction candidates",
      interactionCandidates,
      ["ui-element", "callback", "interaction-binding", "behavior-effect"]
    ),
    category(
      "interaction-area-coverage",
      "Per-Area interaction coverage",
      coverageCandidates,
      ["ui-element", "interaction-binding", "behavior-effect"]
    )
  ];
  const summary = categories.reduce((sum, item) => ({
    observed: sum.observed + item.observed,
    normalized: sum.normalized + item.normalized,
    possibleGap: sum.possibleGap + item.possibleGap,
    unassessed: sum.unassessed + item.unassessed,
    recognized: sum.recognized + item.recognized,
    unresolved: sum.unresolved + item.unresolved,
    excludedWithReason: sum.excludedWithReason + item.excludedWithReason,
    limited: sum.limited + item.limited
  }), {
    observed: 0,
    normalized: 0,
    possibleGap: 0,
    unassessed: 0,
    recognized: 0,
    unresolved: 0,
    excludedWithReason: 0,
    limited: 0
  });
  const semanticCompleteness = limitations.length > 0
    ? "incomplete-known" as const
    : "complete" as const;
  return {
    contractVersion: GAP_AUDIT_CONTRACT_VERSION,
    artifactKind: "gap-audit",
    runId: input.runId ?? input.interactions.inputFingerprint,
    caseId: input.caseId,
    target: input.analysisContext,
    sourceAvailability: {
      sourceFacts: true,
      utg: true,
      treeSitter: input.sourceAvailability?.treeSitter ?? true,
      homeGraph: input.sourceAvailability?.homeGraph ?? true,
      agentShards: true
    },
    categories,
    summary,
    semanticCompleteness,
    semanticLimitations: limitations,
    limitations: limitations.map((item) => `${item.code}: ${item.message}`)
  };
}

/**
 * Deterministically combines the frozen upstream UTG with finalized source
 * interactions. It never discovers an Area. A source-proven transition may
 * add an internal semantic Edge to an existing Area even when frozen UTG has
 * no matching link; canonical paths remain compiled from UTG topology only.
 */
export function assembleStageM(input: AssembleStageMInput): AssembledStageMArtifacts {
  if (input.caseId !== input.interactions.caseId) {
    throw new Error("StageM inputs use different case IDs");
  }
  const { topology } = input.utg;
  const builder = new SourceFactsBuilder(input.caseId, input.analysisContext);
  const utgFacts = addUtgNodeFacts(
    builder,
    topology,
    input.analysisContext.applicationModule
  );
  addEntryFacts(builder, topology, utgFacts);
  const boundInteractions = bindExactUtgTriggerControls(
    input.interactions,
    topology
  );
  const sourceEffects = applyInteractionPlan(
    builder,
    boundInteractions,
    utgFacts.componentKeyByArea,
    utgFacts.componentFactByArea
  );
  const sourceEffectsByLink = new Map<string, SourceInteractionEffect[]>();
  for (const item of sourceEffects) {
    const edgeRef = item.effect.utgEdgeRef;
    if (!edgeRef) continue;
    if (!topology.links.some((link) => link.id === edgeRef)) {
      throw new Error(`Finalized interaction references unknown UTG link ${edgeRef}`);
    }
    const values = sourceEffectsByLink.get(edgeRef) ?? [];
    values.push(item);
    sourceEffectsByLink.set(edgeRef, values);
  }
  addCoveredLinkGuards(builder, topology, sourceEffectsByLink);
  const topologySeeds = topology.links.flatMap((link, index) =>
    sourceEffectsByLink.has(link.id)
      ? []
      : [addTopologySeed(builder, link, index, topology, utgFacts)]
  );

  const preliminarySource = builder.finish();
  const baseGraph = buildAreaGraph(preliminarySource);
  const areaRefByUtg = exactAreaMapping(baseGraph, topology, utgFacts);
  const nodeById = new Map(topology.nodes.map((node) => [node.id, node]));
  const linkById = new Map(topology.links.map((link) => [link.id, link]));
  const edgeList = [...baseGraph.edges];
  const edgeByUtgLink = new Map<string, Edge>();
  const effectFactRefsByLink = new Map<string, string[]>(
    topologySeeds.map((seed) => [seed.link.id, [seed.effectFactRef]])
  );
  for (const [linkRef, effects] of sourceEffectsByLink) {
    effectFactRefsByLink.set(linkRef, effects.map((item) => item.effectFactRef));
  }

  for (const link of topology.links) {
    const factRefs = effectFactRefsByLink.get(link.id) ?? [];
    if (factRefs.length === 0) {
      throw new Error(`UTG link ${link.id} has neither source coverage nor topology seed`);
    }
    const candidates: Edge[] = [];
    for (const factRef of factRefs) {
      const effect = effectForFact(baseGraph, factRef);
      if (link.transitionClass !== "user") {
        const effectIndex = baseGraph.effects.findIndex((item) => item.id === effect.id);
        if (effectIndex >= 0) {
          (baseGraph.effects as Effect[])[effectIndex] = {
            ...effect,
            transitionMode: "startup-auto"
          };
        }
      }
      const nonGestureAction = upstreamNonGestureAction(topology, link);
      if (nonGestureAction) {
        const actionIndex = baseGraph.actions.findIndex((item) =>
          item.id === effect.actionRef
        );
        const action = baseGraph.actions[actionIndex];
        if (action) {
          (baseGraph.actions as Action[])[actionIndex] = {
            ...action,
            trigger: nonGestureAction
          };
        }
      }
      const existing = edgeList.filter((edge) =>
        edge.sourceFactRefs.includes(factRef) &&
        edge.sourceAreaRef === resolveRef(areaRefByUtg, link.sourceAreaRef) &&
        !("status" in edge.target) && edge.target.kind === "area" &&
        edge.target.ref === resolveRef(areaRefByUtg, link.targetAreaRef)
      );
      if (existing.length === 0) {
        const created = synthesizedEdge(
          input.caseId,
          link,
          effect,
          baseGraph,
          areaRefByUtg
        );
        edgeList.push(created);
        candidates.push(created);
      } else {
        for (const edge of existing) {
          const index = edgeList.findIndex((item) => item.id === edge.id);
          const updated: Edge = {
            ...edge,
            navigationEvidence: [
              ...(edge.navigationEvidence ?? []),
              navigationEvidence(link)
            ]
          };
          edgeList[index] = updated;
          candidates.push(updated);
        }
      }
    }
    const selected = [...candidates].sort(compareId)[0];
    if (!selected) throw new Error(`UTG link ${link.id} did not produce an Edge`);
    edgeByUtgLink.set(link.id, selected);
  }

  const conflictEffectRefs = new Set(sourceEffects.flatMap((item) =>
    item.effect.target?.kind === "unresolved" &&
      item.effect.target.reasonCode === "UTG_NAV_CONFLICT"
      ? [item.effectFactRef]
      : []
  ));
  const retainedEdges = edgeList.filter((edge) => {
    if (edge.sourceFactRefs.some((ref) => conflictEffectRefs.has(ref))) return false;
    return true;
  }).sort(compareId);
  for (const [linkId, selected] of edgeByUtgLink) {
    const retained = retainedEdges.find((edge) => edge.id === selected.id) ??
      retainedEdges.find((edge) => edge.navigationEvidence?.some((item) =>
        item.utgEdgeId === linkId
      ));
    if (!retained) throw new Error(`UTG link evidence was lost for ${linkId}`);
    edgeByUtgLink.set(linkId, retained);
  }

  const entries = entryPoints(
    input.caseId,
    topology,
    areaRefByUtg,
    utgFacts,
    preliminarySource
  );
  const entryByUtg = new Map(topology.entryRootAreaRefs.map((root) => {
    const entry = entries.find((item) =>
      item.rootAreaRefs.includes(resolveRef(areaRefByUtg, root))
    );
    if (!entry) throw new Error(`Missing assembled entry for ${root}`);
    return [root, entry.id] as const;
  }));
  const compiledPaths = compilePaths(
    input.caseId,
    topology,
    areaRefByUtg,
    entryByUtg,
    edgeByUtgLink
  );
  const limitations = semanticLimitations(
    input.caseId,
    input.interactions,
    compiledPaths.gapAreaRefs
  );
  const semanticCompleteness = limitations.length > 0
    ? "incomplete-known" as const
    : "complete" as const;
  const sourceFacts: SourceFactsArtifact = {
    ...preliminarySource,
    semanticCompleteness,
    limitations
  };
  const unresolvedByArea = new Map(compiledPaths.unresolved.map((item) => [
    item.ownerRef,
    item.id
  ]));
  const areas: Area[] = topology.nodes.map((node): Area => {
    const areaRef = resolveRef(areaRefByUtg, node.id);
    const base = baseGraph.areas.find((item) => item.id === areaRef);
    if (!base) throw new Error(`Missing assembled Area for ${node.id}`);
    const { canonicalPathRef: _baseCanonicalPathRef, ...baseWithoutPath } = base;
    const componentRef = resolveRef(utgFacts.componentFactByArea, node.id);
    const titleRef = resolveRef(utgFacts.titleFactByArea, node.id);
    const pathRef = compiledPaths.canonicalPathByArea.get(areaRef);
    const pathGap = unresolvedByArea.get(areaRef);
    return {
      ...baseWithoutPath,
      identityAnchors: unique([...base.identityAnchors, node.id]),
      navigationAnchors: [node.id],
      kind: node.kind,
      name: {
        status: "resolved",
        value: displayName(node),
        confidence: "high",
        supportRefs: [componentRef, titleRef]
      },
      sourceFactRefs: unique([...base.sourceFactRefs, componentRef, titleRef]),
      ...(pathRef ? { canonicalPathRef: pathRef } : {}),
      unresolvedRefs: unique([...base.unresolvedRefs, ...(pathGap ? [pathGap] : [])])
    };
  }).sort(compareId);
  const document: AreaGraphArtifact = {
    schemaVersion: "2.0.0",
    artifactKind: "area-graph",
    caseId: input.caseId,
    analysisContext: input.analysisContext,
    semanticCompleteness,
    limitations,
    areaControl: {
      areas,
      controls: [...baseGraph.controls].sort(compareId),
      externalEndpoints: [...baseGraph.externalEndpoints].sort(compareId),
      entryPoints: entries,
      excludedAreaCandidates: []
    },
    actionEffect: {
      actions: [...baseGraph.actions].sort(compareId),
      effects: [...baseGraph.effects].sort(compareId),
      edges: retainedEdges,
      paths: compiledPaths.paths
    },
    unresolved: uniqueUnresolved([
      ...baseGraph.unresolved,
      ...compiledPaths.unresolved
    ])
  };
  const areaGraph = withAreaGraphFlatViews(document);
  const validation = validateAreaGraph(areaGraph);
  if (!validation.ok) {
    throw new Error(
      `Assembled AreaGraph is invalid: ${validation.issues.map((item) =>
        `${item.code}@${item.path}: ${item.message}`
      ).join(", ")}`
    );
  }
  const evidenceIds = new Set(retainedEdges.flatMap((edge) =>
    edge.navigationEvidence?.map((item) => item.utgEdgeId) ?? []
  ));
  const internalEdgesWithoutUtgEvidence = retainedEdges.filter((edge) =>
    !("status" in edge.target) &&
    edge.target.kind === "area" &&
    (edge.navigationEvidence?.length ?? 0) === 0
  ).length;
  // Conservation is directional: every frozen UTG link must remain evidenced.
  // Additional source-proven semantic edges are valid and counted separately.
  if (
    evidenceIds.size !== topology.links.length ||
    [...evidenceIds].some((id) => !linkById.has(id))
  ) {
    throw new Error(
      `UTG link evidence conservation failed: links=${topology.links.length}, evidence=${evidenceIds.size}`
    );
  }
  if (areas.some((area) => (area.navigationAnchors?.length ?? 0) !== 1)) {
    throw new Error("Every assembled Area must retain exactly one raw UTG node anchor");
  }
  const rawReqModel = buildReqModel(areaGraph, sourceFacts);
  const reqModel = assembleReqProjection(
    filterTopologyOnlyFeatures(rawReqModel, areaGraph),
    areaGraph,
    sourceFacts
  );
  const gapAudit = buildGapAudit(
    input,
    sourceFacts,
    areaGraph,
    sourceEffects,
    limitations,
    compiledPaths.gapAreaRefs
  );
  return {
    sourceFacts,
    areaGraph,
    areaGraphArtifact: toAreaGraphDocument(areaGraph),
    reqModel,
    gapAudit,
    statistics: {
      areas: areas.length,
      utgLinks: topology.links.length,
      utgLinksWithEvidence: evidenceIds.size,
      topologySeeds: topologySeeds.length,
      sourceControls: input.interactions.controls.length,
      visibleFeatures: reqModel.areas.reduce((sum, area) => sum + area.features.length, 0),
      canonicalPaths: compiledPaths.paths.filter((path) => path.kind === "canonical").length,
      unreachablePaths: compiledPaths.paths.filter((path) => path.kind === "unreachable").length,
      unresolvedPathAreas: compiledPaths.gapAreaRefs.length,
      internalEdgesWithoutUtgEvidence
    }
  };
}

function uniqueUnresolved(values: readonly UnresolvedItem[]): UnresolvedItem[] {
  return [...new Map(values.map((item) => [item.id, item])).values()].sort(compareId);
}
