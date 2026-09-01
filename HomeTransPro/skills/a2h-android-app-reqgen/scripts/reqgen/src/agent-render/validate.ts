import { readFile } from "node:fs/promises";
import path from "node:path";

import type { ReqFeature } from "../contracts/index.ts";
import type {
  Citation,
  InvalidCitation,
  RestatedFacts
} from "./types.ts";
import type { FeatureTitleParts } from "./prompt.ts";
import { presentationProblems } from "./presentation.ts";

export interface CitationValidation {
  readonly valid: boolean;
  readonly invalid: readonly InvalidCitation[];
}

export type ReadFileFn = (path: string) => Promise<string>;

async function checkCitation(
  citation: Citation,
  resolvedRoot: string,
  readFileFn: ReadFileFn
): Promise<InvalidCitation | undefined> {
  // Agents often echo absolute paths from their own Read/Grep tools even
  // though the prompt asks for project-relative paths — accept either, but
  // still enforce the project.root boundary.
  const resolvedFile = path.isAbsolute(citation.file)
    ? path.resolve(citation.file)
    : path.resolve(resolvedRoot, citation.file);
  if (
    resolvedFile !== resolvedRoot &&
    !resolvedFile.startsWith(resolvedRoot + path.sep)
  ) {
    return { citation, reason: "outside-project-root" };
  }
  try {
    await readFileFn(resolvedFile);
  } catch {
    return { citation, reason: "file-not-found" };
  }
  return undefined;
}

export async function validateCitations(
  citations: readonly Citation[],
  projectRoot: string,
  readFileFn: ReadFileFn = (file) => readFile(file, "utf8")
): Promise<CitationValidation> {
  const resolvedRoot = path.resolve(projectRoot);
  const invalid: InvalidCitation[] = [];
  for (const citation of citations) {
    const problem = await checkCitation(citation, resolvedRoot, readFileFn);
    if (problem !== undefined) invalid.push(problem);
  }
  return { valid: invalid.length === 0, invalid };
}

export interface RestatedFactsValidation {
  readonly valid: boolean;
  readonly mismatches: readonly string[];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

function expectedEffectIds(features: readonly ReqFeature[]): readonly string[] {
  return [...new Set(features.flatMap((feature) =>
    (feature.interactions?.length
      ? feature.interactions.flatMap((interaction) => interaction.effects)
      : feature.effects
    ).flatMap((effect) => effect.kind === "unknown" ? [] : [effect.id])
  ))].sort((left, right) => left.localeCompare(right, "en"));
}

// controlType is deliberately skipped: the new model's `trigger` carries
// different semantics than the old control.type (SPEC-0001 open question,
// 评审倾向跳过). Defaults/options use the first Feature for compatibility;
// Effect coverage is the union when an Area Agent merges several Features.
export function validateRestatedFacts(
  restatedFacts: RestatedFacts,
  featureOrFeatures: ReqFeature | readonly ReqFeature[]
): RestatedFactsValidation {
  const features: readonly ReqFeature[] = Array.isArray(featureOrFeatures)
    ? featureOrFeatures
    : [featureOrFeatures as ReqFeature];
  const feature = features[0] as ReqFeature;
  const mismatches: string[] = [];
  if (feature.defaultValue?.status === "resolved") {
    if (!deepEqual(restatedFacts.default, feature.defaultValue.value)) {
      mismatches.push("default");
    }
  } else if (
    restatedFacts.default !== undefined &&
    !deepEqual(restatedFacts.default, { status: "unresolved" })
  ) {
    mismatches.push("default");
  }
  const expectedOptions = new Set(feature.options.map((option) => option.value));
  const actualOptions = new Set(restatedFacts.options ?? []);
  const optionsMatch = expectedOptions.size === actualOptions.size &&
    [...expectedOptions].every((label) => actualOptions.has(label));
  if (!optionsMatch) mismatches.push("options");
  const expectedEffects = new Set(expectedEffectIds(features));
  const actualEffects = new Set(restatedFacts.effectIds ?? []);
  const effectsMatch = expectedEffects.size === actualEffects.size &&
    [...expectedEffects].every((id) => actualEffects.has(id));
  if (!effectsMatch) mismatches.push("effects");
  return { valid: mismatches.length === 0, mismatches };
}

export interface TitleValidation {
  readonly valid: boolean;
  readonly problems: readonly string[];
}

/** Placeholder "待确认" must never survive into the final title.
 * Resolved UI-literal names (translatable=false) must appear verbatim —
 * the Agent may rewrite a code-identifier name (translatable=true), but
 * it must not alter a name StageM already resolved from UI text.
 * Quote consistency is deferred to a non-blocking audit (overview.ts). */
export function validateTitle(
  agentTitle: string,
  parts: FeatureTitleParts
): TitleValidation {
  const problems: string[] = [];
  problems.push(...presentationProblems(agentTitle));
  // Still-pending: placeholder must be replaced
  if (!parts.areaResolved && agentTitle.includes("Area 名称待确认")) {
    problems.push("area-segment-still-pending");
  }
  if (!parts.featureResolved && agentTitle.includes("控件名称待确认")) {
    problems.push("feature-segment-still-pending");
  }
  // Resolved UI-literal name must survive verbatim
  if (
    parts.areaResolved && !parts.areaTranslatable &&
    !agentTitle.includes(parts.areaName)
  ) {
    problems.push("resolved-area-segment-rewritten");
  }
  if (
    parts.featureResolved && !parts.featureTranslatable &&
    !agentTitle.includes(parts.featureName)
  ) {
    problems.push("resolved-feature-segment-rewritten");
  }
  return { valid: problems.length === 0, problems };
}

/** Same rules as validateTitle, applied to every member of a merged req item
 * (see FeatureRenderResult.mergedRequirementIds) — the one shared title must
 * satisfy each merged Control's own name-inclusion requirement. Degenerates
 * to validateTitle's result for a single-member list (the ordinary,
 * non-merged case). */
export function validateTitleForMembers(
  agentTitle: string,
  partsList: readonly FeatureTitleParts[]
): TitleValidation {
  const problems = new Set<string>();
  for (const parts of partsList) {
    for (const problem of validateTitle(agentTitle, parts).problems) problems.add(problem);
  }
  return { valid: problems.size === 0, problems: [...problems] };
}
