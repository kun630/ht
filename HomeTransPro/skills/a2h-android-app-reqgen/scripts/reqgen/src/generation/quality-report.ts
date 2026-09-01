import {
  GENERATION_CONTRACT_VERSION,
  type QualityReportArtifact,
  type ReqModelArtifact
} from "./types.ts";

function increment(target: Map<string, number>, key: string): void {
  target.set(key, (target.get(key) ?? 0) + 1);
}

function normalizedMessage(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function featureHasUnknownEffect(
  feature: ReqModelArtifact["areas"][number]["features"][number],
  unresolvedById: ReadonlyMap<
    string,
    ReqModelArtifact["unresolved"][number]
  >
): boolean {
  const interactionEffects = feature.interactions &&
      feature.interactions.length > 0
    ? feature.interactions.map((interaction) => interaction.effects)
    : [feature.effects];
  if (interactionEffects.some((effects) =>
    effects.length === 0 ||
    effects.some((effect) => effect.kind === "unknown")
  )) return true;

  return feature.unresolvedRefs.some((ref) => {
    const unresolved = unresolvedById.get(ref);
    return unresolved?.impact.includes("req-feature-effect") === true;
  });
}

export function buildQualityReport(
  reqModel: ReqModelArtifact
): QualityReportArtifact {
  const canonicalPathStatus = {
    resolved: 0,
    unreachable: 0,
    unresolved: 0
  };
  let unknownAreaNames = 0;
  let areasWithUnresolved = 0;
  let featureCount = 0;
  let unknownFeatureNames = 0;
  let unknownFeatureEffects = 0;
  let featuresWithUnresolved = 0;
  const unresolvedById = new Map(
    reqModel.unresolved.map((item) => [item.id, item])
  );

  for (const area of reqModel.areas) {
    canonicalPathStatus[area.canonicalPath.status] += 1;
    if (area.displayName.status === "unresolved") unknownAreaNames += 1;
    if (area.unresolvedRefs.length > 0) areasWithUnresolved += 1;
    for (const feature of area.features) {
      featureCount += 1;
      if (feature.displayName.status === "unresolved") {
        unknownFeatureNames += 1;
      }
      if (featureHasUnknownEffect(feature, unresolvedById)) {
        unknownFeatureEffects += 1;
      }
      if (feature.unresolvedRefs.length > 0) {
        featuresWithUnresolved += 1;
      }
    }
  }

  const reasonCounts = new Map<string, number>();
  const impactCounts = new Map<string, number>();
  for (const unresolved of reqModel.unresolved) {
    increment(reasonCounts, unresolved.reasonCode);
    for (const impact of new Set(unresolved.impact)) {
      increment(impactCounts, impact);
    }
  }

  const limitationMessages = new Map<
    string,
    { count: number; criticalCount: number; nonCriticalCount: number }
  >();
  let criticalLimitations = 0;
  const limitations = reqModel.limitations ?? [];
  for (const limitation of limitations) {
    if (limitation.critical) criticalLimitations += 1;
    const message = normalizedMessage(limitation.message);
    const counts = limitationMessages.get(message) ?? {
      count: 0,
      criticalCount: 0,
      nonCriticalCount: 0
    };
    counts.count += 1;
    if (limitation.critical) {
      counts.criticalCount += 1;
    } else {
      counts.nonCriticalCount += 1;
    }
    limitationMessages.set(message, counts);
  }

  const messages = [...limitationMessages]
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([message, counts]) => ({ message, ...counts }));

  return {
    contractVersion: GENERATION_CONTRACT_VERSION,
    artifactKind: "quality-report",
    caseId: reqModel.caseId,
    reqModelSchemaVersion: reqModel.schemaVersion,
    completeness: reqModel.semanticCompleteness ?? "unknown",
    analysisContext: reqModel.analysisContext,
    areas: {
      total: reqModel.areas.length,
      unknownNameCount: unknownAreaNames,
      withUnresolvedCount: areasWithUnresolved,
      canonicalPathStatus
    },
    features: {
      total: featureCount,
      unknownNameCount: unknownFeatureNames,
      unknownEffectCount: unknownFeatureEffects,
      withUnresolvedCount: featuresWithUnresolved
    },
    unresolved: {
      total: reqModel.unresolved.length,
      byReason: [...reasonCounts]
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([reasonCode, count]) => ({ reasonCode, count })),
      byImpact: [...impactCounts]
        .sort(([left], [right]) => left.localeCompare(right, "en"))
        .map(([impact, count]) => ({ impact, count }))
    },
    limitations: {
      total: limitations.length,
      criticalCount: criticalLimitations,
      nonCriticalCount: limitations.length - criticalLimitations,
      uniqueMessageCount: messages.length,
      duplicateMessageCount: limitations.length - messages.length,
      messages
    }
  };
}
