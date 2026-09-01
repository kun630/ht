import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { ImportedUtgWorkspace } from "../contracts/utg.ts";
import {
  summarizeInteractionCandidate,
  validateInteractionAreaOutput,
  validateInteractionShardOutput,
  type InteractionAreaExpected,
  type InteractionAreaSeed,
  type InteractionCandidate,
  type InteractionShardExpected,
  type InteractionShardManifest,
  type ValidatedInteractionShardOutput
} from "../interaction-analysis/index.ts";
import type { StageMSourceFileFingerprint } from "./contracts.ts";
import { readJsonFile, resolveStoredPath } from "./io.ts";
import {
  IMPORTED_UTG_FILENAME,
  INTERACTION_DIRECTORY,
  loadStageMInputManifest
} from "./prepare.ts";

type TaskExpected = InteractionShardExpected | InteractionAreaExpected;

interface InteractionRunFiles {
  readonly inputDirectory: string;
  readonly sourceRoot: string;
  readonly sourceFiles: ReadonlyMap<string, StageMSourceFileFingerprint>;
  readonly utg: ImportedUtgWorkspace;
  readonly areas: readonly InteractionAreaSeed[];
  readonly candidates: readonly InteractionCandidate[];
  readonly manifest: InteractionShardManifest;
}

async function loadInteractionRun(inputDirectory: string): Promise<InteractionRunFiles> {
  const root = resolve(inputDirectory);
  const input = await loadStageMInputManifest(root);
  const [utg, areas, candidates, manifest] = await Promise.all([
    readJsonFile(join(root, IMPORTED_UTG_FILENAME)),
    readJsonFile(join(root, INTERACTION_DIRECTORY, "areas.json")),
    readJsonFile(join(root, INTERACTION_DIRECTORY, "candidates.json")),
    readJsonFile(join(root, INTERACTION_DIRECTORY, "manifest.json"))
  ]);
  return {
    inputDirectory: root,
    sourceRoot: resolveStoredPath(root, input.sourceRoot),
    sourceFiles: new Map(input.sourceFiles.map((file) => [file.path, file])),
    utg: utg as ImportedUtgWorkspace,
    areas: areas as readonly InteractionAreaSeed[],
    candidates: candidates as readonly InteractionCandidate[],
    manifest: manifest as InteractionShardManifest
  };
}

function expectedFor(run: InteractionRunFiles, taskId: string): TaskExpected {
  const review = run.manifest.shards.find((item) => item.shardId === taskId);
  if (review) return review.expected;
  const area = run.manifest.areaPlans.find((item) => item.areaTaskId === taskId);
  if (area) return area.expected;
  throw new Error(`Unknown interaction task ${taskId}`);
}

function outputPath(run: InteractionRunFiles, expected: TaskExpected): string {
  return resolve(
    run.inputDirectory,
    ...expected.outputPath.replaceAll("\\", "/").split("/")
  );
}

async function validatedReviews(
  run: InteractionRunFiles,
  expected: InteractionAreaExpected
): Promise<readonly ValidatedInteractionShardOutput[]> {
  const result: ValidatedInteractionShardOutput[] = [];
  for (const taskId of expected.reviewTaskIds) {
    const plan = run.manifest.shards.find((item) => item.shardId === taskId);
    if (!plan) throw new Error(`Area dependency is absent from manifest: ${taskId}`);
    result.push(await validateInteractionShardOutput({
      value: await readJsonFile(outputPath(run, plan.expected)),
      expected: plan.expected,
      areas: run.areas,
      candidates: run.candidates,
      projectRoot: run.sourceRoot,
      sourceFiles: [...run.sourceFiles.values()]
    }));
  }
  return result;
}

export type StageMQuery =
  | { readonly kind: "area"; readonly areaRef: string }
  | { readonly kind: "candidate"; readonly candidateKey: string }
  | {
    readonly kind: "source";
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
  };

export interface StageMQueryOptions {
  readonly inputDirectory: string;
  readonly taskId: string;
  readonly query: StageMQuery;
}

export async function queryStageM(options: StageMQueryOptions): Promise<unknown> {
  const run = await loadInteractionRun(options.inputDirectory);
  const expected = expectedFor(run, options.taskId);
  const query = options.query;
  if (query.kind === "candidate") {
    if (!expected.candidateKeys.includes(query.candidateKey)) {
      throw new Error("Candidate is outside this task");
    }
    const candidate = run.candidates.find((item) =>
      item.candidateKey === query.candidateKey
    );
    if (!candidate) throw new Error(`Missing candidate ${query.candidateKey}`);
    if (expected.taskKind === "candidate-review") return candidate;
    const reviews = await validatedReviews(run, expected);
    const decision = reviews.flatMap((item) => item.output.decisions).find((item) =>
      item.candidateKey === query.candidateKey
    );
    return { candidate, reviewDecision: decision };
  }
  if (query.kind === "area") {
    if (query.areaRef !== expected.areaRef) throw new Error("Area is outside this task");
    const node = run.utg.topology.nodes.find((item) => item.id === query.areaRef);
    if (!node) throw new Error(`Missing UTG Area ${query.areaRef}`);
    const candidates = run.candidates.filter((candidate) =>
      expected.candidateKeys.includes(candidate.candidateKey)
    ).map((candidate) => ({
      ...summarizeInteractionCandidate(candidate),
      identityAnchors: candidate.identityAnchors,
      confidence: candidate.confidence,
      diagnosticReasons: candidate.diagnostics.map((diagnostic) => ({
        code: diagnostic.code,
        message: diagnostic.message
      }))
    }));
    const base = {
      node,
      incomingLinks: run.utg.topology.links.filter((link) =>
        link.targetAreaRef === query.areaRef
      ),
      outgoingLinks: run.utg.topology.links.filter((link) =>
        link.sourceAreaRef === query.areaRef
      ),
      canonicalPath: run.utg.topology.canonicalPaths.find((item) =>
        item.targetAreaRef === query.areaRef
      ),
      candidates
    };
    if (expected.taskKind === "candidate-review") return base;
    const reviews = await validatedReviews(run, expected);
    return {
      ...base,
      reviewDecisions: reviews.flatMap((review) => review.output.decisions),
      reviewTasks: reviews.map((review) => ({
        taskId: review.expected.taskId,
        candidateKeys: review.expected.candidateKeys
      }))
    };
  }

  if (
    !Number.isInteger(query.startLine) || !Number.isInteger(query.endLine) ||
    query.startLine < 1 || query.endLine < query.startLine ||
    query.endLine - query.startLine > 300
  ) throw new Error("Source range must be a positive range of at most 301 lines");
  if (isAbsolute(query.path)) throw new Error("Source path must be project-relative");
  const target = resolve(
    run.sourceRoot,
    ...query.path.replaceAll("\\", "/").split("/")
  );
  const relativePath = relative(run.sourceRoot, target).split(sep).join("/");
  if (relativePath === ".." || relativePath.startsWith("../")) {
    throw new Error("Source path is outside the project root");
  }
  const [realSourceRoot, realTarget] = await Promise.all([
    realpath(run.sourceRoot),
    realpath(target)
  ]);
  const realRelativePath = relative(realSourceRoot, realTarget).split(sep).join("/");
  if (
    realRelativePath === ".." || realRelativePath.startsWith("../") ||
    isAbsolute(realRelativePath)
  ) throw new Error("Source path resolves outside the project root");
  if (!run.sourceFiles.has(relativePath)) {
    throw new Error("Source path is outside the frozen StageM source census");
  }
  const lines = (await readFile(realTarget, "utf8"))
    .replace(/\r\n?/gu, "\n").split("\n");
  if (query.endLine > lines.length) {
    throw new Error(`Source range exceeds ${relativePath} (${lines.length} lines)`);
  }
  return {
    path: relativePath,
    startLine: query.startLine,
    endLine: query.endLine,
    lines: lines.slice(query.startLine - 1, query.endLine)
      .map((text, index) => ({ line: query.startLine + index, text }))
  };
}

export async function checkStageMTask(
  inputDirectory: string,
  taskId: string
): Promise<{ readonly ok: true; readonly outputPath: string }> {
  const run = await loadInteractionRun(inputDirectory);
  const expected = expectedFor(run, taskId);
  const path = outputPath(run, expected);
  if (expected.taskKind === "candidate-review") {
    await validateInteractionShardOutput({
      value: await readJsonFile(path),
      expected,
      areas: run.areas,
      candidates: run.candidates,
      projectRoot: run.sourceRoot,
      sourceFiles: [...run.sourceFiles.values()]
    });
  } else {
    await validateInteractionAreaOutput({
      value: await readJsonFile(path),
      expected,
      reviews: await validatedReviews(run, expected),
      areas: run.areas,
      candidates: run.candidates,
      projectRoot: run.sourceRoot,
      sourceFiles: [...run.sourceFiles.values()]
    });
  }
  return { ok: true, outputPath: path };
}
