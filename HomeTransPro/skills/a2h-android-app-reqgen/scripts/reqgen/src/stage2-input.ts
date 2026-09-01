import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  GAP_AUDIT_CONTRACT_VERSION,
  isAreaGraphDocument,
  semanticCompletenessValues,
  withAreaGraphFlatViews,
  type AnalysisRunReport,
  type AreaGraphView,
  type AreaGraphDocument,
  type GapAuditArtifact,
  type ReqModelArtifact
} from "./contracts/index.ts";
import { projectReqModelForRendering } from "./analysis/req-model/index.ts";
import { sha256Text } from "./pipeline/output.ts";

export class GenerationError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: readonly string[];

  constructor(
    code: string,
    message: string,
    options: {
      readonly cause?: unknown;
      readonly status?: number;
      readonly details?: readonly string[];
    } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = "GenerationError";
    this.code = code;
    this.status = options.status;
    this.details = options.details;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseJson(text: string, filename: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GenerationError(
      "STAGE2_INPUT_JSON_INVALID",
      `${filename} is not valid JSON`
    );
  }
}

async function readInputFiles(
  inputDirectory: string
): Promise<{ readonly reportText: string; readonly reqModelText: string }> {
  try {
    const [reportText, reqModelText] = await Promise.all([
      readFile(join(inputDirectory, "run-report.json"), "utf8"),
      readFile(join(inputDirectory, "req-model.json"), "utf8")
    ]);
    return { reportText, reqModelText };
  } catch (error) {
    throw new GenerationError(
      "STAGE2_INPUT_MISSING",
      "Stage 2 requires run-report.json and req-model.json from one completed StageM run",
      { cause: error }
    );
  }
}

function completenessOf(value: unknown): string | undefined {
  if (!isRecord(value) || !Object.hasOwn(value, "semanticCompleteness")) {
    return undefined;
  }
  return typeof value.semanticCompleteness === "string"
    ? value.semanticCompleteness
    : undefined;
}

function assertReportCompleteness(
  reportValue: Record<string, unknown>
): void {
  const reportCompleteness = completenessOf(reportValue);
  const invalidReport = Object.hasOwn(reportValue, "semanticCompleteness") &&
    (
      reportCompleteness === undefined ||
      !semanticCompletenessValues.includes(
        reportCompleteness as typeof semanticCompletenessValues[number]
      )
    );
  if (invalidReport) {
    throw new GenerationError(
      "STAGE2_INPUT_QUALITY_STATE_INVALID",
      "run-report.json has an invalid semanticCompleteness state"
    );
  }
}

function assertReqModelCompleteness(
  reqModelValue: Record<string, unknown>
): void {
  const reqModelCompleteness = completenessOf(reqModelValue);
  const invalidReqModel = Object.hasOwn(reqModelValue, "semanticCompleteness") &&
    (
      reqModelCompleteness === undefined ||
      !semanticCompletenessValues.includes(
        reqModelCompleteness as typeof semanticCompletenessValues[number]
      )
    );
  if (invalidReqModel) {
    throw new GenerationError(
      "STAGE2_INPUT_QUALITY_STATE_INVALID",
      "req-model.json has an invalid semanticCompleteness state"
    );
  }
}

function assertReportReady(
  reportValue: unknown
): asserts reportValue is Record<string, unknown> {
  if (
    !isRecord(reportValue) ||
    reportValue.status !== "succeeded" ||
    reportValue.publishable !== true ||
    reportValue.completedStage !== "validate" ||
    !Array.isArray(reportValue.artifacts)
  ) {
    throw new GenerationError(
      "STAGE2_INPUT_NOT_READY",
      "run-report.json does not describe a successful, validated StageM run"
    );
  }
}

function assertReqModelEnvelope(reqModelValue: unknown): void {
  if (
    !isRecord(reqModelValue) ||
    reqModelValue.schemaVersion !== "1.0.0" ||
    reqModelValue.artifactKind !== "req-model" ||
    typeof reqModelValue.caseId !== "string" ||
    !isRecord(reqModelValue.analysisContext) ||
    !Array.isArray(reqModelValue.areas) ||
    !Array.isArray(reqModelValue.unresolved)
  ) {
    throw new GenerationError(
      "STAGE2_REQ_MODEL_INVALID",
      "req-model.json has an unsupported envelope"
    );
  }
}

function assertReqModelHash(
  reportValue: Record<string, unknown>,
  reqModelText: string
): void {
  const reqArtifact = (reportValue.artifacts as unknown[]).find((artifact) =>
    isRecord(artifact) &&
    artifact.kind === "req-model" &&
    artifact.relativePath === "req-model.json"
  );
  if (
    !isRecord(reqArtifact) ||
    typeof reqArtifact.sha256 !== "string" ||
    reqArtifact.sha256 !== sha256Text(reqModelText)
  ) {
    throw new GenerationError(
      "STAGE2_REQ_MODEL_HASH_MISMATCH",
      "req-model.json does not match the artifact hash in run-report.json"
    );
  }
}

function assertSameContext(
  report: AnalysisRunReport,
  reqModel: ReqModelArtifact
): void {
  if (
    report.caseId !== reqModel.caseId ||
    report.target === undefined ||
    report.target.applicationModule !==
      reqModel.analysisContext.applicationModule ||
    report.target.buildVariant !== reqModel.analysisContext.buildVariant ||
    JSON.stringify(report.target.resourceConfiguration) !==
      JSON.stringify(reqModel.analysisContext.resourceConfiguration)
  ) {
    throw new GenerationError(
      "STAGE2_INPUT_CONTEXT_MISMATCH",
      "run-report.json and req-model.json do not describe the same analysis context"
    );
  }
}

function assertAreaGraphEnvelope(graphValue: unknown): asserts graphValue is AreaGraphDocument {
  if (!isAreaGraphDocument(graphValue)) {
    throw new GenerationError(
      "STAGE2_AREA_GRAPH_INVALID",
      "area-graph.json has an unsupported envelope"
    );
  }
}

function assertAreaGraphHash(
  report: AnalysisRunReport,
  graphText: string
): void {
  const graphArtifact = report.artifacts.find((artifact) =>
    artifact.kind === "area-graph" && artifact.relativePath === "area-graph.json"
  );
  if (graphArtifact === undefined || graphArtifact.sha256 !== sha256Text(graphText)) {
    throw new GenerationError(
      "STAGE2_AREA_GRAPH_HASH_MISMATCH",
      "area-graph.json does not match the artifact hash in run-report.json"
    );
  }
}

function assertAreaGraphContext(
  graph: AreaGraphView,
  reqModel: ReqModelArtifact
): void {
  if (
    graph.caseId !== reqModel.caseId ||
    JSON.stringify(graph.analysisContext) !== JSON.stringify(reqModel.analysisContext)
  ) {
    throw new GenerationError(
      "STAGE2_AREA_GRAPH_CONTEXT_MISMATCH",
      "area-graph.json does not match req-model.json"
    );
  }
}

/** Required alongside req-model.json to recompute the StageM deterministic
 * draft (renderReqDraft) as the merge template — recomputing instead of
 * reading generation/req.md keeps the template hash-verified against
 * the same req-model instead of trusting a plain text file on disk. */
export async function loadStage2AreaGraph(
  inputDirectory: string,
  report: AnalysisRunReport,
  reqModel: ReqModelArtifact
): Promise<AreaGraphView> {
  let graphText: string;
  try {
    graphText = await readFile(join(inputDirectory, "area-graph.json"), "utf8");
  } catch (error) {
    throw new GenerationError(
      "STAGE2_AREA_GRAPH_MISSING",
      "Stage 2 requires area-graph.json from the same StageM run",
      { cause: error }
    );
  }
  const graphValue = parseJson(graphText, "area-graph.json");
  assertAreaGraphEnvelope(graphValue);
  assertAreaGraphHash(report, graphText);
  const graph = withAreaGraphFlatViews(graphValue);
  assertAreaGraphContext(graph, reqModel);
  return graph;
}

function assertGapAuditEnvelope(gapAuditValue: unknown): void {
  if (
    !isRecord(gapAuditValue) ||
    gapAuditValue.contractVersion !== GAP_AUDIT_CONTRACT_VERSION ||
    gapAuditValue.artifactKind !== "gap-audit" ||
    typeof gapAuditValue.caseId !== "string" ||
    !Array.isArray(gapAuditValue.categories) ||
    !isRecord(gapAuditValue.summary) ||
    !semanticCompletenessValues.includes(
      gapAuditValue.semanticCompleteness as typeof semanticCompletenessValues[number]
    ) ||
    !Array.isArray(gapAuditValue.semanticLimitations)
  ) {
    throw new GenerationError(
      "STAGE2_GAP_AUDIT_INVALID",
      "gap-audit.json has an unsupported envelope"
    );
  }
}

function assertGapAuditHash(
  report: AnalysisRunReport,
  gapAuditText: string
): void {
  const gapAuditArtifact = report.artifacts.find((artifact) =>
    artifact.kind === "gap-audit" && artifact.relativePath === "gap-audit.json"
  );
  if (
    gapAuditArtifact === undefined ||
    gapAuditArtifact.sha256 !== sha256Text(gapAuditText)
  ) {
    throw new GenerationError(
      "STAGE2_GAP_AUDIT_HASH_MISMATCH",
      "gap-audit.json does not match the artifact hash in run-report.json"
    );
  }
}

function assertGapAuditContext(
  gapAudit: GapAuditArtifact,
  reqModel: ReqModelArtifact
): void {
  if (gapAudit.caseId !== reqModel.caseId) {
    throw new GenerationError(
      "STAGE2_GAP_AUDIT_CONTEXT_MISMATCH",
      "gap-audit.json does not match req-model.json"
    );
  }
}

/** Required alongside req-model.json so the AI Agent rendering route can
 * surface gap-audit's unresolved/limited candidates in `## unresolved` —
 * a purely additive Stage 2 signal. Mandatory like
 * loadStage2AreaGraph: no silent-skip path when the file is missing. */
export async function loadStage2GapAudit(
  inputDirectory: string,
  report: AnalysisRunReport,
  reqModel: ReqModelArtifact
): Promise<GapAuditArtifact> {
  let gapAuditText: string;
  try {
    gapAuditText = await readFile(join(inputDirectory, "gap-audit.json"), "utf8");
  } catch (error) {
    throw new GenerationError(
      "STAGE2_GAP_AUDIT_MISSING",
      "Stage 2 requires gap-audit.json from the same StageM run",
      { cause: error }
    );
  }
  const gapAuditValue = parseJson(gapAuditText, "gap-audit.json");
  assertGapAuditEnvelope(gapAuditValue);
  assertGapAuditHash(report, gapAuditText);
  const gapAudit = gapAuditValue as unknown as GapAuditArtifact;
  assertGapAuditContext(gapAudit, reqModel);
  return gapAudit;
}

export interface Stage2Input {
  readonly reqModel: ReqModelArtifact;
  readonly report: AnalysisRunReport;
}

/** Materialize StageM's structured Area projection for Stage2. No Feature is
 * discarded: Features owned by a proven host-shell supporting Area are moved
 * under its primary presentation Area, while an empty single-owner transient
 * surface is represented by the owner's Feature.areaScope instead of a
 * duplicate empty Area chapter. */
export function filterRenderableAreas(reqModel: ReqModelArtifact): ReqModelArtifact {
  return projectReqModelForRendering(reqModel);
}

/**
 * Stable partition: Areas with a resolved/unresolved canonicalPath first (in
 * their original relative order), followed by unreachable Areas (in their
 * original relative order). Must run once, before both the deterministic
 * template (renderReqDraft) and the Agent-render walk (filterRenderableAreas,
 * merge*) see the req-model — they all read `reqModel.areas` positionally,
 * so reordering later or only in one of them would desync the merge walk
 * from the template it is walking.
 */
export function sortAreasReachableFirst(reqModel: ReqModelArtifact): ReqModelArtifact {
  const reachable = reqModel.areas.filter((area) => area.canonicalPath.status !== "unreachable");
  const unreachable = reqModel.areas.filter((area) => area.canonicalPath.status === "unreachable");
  return { ...reqModel, areas: [...reachable, ...unreachable] };
}

export async function loadStage2Input(
  inputDirectory: string
): Promise<ReqModelArtifact> {
  return (await loadStage2InputWithReport(inputDirectory)).reqModel;
}

export async function loadStage2InputWithReport(
  inputDirectory: string
): Promise<Stage2Input> {
  const { reportText, reqModelText } = await readInputFiles(inputDirectory);
  const reportValue = parseJson(reportText, "run-report.json");
  const reqModelValue = parseJson(reqModelText, "req-model.json");
  assertReportReady(reportValue);
  assertReportCompleteness(reportValue);
  assertReqModelHash(reportValue, reqModelText);
  assertReqModelEnvelope(reqModelValue);
  assertReqModelCompleteness(reqModelValue as Record<string, unknown>);
  const report = reportValue as unknown as AnalysisRunReport;
  const reqModel = reqModelValue as unknown as ReqModelArtifact;
  if (
    report.semanticCompleteness !== undefined &&
    reqModel.semanticCompleteness !== undefined &&
    report.semanticCompleteness !== reqModel.semanticCompleteness
  ) {
    throw new GenerationError(
      "STAGE2_SEMANTIC_COMPLETENESS_MISMATCH",
      "run-report.json and req-model.json disagree about semantic completeness"
    );
  }
  assertSameContext(report, reqModel);
  return { reqModel, report };
}
