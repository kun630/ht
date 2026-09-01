import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type { AreaGraphView, ReqModelArtifact } from "../contracts/index.ts";
import {
  mergeAreaReqMarkdown,
  mergeAreaReqTxt,
  mergeReqMarkdown,
  mergeReqTxt,
  type MergeAreaOptions
} from "./merge.ts";
import { areaDirFor, expandAreaRenderItems, expandRenderItems, renderDirFor } from "./orchestrate.ts";
import type { PrepareManifestEntry } from "./orchestrate.ts";
import type {
  AddedFeatureAttemptResult,
  AreaAttemptResult,
  AttemptResult,
  Clock,
  ExcludedFeatureAttemptResult,
  FeatureAttemptResult
} from "./types.ts";

export interface SnapshotResult {
  readonly snapshotFile: string;
  readonly total: number;
  readonly aiRendered: number;
  readonly fallback: number;
}

export interface AreaSnapshotResult {
  readonly snapshotFile: string;
  readonly totalAreas: number;
  readonly totalFeatures: number;
  readonly aiRendered: number;
  readonly fallback: number;
}

async function readAttempt(
  file: string
): Promise<AttemptResult | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as AttemptResult;
    // A partially-written or failed output.json counts as "not rendered" —
    // and so does a not-yet-finalized one: in subagent mode
    // outputPath is first written by the subagent's own raw judgment (which
    // can legitimately carry status "ok" before it has passed self-check)
    // and only overwritten in place once `finalize` runs, so `finalized`
    // must hold too, not just `status`.
    return parsed.finalized === true && parsed.status === "ok" && typeof parsed.body === "string"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

interface AreaOutputFile {
  readonly status: "ok" | "error";
  readonly finalized?: boolean;
  readonly errorReason?: string;
  readonly error?: string;
  readonly areaId: string;
  readonly areaDescription?: string;
  readonly accessPath?: string;
  readonly accessPathValid?: boolean;
  readonly reachable?: boolean;
  readonly features?: Record<string, FeatureAttemptResult>;
  readonly addedFeatures?: readonly AddedFeatureAttemptResult[];
  readonly excludedFeatures?: readonly ExcludedFeatureAttemptResult[];
  readonly attempt: number;
}

async function readAreaAttempt(
  file: string
): Promise<AreaAttemptResult | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as AreaOutputFile;
    // A partially-written or failed output.json counts as "not rendered" —
    // see readAttempt above for why `finalized` must hold too, not just
    // `status`.
    if (
      parsed.status !== "ok" || parsed.finalized !== true ||
      parsed.accessPathValid !== true
    ) return undefined;
    const features = new Map<string, FeatureAttemptResult>();
    for (const [id, featureResult] of Object.entries(parsed.features ?? {})) {
      if (featureResult.status === "ok" && typeof featureResult.body === "string") {
        features.set(id, featureResult);
      }
    }
    return {
      status: "ok",
      areaId: parsed.areaId,
      ...(parsed.areaDescription === undefined
        ? {}
        : { areaDescription: parsed.areaDescription }),
      ...(parsed.accessPath === undefined ? {} : { accessPath: parsed.accessPath }),
      accessPathValid: true,
      ...(parsed.reachable === undefined ? {} : { reachable: parsed.reachable }),
      features,
      ...(parsed.addedFeatures === undefined
        ? {}
        : { addedFeatures: parsed.addedFeatures }),
      ...(parsed.excludedFeatures === undefined
        ? {}
        : { excludedFeatures: parsed.excludedFeatures }),
      attempt: parsed.attempt
    };
  } catch {
    return undefined;
  }
}

function assertAllAreaOutputsComplete(
  items: ReturnType<typeof expandAreaRenderItems>,
  results: ReadonlyMap<string, AreaAttemptResult>
): void {
  const pending = items
    .filter((item) => !results.has(item.area.id))
    .map((item) => item.area.id);
  if (pending.length > 0) {
    throw new Error(
      `STAGE2_AREA_OUTPUT_INCOMPLETE: ${pending.join(", ")}`
    );
  }
}

function assertAllUnitOutputsComplete(pending: readonly string[]): void {
  if (pending.length > 0) {
    throw new Error(`STAGE2_UNIT_OUTPUT_INCOMPLETE: ${pending.join(", ")}`);
  }
}

/** Read a mixed auto-dispatch manifest and normalize its outputs to the
 * existing Area merge model. Per-Feature units become one synthetic Area
 * result only after every planned Feature output is finalized; Area headers
 * then use the deterministic StageM fallback while Feature prose comes from
 * the independent Agents. */
async function readMixedAreaResults(
  reqModel: ReqModelArtifact,
  renderDir: string,
  entries: readonly PrepareManifestEntry[]
): Promise<ReadonlyMap<string, AreaAttemptResult>> {
  const entriesByArea = new Map<string, PrepareManifestEntry[]>();
  for (const entry of entries) {
    const items = entriesByArea.get(entry.areaId) ?? [];
    items.push(entry);
    entriesByArea.set(entry.areaId, items);
  }
  const areaResults = new Map<string, AreaAttemptResult>();
  const pending: string[] = [];

  for (const area of reqModel.areas) {
    const planned = entriesByArea.get(area.id) ?? [];
    const areaEntry = planned.find((entry) => entry.kind === "area");
    const featureEntries = planned.filter((entry) => entry.kind === "feature");
    if (areaEntry !== undefined && featureEntries.length > 0) {
      throw new Error(`STAGE2_MIXED_PLAN_CONFLICT: ${area.id}`);
    }
    if (areaEntry !== undefined) {
      const attempt = await readAreaAttempt(path.join(
        renderDir, areaDirFor(area.id), "output.json"
      ));
      if (attempt === undefined) pending.push(area.id);
      else areaResults.set(area.id, attempt);
      continue;
    }

    const expectedFeatureIds = new Set(area.features.map((feature) => feature.id));
    const plannedFeatureIds = new Set(featureEntries.map((entry) => entry.id));
    if (
      expectedFeatureIds.size === 0 ||
      expectedFeatureIds.size !== plannedFeatureIds.size ||
      [...expectedFeatureIds].some((id) => !plannedFeatureIds.has(id))
    ) {
      throw new Error(`STAGE2_MIXED_PLAN_INCOMPLETE: ${area.id}`);
    }
    const features = new Map<string, FeatureAttemptResult>();
    let maxAttempt = 1;
    for (const feature of area.features) {
      const attempt = await readAttempt(path.join(
        renderDir, renderDirFor(feature.id), "output.json"
      ));
      if (attempt === undefined) {
        pending.push(feature.id);
        continue;
      }
      features.set(feature.id, attempt);
      maxAttempt = Math.max(maxAttempt, attempt.attempt);
    }
    if (features.size === area.features.length) {
      areaResults.set(area.id, {
        status: "ok",
        areaId: area.id,
        accessPathValid: true,
        features,
        attempt: maxAttempt
      });
    }
  }
  assertAllUnitOutputsComplete(pending);
  return areaResults;
}

/** Offline merge: reads rendering/ output.json files only, never touches a
 * backend. Every renderable Area must have a finalized output; fallback is
 * limited to missing/failed Features inside an otherwise finalized Area.
 * `renderableReqModel` (post-filterRenderableAreas) decides which output.json
 * files to look for; `fullReqModel` must be the same, unfiltered req-model
 * templateText was rendered from, so the merge walk's Area/Feature positions
 * line up with the template text — filtering only some Areas out of
 * rendering must not desync it from the template it is walking. */
export async function snapshotReq(
  renderableReqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  renderDir: string,
  outputDirectory: string,
  templateText: string,
  mergeOptions: MergeAreaOptions = {},
  clock: Clock = Date.now
): Promise<SnapshotResult> {
  const items = expandRenderItems(renderableReqModel);
  const results = new Map<string, AttemptResult>();
  for (const item of items) {
    const file = path.join(
      renderDir,
      renderDirFor(item.feature.id),
      "output.json"
    );
    const attempt = await readAttempt(file);
    if (attempt !== undefined) results.set(item.feature.id, attempt);
  }
  const timestamp = new Date(clock()).toISOString().replace(/[:.]/g, "-");
  const snapshotFile = path.join(outputDirectory, `req-${timestamp}.md`);
  await writeFile(
    snapshotFile,
    mergeReqMarkdown(fullReqModel, renderableReqModel, results, templateText, mergeOptions),
    "utf8"
  );
  return {
    snapshotFile,
    total: items.length,
    aiRendered: results.size,
    fallback: items.length - results.size
  };
}

/** Offline merge for per-Area rendering: reads rendering/ output.json files.
 * See snapshotReq for why both a renderable and a full req-model are needed. */
export async function snapshotAreaReq(
  renderableReqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  renderDir: string,
  outputDirectory: string,
  templateText: string,
  mergeOptions: MergeAreaOptions = {},
  clock: Clock = Date.now
): Promise<AreaSnapshotResult> {
  const items = expandAreaRenderItems(renderableReqModel);
  const areaResults = new Map<string, AreaAttemptResult>();
  let totalFeatures = 0;
  let aiRendered = 0;

  for (const item of items) {
    totalFeatures += item.area.features.length;
    const file = path.join(
      renderDir,
      areaDirFor(item.area.id),
      "output.json"
    );
    const attempt = await readAreaAttempt(file);
    if (attempt !== undefined) {
      areaResults.set(item.area.id, attempt);
      aiRendered += attempt.features.size;
    }
  }
  assertAllAreaOutputsComplete(items, areaResults);

  const timestamp = new Date(clock()).toISOString().replace(/[:.]/g, "-");
  const snapshotFile = path.join(outputDirectory, `req-${timestamp}.md`);
  await writeFile(
    snapshotFile,
    mergeAreaReqMarkdown(fullReqModel, renderableReqModel, areaResults, templateText, mergeOptions),
    "utf8"
  );
  return {
    snapshotFile,
    totalAreas: items.length,
    totalFeatures,
    aiRendered,
    fallback: totalFeatures - aiRendered
  };
}

/** Offline merge for the default auto-dispatch manifest. The output remains
 * Area-shaped even when selected Areas were rendered as Feature units. */
export async function snapshotMixedReq(
  renderableReqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  renderDir: string,
  outputDirectory: string,
  templateText: string,
  entries: readonly PrepareManifestEntry[],
  mergeOptions: MergeAreaOptions = {},
  clock: Clock = Date.now
): Promise<AreaSnapshotResult> {
  const areaResults = await readMixedAreaResults(renderableReqModel, renderDir, entries);
  const totalFeatures = renderableReqModel.areas.reduce(
    (sum, area) => sum + area.features.length, 0
  );
  let aiRendered = 0;
  for (const result of areaResults.values()) aiRendered += result.features.size;
  const timestamp = new Date(clock()).toISOString().replace(/[:.]/g, "-");
  const snapshotFile = path.join(outputDirectory, `req-${timestamp}.md`);
  await writeFile(
    snapshotFile,
    mergeAreaReqMarkdown(
      fullReqModel, renderableReqModel, areaResults, templateText, mergeOptions
    ),
    "utf8"
  );
  return {
    snapshotFile,
    totalAreas: renderableReqModel.areas.length,
    totalFeatures,
    aiRendered,
    fallback: totalFeatures - aiRendered
  };
}

// ============================================================================
// Plain-text per-Area snapshot (req-{idx}.txt)
// ============================================================================

export interface TxtSnapshotResult {
  readonly totalAreas: number;
  readonly totalFeatures: number;
  readonly aiRendered: number;
  readonly fallback: number;
}

/** Write this run's compact req-N.txt sequence and remove only obsolete files
 * in the Stage 2-owned numbered naming scheme. This keeps reruns from
 * retaining an empty/stale file whose Area no longer has a Feature. */
export async function writeReqTxtFiles(
  outputDirectory: string,
  txtAreas: readonly string[]
): Promise<void> {
  await mkdir(outputDirectory, { recursive: true });
  await Promise.all(txtAreas.map((content, index) =>
    writeFile(path.join(outputDirectory, `req-${index + 1}.txt`), content, "utf8")
  ));
  const currentNames = new Set(txtAreas.map((_, index) => `req-${index + 1}.txt`));
  const entries = await readdir(outputDirectory, { withFileTypes: true });
  await Promise.all(entries.flatMap((entry) =>
    entry.isFile() && /^req-\d+\.txt$/u.test(entry.name) && !currentNames.has(entry.name)
      ? [unlink(path.join(outputDirectory, entry.name))]
      : []
  ));
}

/** Offline merge for per-Area rendering → per-area req-{idx}.txt files. */
export async function snapshotAreaReqTxt(
  renderableReqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  graph: AreaGraphView,
  renderDir: string,
  outputDirectory: string,
  mergeOptions: MergeAreaOptions = {}
): Promise<TxtSnapshotResult> {
  const items = expandAreaRenderItems(renderableReqModel);
  const areaResults = new Map<string, AreaAttemptResult>();
  let totalFeatures = 0;
  let aiRendered = 0;

  for (const item of items) {
    totalFeatures += item.area.features.length;
    const file = path.join(
      renderDir,
      areaDirFor(item.area.id),
      "output.json"
    );
    const attempt = await readAreaAttempt(file);
    if (attempt !== undefined) {
      areaResults.set(item.area.id, attempt);
      aiRendered += attempt.features.size;
    }
  }
  assertAllAreaOutputsComplete(items, areaResults);

  const txtAreas = mergeAreaReqTxt(
    fullReqModel, renderableReqModel, areaResults, graph, mergeOptions
  );
  await writeReqTxtFiles(outputDirectory, txtAreas);
  return {
    totalAreas: txtAreas.length,
    totalFeatures,
    aiRendered,
    fallback: totalFeatures - aiRendered
  };
}

/** Plain-text companion to snapshotMixedReq. */
export async function snapshotMixedReqTxt(
  renderableReqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  graph: AreaGraphView,
  renderDir: string,
  outputDirectory: string,
  entries: readonly PrepareManifestEntry[],
  mergeOptions: MergeAreaOptions = {}
): Promise<TxtSnapshotResult> {
  const areaResults = await readMixedAreaResults(renderableReqModel, renderDir, entries);
  const totalFeatures = renderableReqModel.areas.reduce(
    (sum, area) => sum + area.features.length, 0
  );
  let aiRendered = 0;
  for (const result of areaResults.values()) aiRendered += result.features.size;
  const txtAreas = mergeAreaReqTxt(
    fullReqModel, renderableReqModel, areaResults, graph, mergeOptions
  );
  await writeReqTxtFiles(outputDirectory, txtAreas);
  return {
    totalAreas: txtAreas.length,
    totalFeatures,
    aiRendered,
    fallback: totalFeatures - aiRendered
  };
}

/** Offline merge for per-Feature rendering → per-area req-{idx}.txt files. */
export async function snapshotReqTxt(
  renderableReqModel: ReqModelArtifact,
  fullReqModel: ReqModelArtifact,
  graph: AreaGraphView,
  renderDir: string,
  outputDirectory: string,
  mergeOptions: MergeAreaOptions = {}
): Promise<TxtSnapshotResult> {
  const items = expandRenderItems(renderableReqModel);
  const results = new Map<string, AttemptResult>();
  for (const item of items) {
    const file = path.join(
      renderDir,
      renderDirFor(item.feature.id),
      "output.json"
    );
    const attempt = await readAttempt(file);
    if (attempt !== undefined) results.set(item.feature.id, attempt);
  }

  const txtAreas = mergeReqTxt(
    fullReqModel, renderableReqModel, results, graph, mergeOptions
  );
  await writeReqTxtFiles(outputDirectory, txtAreas);
  return {
    totalAreas: txtAreas.length,
    totalFeatures: items.length,
    aiRendered: results.size,
    fallback: items.length - results.size
  };
}
