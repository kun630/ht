import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  AreaGraphView,
  ReqModelArtifact,
  SourceFactsArtifact
} from "./contracts/index.ts";
import { isAreaGraphDocument, withAreaGraphFlatViews } from "./contracts/index.ts";
import { sha256Text } from "./pipeline/output.ts";
import { GenerationError, isRecord, parseJson } from "./stage2-input.ts";

export interface Stage2NameTraceabilityInput {
  readonly source: SourceFactsArtifact;
  readonly graph: AreaGraphView;
}

async function readOptionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) return undefined;
    throw error;
  }
}

/**
 * Source locations are intentionally not copied into req-model.json. Read the
 * two sibling StageM artifacts only for the optional name-traceability
 * output (human audit in openai-compatible mode, title/citation grounding in
 * agent mode).
 */
export async function loadStage2NameTraceabilityInput(
  inputDirectory: string,
  reqModel: ReqModelArtifact
): Promise<Stage2NameTraceabilityInput | undefined> {
  const [sourceText, graphText] = await Promise.all([
    readOptionalText(join(inputDirectory, "source-facts.json")),
    readOptionalText(join(inputDirectory, "area-graph.json"))
  ]);
  if (sourceText === undefined && graphText === undefined) return undefined;
  if (sourceText === undefined || graphText === undefined) {
    throw new GenerationError(
      "STAGE2_NAME_TRACE_INPUT_INCOMPLETE",
      "Name traceability requires both source-facts.json and area-graph.json"
    );
  }
  const sourceValue = parseJson(sourceText, "source-facts.json");
  const graphValue = parseJson(graphText, "area-graph.json");
  const reportValue = parseJson(
    await readFile(join(inputDirectory, "run-report.json"), "utf8"),
    "run-report.json"
  );
  if (
    !isRecord(sourceValue) ||
    sourceValue.schemaVersion !== "1.0.0" ||
    sourceValue.artifactKind !== "source-facts" ||
    !Array.isArray(sourceValue.evidence) ||
    !Array.isArray(sourceValue.facts) ||
    !Array.isArray(sourceValue.unresolved) ||
    !isAreaGraphDocument(graphValue)
  ) {
    throw new GenerationError(
      "STAGE2_NAME_TRACE_INPUT_INVALID",
      "source-facts.json or area-graph.json has an unsupported envelope"
    );
  }
  const artifactHashMatches = (
    kind: string,
    relativePath: string,
    text: string
  ): boolean => isRecord(reportValue) &&
    Array.isArray(reportValue.artifacts) &&
    reportValue.artifacts.some((artifact) =>
      isRecord(artifact) &&
      artifact.kind === kind &&
      artifact.relativePath === relativePath &&
      artifact.sha256 === sha256Text(text)
    );
  if (
    !artifactHashMatches("source-facts", "source-facts.json", sourceText) ||
    !artifactHashMatches("area-graph", "area-graph.json", graphText)
  ) {
    throw new GenerationError(
      "STAGE2_NAME_TRACE_HASH_MISMATCH",
      "Name traceability inputs do not match the hashes in run-report.json"
    );
  }
  const source = sourceValue as unknown as SourceFactsArtifact;
  const graph = withAreaGraphFlatViews(graphValue);
  if (
    source.caseId !== reqModel.caseId ||
    graph.caseId !== reqModel.caseId ||
    JSON.stringify(source.analysisContext) !==
      JSON.stringify(reqModel.analysisContext) ||
    JSON.stringify(graph.analysisContext) !==
      JSON.stringify(reqModel.analysisContext)
  ) {
    throw new GenerationError(
      "STAGE2_NAME_TRACE_CONTEXT_MISMATCH",
      "Name traceability inputs do not match req-model.json"
    );
  }
  return { source, graph };
}
