import type {
  RawConfidence,
  InteractionTrigger
} from "../contracts/raw-fact.ts";
import type { SourceLocation } from "../contracts/common.ts";
import type {
  AreaOwnershipMatch,
  CallbackTraceResult,
  InteractionAreaSeed,
  InteractionCandidate,
  InteractionCandidateDiagnostic,
  InteractionEffectDraft,
  InteractionScanInput,
  SourceEffectObservation,
  SourceInteractionObservation
} from "./contracts.ts";
import { INTERACTION_ANALYSIS_CONTRACT_VERSION } from "./contracts.ts";
import { deriveInteractionIdentityAnchors } from "./identity.ts";
import { createInteractionCandidateKey } from "./stable-key.ts";
import {
  classifyEffect,
  conventionalTrigger,
  resolveInteractionApi
} from "./rules.ts";

const confidenceRank: Readonly<Record<RawConfidence, number>> = {
  low: 0,
  medium: 1,
  high: 2
};

function compareText(left: string, right: string): number {
  return left.localeCompare(right, "en");
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

function locationKey(location: SourceLocation): string {
  return JSON.stringify([
    location.path.replaceAll("\\", "/"),
    location.range.startLine,
    location.range.endLine,
    location.range.startColumn ?? 0,
    location.range.endColumn ?? 0,
    location.anchor,
    location.symbol ?? ""
  ]);
}

function mergeLocations(
  ...groups: readonly (readonly SourceLocation[])[]
): [SourceLocation, ...SourceLocation[]] {
  const byKey = new Map<string, SourceLocation>();
  for (const location of groups.flat()) byKey.set(locationKey(location), location);
  const result = [...byKey.values()].sort((left, right) =>
    compareText(locationKey(left), locationKey(right))
  );
  if (result.length === 0) {
    throw new Error("Interaction evidence must not be empty");
  }
  return result as [SourceLocation, ...SourceLocation[]];
}

function directAreaMatches(
  observation: SourceInteractionObservation,
  areas: readonly InteractionAreaSeed[]
): readonly AreaOwnershipMatch[] {
  const normalizedEvidence = observation.evidence.map((location) => ({
    path: location.path.replaceAll("\\", "/"),
    startLine: location.range.startLine,
    endLine: location.range.endLine
  }));
  const evidencePaths = new Set(normalizedEvidence.map((item) => item.path));
  const matches: AreaOwnershipMatch[] = [];
  for (const area of areas) {
    const symbolMatch = observation.enclosingSymbol && area.sourceAnchors.some(
      (anchor) => anchor.symbol === observation.enclosingSymbol
    );
    const pathAnchors = area.sourceAnchors.filter((anchor) =>
      evidencePaths.has(anchor.path.replaceAll("\\", "/"))
    );
    const lineMatch = pathAnchors.some((anchor) => {
      const anchorLine = anchor.line;
      return anchorLine !== undefined && normalizedEvidence.some((location) =>
        location.path === anchor.path.replaceAll("\\", "/") &&
        anchorLine >= location.startLine && anchorLine <= location.endLine
      );
    });
    if (lineMatch) {
      matches.push({
        areaRef: area.areaRef,
        confidence: "high",
        reason: "UTG source anchor is inside the interaction syntax range"
      });
      continue;
    }
    if (symbolMatch) {
      matches.push({
        areaRef: area.areaRef,
        confidence: "high",
        reason: "exact UTG source symbol"
      });
      continue;
    }
    if (pathAnchors.length > 0) {
      matches.push({
        areaRef: area.areaRef,
        confidence: "medium",
        reason: "exact UTG source path"
      });
    }
  }
  return matches;
}

function bestMatches(
  matches: readonly AreaOwnershipMatch[],
  knownAreaRefs: ReadonlySet<string>
): AreaOwnershipMatch[] {
  const bestByArea = new Map<string, AreaOwnershipMatch>();
  for (const match of matches) {
    if (!knownAreaRefs.has(match.areaRef)) continue;
    const previous = bestByArea.get(match.areaRef);
    if (!previous || confidenceRank[match.confidence] > confidenceRank[previous.confidence]) {
      bestByArea.set(match.areaRef, match);
    }
  }
  const values = [...bestByArea.values()];
  const bestRank = Math.max(-1, ...values.map((match) =>
    confidenceRank[match.confidence]
  ));
  return values
    .filter((match) => confidenceRank[match.confidence] === bestRank)
    .sort((left, right) => compareText(left.areaRef, right.areaRef));
}

interface AreaResolution {
  readonly areaRef?: string;
  readonly areaCandidates: readonly string[];
  readonly confidence: RawConfidence;
  readonly diagnostics: readonly InteractionCandidateDiagnostic[];
}

async function resolveArea(
  observation: SourceInteractionObservation,
  input: InteractionScanInput,
  callbackSymbol: string
): Promise<AreaResolution> {
  const known = new Set(input.areas.map((area) => area.areaRef));
  if (observation.explicitAreaRef) {
    if (known.has(observation.explicitAreaRef)) {
      return {
        areaRef: observation.explicitAreaRef,
        areaCandidates: [observation.explicitAreaRef],
        confidence: "high",
        diagnostics: []
      };
    }
    return {
      areaCandidates: [],
      confidence: "low",
      diagnostics: [{
        code: "AREA_UNRESOLVED",
        message: `Explicit Area is not present in frozen UTG: ${observation.explicitAreaRef}`,
        evidence: observation.evidence
      }]
    };
  }
  const direct = bestMatches(directAreaMatches(observation, input.areas), known);
  if (direct.length === 1) {
    return {
      areaRef: direct[0].areaRef,
      areaCandidates: [direct[0].areaRef],
      confidence: direct[0].confidence,
      diagnostics: []
    };
  }
  if (direct.length > 1) {
    return {
      areaCandidates: direct.map((match) => match.areaRef),
      confidence: "low",
      diagnostics: [{
        code: "AREA_AMBIGUOUS",
        message: `Interaction matches ${direct.length} local UTG Area anchors`,
        evidence: observation.evidence
      }]
    };
  }
  if (!input.homeGraph) {
    return {
      areaCandidates: [],
      confidence: "low",
      diagnostics: [{
        code: "AREA_UNRESOLVED",
        message: "Interaction cannot be assigned to an existing UTG Area without a direct source anchor",
        evidence: observation.evidence
      }]
    };
  }
  const primaryEvidence = observation.evidence[0];
  const queried = await input.homeGraph.findAreaOwners({
    path: primaryEvidence.path,
    ...(observation.enclosingSymbol
      ? { enclosingSymbol: observation.enclosingSymbol }
      : {}),
    callbackSymbol,
    knownAreas: input.areas
  });
  const matches = bestMatches(queried, known);
  if (matches.length === 1) {
    const selected = matches[0];
    return {
      areaRef: selected.areaRef,
      areaCandidates: [selected.areaRef],
      confidence: selected.confidence,
      diagnostics: []
    };
  }
  if (matches.length > 1) {
    return {
      areaCandidates: matches.map((match) => match.areaRef),
      confidence: "low",
      diagnostics: [{
        code: "AREA_AMBIGUOUS",
        message: `Interaction has ${matches.length} equally-ranked UTG Area owners`,
        evidence: observation.evidence
      }]
    };
  }
  return {
    areaCandidates: [],
    confidence: "low",
    diagnostics: [{
      code: "AREA_UNRESOLVED",
      message: "Interaction cannot be assigned to an existing UTG Area",
      evidence: observation.evidence
    }]
  };
}

function sourceEffectsByKey(
  effects: readonly SourceEffectObservation[]
): SourceEffectObservation[] {
  const byKey = new Map<string, SourceEffectObservation>();
  for (const effect of effects) {
    const existing = byKey.get(effect.semanticKey);
    if (!existing) {
      byKey.set(effect.semanticKey, effect);
      continue;
    }
    byKey.set(effect.semanticKey, {
      ...existing,
      ...effect,
      evidence: mergeLocations(existing.evidence, effect.evidence),
      conditions: [
        ...(existing.conditions ?? []),
        ...(effect.conditions ?? [])
      ]
    });
  }
  return [...byKey.values()].sort((left, right) =>
    compareText(left.semanticKey, right.semanticKey)
  );
}

function findUtgLink(
  area: InteractionAreaSeed | undefined,
  targetAreaRef: string
): string | undefined {
  if (!area) return undefined;
  const matches = area.outgoingLinks.filter((link) =>
    link.sourceAreaRef === area.areaRef && link.targetAreaRef === targetAreaRef
  );
  return matches.length === 1 ? matches[0]?.edgeId : undefined;
}

function materializeEffects(
  effects: readonly SourceEffectObservation[],
  area: InteractionAreaSeed | undefined,
  knownAreaRefs: ReadonlySet<string>
): {
  readonly effects: readonly InteractionEffectDraft[];
  readonly diagnostics: readonly InteractionCandidateDiagnostic[];
  readonly allDeterministic: boolean;
} {
  const result: InteractionEffectDraft[] = [];
  const diagnostics: InteractionCandidateDiagnostic[] = [];
  let allDeterministic = effects.length > 0;
  for (const effect of sourceEffectsByKey(effects)) {
    const classified = classifyEffect(effect);
    allDeterministic &&= classified.deterministic;
    let target = effect.target;
    let utgEdgeRef = effect.utgEdgeRef;
    let invalidExactUtgEdge = false;
    if (
      (classified.kind === "navigate-area" || classified.kind === "show-surface") &&
      effect.target?.kind === "area"
    ) {
      if (!knownAreaRefs.has(effect.target.areaRef)) {
        diagnostics.push({
          code: "EFFECT_UNRESOLVED",
          message: `Source navigation references unknown frozen UTG Area ${effect.target.areaRef}`,
          evidence: effect.evidence
        });
        target = {
          kind: "unresolved",
          reasonCode: "NAVIGATION_TARGET_UNRESOLVED"
        };
        allDeterministic = false;
      } else {
        if (utgEdgeRef) {
          const exactLink = area?.outgoingLinks.find((link) =>
            link.edgeId === utgEdgeRef
          );
          if (
            !exactLink ||
            exactLink.sourceAreaRef !== area?.areaRef ||
            exactLink.targetAreaRef !== effect.target.areaRef
          ) {
            diagnostics.push({
              code: "UTG_NAV_CONFLICT",
              message: `Source navigation references incompatible frozen UTG link ${utgEdgeRef}`,
              evidence: effect.evidence
            });
            utgEdgeRef = undefined;
            invalidExactUtgEdge = true;
            allDeterministic = false;
          }
        } else {
          utgEdgeRef = findUtgLink(area, effect.target.areaRef);
        }
        if (!utgEdgeRef && !invalidExactUtgEdge) {
          // The UTG node census is authoritative, but its links are not
          // exhaustive. Keep a source-proven target and report only the
          // missing corroboration.
          diagnostics.push({
            code: "UTG_NAV_CONFLICT",
            message: `Source navigation to ${effect.target.areaRef} has no matching frozen UTG link`,
            evidence: effect.evidence
          });
        }
      }
    } else if (
      (classified.kind === "navigate-area" || classified.kind === "show-surface") &&
      effect.target?.kind !== "external"
    ) {
      diagnostics.push({
        code: "EFFECT_UNRESOLVED",
        message: "Navigation-like effect has no resolved target Area",
        evidence: effect.evidence
      });
      target = {
        kind: "unresolved",
        reasonCode: "NAVIGATION_TARGET_UNRESOLVED"
      };
      allDeterministic = false;
    }
    if (!classified.deterministic) {
      diagnostics.push({
        code: "EFFECT_UNRESOLVED",
        message: `Effect sink ${effect.semanticKey} has no deterministic semantic classification`,
        evidence: effect.evidence
      });
    }
    result.push({
      semanticKey: effect.semanticKey,
      kind: classified.kind,
      ...(target ? { target } : {}),
      ...(effect.stateKey ? { stateKey: effect.stateKey } : {}),
      ...(effect.value !== undefined ? { value: effect.value } : {}),
      ...(effect.description ? { description: effect.description } : {}),
      ...(classified.closePolicy
        ? { closePolicy: classified.closePolicy }
        : {}),
      conditionKeys: uniqueSorted(
        (effect.conditions ?? []).map((condition) => condition.semanticKey)
      ),
      confidence: classified.deterministic
        ? effect.source === "syntax" ? "high" : "medium"
        : "low",
      evidence: effect.evidence,
      ...(utgEdgeRef ? { utgEdgeRef } : {})
    });
  }
  return { effects: result, diagnostics, allDeterministic };
}

function lowestConfidence(...values: readonly RawConfidence[]): RawConfidence {
  return values.reduce((lowest, value) =>
    confidenceRank[value] < confidenceRank[lowest] ? value : lowest,
  "high");
}

function mergeCandidates(
  left: InteractionCandidate,
  right: InteractionCandidate
): InteractionCandidate {
  const effectByKey = new Map(left.interaction.action.effects.map((effect) =>
    [effect.semanticKey, effect]
  ));
  for (const effect of right.interaction.action.effects) {
    const previous = effectByKey.get(effect.semanticKey);
    effectByKey.set(effect.semanticKey, previous ? {
      ...previous,
      evidence: mergeLocations(previous.evidence, effect.evidence),
      confidence: lowestConfidence(previous.confidence, effect.confidence)
    } : effect);
  }
  return {
    ...left,
    interaction: {
      ...left.interaction,
      action: {
        ...left.interaction.action,
        effects: [...effectByKey.values()].sort((a, b) =>
          compareText(a.semanticKey, b.semanticKey)
        )
      }
    },
    evidence: mergeLocations(left.evidence, right.evidence),
    confidence: lowestConfidence(left.confidence, right.confidence),
    diagnostics: [...left.diagnostics, ...right.diagnostics]
  };
}

export async function scanInteractionCandidates(
  input: InteractionScanInput
): Promise<readonly InteractionCandidate[]> {
  const areaByRef = new Map(input.areas.map((area) => [area.areaRef, area]));
  if (areaByRef.size !== input.areas.length) {
    throw new Error("Interaction Area seeds contain duplicate areaRef values");
  }
  const knownAreaRefs = new Set(areaByRef.keys());
  const homeGraph = input.homeGraph;
  const traceCache = new Map<string, Promise<CallbackTraceResult>>();
  const areaResolutionCache = new Map<string, Promise<AreaResolution>>();
  const candidateByKey = new Map<string, InteractionCandidate>();
  const maxDepth = input.options?.maxCallbackDepth ?? 8;
  const maxVisitedSymbols = input.options?.maxVisitedSymbols ?? 256;

  for (const observation of [...input.observations].sort((left, right) =>
    compareText(left.semanticKey, right.semanticKey)
  )) {
    for (const callback of [...observation.callbacks].sort((left, right) =>
      compareText(left.semanticKey, right.semanticKey)
    )) {
      const api = resolveInteractionApi(observation, callback);
      const conventional = conventionalTrigger(callback);
      const trigger: InteractionTrigger | "unknown" =
        api.trigger ?? conventional ?? "unknown";
      const primaryEvidence = observation.evidence[0];
      const areaResolutionKey = JSON.stringify([
        observation.explicitAreaRef ?? "",
        primaryEvidence.path.replaceAll("\\", "/"),
        observation.enclosingSymbol ?? callback.callableSymbol
      ]);
      let areaPromise = areaResolutionCache.get(areaResolutionKey);
      if (!areaPromise) {
        areaPromise = resolveArea(observation, input, callback.callableSymbol);
        areaResolutionCache.set(areaResolutionKey, areaPromise);
      }
      const area = await areaPromise;
      const directCalls = (callback.effects ?? []).flatMap((effect) => {
        const location = effect.evidence[0];
        return effect.calleeName && location ? [{
          symbol: effect.calleeOwner
            ? `${effect.calleeOwner}::${effect.calleeName}`
            : effect.calleeName,
          callSite: {
            path: location.path,
            startLine: location.range.startLine,
            endLine: location.range.endLine,
            calleeName: effect.calleeName,
            ...(effect.calleeOwner
              ? { receiverHint: effect.calleeOwner }
              : {})
          }
        }] : [];
      });
      const traceRequests: readonly {
        readonly symbol: string;
        readonly callSite?: {
          readonly path: string;
          readonly startLine: number;
          readonly endLine: number;
          readonly calleeName: string;
        };
      }[] = directCalls.length > 0
        ? directCalls
        : [{ symbol: callback.callableSymbol }];
      const traces = homeGraph
        ? await Promise.all(traceRequests.map(async (request) => {
          const traceKey = JSON.stringify(request);
          let tracePromise = traceCache.get(traceKey);
          if (!tracePromise) {
            tracePromise = homeGraph.traceCallback({
              callbackSymbol: request.symbol,
              areaCandidates: area.areaCandidates,
              maxDepth,
              maxVisitedSymbols,
              ...(request.callSite ? { callSite: request.callSite } : {})
            });
            traceCache.set(traceKey, tracePromise);
          }
          return tracePromise;
        }))
        : [];
      const trace = {
        effects: traces.flatMap((item) => item.effects),
        truncated: traces.some((item) => item.truncated),
        visitedSymbols: traces.reduce((sum, item) => sum + item.visitedSymbols, 0)
      };
      const materialized = materializeEffects(
        [...(callback.effects ?? []), ...trace.effects],
        area.areaRef ? areaByRef.get(area.areaRef) : undefined,
        knownAreaRefs
      );
      const diagnostics: InteractionCandidateDiagnostic[] = [
        ...area.diagnostics,
        ...materialized.diagnostics,
        ...(!api.registryMatched ? [{
          code: "UNKNOWN_INTERACTION_API" as const,
          message: `Interaction API is not a resolved public framework contract: ${api.bindingApi}`,
          evidence: observation.evidence
        }] : []),
        ...(trigger === "unknown" ? [{
          code: "UNKNOWN_TRIGGER" as const,
          message: "Callback trigger requires Agent classification",
          evidence: callback.evidence ?? observation.evidence
        }] : []),
        ...(trace.truncated ? [{
          code: "CALLBACK_FLOW_LIMIT" as const,
          message: `HomeGraph trace reached its budget after ${trace.visitedSymbols} symbols`,
          evidence: callback.evidence ?? observation.evidence
        }] : []),
        ...(materialized.effects.length === 0 ? [{
          code: "EFFECT_UNRESOLVED" as const,
          message: "Callback has no classified effect sink",
          evidence: callback.evidence ?? observation.evidence
        }] : []),
        ...(observation.control.properties ?? []).flatMap((property) =>
          property.status === "unresolved" ? [{
            code: "CONTROL_PROPERTY_UNRESOLVED" as const,
            message: `${property.property}: ${property.message}`,
            evidence: property.evidence
          }] : []
        )
      ];
      const evidence = mergeLocations(
        observation.evidence,
        callback.evidence ?? [],
        materialized.effects.flatMap((effect) => effect.evidence)
      );
      const candidateKey = createInteractionCandidateKey({
        caseId: input.caseId,
        areaRefs: area.areaCandidates,
        observationKey: observation.semanticKey,
        controlKey: observation.control.semanticKey,
        callbackKey: callback.semanticKey,
        trigger
      });
      const confidence = lowestConfidence(
        area.confidence,
        api.registryMatched ? "high" : "medium",
        materialized.allDeterministic ? "high" : "low"
      );
      const interaction: InteractionCandidate["interaction"] = {
        ...(area.areaRef ? { areaRef: area.areaRef } : {}),
        areaCandidates: area.areaCandidates,
        control: {
          semanticKey: observation.control.semanticKey,
          kind: observation.control.kind ?? api.elementType ?? "interactive-control",
          framework: observation.framework,
          ...(observation.control.visibleText
            ? { visibleText: observation.control.visibleText }
            : {}),
          ...(observation.control.contentDescription
            ? { contentDescription: observation.control.contentDescription }
            : {}),
          ...(observation.control.associatedLabel
            ? { associatedLabel: observation.control.associatedLabel }
            : {}),
          ...(observation.control.resourceId
            ? { resourceId: observation.control.resourceId }
            : {}),
          ...(observation.control.symbol
            ? { symbol: observation.control.symbol }
            : {}),
          ...(observation.control.properties
            ? { properties: observation.control.properties }
            : {})
        },
        action: {
          semanticKey: callback.semanticKey,
          trigger,
          bindingApi: api.bindingApi,
          callableSymbol: callback.callableSymbol,
          callbackKind: callback.callbackKind,
          conditions: callback.conditions ?? [],
          effects: materialized.effects
        },
        ...(
          materialized.effects.length === 1 && materialized.effects[0]?.utgEdgeRef
            ? { utgEdgeRef: materialized.effects[0].utgEdgeRef }
            : {}
        )
      };
      const candidate: InteractionCandidate = {
        contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
        candidateKey,
        sourceRecordKey: observation.semanticKey,
        observationKey: observation.semanticKey,
        framework: observation.framework,
        interaction,
        identityAnchors: deriveInteractionIdentityAnchors(interaction, evidence),
        evidence,
        confidence,
        ...(observation.sharedScopeKey
          ? { sharedScopeKey: observation.sharedScopeKey }
          : {}),
        diagnostics
      };
      const previous = candidateByKey.get(candidateKey);
      candidateByKey.set(
        candidateKey,
        previous ? mergeCandidates(previous, candidate) : candidate
      );
    }
  }
  return [...candidateByKey.values()].sort((left, right) =>
    compareText(left.candidateKey, right.candidateKey)
  );
}
