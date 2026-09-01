import type { AreaGraphView, ReqArea, ReqModelArtifact } from "../contracts/index.ts";
import {
  buildAreaContentTxt,
  renderedPath,
  serializeReqMarkdown,
  serializeReqTxtAreaContent,
  type ReqAreaContent
} from "../generation/index.ts";
import type {
  AreaAttemptResult,
  AttemptResult,
  FeatureAttemptResult,
  RenderItem
} from "./types.ts";
import { expandRenderItems } from "./orchestrate.ts";

// Verbatim port: models sometimes repeat the title on the first body line
// even though the prompt forbids it.
export function stripLeadingTitle(body: string, title: string): string {
  const trimmed = body.replace(/^\s+/, "");
  if (!trimmed.startsWith(title)) return body;
  return trimmed.slice(title.length).replace(/^\s*\n+/, "");
}

interface FeatureEntry {
  readonly title: string;
  readonly body: string;
}

/** Feature ids present in the renderable ReqModel (i.e. actually sent to the
 * Agent). A Feature outside this set is omitted
 * from the merged output. A Feature the Agent attempted but failed to render
 * falls back to the StageM draft title+body. Validation warnings alone do
 * not trigger a fallback. */
function collectFeatureIds(reqModel: ReqModelArtifact): ReadonlySet<string> {
  return new Set(
    reqModel.areas.flatMap((area) => area.features.map((feature) => feature.id))
  );
}

function selectEntry(
  item: RenderItem,
  results: ReadonlyMap<string, AttemptResult>,
  templateTitle: string,
  templateBody: string,
  renderableFeatureIds: ReadonlySet<string>
): FeatureEntry | undefined {
  if (!renderableFeatureIds.has(item.feature.id)) return undefined;
  const result = results.get(item.feature.id);
  if (
    result?.status !== "ok" ||
    result.body === undefined ||
    result.title === undefined
  ) {
    return { title: templateTitle, body: templateBody };
  }
  return { title: result.title, body: result.body };
}

function selectEntryFromArea(
  areaId: string,
  featureId: string,
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  templateTitle: string,
  templateBody: string,
  renderableFeatureIds: ReadonlySet<string>
): FeatureEntry | undefined {
  if (!renderableFeatureIds.has(featureId)) return undefined;
  const owningResult = areaResults.get(areaId);
  if (
    owningResult?.status === "ok" &&
    owningResult.excludedFeatures?.some((item) => item.featureId === featureId)
  ) return undefined;
  for (const areaResult of areaResults.values()) {
    if (areaResult.status !== "ok") continue;
    const featureResult = areaResult.features.get(featureId);
    if (featureResult === undefined) continue;
    if (
      featureResult.status !== "ok" ||
      featureResult.body === undefined ||
      featureResult.title === undefined
    ) {
      return { title: templateTitle, body: templateBody };
    }
    return { title: featureResult.title, body: featureResult.body };
  }
  return { title: templateTitle, body: templateBody };
}

function addedEntriesForArea(
  areaId: string,
  areaResults: ReadonlyMap<string, AreaAttemptResult>
): readonly FeatureEntry[] {
  const result = areaResults.get(areaId);
  if (result?.status !== "ok") return [];
  return (result.addedFeatures ?? []).flatMap((feature) =>
    feature.status === "ok" && feature.title !== undefined && feature.body !== undefined
      ? [{ title: feature.title, body: feature.body }]
      : []
  );
}

function findFeatureAttemptResult(
  featureId: string,
  areaResults: ReadonlyMap<string, AreaAttemptResult>
): FeatureAttemptResult | undefined {
  for (const areaResult of areaResults.values()) {
    if (areaResult.status !== "ok") continue;
    const featureResult = areaResult.features.get(featureId);
    if (featureResult !== undefined) return featureResult;
  }
  return undefined;
}

/** Feature ids whose own template slot must be skipped (never emitted) —
 * every non-earliest member of a merge group the render Agent reported (see
 * FeatureAttemptResult.mergedFeatureIds). A merge group's content is
 * rendered exactly once, at the position of whichever member appears first
 * in Area.features order; later members' 3-line slots are still consumed
 * from the template (cursor still advances) but push nothing. Standalone
 * (non-merged) Features are never in this set — selectEntryFromArea decides
 * per its own rules (Agent output available / renderableFeatureIds / draft
 * fallback on Agent failure) whether they actually emit. */
function planSkippedMergeSlots(
  area: ReqArea,
  areaResults: ReadonlyMap<string, AreaAttemptResult>
): ReadonlySet<string> {
  const skip = new Set<string>();
  const seenGroups = new Set<string>();
  for (const feature of area.features) {
    const result = findFeatureAttemptResult(feature.id, areaResults);
    const mergedIds = result?.status === "ok" ? result.mergedFeatureIds : undefined;
    if (mergedIds === undefined || mergedIds.length <= 1) continue;
    const groupKey = [...mergedIds].sort().join(" ");
    if (seenGroups.has(groupKey)) {
      skip.add(feature.id);
    } else {
      seenGroups.add(groupKey);
    }
  }
  return skip;
}

function assertTemplateShape(
  lines: readonly string[],
  index: number,
  areaId: string
): void {
  if (lines[index] === undefined) {
    throw new Error(`template REQ text ended unexpectedly at Area ${areaId}`);
  }
}

/** Area heads are taken verbatim from the StageM deterministic draft
 * (renderReqDraft output, recomputed by the caller rather than read from
 * req.md). Feature entries use the Agent title+body whenever the Agent
 * produced them; they fall back to the StageM draft when the Agent failed.
 * Features are omitted entirely only when a caller-provided
 * `renderableReqModel` never sent the Feature to the Agent in the first
 * place. Normal Stage2 runs now pass every finalized StageM Feature.
 * Validation warnings
 * (title/citations) never trigger a fallback to the draft. */
export function mergeReqText(
  fullReqModel: ReqModelArtifact,
  renderableReqModel: ReqModelArtifact,
  results: ReadonlyMap<string, AttemptResult>,
  templateText: string
): string {
  const lines = templateText.split("\n");
  const items = expandRenderItems(fullReqModel);
  const renderableFeatureIds = collectFeatureIds(renderableReqModel);
  const out: string[] = [];
  let cursor = 0;
  let itemIndex = 0;
  fullReqModel.areas.forEach((area, areaIndex) => {
    while (!lines[cursor].startsWith("区域说明：")) {
      assertTemplateShape(lines, cursor, area.id);
      out.push(lines[cursor]);
      cursor += 1;
    }
    out.push(lines[cursor]);
    cursor += 1;
    for (const feature of area.features) {
      const item = items[itemIndex];
      itemIndex += 1;
      const templateTitle = lines[cursor + 1];
      const templateBody = lines[cursor + 2];
      assertTemplateShape(lines, cursor + 2, feature.id);
      const entry = selectEntry(item, results, templateTitle, templateBody, renderableFeatureIds);
      if (entry !== undefined) out.push("", entry.title, entry.body);
      cursor += 3;
    }
    if (areaIndex < fullReqModel.areas.length - 1) {
      out.push("");
      cursor += 1;
    }
  });
  return `${out.join("\n")}\n`;
}

/** Same walk as mergeReqText, but returns the Area-blocked Markdown form
 * (req.md) directly from the structured {title, body} entries, instead of
 * flattening into a single string and re-parsing it — an Agent-rendered
 * body may legitimately contain multiple lines or embedded blank lines
 * (e.g. Law 4's 枚举行 per `options` entry in prompt.ts), which a re-parse
 * of flat text cannot reliably un-flatten.
 *
 * Per-feature mode has no per-Area Agent reachability judgment, so
 * isAgentJudgedUnreachable falls back to static analysis
 * (canonicalPath.status === "unreachable") — the same default-drop
 * behaviour as mergeAreaReqMarkdown, controlled by the same
 * MergeAreaOptions.includeUnreachableAreas flag. */
export function mergeReqMarkdown(
  fullReqModel: ReqModelArtifact,
  renderableReqModel: ReqModelArtifact,
  results: ReadonlyMap<string, AttemptResult>,
  templateText: string,
  options: MergeAreaOptions = {}
): string {
  const includeUnreachableAreas = options.includeUnreachableAreas ?? false;
  const lines = templateText.split("\n");
  const items = expandRenderItems(fullReqModel);
  const renderableFeatureIds = collectFeatureIds(renderableReqModel);
  const blocks: ReqAreaContent[] = [];
  let cursor = 0;
  let itemIndex = 0;
  fullReqModel.areas.forEach((area, areaIndex) => {
    const headerLines: string[] = [];
    while (!lines[cursor].startsWith("区域说明：")) {
      assertTemplateShape(lines, cursor, area.id);
      headerLines.push(lines[cursor]);
      cursor += 1;
    }
    headerLines.push(lines[cursor]);
    cursor += 1;
    const features: FeatureEntry[] = [];
    for (const feature of area.features) {
      const item = items[itemIndex];
      itemIndex += 1;
      const templateTitle = lines[cursor + 1];
      const templateBody = lines[cursor + 2];
      assertTemplateShape(lines, cursor + 2, feature.id);
      const entry = selectEntry(item, results, templateTitle, templateBody, renderableFeatureIds);
      if (entry !== undefined) features.push(entry);
      cursor += 3;
    }
    blocks.push({ headerLines, features });
    if (areaIndex < fullReqModel.areas.length - 1) cursor += 1;
  });
  // Per-feature mode has no AreaAttemptResult — pass an empty Map so
  // isAgentJudgedUnreachable falls back to static analysis.
  const ordered = partitionAreaBlocks(
    fullReqModel.areas, blocks, new Map(), includeUnreachableAreas
  );
  return serializeReqMarkdown(ordered);
}

function selectAreaDescriptionLine(
  areaId: string,
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  templateLine: string
): string {
  const result = areaResults.get(areaId);
  const description = result?.status === "ok"
    ? result.areaDescription?.trim()
    : undefined;
  return description === undefined || description.length === 0
    ? templateLine
    : `区域说明：${description}`;
}

/** The Agent owns the final source-grounded 访问路径 for every Area. Retain
 * the deterministic draft only when that Agent response has no accessPath. */
function selectAccessPathLine(
  area: ReqModelArtifact["areas"][number],
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  templateLine: string
): string {
  const result = areaResults.get(area.id);
  const accessPath = result?.status === "ok"
    ? result.accessPath?.trim()
    : undefined;
  return accessPath === undefined || accessPath.length === 0
    ? templateLine
    : `访问路径：${accessPath}`;
}

/** True for an Area that should sink to the end of req.md: it was
 * statically unreachable AND the Agent either never confirmed a real access
 * path (no result, a failed attempt, or an explicit "confirmed unreachable"
 * judgment) — conservative default when there is no better information.
 * Areas the Agent judged reachable (reachable: true, alongside a found
 * accessPath) join the reachable group instead, ahead of any Area still
 * judged unreachable. Never affects Areas that were reachable by static
 * analysis in the first place — those are always in the reachable group. */
function isAgentJudgedUnreachable(
  area: ReqModelArtifact["areas"][number],
  areaResults: ReadonlyMap<string, AreaAttemptResult>
): boolean {
  if (area.canonicalPath.status !== "unreachable") return false;
  const result = areaResults.get(area.id);
  return !(result?.status === "ok" && result.reachable === true);
}

export interface MergeAreaOptions {
  /** Default false: Areas the Agent judges unreachable (see
   * isAgentJudgedUnreachable) are dropped from the merged output entirely —
   * an unconfirmed/unreachable Area carries no req content worth keeping by
   * default. Pass true (CLI: --with-unreachable-area) to keep them instead,
   * sunk after every Area judged reachable, without dropping any content. */
  readonly includeUnreachableAreas?: boolean;
}

/** Stable partition of already-assembled per-Area blocks: Areas judged
 * reachable first (original relative order), then — only when
 * includeUnreachableAreas is true — Areas judged unreachable (original
 * relative order) appended after them; otherwise those blocks are dropped
 * — see isAgentJudgedUnreachable. Runs only after both the deterministic
 * template and the per-Area merge walk have already matched every block to
 * its source Area positionally, so it cannot desync that walk (it only
 * reorders/drops whole, already-built blocks). */
function partitionAreaBlocks<T>(
  originalAreas: ReqModelArtifact["areas"],
  blocks: readonly T[],
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  includeUnreachableAreas: boolean
): readonly T[] {
  const reachable: T[] = [];
  const unreachable: T[] = [];
  originalAreas.forEach((area, index) => {
    (isAgentJudgedUnreachable(area, areaResults) ? unreachable : reachable).push(blocks[index]);
  });
  return includeUnreachableAreas ? [...reachable, ...unreachable] : reachable;
}

/** Merge per-Area rendering results into the StageM deterministic draft
 * (renderReqDraft output, recomputed by the caller rather than read from
 * req.md): Area heads verbatim except 区域说明 (Agent-produced when the
 * session succeeded, else draft fallback) and 访问路径 for unreachable Areas
 * (Agent-produced access finding/confirmation when available, else draft
 * fallback). Feature entries use Agent results when available and fall back
 * to the draft when the Agent failed; they are omitted only when
 * `renderableReqModel` never sent the Feature to the Agent at all (see
 * mergeReqText). Validation warnings never trigger a fallback to the draft.
 * Areas the Agent judges unreachable (see isAgentJudgedUnreachable) are
 * dropped by default, or moved after every Area it judges reachable when
 * `options.includeUnreachableAreas` is set (see MergeAreaOptions). */
export function mergeAreaReqText(
  fullReqModel: ReqModelArtifact,
  renderableReqModel: ReqModelArtifact,
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  templateText: string,
  options: MergeAreaOptions = {}
): string {
  const includeUnreachableAreas = options.includeUnreachableAreas ?? false;
  const lines = templateText.split("\n");
  const renderableFeatureIds = collectFeatureIds(renderableReqModel);
  const blocks: string[][] = [];
  let cursor = 0;
  fullReqModel.areas.forEach((area) => {
    const block: string[] = [];
    while (!lines[cursor].startsWith("区域说明：")) {
      assertTemplateShape(lines, cursor, area.id);
      block.push(
        lines[cursor].startsWith("访问路径：")
          ? selectAccessPathLine(area, areaResults, lines[cursor])
          : lines[cursor]
      );
      cursor += 1;
    }
    block.push(selectAreaDescriptionLine(area.id, areaResults, lines[cursor]));
    cursor += 1;
    const skippedMergeSlots = planSkippedMergeSlots(area, areaResults);
    for (const feature of area.features) {
      const templateTitle = lines[cursor + 1];
      const templateBody = lines[cursor + 2];
      assertTemplateShape(lines, cursor + 2, feature.id);
      const entry = skippedMergeSlots.has(feature.id)
        ? undefined
        : selectEntryFromArea(
            area.id, feature.id, areaResults, templateTitle, templateBody,
            renderableFeatureIds
          );
      if (entry !== undefined) block.push("", entry.title, entry.body);
      cursor += 3;
    }
    for (const entry of addedEntriesForArea(area.id, areaResults)) {
      block.push("", entry.title, entry.body);
    }
    blocks.push(block);
  });
  const ordered = partitionAreaBlocks(fullReqModel.areas, blocks, areaResults, includeUnreachableAreas);
  return `${ordered.map((block) => block.join("\n")).join("\n\n")}\n`;
}

/** Same walk as mergeAreaReqText, but returns the Area-blocked Markdown form
 * directly from structured entries — see mergeReqMarkdown for why this
 * avoids re-parsing a flattened, potentially multi-line Agent body. Areas
 * the Agent judges unreachable are dropped by default, or moved after every
 * Area it judges reachable when `options.includeUnreachableAreas` is set
 * (see MergeAreaOptions, same as mergeAreaReqText). Feature entries never
 * fall back to the draft on validation warnings. */
export function mergeAreaReqMarkdown(
  fullReqModel: ReqModelArtifact,
  renderableReqModel: ReqModelArtifact,
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  templateText: string,
  options: MergeAreaOptions = {}
): string {
  const includeUnreachableAreas = options.includeUnreachableAreas ?? false;
  const lines = templateText.split("\n");
  const renderableFeatureIds = collectFeatureIds(renderableReqModel);
  const blocks: ReqAreaContent[] = [];
  let cursor = 0;
  fullReqModel.areas.forEach((area, areaIndex) => {
    const headerLines: string[] = [];
    while (!lines[cursor].startsWith("区域说明：")) {
      assertTemplateShape(lines, cursor, area.id);
      headerLines.push(
        lines[cursor].startsWith("访问路径：")
          ? selectAccessPathLine(area, areaResults, lines[cursor])
          : lines[cursor]
      );
      cursor += 1;
    }
    headerLines.push(selectAreaDescriptionLine(area.id, areaResults, lines[cursor]));
    cursor += 1;
    const features: FeatureEntry[] = [];
    const skippedMergeSlots = planSkippedMergeSlots(area, areaResults);
    for (const feature of area.features) {
      const templateTitle = lines[cursor + 1];
      const templateBody = lines[cursor + 2];
      assertTemplateShape(lines, cursor + 2, feature.id);
      const entry = skippedMergeSlots.has(feature.id)
        ? undefined
        : selectEntryFromArea(
            area.id, feature.id, areaResults, templateTitle, templateBody,
            renderableFeatureIds
          );
      if (entry !== undefined) features.push(entry);
      cursor += 3;
    }
    features.push(...addedEntriesForArea(area.id, areaResults));
    blocks.push({ headerLines, features });
    if (areaIndex < fullReqModel.areas.length - 1) cursor += 1;
  });
  const ordered = partitionAreaBlocks(fullReqModel.areas, blocks, areaResults, includeUnreachableAreas);
  return serializeReqMarkdown(ordered);
}

// ============================================================================
// Plain-text per-Area merge (req-{idx}.txt)
// ============================================================================

interface TxtFeatureEntry {
  readonly title: string;
  readonly body: string;
}

/** Build the suffix part of a txt-format title (without the access path
 * prefix). The template title is `{path} - {areaName} - {controlName}`;
 * this returns `{areaName} - {controlName}`. */
function titleSuffix(templateTitle: string, path: string): string {
  const prefix = `${path} - `;
  return templateTitle.startsWith(prefix)
    ? templateTitle.slice(prefix.length)
    : templateTitle;
}

/** Txt-format equivalent of selectEntryFromArea: returns Agent {title, body}
 * for one Feature, or the template title+body when the Agent failed. Agent
 * titles are already complete navigation titles, so they are not prefixed
 * with an independently rendered access path. */
function selectEntryFromAreaTxt(
  areaId: string,
  featureId: string,
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  templateTitle: string,
  templateBody: string,
  renderableFeatureIds: ReadonlySet<string>
): TxtFeatureEntry | undefined {
  if (!renderableFeatureIds.has(featureId)) return undefined;
  const owningResult = areaResults.get(areaId);
  if (
    owningResult?.status === "ok" &&
    owningResult.excludedFeatures?.some((item) => item.featureId === featureId)
  ) return undefined;
  for (const areaResult of areaResults.values()) {
    if (areaResult.status !== "ok") continue;
    const featureResult = areaResult.features.get(featureId);
    if (featureResult === undefined) continue;
    if (
      featureResult.status !== "ok" ||
      featureResult.body === undefined ||
      featureResult.title === undefined
    ) {
      return { title: templateTitle, body: templateBody };
    }
    return { title: featureResult.title, body: featureResult.body };
  }
  return { title: templateTitle, body: templateBody };
}

/** Merge per-Area rendering results into per-area plain-text strings (one
 * per Area). Operates on structured data (buildAreaContentTxt) rather
 * than walking template text. Feature entries fall back to the draft only
 * when the Agent fails; validation warnings do not trigger a fallback.
 * Areas the Agent judges unreachable are dropped by default; pass
 * includeUnreachableAreas to keep them. */
export function mergeAreaReqTxt(
  fullReqModel: ReqModelArtifact,
  renderableReqModel: ReqModelArtifact,
  areaResults: ReadonlyMap<string, AreaAttemptResult>,
  graph: AreaGraphView,
  options: MergeAreaOptions = {}
): readonly string[] {
  const includeUnreachableAreas = options.includeUnreachableAreas ?? false;
  const renderableFeatureIds = collectFeatureIds(renderableReqModel);

  const contents: ReqAreaContent[] = fullReqModel.areas.map((area) => {
    const result = areaResults.get(area.id);
    const template = buildAreaContentTxt(area, graph);
    const detPath = renderedPath(area, graph);

    // Use the Agent's complete source-grounded access path when available,
    // otherwise keep the deterministic fallback path.
    const accessPath = (result?.status === "ok" && result.accessPath?.trim())
      || detPath;

    // Keep the txt Area header aligned with req.md: the same final Agent path
    // comes first, followed by the deterministic preconditions. Area
    // description remains intentionally omitted from the plain-text format.
    const headerLines = template.headerLines.map((line) =>
      line.startsWith("访问路径：") ? `访问路径：${accessPath}` : line
    );

    // Features: prefer Agent output; fall back to the template on Agent failure.
    const skippedMergeSlots = planSkippedMergeSlots(area, areaResults);
    const features: TxtFeatureEntry[] = [];
    for (let i = 0; i < area.features.length; i++) {
      const feature = area.features[i];
      if (skippedMergeSlots.has(feature.id)) continue;
      const templateFeature = template.features[i];
      const tplTitle = `${accessPath} - ${titleSuffix(templateFeature.title, detPath)}`;
      const entry = selectEntryFromAreaTxt(
        area.id, feature.id, areaResults, tplTitle, templateFeature.body,
        renderableFeatureIds
      );
      if (entry !== undefined) features.push(entry);
    }
    features.push(...addedEntriesForArea(area.id, areaResults));
    return { headerLines, features };
  });

  const ordered = partitionAreaBlocks(
    fullReqModel.areas, contents, areaResults, includeUnreachableAreas
  );
  return ordered
    .filter((content) => content.features.length > 0)
    .map((content) => serializeReqTxtAreaContent(content));
}

/** Merge per-Feature rendering results into per-area plain-text strings.
 * Like mergeAreaReqTxt but results are keyed by Feature id (per-feature
 * rendering mode). Feature entries fall back to the draft only when the
 * Agent fails; validation warnings do not trigger a fallback. Unreachable
 * Areas are dropped by default (same as mergeAreaReqTxt), controlled by
 * MergeAreaOptions.includeUnreachableAreas. */
export function mergeReqTxt(
  fullReqModel: ReqModelArtifact,
  renderableReqModel: ReqModelArtifact,
  results: ReadonlyMap<string, AttemptResult>,
  graph: AreaGraphView,
  options: MergeAreaOptions = {}
): readonly string[] {
  const includeUnreachableAreas = options.includeUnreachableAreas ?? false;
  const renderableFeatureIds = collectFeatureIds(renderableReqModel);

  const contents: ReqAreaContent[] = fullReqModel.areas.map((area) => {
    const template = buildAreaContentTxt(area, graph);
    const detPath = renderedPath(area, graph);
    const accessPath = detPath;
    const headerLines = template.headerLines;

    const features: TxtFeatureEntry[] = [];
    for (let i = 0; i < area.features.length; i++) {
      const feature = area.features[i];
      if (!renderableFeatureIds.has(feature.id)) continue;
      const templateFeature = template.features[i];
      const result = results.get(feature.id);
      const tplTitle = `${accessPath} - ${titleSuffix(templateFeature.title, detPath)}`;
      if (
        result?.status === "ok" &&
        result.body !== undefined &&
        result.title !== undefined
      ) {
        features.push({ title: result.title, body: result.body });
      } else {
        features.push({ title: tplTitle, body: templateFeature.body });
      }
    }
    return { headerLines, features };
  });

  // Per-feature mode has no AreaAttemptResult — pass an empty Map so
  // isAgentJudgedUnreachable falls back to static analysis.
  const ordered = partitionAreaBlocks(
    fullReqModel.areas, contents, new Map(), includeUnreachableAreas
  );
  return ordered
    .filter((content) => content.features.length > 0)
    .map((content) => serializeReqTxtAreaContent(content));
}
