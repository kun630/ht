import {
  lstat,
  mkdtemp,
  rm
} from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

import { loadUtgWorkspace } from "../connector/utg-inbound.ts";
import {
  RUN_CONTRACT_VERSION,
  defineDiagnostic,
  type AnalysisRunReport,
  type Diagnostic,
  type RunArtifact,
  type SemanticCompleteness
} from "../contracts/index.ts";
import {
  finalizeInteractionShards,
  interactionFingerprint,
  type FinalizedInteractionAnalysis,
  type InteractionAreaSeed,
  type InteractionCandidate,
  type InteractionFinalizeDiagnostic,
  type InteractionShardManifest
} from "../interaction-analysis/index.ts";
import { writeDeterministicGenerationArtifacts } from "../generation/index.ts";
import {
  publishStagedArtifacts,
  writeJsonArtifact
} from "../pipeline/output.ts";
import { openHomeGraphIndex } from "../source-index/homegraph.ts";
import { validateReqModel } from "../validation/index.ts";
import {
  assembleStageM,
  type AssembledStageMArtifacts,
  type StageMAssemblyStatistics
} from "./assemble.ts";
import type {
  StageMFinalizeOptions,
  StageMFinalizeResult,
  StageMInputManifest
} from "./contracts.ts";
import {
  collectStageMSourceFiles,
  readJsonFile,
  resolveStoredPath
} from "./io.ts";
import {
  IMPORTED_UTG_FILENAME,
  INTERACTION_DIRECTORY,
  loadStageMInputManifest,
  stageMInputFingerprint
} from "./prepare.ts";

const PUBLISHED_FILENAMES = [
  "source-facts.json",
  "area-graph.json",
  "gap-audit.json",
  "req-model.json",
  "name-traceability.json",
  "generation",
  "interaction/finalized.json",
  "run-report.json"
] as const;

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function sameJson(left: unknown, right: unknown): boolean {
  return interactionFingerprint(left) === interactionFingerprint(right);
}

function assertPreparedFingerprint(
  value: unknown,
  expected: string,
  label: string
): void {
  if (interactionFingerprint(value) !== expected) {
    throw new Error(`${label} changed after StageM prepare`);
  }
}

function resolveRunChild(runDirectory: string, storedPath: string): string {
  const root = resolve(runDirectory);
  const target = resolve(root, ...storedPath.replaceAll("\\", "/").split("/"));
  const child = relative(root, target).split(sep).join("/");
  if (child === ".." || child.startsWith("../") || child.length === 0) {
    throw new Error(`Agent output path is outside the StageM run: ${storedPath}`);
  }
  return target;
}

async function loadShardOutputs(
  runDirectory: string,
  manifest: InteractionShardManifest
): Promise<ReadonlyMap<string, unknown>> {
  const outputs = new Map<string, unknown>();
  for (const plan of manifest.shards) {
    const path = resolveRunChild(runDirectory, plan.expected.outputPath);
    if (!await exists(path)) continue;
    try {
      outputs.set(plan.shardId, await readJsonFile(path));
    } catch (error) {
      // A broken worker answer is a failed semantic shard, not a reason to
      // discard valid answers and deterministic facts from every other Area.
      outputs.set(plan.shardId, {
        invalidAgentOutput: error instanceof Error ? error.message : String(error)
      });
    }
  }
  for (const plan of manifest.areaPlans) {
    const path = resolveRunChild(runDirectory, plan.expected.outputPath);
    if (!await exists(path)) continue;
    try {
      outputs.set(plan.areaTaskId, await readJsonFile(path));
    } catch (error) {
      outputs.set(plan.areaTaskId, {
        invalidAgentOutput: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return outputs;
}

function withPrepareDiagnostics(
  analysis: FinalizedInteractionAnalysis,
  input: StageMInputManifest,
  areas: readonly InteractionAreaSeed[]
): FinalizedInteractionAnalysis {
  if (input.prepareDiagnostics.length === 0) return analysis;
  const extraDiagnostics: InteractionFinalizeDiagnostic[] = [];
  const failed = new Set(analysis.failedShardIds);
  const incomplete = new Set(analysis.incompleteAreaRefs);
  for (const item of input.prepareDiagnostics) {
    const id = `prepare:tree-sitter:${item.path}`;
    failed.add(id);
    const matchingAreas = areas.filter((area) => area.sourceAnchors.some((anchor) =>
      anchor.path.replaceAll("\\", "/") === item.path.replaceAll("\\", "/")
    ));
    matchingAreas.forEach((area) => incomplete.add(area.areaRef));
    extraDiagnostics.push({
      code: "SHARD_FAILED",
      shardId: id,
      message: `Tree-sitter did not parse ${item.path}: ${item.message}`,
      ...(matchingAreas.length === 1 ? { areaRef: matchingAreas[0]?.areaRef } : {})
    });
  }
  return {
    ...analysis,
    diagnostics: [...analysis.diagnostics, ...extraDiagnostics],
    failedShardIds: [...failed].sort((left, right) => left.localeCompare(right, "en")),
    incompleteAreaRefs: [...incomplete].sort((left, right) =>
      left.localeCompare(right, "en")
    ),
    semanticCompleteness: "incomplete-known"
  };
}

function reportDiagnostics(
  interactions: FinalizedInteractionAnalysis
): readonly Diagnostic[] {
  return interactions.diagnostics.map((item, index) => defineDiagnostic({
    id: `stagem:${interactionFingerprint([index, item]).slice(0, 24)}`,
    code: item.code,
    stage: "normalize",
    message: item.message,
    remediation: item.code === "UTG_NAV_CONFLICT"
      ? "保留该交互语义，并在上游 UTG 修正后重新运行 StageM。"
      : "查看对应 shard output、源码证据和 gap-audit 后补充或修正 Agent 结果。",
    ...(item.areaRef ? { entityKey: item.areaRef } : {}),
    details: {
      ...(item.shardId ? { shardId: item.shardId } : {}),
      ...(item.candidateKey ? { candidateKey: item.candidateKey } : {})
    },
    disposition: "continue",
    severity: "warning",
    category: "source-quality"
  }));
}

function finalReport(
  input: StageMInputManifest,
  interactions: FinalizedInteractionAnalysis,
  statistics: StageMAssemblyStatistics,
  semanticCompleteness: SemanticCompleteness,
  artifacts: readonly RunArtifact[],
  startedAt: string,
  completedAt: string
): AnalysisRunReport {
  const base = {
    contractVersion: RUN_CONTRACT_VERSION,
    runId: `stagem-${input.inputFingerprint.slice(0, 20)}`,
    caseId: input.caseId,
    target: input.analysisContext,
    analyzerVersion: "stagem/utg-interaction-v4",
    startedAt,
    completedAt,
    artifacts,
    diagnostics: reportDiagnostics(interactions),
    semanticCompleteness,
    metadata: {
      inputFingerprint: input.inputFingerprint,
      utgAreas: statistics.areas,
      utgLinks: statistics.utgLinks,
      utgLinksWithEvidence: statistics.utgLinksWithEvidence,
      interactionCandidates: interactions.conservation.candidateTotal,
      failedAgentShards: interactions.failedShardIds.length,
      incompleteAreas: interactions.incompleteAreaRefs.length,
      utgNavConflicts: interactions.utgNavConflicts,
      unresolvedPathAreas: statistics.unresolvedPathAreas
    },
    status: "succeeded" as const,
    completedStage: "validate" as const
  };
  return { ...base, publishable: true as const };
}

function assembledCompleteness(
  assembled: AssembledStageMArtifacts
): SemanticCompleteness {
  const values: SemanticCompleteness[] = [
    assembled.sourceFacts.semanticCompleteness ?? "complete",
    assembled.areaGraph.semanticCompleteness ?? "complete",
    assembled.areaGraphArtifact.semanticCompleteness ?? "complete",
    assembled.reqModel.semanticCompleteness ?? "complete",
    assembled.gapAudit.semanticCompleteness
  ];
  if (new Set(values).size !== 1) {
    throw new Error(
      `Assembled StageM artifacts disagree on semantic completeness: ${values.join(", ")}`
    );
  }
  return values[0] as SemanticCompleteness;
}

async function verifyFrozenInputs(inputDirectory: string): Promise<{
  readonly input: StageMInputManifest;
  readonly sourceRoot: string;
  readonly utg: Awaited<ReturnType<typeof loadUtgWorkspace>>;
  readonly areas: readonly InteractionAreaSeed[];
  readonly candidates: readonly InteractionCandidate[];
  readonly shardManifest: InteractionShardManifest;
}> {
  const input = await loadStageMInputManifest(inputDirectory);
  const sourceRoot = resolveStoredPath(inputDirectory, input.sourceRoot);
  const utgWorkspace = resolveStoredPath(inputDirectory, input.utgWorkspace);
  const [utg, sourceFiles, importedUtg, areasValue, candidatesValue, shardValue] =
    await Promise.all([
      loadUtgWorkspace(utgWorkspace),
      collectStageMSourceFiles(sourceRoot),
      readJsonFile(join(inputDirectory, IMPORTED_UTG_FILENAME)),
      readJsonFile(join(inputDirectory, INTERACTION_DIRECTORY, "areas.json")),
      readJsonFile(join(inputDirectory, INTERACTION_DIRECTORY, "candidates.json")),
      readJsonFile(join(inputDirectory, INTERACTION_DIRECTORY, "manifest.json"))
    ]);
  if (!sameJson(utg.hashes, input.utgHashes) || !sameJson(importedUtg, utg)) {
    throw new Error("Frozen UTG inputs changed after StageM prepare");
  }
  const currentFiles = sourceFiles.map(({ path, language, sha256 }) => ({
    path,
    language,
    sha256
  }));
  if (!sameJson(currentFiles, input.sourceFiles)) {
    throw new Error("Production source files changed after StageM prepare");
  }
  assertPreparedFingerprint(
    importedUtg,
    input.preparedArtifacts.importedUtg,
    IMPORTED_UTG_FILENAME
  );
  assertPreparedFingerprint(
    areasValue,
    input.preparedArtifacts.areas,
    "interaction/areas.json"
  );
  assertPreparedFingerprint(
    candidatesValue,
    input.preparedArtifacts.candidates,
    "interaction/candidates.json"
  );
  assertPreparedFingerprint(
    shardValue,
    input.preparedArtifacts.shardManifest,
    "interaction/manifest.json"
  );
  let homeGraphFingerprint: string | undefined;
  if (input.providers.homeGraph.status === "succeeded") {
    if (!input.homeGraph) {
      throw new Error("StageM manifest is missing successful HomeGraph verification");
    }
    const databasePath = resolveStoredPath(inputDirectory, input.homeGraphDatabase);
    const homeGraph = await openHomeGraphIndex({ sourceRoot, databasePath });
    try {
      if (homeGraph.verification.fingerprint !== input.homeGraph.fingerprint) {
        throw new Error("HomeGraph index changed after StageM prepare");
      }
      homeGraphFingerprint = homeGraph.verification.fingerprint;
    } finally {
      homeGraph.close();
    }
  }
  const recomputedFingerprint = stageMInputFingerprint({
    contractVersion: input.contractVersion,
    caseId: input.caseId,
    analysisContext: input.analysisContext,
    utgHashes: utg.hashes,
    ...(homeGraphFingerprint ? { homeGraphFingerprint } : {}),
    providers: input.providers,
    sourceFiles: currentFiles,
    scanning: input.scanning,
    planning: input.planning
  });
  if (recomputedFingerprint !== input.inputFingerprint) {
    throw new Error("StageM input fingerprint no longer matches frozen inputs");
  }
  return {
    input,
    sourceRoot,
    utg,
    areas: areasValue as readonly InteractionAreaSeed[],
    candidates: candidatesValue as readonly InteractionCandidate[],
    shardManifest: shardValue as InteractionShardManifest
  };
}

export async function finalizeStageM(
  options: StageMFinalizeOptions
): Promise<StageMFinalizeResult> {
  const inputDirectory = resolve(options.inputDirectory);
  const startedAt = new Date().toISOString();
  const frozen = await verifyFrozenInputs(inputDirectory);
  const outputs = await loadShardOutputs(inputDirectory, frozen.shardManifest);
  const baseInteractions = await finalizeInteractionShards({
    manifest: frozen.shardManifest,
    areas: frozen.areas,
    candidates: frozen.candidates,
    outputs,
    projectRoot: frozen.sourceRoot,
    sourceFiles: frozen.input.sourceFiles
  });
  const interactions = withPrepareDiagnostics(
    baseInteractions,
    frozen.input,
    frozen.areas
  );
  const assembled = assembleStageM({
    caseId: frozen.input.caseId,
    analysisContext: frozen.input.analysisContext,
    utg: frozen.utg,
    interactions,
    sourceAvailability: {
      treeSitter: frozen.input.providers.scanner.status === "succeeded" &&
        frozen.input.sourceFiles.some((file) =>
          file.language === "kotlin" || file.language === "java"
        ),
      homeGraph: frozen.input.providers.homeGraph.status === "succeeded"
    },
    runId: `stagem-${frozen.input.inputFingerprint.slice(0, 20)}`
  });
  const validation = validateReqModel(
    assembled.reqModel,
    assembled.areaGraph,
    assembled.sourceFacts
  );
  if (!validation.ok) {
    throw new Error(
      `StageM ReqModel validation failed: ${validation.issues.map((item) =>
        `${item.code}@${item.path}: ${item.message}`
      ).join("; ")}`
    );
  }

  const staging = await mkdtemp(join(inputDirectory, ".stagem-publish-"));
  try {
    const artifacts: RunArtifact[] = [];
    const interactionArtifact = await writeJsonArtifact(
      join(staging, INTERACTION_DIRECTORY),
      "finalized.json",
      "interaction-analysis",
      interactions
    );
    artifacts.push({
      ...interactionArtifact,
      relativePath: `${INTERACTION_DIRECTORY}/${interactionArtifact.relativePath}`
    });
    artifacts.push(await writeJsonArtifact(
      staging,
      "source-facts.json",
      "source-facts",
      assembled.sourceFacts
    ));
    artifacts.push(await writeJsonArtifact(
      staging,
      "area-graph.json",
      "area-graph",
      assembled.areaGraphArtifact
    ));
    artifacts.push(await writeJsonArtifact(
      staging,
      "gap-audit.json",
      "gap-audit",
      assembled.gapAudit
    ));
    artifacts.push(await writeJsonArtifact(
      staging,
      "req-model.json",
      "req-model",
      assembled.reqModel
    ));
    const generated = await writeDeterministicGenerationArtifacts(staging, {
      source: assembled.sourceFacts,
      graph: assembled.areaGraph,
      reqModel: assembled.reqModel
    });
    artifacts.push(...generated.artifacts);
    const report = finalReport(
      frozen.input,
      interactions,
      assembled.statistics,
      assembledCompleteness(assembled),
      artifacts,
      startedAt,
      new Date().toISOString()
    );
    await writeJsonArtifact(staging, "run-report.json", "run-report", report);
    await publishStagedArtifacts(staging, inputDirectory, PUBLISHED_FILENAMES);
    return {
      outputDirectory: inputDirectory,
      report,
      interactions,
      statistics: assembled.statistics
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
