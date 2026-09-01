import { lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadUtgWorkspace } from "../connector/utg-inbound.ts";
import type { AnalysisContext } from "../contracts/artifact.ts";
import {
  DEFAULT_MAX_AREAS_PER_INTERACTION_SHARD,
  DEFAULT_MAX_CANDIDATES_PER_INTERACTION_SHARD,
  interactionFingerprint,
  planInteractionShards,
  scanInteractionCandidates,
  scanUniAppInteractions,
  scanTreeSitterInteractions,
  scanXmlInteractionSources,
  isUniAppTopology,
  createAndroidResourceResolver,
  enrichAndroidPreferenceInteractions,
  validateInteractionAreaOutput,
  validateInteractionShardOutput,
  type InteractionAreaPlan,
  type InteractionAreaSeed,
  type InteractionCandidate,
  type InteractionShardPlan,
  type ValidatedInteractionShardOutput,
  type SourceInteractionObservation
} from "../interaction-analysis/index.ts";
import {
  HomeGraphIndexError,
  openHomeGraphIndex
} from "../source-index/homegraph.ts";
import {
  STAGEM_INPUT_CONTRACT_VERSION,
  type StageMInputManifest,
  type StageMPrepareOptions,
  type StageMPrepareResult,
  type StageMProviderStatus,
  type StageMSourceFileFingerprint,
  type StageMSourceLanguage
} from "./contracts.ts";
import {
  collectStageMSourceFiles,
  readJsonFile,
  storedRelativePath,
  writeJsonFile,
  writeTextFile
} from "./io.ts";
import { interactionAreaSeeds, uniqueAreaBySourcePath } from "./seeds.ts";
import {
  renderInteractionAreaTask,
  renderInteractionTask
} from "./task.ts";

export const STAGEM_INPUT_FILENAME = "stagem-input.json" as const;
export const IMPORTED_UTG_FILENAME = "imported-utg.json" as const;
export const INTERACTION_DIRECTORY = "interaction" as const;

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

function nonBlank(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${field} must not be blank`);
  return normalized;
}

function analysisContext(options: StageMPrepareOptions): AnalysisContext {
  return {
    applicationModule: nonBlank(options.applicationModule, "applicationModule"),
    buildVariant: nonBlank(options.configuration, "configuration"),
    resourceConfiguration: {
      locale: "und",
      orientation: "unspecified",
      uiMode: "unspecified"
    }
  };
}

function isProviderStatus(value: unknown): value is StageMProviderStatus {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.status === "succeeded") return true;
  if (record.status === "failed") {
    return typeof record.code === "string" && typeof record.message === "string";
  }
  if (record.status === "skipped") {
    return typeof record.reasonCode === "string" &&
      typeof record.message === "string";
  }
  return false;
}

function assertInputManifest(value: unknown): asserts value is StageMInputManifest {
  const record = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  const prepared = record?.preparedArtifacts;
  const planning = record?.planning;
  const scanning = record?.scanning;
  const providers = record?.providers;
  const providerRecord = providers !== null && typeof providers === "object" &&
    !Array.isArray(providers)
    ? providers as Record<string, unknown>
    : undefined;
  const scanningRecord = scanning !== null && typeof scanning === "object" &&
    !Array.isArray(scanning)
    ? scanning as Record<string, unknown>
    : undefined;
  const homeGraphStatus = providerRecord?.homeGraph;
  if (
    record === undefined ||
    record.contractVersion !== STAGEM_INPUT_CONTRACT_VERSION ||
    record.artifactKind !== "stagem-input" ||
    typeof record.inputFingerprint !== "string" ||
    typeof record.homeGraphDatabase !== "string" ||
    !isProviderStatus(homeGraphStatus) ||
    !isProviderStatus(providerRecord?.scanner) ||
    (homeGraphStatus.status === "succeeded") !==
      (record.homeGraph !== undefined) ||
    prepared === null || typeof prepared !== "object" || Array.isArray(prepared) ||
    ["importedUtg", "areas", "candidates", "shardManifest"].some((key) =>
      typeof (prepared as Record<string, unknown>)[key] !== "string"
    ) ||
    planning === null || typeof planning !== "object" || Array.isArray(planning) ||
    (planning as Record<string, unknown>).version !== "area-review-v1" ||
    typeof (planning as Record<string, unknown>).maxAreasPerShard !== "number" ||
    typeof (planning as Record<string, unknown>).maxCandidatesPerShard !== "number" ||
    ![
      "interaction-scan-v8",
      "interaction-scan-v9",
      "interaction-scan-v10"
    ].includes(
      String(scanningRecord?.version)
    ) ||
    scanningRecord?.maxCallbackDepth !== 8 ||
    scanningRecord.maxVisitedSymbols !== 256
  ) {
    throw new Error(`${STAGEM_INPUT_FILENAME} has an unsupported contract`);
  }
}

async function assertRunDirectoryOwnership(
  outputDirectory: string,
  inputFingerprint: string
): Promise<void> {
  await mkdir(outputDirectory, { recursive: true });
  const manifestPath = join(outputDirectory, STAGEM_INPUT_FILENAME);
  if (await exists(manifestPath)) {
    const existing = await readJsonFile(manifestPath);
    assertInputManifest(existing);
    if (existing.inputFingerprint !== inputFingerprint) {
      throw new Error(
        "StageM output directory belongs to different frozen inputs or provider results"
      );
    }
    return;
  }
  const entries = await readdir(outputDirectory);
  if (entries.length > 0) {
    throw new Error(
      "StageM output directory is non-empty and has no stagem-input.json ownership manifest"
    );
  }
}

async function parseSourceInteractions(
  files: Awaited<ReturnType<typeof collectStageMSourceFiles>>,
  areaByPath: ReadonlyMap<string, string>,
  areas: readonly InteractionAreaSeed[]
): Promise<{
  readonly observations: readonly SourceInteractionObservation[];
  readonly failures: StageMInputManifest["prepareDiagnostics"];
}> {
  const observations: SourceInteractionObservation[] = [];
  const failures: StageMInputManifest["prepareDiagnostics"][number][] = [];
  const codeFiles = files.filter((file) =>
    file.language === "java" || file.language === "kotlin"
  );
  for (let offset = 0; offset < codeFiles.length; offset += 8) {
    const batch = codeFiles.slice(offset, offset + 8);
    const parsed = await Promise.all(batch.map(async (file) => {
      try {
        return {
          observations: await scanTreeSitterInteractions([{
            path: file.path,
            language: file.language as "kotlin" | "java",
            source: file.source,
            ...(areaByPath.get(file.path)
              ? { explicitAreaRef: areaByPath.get(file.path) }
              : {})
          }])
        };
      } catch (error) {
        return {
          failure: {
            code: "TREE_SITTER_PARSE_FAILED" as const,
            path: file.path,
            message: error instanceof Error ? error.message : String(error)
          }
        };
      }
    }));
    for (const result of parsed) {
      if (result.observations) observations.push(...result.observations);
      if (result.failure) failures.push(result.failure);
    }
  }
  const hardFailureThreshold = Math.max(10, Math.ceil(codeFiles.length * 0.1));
  if (failures.length >= hardFailureThreshold) {
    throw new Error(
      `Tree-sitter failed for ${failures.length}/${codeFiles.length} production source files`
    );
  }
  const xmlFiles = files.filter((file) => file.language === "xml");
  const xmlInputs = xmlFiles.map((file) => ({
      path: file.path,
      source: file.source,
      ...(areaByPath.get(file.path)
        ? { explicitAreaRef: areaByPath.get(file.path) }
        : {})
    }));
  const xmlObservations = scanXmlInteractionSources(xmlInputs);
  observations.push(...await enrichAndroidPreferenceInteractions({
    observations: xmlObservations,
    xmlSources: xmlInputs,
    codeSources: codeFiles.map((file) => ({
      path: file.path,
      source: file.source,
      language: file.language as "java" | "kotlin",
      ...(areaByPath.get(file.path)
        ? { explicitAreaRef: areaByPath.get(file.path) }
        : {})
    })),
    resources: createAndroidResourceResolver(xmlInputs),
    areas
  }));
  return {
    observations: observations.sort((left, right) =>
      left.semanticKey.localeCompare(right.semanticKey, "en")
    ),
    failures: failures.sort((left, right) => left.path.localeCompare(right.path, "en"))
  };
}

async function shardCompletion(
  outputDirectory: string,
  sourceRoot: string,
  sourceFiles: readonly {
    readonly path: string;
    readonly sha256: string;
  }[],
  areas: readonly InteractionAreaSeed[],
  candidates: readonly InteractionCandidate[],
  plan: InteractionShardPlan
): Promise<ValidatedInteractionShardOutput | undefined> {
  const path = resolve(
    outputDirectory,
    ...plan.expected.outputPath.replaceAll("\\", "/").split("/")
  );
  if (!await exists(path)) return undefined;
  try {
    return await validateInteractionShardOutput({
      value: await readJsonFile(path),
      expected: plan.expected,
      areas,
      candidates,
      projectRoot: sourceRoot,
      sourceFiles
    });
  } catch {
    return undefined;
  }
}

async function areaCompletion(
  outputDirectory: string,
  sourceRoot: string,
  sourceFiles: readonly { readonly path: string; readonly sha256: string }[],
  areas: readonly InteractionAreaSeed[],
  candidates: readonly InteractionCandidate[],
  plan: InteractionAreaPlan,
  reviews: ReadonlyMap<string, ValidatedInteractionShardOutput>
): Promise<boolean> {
  const dependencies = plan.expected.reviewTaskIds.flatMap((taskId) => {
    const review = reviews.get(taskId);
    return review ? [review] : [];
  });
  if (dependencies.length !== plan.expected.reviewTaskIds.length) return false;
  const path = resolve(
    outputDirectory,
    ...plan.expected.outputPath.replaceAll("\\", "/").split("/")
  );
  if (!await exists(path)) return false;
  try {
    await validateInteractionAreaOutput({
      value: await readJsonFile(path),
      expected: plan.expected,
      reviews: dependencies,
      areas,
      candidates,
      projectRoot: sourceRoot,
      sourceFiles
    });
    return true;
  } catch {
    return false;
  }
}

interface PreparedContext {
  readonly areas: readonly InteractionAreaSeed[];
  readonly observations: readonly SourceInteractionObservation[];
  readonly candidates: readonly InteractionCandidate[];
  readonly failures: StageMInputManifest["prepareDiagnostics"];
  readonly homeGraph?: NonNullable<StageMInputManifest["homeGraph"]>;
  readonly providers: StageMInputManifest["providers"];
}

function sourceFileFingerprints(
  sourceFiles: readonly (Pick<StageMSourceFileFingerprint, "path" | "language" | "sha256">)[]
): readonly StageMSourceFileFingerprint[] {
  return sourceFiles.map(({ path, language, sha256 }) => ({ path, language, sha256 }));
}

function providerFingerprint(status: StageMProviderStatus): unknown {
  if (status.status === "succeeded") return { status: status.status };
  if (status.status === "failed") {
    return { status: status.status, code: status.code };
  }
  return { status: status.status, reasonCode: status.reasonCode };
}

/** Deterministic fingerprint shared by prepare and finalize. */
export function stageMInputFingerprint(input: {
  readonly contractVersion: string;
  readonly caseId: string;
  readonly analysisContext: AnalysisContext;
  readonly utgHashes: StageMInputManifest["utgHashes"];
  readonly homeGraphFingerprint?: string;
  readonly providers: StageMInputManifest["providers"];
  readonly sourceFiles: readonly StageMSourceFileFingerprint[];
  readonly scanning: StageMInputManifest["scanning"];
  readonly planning: StageMInputManifest["planning"];
}): string {
  return interactionFingerprint({
    contractVersion: input.contractVersion,
    caseId: input.caseId,
    analysisContext: input.analysisContext,
    utg: input.utgHashes,
    homeGraph: input.homeGraphFingerprint ?? null,
    providers: {
      homeGraph: providerFingerprint(input.providers.homeGraph),
      scanner: providerFingerprint(input.providers.scanner)
    },
    sourceFiles: input.sourceFiles,
    grammars: ["web-tree-sitter@0.20.8", "tree-sitter-wasms@0.1.13"],
    scanning: input.scanning,
    planning: input.planning
  });
}

function providerFailure(
  error: unknown,
  fallbackCode: string
): Extract<StageMProviderStatus, { readonly status: "failed" }> {
  const details = error instanceof HomeGraphIndexError && error.details.length > 0
    ? ` (${error.details.join("; ")})`
    : "";
  return {
    status: "failed",
    code: error instanceof HomeGraphIndexError ? error.code : fallbackCode,
    message: `${error instanceof Error ? error.message : String(error)}${details}`
  };
}

async function prepareDeterministicEvidence(input: {
  readonly options: StageMPrepareOptions;
  readonly utg: Awaited<ReturnType<typeof loadUtgWorkspace>>;
  readonly sourceFiles: readonly {
    readonly path: string;
    readonly language: StageMSourceLanguage;
    readonly sha256: string;
    readonly source: string;
  }[];
}): Promise<PreparedContext> {
  const sourceRoot = resolve(input.options.sourceRoot);
  const homeGraphDatabase = resolve(
    input.options.homeGraphDatabase ?? join(sourceRoot, ".homegraph", "homegraph.db")
  );
  const caseId = nonBlank(input.options.caseId, "caseId");
  const frozenPaths = new Set(input.sourceFiles.map((file) => file.path));
  const areas = interactionAreaSeeds(input.utg.topology, frozenPaths);
  if (isUniAppTopology(input.utg.topology)) {
    const homeGraph: StageMProviderStatus = {
      status: "skipped",
      reasonCode: "UNIAPP_TOPOLOGY",
      message: "Detected a UniApp UTG; HomeGraph is not used by the UniApp UTG/Vue scanner"
    };
    let observations: readonly SourceInteractionObservation[] = [];
    let candidates: readonly InteractionCandidate[] = [];
    let scanner: StageMProviderStatus = { status: "succeeded" };
    try {
      observations = scanUniAppInteractions({
        topology: input.utg.topology,
        sourceFiles: input.sourceFiles,
        areas
      });
      candidates = await scanInteractionCandidates({
        caseId,
        areas,
        observations
      });
    } catch (error) {
      scanner = providerFailure(error, "UNIAPP_SCANNER_FAILED");
      candidates = [];
    }
    return {
      areas,
      observations,
      candidates,
      failures: [],
      providers: { homeGraph, scanner }
    };
  }
  let homeGraph: Awaited<ReturnType<typeof openHomeGraphIndex>>;
  try {
    homeGraph = await openHomeGraphIndex({
      sourceRoot,
      databasePath: homeGraphDatabase
    });
  } catch (error) {
    const failure = providerFailure(error, "HOMEGRAPH_FAILED");
    return {
      areas,
      observations: [],
      candidates: [],
      failures: [],
      providers: {
        homeGraph: failure,
        scanner: {
          status: "skipped",
          reasonCode: "HOMEGRAPH_UNAVAILABLE",
          message: `Scanner skipped because HomeGraph failed: ${failure.message}`
        }
      }
    };
  }

  let observations: readonly SourceInteractionObservation[] = [];
  let candidates: readonly InteractionCandidate[] = [];
  let failures: StageMInputManifest["prepareDiagnostics"] = [];
  let scanner: StageMProviderStatus = { status: "succeeded" };
  const homeGraphVerification = homeGraph.verification;
  try {
    const parsedSource = await parseSourceInteractions(
      input.sourceFiles,
      uniqueAreaBySourcePath(areas),
      areas
    );
    observations = parsedSource.observations;
    failures = parsedSource.failures;
    candidates = await scanInteractionCandidates({
      caseId,
      areas,
      observations,
      homeGraph
    });
  } catch (error) {
    scanner = providerFailure(error, "SCANNER_FAILED");
    candidates = [];
  } finally {
    homeGraph.close();
  }
  return {
    areas,
    observations,
    candidates,
    failures,
    homeGraph: {
      ...homeGraphVerification,
      databasePath: storedRelativePath(
        resolve(input.options.outputDirectory),
        homeGraphDatabase
      )
    },
    providers: {
      homeGraph: { status: "succeeded" },
      scanner
    }
  };
}

export async function prepareStageM(
  options: StageMPrepareOptions
): Promise<StageMPrepareResult> {
  const outputDirectory = resolve(options.outputDirectory);
  const sourceRoot = resolve(options.sourceRoot);
  const utgWorkspace = resolve(options.utgWorkspace);
  const homeGraphDatabase = resolve(
    options.homeGraphDatabase ?? join(sourceRoot, ".homegraph", "homegraph.db")
  );
  const caseId = nonBlank(options.caseId, "caseId");
  const context = analysisContext(options);
  const maxAreasPerShard = options.maxAreasPerShard ??
    DEFAULT_MAX_AREAS_PER_INTERACTION_SHARD;
  const maxCandidatesPerShard = options.maxCandidatesPerShard ??
    DEFAULT_MAX_CANDIDATES_PER_INTERACTION_SHARD;

  const [utg, sourceFiles] = await Promise.all([
    loadUtgWorkspace(utgWorkspace),
    collectStageMSourceFiles(sourceRoot)
  ]);
  const prepared = await prepareDeterministicEvidence({
    options,
    utg,
    sourceFiles
  });
  const scanning: StageMInputManifest["scanning"] = {
    version: "interaction-scan-v10",
    maxCallbackDepth: 8,
    maxVisitedSymbols: 256
  };
  const planning: StageMInputManifest["planning"] = {
    version: "area-review-v1",
    maxAreasPerShard,
    maxCandidatesPerShard
  };
  const fingerprint = stageMInputFingerprint({
    contractVersion: STAGEM_INPUT_CONTRACT_VERSION,
    caseId,
    analysisContext: context,
    utgHashes: utg.hashes,
    ...(prepared.homeGraph
      ? { homeGraphFingerprint: prepared.homeGraph.fingerprint }
      : {}),
    providers: prepared.providers,
    sourceFiles: sourceFileFingerprints(sourceFiles),
    scanning,
    planning
  });
  const {
    areas,
    observations,
    candidates,
    failures
  } = prepared;
  const shardManifest = planInteractionShards({
    caseId,
    inputFingerprint: fingerprint,
    areas,
    candidates,
    options: {
      maxAreasPerShard,
      maxCandidatesPerShard,
      outputRoot: INTERACTION_DIRECTORY
    }
  });
  const manifest: StageMInputManifest = {
    contractVersion: STAGEM_INPUT_CONTRACT_VERSION,
    artifactKind: "stagem-input",
    caseId,
    analysisContext: context,
    inputFingerprint: fingerprint,
    sourceRoot: storedRelativePath(outputDirectory, sourceRoot),
    utgWorkspace: storedRelativePath(outputDirectory, utgWorkspace),
    homeGraphDatabase: storedRelativePath(outputDirectory, homeGraphDatabase),
    utgHashes: utg.hashes,
    ...(prepared.homeGraph ? { homeGraph: prepared.homeGraph } : {}),
    providers: prepared.providers,
    sourceFiles: sourceFileFingerprints(sourceFiles),
    grammars: {
      runtime: "web-tree-sitter@0.20.8",
      bundle: "tree-sitter-wasms@0.1.13",
      languages: ["kotlin", "java", "xml"]
    },
    scanning,
    planning,
    counts: {
      utgAreas: utg.topology.nodes.length,
      utgLinks: utg.topology.links.length,
      observations: observations.length,
      candidates: candidates.length,
      shards: shardManifest.shards.length,
      areaTasks: shardManifest.areaPlans.length
    },
    prepareDiagnostics: failures,
    preparedArtifacts: {
      importedUtg: interactionFingerprint(utg),
      areas: interactionFingerprint(areas),
      candidates: interactionFingerprint(candidates),
      shardManifest: interactionFingerprint(shardManifest)
    }
  };
  await assertRunDirectoryOwnership(outputDirectory, fingerprint);
  await Promise.all([
    writeJsonFile(join(outputDirectory, IMPORTED_UTG_FILENAME), utg),
    writeJsonFile(join(outputDirectory, INTERACTION_DIRECTORY, "areas.json"), areas),
    writeJsonFile(
      join(outputDirectory, INTERACTION_DIRECTORY, "candidates.json"),
      candidates
    ),
    writeJsonFile(
      join(outputDirectory, INTERACTION_DIRECTORY, "manifest.json"),
      shardManifest
    )
  ]);
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const reqgenRoot = resolve(
    options.reqgenRoot ?? join(moduleDir, "..", "..")
  );
  for (const plan of shardManifest.shards) {
    const directory = dirname(resolve(
      outputDirectory,
      ...plan.expected.outputPath.replaceAll("\\", "/").split("/")
    ));
    await Promise.all([
      writeJsonFile(join(directory, "expected.json"), plan.expected),
      writeTextFile(
        join(directory, "task.md"),
        renderInteractionTask(plan.expected, reqgenRoot, outputDirectory)
      )
    ]);
  }
  for (const plan of shardManifest.areaPlans) {
    const directory = dirname(resolve(
      outputDirectory,
      ...plan.expected.outputPath.replaceAll("\\", "/").split("/")
    ));
    await Promise.all([
      writeJsonFile(join(directory, "expected.json"), plan.expected),
      writeTextFile(
        join(directory, "task.md"),
        renderInteractionAreaTask(plan.expected, reqgenRoot, outputDirectory)
      )
    ]);
  }
  await writeJsonFile(join(outputDirectory, STAGEM_INPUT_FILENAME), manifest);

  const completed = await Promise.all(shardManifest.shards.map(async (plan) => ({
    id: plan.shardId,
    review: await shardCompletion(
      outputDirectory,
      sourceRoot,
      sourceFiles,
      areas,
      candidates,
      plan
    )
  })));
  const completedReviewMap = new Map(completed.flatMap((item) =>
    item.review ? [[item.id, item.review] as const] : []
  ));
  const completedAreas = await Promise.all(shardManifest.areaPlans.map(async (plan) => ({
    id: plan.areaTaskId,
    complete: await areaCompletion(
      outputDirectory,
      sourceRoot,
      sourceFiles,
      areas,
      candidates,
      plan,
      completedReviewMap
    )
  })));
  return {
    outputDirectory,
    manifest,
    pendingShardIds: completed.filter((item) => !item.review).map((item) => item.id),
    finalizedShardIds: completed.filter((item) => item.review).map((item) => item.id),
    pendingAreaTaskIds: completedAreas.filter((item) => !item.complete)
      .map((item) => item.id),
    finalizedAreaTaskIds: completedAreas.filter((item) => item.complete)
      .map((item) => item.id)
  };
}

export async function loadStageMInputManifest(
  inputDirectory: string
): Promise<StageMInputManifest> {
  const value = await readJsonFile(join(resolve(inputDirectory), STAGEM_INPUT_FILENAME));
  assertInputManifest(value);
  return value;
}
