import type {
  AreaGraphView,
  ReqArea,
  ReqFeature,
  ReqInteractionTarget,
  ReqModelArtifact,
  SourceFactsArtifact
} from "../../contracts/index.ts";

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) =>
    left.localeCompare(right, "en")
  );
}

function isResolvedAreaTarget(
  target: ReqInteractionTarget | undefined
): target is Exclude<ReqInteractionTarget, { readonly status: "unresolved" }> & {
  readonly kind: "area";
} {
  return target !== undefined && !("status" in target) && target.kind === "area";
}

function directAreaTargets(feature: ReqFeature): string[] {
  const interactions = feature.interactions ?? [{ target: feature.target }];
  return uniqueSorted(interactions.flatMap((interaction) =>
    isResolvedAreaTarget(interaction.target) ? [interaction.target.ref] : []
  ));
}

function isContainmentMechanism(mechanism: string): boolean {
  return /(?:^|[-_])embed(?:$|[-_])/iu.test(mechanism);
}

function isFragmentMountMechanism(mechanism: string): boolean {
  return isContainmentMechanism(mechanism) ||
    /(?:^|[-_])fragment[-_]transaction(?:$|[-_])/iu.test(mechanism);
}

function hasNavigationMechanism(
  edge: AreaGraphView["edges"][number],
  predicate: (mechanism: string) => boolean
): boolean {
  return (edge.navigationEvidence ?? []).some((evidence) =>
    predicate(evidence.mechanism)
  );
}

function isStartupMountEdge(
  edge: AreaGraphView["edges"][number],
  graph: AreaGraphView
): boolean {
  if ("status" in edge.target || edge.target.kind !== "area") return false;
  if (!hasNavigationMechanism(edge, isFragmentMountMechanism)) return false;
  const action = graph.actions.find((candidate) => candidate.id === edge.actionRef);
  if (!action || action.trigger !== "default" || action.effectRefs.length === 0) {
    return false;
  }
  return action.effectRefs.every((effectRef) =>
    graph.effects.find((effect) => effect.id === effectRef)?.kind ===
      "navigate-area" &&
    graph.effects.find((effect) => effect.id === effectRef)?.transitionMode ===
      "startup-auto"
  );
}

function areaKindLeaf(kind: string): string {
  return kind.split(/[.:/]/u).at(-1)?.toLowerCase() ?? kind.toLowerCase();
}

function actionIsHistoryClose(
  actionRef: string,
  graph: AreaGraphView
): boolean {
  const action = graph.actions.find((candidate) => candidate.id === actionRef);
  if (action === undefined || action.effectRefs.length === 0) return false;
  return action.effectRefs.every((effectRef) => {
    const effect = graph.effects.find((candidate) => candidate.id === effectRef);
    return effect?.kind === "close-surface" &&
      (effect.closePolicy === "history-pop" || effect.closePolicy === "host-exit");
  });
}

function isEmptyEntryFragmentHost(
  edge: AreaGraphView["edges"][number],
  reqAreaByRef: ReadonlyMap<string, ReqArea>,
  graph: AreaGraphView,
  entryRoots: ReadonlySet<string>
): boolean {
  if ("status" in edge.target || edge.target.kind !== "area") return false;
  const targetRef = edge.target.ref;
  const source = graph.areas.find((area) => area.id === edge.sourceAreaRef);
  const target = graph.areas.find((area) => area.id === targetRef);
  if (
    source === undefined || target === undefined ||
    !entryRoots.has(source.id) || entryRoots.has(target.id) ||
    areaKindLeaf(source.kind) !== "activity" ||
    areaKindLeaf(target.kind) !== "fragment"
  ) return false;
  const sourceReq = reqAreaByRef.get(source.id);
  if (sourceReq === undefined || sourceReq.features.length !== 0) return false;
  return graph.controls.every((control) =>
    control.areaRef !== source.id || control.id === edge.controlRef
  );
}

function isHistoryChromeHost(
  edge: AreaGraphView["edges"][number],
  reqAreaByRef: ReadonlyMap<string, ReqArea>,
  graph: AreaGraphView
): boolean {
  if (
    "status" in edge.target || edge.target.kind !== "area" ||
    !hasNavigationMechanism(edge, isContainmentMechanism)
  ) return false;
  const sourceReq = reqAreaByRef.get(edge.sourceAreaRef);
  if (sourceReq === undefined || sourceReq.features.length === 0) return false;
  const chromeControls = graph.controls.filter((control) =>
    control.areaRef === edge.sourceAreaRef && control.id !== edge.controlRef
  );
  if (chromeControls.length === 0) return false;
  const chromeControlRefs = new Set(chromeControls.map((control) => control.id));
  if (
    sourceReq.features.some((feature) => !chromeControlRefs.has(feature.controlRef)) ||
    chromeControls.some((control) =>
      areaKindLeaf(control.kind) !== "history-back" ||
      control.actionRefs.length === 0 ||
      control.actionRefs.some((actionRef) => !actionIsHistoryClose(actionRef, graph))
    )
  ) return false;
  const featureControlRefs = new Set(
    sourceReq.features.map((feature) => feature.controlRef)
  );
  return chromeControls.every((control) => featureControlRefs.has(control.id));
}

/**
 * A startup mount proves containment, but not presentation equivalence. Only
 * two positive host-shell contracts are foldable:
 * - an entry Activity whose only Control mounts its initial Fragment; or
 * - an embedded host whose complete non-mount surface is history/back chrome.
 *
 * A normal content Fragment embedding another content Fragment intentionally
 * fails both contracts and therefore keeps both UTG Areas renderable.
 */
function structuralShellEdges(
  reqModel: ReqModelArtifact,
  graph: AreaGraphView
): AreaGraphView["edges"] {
  const candidates = graph.edges.filter((edge) => isStartupMountEdge(edge, graph));
  const candidatesBySource = new Map<string, AreaGraphView["edges"]>();
  const candidatesByTarget = new Map<string, AreaGraphView["edges"]>();
  for (const edge of candidates) {
    if ("status" in edge.target || edge.target.kind !== "area") continue;
    const outgoing = candidatesBySource.get(edge.sourceAreaRef) ?? [];
    candidatesBySource.set(edge.sourceAreaRef, [...outgoing, edge]);
    const incoming = candidatesByTarget.get(edge.target.ref) ?? [];
    candidatesByTarget.set(edge.target.ref, [...incoming, edge]);
  }
  const entryRoots = new Set(
    graph.entryPoints.flatMap((entry) => entry.rootAreaRefs)
  );
  const reqAreaByRef = new Map(
    reqModel.areas.map((area) => [area.areaRef, area])
  );
  return candidates.filter((edge) => {
    if ("status" in edge.target || edge.target.kind !== "area") return false;
    if (
      candidatesBySource.get(edge.sourceAreaRef)?.length !== 1 ||
      candidatesByTarget.get(edge.target.ref)?.length !== 1 ||
      entryRoots.has(edge.target.ref)
    ) return false;
    return isEmptyEntryFragmentHost(edge, reqAreaByRef, graph, entryRoots) ||
      isHistoryChromeHost(edge, reqAreaByRef, graph);
  });
}

function isTransientKind(kind: string): boolean {
  return /(?:^|[-_])(?:dialog|sheet|popup|menu|overlay|drawer)(?:$|[-_])/iu.test(
    kind
  );
}

function normalizedPropertyName(property: string): string {
  const leaf = property.trim().split(/[.:/]/u).at(-1) ?? property;
  return leaf.replace(/[^a-z0-9]/giu, "").toLowerCase();
}

interface PreferenceBundleRelation {
  readonly kind: "preference-choice";
  readonly semanticKey: string;
  readonly supportRefs: readonly string[];
}

const preferenceChoiceKinds = new Set([
  "ListPreference",
  "DropDownPreference",
  "MultiSelectListPreference"
]);

function isPreferenceChoiceControlKind(kind: string | undefined): boolean {
  return preferenceChoiceKinds.has(kind?.split(".").at(-1) ?? "");
}

function preferenceKeysForControl(
  controlRef: string,
  graph: AreaGraphView,
  source: SourceFactsArtifact | undefined
): readonly { readonly value: string; readonly supportRef: string }[] {
  if (source === undefined) return [];
  const control = graph.controls.find((candidate) => candidate.id === controlRef);
  if (
    control === undefined ||
    !isPreferenceChoiceControlKind(control.kind)
  ) return [];
  const uiElements = control.sourceFactRefs.flatMap((ref) => {
    const fact = source.facts.find((candidate) => candidate.id === ref);
    return fact?.kind === "ui-element" ? [fact] : [];
  });
  const uiElementRefs = new Set(uiElements.map((fact) => fact.id));
  const declaredKeys = source.facts.flatMap((fact) => {
    if (
      fact.kind !== "ui-property" ||
      !uiElementRefs.has(fact.data.ownerKey) ||
      normalizedPropertyName(fact.data.property) !== "preferencekey" ||
      typeof fact.data.value !== "string" ||
      fact.data.value.trim().length === 0
    ) return [];
    return [{ value: fact.data.value.trim(), supportRef: fact.id }];
  });
  if (declaredKeys.length > 0) return declaredKeys;

  // Some scanner inputs expose an Android Preference key through the generic
  // resourceId slot. It is still usable only when it exactly matches the
  // pref-dialog identity anchor below; display text never participates.
  return uiElements.flatMap((fact) =>
    typeof fact.data.resourceId === "string" &&
      fact.data.resourceId.trim().length > 0
      ? [{ value: fact.data.resourceId.trim(), supportRef: fact.id }]
      : []
  );
}

function preferenceBundleRelation(
  feature: ReqFeature,
  targetAreaRef: string,
  graph: AreaGraphView,
  source: SourceFactsArtifact | undefined
): PreferenceBundleRelation | undefined {
  const control = graph.controls.find((candidate) =>
    candidate.id === feature.controlRef
  );
  if (control === undefined || !isPreferenceChoiceControlKind(control.kind)) {
    return undefined;
  }
  const keyFacts = preferenceKeysForControl(feature.controlRef, graph, source);
  const keys = uniqueSorted(keyFacts.map((fact) => fact.value));
  if (keys.length !== 1) return undefined;
  const semanticKey = keys[0];
  const target = graph.areas.find((area) => area.id === targetAreaRef);
  const exactAnchors = new Set([
    `pref-dialog:${semanticKey}`,
    `utg:pref-dialog:${semanticKey}`
  ]);
  if (!target?.identityAnchors.some((anchor) => exactAnchors.has(anchor))) {
    return undefined;
  }
  return {
    kind: "preference-choice",
    semanticKey,
    supportRefs: uniqueSorted([
      ...keyFacts.map((fact) => fact.supportRef),
      ...target.sourceFactRefs
    ])
  };
}

function interactionViews(feature: ReqFeature): readonly {
  readonly trigger: string;
}[] {
  return feature.interactions ?? [{ trigger: feature.trigger }];
}

function isPreferenceContinuationFeature(
  feature: ReqFeature,
  targetAreaRef: string,
  semanticKey: string,
  graph: AreaGraphView,
  source: SourceFactsArtifact | undefined
): boolean {
  const control = graph.controls.find((candidate) =>
    candidate.id === feature.controlRef
  );
  if (
    control === undefined ||
    control.areaRef !== targetAreaRef ||
    !isPreferenceChoiceControlKind(control.kind)
  ) return false;
  const explicitKeys = uniqueSorted(
    preferenceKeysForControl(feature.controlRef, graph, source).map((item) =>
      item.value
    )
  );
  if (
    explicitKeys.length > 0 &&
    (explicitKeys.length !== 1 || explicitKeys[0] !== semanticKey)
  ) return false;
  const continuationTriggers = new Set([
    "select",
    "toggle",
    "confirm",
    "dismiss"
  ]);
  const interactions = interactionViews(feature);
  return interactions.length > 0 && interactions.every((interaction) =>
    continuationTriggers.has(interaction.trigger.trim().toLowerCase())
  );
}

interface ProjectionAssignment {
  readonly primaryAreaRef: string;
  readonly reason?: "embedded-content" | "transient-surface";
  readonly ownerFeatureRef?: string;
}

function terminalShellTarget(
  areaRef: string,
  targetByShell: ReadonlyMap<string, string>
): string | undefined {
  const seen = new Set<string>();
  let current = areaRef;
  while (targetByShell.has(current)) {
    if (seen.has(current)) return undefined;
    seen.add(current);
    current = targetByShell.get(current) as string;
  }
  return current;
}

function featureEntries(
  reqModel: ReqModelArtifact
): readonly { readonly areaRef: string; readonly feature: ReqFeature }[] {
  return reqModel.areas.flatMap((area) =>
    area.features.map((feature) => ({ areaRef: area.areaRef, feature }))
  );
}

/**
 * Builds the deterministic REQ presentation projection while retaining the
 * one-Area-per-UTG-node model in req-model.json.
 *
 * Two folds are deliberately conservative:
 * - a startup mount is folded only when its source positively satisfies an
 *   entry-container or history-chrome host-shell contract;
 * - a transient surface is folded only when it has exactly one Feature-backed
 *   incoming interaction, has no outgoing Area edge, is not an independent
 *   entry point and matches that Feature's exact preference key. A non-empty
 *   surface must contain only compatible Preference continuation Features.
 *
 * No display names or application-specific identifiers participate.
 */
export function assembleReqProjection(
  reqModel: ReqModelArtifact,
  graph: AreaGraphView,
  source?: SourceFactsArtifact
): ReqModelArtifact {
  if (
    reqModel.caseId !== graph.caseId ||
    JSON.stringify(reqModel.analysisContext) !==
      JSON.stringify(graph.analysisContext)
  ) {
    throw new Error("REQ projection inputs do not describe the same analysis run");
  }
  if (
    source !== undefined &&
    (
      source.caseId !== reqModel.caseId ||
      JSON.stringify(source.analysisContext) !==
        JSON.stringify(reqModel.analysisContext)
    )
  ) {
    throw new Error("REQ projection inputs do not describe the same analysis run");
  }
  const graphAreaRefs = new Set(graph.areas.map((area) => area.id));
  const targetByShell = new Map<string, string>();
  for (const edge of structuralShellEdges(reqModel, graph)) {
    if (
      "status" in edge.target || edge.target.kind !== "area" ||
      !graphAreaRefs.has(edge.sourceAreaRef) || !graphAreaRefs.has(edge.target.ref)
    ) continue;
    targetByShell.set(edge.sourceAreaRef, edge.target.ref);
  }

  const assignments = new Map<string, ProjectionAssignment>();
  for (const area of reqModel.areas) {
    const terminal = terminalShellTarget(area.areaRef, targetByShell);
    assignments.set(
      area.areaRef,
      terminal === undefined || terminal === area.areaRef
        ? { primaryAreaRef: area.areaRef }
        : { primaryAreaRef: terminal, reason: "embedded-content" }
    );
  }

  const entries = featureEntries(reqModel);
  const entryRoots = new Set(
    graph.entryPoints.flatMap((entry) => entry.rootAreaRefs)
  );
  const graphAreaByRef = new Map(graph.areas.map((area) => [area.id, area]));
  const supportsByFeature = new Map<string, Set<string>>();
  const relationByFeature = new Map<string, PreferenceBundleRelation>();

  for (const targetArea of reqModel.areas) {
    const currentAssignment = assignments.get(targetArea.areaRef);
    const graphArea = graphAreaByRef.get(targetArea.areaRef);
    if (
      currentAssignment === undefined ||
      currentAssignment.primaryAreaRef !== targetArea.areaRef ||
      graphArea === undefined ||
      !isTransientKind(graphArea.kind) ||
      entryRoots.has(targetArea.areaRef)
    ) continue;

    const owners = entries.filter(({ feature }) =>
      directAreaTargets(feature).includes(targetArea.areaRef)
    );
    if (owners.length !== 1) continue;
    const owner = owners[0];
    const relation = preferenceBundleRelation(
      owner.feature,
      targetArea.areaRef,
      graph,
      source
    );
    if (relation === undefined) continue;
    if (targetArea.features.some((feature) =>
      !isPreferenceContinuationFeature(
        feature,
        targetArea.areaRef,
        relation.semanticKey,
        graph,
        source
      )
    )) continue;
    const ownerActions = new Set(
      (owner.feature.interactions ?? []).map((interaction) => interaction.actionRef)
    );
    const incomingEdges = graph.edges.filter((edge) =>
      !("status" in edge.target) && edge.target.kind === "area" &&
      edge.target.ref === targetArea.areaRef
    );
    if (
      incomingEdges.length === 0 ||
      incomingEdges.some((edge) => !ownerActions.has(edge.actionRef)) ||
      graph.edges.some((edge) => edge.sourceAreaRef === targetArea.areaRef)
    ) continue;

    const ownerPrimary = assignments.get(owner.areaRef)?.primaryAreaRef;
    if (ownerPrimary === undefined || ownerPrimary === targetArea.areaRef) continue;
    assignments.set(targetArea.areaRef, {
      primaryAreaRef: ownerPrimary,
      reason: "transient-surface",
      ownerFeatureRef: owner.feature.id
    });
    const supports = supportsByFeature.get(owner.feature.id) ?? new Set<string>();
    supports.add(targetArea.areaRef);
    supportsByFeature.set(owner.feature.id, supports);
    relationByFeature.set(owner.feature.id, relation);
  }

  const supportingByPrimary = new Map<string, string[]>();
  for (const [areaRef, assignment] of assignments) {
    if (assignment.primaryAreaRef === areaRef) continue;
    const supporting = supportingByPrimary.get(assignment.primaryAreaRef) ?? [];
    supporting.push(areaRef);
    supportingByPrimary.set(assignment.primaryAreaRef, supporting);
  }

  return {
    ...reqModel,
    areas: reqModel.areas.map((area) => {
      const assignment = assignments.get(area.areaRef) ?? {
        primaryAreaRef: area.areaRef
      };
      const features = area.features.map((feature) => ({
        ...feature,
        areaScope: {
          ownerAreaRef: area.areaRef,
          supportingAreaRefs: uniqueSorted([
            ...(supportsByFeature.get(feature.id) ?? [])
          ]),
          ...(relationByFeature.get(feature.id) === undefined
            ? {}
            : { relation: relationByFeature.get(feature.id) })
        }
      }));
      if (assignment.primaryAreaRef === area.areaRef) {
        return {
          ...area,
          features,
          projection: {
            kind: "primary" as const,
            supportingAreaRefs: uniqueSorted(
              supportingByPrimary.get(area.areaRef) ?? []
            )
          }
        };
      }
      return {
        ...area,
        features,
        projection: {
          kind: "supporting" as const,
          primaryAreaRef: assignment.primaryAreaRef,
          reason: assignment.reason ?? "embedded-content",
          ...(assignment.ownerFeatureRef === undefined
            ? {}
            : { ownerFeatureRef: assignment.ownerFeatureRef })
        }
      };
    })
  };
}

function semanticProjectionValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(semanticProjectionValue);
  if (value === null || typeof value !== "object") return value;
  const ignored = new Set([
    "id",
    "actionRef",
    "supportRefs",
    "unresolvedRefs"
  ]);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !ignored.has(key))
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([key, entry]) => [key, semanticProjectionValue(entry)])
  );
}

function interactionProjectionKey(
  interaction: NonNullable<ReqFeature["interactions"]>[number]
): string {
  return JSON.stringify(semanticProjectionValue(interaction));
}

function mergeFeatureOptions(
  features: readonly ReqFeature[]
): ReqFeature["options"] {
  const byValue = new Map<string, ReqFeature["options"][number]>();
  for (const option of features.flatMap((feature) => feature.options)) {
    const existing = byValue.get(option.value);
    byValue.set(option.value, existing === undefined ? option : {
      ...existing,
      supportRefs: uniqueSorted([...existing.supportRefs, ...option.supportRefs])
    });
  }
  return [...byValue.values()];
}

/**
 * Converts subordinate Preference operations into one end-to-end owner
 * Feature for Stage2. Equivalent interactions keep the owner's Action
 * identity and only gain the subordinate evidence; distinct continuation
 * operations remain separate interactions under the same Feature.
 */
function mergePreferenceContinuationFeatures(
  owner: ReqFeature,
  continuationFeatures: readonly ReqFeature[]
): ReqFeature {
  if (continuationFeatures.length === 0) return owner;
  const ownerInteractions = owner.interactions ?? [];
  const mergedInteractions = [...ownerInteractions];
  const indexByKey = new Map(
    mergedInteractions.map((interaction, index) => [
      interactionProjectionKey(interaction),
      index
    ])
  );
  for (const continuation of continuationFeatures) {
    for (const interaction of continuation.interactions ?? []) {
      const key = interactionProjectionKey(interaction);
      const existingIndex = indexByKey.get(key);
      if (existingIndex === undefined) {
        indexByKey.set(key, mergedInteractions.length);
        mergedInteractions.push(interaction);
        continue;
      }
      const existing = mergedInteractions[existingIndex];
      if (existing === undefined) continue;
      mergedInteractions[existingIndex] = {
        ...existing,
        unresolvedRefs: uniqueSorted([
          ...existing.unresolvedRefs,
          ...interaction.unresolvedRefs
        ]),
        supportRefs: uniqueSorted([
          ...existing.supportRefs,
          ...interaction.supportRefs
        ])
      };
    }
  }
  const allFeatures = [owner, ...continuationFeatures];
  const continuationDefaultValue = continuationFeatures.find((feature) =>
    feature.defaultValue !== undefined
  )?.defaultValue;
  return {
    ...owner,
    ...(owner.interactions === undefined && mergedInteractions.length === 0
      ? {}
      : { interactions: mergedInteractions }),
    ...(owner.defaultValue === undefined && continuationDefaultValue !== undefined
      ? { defaultValue: continuationDefaultValue }
      : {}),
    options: mergeFeatureOptions(allFeatures),
    unresolvedRefs: uniqueSorted(
      allFeatures.flatMap((feature) => feature.unresolvedRefs)
    ),
    supportRefs: uniqueSorted(
      allFeatures.flatMap((feature) => feature.supportRefs)
    )
  };
}

function projectionPrimary(area: ReqArea): string {
  return area.projection?.kind === "supporting"
    ? area.projection.primaryAreaRef
    : area.areaRef;
}

function projectCanonicalPath(
  area: ReqArea,
  structuralSupportingRefs: ReadonlySet<string>
): ReqArea["canonicalPath"] {
  const path = area.canonicalPath;
  if (path.status !== "resolved" || structuralSupportingRefs.size === 0) {
    return path;
  }
  const kept = path.segments.flatMap((segment, index) =>
    structuralSupportingRefs.has(segment.areaRef) ? [] : [{ segment, index }]
  );
  return {
    ...path,
    segments: kept.map(({ segment, index }, keptIndex) => {
      const next = kept[keptIndex + 1];
      if (
        next === undefined || next.index === index + 1 ||
        segment.targetAreaName === undefined
      ) return segment;
      return {
        ...segment,
        targetAreaName: next.segment.areaName
      };
    })
  };
}

/**
 * Materializes the final Stage2 view from projection metadata. Supporting
 * Areas remain in req-model.json/AreaGraph for evidence and validation, but
 * host-shell Features are presented under one primary Area and a proven
 * subordinate transient surface is kept inside its owning Feature.
 */
export function projectReqModelForRendering(
  reqModel: ReqModelArtifact
): ReqModelArtifact {
  if (!reqModel.areas.some((area) => area.projection !== undefined)) {
    return reqModel;
  }
  const sourceIndex = new Map(
    reqModel.areas.map((area, index) => [area.areaRef, index])
  );
  const structuralSupportingRefs = new Set(reqModel.areas.flatMap((area) =>
    area.projection?.kind === "supporting" &&
    area.projection.reason === "embedded-content"
      ? [area.areaRef]
      : []
  ));
  const membersByPrimary = new Map<string, ReqArea[]>();
  const evidenceMembersByPrimary = new Map<string, ReqArea[]>();
  const transientFeaturesByOwner = new Map<string, ReqFeature[]>();
  for (const area of reqModel.areas) {
    const primaryAreaRef = projectionPrimary(area);
    const evidenceMembers = evidenceMembersByPrimary.get(primaryAreaRef) ?? [];
    evidenceMembers.push(area);
    evidenceMembersByPrimary.set(primaryAreaRef, evidenceMembers);
    if (
      area.projection?.kind === "supporting" &&
      area.projection.reason === "transient-surface"
    ) {
      if (area.projection.ownerFeatureRef !== undefined) {
        const features = transientFeaturesByOwner.get(
          area.projection.ownerFeatureRef
        ) ?? [];
        transientFeaturesByOwner.set(
          area.projection.ownerFeatureRef,
          [...features, ...area.features]
        );
      }
      continue;
    }
    const members = membersByPrimary.get(primaryAreaRef) ?? [];
    members.push(area);
    membersByPrimary.set(primaryAreaRef, members);
  }

  const primaryAreas = reqModel.areas
    .filter((area) => area.projection?.kind !== "supporting")
    .sort((left, right) => {
      const memberIndex = (areaRef: string): number => Math.min(
        ...(evidenceMembersByPrimary.get(areaRef) ?? []).map((area) =>
          sourceIndex.get(area.areaRef) ?? Number.MAX_SAFE_INTEGER
        ),
        sourceIndex.get(areaRef) ?? Number.MAX_SAFE_INTEGER
      );
      return memberIndex(left.areaRef) - memberIndex(right.areaRef) ||
        (sourceIndex.get(left.areaRef) ?? 0) -
          (sourceIndex.get(right.areaRef) ?? 0);
    });
  const projectedAreas = primaryAreas.flatMap((primaryArea) => {
    if (primaryArea.projection?.kind === "supporting") return [];
    const members = membersByPrimary.get(primaryArea.areaRef) ?? [primaryArea];
    const evidenceMembers = evidenceMembersByPrimary.get(primaryArea.areaRef) ??
      members;
    const orderedMembers = [
      primaryArea,
      ...members
        .filter((member) => member.areaRef !== primaryArea.areaRef)
        .sort((left, right) =>
          (sourceIndex.get(left.areaRef) ?? 0) -
            (sourceIndex.get(right.areaRef) ?? 0)
        )
    ];
    return [{
      ...primaryArea,
      canonicalPath: projectCanonicalPath(
        primaryArea,
        structuralSupportingRefs
      ),
      features: orderedMembers.flatMap((member) => member.features.map(
        (feature) => mergePreferenceContinuationFeatures(
          feature,
          transientFeaturesByOwner.get(feature.id) ?? []
        )
      )),
      unresolvedRefs: uniqueSorted(
        evidenceMembers.flatMap((member) => member.unresolvedRefs)
      ),
      supportRefs: uniqueSorted(
        evidenceMembers.flatMap((member) => member.supportRefs)
      )
    }];
  });
  return { ...reqModel, areas: projectedAreas };
}
