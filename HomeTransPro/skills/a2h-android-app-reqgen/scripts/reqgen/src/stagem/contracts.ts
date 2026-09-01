import type { AnalysisContext } from "../contracts/artifact.ts";
import type { AnalysisRunReport } from "../contracts/run.ts";
import type { FinalizedInteractionAnalysis } from "../interaction-analysis/contracts.ts";
import type { HomeGraphVerification } from "../source-index/homegraph.ts";
import type { StageMAssemblyStatistics } from "./assemble.ts";

// 4.2 selects a source scanner from the frozen UTG runtime. Android keeps the
// HomeGraph + Tree-sitter/XML path; UniApp uses its UTG/Vue adapter. A failed
// provider still leaves every Area available to Agent reconciliation.
export const STAGEM_INPUT_CONTRACT_VERSION = "4.2.0" as const;

export type StageMSourceLanguage =
  | "kotlin"
  | "java"
  | "xml"
  | "vue"
  | "javascript"
  | "typescript"
  | "json";

export interface StageMSourceFileFingerprint {
  readonly path: string;
  readonly language: StageMSourceLanguage;
  readonly sha256: string;
}

export type StageMProviderStatus =
  | { readonly status: "succeeded" }
  | {
    readonly status: "failed";
    readonly code: string;
    readonly message: string;
  }
  | {
    readonly status: "skipped";
    readonly reasonCode: string;
    readonly message: string;
  };

/** Resume contract written by `stagem prepare` before any Agent shard runs. */
export interface StageMInputManifest {
  readonly contractVersion: typeof STAGEM_INPUT_CONTRACT_VERSION;
  readonly artifactKind: "stagem-input";
  readonly caseId: string;
  readonly analysisContext: AnalysisContext;
  readonly inputFingerprint: string;
  /** Paths are relative to the run directory and are resolved only at use. */
  readonly sourceRoot: string;
  readonly utgWorkspace: string;
  readonly homeGraphDatabase: string;
  readonly utgHashes: {
    readonly utg: string;
    readonly clickPaths: string;
    readonly fingerprint: string;
  };
  /** Present only when the HomeGraph provider succeeded during prepare. */
  readonly homeGraph?: HomeGraphVerification;
  readonly providers: {
    readonly homeGraph: StageMProviderStatus;
    readonly scanner: StageMProviderStatus;
  };
  readonly sourceFiles: readonly StageMSourceFileFingerprint[];
  readonly grammars: {
    readonly runtime: "web-tree-sitter@0.20.8";
    readonly bundle: "tree-sitter-wasms@0.1.13";
    readonly languages: readonly ["kotlin", "java", "xml"];
  };
  readonly scanning: {
    /** Older versions remain readable so an already-frozen run can resume. */
    readonly version:
      | "interaction-scan-v8"
      | "interaction-scan-v9"
      | "interaction-scan-v10";
    readonly maxCallbackDepth: 8;
    readonly maxVisitedSymbols: 256;
  };
  readonly planning: {
    readonly version: "area-review-v1";
    readonly maxAreasPerShard: number;
    readonly maxCandidatesPerShard: number;
  };
  readonly counts: {
    readonly utgAreas: number;
    readonly utgLinks: number;
    readonly observations: number;
    readonly candidates: number;
    /** Candidate-review tasks only. */
    readonly shards: number;
    readonly areaTasks: number;
  };
  readonly prepareDiagnostics: readonly {
    readonly code: "TREE_SITTER_PARSE_FAILED";
    readonly path: string;
    readonly message: string;
  }[];
  /** Immutable prepared inputs. Agent shards may write only their output.json. */
  readonly preparedArtifacts: {
    readonly importedUtg: string;
    readonly areas: string;
    readonly candidates: string;
    readonly shardManifest: string;
  };
}

export interface StageMPrepareOptions {
  readonly caseId: string;
  readonly applicationModule: string;
  readonly configuration: string;
  readonly utgWorkspace: string;
  readonly sourceRoot: string;
  readonly outputDirectory: string;
  readonly homeGraphDatabase?: string;
  readonly maxAreasPerShard?: number;
  readonly maxCandidatesPerShard?: number;
  /** Absolute path to the reqgen repository root. When omitted, prepare uses
   * the current working directory as a fallback; callers that run prepare
   * from a different directory (e.g. a skill wrapper) must supply this so
   * the generated shard task.md gives subagents the correct `npm --prefix`
   * path for StageM query/check-task commands. */
  readonly reqgenRoot?: string;
}

export interface StageMPrepareResult {
  readonly outputDirectory: string;
  readonly manifest: StageMInputManifest;
  readonly pendingShardIds: readonly string[];
  readonly finalizedShardIds: readonly string[];
  readonly pendingAreaTaskIds: readonly string[];
  readonly finalizedAreaTaskIds: readonly string[];
}

export interface StageMFinalizeOptions {
  readonly inputDirectory: string;
}

export interface StageMFinalizeResult {
  readonly outputDirectory: string;
  readonly report: AnalysisRunReport;
  readonly interactions: FinalizedInteractionAnalysis;
  readonly statistics: StageMAssemblyStatistics;
}
