import type {
  JsonValue,
  SourceLocation
} from "./common.ts";

export const DIAGNOSTIC_CONTRACT_VERSION = "1.0.0" as const;

export type AnalysisStage =
  | "configure"
  | "project-model"
  | "extract"
  | "normalize"
  | "graph"
  | "paths"
  | "req-model"
  | "req-text"
  | "validate";

interface DiagnosticBase {
  readonly contractVersion: typeof DIAGNOSTIC_CONTRACT_VERSION;
  readonly id: string;
  readonly code: string;
  readonly stage: AnalysisStage;
  readonly message: string;
  readonly remediation?: string;
  readonly location?: SourceLocation;
  readonly entityKey?: string;
  readonly details?: Readonly<Record<string, JsonValue>>;
}

export interface ContinuingDiagnostic extends DiagnosticBase {
  readonly disposition: "continue";
  readonly severity: "info" | "warning";
  readonly category: "intrinsic-unknown" | "source-quality";
}

export interface FailingDiagnostic extends DiagnosticBase {
  readonly disposition: "fail-run";
  readonly severity: "error";
  readonly category:
    | "configuration"
    | "infrastructure"
    | "unsupported-semantic"
    | "invariant"
    | "model";
}

export type Diagnostic = ContinuingDiagnostic | FailingDiagnostic;
export type DiagnosticInput =
  | Omit<ContinuingDiagnostic, "contractVersion">
  | Omit<FailingDiagnostic, "contractVersion">;

export function defineDiagnostic(input: DiagnosticInput): Diagnostic {
  return {
    ...input,
    contractVersion: DIAGNOSTIC_CONTRACT_VERSION
  } as Diagnostic;
}

export function diagnosticFailsRun(
  diagnostic: Diagnostic
): diagnostic is FailingDiagnostic {
  return diagnostic.disposition === "fail-run";
}
