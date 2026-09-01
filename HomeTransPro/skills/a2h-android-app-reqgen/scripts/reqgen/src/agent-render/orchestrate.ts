import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ReqModelArtifact
} from "../contracts/index.ts";
import {
  buildAreaExpected,
  buildAreaInputMd,
  buildAreaTaskMdForSubagent,
  buildFeatureExpected,
  buildInputMd,
  buildTaskMdForSubagent,
  featureTitleParts,
  hasUnresolvedPathSegmentNames,
  type PromptContext,
  type SubagentPaths
} from "./prompt.ts";
import { stripLeadingTitle } from "./merge.ts";
import { isPresentationSafe, presentationProblems } from "./presentation.ts";
import type { NameTraceLookup } from "./name-trace.ts";
import { runPool } from "./pool.ts";
import { computeShortIds } from "./short-id.ts";
import {
  validateCitations,
  validateRestatedFacts,
  validateTitle,
  validateTitleForMembers
} from "./validate.ts";
import type {
  AddedFeatureAttemptResult,
  AgentRenderOptions,
  AgentAddedFeatureRenderResult,
  AreaAttemptResult,
  AreaRenderItem,
  AreaRenderOutput,
  AttemptResult,
  AttemptWarning,
  BackendErrorReason,
  BackendResult,
  FeatureAttemptResult,
  FeatureRenderResult,
  ExcludedFeatureAttemptResult,
  ExcludedFeatureRenderResult,
  RenderItem,
  RenderOutput,
  ToolCall
} from "./types.ts";

export function renderDirFor(requirementId: string): string {
  return requirementId.replace(/[^A-Za-z0-9_-]/g, "_");
}

const TOOL_CALL_PATTERN =
  /message=evaluated permission=(grep|read|glob) pattern=(?:"((?:[^"\\]|\\.)*)"|(\S+))/g;

export function extractToolCalls(stderr: string): ToolCall[] {
  const calls: ToolCall[] = [];
  for (const match of stderr.matchAll(TOOL_CALL_PATTERN)) {
    const [, tool, quoted, bare] = match;
    calls.push({
      tool,
      pattern: quoted !== undefined ? quoted.replace(/\\(.)/g, "$1") : bare
    });
  }
  return calls;
}

const RETRYABLE_REASONS: ReadonlySet<BackendErrorReason> = new Set([
  "execution-failed",
  "json-decode-error"
]);

function buildRetryPrompt(
  errorReason: BackendErrorReason | undefined,
  errorMessage: string | undefined
): string {
  const description = errorReason === "json-decode-error"
    ? `你上一次的回复没有提供合法的 JSON 代码块（解析错误：${errorMessage}）。`
    : `你上一次的调用执行失败（错误：${errorMessage}）。`;
  return `${description}请重新按照最初的 "# Output" 一节要求，只输出一个合法的 \`\`\`json 代码块，代码块之外不要有任何文字。`;
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

type StatusEvent = Readonly<Record<string, unknown>>;

function planEvent(
  opts: AgentRenderOptions,
  perFeature: boolean,
  total: number
): StatusEvent {
  return {
    phase: "plan",
    total,
    mode: opts.launchMode,
    perFeature,
    projectRoot: opts.projectRoot,
    ...(opts.inputDirectory === undefined ? {} : { inputDirectory: opts.inputDirectory }),
    ...(opts.outputDirectory === undefined ? {} : { outputDirectory: opts.outputDirectory })
  };
}

async function appendStatusEvent(
  renderDir: string,
  event: StatusEvent,
  clock: () => number
): Promise<void> {
  await appendFile(
    path.join(renderDir, "status.ndjson"),
    `${JSON.stringify({ timestamp: clock(), ...event })}\n`,
    "utf8"
  );
}

async function validateOutput(
  output: RenderOutput,
  item: RenderItem,
  projectRoot: string,
  attempt: number,
  toolCalls: readonly ToolCall[],
  nameTrace: NameTraceLookup | undefined
): Promise<AttemptResult> {
  const parts = featureTitleParts(item, nameTrace);
  const citationsResult = await validateCitations(
    output.citations ?? [],
    projectRoot
  );
  const restatedResult = validateRestatedFacts(
    output.restatedFacts ?? {},
    item.feature
  );
  const titleResult = output.title === undefined
    ? { valid: false, problems: ["title-missing"] }
    : validateTitle(output.title, parts);
  const warnings: AttemptWarning[] = [
    ...citationsResult.invalid.map((inv) => ({ source: "citation" as const, ...inv })),
    ...restatedResult.mismatches.map((field) => ({
      source: "restatedFacts" as const,
      field
    })),
    ...titleResult.problems.map((reason) => ({
      source: "title" as const,
      reason
    }))
  ];
  return {
    ...output,
    body: output.body === undefined
      ? undefined
      : stripLeadingTitle(output.body, parts.title),
    status: "ok",
    titleValid: titleResult.valid,
    warnings,
    citationsValid: citationsResult.valid,
    invalidCitations: citationsResult.invalid,
    restatedFactsValid: restatedResult.valid,
    restatedFactsMismatches: restatedResult.mismatches,
    toolCalls,
    attempt
  };
}

interface RenderFeatureContext {
  readonly reqModel: ReqModelArtifact;
  readonly promptContext: PromptContext;
  readonly opts: AgentRenderOptions;
}

async function persistAttempt(
  dir: string,
  attempt: number,
  dispatch: BackendResult
): Promise<void> {
  await writeFile(path.join(dir, `attempt-${attempt}.stdout`), dispatch.stdout, "utf8");
  await writeFile(path.join(dir, `attempt-${attempt}.stderr`), dispatch.stderr, "utf8");
  if (dispatch.stats !== undefined) {
    await writeFile(
      path.join(dir, `attempt-${attempt}.stats.json`),
      JSON.stringify(dispatch.stats, null, 2),
      "utf8"
    );
  }
}

async function attemptOnce(
  item: RenderItem,
  ctx: RenderFeatureContext,
  prompt: string,
  sessionId: string | undefined,
  attempt: number
): Promise<{ readonly dispatch: BackendResult; readonly result: AttemptResult }> {
  const dispatch = await ctx.opts.backend.run({
    prompt,
    cwd: ctx.opts.projectRoot,
    agentName: ctx.opts.agentName ?? "reqgen-renderer",
    ...(sessionId === undefined ? {} : { sessionId })
  });
  const toolCalls = extractToolCalls(dispatch.stderr);
  if (dispatch.status !== "ok") {
    return {
      dispatch,
      result: {
        status: "error",
        errorReason: dispatch.errorReason,
        error: dispatch.error,
        citationsValid: false,
        restatedFactsValid: false,
        toolCalls,
        attempt
      }
    };
  }
  const result = await validateOutput(
    dispatch.output as RenderOutput,
    item,
    ctx.opts.projectRoot,
    attempt,
    toolCalls,
    ctx.opts.nameTrace
  );
  return { dispatch, result };
}

async function finalizeAttempt(
  dir: string,
  renderDir: string,
  requirementId: string,
  result: AttemptResult,
  clock: () => number,
  stats?: BackendResult["stats"]
): Promise<AttemptResult> {
  // finalized mirrors the marker reqgen-selfcheck.mjs's `finalize` subcommand
  // sets for subagent mode — only true on an actual success, so
  // snapshot.ts's readAttempt treats the two modes' output.json identically.
  const finalizedResult = { ...result, finalized: result.status === "ok" };
  await writeFile(path.join(dir, "output.json"), JSON.stringify(finalizedResult, null, 2), "utf8");
  await appendStatusEvent(renderDir, {
    phase: "finish",
    requirementId,
    status: result.status,
    attempt: result.attempt,
    ...(stats ? { stats } : {})
  }, clock);
  return finalizedResult;
}

export async function renderFeatureToDisk(
  item: RenderItem,
  ctx: RenderFeatureContext
): Promise<AttemptResult> {
  const maxRetries = ctx.opts.maxRetries ?? 5;
  const backoffMs = ctx.opts.backoffMs ?? 5000;
  const sleepFn = ctx.opts.sleepFn ?? defaultSleep;
  const clock = ctx.opts.clock ?? Date.now;
  const dir = path.join(ctx.opts.renderDir, renderDirFor(item.feature.id));
  await mkdir(dir, { recursive: true });
  const inputMd = buildInputMd(
    item, ctx.reqModel, ctx.promptContext, ctx.opts.gapAuditLinks, ctx.opts.nameTrace
  );
  await writeFile(path.join(dir, "input.md"), inputMd, "utf8");

  let attempt = 1;
  let sessionId: string | undefined;
  let prompt = inputMd;
  while (true) {
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "start",
      requirementId: item.feature.id,
      attempt
    }, clock);
    const { dispatch, result } = await attemptOnce(item, ctx, prompt, sessionId, attempt);
    sessionId = dispatch.sessionId ?? sessionId;
    await persistAttempt(dir, attempt, dispatch);
    const canRetry = dispatch.status !== "ok" &&
      dispatch.errorReason !== undefined &&
      RETRYABLE_REASONS.has(dispatch.errorReason) &&
      attempt <= maxRetries;
    if (!canRetry) {
      return finalizeAttempt(dir, ctx.opts.renderDir, item.feature.id, result, clock, dispatch.stats);
    }
    const delayMs = backoffMs * (2 ** (attempt - 1));
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "retry-scheduled",
      requirementId: item.feature.id,
      attempt: attempt + 1,
      reason: dispatch.errorReason,
      delayMs,
      retryAt: clock() + delayMs
    }, clock);
    await sleepFn(delayMs);
    prompt = buildRetryPrompt(dispatch.errorReason, dispatch.error);
    attempt += 1;
  }
}

export { runPool } from "./pool.ts";

export function expandRenderItems(reqModel: ReqModelArtifact): RenderItem[] {
  return reqModel.areas.flatMap((area) =>
    area.features.map((feature) => ({ area, feature }))
  );
}

export async function renderAllFeatures(
  items: readonly RenderItem[],
  reqModel: ReqModelArtifact,
  opts: AgentRenderOptions
): Promise<Map<string, AttemptResult>> {
  const clock = opts.clock ?? Date.now;
  await mkdir(opts.renderDir, { recursive: true });
  await writeFile(path.join(opts.renderDir, "status.ndjson"), "", "utf8");
  await appendStatusEvent(opts.renderDir, planEvent(opts, true, items.length), clock);
  const ctx: RenderFeatureContext = {
    reqModel,
    promptContext: {
      projectRoot: opts.projectRoot,
      module: reqModel.analysisContext.applicationModule,
      variant: reqModel.analysisContext.buildVariant,
      analysisMode: opts.analysisMode
    },
    opts
  };
  const results = new Map<string, AttemptResult>();
  await runPool(items, opts.concurrency ?? 8, async (item) => {
    let result: AttemptResult;
    try {
      result = await renderFeatureToDisk(item, ctx);
    } catch (error) {
      result = {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        citationsValid: false,
        restatedFactsValid: false,
        attempt: 0
      };
      await appendStatusEvent(opts.renderDir, {
        phase: "finish",
        requirementId: item.feature.id,
        status: result.status
      }, clock);
    }
    results.set(item.feature.id, result);
  });
  return results;
}

// =============================================================================
// Per-Area rendering (one session per Area)
// =============================================================================

export function areaDirFor(areaId: string): string {
  return areaId.replace(/[^A-Za-z0-9_-]/g, "_");
}

function resolveAreaKind(
  area: ReqModelArtifact["areas"][number]
): "normal" | "path-needs-names" | "unreachable" {
  if (area.canonicalPath.status === "unreachable") return "unreachable";
  if (hasUnresolvedPathSegmentNames(area)) return "path-needs-names";
  return "normal";
}

export function expandAreaRenderItems(reqModel: ReqModelArtifact): AreaRenderItem[] {
  return reqModel.areas.map((area) => ({ area }));
}

/** Every requirementId a single AreaRenderOutput.features entry covers: just
 * its own `requirementId` normally, or every id listed in
 * `mergedRequirementIds` (including its own) when the Agent merged several
 * Controls into one req item — see FeatureRenderResult.mergedRequirementIds. */
function coveredRequirementIds(
  entry: FeatureRenderResult
): readonly string[] {
  return entry.mergedRequirementIds !== undefined && entry.mergedRequirementIds.length > 0
    ? entry.mergedRequirementIds
    : [entry.requirementId ?? ""];
}

function isAgentAddedFeature(
  entry: NonNullable<AreaRenderOutput["features"]>[number]
): entry is AgentAddedFeatureRenderResult {
  return entry.kind === "agent-added";
}

async function validateAgentAddedFeature(
  featureOutput: AgentAddedFeatureRenderResult,
  projectRoot: string
): Promise<AddedFeatureAttemptResult> {
  const citations = featureOutput.citations ?? [];
  const citationsResult = await validateCitations(citations, projectRoot);
  const title = featureOutput.title?.trim();
  const body = featureOutput.body?.trim();
  const titleProblems = title === undefined ? [] : presentationProblems(title);
  const error = title === undefined || title.length === 0
    ? "agent-added-feature-title-missing"
    : titleProblems.length > 0
      ? `agent-added-feature-${titleProblems[0]}`
      : body === undefined || body.length === 0
        ? "agent-added-feature-body-missing"
        : citations.length === 0
          ? "agent-added-feature-citations-missing"
          : citationsResult.valid ? undefined : "agent-added-feature-citations-invalid";
  return {
    status: error === undefined ? "ok" : "error",
    ...(error === undefined ? {} : { error }),
    ...(title === undefined || title.length === 0 ? {} : { title: featureOutput.title }),
    ...(body === undefined || body.length === 0 ? {} : { body: featureOutput.body }),
    ...(featureOutput.citations === undefined ? {} : { citations: featureOutput.citations }),
    ...(featureOutput.confidence === undefined ? {} : { confidence: featureOutput.confidence }),
    citationsValid: citationsResult.valid,
    ...(citationsResult.invalid.length === 0
      ? {}
      : { invalidCitations: citationsResult.invalid })
  };
}

async function validateExcludedFeature(
  exclusion: ExcludedFeatureRenderResult,
  featureId: string,
  projectRoot: string
): Promise<ExcludedFeatureAttemptResult & { readonly error?: string }> {
  const rationale = exclusion.rationale?.trim() ?? "";
  const citations = exclusion.citations ?? [];
  const citationsResult = await validateCitations(citations, projectRoot);
  const error = rationale.length === 0
    ? "excluded-feature-rationale-missing"
    : citations.length === 0
      ? "excluded-feature-citations-missing"
      : citationsResult.valid ? undefined : "excluded-feature-citations-invalid";
  return {
    featureId,
    rationale,
    citations,
    citationsValid: citationsResult.valid,
    ...(citationsResult.invalid.length === 0
      ? {}
      : { invalidCitations: citationsResult.invalid }),
    ...(error === undefined ? {} : { error })
  };
}

interface ValidatedAreaFeatures {
  readonly features: ReadonlyMap<string, FeatureAttemptResult>;
  readonly addedFeatures: readonly AddedFeatureAttemptResult[];
  readonly excludedFeatures: readonly ExcludedFeatureAttemptResult[];
  /** Raw Area output broke the reconciliation contract. */
  readonly error?: string;
}

/** `members` is every Feature this one output entry covers, in Area.features
 * order — length 1 for the ordinary one-Feature case, length > 1 for a
 * merged req item. Defaults/options are checked against `members[0]` (the
 * earliest member in Area order), while Effect coverage is checked against
 * every member; title is checked against every member's own name-inclusion
 * requirement (validateTitleForMembers). */
async function validateFeatureOutput(
  featureOutput: FeatureRenderResult,
  members: readonly RenderItem[],
  projectRoot: string,
  nameTrace: NameTraceLookup | undefined
): Promise<FeatureAttemptResult> {
  const citationsResult = await validateCitations(
    featureOutput.citations ?? [],
    projectRoot
  );
  const restatedResult = validateRestatedFacts(
    featureOutput.restatedFacts ?? {},
    members.map((member) => member.feature)
  );
  const partsList = members.map((member) => featureTitleParts(member, nameTrace));
  const titleResult = featureOutput.title === undefined
    ? { valid: false, problems: ["title-missing"] }
    : validateTitleForMembers(featureOutput.title, partsList);
  const warnings: AttemptWarning[] = [
    ...citationsResult.invalid.map((inv) => ({ source: "citation" as const, ...inv })),
    ...restatedResult.mismatches.map((field) => ({
      source: "restatedFacts" as const,
      field
    })),
    ...titleResult.problems.map((reason) => ({
      source: "title" as const,
      reason
    }))
  ];
  // A merged entry's echoed leading-title-line (if any) is the Agent's own
  // merged title, not any single member's individually computed template —
  // there is no one template that represents the whole group.
  const stripTitle = members.length > 1
    ? featureOutput.title ?? partsList[0].title
    : partsList[0].title;
  return {
    status: "ok",
    title: featureOutput.title,
    titleValid: titleResult.valid,
    body: featureOutput.body === undefined
      ? undefined
      : stripLeadingTitle(featureOutput.body, stripTitle),
    restatedFacts: featureOutput.restatedFacts,
    citations: featureOutput.citations,
    confidence: featureOutput.confidence,
    citationsValid: citationsResult.valid,
    invalidCitations: citationsResult.invalid,
    restatedFactsValid: restatedResult.valid,
    restatedFactsMismatches: restatedResult.mismatches,
    warnings,
    ...(members.length > 1 ? { mergedFeatureIds: members.map((m) => m.feature.id) } : {})
  };
}

async function validateAreaOutput(
  output: AreaRenderOutput,
  item: AreaRenderItem,
  projectRoot: string,
  nameTrace: NameTraceLookup | undefined
): Promise<ValidatedAreaFeatures> {
  const results = new Map<string, FeatureAttemptResult>();
  const shortIds = computeShortIds(item.area.features);
  const outputFeatures = output.features ?? [];
  const accessPath = output.accessPath?.trim();
  const accessPathError = !isPresentationSafe(accessPath)
    ? accessPath === undefined || accessPath.length === 0
      ? "area-access-path-missing"
      : `area-access-path-${presentationProblems(accessPath)[0]}`
    : undefined;
  const rawOutput = output as unknown as {
    readonly hasFeature?: unknown;
    readonly features?: readonly ({ readonly kind?: unknown } & FeatureRenderResult)[];
  };
  const legacyDiscoveryError = rawOutput.hasFeature !== undefined
    ? "has-feature-marker-not-supported"
    : undefined;
  const addedFeatures = await Promise.all(
    outputFeatures
      .filter(isAgentAddedFeature)
      .map((featureOutput) => validateAgentAddedFeature(featureOutput, projectRoot))
  );

  // Group by every requirementId an entry covers (coveredRequirementIds),
  // rather than building a Map straight away — a plain Map silently keeps
  // only the last entry for a repeated key, which would let one Feature's
  // content overwrite another's without any trace of the collision.
  type FeatureOutput = FeatureRenderResult;
  const byRequirementId = new Map<string, FeatureOutput[]>();
  for (const entry of outputFeatures) {
    if (isAgentAddedFeature(entry)) continue;
    for (const shortId of coveredRequirementIds(entry)) {
      const group = byRequirementId.get(shortId);
      if (group === undefined) {
        byRequirementId.set(shortId, [entry]);
      } else {
        group.push(entry);
      }
    }
  }

  const expectedShortIds = new Set(shortIds.values());
  const unexpectedRequirementId = [...byRequirementId.keys()].find(
    (requirementId) => !expectedShortIds.has(requirementId)
  );
  const exclusionsByRequirementId = new Map<string, ExcludedFeatureRenderResult[]>();
  for (const exclusion of output.excludedFeatures ?? []) {
    const requirementId = exclusion.requirementId ?? "";
    const group = exclusionsByRequirementId.get(requirementId) ?? [];
    group.push(exclusion);
    exclusionsByRequirementId.set(requirementId, group);
  }
  const unexpectedExcludedRequirementId = [...exclusionsByRequirementId.keys()].find(
    (requirementId) => !expectedShortIds.has(requirementId)
  );
  const excludedFeatures: ExcludedFeatureAttemptResult[] = [];
  let reconciliationError: string | undefined;

  // A merge group's single FeatureOutput is validated once and its result
  // shared by every member id it covers, instead of re-running citation/
  // title checks once per member.
  const evaluated = new Map<FeatureOutput, Promise<FeatureAttemptResult>>();

  for (const [index, feature] of item.area.features.entries()) {
    const shortId = shortIds.get(feature.id) as string;
    const group = byRequirementId.get(shortId);
    const exclusionGroup = exclusionsByRequirementId.get(shortId);
    if (group !== undefined && exclusionGroup !== undefined) {
      reconciliationError ??= `requirement-id-retained-and-excluded:${shortId}`;
      continue;
    }
    if (group === undefined && exclusionGroup === undefined) {
      reconciliationError ??= `unreconciled-requirement-id:${shortId}`;
      continue;
    }
    if (exclusionGroup !== undefined) {
      if (exclusionGroup.length > 1) {
        reconciliationError ??= `excluded-requirement-id-collision:${shortId}`;
        continue;
      }
      const evaluatedExclusion = await validateExcludedFeature(
        exclusionGroup[0], feature.id, projectRoot
      );
      if (evaluatedExclusion.error !== undefined) {
        reconciliationError ??= `${evaluatedExclusion.error}:${shortId}`;
      } else {
        const { error: _error, ...validExclusion } = evaluatedExclusion;
        excludedFeatures.push(validExclusion);
      }
      continue;
    }
    if (group === undefined) continue;
    if (group.length > 1) {
      results.set(feature.id, {
        status: "error",
        error: "feature-id-collision-in-agent-output",
        citationsValid: false,
        restatedFactsValid: false
      });
      continue;
    }
    const featureOutput = group[0];
    const coveredIds = coveredRequirementIds(featureOutput);
    const merged = coveredIds.length > 1;
    // Redundant cross-check: requirementId is a real id, but a real id can
    // still be attached to the wrong Feature's content (correct id, wrong
    // pairing) without any duplicate ever occurring — controlIndex is an
    // independent signal that must agree with the enumeration position this
    // requirementId was given at. A disagreement here is exactly the
    // PermissionAuthorizationDialog/UsbStorageFolderDialog mixup, caught
    // instead of silently merged. Omitted controlIndex (older/custom
    // backends) is not treated as a mismatch. Skipped for a merged entry —
    // its controlIndex names just one representative member, not every
    // covered position, so it is not a meaningful cross-check there.
    if (
      !merged &&
      featureOutput.controlIndex !== undefined &&
      featureOutput.controlIndex !== index + 1
    ) {
      results.set(feature.id, {
        status: "error",
        error: "feature-index-mismatch-in-agent-output",
        citationsValid: false,
        restatedFactsValid: false
      });
      continue;
    }
    let evaluation = evaluated.get(featureOutput);
    if (evaluation === undefined) {
      const coveredIdSet = new Set(coveredIds);
      const members: RenderItem[] = item.area.features
        .filter((f) => coveredIdSet.has(shortIds.get(f.id) as string))
        .map((f) => ({ area: item.area, feature: f }));
      evaluation = validateFeatureOutput(
        featureOutput,
        members.length > 0 ? members : [{ area: item.area, feature }],
        projectRoot,
        nameTrace
      );
      evaluated.set(featureOutput, evaluation);
    }
    results.set(feature.id, await evaluation);
  }
  return {
    features: results,
    addedFeatures,
    excludedFeatures,
    ...(legacyDiscoveryError === undefined && unexpectedRequirementId === undefined &&
      unexpectedExcludedRequirementId === undefined && reconciliationError === undefined &&
      accessPathError === undefined && addedFeatures.every((feature) => feature.status === "ok")
      ? {}
      : {
          error: legacyDiscoveryError ??
            (unexpectedRequirementId !== undefined
              ? `unexpected-requirement-id:${unexpectedRequirementId}`
              : unexpectedExcludedRequirementId !== undefined
                ? `unexpected-excluded-requirement-id:${unexpectedExcludedRequirementId}`
                : reconciliationError ?? accessPathError ?? "agent-added-feature-invalid")
        })
  };
}

async function attemptAreaOnce(
  item: AreaRenderItem,
  ctx: RenderFeatureContext,
  prompt: string,
  sessionId: string | undefined,
  attempt: number
): Promise<{ readonly dispatch: BackendResult; readonly result: AreaAttemptResult }> {
  const dispatch = await ctx.opts.backend.run({
    prompt,
    cwd: ctx.opts.projectRoot,
    agentName: ctx.opts.agentName ?? "reqgen-renderer",
    ...(sessionId === undefined ? {} : { sessionId })
  });
  const toolCalls = extractToolCalls(dispatch.stderr);
  if (dispatch.status !== "ok") {
    return {
      dispatch,
      result: {
        status: "error",
        errorReason: dispatch.errorReason,
        error: dispatch.error,
        areaId: item.area.id,
        features: new Map(),
        toolCalls,
        attempt
      }
    };
  }
  const output = dispatch.output as AreaRenderOutput;
  const validated = await validateAreaOutput(
    output, item, ctx.opts.projectRoot, ctx.opts.nameTrace
  );
  if (validated.error !== undefined) {
    return {
      dispatch,
      result: {
        status: "error",
        error: validated.error,
        areaId: item.area.id,
        features: new Map(),
        toolCalls,
        attempt
      }
    };
  }
  return {
    dispatch,
    result: {
      status: "ok",
      areaId: item.area.id,
      ...(output.areaDescription === undefined
        ? {}
        : { areaDescription: output.areaDescription }),
        ...(output.accessPath === undefined ? {} : { accessPath: output.accessPath }),
        accessPathValid: true,
      ...(output.reachable === undefined ? {} : { reachable: output.reachable }),
      features: validated.features,
      ...(validated.addedFeatures.length === 0
        ? {}
        : { addedFeatures: validated.addedFeatures }),
      ...(validated.excludedFeatures.length === 0
        ? {}
        : { excludedFeatures: validated.excludedFeatures }),
      toolCalls,
      attempt
    }
  };
}

async function finalizeAreaAttempt(
  dir: string,
  renderDir: string,
  result: AreaAttemptResult,
  clock: () => number,
  stats?: BackendResult["stats"]
): Promise<AreaAttemptResult> {
  // Convert Map to plain object for JSON serialization
  const featuresObj: Record<string, FeatureAttemptResult> = {};
  for (const [id, featureResult] of result.features) {
    featuresObj[id] = featureResult;
  }
  // finalized mirrors the marker reqgen-selfcheck.mjs's `finalize` subcommand
  // sets for subagent mode — only true on an actual success, so
  // snapshot.ts's readAreaAttempt treats the two modes' output.json
  // identically.
  const serializable = {
    ...result,
    finalized: result.status === "ok",
    features: featuresObj
  };
  await writeFile(path.join(dir, "output.json"), JSON.stringify(serializable, null, 2), "utf8");
  await appendStatusEvent(renderDir, {
    phase: "finish",
    areaId: result.areaId,
    status: result.status,
    attempt: result.attempt,
    featureCount: result.features.size,
    ...(stats ? { stats } : {})
  }, clock);
  return { ...result, finalized: result.status === "ok" };
}

export async function renderAreaToDisk(
  item: AreaRenderItem,
  ctx: RenderFeatureContext
): Promise<AreaAttemptResult> {
  const maxRetries = ctx.opts.maxRetries ?? 5;
  const backoffMs = ctx.opts.backoffMs ?? 5000;
  const sleepFn = ctx.opts.sleepFn ?? defaultSleep;
  const clock = ctx.opts.clock ?? Date.now;
  const dir = path.join(ctx.opts.renderDir, areaDirFor(item.area.id));
  await mkdir(dir, { recursive: true });
  const inputMd = buildAreaInputMd(
    item, ctx.reqModel, ctx.promptContext, ctx.opts.gapAuditLinks, ctx.opts.nameTrace
  );
  await writeFile(path.join(dir, "input.md"), inputMd, "utf8");

  const kind = resolveAreaKind(item.area);
  let attempt = 1;
  let sessionId: string | undefined;
  let prompt = inputMd;
  while (true) {
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "start",
      areaId: item.area.id,
      attempt,
      featureCount: item.area.features.length,
      kind
    }, clock);
    const { dispatch, result } = await attemptAreaOnce(item, ctx, prompt, sessionId, attempt);
    sessionId = dispatch.sessionId ?? sessionId;
    await persistAttempt(dir, attempt, dispatch);
    const canRetry = dispatch.status !== "ok" &&
      dispatch.errorReason !== undefined &&
      RETRYABLE_REASONS.has(dispatch.errorReason) &&
      attempt <= maxRetries;
    if (!canRetry) {
      return finalizeAreaAttempt(dir, ctx.opts.renderDir, result, clock, dispatch.stats);
    }
    const delayMs = backoffMs * (2 ** (attempt - 1));
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "retry-scheduled",
      areaId: item.area.id,
      attempt: attempt + 1,
      reason: dispatch.errorReason,
      delayMs,
      retryAt: clock() + delayMs
    }, clock);
    await sleepFn(delayMs);
    prompt = buildRetryPrompt(dispatch.errorReason, dispatch.error);
    attempt += 1;
  }
}

export async function renderAllAreas(
  items: readonly AreaRenderItem[],
  reqModel: ReqModelArtifact,
  opts: AgentRenderOptions
): Promise<Map<string, AreaAttemptResult>> {
  const clock = opts.clock ?? Date.now;
  await mkdir(opts.renderDir, { recursive: true });
  await writeFile(path.join(opts.renderDir, "status.ndjson"), "", "utf8");
  await appendStatusEvent(opts.renderDir, planEvent(opts, false, items.length), clock);
  const ctx: RenderFeatureContext = {
    reqModel,
    promptContext: {
      projectRoot: opts.projectRoot,
      module: reqModel.analysisContext.applicationModule,
      variant: reqModel.analysisContext.buildVariant,
      analysisMode: opts.analysisMode
    },
    opts
  };
  const results = new Map<string, AreaAttemptResult>();
  await runPool(items, opts.concurrency ?? 8, async (item) => {
    let result: AreaAttemptResult;
    try {
      result = await renderAreaToDisk(item, ctx);
    } catch (error) {
      result = {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        areaId: item.area.id,
        features: new Map(),
        attempt: 0
      };
      await appendStatusEvent(opts.renderDir, {
        phase: "finish",
        areaId: item.area.id,
        status: result.status
      }, clock);
    }
    results.set(item.area.id, result);
  });
  return results;
}

// =============================================================================
// Unified protocol dispatch (2026-07-25 revision): writes task.md +
// expected.json via the same prepare builders as subagent mode, spawns backend
// with the taskPath, and checks output.json on disk for finalized:true instead
// of parsing stdout. The task-file backend uses this path; other configured
// backends keep the legacy inline-prompt + validate.ts path.
// =============================================================================

async function readFinalizedFeatureOutput(outputPath: string): Promise<AttemptResult | undefined> {
  try {
    const parsed = JSON.parse(
      await readFile(outputPath, "utf8")
    ) as AttemptResult;
    if (parsed.finalized === true && parsed.status === "ok" && typeof parsed.body === "string") {
      return parsed;
    }
  } catch { /* file missing or unreadable — not finalized */ }
  return undefined;
}

async function readFinalizedAreaOutput(outputPath: string): Promise<AreaAttemptResult | undefined> {
  try {
    const parsed = JSON.parse(await readFile(outputPath, "utf8")) as {
      status?: string; finalized?: boolean; areaId?: string;
      areaDescription?: string; accessPath?: string; accessPathValid?: boolean; reachable?: boolean;
      features?: Record<string, FeatureAttemptResult>;
      addedFeatures?: readonly AddedFeatureAttemptResult[];
      excludedFeatures?: readonly ExcludedFeatureAttemptResult[];
      attempt?: number;
    };
    if (
      parsed.status !== "ok" || parsed.finalized !== true ||
      parsed.accessPathValid !== true
    ) return undefined;
    const features = new Map<string, FeatureAttemptResult>();
    for (const [id, fr] of Object.entries(parsed.features ?? {})) {
      if (fr.status === "ok" && typeof fr.body === "string") features.set(id, fr);
    }
    return {
      status: "ok",
      areaId: parsed.areaId ?? "",
      ...(parsed.areaDescription === undefined ? {} : { areaDescription: parsed.areaDescription }),
      ...(parsed.accessPath === undefined ? {} : { accessPath: parsed.accessPath }),
      accessPathValid: true,
      ...(parsed.reachable === undefined ? {} : { reachable: parsed.reachable }),
      features,
      ...(parsed.addedFeatures === undefined ? {} : { addedFeatures: parsed.addedFeatures }),
      ...(parsed.excludedFeatures === undefined ? {} : { excludedFeatures: parsed.excludedFeatures }),
      attempt: parsed.attempt ?? 1
    };
  } catch { /* file missing or unreadable */ }
  return undefined;
}

export async function renderFeatureUnified(
  item: RenderItem,
  ctx: RenderFeatureContext
): Promise<AttemptResult> {
  const maxRetries = ctx.opts.maxRetries ?? 5;
  const backoffMs = ctx.opts.backoffMs ?? 5000;
  const sleepFn = ctx.opts.sleepFn ?? defaultSleep;
  const clock = ctx.opts.clock ?? Date.now;
  const dir = path.join(ctx.opts.renderDir, renderDirFor(item.feature.id));
  await mkdir(dir, { recursive: true });

  const checkScriptPath = defaultCheckScriptPath();
  const outputPath = path.join(dir, "output.json");
  const expectedPath = path.join(dir, "expected.json");
  const taskPath = path.join(dir, "task.md");

  const paths: SubagentPaths = { expectedPath, outputPath, checkScriptPath };
  if (ctx.opts.resume) {
    const existing = await readFinalizedFeatureOutput(outputPath);
    if (existing !== undefined) {
      await appendStatusEvent(ctx.opts.renderDir, {
        phase: "finish",
        requirementId: item.feature.id,
        status: "ok",
        attempt: existing.attempt,
        resumed: true
      }, clock);
      return existing;
    }
  }
  const taskMd = buildTaskMdForSubagent(
    item, ctx.reqModel, ctx.promptContext, ctx.opts.gapAuditLinks, paths, ctx.opts.nameTrace
  );
  await writeFile(taskPath, taskMd, "utf8");
  await writeFile(
    expectedPath,
    JSON.stringify(buildFeatureExpected(item, ctx.opts.nameTrace), null, 2),
    "utf8"
  );

  for (let attempt = 1; ; attempt += 1) {
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "start",
      requirementId: item.feature.id,
      attempt
    }, clock);

    const dispatch = await ctx.opts.backend.run({
      prompt: taskPath,
      cwd: ctx.opts.projectRoot,
      agentName: ctx.opts.agentName ?? "reqgen-renderer"
    });
    await persistAttempt(dir, attempt, dispatch);

    const result = await readFinalizedFeatureOutput(outputPath);
    if (result !== undefined) {
      await appendStatusEvent(ctx.opts.renderDir, {
        phase: "finish",
        requirementId: item.feature.id,
        status: "ok",
        attempt,
        ...(dispatch.stats ? { stats: dispatch.stats } : {})
      }, clock);
      return result;
    }

    if (attempt > maxRetries) {
      const errorResult: AttemptResult = {
        status: "error",
        error: dispatch.status !== "ok"
          ? dispatch.error ?? "backend process failed"
          : "subprocess exited but output.json was not finalized",
        citationsValid: false,
        restatedFactsValid: false,
        attempt
      };
      await writeFile(outputPath, JSON.stringify(errorResult, null, 2), "utf8");
      await appendStatusEvent(ctx.opts.renderDir, {
        phase: "finish",
        requirementId: item.feature.id,
        status: "error",
        attempt
      }, clock);
      return errorResult;
    }

    const delayMs = backoffMs * (2 ** (attempt - 1));
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "retry-scheduled",
      requirementId: item.feature.id,
      attempt: attempt + 1,
      reason: dispatch.status !== "ok" ? (dispatch.errorReason ?? "execution-failed") : "output-not-finalized",
      delayMs,
      retryAt: clock() + delayMs
    }, clock);
    await sleepFn(delayMs);
  }
}

export async function renderAreaUnified(
  item: AreaRenderItem,
  ctx: RenderFeatureContext
): Promise<AreaAttemptResult> {
  const maxRetries = ctx.opts.maxRetries ?? 5;
  const backoffMs = ctx.opts.backoffMs ?? 5000;
  const sleepFn = ctx.opts.sleepFn ?? defaultSleep;
  const clock = ctx.opts.clock ?? Date.now;
  const dir = path.join(ctx.opts.renderDir, areaDirFor(item.area.id));
  await mkdir(dir, { recursive: true });

  const checkScriptPath = defaultCheckScriptPath();
  const outputPath = path.join(dir, "output.json");
  const expectedPath = path.join(dir, "expected.json");
  const taskPath = path.join(dir, "task.md");

  const paths: SubagentPaths = { expectedPath, outputPath, checkScriptPath };
  if (ctx.opts.resume) {
    const existing = await readFinalizedAreaOutput(outputPath);
    if (existing !== undefined) {
      await appendStatusEvent(ctx.opts.renderDir, {
        phase: "finish",
        areaId: item.area.id,
        status: "ok",
        attempt: existing.attempt,
        featureCount: existing.features.size,
        resumed: true
      }, clock);
      return existing;
    }
  }
  const taskMd = buildAreaTaskMdForSubagent(
    item, ctx.reqModel, ctx.promptContext, ctx.opts.gapAuditLinks, paths, ctx.opts.nameTrace
  );
  await writeFile(taskPath, taskMd, "utf8");
  await writeFile(
    expectedPath,
    JSON.stringify(buildAreaExpected(item, ctx.opts.nameTrace), null, 2),
    "utf8"
  );

  const kind = resolveAreaKind(item.area);
  for (let attempt = 1; ; attempt += 1) {
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "start",
      areaId: item.area.id,
      attempt,
      featureCount: item.area.features.length,
      kind
    }, clock);

    const dispatch = await ctx.opts.backend.run({
      prompt: taskPath,
      cwd: ctx.opts.projectRoot,
      agentName: ctx.opts.agentName ?? "reqgen-renderer"
    });
    await persistAttempt(dir, attempt, dispatch);

    const result = await readFinalizedAreaOutput(outputPath);
    if (result !== undefined) {
      await appendStatusEvent(ctx.opts.renderDir, {
        phase: "finish",
        areaId: item.area.id,
        status: "ok",
        attempt,
        featureCount: result.features.size,
        ...(dispatch.stats ? { stats: dispatch.stats } : {})
      }, clock);
      return result;
    }

    if (attempt > maxRetries) {
      const errorResult: AreaAttemptResult = {
        status: "error",
        error: dispatch.status !== "ok"
          ? dispatch.error ?? "backend process failed"
          : "subprocess exited but output.json was not finalized",
        areaId: item.area.id,
        features: new Map(),
        attempt
      };
      const featuresObj: Record<string, FeatureAttemptResult> = {};
      await writeFile(
        outputPath,
        JSON.stringify({ ...errorResult, finalized: false, features: featuresObj }, null, 2),
        "utf8"
      );
      await appendStatusEvent(ctx.opts.renderDir, {
        phase: "finish",
        areaId: item.area.id,
        status: "error",
        attempt
      }, clock);
      return errorResult;
    }

    const delayMs = backoffMs * (2 ** (attempt - 1));
    await appendStatusEvent(ctx.opts.renderDir, {
      phase: "retry-scheduled",
      areaId: item.area.id,
      attempt: attempt + 1,
      reason: dispatch.status !== "ok" ? (dispatch.errorReason ?? "execution-failed") : "output-not-finalized",
      delayMs,
      retryAt: clock() + delayMs
    }, clock);
    await sleepFn(delayMs);
  }
}

export async function renderAllFeaturesUnified(
  items: readonly RenderItem[],
  reqModel: ReqModelArtifact,
  opts: AgentRenderOptions
): Promise<Map<string, AttemptResult>> {
  const clock = opts.clock ?? Date.now;
  await mkdir(opts.renderDir, { recursive: true });
  if (!opts.resume) await writeFile(path.join(opts.renderDir, "status.ndjson"), "", "utf8");
  await appendStatusEvent(opts.renderDir, planEvent(opts, true, items.length), clock);
  const ctx: RenderFeatureContext = {
    reqModel,
    promptContext: {
      projectRoot: opts.projectRoot,
      module: reqModel.analysisContext.applicationModule,
      variant: reqModel.analysisContext.buildVariant,
      analysisMode: opts.analysisMode
    },
    opts
  };
  const results = new Map<string, AttemptResult>();
  await runPool(items, opts.concurrency ?? 8, async (item) => {
    let result: AttemptResult;
    try {
      result = await renderFeatureUnified(item, ctx);
    } catch (error) {
      result = {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        citationsValid: false,
        restatedFactsValid: false,
        attempt: 0
      };
      await appendStatusEvent(opts.renderDir, {
        phase: "finish",
        requirementId: item.feature.id,
        status: result.status
      }, clock);
    }
    results.set(item.feature.id, result);
  });
  return results;
}

export async function renderAllAreasUnified(
  items: readonly AreaRenderItem[],
  reqModel: ReqModelArtifact,
  opts: AgentRenderOptions
): Promise<Map<string, AreaAttemptResult>> {
  const clock = opts.clock ?? Date.now;
  await mkdir(opts.renderDir, { recursive: true });
  if (!opts.resume) await writeFile(path.join(opts.renderDir, "status.ndjson"), "", "utf8");
  await appendStatusEvent(opts.renderDir, planEvent(opts, false, items.length), clock);
  const ctx: RenderFeatureContext = {
    reqModel,
    promptContext: {
      projectRoot: opts.projectRoot,
      module: reqModel.analysisContext.applicationModule,
      variant: reqModel.analysisContext.buildVariant,
      analysisMode: opts.analysisMode
    },
    opts
  };
  const results = new Map<string, AreaAttemptResult>();
  await runPool(items, opts.concurrency ?? 8, async (item) => {
    let result: AreaAttemptResult;
    try {
      result = await renderAreaUnified(item, ctx);
    } catch (error) {
      result = {
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        areaId: item.area.id,
        features: new Map(),
        attempt: 0
      };
      await appendStatusEvent(opts.renderDir, {
        phase: "finish",
        areaId: item.area.id,
        status: result.status
      }, clock);
    }
    results.set(item.area.id, result);
  });
  return results;
}

// =============================================================================
// Prepare-phase orchestration (subagent mode): writes task.md +
// expected.json for every renderable unit and returns a manifest, without
// ever invoking a RenderBackend. The Agent-tool dispatch that turns each
// manifest entry into an output.json happens outside this process — see
// skills/a2h-android-app-reqgen/references/subagent-render.md. No retry/backoff
// loop here: relaunching a failed unit is a decision only the main Agent
// (the one actually dispatching subagents) can make.
// =============================================================================

export interface PrepareManifestEntry {
  readonly kind: "feature" | "area";
  readonly id: string;
  /** Owning Area. For an Area unit this is identical to `id`; for a Feature
   * unit it lets the offline snapshot reconstruct the mixed plan without
   * guessing from sanitized directory names. */
  readonly areaId: string;
  readonly taskPath: string;
  readonly expectedPath: string;
  readonly outputPath: string;
}

/** Subset of AgentRenderOptions the prepare phase actually needs — no
 * `backend`/`concurrency`/`maxRetries`/`backoffMs`, since prepare never
 * dispatches or retries anything itself. */
export interface PrepareRenderOptions {
  readonly projectRoot: string;
  readonly analysisMode: string;
  readonly renderDir: string;
  readonly gapAuditLinks: AgentRenderOptions["gapAuditLinks"];
  readonly nameTrace?: AgentRenderOptions["nameTrace"];
}

/** Default auto-dispatch boundary. An Area at or below both limits keeps the
 * richer one-Agent-per-Area review. A larger Area is split into independent
 * Feature units so one slow model/tool loop cannot hold the whole Area. */
export const DEFAULT_MAX_AREA_FEATURES = 2;
export const DEFAULT_MAX_AREA_TASK_BYTES = 30 * 1024;

export interface AutoRenderThresholds {
  readonly maxAreaFeatures: number;
  readonly maxAreaTaskBytes: number;
}

export interface AutoRenderDecision {
  readonly areaId: string;
  readonly strategy: "area" | "feature";
  readonly featureCount: number;
  readonly areaTaskBytes: number;
  readonly splitReasons: readonly ("feature-count" | "task-bytes")[];
}

export interface AutoRenderPlan {
  readonly decisions: readonly AutoRenderDecision[];
  readonly areaItems: readonly AreaRenderItem[];
  readonly featureItems: readonly RenderItem[];
}

/** Build the same Area task the worker would receive and measure its UTF-8
 * size. This keeps dispatch planning tied to the real prompt rather than a
 * proxy such as source-project size. */
export function planAutoRenderItems(
  items: readonly AreaRenderItem[],
  reqModel: ReqModelArtifact,
  opts: PrepareRenderOptions,
  thresholds: AutoRenderThresholds
): AutoRenderPlan {
  const promptContext: PromptContext = {
    projectRoot: opts.projectRoot,
    module: reqModel.analysisContext.applicationModule,
    variant: reqModel.analysisContext.buildVariant,
    analysisMode: opts.analysisMode
  };
  const checkScriptPath = defaultCheckScriptPath();
  const decisions: AutoRenderDecision[] = [];
  const areaItems: AreaRenderItem[] = [];
  const featureItems: RenderItem[] = [];

  for (const item of items) {
    const dir = path.join(opts.renderDir, areaDirFor(item.area.id));
    const paths: SubagentPaths = {
      expectedPath: path.join(dir, "expected.json"),
      outputPath: path.join(dir, "output.json"),
      checkScriptPath
    };
    const areaTaskBytes = Buffer.byteLength(buildAreaTaskMdForSubagent(
      item, reqModel, promptContext, opts.gapAuditLinks, paths, opts.nameTrace
    ), "utf8");
    const splitReasons: ("feature-count" | "task-bytes")[] = [];
    if (item.area.features.length > thresholds.maxAreaFeatures) {
      splitReasons.push("feature-count");
    }
    if (item.area.features.length > 0 && areaTaskBytes > thresholds.maxAreaTaskBytes) {
      splitReasons.push("task-bytes");
    }
    const strategy = splitReasons.length === 0 ? "area" : "feature";
    decisions.push({
      areaId: item.area.id,
      strategy,
      featureCount: item.area.features.length,
      areaTaskBytes,
      splitReasons
    });
    if (strategy === "area") {
      areaItems.push(item);
    } else {
      featureItems.push(...item.area.features.map((feature) => ({ area: item.area, feature })));
    }
  }
  return { decisions, areaItems, featureItems };
}

/** Absolute path to the self-check script bundled with the enclosing Skill,
 * resolved relative to this embedded runtime rather than process.cwd() so it
 * works regardless of where `npm run stage2` is invoked from. */
export function defaultCheckScriptPath(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..",
    "reqgen-selfcheck.mjs"
  );
}

export async function prepareFeatureInputs(
  items: readonly RenderItem[],
  reqModel: ReqModelArtifact,
  opts: PrepareRenderOptions
): Promise<readonly PrepareManifestEntry[]> {
  await mkdir(opts.renderDir, { recursive: true });
  const promptContext: PromptContext = {
    projectRoot: opts.projectRoot,
    module: reqModel.analysisContext.applicationModule,
    variant: reqModel.analysisContext.buildVariant,
    analysisMode: opts.analysisMode
  };
  const checkScriptPath = defaultCheckScriptPath();
  const entries: PrepareManifestEntry[] = [];
  for (const item of items) {
    const dir = path.join(opts.renderDir, renderDirFor(item.feature.id));
    await mkdir(dir, { recursive: true });
    const paths: SubagentPaths = {
      expectedPath: path.join(dir, "expected.json"),
      outputPath: path.join(dir, "output.json"),
      checkScriptPath
    };
    const taskMd = buildTaskMdForSubagent(
      item, reqModel, promptContext, opts.gapAuditLinks, paths, opts.nameTrace
    );
    const taskPath = path.join(dir, "task.md");
    await writeFile(taskPath, taskMd, "utf8");
    await writeFile(
      paths.expectedPath,
      JSON.stringify(buildFeatureExpected(item, opts.nameTrace), null, 2),
      "utf8"
    );
    entries.push({
      kind: "feature",
      id: item.feature.id,
      areaId: item.area.id,
      taskPath,
      expectedPath: paths.expectedPath,
      outputPath: paths.outputPath
    });
  }
  return entries;
}

export async function prepareAreaInputs(
  items: readonly AreaRenderItem[],
  reqModel: ReqModelArtifact,
  opts: PrepareRenderOptions
): Promise<readonly PrepareManifestEntry[]> {
  await mkdir(opts.renderDir, { recursive: true });
  const promptContext: PromptContext = {
    projectRoot: opts.projectRoot,
    module: reqModel.analysisContext.applicationModule,
    variant: reqModel.analysisContext.buildVariant,
    analysisMode: opts.analysisMode
  };
  const checkScriptPath = defaultCheckScriptPath();
  const entries: PrepareManifestEntry[] = [];
  for (const item of items) {
    const dir = path.join(opts.renderDir, areaDirFor(item.area.id));
    await mkdir(dir, { recursive: true });
    const paths: SubagentPaths = {
      expectedPath: path.join(dir, "expected.json"),
      outputPath: path.join(dir, "output.json"),
      checkScriptPath
    };
    const taskMd = buildAreaTaskMdForSubagent(
      item, reqModel, promptContext, opts.gapAuditLinks, paths, opts.nameTrace
    );
    const taskPath = path.join(dir, "task.md");
    await writeFile(taskPath, taskMd, "utf8");
    await writeFile(
      paths.expectedPath,
      JSON.stringify(buildAreaExpected(item, opts.nameTrace), null, 2),
      "utf8"
    );
    entries.push({
      kind: "area",
      id: item.area.id,
      areaId: item.area.id,
      taskPath,
      expectedPath: paths.expectedPath,
      outputPath: paths.outputPath
    });
  }
  return entries;
}

/** Prepare a mixed manifest in ReqModel Area order. Large Areas expand to
 * Feature entries, while small Areas remain one Area entry. */
export async function prepareAutoInputs(
  plan: AutoRenderPlan,
  reqModel: ReqModelArtifact,
  opts: PrepareRenderOptions
): Promise<readonly PrepareManifestEntry[]> {
  const areaById = new Map(plan.areaItems.map((item) => [item.area.id, item]));
  const featuresByArea = new Map<string, RenderItem[]>();
  for (const item of plan.featureItems) {
    const entries = featuresByArea.get(item.area.id) ?? [];
    entries.push(item);
    featuresByArea.set(item.area.id, entries);
  }
  const entries: PrepareManifestEntry[] = [];
  for (const decision of plan.decisions) {
    if (decision.strategy === "area") {
      const item = areaById.get(decision.areaId);
      if (item === undefined) throw new Error(`AUTO_RENDER_PLAN_AREA_MISSING: ${decision.areaId}`);
      entries.push(...await prepareAreaInputs([item], reqModel, opts));
    } else {
      const items = featuresByArea.get(decision.areaId) ?? [];
      entries.push(...await prepareFeatureInputs(items, reqModel, opts));
    }
  }
  return entries;
}

// =============================================================================
// render-list.md / render-manifest.json (subagent mode): the
// program-generated todo/resumption artifact — see
// skills/a2h-android-app-reqgen/references/subagent-render.md. The dispatching
// Agent treats this file, not any built-in task-tracking tool, as the source
// of truth for what is left to render, precisely because it lives on disk
// and survives a restarted session the way an in-memory task list does not.
// =============================================================================

export interface RenderListStats {
  readonly listPath: string;
  readonly manifestPath: string;
  readonly total: number;
  readonly done: number;
  readonly pending: number;
}

export interface RenderManifestMetadata {
  readonly dispatchMode: "auto" | "area" | "feature";
  readonly thresholds?: AutoRenderThresholds;
  readonly decisions?: readonly AutoRenderDecision[];
}

async function isUnitDone(entry: PrepareManifestEntry): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(entry.outputPath, "utf8")) as
      { status?: string; finalized?: boolean; accessPathValid?: boolean };
    // finalized, not just status === "ok": in subagent mode outputPath is
    // written once by the subagent's own raw (pre-check) judgment and then
    // overwritten in place by `finalize` — a raw draft can
    // legitimately have status "ok" (the subagent's own self-assessment)
    // before it has actually passed self-check, so status alone would
    // mark an interrupted, never-finalized unit as done.
    return parsed.finalized === true && parsed.status === "ok" &&
      (entry.kind !== "area" || parsed.accessPathValid === true);
  } catch {
    return false;
  }
}

/** Safe to call every time prepare runs, including on resume: it always
 * reflects which output.json files exist *right now*, never what a prior
 * dispatch session merely believed it had finished — so a fresh session
 * (with no memory of the last one) can trust it as ground truth rather than
 * trusting its own or another session's bookkeeping. */
export async function writeRenderList(
  outputDirectory: string,
  checkScriptPath: string,
  entries: readonly PrepareManifestEntry[],
  metadata?: RenderManifestMetadata
): Promise<RenderListStats> {
  const doneFlags = await Promise.all(entries.map((entry) => isUnitDone(entry)));
  const lines = entries.map((entry, index) => `- [${doneFlags[index] ? "x" : " "}] ${entry.id}`);
  const listPath = path.join(outputDirectory, "render-list.md");
  await writeFile(listPath, `${lines.length === 0 ? "" : `${lines.join("\n")}\n`}`, "utf8");
  const manifestPath = path.join(outputDirectory, "render-manifest.json");
  await writeFile(
    manifestPath,
    JSON.stringify({ checkScriptPath, ...metadata, entries }, null, 2),
    "utf8"
  );
  const done = doneFlags.filter(Boolean).length;
  return { listPath, manifestPath, total: entries.length, done, pending: entries.length - done };
}
