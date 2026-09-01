import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { buildNameTraceEntries } from "../analysis/names/index.ts";
import {
  ensureOutputDirectoryEmpty,
  OutputDirectoryNotEmptyError
} from "../core/output-guard.ts";
import { renderReqDraft } from "../generation/index.ts";
import {
  GenerationError,
  filterRenderableAreas,
  loadStage2AreaGraph,
  loadStage2GapAudit,
  loadStage2InputWithReport,
  sortAreasReachableFirst
} from "../stage2-input.ts";
import { loadStage2NameTraceabilityInput } from "../stage2-name-trace-input.ts";
import {
  createClaudeBackend,
  createCommandBackend,
  createOpencodeBackend
} from "./backend.ts";
import { linkGapAuditToReqModel, type GapAuditLinks } from "./gap-audit-link.ts";
import { mergeAreaReqMarkdown, mergeAreaReqTxt, mergeReqMarkdown, mergeReqTxt } from "./merge.ts";
import { buildNameTraceLookup, type NameTraceLookup } from "./name-trace.ts";
import {
  defaultCheckScriptPath,
  DEFAULT_MAX_AREA_FEATURES,
  DEFAULT_MAX_AREA_TASK_BYTES,
  expandAreaRenderItems,
  expandRenderItems,
  planAutoRenderItems,
  prepareAreaInputs,
  prepareAutoInputs,
  prepareFeatureInputs,
  renderAllAreas,
  renderAllAreasUnified,
  renderAllFeatures,
  renderAllFeaturesUnified,
  writeRenderList,
  type AutoRenderPlan,
  type AutoRenderThresholds,
  type PrepareManifestEntry
} from "./orchestrate.ts";
// overviewQuoteCheck is kept in overview.ts for programmatic use by other modules
import { runPostMergeAudit } from "./post-merge-fix.ts";
import {
  snapshotAreaReq,
  snapshotAreaReqTxt,
  snapshotMixedReq,
  snapshotMixedReqTxt,
  snapshotReq,
  snapshotReqTxt,
  writeReqTxtFiles
} from "./snapshot.ts";
import type { AgentCliIo, AreaAttemptResult, AttemptResult, LaunchMode, RenderBackend } from "./types.ts";
import type { AnalysisRunReport, AreaGraphView, ReqModelArtifact } from "../contracts/index.ts";

class AgentUsageError extends Error {}

/** "subagent" (default): CLI only prepares task.md/expected.json
 * per unit — no backend is spawned; rendering happens via an agent tool outside
 * this process. "shell": one-shot subprocess-per-unit path using the unified
 * task.md + self-check/finalize protocol. "shell-legacy":
 * pre-normalize inline-prompt path — all backends receive the full prompt on
 * stdin and return JSON on stdout, with validation done by this process. */
interface AgentOptions {
  readonly inputDirectory: string;
  readonly outputDirectory: string;
  readonly projectRoot?: string;
  readonly mode: LaunchMode;
  readonly backendName: string;
  readonly agentName: string;
  readonly aiCommand?: string;
  readonly concurrency: number;
  readonly maxRetries: number;
  readonly backoffMs: number;
  readonly snapshot: boolean;
  readonly perFeature: boolean;
  readonly perArea: boolean;
  readonly maxAreaFeatures: number;
  readonly maxAreaTaskBytes: number;
  /** Default false: Areas the Agent judges unreachable (AreaRenderOutput's
   * "reachable": false, or no confirmed access path) are dropped from
   * output entirely instead of being sunk to the end — see
   * MergeAreaOptions.includeUnreachableAreas. */
  readonly withUnreachableArea: boolean;
  /** Skip post-merge audit + fix agent (shell / shell-legacy modes). */
  readonly noAuditFix: boolean;
  /** Whether --output was explicitly set on the command line. */
  readonly outputExplicit: boolean;
  /** Whether --resume was explicitly set to an existing shell output path. */
  readonly resume: boolean;
}

function parseMode(value: string | undefined): LaunchMode {
  if (value === undefined) return "subagent";
  if (value === "subagent" || value === "shell" || value === "shell-legacy") return value;
  throw new AgentUsageError(`--mode must be "subagent", "shell", or "shell-legacy", got ${value}`);
}

const agentValueOptions = new Set([
  "input",
  "output",
  "resume",
  "mode",
  "project-root",
  "backend",
  "agent-name",
  "ai-command",
  "concurrency",
  "max-retries",
  "backoff-ms",
  "max-area-features",
  "max-area-task-bytes"
]);

function takeValue(
  args: readonly string[],
  index: number,
  name: string,
  inline: string | undefined
): string {
  const value = inline ?? args[index + 1];
  if (
    value === undefined ||
    value.trim().length === 0 ||
    (inline === undefined && value.startsWith("--"))
  ) {
    throw new AgentUsageError(`Option requires a value: --${name}`);
  }
  return value;
}

function positiveInteger(value: string, name: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new AgentUsageError(`--${name} must be a positive integer, got ${value}`);
  }
  return result;
}

export function parseAgentArguments(args: readonly string[]): AgentOptions {
  const normalized = args[0] === "--" ? args.slice(1) : args;
  const values = new Map<string, string>();
  let snapshot = false;
  let perFeature = false;
  let perArea = false;
  let withUnreachableArea = false;
  let noAuditFix = false;
  for (let index = 0; index < normalized.length; index += 1) {
    const token = normalized[index];
    if (token === "--snapshot") {
      if (snapshot) throw new AgentUsageError("--snapshot may be provided once");
      snapshot = true;
      continue;
    }
    if (token === "--per-feature") {
      if (perFeature) throw new AgentUsageError("--per-feature may be provided once");
      perFeature = true;
      continue;
    }
    if (token === "--per-area") {
      if (perArea) throw new AgentUsageError("--per-area may be provided once");
      perArea = true;
      continue;
    }
    if (token === "--with-unreachable-area") {
      if (withUnreachableArea) {
        throw new AgentUsageError("--with-unreachable-area may be provided once");
      }
      withUnreachableArea = true;
      continue;
    }
    if (token === "--no-audit-fix") {
      if (noAuditFix) throw new AgentUsageError("--no-audit-fix may be provided once");
      noAuditFix = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new AgentUsageError(`Unexpected argument: ${token}`);
    }
    const separator = token.indexOf("=");
    const name = token.slice(2, separator === -1 ? undefined : separator);
    if (!agentValueOptions.has(name)) {
      throw new AgentUsageError(`Unknown option: --${name}`);
    }
    if (values.has(name)) {
      throw new AgentUsageError(`Option may be provided once: --${name}`);
    }
    const inline = separator === -1 ? undefined : token.slice(separator + 1);
    values.set(name, takeValue(normalized, index, name, inline));
    if (inline === undefined) index += 1;
  }
  const input = values.get("input");
  if (input === undefined) {
    throw new AgentUsageError("Missing required option: --input");
  }
  const inputDirectory = resolve(input);
  const mode = parseMode(values.get("mode"));
  const resume = values.has("resume");
  if (resume && values.has("output")) {
    throw new AgentUsageError("--resume cannot be combined with --output");
  }
  if (resume && mode !== "shell") {
    throw new AgentUsageError("--resume requires --mode shell");
  }
  if (resume && snapshot) {
    throw new AgentUsageError("--resume cannot be combined with --snapshot");
  }
  const outputExplicit = values.has("output");
  if (perFeature && perArea) {
    throw new AgentUsageError("--per-feature cannot be combined with --per-area");
  }
  return {
    inputDirectory,
    outputDirectory: resume
      ? resolve(values.get("resume") as string)
      : outputExplicit
      ? resolve(values.get("output") as string)
      : join(inputDirectory, "generation"),
    projectRoot: values.has("project-root")
      ? resolve(values.get("project-root") as string)
      : undefined,
    mode,
    backendName: values.get("backend") ?? "claude",
    agentName: values.get("agent-name") ?? "reqgen-renderer",
    aiCommand: values.get("ai-command"),
    concurrency: values.has("concurrency")
      ? positiveInteger(values.get("concurrency") as string, "concurrency")
      : 8,
    maxRetries: values.has("max-retries")
      ? positiveInteger(values.get("max-retries") as string, "max-retries")
      : 5,
    backoffMs: values.has("backoff-ms")
      ? positiveInteger(values.get("backoff-ms") as string, "backoff-ms")
      : 5000,
    snapshot,
    perFeature,
    perArea,
    maxAreaFeatures: values.has("max-area-features")
      ? positiveInteger(values.get("max-area-features") as string, "max-area-features")
      : DEFAULT_MAX_AREA_FEATURES,
    maxAreaTaskBytes: values.has("max-area-task-bytes")
      ? positiveInteger(values.get("max-area-task-bytes") as string, "max-area-task-bytes")
      : DEFAULT_MAX_AREA_TASK_BYTES,
    withUnreachableArea,
    noAuditFix,
    outputExplicit,
    resume
  };
}

function buildBackend(options: AgentOptions): RenderBackend {
  if (options.aiCommand !== undefined) {
    return createCommandBackend(options.aiCommand);
  }
  if (options.backendName === "claude") {
    return createClaudeBackend({ legacy: options.mode === "shell-legacy" });
  }
  if (options.backendName === "opencode") {
    return createOpencodeBackend();
  }
  throw new AgentUsageError(
    `Unknown backend: ${options.backendName} (use --ai-command for custom backends)`
  );
}

function summary(
  status: "ok" | "interrupted",
  options: AgentOptions,
  totalAreas: number,
  totalFeatures: number,
  aiRendered: number
): string {
  return JSON.stringify({
    status,
    output: options.outputDirectory,
    renderDir: join(options.outputDirectory, "rendering"),
    totalAreas,
    totalFeatures,
    aiRendered,
    fallback: totalFeatures - aiRendered
  }, null, 2);
}

function aiRenderedCountArea(results: ReadonlyMap<string, AreaAttemptResult>): number {
  let aiRendered = 0;
  for (const areaResult of results.values()) {
    if (areaResult.status !== "ok") continue;
    for (const featureResult of areaResult.features.values()) {
      if (featureResult.status === "ok" && featureResult.body !== undefined) {
        aiRendered += 1;
      }
    }
  }
  return aiRendered;
}

function aiRenderedCountFeature(results: ReadonlyMap<string, AttemptResult>): number {
  let aiRendered = 0;
  for (const result of results.values()) {
    if (result.status === "ok" && result.body !== undefined) aiRendered += 1;
  }
  return aiRendered;
}

type DispatchMode = "auto" | "area" | "feature";

function dispatchMode(options: AgentOptions): DispatchMode {
  if (options.perFeature) return "feature";
  if (options.perArea) return "area";
  return "auto";
}

function autoThresholds(options: AgentOptions): AutoRenderThresholds {
  return {
    maxAreaFeatures: options.maxAreaFeatures,
    maxAreaTaskBytes: options.maxAreaTaskBytes
  };
}

async function loadAutoManifestEntries(
  outputDirectory: string,
  reqModel: ReqModelArtifact
): Promise<readonly PrepareManifestEntry[]> {
  const manifestPath = join(outputDirectory, "render-manifest.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new GenerationError(
      "STAGE2_AUTO_MANIFEST_MISSING",
      `run Stage2 prepare before snapshot (${manifestPath})`,
      { cause: error }
    );
  }
  if (typeof parsed !== "object" || parsed === null || !Array.isArray(
    (parsed as { entries?: unknown }).entries
  )) {
    throw new GenerationError(
      "STAGE2_AUTO_MANIFEST_INVALID", `invalid Stage2 manifest: ${manifestPath}`
    );
  }
  const featureOwners = new Map(reqModel.areas.flatMap((area) =>
    area.features.map((feature) => [feature.id, area.id] as const)
  ));
  return (parsed as { entries: unknown[] }).entries.map((raw, index) => {
    if (typeof raw !== "object" || raw === null) {
      throw new GenerationError(
        "STAGE2_AUTO_MANIFEST_INVALID_ENTRY", `invalid manifest entry: ${index}`
      );
    }
    const entry = raw as Record<string, unknown>;
    if (
      (entry.kind !== "area" && entry.kind !== "feature") ||
      typeof entry.id !== "string" ||
      typeof entry.taskPath !== "string" ||
      typeof entry.expectedPath !== "string" ||
      typeof entry.outputPath !== "string"
    ) {
      throw new GenerationError(
        "STAGE2_AUTO_MANIFEST_INVALID_ENTRY", `invalid manifest entry: ${index}`
      );
    }
    const inferredAreaId = entry.kind === "area"
      ? entry.id
      : featureOwners.get(entry.id);
    const areaId = typeof entry.areaId === "string" ? entry.areaId : inferredAreaId;
    if (areaId === undefined) {
      throw new GenerationError(
        "STAGE2_AUTO_MANIFEST_UNKNOWN_FEATURE", `unknown manifest Feature: ${entry.id}`
      );
    }
    return {
      kind: entry.kind,
      id: entry.id,
      areaId,
      taskPath: entry.taskPath,
      expectedPath: entry.expectedPath,
      outputPath: entry.outputPath
    };
  });
}

/** Recomputed via renderReqDraft (StageM's deterministic layer)
 * rather than reading generation/req.md off disk — the merge template
 * is then always hash-verified against this run's req-model/area-graph
 * instead of trusting a plain text file that could be stale or hand-edited.
 * The Agent-rendered output still overwrites req.md in the end. */
async function loadTemplate(
  inputDirectory: string,
  report: AnalysisRunReport,
  fullReqModel: ReqModelArtifact
): Promise<string> {
  const graph = await loadStage2AreaGraph(inputDirectory, report, fullReqModel);
  return renderReqDraft(fullReqModel, graph);
}

// runPostMergeAudit is in post-merge-fix.ts

async function runSnapshot(
  options: AgentOptions,
  io: AgentCliIo
): Promise<number> {
  const { reqModel: loadedReqModel, report } = await loadStage2InputWithReport(
    options.inputDirectory
  );
  const sortedReqModel = sortAreasReachableFirst(loadedReqModel);
  const reqModel = filterRenderableAreas(sortedReqModel);
  const renderDir = join(options.outputDirectory, "rendering");

  // Always produce both formats: req.md (markdown) + req-{idx}.txt (plain text).
  const templateText = await loadTemplate(options.inputDirectory, report, reqModel);
  const graph = await loadStage2AreaGraph(options.inputDirectory, report, reqModel);

  const mode = dispatchMode(options);
  if (mode === "feature") {
    const mergeOptions = { includeUnreachableAreas: options.withUnreachableArea };
    const mdResult = await snapshotReq(reqModel, reqModel, renderDir, options.outputDirectory, templateText, mergeOptions);
    const txtResult = await snapshotReqTxt(reqModel, reqModel, graph, renderDir, options.outputDirectory, mergeOptions);
    io.stdout(JSON.stringify({
      status: "ok",
      md: mdResult,
      txt: txtResult
    }, null, 2) + "\n");
  } else if (mode === "area") {
    const mergeOptions = { includeUnreachableAreas: options.withUnreachableArea };
    const mdResult = await snapshotAreaReq(
      reqModel, reqModel, renderDir, options.outputDirectory, templateText, mergeOptions
    );
    const txtResult = await snapshotAreaReqTxt(
      reqModel, reqModel, graph, renderDir, options.outputDirectory, mergeOptions
    );
    io.stdout(JSON.stringify({
      status: "ok",
      md: mdResult,
      txt: txtResult
    }, null, 2) + "\n");
  } else {
    const entries = await loadAutoManifestEntries(options.outputDirectory, reqModel);
    const mergeOptions = { includeUnreachableAreas: options.withUnreachableArea };
    const mdResult = await snapshotMixedReq(
      reqModel, reqModel, renderDir, options.outputDirectory, templateText, entries, mergeOptions
    );
    const txtResult = await snapshotMixedReqTxt(
      reqModel, reqModel, graph, renderDir, options.outputDirectory, entries, mergeOptions
    );
    io.stdout(JSON.stringify({
      status: "ok",
      dispatchMode: "auto",
      md: mdResult,
      txt: txtResult
    }, null, 2) + "\n");
  }
  return 0;
}

async function loadGapAuditLinks(
  inputDirectory: string,
  report: AnalysisRunReport,
  fullReqModel: ReqModelArtifact
): Promise<GapAuditLinks> {
  const gapAudit = await loadStage2GapAudit(inputDirectory, report, fullReqModel);
  return linkGapAuditToReqModel(fullReqModel, gapAudit);
}

/** Absent when the StageM run has no name-traceability input; the Agent may
 * inspect source only to resolve presentation names, never to add Features. */
async function loadNameTrace(
  inputDirectory: string,
  reqModel: ReqModelArtifact
): Promise<NameTraceLookup | undefined> {
  const input = await loadStage2NameTraceabilityInput(inputDirectory, reqModel);
  if (input === undefined) return undefined;
  return buildNameTraceLookup(buildNameTraceEntries({ ...input, reqModel }));
}

/** `reqModel` (post-filterRenderableAreas) decides what gets sent to the
 * Agent; `fullReqModel` must be the same, unfiltered req-model templateText
 * was rendered from, so the merge walk's Area/Feature positions line up with
 * the template text — filtering some Areas out of rendering must not desync
 * it from the template it is walking. */
async function runRenderPerFeature(
  reqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  options: AgentOptions,
  io: AgentCliIo,
  templateText: string,
  graph: AreaGraphView,
  nameTrace: NameTraceLookup | undefined,
  gapAuditLinks: GapAuditLinks,
  backend: RenderBackend,
  renderDir: string,
  analysisMode: string,
  unified: boolean
): Promise<void> {
  const items = expandRenderItems(reqModel);
  const totalAreas = reqModel.areas.length;
  const totalFeatures = items.length;
  const results = new Map<string, AttemptResult>();
  let interrupted = false;
  process.once("SIGINT", () => {
    interrupted = true;
    io.stdout(summary(
      "interrupted", options, totalAreas, totalFeatures, aiRenderedCountFeature(results)
    ) + "\n");
    process.exit(0);
  });
  const agentOpts = {
    backend,
    projectRoot: options.projectRoot as string,
    inputDirectory: options.inputDirectory,
    outputDirectory: options.outputDirectory,
    analysisMode,
    launchMode: options.mode,
    renderDir,
    agentName: options.agentName,
    concurrency: options.concurrency,
    maxRetries: options.maxRetries,
    backoffMs: options.backoffMs,
    nameTrace,
    gapAuditLinks,
    noAuditFix: options.noAuditFix,
    resume: options.resume
  };
  const rendered = unified
    ? await renderAllFeaturesUnified(items, reqModel, agentOpts)
    : await renderAllFeatures(items, reqModel, agentOpts);
  for (const [id, result] of rendered) results.set(id, result);
  if (!interrupted) {
    // Always write both formats: req.md (markdown) + req-{idx}.txt (plain text).
    const mergeOptions = { includeUnreachableAreas: options.withUnreachableArea };
    const mdText = mergeReqMarkdown(fullReqModel, reqModel, results, templateText, mergeOptions);
    const txtAreas = mergeReqTxt(fullReqModel, reqModel, results, graph, mergeOptions);

    await writeFile(join(options.outputDirectory, "req.md"), mdText, "utf8");
    await writeReqTxtFiles(options.outputDirectory, txtAreas);

    // Post-merge audit + optional fix agent (shell / shell-legacy modes)
    if (!options.noAuditFix) {
      await runPostMergeAudit(
        join(options.outputDirectory, "req.md"),
        options.inputDirectory,
        options.outputDirectory,
        options.mode,
        io
      );
    }

    io.stdout(summary(
      "ok", options, totalAreas, totalFeatures, aiRenderedCountFeature(results)
    ) + "\n");
  }
}

/** See runRenderPerFeature for why both a renderable and a full req-model
 * are needed. */
async function runRenderPerArea(
  reqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  options: AgentOptions,
  io: AgentCliIo,
  templateText: string,
  graph: AreaGraphView,
  nameTrace: NameTraceLookup | undefined,
  gapAuditLinks: GapAuditLinks,
  backend: RenderBackend,
  renderDir: string,
  analysisMode: string,
  unified: boolean
): Promise<void> {
  const items = expandAreaRenderItems(reqModel);
  const totalAreas = reqModel.areas.length;
  const totalFeatures = items.reduce((sum, item) => sum + item.area.features.length, 0);
  const results = new Map<string, AreaAttemptResult>();
  let interrupted = false;
  process.once("SIGINT", () => {
    interrupted = true;
    io.stdout(summary(
      "interrupted", options, totalAreas, totalFeatures, aiRenderedCountArea(results)
    ) + "\n");
    process.exit(0);
  });
  const agentOpts = {
    backend,
    projectRoot: options.projectRoot as string,
    inputDirectory: options.inputDirectory,
    outputDirectory: options.outputDirectory,
    analysisMode,
    launchMode: options.mode,
    renderDir,
    agentName: options.agentName,
    concurrency: options.concurrency,
    maxRetries: options.maxRetries,
    backoffMs: options.backoffMs,
    nameTrace,
    gapAuditLinks,
    noAuditFix: options.noAuditFix,
    resume: options.resume
  };
  const rendered = unified
    ? await renderAllAreasUnified(items, reqModel, agentOpts)
    : await renderAllAreas(items, reqModel, agentOpts);
  for (const [id, result] of rendered) results.set(id, result);
  if (!interrupted) {
    // Always write both formats: req.md (markdown) + req-{idx}.txt (plain text).
    const mergeOptions = { includeUnreachableAreas: options.withUnreachableArea };
    await writeFile(
      join(options.outputDirectory, "req.md"),
      mergeAreaReqMarkdown(fullReqModel, reqModel, results, templateText, mergeOptions),
      "utf8"
    );
    const txtAreas = mergeAreaReqTxt(
      fullReqModel, reqModel, results, graph, mergeOptions
    );
    await writeReqTxtFiles(options.outputDirectory, txtAreas);

    // Post-merge audit + optional fix agent (shell / shell-legacy modes)
    if (!options.noAuditFix) {
      await runPostMergeAudit(
        join(options.outputDirectory, "req.md"),
        options.inputDirectory,
        options.outputDirectory,
        options.mode,
        io
      );
    }

    io.stdout(summary(
      "ok", options, totalAreas, totalFeatures, aiRenderedCountArea(results)
    ) + "\n");
  }
}

function prepareSummary(
  options: AgentOptions,
  checkScriptPath: string,
  totalAreas: number,
  entries: readonly PrepareManifestEntry[],
  renderList: { readonly listPath: string; readonly manifestPath: string; readonly done: number; readonly pending: number }
): string {
  return JSON.stringify({
    status: "ok",
    mode: "subagent",
    dispatchMode: dispatchMode(options),
    output: options.outputDirectory,
    renderDir: join(options.outputDirectory, "rendering"),
    checkScript: checkScriptPath,
    renderList: renderList.listPath,
    renderManifest: renderList.manifestPath,
    totalAreas,
    total: entries.length,
    areaUnits: entries.filter((entry) => entry.kind === "area").length,
    featureUnits: entries.filter((entry) => entry.kind === "feature").length,
    done: renderList.done,
    pending: renderList.pending,
    entries
  }, null, 2);
}

/** Writes task.md + expected.json for every renderable unit, plus
 * render-list.md/render-manifest.json (see writeRenderList) — never spawns a
 * backend. Turning each manifest entry into an output.json is the job of a
 * subagent, dispatched by the main Agent running skills/a2h-android-app-reqgen (see
 * references/subagent-render.md), not this CLI process. Idempotent and safe
 * to rerun anytime, including to resume an interrupted batch: it never
 * touches draft.json/output.json, and always recomputes render-list.md from
 * whichever output.json files already exist on disk. */
async function runPrepare(
  options: AgentOptions,
  io: AgentCliIo
): Promise<number> {
  if (options.projectRoot === undefined) {
    throw new AgentUsageError(
      "--mode subagent requires --project-root <android-project> " +
      "(the subagent's read-only exploration boundary)"
    );
  }
  const { reqModel: loadedReqModel, report } = await loadStage2InputWithReport(
    options.inputDirectory
  );
  const sortedReqModel = sortAreasReachableFirst(loadedReqModel);
  const reqModel = filterRenderableAreas(sortedReqModel);
  const nameTrace = await loadNameTrace(options.inputDirectory, reqModel);
  const gapAuditLinks = await loadGapAuditLinks(options.inputDirectory, report, reqModel);
  const renderDir = join(options.outputDirectory, "rendering");
  const analysisMode = report.semanticCompleteness ?? "unknown";
  const prepareOpts = {
    projectRoot: options.projectRoot,
    analysisMode,
    renderDir,
    gapAuditLinks,
    nameTrace
  };
  const mode = dispatchMode(options);
  let plan: AutoRenderPlan | undefined;
  let entries: readonly PrepareManifestEntry[];
  if (mode === "feature") {
    entries = await prepareFeatureInputs(expandRenderItems(reqModel), reqModel, prepareOpts);
  } else if (mode === "area") {
    entries = await prepareAreaInputs(expandAreaRenderItems(reqModel), reqModel, prepareOpts);
  } else {
    plan = planAutoRenderItems(
      expandAreaRenderItems(reqModel), reqModel, prepareOpts, autoThresholds(options)
    );
    entries = await prepareAutoInputs(plan, reqModel, prepareOpts);
  }
  const checkScriptPath = defaultCheckScriptPath();
  const renderList = await writeRenderList(
    options.outputDirectory,
    checkScriptPath,
    entries,
    {
      dispatchMode: mode,
      ...(plan === undefined ? {} : {
        thresholds: autoThresholds(options),
        decisions: plan.decisions
      })
    }
  );
  io.stdout(prepareSummary(options, checkScriptPath, reqModel.areas.length, entries, renderList) + "\n");
  return 0;
}

async function runRender(
  options: AgentOptions,
  io: AgentCliIo
): Promise<number> {
  if (options.projectRoot === undefined) {
    throw new AgentUsageError(
      "--mode shell requires --project-root <android-project> " +
      "(the Agent read-only exploration boundary)"
    );
  }
  const { reqModel: loadedReqModel, report } = await loadStage2InputWithReport(
    options.inputDirectory
  );
  const sortedReqModel = sortAreasReachableFirst(loadedReqModel);
  const reqModel = filterRenderableAreas(sortedReqModel);
  const nameTrace = await loadNameTrace(options.inputDirectory, reqModel);
  const gapAuditLinks = await loadGapAuditLinks(options.inputDirectory, report, reqModel);
  const templateText = await loadTemplate(options.inputDirectory, report, reqModel);
  // Load graph for both md-out (via loadTemplate above) and txt modes.
  const graph = await loadStage2AreaGraph(options.inputDirectory, report, reqModel);
  const backend = buildBackend(options);
  const renderDir = join(options.outputDirectory, "rendering");
  await mkdir(renderDir, { recursive: true });
  const analysisMode = report.semanticCompleteness ?? "unknown";
  // --mode shell: all backends use the unified protocol (task.md +
  // self-check/finalize). --mode shell-legacy: all backends use the
  // pre-normalize inline-prompt path (this process does its own validation).
  const unified = options.mode !== "shell-legacy";
  if (options.perFeature) {
    await runRenderPerFeature(
      reqModel, reqModel, options, io, templateText, graph, nameTrace, gapAuditLinks, backend,
      renderDir, analysisMode, unified
    );
  } else {
    await runRenderPerArea(
      reqModel, reqModel, options, io, templateText, graph, nameTrace, gapAuditLinks, backend,
      renderDir, analysisMode, unified
    );
  }
  return 0;
}

export async function runAgentStage2(
  argv: readonly string[],
  io: AgentCliIo
): Promise<number> {
  let options: AgentOptions;
  try {
    options = parseAgentArguments(argv);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  try {
    if (options.resume) {
      let isDirectory = false;
      try {
        isDirectory = (await stat(options.outputDirectory)).isDirectory();
      } catch {
        // Report a usage error below rather than silently starting a new run.
      }
      if (!isDirectory) {
        io.stderr(`--resume directory does not exist: ${options.outputDirectory}\n`);
        return 2;
      }
    }
    // Guard: refuse to overwrite an existing output directory when the user
    // explicitly set --output.  Auto-generated default paths and --snapshot
    // mode (which must read existing output.json) are exempt.
    if (options.outputExplicit && !options.snapshot) {
      try {
        await ensureOutputDirectoryEmpty(options.outputDirectory);
      } catch (error) {
        if (error instanceof OutputDirectoryNotEmptyError) {
          io.stderr(error.message + "\n");
          return 2;
        }
        throw error;
      }
    }

    if (options.snapshot) return await runSnapshot(options, io);
    return options.mode === "shell" || options.mode === "shell-legacy"
      ? await runRender(options, io)
      : await runPrepare(options, io);
  } catch (error) {
    const details = error instanceof GenerationError ? error.details ?? [] : [];
    io.stderr(
      `Stage 2 (agent) failed: ${
        error instanceof Error ? error.message : String(error)
      }\n${details.map((detail) => `${detail}\n`).join("")}`
    );
    return 1;
  }
}
