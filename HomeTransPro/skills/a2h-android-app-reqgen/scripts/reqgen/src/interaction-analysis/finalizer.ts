import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import type { SourceKind, SourceLocation } from "../contracts/common.ts";
import type { RawConfidence } from "../contracts/raw-fact.ts";
import type {
  AgentCandidateDecision,
  AgentCitation,
  FinalizedActionPatch,
  FinalizedControlPatch,
  FinalizedInteractionAnalysis,
  InteractionAreaExpected,
  InteractionAreaOutput,
  InteractionAreaSeed,
  InteractionCandidate,
  InteractionDraft,
  InteractionFinalizeDiagnostic,
  InteractionFramework,
  InteractionShardExpected,
  InteractionShardManifest,
  InteractionShardOutput,
  InteractionUnresolved
} from "./contracts.ts";
import { INTERACTION_ANALYSIS_CONTRACT_VERSION } from "./contracts.ts";
import {
  canonicalActionAnchor,
  canonicalControlAnchor,
  createFinalActionId,
  createFinalControlId
} from "./identity.ts";
import {
  parseInteractionAreaOutput,
  parseInteractionShardOutput
} from "./schema.ts";
import { createAgentDiscoveryCandidateKey } from "./stable-key.ts";

export type InteractionShardOutputs =
  | ReadonlyMap<string, unknown>
  | Readonly<Record<string, unknown>>;

export interface FinalizeInteractionShardsInput {
  readonly manifest: InteractionShardManifest;
  readonly areas: readonly InteractionAreaSeed[];
  readonly candidates: readonly InteractionCandidate[];
  readonly outputs: InteractionShardOutputs;
  readonly projectRoot: string;
  readonly sourceFiles: readonly InteractionSourceFileFingerprint[];
  readonly readFile?: (path: string) => Promise<string>;
}

export interface InteractionSourceFileFingerprint {
  readonly path: string;
  readonly sha256: string;
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right, "en");
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareText);
}

function outputFor(outputs: InteractionShardOutputs, taskId: string): unknown {
  const possibleMap = outputs as ReadonlyMap<string, unknown>;
  return typeof possibleMap.get === "function"
    ? possibleMap.get(taskId)
    : (outputs as Readonly<Record<string, unknown>>)[taskId];
}

function sourceKind(file: string): SourceKind {
  if (file.endsWith(".kt")) return "kotlin";
  if (file.endsWith(".java")) return "java";
  if (file.endsWith(".xml")) return "xml";
  return "other";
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

function nonEmptyLocations(
  locations: readonly SourceLocation[]
): [SourceLocation, ...SourceLocation[]] {
  const byKey = new Map(locations.map((location) => [locationKey(location), location]));
  const values = [...byKey.values()].sort((left, right) =>
    compareText(locationKey(left), locationKey(right))
  );
  if (values.length === 0) throw new Error("Finalized interaction has no evidence");
  return values as [SourceLocation, ...SourceLocation[]];
}

async function citationLocations(
  citations: readonly AgentCitation[],
  projectRoot: string,
  sourceFiles: ReadonlySet<string>,
  read: (path: string) => Promise<string>,
  resolveRealPaths: boolean,
  anchorPrefix: string
): Promise<SourceLocation[]> {
  const root = path.resolve(projectRoot);
  const realRoot = resolveRealPaths ? await realpath(root) : root;
  const result: SourceLocation[] = [];
  for (const [index, citation] of citations.entries()) {
    const citationPath = citation.file.replaceAll("\\", "/");
    if (path.isAbsolute(citationPath)) {
      throw new Error(`Citation path must be project-relative: ${citation.file}`);
    }
    const absolute = path.resolve(root, ...citationPath.split("/"));
    const relativePath = path.relative(root, absolute).replaceAll("\\", "/");
    if (
      relativePath === ".." || relativePath.startsWith("../") ||
      path.isAbsolute(relativePath)
    ) throw new Error(`Citation is outside project root: ${citation.file}`);
    if (!sourceFiles.has(relativePath)) {
      throw new Error(`Citation is outside the frozen StageM source census: ${citation.file}`);
    }
    const target = resolveRealPaths ? await realpath(absolute) : absolute;
    const realRelative = path.relative(realRoot, target).replaceAll("\\", "/");
    if (
      realRelative === ".." || realRelative.startsWith("../") ||
      path.isAbsolute(realRelative)
    ) throw new Error(`Citation resolves outside project root: ${citation.file}`);
    const content = (await read(target)).replace(/\r\n?/gu, "\n");
    const lines = content.split("\n");
    if (citation.endLine > lines.length) {
      throw new Error(
        `Citation range exceeds file length: ${citation.file}:${citation.endLine}`
      );
    }
    result.push({
      sourceKind: sourceKind(relativePath),
      path: relativePath,
      anchor: `${anchorPrefix}:${index + 1}`,
      range: { startLine: citation.startLine, endLine: citation.endLine }
    });
  }
  return result;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = sortedUnique(left);
  const b = sortedUnique(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function duplicate(values: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) return value;
    seen.add(value);
  }
  return undefined;
}

function validateDraftScope(
  draft: InteractionDraft,
  expectedAreaRef: string,
  knownAreas: ReadonlySet<string>
): string | undefined {
  if (draft.areaRef !== expectedAreaRef) {
    return `interaction must resolve to Area ${expectedAreaRef}`;
  }
  if (!draft.areaCandidates.includes(expectedAreaRef)) {
    return "resolved Area is missing from areaCandidates";
  }
  if (draft.areaCandidates.some((areaRef) => !knownAreas.has(areaRef))) {
    return "interaction contains an unknown Area candidate";
  }
  if (duplicate(draft.action.conditions.map((item) => item.semanticKey))) {
    return "interaction contains duplicate condition source keys";
  }
  if (duplicate(draft.action.effects.map((item) => item.semanticKey))) {
    return "interaction contains duplicate effect source keys";
  }
  const conditionKeys = new Set(
    draft.action.conditions.map((condition) => condition.semanticKey)
  );
  for (const effect of draft.action.effects) {
    const missing = effect.conditionKeys.find((key) => !conditionKeys.has(key));
    if (missing) return `effect references missing condition ${missing}`;
    if (effect.target?.kind === "area" && !knownAreas.has(effect.target.areaRef)) {
      return `interaction effect references unknown UTG Area ${effect.target.areaRef}`;
    }
    if (effect.utgEdgeRef && !(
      effect.kind === "navigate-area" || effect.kind === "show-surface"
    )) return "non-navigation effect carries a UTG edge reference";
    if (effect.closePolicy && effect.kind !== "close-surface") {
      return "non-close effect carries a close policy";
    }
  }
  // Unknown trigger/effect details are allowed here. The Area task resolves
  // the known Action trigger; remaining unknown fields stay explicitly unknown.
  return undefined;
}

function validateReviewedInteraction(
  draft: InteractionDraft,
  disposition: "accept" | "correct"
): string | undefined {
  if (draft.action.effects.length === 0) {
    return "an included interaction must have at least one source-backed Effect; " +
      "exclude a callback with no observable result";
  }
  if (
    disposition === "accept" &&
    draft.action.effects.some((effect) => effect.kind === "unknown")
  ) {
    return "accept cannot retain an unknown Effect; audit the callback and use correct " +
      "with citations, retaining unknown only when the source truly cannot resolve it";
  }
  return undefined;
}

export interface ValidateInteractionShardOutputInput {
  readonly value: unknown;
  readonly expected: InteractionShardExpected;
  readonly areas: readonly InteractionAreaSeed[];
  readonly candidates: readonly InteractionCandidate[];
  readonly projectRoot: string;
  readonly sourceFiles: readonly InteractionSourceFileFingerprint[];
  readonly readFile?: (path: string) => Promise<string>;
}

export interface ValidatedInteractionShardOutput {
  readonly expected: InteractionShardExpected;
  readonly output: InteractionShardOutput;
  readonly decisionEvidence: ReadonlyMap<string, readonly SourceLocation[]>;
}

/** The shared gate used by check-task, prepare resume, and finalization. */
export async function validateInteractionShardOutput(
  input: ValidateInteractionShardOutputInput
): Promise<ValidatedInteractionShardOutput> {
  const parsed = parseInteractionShardOutput(input.value);
  if (!parsed.success) {
    throw new Error(`Invalid review output: ${parsed.issues.join("; ")}`);
  }
  const output = parsed.data;
  if (
    output.taskId !== input.expected.taskId ||
    output.inputFingerprint !== input.expected.inputFingerprint
  ) throw new Error("Review output task or input fingerprint does not match expected.json");
  const decisionKeys = output.decisions.map((item) => item.candidateKey);
  if (duplicate(decisionKeys)) throw new Error("Review output has duplicate decisions");
  if (!sameSet(decisionKeys, input.expected.candidateKeys)) {
    throw new Error("Review output candidate census does not match expected.json");
  }
  if (
    input.expected.areaRefs.length !== 1 ||
    input.expected.areaRefs[0] !== input.expected.areaRef
  ) throw new Error("Review expected.json is not scoped to exactly one Area");
  const candidateByKey = new Map(input.candidates.map((item) =>
    [item.candidateKey, item]
  ));
  const knownAreas = new Set(input.areas.map((item) => item.areaRef));
  const sourceFiles = new Set(input.sourceFiles.map((item) =>
    item.path.replaceAll("\\", "/")
  ));
  const read = input.readFile ?? ((target: string) => readFile(target, "utf8"));
  const resolveRealPaths = input.readFile === undefined;
  const decisionEvidence = new Map<string, readonly SourceLocation[]>();
  for (const decision of output.decisions) {
    const candidate = candidateByKey.get(decision.candidateKey);
    if (!candidate) throw new Error(`Missing frozen candidate ${decision.candidateKey}`);
    if (decision.disposition === "correct") {
      const corrected = decision.correctedInteraction as InteractionDraft;
      const problem = validateDraftScope(corrected, input.expected.areaRef, knownAreas);
      if (problem) throw new Error(`${decision.candidateKey}: ${problem}`);
      const reviewProblem = validateReviewedInteraction(corrected, "correct");
      if (reviewProblem) throw new Error(`${decision.candidateKey}: ${reviewProblem}`);
      const locations = await citationLocations(
        decision.citations ?? [],
        input.projectRoot,
        sourceFiles,
        read,
        resolveRealPaths,
        `review:${input.expected.taskId}:${decision.candidateKey}`
      );
      decisionEvidence.set(decision.candidateKey, nonEmptyLocations(locations));
    } else if (decision.disposition === "accept") {
      const problem = validateDraftScope(
        candidate.interaction,
        input.expected.areaRef,
        knownAreas
      );
      if (problem) {
        throw new Error(
          `${decision.candidateKey}: accept cannot retain invalid scanner data: ${problem}`
        );
      }
      const reviewProblem = validateReviewedInteraction(candidate.interaction, "accept");
      if (reviewProblem) throw new Error(`${decision.candidateKey}: ${reviewProblem}`);
    }
  }
  return { expected: input.expected, output, decisionEvidence };
}

export interface ValidateInteractionAreaOutputInput {
  readonly value: unknown;
  readonly expected: InteractionAreaExpected;
  readonly reviews: readonly ValidatedInteractionShardOutput[];
  readonly areas: readonly InteractionAreaSeed[];
  readonly candidates: readonly InteractionCandidate[];
  readonly projectRoot: string;
  readonly sourceFiles: readonly InteractionSourceFileFingerprint[];
  readonly readFile?: (path: string) => Promise<string>;
}

export interface ValidatedInteractionAreaOutput {
  readonly expected: InteractionAreaExpected;
  readonly output: InteractionAreaOutput;
  readonly restorationEvidence: ReadonlyMap<string, readonly SourceLocation[]>;
  readonly overrideEvidence: ReadonlyMap<string, readonly SourceLocation[]>;
  readonly discoveryEvidence: ReadonlyMap<string, readonly SourceLocation[]>;
}

export async function validateInteractionAreaOutput(
  input: ValidateInteractionAreaOutputInput
): Promise<ValidatedInteractionAreaOutput> {
  const parsed = parseInteractionAreaOutput(input.value);
  if (!parsed.success) {
    throw new Error(`Invalid Area output: ${parsed.issues.join("; ")}`);
  }
  const output = parsed.data;
  if (
    output.taskId !== input.expected.taskId ||
    output.inputFingerprint !== input.expected.inputFingerprint
  ) throw new Error("Area output task or input fingerprint does not match expected.json");
  if (!sameSet(input.reviews.map((item) => item.expected.taskId), input.expected.reviewTaskIds)) {
    throw new Error("Area task review dependencies are incomplete");
  }
  const decisions = input.reviews.flatMap((review) => review.output.decisions);
  const decisionByKey = new Map(decisions.map((decision) =>
    [decision.candidateKey, decision]
  ));
  if (decisionByKey.size !== decisions.length ||
      !sameSet([...decisionByKey.keys()], input.expected.candidateKeys)) {
    throw new Error("Area task does not receive exactly one review decision per candidate");
  }
  const restorationKeys = output.restorations.map((item) => item.candidateKey);
  if (duplicate(restorationKeys)) throw new Error("Area output has duplicate restorations");
  for (const candidateKey of restorationKeys) {
    if (decisionByKey.get(candidateKey)?.disposition !== "exclude") {
      throw new Error(`Restoration ${candidateKey} is not an excluded review candidate`);
    }
  }
  const overrideKeys = output.overrides.map((item) => item.candidateKey);
  if (duplicate(overrideKeys)) throw new Error("Area output has duplicate candidate overrides");
  for (const candidateKey of overrideKeys) {
    const decision = decisionByKey.get(candidateKey);
    if (!decision) throw new Error(`Override ${candidateKey} is not a review candidate`);
    if (decision.disposition === "exclude") {
      throw new Error(
        `Override ${candidateKey} targets an excluded review candidate; use restoration instead`
      );
    }
    if (restorationKeys.includes(candidateKey)) {
      throw new Error(`Candidate ${candidateKey} cannot be both restored and overridden`);
    }
  }
  const overrideByKey = new Map(output.overrides.map((item) => [item.candidateKey, item]));
  const includedCandidates = decisions.flatMap((decision) =>
    (decision.disposition === "exclude" && !restorationKeys.includes(decision.candidateKey)) ||
      overrideByKey.get(decision.candidateKey)?.disposition === "exclude"
      ? []
      : [decision.candidateKey]
  );
  const discoveryKeys = output.discoveries.map((item) => item.discoveryKey);
  if (duplicate(discoveryKeys)) throw new Error("Area output has duplicate discovery keys");
  const controlKeys = output.controlGroups.map((group) => group.controlGroupKey);
  if (duplicate(controlKeys)) throw new Error("Area output has duplicate Control group keys");
  const controlAnchors = output.controlGroups.map((group) =>
    canonicalControlAnchor(group.identityAnchor)
  );
  if (duplicate(controlAnchors)) {
    throw new Error("Area output has duplicate canonical Control anchors");
  }
  const groupedCandidates: string[] = [];
  const groupedDiscoveries: string[] = [];
  for (const group of output.controlGroups) {
    if (duplicate(group.candidateKeys) || duplicate(group.discoveryKeys)) {
      throw new Error(`Control group ${group.controlGroupKey} has duplicate members`);
    }
    const actionKeys = group.actions.map((action) => action.actionGroupKey);
    if (duplicate(actionKeys)) {
      throw new Error(`Control group ${group.controlGroupKey} has duplicate Action group keys`);
    }
    const actionAnchors = group.actions.map((action) => JSON.stringify([
      action.trigger,
      canonicalActionAnchor(action.identityAnchor)
    ]));
    if (duplicate(actionAnchors)) {
      throw new Error(`Control group ${group.controlGroupKey} has duplicate Action anchors`);
    }
    const actionCandidates = group.actions.flatMap((action) => action.candidateKeys);
    const actionDiscoveries = group.actions.flatMap((action) => action.discoveryKeys);
    if (duplicate(actionCandidates) || !sameSet(actionCandidates, group.candidateKeys)) {
      throw new Error(
        `Control group ${group.controlGroupKey} must assign each candidate to one Action`
      );
    }
    if (duplicate(actionDiscoveries) || !sameSet(actionDiscoveries, group.discoveryKeys)) {
      throw new Error(
        `Control group ${group.controlGroupKey} must assign each discovery to one Action`
      );
    }
    groupedCandidates.push(...group.candidateKeys);
    groupedDiscoveries.push(...group.discoveryKeys);
  }
  if (duplicate(groupedCandidates) || !sameSet(groupedCandidates, includedCandidates)) {
    throw new Error("Area output must place every included candidate in exactly one Control");
  }
  if (duplicate(groupedDiscoveries) || !sameSet(groupedDiscoveries, discoveryKeys)) {
    throw new Error("Area output must place every discovery in exactly one Control");
  }
  const knownAreas = new Set(input.areas.map((item) => item.areaRef));
  const sourceFiles = new Set(input.sourceFiles.map((item) =>
    item.path.replaceAll("\\", "/")
  ));
  const read = input.readFile ?? ((target: string) => readFile(target, "utf8"));
  const resolveRealPaths = input.readFile === undefined;
  const restorationEvidence = new Map<string, readonly SourceLocation[]>();
  for (const restoration of output.restorations) {
    const locations = await citationLocations(
      restoration.citations,
      input.projectRoot,
      sourceFiles,
      read,
      resolveRealPaths,
      `restore:${input.expected.taskId}:${restoration.candidateKey}`
    );
    restorationEvidence.set(restoration.candidateKey, nonEmptyLocations(locations));
  }
  const overrideEvidence = new Map<string, readonly SourceLocation[]>();
  for (const override of output.overrides) {
    if (override.disposition === "correct") {
      const corrected = override.correctedInteraction as InteractionDraft;
      const problem = validateDraftScope(corrected, input.expected.areaRef, knownAreas);
      if (problem) throw new Error(`Override ${override.candidateKey}: ${problem}`);
      const reviewProblem = validateReviewedInteraction(corrected, "correct");
      if (reviewProblem) {
        throw new Error(`Override ${override.candidateKey}: ${reviewProblem}`);
      }
    }
    const locations = await citationLocations(
      override.citations,
      input.projectRoot,
      sourceFiles,
      read,
      resolveRealPaths,
      `override:${input.expected.taskId}:${override.candidateKey}`
    );
    overrideEvidence.set(override.candidateKey, nonEmptyLocations(locations));
  }
  const discoveryEvidence = new Map<string, readonly SourceLocation[]>();
  for (const discovery of output.discoveries) {
    const problem = validateDraftScope(
      discovery.interaction,
      input.expected.areaRef,
      knownAreas
    );
    if (problem) throw new Error(`Discovery ${discovery.discoveryKey}: ${problem}`);
    const locations = await citationLocations(
      discovery.citations,
      input.projectRoot,
      sourceFiles,
      read,
      resolveRealPaths,
      `discovery:${input.expected.taskId}:${discovery.discoveryKey}`
    );
    discoveryEvidence.set(discovery.discoveryKey, nonEmptyLocations(locations));
  }
  return {
    expected: input.expected,
    output,
    restorationEvidence,
    overrideEvidence,
    discoveryEvidence
  };
}

interface EffectiveRecord {
  readonly ref: string;
  readonly draft: InteractionDraft;
  readonly evidence: readonly SourceLocation[];
  readonly confidence: RawConfidence;
  readonly rank: number;
}

const confidenceRank: Readonly<Record<RawConfidence, number>> = {
  low: 0,
  medium: 1,
  high: 2
};

function lowestConfidence(records: readonly EffectiveRecord[]): RawConfidence {
  return records.reduce<RawConfidence>((value, record) =>
    confidenceRank[record.confidence] < confidenceRank[value]
      ? record.confidence
      : value,
  "high");
}

function mergeControl(
  records: readonly EffectiveRecord[],
  semanticKey: string,
  anchor: InteractionAreaOutput["controlGroups"][number]["identityAnchor"]
): InteractionDraft["control"] {
  const ordered = [...records].sort((left, right) =>
    right.rank - left.rank || compareText(left.ref, right.ref)
  );
  const preferred = ordered[0] as EffectiveRecord;
  const properties = new Map<string, NonNullable<InteractionDraft["control"]["properties"]>[number]>();
  for (const record of [...ordered].reverse()) {
    for (const property of record.draft.control.properties ?? []) {
      const previous = properties.get(property.semanticKey);
      if (!previous || property.status === "resolved") {
        properties.set(property.semanticKey, property);
      }
    }
  }
  const first = (field: keyof InteractionDraft["control"]): string | undefined => {
    for (const record of ordered) {
      const value = record.draft.control[field];
      if (typeof value === "string" && value.trim()) return value;
    }
    return undefined;
  };
  const anchorResource = ["resource-id", "preference-key", "menu-id"].includes(
    anchor.kind
  ) ? anchor.value : undefined;
  const framework = first("framework") as InteractionFramework | undefined;
  return {
    semanticKey,
    kind: preferred.draft.control.kind,
    ...(framework ? { framework } : {}),
    ...(first("visibleText") ? { visibleText: first("visibleText") } : {}),
    ...(first("contentDescription")
      ? { contentDescription: first("contentDescription") }
      : {}),
    ...(first("associatedLabel") ? { associatedLabel: first("associatedLabel") } : {}),
    ...(first("resourceId") ?? anchorResource
      ? { resourceId: first("resourceId") ?? anchorResource }
      : {}),
    ...(first("symbol") ? { symbol: first("symbol") } : {}),
    ...(properties.size > 0
      ? {
        properties: [...properties.values()].sort((left, right) =>
          compareText(left.semanticKey, right.semanticKey)
        )
      }
      : {})
  };
}

function effectOutcomeKey(effect: InteractionDraft["action"]["effects"][number]): string {
  return JSON.stringify([
    effect.kind,
    effect.target ?? null,
    effect.stateKey ?? "",
    effect.value ?? null,
    effect.closePolicy ?? "",
    [...effect.conditionKeys].sort(compareText)
  ]);
}

function mergeAction(
  records: readonly EffectiveRecord[],
  semanticKey: string,
  trigger: FinalizedActionPatch["trigger"]
): FinalizedActionPatch {
  const ordered = [...records].sort((left, right) =>
    right.rank - left.rank || compareText(left.ref, right.ref)
  );
  const preferred = ordered[0] as EffectiveRecord;
  const conditions = new Map<string, InteractionDraft["action"]["conditions"][number]>();
  const effects = new Map<string, InteractionDraft["action"]["effects"][number]>();
  for (const record of [...ordered].reverse()) {
    for (const condition of record.draft.action.conditions) {
      conditions.set(condition.semanticKey, condition);
    }
    for (const effect of record.draft.action.effects) {
      const key = effectOutcomeKey(effect);
      const previous = effects.get(key);
      effects.set(key, previous ? {
        ...previous,
        ...effect,
        semanticKey: previous.semanticKey,
        confidence: confidenceRank[previous.confidence] >= confidenceRank[effect.confidence]
          ? previous.confidence
          : effect.confidence,
        evidence: nonEmptyLocations([...previous.evidence, ...effect.evidence])
      } : effect);
    }
  }
  return {
    ...preferred.draft.action,
    semanticKey,
    trigger,
    conditions: [...conditions.values()].sort((left, right) =>
      compareText(left.semanticKey, right.semanticKey)
    ),
    effects: [...effects.values()].sort((left, right) =>
      compareText(effectOutcomeKey(left), effectOutcomeKey(right))
    ),
    candidateRefs: sortedUnique(records.map((record) => record.ref)),
    evidence: nonEmptyLocations(records.flatMap((record) => record.evidence)),
    confidence: lowestConfidence(records)
  };
}

function reconcileNavigation(
  draft: InteractionDraft,
  sourceAreaRef: string,
  areaByRef: ReadonlyMap<string, InteractionAreaSeed>,
  diagnostics: InteractionFinalizeDiagnostic[],
  candidateKey: string
): { readonly draft: InteractionDraft; readonly conflicts: number } {
  const sourceArea = areaByRef.get(sourceAreaRef);
  let conflicts = 0;
  const effects = draft.action.effects.map((effect) => {
    if (
      !(effect.kind === "navigate-area" || effect.kind === "show-surface") ||
      effect.target?.kind !== "area"
    ) return effect;
    const actualMatches = sourceArea?.outgoingLinks.filter((link) =>
      effect.target?.kind === "area" && link.targetAreaRef === effect.target.areaRef
    ) ?? [];
    if (actualMatches.length === 1) {
      return { ...effect, utgEdgeRef: actualMatches[0]?.edgeId };
    }
    conflicts += 1;
    diagnostics.push({
      code: "UTG_NAV_CONFLICT",
      message: actualMatches.length === 0
        ? `Source navigation ${sourceAreaRef} -> ${effect.target.areaRef} has no frozen UTG link`
        : `Source navigation ${sourceAreaRef} -> ${effect.target.areaRef} matches multiple frozen UTG links`,
      candidateKey,
      areaRef: sourceAreaRef
    });
    const { utgEdgeRef: _ignored, ...withoutEdge } = effect;
    return withoutEdge;
  });
  return { draft: { ...draft, action: { ...draft.action, effects } }, conflicts };
}

function unresolvedEntry(
  candidate: InteractionCandidate,
  reasonCode: string,
  message: string
): InteractionUnresolved {
  return {
    candidateKey: candidate.candidateKey,
    areaRefs: candidate.interaction.areaRef
      ? [candidate.interaction.areaRef]
      : candidate.interaction.areaCandidates,
    reasonCode,
    message
  };
}

export async function finalizeInteractionShards(
  input: FinalizeInteractionShardsInput
): Promise<FinalizedInteractionAnalysis> {
  const candidateByKey = new Map(input.candidates.map((candidate) =>
    [candidate.candidateKey, candidate]
  ));
  if (candidateByKey.size !== input.candidates.length ||
      !sameSet([...candidateByKey.keys()], input.manifest.candidateKeys)) {
    throw new Error("Interaction manifest candidate census does not match scanner output");
  }
  const areaByRef = new Map(input.areas.map((area) => [area.areaRef, area]));
  if (areaByRef.size !== input.areas.length) {
    throw new Error("Interaction Area seeds contain duplicate areaRef values");
  }
  if (!sameSet(input.manifest.areaPlans.map((plan) => plan.expected.areaRef), [...areaByRef.keys()])) {
    throw new Error("Interaction manifest must contain exactly one Area task per frozen Area");
  }
  const diagnostics: InteractionFinalizeDiagnostic[] = [];
  const unresolved: InteractionUnresolved[] = [];
  const failedTaskIds = new Set<string>();
  const reviewById = new Map<string, ValidatedInteractionShardOutput>();
  const invalidCandidateReasons = new Map<string, string>();

  for (const plan of input.manifest.shards) {
    try {
      reviewById.set(plan.shardId, await validateInteractionShardOutput({
        value: outputFor(input.outputs, plan.shardId),
        expected: plan.expected,
        areas: input.areas,
        candidates: input.candidates,
        projectRoot: input.projectRoot,
        sourceFiles: input.sourceFiles,
        ...(input.readFile ? { readFile: input.readFile } : {})
      }));
    } catch (error) {
      const message = `Invalid review output: ${error instanceof Error ? error.message : String(error)}`;
      failedTaskIds.add(plan.shardId);
      diagnostics.push({ code: "SHARD_FAILED", message, shardId: plan.shardId });
      for (const candidateKey of plan.expected.candidateKeys) {
        invalidCandidateReasons.set(candidateKey, message);
      }
    }
  }

  const controls: FinalizedControlPatch[] = [];
  const candidateOutcome = new Map<string, "accept" | "correct" | "exclude" | "unresolved">();
  let discoveryAccepted = 0;
  let merged = 0;
  let navConflicts = 0;
  const coverage = new Map<string, "reviewed" | "incomplete">();

  for (const areaPlan of input.manifest.areaPlans) {
    const expected = areaPlan.expected;
    const reviews = expected.reviewTaskIds.flatMap((taskId) => {
      const review = reviewById.get(taskId);
      return review ? [review] : [];
    });
    const dependencyFailure = expected.reviewTaskIds.find((taskId) =>
      !reviewById.has(taskId)
    );
    if (dependencyFailure) {
      coverage.set(expected.areaRef, "incomplete");
      for (const candidateKey of expected.candidateKeys) {
        const candidate = candidateByKey.get(candidateKey) as InteractionCandidate;
        const message = invalidCandidateReasons.get(candidateKey) ??
          `Area reconciliation dependency failed: ${dependencyFailure}`;
        candidateOutcome.set(candidateKey, "unresolved");
        unresolved.push(unresolvedEntry(candidate, "SHARD_FAILED", message));
      }
      continue;
    }
    let area: ValidatedInteractionAreaOutput;
    try {
      area = await validateInteractionAreaOutput({
        value: outputFor(input.outputs, areaPlan.areaTaskId),
        expected,
        reviews,
        areas: input.areas,
        candidates: input.candidates,
        projectRoot: input.projectRoot,
        sourceFiles: input.sourceFiles,
        ...(input.readFile ? { readFile: input.readFile } : {})
      });
    } catch (error) {
      const message = `Invalid Area output: ${error instanceof Error ? error.message : String(error)}`;
      failedTaskIds.add(areaPlan.areaTaskId);
      diagnostics.push({
        code: "SHARD_FAILED",
        message,
        shardId: areaPlan.areaTaskId,
        areaRef: expected.areaRef
      });
      coverage.set(expected.areaRef, "incomplete");
      const decisions = reviews.flatMap((review) => review.output.decisions);
      for (const decision of decisions) {
        const candidate = candidateByKey.get(decision.candidateKey) as InteractionCandidate;
        if (decision.disposition === "exclude") {
          candidateOutcome.set(decision.candidateKey, "exclude");
        } else {
          candidateOutcome.set(decision.candidateKey, "unresolved");
          unresolved.push(unresolvedEntry(candidate, "AREA_RECONCILIATION_FAILED", message));
        }
      }
      continue;
    }

    coverage.set(
      expected.areaRef,
      area.output.coverage.status === "incomplete" ? "incomplete" : "reviewed"
    );
    const decisions = reviews.flatMap((review) => review.output.decisions);
    const decisionByKey = new Map(decisions.map((decision) =>
      [decision.candidateKey, decision]
    ));
    const reviewByCandidate = new Map<string, ValidatedInteractionShardOutput>();
    for (const review of reviews) {
      for (const decision of review.output.decisions) {
        reviewByCandidate.set(decision.candidateKey, review);
      }
    }
    const restorations = new Set(area.output.restorations.map((item) => item.candidateKey));
    const overrides = new Map(area.output.overrides.map((item) => [item.candidateKey, item]));
    const effectiveCandidates = new Map<string, EffectiveRecord>();
    for (const decision of decisions) {
      const candidate = candidateByKey.get(decision.candidateKey) as InteractionCandidate;
      if (decision.disposition === "exclude" && !restorations.has(decision.candidateKey)) {
        candidateOutcome.set(decision.candidateKey, "exclude");
        continue;
      }
      const areaOverride = overrides.get(decision.candidateKey);
      if (areaOverride?.disposition === "exclude") {
        candidateOutcome.set(decision.candidateKey, "exclude");
        continue;
      }
      const review = reviewByCandidate.get(decision.candidateKey) as ValidatedInteractionShardOutput;
      const areaCorrected = areaOverride?.disposition === "correct";
      const reviewCorrected = decision.disposition === "correct";
      const corrected = areaCorrected || reviewCorrected;
      // A cited `correct` decision audits the complete interaction. Treat its
      // draft as authoritative: restoring scanner properties or Effects here
      // would make false-positive scanner facts impossible to remove.
      const draft = areaCorrected
        ? areaOverride.correctedInteraction as InteractionDraft
        : reviewCorrected
          ? decision.correctedInteraction as InteractionDraft
          : candidate.interaction;
      const evidence = areaCorrected
        ? area.overrideEvidence.get(decision.candidateKey) ?? candidate.evidence
        : reviewCorrected
          ? review.decisionEvidence.get(decision.candidateKey) ?? candidate.evidence
          : restorations.has(decision.candidateKey)
            ? area.restorationEvidence.get(decision.candidateKey) ?? candidate.evidence
            : candidate.evidence;
      const reconciled = reconcileNavigation(
        draft,
        expected.areaRef,
        areaByRef,
        diagnostics,
        decision.candidateKey
      );
      navConflicts += reconciled.conflicts;
      effectiveCandidates.set(decision.candidateKey, {
        ref: decision.candidateKey,
        draft: reconciled.draft,
        evidence,
        confidence: candidate.confidence,
        rank: areaCorrected ? 4 : reviewCorrected ? 3 : 2
      });
      candidateOutcome.set(
        decision.candidateKey,
        corrected ? "correct" : "accept"
      );
    }

    const discoveryRecords = new Map<string, EffectiveRecord>();
    // Agent discoveries carry no framework (the Agent writes only the tag name
    // as `kind`); infer it from the frozen Area so a UniApp discovery still
    // gets `framework: "uniapp"` and can fall back to its tag name as a name.
    const inferredFramework = areaByRef.get(expected.areaRef)?.kind === "hybrid-page"
      ? "uniapp" as const
      : undefined;
    for (const discovery of area.output.discoveries) {
      const ref = createAgentDiscoveryCandidateKey({
        caseId: input.manifest.caseId,
        taskId: area.output.taskId,
        discoveryKey: discovery.discoveryKey,
        areaRef: expected.areaRef,
        controlKey: canonicalControlAnchor(discovery.identityAnchors.control),
        actionKey: canonicalActionAnchor(discovery.identityAnchors.action)
      });
      const reconciled = reconcileNavigation(
        discovery.interaction,
        expected.areaRef,
        areaByRef,
        diagnostics,
        ref
      );
      navConflicts += reconciled.conflicts;
      discoveryRecords.set(discovery.discoveryKey, {
        ref,
        draft: inferredFramework && !reconciled.draft.control.framework
          ? {
              ...reconciled.draft,
              control: { ...reconciled.draft.control, framework: inferredFramework }
            }
          : reconciled.draft,
        evidence: area.discoveryEvidence.get(discovery.discoveryKey) ?? [],
        confidence: "medium",
        rank: 1
      });
      discoveryAccepted += 1;
    }

    for (const group of area.output.controlGroups) {
      const groupRecords = [
        ...group.candidateKeys.map((key) => effectiveCandidates.get(key) as EffectiveRecord),
        ...group.discoveryKeys.map((key) => discoveryRecords.get(key) as EffectiveRecord)
      ];
      const controlId = createFinalControlId({
        caseId: input.manifest.caseId,
        areaRef: expected.areaRef,
        anchor: group.identityAnchor
      });
      const actions = group.actions.map((actionGroup) => {
        const records = [
          ...actionGroup.candidateKeys.map((key) =>
            effectiveCandidates.get(key) as EffectiveRecord
          ),
          ...actionGroup.discoveryKeys.map((key) =>
            discoveryRecords.get(key) as EffectiveRecord
          )
        ];
        const actionId = createFinalActionId({
          caseId: input.manifest.caseId,
          controlId,
          trigger: actionGroup.trigger,
          anchor: actionGroup.identityAnchor
        });
        merged += Math.max(0, records.length - 1);
        return mergeAction(records, actionId, actionGroup.trigger);
      }).sort((left, right) => compareText(left.semanticKey, right.semanticKey));
      controls.push({
        areaRef: expected.areaRef,
        control: mergeControl(groupRecords, controlId, group.identityAnchor),
        actions: actions as [FinalizedActionPatch, ...FinalizedActionPatch[]]
      });
    }
  }

  for (const candidate of input.candidates) {
    if (candidateOutcome.has(candidate.candidateKey)) continue;
    candidateOutcome.set(candidate.candidateKey, "unresolved");
    unresolved.push(unresolvedEntry(
      candidate,
      "CANDIDATE_NOT_PLANNED",
      "Candidate was not assigned to a completed Area reconciliation task"
    ));
  }
  const counts = { agentAccepted: 0, corrected: 0, excluded: 0, unresolved: 0 };
  for (const outcome of candidateOutcome.values()) {
    const key = outcome === "accept"
      ? "agentAccepted"
      : outcome === "correct"
        ? "corrected"
        : outcome === "exclude" ? "excluded" : outcome;
    counts[key] += 1;
  }
  const incompleteAreaRefs = input.areas
    .filter((area) => coverage.get(area.areaRef) !== "reviewed")
    .map((area) => area.areaRef).sort(compareText);
  const nonNavDiagnostics = diagnostics.filter((item) => item.code !== "UTG_NAV_CONFLICT");
  return {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    caseId: input.manifest.caseId,
    inputFingerprint: input.manifest.inputFingerprint,
    controls: controls.sort((left, right) => compareText(
      `${left.areaRef}\u0000${left.control.semanticKey}`,
      `${right.areaRef}\u0000${right.control.semanticKey}`
    )),
    unresolved: unresolved.sort((left, right) => compareText(
      left.candidateKey,
      right.candidateKey
    )),
    diagnostics: diagnostics.sort((left, right) => compareText(
      `${left.code}\u0000${left.shardId ?? ""}\u0000${left.candidateKey ?? ""}`,
      `${right.code}\u0000${right.shardId ?? ""}\u0000${right.candidateKey ?? ""}`
    )),
    failedShardIds: [...failedTaskIds].sort(compareText),
    incompleteAreaRefs,
    utgNavConflicts: navConflicts,
    conservation: {
      candidateTotal: input.candidates.length,
      agentAccepted: counts.agentAccepted,
      corrected: counts.corrected,
      merged,
      excluded: counts.excluded,
      unresolved: counts.unresolved,
      discoveryAccepted
    },
    semanticCompleteness:
      failedTaskIds.size > 0 || incompleteAreaRefs.length > 0 ||
      unresolved.length > 0 || nonNavDiagnostics.length > 0
        ? "incomplete-known"
        : "complete"
  };
}
