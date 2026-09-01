export {
  createCommandBackend,
  createOpencodeBackend,
  extractSessionId,
  spawnAsync
} from "./backend.ts";
export { extractJsonBlock, repairUnescapedQuotes } from "./output-parse.ts";
export {
  buildAreaExpected,
  buildAreaInputMd,
  buildAreaTaskMdForSubagent,
  buildFeatureExpected,
  buildInputMd,
  buildTaskMdForSubagent,
  featureTitleParts
} from "./prompt.ts";
export type {
  AreaExpected,
  AreaExpectedFeatureEntry,
  ExpectedDefault,
  ExpectedRestatedFacts,
  ExpectedTitleParts,
  FeatureExpected,
  FeatureTitleParts,
  PromptContext,
  SubagentPaths
} from "./prompt.ts";
export { linkGapAuditToReqModel } from "./gap-audit-link.ts";
export type { GapAuditLinks } from "./gap-audit-link.ts";
export {
  buildNameTraceLookup,
  nameTraceKey,
  renderCitationSeed,
  renderNameTraceSection,
  renderTitleHint
} from "./name-trace.ts";
export type { NameTraceLookup } from "./name-trace.ts";
export {
  validateCitations,
  validateRestatedFacts,
  validateTitle
} from "./validate.ts";
export {
  areaDirFor,
  DEFAULT_MAX_AREA_FEATURES,
  DEFAULT_MAX_AREA_TASK_BYTES,
  defaultCheckScriptPath,
  expandAreaRenderItems,
  expandRenderItems,
  extractToolCalls,
  planAutoRenderItems,
  prepareAreaInputs,
  prepareAutoInputs,
  prepareFeatureInputs,
  renderAllAreas,
  renderAllAreasUnified,
  renderAllFeatures,
  renderAllFeaturesUnified,
  renderAreaToDisk,
  renderAreaUnified,
  renderDirFor,
  renderFeatureToDisk,
  renderFeatureUnified,
  runPool
} from "./orchestrate.ts";
export type {
  AutoRenderDecision,
  AutoRenderPlan,
  AutoRenderThresholds,
  PrepareManifestEntry,
  PrepareRenderOptions,
  RenderManifestMetadata
} from "./orchestrate.ts";
export {
  mergeAreaReqText,
  mergeAreaReqTxt,
  mergeReqText,
  mergeReqTxt,
  stripLeadingTitle
} from "./merge.ts";
export {
  snapshotAreaReq,
  snapshotAreaReqTxt,
  snapshotMixedReq,
  snapshotMixedReqTxt,
  snapshotReq,
  snapshotReqTxt
} from "./snapshot.ts";
export type { AreaSnapshotResult, SnapshotResult, TxtSnapshotResult } from "./snapshot.ts";
export { parseAgentArguments, runAgentStage2 } from "./cli.ts";
export type { AgentCliIo } from "./types.ts";
export type {
  AgentRenderOptions,
  AreaAttemptResult,
  AreaRenderItem,
  AreaRenderOutput,
  AttemptResult,
  AttemptWarning,
  BackendErrorReason,
  BackendResult,
  BackendRunOptions,
  Citation,
  Clock,
  FeatureAttemptResult,
  FeatureRenderResult,
  InvalidCitation,
  RenderBackend,
  RenderItem,
  RenderOutput,
  RestatedFacts,
  SleepFn,
  SpawnFn,
  SpawnOptions,
  SpawnResult,
  ToolCall
} from "./types.ts";
