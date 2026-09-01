import type {
  GapAuditArtifact,
  GapAuditCandidate,
  ReqModelArtifact,
  SemanticCandidateStatus
} from "../contracts/index.ts";

export interface GapAuditLinks {
  readonly byFeature: ReadonlyMap<string, readonly GapAuditCandidate[]>;
  readonly byArea: ReadonlyMap<string, readonly GapAuditCandidate[]>;
}

const linkedStatuses: ReadonlySet<SemanticCandidateStatus> = new Set([
  "unresolved",
  "limited"
]);

function addToBucket(
  buckets: Map<string, Map<string, GapAuditCandidate>>,
  ownerId: string,
  candidate: GapAuditCandidate
): void {
  const bucket = buckets.get(ownerId) ?? new Map<string, GapAuditCandidate>();
  bucket.set(candidate.id, candidate);
  buckets.set(ownerId, bucket);
}

function toReadonlyMap(
  buckets: ReadonlyMap<string, Map<string, GapAuditCandidate>>
): ReadonlyMap<string, readonly GapAuditCandidate[]> {
  return new Map(
    [...buckets].map(([ownerId, bucket]) => [ownerId, [...bucket.values()]])
  );
}

/**
 * Pure derivation, no IO: for each unresolved/limited gap-audit candidate,
 * each of its normalizedFactRefs is checked against the Feature it belongs
 * to first (`## unresolved` in agent-render/prompt.ts), and only falls back
 * to the owning Area when that ref hits no Feature's supportRefs — an
 * Area's supportRefs is a superset that already includes every one of its
 * Features' facts (see src/analysis/req-model/build.ts), so a fact that
 * reaches this fallback is necessarily Area-own (component/container-
 * binding), never a Feature fact this loop simply hasn't visited yet.
 */
export function linkGapAuditToReqModel(
  reqModel: ReqModelArtifact,
  gapAudit: GapAuditArtifact
): GapAuditLinks {
  const factToFeatures = new Map<string, Set<string>>();
  const factToAreas = new Map<string, Set<string>>();
  for (const area of reqModel.areas) {
    for (const factRef of area.supportRefs) {
      const owners = factToAreas.get(factRef) ?? new Set<string>();
      owners.add(area.id);
      factToAreas.set(factRef, owners);
    }
    for (const feature of area.features) {
      for (const factRef of feature.supportRefs) {
        const owners = factToFeatures.get(factRef) ?? new Set<string>();
        owners.add(feature.id);
        factToFeatures.set(factRef, owners);
      }
    }
  }

  const byFeature = new Map<string, Map<string, GapAuditCandidate>>();
  const byArea = new Map<string, Map<string, GapAuditCandidate>>();
  const candidates = gapAudit.categories.flatMap((category) => category.candidates);
  for (const candidate of candidates) {
    if (!linkedStatuses.has(candidate.status)) continue;
    // Resolved StageM interactions enter ReqModel as full facts. Unresolved and
    // limited interactions may still reach Stage2 through this separate audit
    // link, but prompt rendering deliberately projects them to terse source
    // locators rather than presenting the full audit record as a resolved fact.
    for (const factRef of candidate.normalizedFactRefs) {
      const featureIds = factToFeatures.get(factRef);
      if (featureIds !== undefined && featureIds.size > 0) {
        for (const featureId of featureIds) addToBucket(byFeature, featureId, candidate);
        continue;
      }
      const areaIds = factToAreas.get(factRef);
      if (areaIds === undefined) continue;
      for (const areaId of areaIds) addToBucket(byArea, areaId, candidate);
    }
  }

  return {
    byFeature: toReadonlyMap(byFeature),
    byArea: toReadonlyMap(byArea)
  };
}
