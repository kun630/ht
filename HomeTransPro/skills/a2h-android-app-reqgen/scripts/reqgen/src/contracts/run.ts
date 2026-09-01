import type {
  AnalysisTarget,
  JsonValue
} from "./common.ts";
import type {
  AnalysisStage,
  Diagnostic
} from "./diagnostic.ts";
import type {
  SemanticCompleteness
} from "./semantic-completeness.ts";

export const RUN_CONTRACT_VERSION = "1.0.0" as const;

export interface AnalysisLimits {
  readonly maxCallDepth: number;
  readonly maxCallbackIterations: number;
  readonly maxGraphStates: number;
}

export interface AnalysisRunRequest {
  readonly contractVersion: typeof RUN_CONTRACT_VERSION;
  readonly runId: string;
  readonly caseId: string;
  readonly projectRoot: string;
  readonly outputDirectory: string;
  readonly target: AnalysisTarget;
  readonly limits: AnalysisLimits;
}

/**
 * REQ prose generation is a separate, replaceable stage. An API-backed
 * adapter and an interactive Skill agent consume exactly the same req-model
 * and response contract. Credentials are deliberately absent from this
 * serializable request.
 */
export interface ReqGenerationRequest {
  readonly contractVersion: typeof RUN_CONTRACT_VERSION;
  readonly runId: string;
  readonly caseId: string;
  readonly reqModelPath: string;
  readonly outputPath: string;
  readonly executor:
    | {
      readonly mode: "external-model";
      readonly provider: string;
      readonly model: string;
      readonly promptVersion: string;
      readonly temperature: number;
    }
    | {
      readonly mode: "agent";
      readonly skill: string;
      readonly promptVersion: string;
      /** Agent backend selection for the AI Agent rendering route. */
      readonly backend?: string;
      readonly agentName?: string;
    };
}

export type ArtifactKind =
  | "raw-facts"
  | "source-facts"
  | "area-graph"
  | "req-model"
  | "gap-audit"
  | "req-text"
  | "quality-report"
  | "name-traceability"
  | "interaction-analysis"
  | "diagnostics"
  | "run-report";

export interface RunArtifact {
  readonly kind: ArtifactKind;
  readonly relativePath: string;
  readonly sha256: string;
}

interface AnalysisRunReportBase {
  readonly contractVersion: typeof RUN_CONTRACT_VERSION;
  readonly runId: string;
  readonly caseId: string;
  /** A target may be unavailable when input validation fails early. */
  readonly target?: AnalysisTarget;
  readonly analyzerVersion: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly artifacts: readonly RunArtifact[];
  readonly diagnostics: readonly Diagnostic[];
  /** Absent only on reports produced before the semantic gate existed. */
  readonly semanticCompleteness?: SemanticCompleteness;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface SuccessfulRunReport extends AnalysisRunReportBase {
  readonly status: "succeeded";
  readonly publishable: true;
  readonly completedStage: "validate";
  readonly target: AnalysisTarget;
}

/**
 * A published, structurally valid run with known semantic gaps. This named
 * subtype is retained for callers that want to narrow the quality state;
 * publication readiness remains independent from semantic completeness.
 */
export interface SemanticallyIncompleteRunReport
  extends SuccessfulRunReport {
  readonly semanticCompleteness: "incomplete-known";
}

export interface FailedRunReport extends AnalysisRunReportBase {
  readonly status: "failed";
  readonly publishable: false;
  readonly completedStage?: AnalysisStage;
}

export type AnalysisRunReport =
  | SuccessfulRunReport
  | FailedRunReport;

export function defineRunRequest(
  input: Omit<AnalysisRunRequest, "contractVersion">
): AnalysisRunRequest {
  return {
    ...input,
    contractVersion: RUN_CONTRACT_VERSION
  };
}

export function runCanPublish(
  report: AnalysisRunReport
): report is SuccessfulRunReport {
  return report.status === "succeeded" && report.publishable;
}
