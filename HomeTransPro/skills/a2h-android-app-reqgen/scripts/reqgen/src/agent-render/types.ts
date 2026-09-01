import type {
  ReqArea,
  ReqFeature
} from "../contracts/index.ts";
import type { GapAuditLinks } from "./gap-audit-link.ts";
import type { NameTraceLookup } from "./name-trace.ts";

/** One renderable req item: a Feature plus the Area that gives it context.
 * @deprecated Use AreaRenderItem for per-Area rendering. */
export interface RenderItem {
  readonly area: ReqArea;
  readonly feature: ReqFeature;
}

/** One renderable Area item: an Area with all its Features. */
export interface AreaRenderItem {
  readonly area: ReqArea;
}

export interface BackendRunOptions {
  readonly prompt: string;
  /** project.root — the Agent's read-only exploration boundary. */
  readonly cwd: string;
  readonly agentName: string;
  /** Carried over on retries so the backend continues the same session. */
  readonly sessionId?: string;
}

export type BackendErrorReason = "execution-failed" | "json-decode-error";

/** Stats extracted from backend CLI output (claude --output-format json
 * envelope, or opencode --format json NDJSON stream). */
export interface BackendStats {
  readonly durationMs: number;
  /** API-time portion of durationMs. 0 when the backend doesn't report it. */
  readonly durationApiMs: number;
  /** Number of agent turns. 0 when the backend doesn't report it. */
  readonly numTurns: number;
  readonly totalCostUsd: number;
  readonly modelUsage: Record<string, unknown>;
  readonly sessionId: string;
}

export interface BackendResult {
  readonly status: "ok" | "error";
  readonly errorReason?: BackendErrorReason;
  readonly stdout: string;
  readonly stderr: string;
  /** Parsed Agent JSON when status is "ok". */
  readonly output?: unknown;
  readonly sessionId?: string;
  readonly error?: string;
  /** Stats extracted from backend CLI output. */
  readonly stats?: BackendStats;
}

export interface RenderBackend {
  run(opts: BackendRunOptions): Promise<BackendResult>;
}

export interface SpawnResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

export interface SpawnOptions {
  readonly cwd?: string;
  readonly shell?: boolean;
  readonly input?: string;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => Promise<SpawnResult>;

export type SleepFn = (ms: number) => Promise<void>;
export type Clock = () => number;

export interface Citation {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly snippet: string;
}

export interface RestatedFacts {
  readonly controlType?: string;
  readonly default?: unknown;
  readonly options?: readonly string[];
  /** IDs of every non-unknown StageM Effect that the body claims to cover. */
  readonly effectIds?: readonly string[];
}

/** Structured JSON the Agent is asked to produce inside a ```json block. */
export interface RenderOutput {
  readonly requirementId?: string;
  readonly title?: string;
  readonly body?: string;
  readonly restatedFacts?: RestatedFacts;
  readonly citations?: readonly Citation[];
  readonly confidence?: string;
  readonly status?: string;
}

/** Per-Feature result within an Area-level Agent output. */
export interface FeatureRenderResult {
  /** Omitted for an existing StageM ReqFeature-backed entry. */
  readonly kind?: undefined;
  readonly requirementId?: string;
  /** Present (length > 1) when the Agent decided this one req item covers
   * more than one Control's ReqFeature — e.g. a dialog's 确定/取消/关闭
   * buttons judged to be one functional decision point, or Controls whose
   * computed titles collided because they are layout variants of the same
   * conceptual control — every covered requirementId (including this
   * entry's own `requirementId`) is listed here. Absent, or a single-item
   * array, means this entry stands for exactly one Control, same as
   * before. */
  readonly mergedRequirementIds?: readonly string[];
  /** Redundant cross-check against requirementId: the 1-based position of
   * this control in the "## features" enumeration, as stated right next to
   * its requirementId there. Lets the merge step detect a wrong id/content
   * pairing (right content, id borrowed from a nearby control) even when
   * the id itself is a real, correctly-spelled id — see PRD discussion on
   * the PermissionAuthorizationDialog/UsbStorageFolderDialog mixup. Only
   * checked for a non-merged entry — see validateAreaOutput. */
  readonly controlIndex?: number;
  readonly title?: string;
  readonly body?: string;
  readonly restatedFacts?: RestatedFacts;
  readonly citations?: readonly Citation[];
  readonly confidence?: string;
  readonly status?: string;
}

/** A source-backed Control discovered by the per-Area Stage2 Agent. */
export interface AgentAddedFeatureRenderResult {
  readonly kind: "agent-added";
  readonly title?: string;
  readonly body?: string;
  readonly citations?: readonly Citation[];
  readonly confidence?: string;
  readonly status?: string;
}

export type AreaFeatureRenderResult =
  | FeatureRenderResult
  | AgentAddedFeatureRenderResult;

/** One StageM ReqFeature the Stage2 Agent excluded after source review. */
export interface ExcludedFeatureRenderResult {
  readonly requirementId?: string;
  readonly rationale?: string;
  readonly citations?: readonly Citation[];
}

/** Area-level structured JSON the Agent produces when rendering per-Area. */
export interface AreaRenderOutput {
  readonly areaId?: string;
  /** One-paragraph description of the Area's own purpose; framework-rendered
   * fields (name/canonicalPath/preconditions) must not be repeated here. */
  readonly areaDescription?: string;
  /** The Agent's final source-grounded route for this Area, or an explicit
   * "confirmed unreachable" conclusion with evidence when no route exists. */
  readonly accessPath?: string;
  /** Only meaningful alongside accessPath: true when the Agent found an
   * actual access path, false when it confirms the Area is genuinely
   * unreachable. Drives whether the Area is dropped from req.md entirely:
   * by default (mergeAreaReqMarkdown/mergeAreaReqText with
   * includeUnreachableAreas unset) an Area judged unreachable is dropped;
   * passing includeUnreachableAreas: true (CLI: --with-unreachable-area)
   * instead sinks it after every Area judged reachable, without dropping
   * its content. */
  readonly reachable?: boolean;
  /** Retained/modified StageM Features plus source-backed additions. */
  readonly features?: readonly AreaFeatureRenderResult[];
  /** Explicit, source-cited removals from the StageM Feature baseline. */
  readonly excludedFeatures?: readonly ExcludedFeatureRenderResult[];
  readonly confidence?: string;
  readonly status?: string;
}

export interface ToolCall {
  readonly tool: string;
  readonly pattern: string;
}

export interface InvalidCitation {
  readonly citation: Citation;
  readonly reason: "outside-project-root" | "file-not-found" | "snippet-mismatch";
}

export type AttemptWarning =
  | { readonly source: "citation" } & InvalidCitation
  | { readonly source: "restatedFacts"; readonly field: string }
  | { readonly source: "title"; readonly reason: string };

export interface AttemptResult {
  readonly status: "ok" | "error";
  /** True only once this result has gone through an actual finalize step
   * (orchestrate.ts's finalizeAttempt, or reqgen-selfcheck.mjs's `finalize`
   * for subagent mode) — absent/false means this is, at most, a raw
   * not-yet-validated draft that happens to be sitting at the same path
   * (the subagent protocol). Readers (isUnitDone, snapshot.ts's readAttempt) must treat
   * that the same as "not rendered yet", not as a completed result. */
  readonly finalized?: boolean;
  readonly errorReason?: BackendErrorReason;
  readonly error?: string;
  readonly title?: string;
  /** True when the Agent title passed validateTitle; absent on error. */
  readonly titleValid?: boolean;
  readonly body?: string;
  readonly restatedFacts?: RestatedFacts;
  readonly citations?: readonly Citation[];
  readonly confidence?: string;
  readonly citationsValid: boolean;
  readonly invalidCitations?: readonly InvalidCitation[];
  readonly restatedFactsValid: boolean;
  readonly restatedFactsMismatches?: readonly string[];
  readonly warnings?: readonly AttemptWarning[];
  readonly toolCalls?: readonly ToolCall[];
  readonly attempt: number;
}

/** Per-Feature result within an Area attempt. */
export interface FeatureAttemptResult {
  readonly status: "ok" | "error";
  readonly error?: string;
  readonly title?: string;
  readonly titleValid?: boolean;
  readonly body?: string;
  readonly restatedFacts?: RestatedFacts;
  readonly citations?: readonly Citation[];
  readonly confidence?: string;
  readonly citationsValid: boolean;
  readonly invalidCitations?: readonly InvalidCitation[];
  readonly restatedFactsValid: boolean;
  readonly restatedFactsMismatches?: readonly string[];
  readonly warnings?: readonly AttemptWarning[];
  /** Full Feature ids (not short requirementIds), in Area.features order,
   * that this result's title/body jointly cover when the Agent merged
   * multiple Controls into one req item — see
   * FeatureRenderResult.mergedRequirementIds. Every member of the group
   * carries this identical array (including its own id), so merge.ts can
   * detect the group from any member and render its content exactly once,
   * at the position of whichever member appears first in this array.
   * Absent for a standalone (non-merged) Feature. */
  readonly mergedFeatureIds?: readonly string[];
}

export interface AddedFeatureAttemptResult {
  readonly status: "ok" | "error";
  readonly error?: string;
  readonly title?: string;
  readonly body?: string;
  readonly citations?: readonly Citation[];
  readonly confidence?: string;
  readonly citationsValid: boolean;
  readonly invalidCitations?: readonly InvalidCitation[];
}

export interface ExcludedFeatureAttemptResult {
  /** Full StageM Feature id after short-id reconciliation. */
  readonly featureId: string;
  readonly rationale: string;
  readonly citations: readonly Citation[];
  readonly citationsValid: boolean;
  readonly invalidCitations?: readonly InvalidCitation[];
}

/** Area-level attempt result: one Agent session rendering all Features of an Area. */
export interface AreaAttemptResult {
  readonly status: "ok" | "error";
  /** See AttemptResult.finalized. */
  readonly finalized?: boolean;
  readonly errorReason?: BackendErrorReason;
  readonly error?: string;
  readonly areaId: string;
  readonly areaDescription?: string;
  /** See AreaRenderOutput.accessPath. */
  readonly accessPath?: string;
  /** True only when the Area Agent supplied a non-empty user-facing path. */
  readonly accessPathValid?: boolean;
  /** See AreaRenderOutput.reachable. */
  readonly reachable?: boolean;
  readonly features: ReadonlyMap<string, FeatureAttemptResult>;
  /** Source-backed render-time additions, ordered as the Agent produced them. */
  readonly addedFeatures?: readonly AddedFeatureAttemptResult[];
  /** Source-backed exclusions, ordered as the Agent produced them. */
  readonly excludedFeatures?: readonly ExcludedFeatureAttemptResult[];
  readonly toolCalls?: readonly ToolCall[];
  readonly attempt: number;
}

export type LaunchMode = "subagent" | "shell" | "shell-legacy";

export interface AgentCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface AgentRenderOptions {
  readonly backend: RenderBackend;
  readonly projectRoot: string;
  /** Finalized StageM run directory supplied to the Stage 2 CLI. */
  readonly inputDirectory?: string;
  /** Stage 2 output directory supplied to the Stage 2 CLI. */
  readonly outputDirectory?: string;
  /** Written into Law rule 11 as the analysis-mode caveat. */
  readonly analysisMode: string;
  /** CLI launch mode (e.g. "shell", "shell-legacy", "subagent"). */
  readonly launchMode: LaunchMode;
  /** <output>/rendering */
  readonly renderDir: string;
  /** Passed to the backend; default "reqgen-renderer". */
  readonly agentName?: string;
  /** gap-audit candidates linked to each Feature/Area's `## unresolved`
   * (PRD-0007). Always loaded for agent-mode runs — unlike nameTrace, there
   * is no legacy-run fallback. */
  readonly gapAuditLinks: GapAuditLinks;
  /** Grounds title translation and citation seeding; absent when the
   * StageM run does not contain name-traceability.json source inputs. */
  readonly nameTrace?: NameTraceLookup;
  readonly concurrency?: number;
  readonly maxRetries?: number;
  readonly backoffMs?: number;
  readonly sleepFn?: SleepFn;
  readonly clock?: Clock;
  /** Skip post-merge audit + fix agent (shell / shell-legacy modes). */
  readonly noAuditFix?: boolean;
  /** Reuse finalized output.json files from an interrupted shell run. */
  readonly resume?: boolean;
}
