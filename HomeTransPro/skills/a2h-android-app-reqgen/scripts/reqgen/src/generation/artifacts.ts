import { join } from "node:path";

import type {
  AreaGraphView,
  NameTraceabilityArtifact,
  ReqModelArtifact,
  RunArtifact,
  SourceFactsArtifact
} from "../contracts/index.ts";
import {
  NAME_TRACEABILITY_FILENAME,
  buildNameTraceability
} from "../analysis/names/index.ts";
import { projectReqModelForRendering } from "../analysis/req-model/index.ts";
import {
  writeJsonArtifact,
  writeTextArtifact
} from "../pipeline/output.ts";
import { buildQualityReport } from "./quality-report.ts";
import { renderReqDraft, renderReqMarkdown } from "./render.ts";

export const REQ_FILENAME = "req.draft.md";
export const QUALITY_REPORT_FILENAME = "quality-report.json";

export interface DeterministicGenerationArtifacts {
  readonly reqText: string;
  readonly nameTraceability: NameTraceabilityArtifact;
  readonly artifacts: readonly RunArtifact[];
}

/**
 * Write deterministic StageM artifacts.  The draft and quality report live
 * under generation/, while name-traceability.json is a root-level REQ-side
 * artifact next to req-model.json.
 * Stage 2 does NOT read this file — it recomputes from req-model + area-graph. */
export async function writeDeterministicGenerationArtifacts(
  outputDirectory: string,
  input: {
    readonly source: SourceFactsArtifact;
    readonly graph: AreaGraphView;
    readonly reqModel: ReqModelArtifact;
  }
): Promise<DeterministicGenerationArtifacts> {
  const renderModel = projectReqModelForRendering(input.reqModel);
  const reqText = renderReqDraft(renderModel, input.graph);
  const nameTraceability = buildNameTraceability({
    ...input,
    reqModel: renderModel,
    reqText
  });
  const artifacts: RunArtifact[] = [];
  const generationDirectory = join(outputDirectory, "generation");
  const reqArtifact = await writeTextArtifact(
    generationDirectory,
    REQ_FILENAME,
    "req-text",
    renderReqMarkdown(renderModel, input.graph)
  );
  artifacts.push({
    ...reqArtifact,
    relativePath: `generation/${reqArtifact.relativePath}`
  });
  const qualityArtifact = await writeJsonArtifact(
    generationDirectory,
    QUALITY_REPORT_FILENAME,
    "quality-report",
    buildQualityReport(input.reqModel)
  );
  artifacts.push({
    ...qualityArtifact,
    relativePath: `generation/${qualityArtifact.relativePath}`
  });
  artifacts.push(await writeJsonArtifact(
    outputDirectory,
    NAME_TRACEABILITY_FILENAME,
    "name-traceability",
    nameTraceability
  ));
  return { reqText, nameTraceability, artifacts };
}
