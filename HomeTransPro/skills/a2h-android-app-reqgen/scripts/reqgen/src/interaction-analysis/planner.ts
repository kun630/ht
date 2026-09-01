import type {
  InteractionAreaPlan,
  InteractionAreaSeed,
  InteractionCandidate,
  InteractionShardManifest,
  InteractionShardPlan
} from "./contracts.ts";
import { INTERACTION_ANALYSIS_CONTRACT_VERSION } from "./contracts.ts";
import { canonicalControlAnchor } from "./identity.ts";
import {
  createInteractionAreaTaskId,
  createInteractionShardId,
  interactionFingerprint
} from "./stable-key.ts";

export interface InteractionShardPlannerOptions {
  readonly maxAreasPerShard?: number;
  readonly maxCandidatesPerShard?: number;
  readonly outputRoot?: string;
}

export interface InteractionShardPlannerInput {
  readonly caseId: string;
  readonly inputFingerprint: string;
  readonly areas: readonly InteractionAreaSeed[];
  readonly candidates: readonly InteractionCandidate[];
  readonly options?: InteractionShardPlannerOptions;
}

export const DEFAULT_MAX_AREAS_PER_INTERACTION_SHARD = 1;
export const DEFAULT_MAX_CANDIDATES_PER_INTERACTION_SHARD = 12;
const ALLOWED_QUERY_COMMANDS = [
  "query-area",
  "query-candidate",
  "query-source"
] as const;

function compareText(left: string, right: string): number {
  return left.localeCompare(right, "en");
}

function sortedUnique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort(compareText);
}

function pathSegment(taskId: string): string {
  const digest = taskId.split("/").at(-1);
  if (!digest) throw new Error(`Invalid interaction task ID: ${taskId}`);
  return digest;
}

/** Compact lookup census shared by task files and scoped queries. */
export function summarizeInteractionCandidate(candidate: InteractionCandidate) {
  return {
    candidateKey: candidate.candidateKey,
    ...(candidate.interaction.areaRef
      ? { resolvedAreaRef: candidate.interaction.areaRef }
      : {}),
    areaCandidateCount: candidate.interaction.areaCandidates.length,
    controlKind: candidate.interaction.control.kind,
    ...(candidate.interaction.control.visibleText ??
      candidate.interaction.control.contentDescription ??
      candidate.interaction.control.associatedLabel
      ? {
        controlLabel: candidate.interaction.control.visibleText ??
          candidate.interaction.control.contentDescription ??
          candidate.interaction.control.associatedLabel
      }
      : {}),
    trigger: candidate.interaction.action.trigger,
    bindingApi: candidate.interaction.action.bindingApi,
    effectKinds: sortedUnique(candidate.interaction.action.effects.map((effect) =>
      effect.kind
    )),
    diagnosticCodes: sortedUnique(candidate.diagnostics.map((item) => item.code)),
    evidence: candidate.evidence.map((item) => ({
      path: item.path,
      startLine: item.range.startLine,
      endLine: item.range.endLine
    }))
  };
}

interface ReviewUnit {
  readonly reviewUnitKey: string;
  readonly controlAnchor: InteractionCandidate["identityAnchors"]["control"];
  readonly candidates: readonly InteractionCandidate[];
}

function assignedArea(
  candidate: InteractionCandidate,
  knownAreas: ReadonlySet<string>
): string | undefined {
  if (candidate.interaction.areaRef && knownAreas.has(candidate.interaction.areaRef)) {
    return candidate.interaction.areaRef;
  }
  const choices = sortedUnique(candidate.interaction.areaCandidates.filter((areaRef) =>
    knownAreas.has(areaRef)
  ));
  if (choices.length === 0) return undefined;
  // Review tasks cannot span Areas. Ambiguous ownership is assigned once and
  // the reviewer either corrects it to this Area or excludes it; it is never
  // duplicated into several reconciliation passes.
  return choices[0] as string;
}

function reviewUnitsFor(
  areaRef: string,
  candidates: readonly InteractionCandidate[]
): ReviewUnit[] {
  const grouped = new Map<string, InteractionCandidate[]>();
  for (const candidate of candidates) {
    const anchor = candidate.identityAnchors.control;
    const canonical = canonicalControlAnchor(anchor);
    // AST fallback anchors may collide for repeated anonymous controls in one
    // owner. Keep those records separate; the Area Agent can still join them.
    const key = anchor.kind === "ast-binding"
      ? `${canonical}\u0000${candidate.sourceRecordKey}`
      : canonical;
    const values = grouped.get(key) ?? [];
    values.push(candidate);
    grouped.set(key, values);
  }
  return [...grouped.entries()].map(([key, values]) => {
    const ordered = values.sort((left, right) =>
      compareText(left.candidateKey, right.candidateKey)
    );
    return {
      reviewUnitKey: interactionFingerprint({
        areaRef,
        controlAnchor: ordered[0]?.identityAnchors.control,
        sourceGroup: key,
        candidateKeys: ordered.map((item) => item.candidateKey)
      }),
      controlAnchor: (ordered[0] as InteractionCandidate).identityAnchors.control,
      candidates: ordered
    };
  }).sort((left, right) => compareText(left.reviewUnitKey, right.reviewUnitKey));
}

function packReviewUnits(
  units: readonly ReviewUnit[],
  maxCandidates: number
): ReviewUnit[][] {
  const batches: ReviewUnit[][] = [];
  let batch: ReviewUnit[] = [];
  let count = 0;
  for (const unit of units) {
    const nextCount = count + unit.candidates.length;
    if (batch.length > 0 && nextCount > maxCandidates) {
      batches.push(batch);
      batch = [];
      count = 0;
    }
    // One Control is atomic even when it exceeds the soft candidate budget.
    batch.push(unit);
    count += unit.candidates.length;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export function planInteractionShards(
  input: InteractionShardPlannerInput
): InteractionShardManifest {
  const maxAreas = input.options?.maxAreasPerShard ??
    DEFAULT_MAX_AREAS_PER_INTERACTION_SHARD;
  const maxCandidates = input.options?.maxCandidatesPerShard ??
    DEFAULT_MAX_CANDIDATES_PER_INTERACTION_SHARD;
  if (maxAreas !== 1) {
    throw new Error("StageM v4 requires maxAreasPerShard=1");
  }
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1) {
    throw new Error("maxCandidatesPerShard must be a positive integer");
  }
  const areaByRef = new Map(input.areas.map((area) => [area.areaRef, area]));
  if (areaByRef.size !== input.areas.length) {
    throw new Error("Interaction Area seeds contain duplicate areaRef values");
  }
  const candidateByKey = new Map(input.candidates.map((candidate) =>
    [candidate.candidateKey, candidate]
  ));
  if (candidateByKey.size !== input.candidates.length) {
    throw new Error("Interaction candidates contain duplicate candidateKey values");
  }
  const knownAreas = new Set(areaByRef.keys());
  const candidatesByArea = new Map<string, InteractionCandidate[]>();
  for (const candidate of input.candidates) {
    const areaRef = assignedArea(candidate, knownAreas);
    // Keep unowned scanner records in the manifest census without forcing
    // them into an unrelated page. Finalize reports CANDIDATE_NOT_PLANNED;
    // every independently owned Area can still complete.
    if (!areaRef) continue;
    const values = candidatesByArea.get(areaRef) ?? [];
    values.push(candidate);
    candidatesByArea.set(areaRef, values);
  }
  const outputRoot = (input.options?.outputRoot ?? "interaction")
    .replaceAll("\\", "/").replace(/\/+$/u, "");
  const reviewPlans: InteractionShardPlan[] = [];
  const reviewIdsByArea = new Map<string, string[]>();

  for (const area of [...input.areas].sort((left, right) =>
    compareText(left.areaRef, right.areaRef)
  )) {
    const areaCandidates = (candidatesByArea.get(area.areaRef) ?? [])
      .sort((left, right) => compareText(left.candidateKey, right.candidateKey));
    for (const units of packReviewUnits(
      reviewUnitsFor(area.areaRef, areaCandidates),
      maxCandidates
    )) {
      const candidates = units.flatMap((unit) => unit.candidates);
      const candidateKeys = candidates.map((candidate) => candidate.candidateKey);
      const shardId = createInteractionShardId({
        caseId: input.caseId,
        areaRefs: [area.areaRef],
        candidateKeys,
        purpose: "candidate-review"
      });
      const fingerprint = interactionFingerprint({
        runInputFingerprint: input.inputFingerprint,
        taskKind: "candidate-review",
        areaRef: area.areaRef,
        candidateKeys,
        reviewUnits: units
      });
      reviewPlans.push({
        shardId,
        expected: {
          contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
          taskKind: "candidate-review",
          taskId: shardId,
          inputFingerprint: fingerprint,
          areaRef: area.areaRef,
          areaRefs: [area.areaRef],
          candidateKeys,
          reviewUnits: units.map((unit) => ({
            reviewUnitKey: unit.reviewUnitKey,
            controlAnchor: unit.controlAnchor,
            candidateKeys: unit.candidates.map((item) => item.candidateKey)
          })),
          allowedUtgEdgeRefs: sortedUnique(area.outgoingLinks.map((link) => link.edgeId)),
          candidateSummaries: candidates.map(summarizeInteractionCandidate),
          allowedQueryCommands: ALLOWED_QUERY_COMMANDS,
          outputPath: `${outputRoot}/review-${pathSegment(shardId)}/output.json`
        }
      });
      const ids = reviewIdsByArea.get(area.areaRef) ?? [];
      ids.push(shardId);
      reviewIdsByArea.set(area.areaRef, ids);
    }
  }

  const areaPlans: InteractionAreaPlan[] = [...input.areas]
    .sort((left, right) => compareText(left.areaRef, right.areaRef))
    .map((area) => {
      const reviewTaskIds = sortedUnique(reviewIdsByArea.get(area.areaRef) ?? []);
      const candidateKeys = (candidatesByArea.get(area.areaRef) ?? [])
        .map((candidate) => candidate.candidateKey).sort(compareText);
      const areaTaskId = createInteractionAreaTaskId({
        caseId: input.caseId,
        areaRef: area.areaRef,
        reviewTaskIds
      });
      return {
        areaTaskId,
        expected: {
          contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
          taskKind: "area-reconciliation",
          taskId: areaTaskId,
          inputFingerprint: interactionFingerprint({
            runInputFingerprint: input.inputFingerprint,
            taskKind: "area-reconciliation",
            areaRef: area.areaRef,
            candidateKeys,
            reviewTaskIds
          }),
          areaRef: area.areaRef,
          candidateKeys,
          reviewTaskIds,
          allowedUtgEdgeRefs: sortedUnique(area.outgoingLinks.map((link) => link.edgeId)),
          outputPath: `${outputRoot}/area-${pathSegment(areaTaskId)}/output.json`
        }
      };
    });

  return {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    caseId: input.caseId,
    inputFingerprint: input.inputFingerprint,
    candidateKeys: [...candidateByKey.keys()].sort(compareText),
    shards: reviewPlans.sort((left, right) => compareText(left.shardId, right.shardId)),
    areaPlans
  };
}
