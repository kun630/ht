#!/usr/bin/env node
// Standalone self-check/finalize script for stage2 subagent-mode rendering
// (the subagent launch-mode design).
//
// Deliberately independent of this repository's TypeScript build: a subagent
// rendering a page invokes this with plain `node`, with its cwd inside the
// *target* Android project, not this repo. Zero npm dependencies, Node
// built-ins only. Bundled inside the skill (not the parent TS project's
// scripts/) so it travels with the skill wherever it's installed.
//
// This file re-implements (does not import) the validation rules in
// src/agent-render/validate.ts and the stripLeadingTitle helper in
// src/agent-render/merge.ts. Keep the two in sync by hand when either
// changes.
//
// Usage:
//   node reqgen-selfcheck.mjs check    <outputPath> <expectedPath> <projectRoot>
//   node reqgen-selfcheck.mjs finalize <outputPath> <expectedPath> <projectRoot>
//
// There is one file, `outputPath`, throughout: the subagent's first write is
// its own raw, not-yet-validated judgment; `finalize` reads that same path
// and overwrites it in place with either a validated success (`finalized:
// true`) or a diagnostic validation failure (`finalized: false`) — there is
// no separate draft file and nothing gets copied between two files.
//
// Exit codes:
//   0 - the script itself ran to completion. For `check`, this is true
//       whether or not the draft passed (see the printed report's `ok`
//       field) — a failed check is a normal, expected outcome, not a script
//       error. For `finalize`, 0 means outputPath was overwritten in place;
//       inspect the printed `ok` field to learn whether it passed validation.
//   2 - the script could not run at all (bad arguments, unreadable/unparsable
//       outputPath or expectedPath, missing projectRoot) — this is a data/
//       environment problem the caller must fix before retrying, not a
//       "content failed validation" result.

import { readFile, writeFile, stat } from "node:fs/promises";
import path from "node:path";

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

async function readJson(filePath, label) {
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    fail(`Cannot read ${label} at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(`${label} at ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function requireDirectory(dirPath, label) {
  let info;
  try {
    info = await stat(dirPath);
  } catch (error) {
    fail(`Cannot stat ${label} at ${dirPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!info.isDirectory()) fail(`${label} at ${dirPath} is not a directory`);
}

// ---------------------------------------------------------------------------
// Ported from src/agent-render/validate.ts (verbatim logic, plain JS).
// Keep the two in sync by hand.
// ---------------------------------------------------------------------------

async function checkCitation(citation, resolvedRoot) {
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
    await stat(resolvedFile);
  } catch {
    return { citation, reason: "file-not-found" };
  }
  return undefined;
}

async function validateCitations(citations, projectRoot) {
  const resolvedRoot = path.resolve(projectRoot);
  const invalid = [];
  for (const citation of citations) {
    const problem = await checkCitation(citation, resolvedRoot);
    if (problem !== undefined) invalid.push(problem);
  }
  return { valid: invalid.length === 0, invalid };
}

// Deep equality that handles arrays ([] !== [] in JS).
function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object" && a !== null && b !== null) {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

// expectedRestatedFacts: { default, options, effectIds }
function validateRestatedFacts(restatedFacts, expectedRestatedFacts) {
  const mismatches = [];
  const rf = restatedFacts ?? {};
  const expectedDefault = expectedRestatedFacts.default;
  if (expectedDefault !== undefined && expectedDefault.status === "resolved") {
    if (!deepEqual(rf.default, expectedDefault.value)) mismatches.push("default");
  } else if (
    expectedDefault?.status === "unresolved" &&
    rf.default !== undefined &&
    !deepEqual(rf.default, { status: "unresolved" })
  ) {
    mismatches.push("default");
  }
  const expectedOptions = new Set(expectedRestatedFacts.options ?? []);
  const actualOptions = new Set(rf.options ?? []);
  const optionsMatch = expectedOptions.size === actualOptions.size &&
    [...expectedOptions].every((label) => actualOptions.has(label));
  if (!optionsMatch) mismatches.push("options");
  const expectedEffects = new Set(expectedRestatedFacts.effectIds ?? []);
  const actualEffects = new Set(rf.effectIds ?? []);
  const effectsMatch = expectedEffects.size === actualEffects.size &&
    [...expectedEffects].every((id) => actualEffects.has(id));
  if (!effectsMatch) mismatches.push("effects");
  return { valid: mismatches.length === 0, mismatches };
}

function mergedExpectedRestatedFacts(memberExps) {
  const first = memberExps[0].restatedFacts;
  return {
    ...first,
    effectIds: [...new Set(memberExps.flatMap((exp) =>
      exp.restatedFacts.effectIds ?? []
    ))].sort()
  };
}

function taskSectionForRequirement(taskText, requirementId) {
  if (taskText.length === 0) return "";
  const marker = `requirementId: ${requirementId}`;
  const markerAt = taskText.indexOf(marker);
  if (markerAt < 0) return "";
  const headingAt = taskText.lastIndexOf("\n### 控件:", markerAt);
  const nextHeadingAt = taskText.indexOf("\n### 控件:", markerAt + marker.length);
  return taskText.slice(headingAt < 0 ? 0 : headingAt, nextHeadingAt < 0
    ? taskText.length
    : nextHeadingAt);
}

function hasUnresolvedEffectValueBoundary(taskSection) {
  return /bodyBoundary:\s*omit-unresolved-field\s+effect:[^\s；)\n]+#value/u.test(taskSection) ||
    /\(effect:[^)\n]+#value\)/u.test(taskSection);
}

function feedbackBodyLiterals(body) {
  const result = [];
  const pattern = /'([^'\n]+)'|"([^"\n]+)"|“([^”\n]+)”|‘([^’\n]+)’/gu;
  for (const match of body.matchAll(pattern)) {
    const value = match.slice(1).find((item) => item !== undefined)?.trim();
    const index = match.index ?? 0;
    const prefix = body.slice(Math.max(0, index - 32), index);
    const suffix = body.slice(index + match[0].length, index + match[0].length + 20);
    const labelsFeedback =
      /(?:提示|反馈|消息|文案|内容)(?:内容|文字|文本)?[^，。；;\n]{0,12}(?:为|是|：|:)?\s*$/u
        .test(prefix) ||
      /^\s*(?:的)?(?:短暂)?(?:提示|反馈|消息|文案|内容)/u.test(suffix) ||
      /\b(?:message|feedback|toast)(?:\s+(?:text|content))?\s*(?:is|:)?\s*$/iu
        .test(prefix);
    if (value && labelsFeedback) result.push(value);
  }
  return result;
}

function allowedBodyLiteral(value, entry, expected) {
  if (entry?.title?.includes(value)) return true;
  if (expected.title.areaName.includes(value) || expected.title.featureName.includes(value)) {
    return true;
  }
  const expectedDefault = expected.restatedFacts.default;
  if (
    expectedDefault?.status === "resolved" &&
    String(expectedDefault.value) === value
  ) return true;
  return (expected.restatedFacts.options ?? []).some((option) => String(option) === value);
}

// Only StageM's structured interaction/config sections may authorize concrete
// effect semantics.  The full task also contains prompt examples and source
// navigation hints, so searching all of task.md would let those instructions
// accidentally "confirm" a claim that the ReqModel itself never made.
function confirmedSemanticFacts(taskSection) {
  const facts = [];
  let section = "";
  for (const line of taskSection.split("\n")) {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*$/u);
    if (heading !== null) {
      if (heading[1] === "##") {
        section = heading[2] === "interactions" || heading[2] === "configState"
          ? heading[2]
          : "";
      } else if (!(section === "interactions" && /^interaction\s+\d+$/u.test(heading[2]))) {
        section = "";
      }
      continue;
    }
    if (section === "interactions") {
      const fact = line.match(/^\s*-\s*(?:condition|effect|target):\s*(.+)$/u)?.[1];
      if (fact !== undefined) facts.push(fact);
    } else if (
      section === "configState" &&
      line.trim().length > 0 &&
      !line.includes("无配置状态读写")
    ) {
      facts.push(line.trim());
    }
  }
  return facts.join("\n");
}

function hasConfirmedNetworkSource(taskSection) {
  return /(?:网络|远程|联网|服务端|服务器|云端|在线|实时|真实(?:的)?(?:数据|信息|内容|天气)|\b(?:network|remote|server|online|realtime|real-time|live\s+data|api|https?)\b)/iu
    .test(confirmedSemanticFacts(taskSection));
}

function bodyClaimsNetworkSource(body) {
  return /(?:网络请求|通过网络|从网络|联网|远程|服务端|服务器|云端|在线数据|实时|真实(?:的)?(?:数据|信息|内容|天气)|\b(?:network|remote|server|online|realtime|real-time|live\s+data|api|https?)\b)/iu
    .test(body);
}

function hasConfirmedAnimation(taskSection) {
  return /(?:动画|动效|过渡(?:效果|动画)|\b(?:animation|animated|transition)\b)/iu
    .test(confirmedSemanticFacts(taskSection));
}

function bodyClaimsAnimation(body) {
  return /(?:动画|动效|过渡(?:效果|动画)|\b(?:animation|animated|transition)\b)/iu.test(body);
}

function validateSemanticBody(entry, expected, taskSection) {
  const body = typeof entry?.body === "string" ? entry.body : "";
  const problems = [];
  if (
    expected.restatedFacts.default?.status === "unresolved" &&
    /(?:(?:默认|缺省)(?:值|状态)?|初始(?:值|状态))\s*(?:(?:为|是|设为|使用|采用|选择|：|:)\s*)?(?:开启|关闭|启用|禁用|选中|未选中|显示|隐藏|true|false|["'“‘]|\d)|\b(?:by\s+default|defaults?\s+to|initial(?:ly)?\s+(?:is|uses?))\b/iu
      .test(body)
  ) {
    problems.push("unresolved-default-asserted");
  }
  if (hasUnresolvedEffectValueBoundary(taskSection)) {
    const containsValueAssignment =
      /(?:提示|反馈|消息|文案|内容)[^，。；;\n]{0,20}(?:内容|文字|文本)?\s*(?:为|是|：|:)\s*\S+/u
        .test(body) ||
      /\b(?:message|feedback|toast)\s+(?:text|content)\s+(?:is|:)/iu.test(body);
    const containsUnknownLiteral = feedbackBodyLiterals(body).some((value) =>
      !allowedBodyLiteral(value, entry, expected)
    );
    if (containsValueAssignment || containsUnknownLiteral) {
      problems.push("unresolved-effect-value-asserted");
    }
  }
  if (bodyClaimsNetworkSource(body) && !hasConfirmedNetworkSource(taskSection)) {
    problems.push("unconfirmed-network-source");
  }
  if (bodyClaimsAnimation(body) && !hasConfirmedAnimation(taskSection)) {
    problems.push("unconfirmed-animation");
  }
  return { valid: problems.length === 0, problems };
}

// expectedTitle: { areaName, featureName, areaResolved, featureResolved, areaTranslatable, featureTranslatable, template }
// Only checks that UI-literal names survive and placeholders are replaced.
// Quote consistency is NOT checked here — it's a prompt-level concern.
function validateTitle(agentTitle, expectedTitle) {
  const problems = [];
  problems.push(...presentationProblems(agentTitle));
  // Still-pending: placeholder must be replaced
  if (!expectedTitle.areaResolved && agentTitle.includes("Area 名称待确认")) {
    problems.push("area-segment-still-pending");
  }
  if (!expectedTitle.featureResolved && agentTitle.includes("控件名称待确认")) {
    problems.push("feature-segment-still-pending");
  }
  // Resolved UI-literal name must appear verbatim
  if (
    expectedTitle.areaResolved && !expectedTitle.areaTranslatable &&
    !agentTitle.includes(expectedTitle.areaName)
  ) {
    problems.push("resolved-area-segment-rewritten");
  }
  if (
    expectedTitle.featureResolved && !expectedTitle.featureTranslatable &&
    !agentTitle.includes(expectedTitle.featureName)
  ) {
    problems.push("resolved-feature-segment-rewritten");
  }
  return { valid: problems.length === 0, problems };
}

function presentationProblems(value) {
  const problems = [];
  const sourceLocation = /(?:[A-Za-z]:[\\/]|(?:[\w.-]+[\\/])+[\w.-]+\.(?:swift|kt|kts|java|xml|tsx?|jsx))(?::\d+(?:-\d+)?)?/iu;
  const codeIdentifier = /\b[A-Z][A-Za-z0-9]*(?:Activity|Fragment|Controller|Container|View|Screen|Route|Dialog|Sheet|Composable|App|Entry)\b/u;
  if (sourceLocation.test(value)) problems.push("source-location-leaked");
  if (codeIdentifier.test(value)) problems.push("code-identifier-leaked");
  return problems;
}

function accessPathProblems(draft, expected) {
  if (expected.needsAccessPath !== true) return [];
  const value = typeof draft.accessPath === "string" ? draft.accessPath.trim() : "";
  if (value.length === 0) return ["missing"];
  return presentationProblems(value);
}

// Ported from src/agent-render/merge.ts.
function stripLeadingTitle(body, title) {
  const trimmed = body.replace(/^\s+/, "");
  if (!trimmed.startsWith(title)) return body;
  return trimmed.slice(title.length).replace(/^\s*\n+/, "");
}

// ---------------------------------------------------------------------------
// Per-entry evaluation shared by `check` and `finalize`.
// ---------------------------------------------------------------------------

// Check that body has properly formatted enumeration lines when options is non-empty.
// Format: 4 spaces + "N,选项名：说明" — one line per option, count must match.
// enum-missing is blocking; enum-count-mismatch is a non-blocking warning.
function validateOptionEnumeration(body, options) {
  if (!options || options.length === 0) return { valid: true, problems: [], warnings: [] };
  if (typeof body !== "string") return { valid: false, problems: ["body-missing"], warnings: [] };
  const lines = body.split("\n");
  const enumLines = lines.filter((l) => /^    \d+,/.test(l));
  const problems = [];
  const warnings = [];
  if (enumLines.length === 0) {
    problems.push(
      "enum-missing: options 非空但 body 中没有枚举行。" +
      "正确格式：正文后紧跟枚举行，每行 4 个空格缩进 + 数字序号逗号 + 选项名 + 全角冒号 + 说明。" +
      "例：\n" +
      "    1,米：采用公制单位\n" +
      "    2,英里：采用英制单位"
    );
  } else if (enumLines.length !== options.length) {
    warnings.push(
      `enum-count-mismatch: options 有 ${options.length} 项，枚举行有 ${enumLines.length} 行。` +
      "每项 option 都需要单独一行枚举行（4 空格 + N,选项名：说明），不能漏写或多写。"
    );
  }
  return { valid: problems.length === 0, problems, warnings };
}

async function evaluateEntry(entry, expected, projectRoot, taskSection = "") {
  const citationsResult = await validateCitations(entry?.citations ?? [], projectRoot);
  const restatedResult = validateRestatedFacts(entry?.restatedFacts ?? {}, expected.restatedFacts);
  const titleResult = entry?.title === undefined
    ? { valid: false, problems: ["title-missing"] }
    : validateTitle(entry.title, expected.title);
  const optionEnumResult = validateOptionEnumeration(
    entry?.body, expected.restatedFacts.options
  );
  const semanticBodyResult = validateSemanticBody(entry, expected, taskSection);
  const warnings = [
    ...citationsResult.invalid.map((inv) => ({ source: "citation", ...inv })),
    ...titleResult.problems.map((reason) => ({ source: "title", reason })),
    ...optionEnumResult.problems.map((reason) => ({ source: "optionEnum", reason })),
    ...optionEnumResult.warnings.map((reason) => ({ source: "optionEnum", reason })),
    ...semanticBodyResult.problems.map((reason) => ({ source: "semanticBody", reason }))
  ];
  // StageM owns structured interaction facts. Stage2 may rephrase them but
  // cannot add or change defaults/options during rendering.
  const info = [];
  return {
    citationsResult,
    restatedResult,
    titleResult,
    optionEnumResult,
    semanticBodyResult,
    warnings,
    info
  };
}

function problemsForEntry(requirementId, evaluation) {
  const problems = [];
  for (const inv of evaluation.citationsResult.invalid) {
    problems.push({
      requirementId,
      check: "citation",
      reason: inv.reason,
      file: inv.citation.file,
      startLine: inv.citation.startLine,
      endLine: inv.citation.endLine
    });
  }
  for (const reason of evaluation.titleResult.problems) {
    problems.push({ requirementId, check: "title", reason });
  }
  for (const reason of evaluation.optionEnumResult?.problems ?? []) {
    problems.push({ requirementId, check: "optionEnum", reason });
  }
  for (const field of evaluation.restatedResult.mismatches) {
    problems.push({ requirementId, check: "restatedFacts", field });
  }
  for (const reason of evaluation.semanticBodyResult?.problems ?? []) {
    problems.push({ requirementId, check: "semanticBody", reason });
  }
  return problems;
}

function infoForEntry(requirementId, evaluation) {
  return evaluation.info.map((item) => ({
    requirementId,
    check: item.source,
    field: item.field
  }));
}

// Keep validation output compact in the same way as Dump: a problem carries
// only its varying facts and points at one shared suggestion.  The suggestion
// text is intentionally keyed by the validation rule, not by a particular
// requirement, so repeated failures do not repeat the same remediation.
const SUGGESTIONS = {
  "citation:outside-project-root":
    "将引用文件改为项目根目录内的源码文件，并使用相对于项目根目录的路径；不要通过 ..、绝对路径或符号链接把证据指向项目外。保留能够直接证明该需求行为的最小 startLine/endLine 范围。",
  "citation:file-not-found":
    "检查引用的 file 是否是项目根目录内真实存在的源码文件，修正文件名、相对路径和大小写；再把 startLine/endLine 调整到文件当前有效且能证明该行为的最小范围。",
  "restatedFacts:default":
    "根据 expected 中的 default 原样重述默认事实：resolved 时填写完全相同的 value，unresolved 时保留 unresolved 状态；不要改写事实内容或用推测值替代未知值。",
  "restatedFacts:options":
    "按 expected 中的 options 原样重述，不得遗漏、增加或改名；Stage2 不能从源码补充 StageM 未确认的可选值。",
  "restatedFacts:effects":
    "逐项检查 task 的 ## interactions：正文必须覆盖每个 kind 不是 unknown 的 effect 及其已确认条件分支，并把这些 effect id 原样、完整写入 restatedFacts.effectIds；不得只复制 id 而省略正文中的对应结果，也不得加入 unknown effect。",
  "title:area-segment-still-pending":
    "标题中的页面名称仍是待确认占位符；请回到 expected.title 的页面分段，根据源码或 UI 文案填入实际名称。若名称确实不可解析，只保留约定的直译名称，不要留下占位文字。",
  "title:feature-segment-still-pending":
    "标题中的控件名称仍是待确认占位符；请根据 expected.title 的控件分段和源码证据填入稳定、可识别的名称。不要留下占位文字，也不要把动作描述误当成控件名称。",
  "title:resolved-area-segment-rewritten":
    "expected 已确认页面名称且该名称不可翻译；请在标题中逐字保留 expected.title.areaName，只调整其他可翻译分段，不要改写、缩写或替换该 UI 名称。",
  "title:resolved-feature-segment-rewritten":
    "expected 已确认控件名称且该名称不可翻译；请在标题中逐字保留 expected.title.featureName，只调整其他可翻译分段，不要改写、缩写或替换该 UI 名称。",
  "title:title-missing":
    "补充一个非空标题，并按“页面名称 - 控件名称 - 页面或控件”的路径格式组织分段；保留 expected 要求的不可翻译 UI 名称，避免加入正文或实现细节。",
  "optionEnum:body-missing":
    "补充正文，并在正文之后为 expected.options 的每个选项各写一行枚举；每行使用 4 个空格缩进、数字序号逗号、选项名、全角冒号和简短说明。",
  "optionEnum:enum-missing":
    "在正文之后补齐 expected.options 对应的枚举行，每个选项一行，格式固定为“    N,选项名：说明”；N 从 1 开始且每项只出现一次。",
  "optionEnum:enum-count-mismatch":
    "让枚举行数量与 expected.options 完全一致：每个 option 都单独占一行，删除多余行并补上遗漏项；统一使用 4 个空格缩进和“ N,选项名：说明”的结构。",
  "semanticBody:unresolved-default-asserted":
    "expected.default 是 unresolved；从 body 删除所有默认值或初始值断言，restatedFacts.default 省略或保持 {status:\"unresolved\"}。源码只能核实名称和引用，不能补全 StageM 未确认的默认值。",
  "semanticBody:unresolved-effect-value-asserted":
    "task 将 effect#value 标为 omit-unresolved-field；body 只能描述已确认的效果类型，不得声明具体提示文案、反馈内容或其他值，也不得从源码或资源字符串补全该值。",
  "semanticBody:unconfirmed-network-source":
    "从 body 删除网络请求、远程、服务端、实时或真实数据等来源断言；只有当前控件的 ## interactions 或 ## configState 明确确认相应来源时才能复述，通用 business-action 和源码中的下游调用不能补全该语义。",
  "semanticBody:unconfirmed-animation":
    "从 body 删除页面切换动画、过渡动效或其他呈现方式；只有当前控件的 ## interactions 或 ## configState 明确确认该效果时才能复述，不能根据源码调用方式或组件类型推断。",
  "agent-added-feature:agent-added-feature-title-missing":
    "为新增 Control 补充非空、面向用户的完整 REQ 标题。",
  "agent-added-feature:agent-added-feature-body-missing":
    "为新增 Control 补充源码证据直接支持的交互正文。",
  "agent-added-feature:agent-added-feature-citations-missing":
    "为新增 Control 补充至少一个项目内真实源码引用。",
  "agent-added-feature:agent-added-feature-citations-invalid":
    "修正新增 Control 的源码引用，使文件、行号和 snippet 与项目源码一致。",
  "presence:has-feature-marker-not-supported":
    "删除 hasFeature 字段；没有已确认交互的 Area 使用空 features 数组，Stage2 不再通过标记表达源码发现结果。",
  "presence:unexpected-requirement-id":
    "删除 expected.features 未列出的 requirementId；Stage2 输出必须与 StageM 提供的 Feature 集合严格对应。",
  "presence:feature-missing-in-draft":
    "为 expected 中缺失的功能补充一条输出，使用完全一致的 requirementId，并填写该功能要求的标题、正文、事实重述和源码引用。",
  "presence:unreconciled-requirement-id":
    "该 requirementId 必须在 features 中保留/合并，或在 excludedFeatures 中附理由和真实 citation 明确排除。",
  "presence:requirement-id-retained-and-excluded":
    "同一个 requirementId 不能同时保留和排除；根据源码只选择一种 disposition。",
  "presence:excluded-requirement-id-collision":
    "同一个 requirementId 只能在 excludedFeatures 中出现一次。",
  "presence:unexpected-excluded-requirement-id":
    "excludedFeatures 只能引用 expected 中列出的 requirementId。",
  "excluded-feature:excluded-feature-rationale-missing":
    "为排除决定补充非空理由，说明源码为何证明该候选不存在、不构成交互或仅属静态呈现。",
  "excluded-feature:excluded-feature-citations-missing":
    "为排除决定补充至少一个项目内真实源码引用。",
  "excluded-feature:excluded-feature-citations-invalid":
    "修正排除决定的源码引用，使文件、行号和 snippet 与项目源码一致。",
  "presence:feature-id-collision-in-draft":
    "确保每个 requirementId 只由一条输出覆盖；若合并多个功能，使用一条明确的 mergedRequirementIds，并避免其他条目重复覆盖同一 ID。",
  "presence:feature-index-mismatch-in-draft":
    "将 controlIndex 修正为 expected.features 中该 requirementId 的 1-based 顺序；不要用源码遍历顺序替代 expected 的功能顺序。"
};

function suggestionKey(problem) {
  if (problem.check === "citation") return `citation:${problem.reason}`;
  if (problem.check === "restatedFacts") return `restatedFacts:${problem.field}`;
  if (problem.check === "title") return `title:${problem.reason}`;
  if (problem.check === "optionEnum") {
    const reason = String(problem.reason).split(":", 1)[0];
    return `optionEnum:${reason}`;
  }
  if (problem.check === "agent-added-feature") return `agent-added-feature:${problem.reason}`;
  if (problem.check === "excluded-feature") return `excluded-feature:${problem.reason}`;
  if (problem.check === "semanticBody") return `semanticBody:${problem.reason}`;
  if (problem.check === "presence") return `presence:${problem.reason}`;
  return `${problem.check ?? "unknown"}:${problem.reason ?? problem.field ?? "unknown"}`;
}

function explainReport(problems, infoItems = []) {
  const suggestions = {};
  const decoratedProblems = problems.map((problem) => {
    const key = suggestionKey(problem);
    suggestions[key] ??= SUGGESTIONS[key] ??
      "根据该问题的 check 和 reason/field 修正对应字段，并保持与 expected、项目源码及统一输出格式一致。";
    return { ...problem, suggestion: key };
  });
  const decoratedInfo = infoItems.map((item) => {
    const key = suggestionKey(item);
    suggestions[key] ??= SUGGESTIONS[key] ??
      "该字段与 expected 不一致，但属于信息提示，不阻断 finalize；如需修正，请保持与 expected、项目源码及统一输出格式一致。";
    return { ...item, suggestion: key };
  });
  return {
    problems: decoratedProblems,
    info: decoratedInfo,
    suggestions,
    format: {
      problem: "每条问题只保留逐条变化的 {requirementId, check, reason|field, file, startLine, endLine}；",
      info: "每条信息提示只保留逐条变化的 {requirementId, check, field}；",
      suggestion: "problem/info.suggestion 是 suggestions 中的规则键，同一规则的详细说明只定义一次；",
      explanation: "先按 check/reason/field 定位校验规则，再用 suggestion 对应的通用建议修复；原始问题事实不重复展开。"
    }
  };
}

function finalizeEntryFields(entry, expected, evaluation, stripTitleOverride) {
  const stripTitle = stripTitleOverride ?? expected.title.template;
  return {
    status: "ok",
    title: entry?.title,
    titleValid: evaluation.titleResult.valid,
    body: entry?.body === undefined
      ? undefined
      : stripLeadingTitle(entry.body, stripTitle),
    restatedFacts: entry?.restatedFacts,
    citations: entry?.citations,
    confidence: entry?.confidence,
    citationsValid: evaluation.citationsResult.valid,
    invalidCitations: evaluation.citationsResult.invalid,
    restatedFactsValid: evaluation.restatedResult.valid,
    restatedFactsMismatches: evaluation.restatedResult.mismatches,
    optionEnumValid: evaluation.optionEnumResult.valid,
    optionEnumProblems: evaluation.optionEnumResult.problems,
    warnings: evaluation.warnings,
    info: evaluation.info
  };
}

// ---------------------------------------------------------------------------
// Area-mode grouping: mirrors validateAreaOutput in orchestrate.ts — group by
// every requirementId an entry covers (not a plain Map) so a repeated id is
// reported as a collision instead of silently overwritten. An entry covers
// just its own `requirementId` normally, or every id listed in
// `mergedRequirementIds` (including its own) when the subagent merged
// several Controls into one req item (see prompt.ts's "合并规则").
// ---------------------------------------------------------------------------

function coveredRequirementIds(entry) {
  return Array.isArray(entry.mergedRequirementIds) && entry.mergedRequirementIds.length > 0
    ? entry.mergedRequirementIds
    : [entry.requirementId ?? ""];
}

function groupByRequirementId(entries) {
  const byRequirementId = new Map();
  for (const entry of entries ?? []) {
    for (const key of coveredRequirementIds(entry)) {
      const group = byRequirementId.get(key);
      if (group === undefined) byRequirementId.set(key, [entry]);
      else group.push(entry);
    }
  }
  return byRequirementId;
}

function isAgentAddedFeature(entry) {
  return entry?.kind === "agent-added";
}

async function evaluateAgentAddedFeature(entry, projectRoot) {
  const citations = entry?.citations ?? [];
  const citationsResult = await validateCitations(citations, projectRoot);
  const title = typeof entry?.title === "string" ? entry.title.trim() : "";
  const body = typeof entry?.body === "string" ? entry.body.trim() : "";
  const titleProblems = title.length === 0 ? [] : presentationProblems(title);
  const reason = title.length === 0
    ? "agent-added-feature-title-missing"
    : titleProblems.length > 0
      ? `agent-added-feature-${titleProblems[0]}`
      : body.length === 0
        ? "agent-added-feature-body-missing"
        : citations.length === 0
          ? "agent-added-feature-citations-missing"
          : citationsResult.valid ? undefined : "agent-added-feature-citations-invalid";
  return { entry, citationsResult, reason };
}

function agentAddedProblems(evaluation) {
  return evaluation.reason === undefined
    ? []
    : [{ check: "agent-added-feature", reason: evaluation.reason }];
}

function finalizeAgentAddedFeature(evaluation) {
  const { entry, citationsResult, reason } = evaluation;
  return {
    status: reason === undefined ? "ok" : "error",
    ...(reason === undefined ? {} : { error: reason }),
    ...(entry?.title === undefined ? {} : { title: entry.title }),
    ...(entry?.body === undefined ? {} : { body: entry.body }),
    ...(entry?.citations === undefined ? {} : { citations: entry.citations }),
    ...(entry?.confidence === undefined ? {} : { confidence: entry.confidence }),
    citationsValid: citationsResult.valid,
    ...(citationsResult.invalid.length === 0
      ? {}
      : { invalidCitations: citationsResult.invalid })
  };
}

async function evaluateExcludedFeature(entry, exp, projectRoot) {
  const rationale = typeof entry?.rationale === "string" ? entry.rationale.trim() : "";
  const citations = entry?.citations ?? [];
  const citationsResult = await validateCitations(citations, projectRoot);
  const reason = rationale.length === 0
    ? "excluded-feature-rationale-missing"
    : citations.length === 0
      ? "excluded-feature-citations-missing"
      : citationsResult.valid ? undefined : "excluded-feature-citations-invalid";
  return { entry, exp, rationale, citations, citationsResult, reason };
}

function excludedFeatureProblems(evaluation) {
  return evaluation.reason === undefined
    ? []
    : [{
        requirementId: evaluation.exp.requirementId,
        check: "excluded-feature",
        reason: evaluation.reason
      }];
}

function finalizeExcludedFeature(evaluation) {
  return {
    featureId: evaluation.exp.featureId,
    rationale: evaluation.rationale,
    citations: evaluation.citations,
    citationsValid: evaluation.citationsResult.valid,
    ...(evaluation.citationsResult.invalid.length === 0
      ? {}
      : { invalidCitations: evaluation.citationsResult.invalid })
  };
}

// Mirrors validateTitleForMembers in validate.ts: the one shared title of a
// merged req item must satisfy every covered member's own name-inclusion
// requirement. Degenerates to validateTitle's result for a single-member list.
function validateTitleForMembers(agentTitle, expectedTitleList) {
  const problems = new Set();
  for (const expectedTitle of expectedTitleList) {
    for (const problem of validateTitle(agentTitle, expectedTitle).problems) problems.add(problem);
  }
  return { valid: problems.size === 0, problems: [...problems] };
}

// Mirrors validateFeatureOutput's merged branch in orchestrate.ts:
// Defaults/options are checked against `memberExps[0]`; Effect coverage is
// the union of every member. Title is checked against every member's parts, and the
// leading-title-line strip target is the entry's own title (there is no
// single per-member template that represents the whole group).
async function evaluateMergedEntry(entry, memberExps, projectRoot, taskSections = []) {
  const citationsResult = await validateCitations(entry?.citations ?? [], projectRoot);
  const restatedResult = validateRestatedFacts(
    entry?.restatedFacts ?? {},
    mergedExpectedRestatedFacts(memberExps)
  );
  const titleResult = entry?.title === undefined
    ? { valid: false, problems: ["title-missing"] }
    : validateTitleForMembers(entry.title, memberExps.map((exp) => exp.title));
  const optionEnumResult = validateOptionEnumeration(
    entry?.body, memberExps[0].restatedFacts.options
  );
  const semanticProblems = new Set(memberExps.flatMap((expected, index) =>
    validateSemanticBody(entry, expected, taskSections[index] ?? "").problems
  ));
  const semanticBodyResult = {
    valid: semanticProblems.size === 0,
    problems: [...semanticProblems]
  };
  const warnings = [
    ...citationsResult.invalid.map((inv) => ({ source: "citation", ...inv })),
    ...titleResult.problems.map((reason) => ({ source: "title", reason })),
    ...optionEnumResult.problems.map((reason) => ({ source: "optionEnum", reason })),
    ...optionEnumResult.warnings.map((reason) => ({ source: "optionEnum", reason })),
    ...semanticBodyResult.problems.map((reason) => ({ source: "semanticBody", reason }))
  ];
  const info = [];
  return {
    citationsResult,
    restatedResult,
    titleResult,
    optionEnumResult,
    semanticBodyResult,
    warnings,
    info
  };
}

async function evaluateArea(draft, expected, projectRoot, taskText = "") {
  const rawFeatures = draft.features ?? [];
  const expByRequirementId = new Map(expected.features.map((exp) => [exp.requirementId, exp]));
  const expectedRequirementIds = new Set(expByRequirementId.keys());
  const problems = [];
  const infos = [];
  for (const reason of accessPathProblems(draft, expected)) {
    problems.push({ check: "accessPath", reason });
  }
  if (draft.hasFeature !== undefined) {
    problems.push({ check: "presence", reason: "has-feature-marker-not-supported" });
  }
  const addedFeatures = await Promise.all(
    rawFeatures.filter(isAgentAddedFeature)
      .map((entry) => evaluateAgentAddedFeature(entry, projectRoot))
  );
  for (const added of addedFeatures) problems.push(...agentAddedProblems(added));
  const declaredFeatures = rawFeatures.filter((entry) => !isAgentAddedFeature(entry));
  const byRequirementId = groupByRequirementId(declaredFeatures);
  for (const requirementId of byRequirementId.keys()) {
    if (!expectedRequirementIds.has(requirementId)) {
      problems.push({
        requirementId,
        check: "presence",
        reason: "unexpected-requirement-id"
      });
    }
  }
  const exclusionsByRequirementId = groupByRequirementId(
    (draft.excludedFeatures ?? []).map((entry) => ({ ...entry, mergedRequirementIds: undefined }))
  );
  for (const requirementId of exclusionsByRequirementId.keys()) {
    if (!expectedRequirementIds.has(requirementId)) {
      problems.push({
        requirementId,
        check: "presence",
        reason: "unexpected-excluded-requirement-id"
      });
    }
  }
  const perFeature = [];
  const excludedFeatures = [];
  // A merge group's single entry is validated once and the evaluation
  // shared by every member it covers, instead of re-running citation/title
  // checks once per member.
  const evaluatedEntries = new Map();
  expected.features.forEach((exp, index) => {
    const group = byRequirementId.get(exp.requirementId);
    const exclusionGroup = exclusionsByRequirementId.get(exp.requirementId);
    if (group !== undefined && exclusionGroup !== undefined) {
      problems.push({
        requirementId: exp.requirementId,
        check: "presence",
        reason: "requirement-id-retained-and-excluded"
      });
      return;
    }
    if (group === undefined && exclusionGroup === undefined) {
      problems.push({
        requirementId: exp.requirementId,
        check: "presence",
        reason: "unreconciled-requirement-id"
      });
      return;
    }
    if (exclusionGroup !== undefined) {
      if (exclusionGroup.length > 1) {
        problems.push({
          requirementId: exp.requirementId,
          check: "presence",
          reason: "excluded-requirement-id-collision"
        });
        return;
      }
      excludedFeatures.push({ exp, entry: exclusionGroup[0] });
      return;
    }
    if (group === undefined) return;
    if (group.length > 1) {
      problems.push({ requirementId: exp.requirementId, check: "presence", reason: "feature-id-collision-in-draft" });
      perFeature.push({ exp, error: "feature-id-collision-in-agent-output" });
      return;
    }
    const entry = group[0];
    const coveredIds = coveredRequirementIds(entry);
    const merged = coveredIds.length > 1;
    // Only checked for a non-merged entry — see validateAreaOutput in
    // orchestrate.ts for why this cross-check is skipped for a merged entry.
    if (!merged && entry.controlIndex !== undefined && entry.controlIndex !== index + 1) {
      problems.push({ requirementId: exp.requirementId, check: "presence", reason: "feature-index-mismatch-in-draft" });
      perFeature.push({ exp, error: "feature-index-mismatch-in-agent-output" });
      return;
    }
    perFeature.push({ exp, entry, merged, coveredIds });
  });
  for (const item of perFeature) {
    if (item.error !== undefined) continue;
    let evaluation = evaluatedEntries.get(item.entry);
    if (evaluation === undefined) {
      if (item.merged) {
        const memberExps = item.coveredIds
          .map((id) => expByRequirementId.get(id))
          .filter((exp) => exp !== undefined);
        evaluation = await evaluateMergedEntry(
          item.entry,
          memberExps.length > 0 ? memberExps : [item.exp],
          projectRoot,
          item.coveredIds.map((id) => taskSectionForRequirement(taskText, id))
        );
      } else {
        evaluation = await evaluateEntry(
          item.entry,
          item.exp,
          projectRoot,
          taskSectionForRequirement(taskText, item.exp.requirementId)
        );
      }
      evaluatedEntries.set(item.entry, evaluation);
    }
    item.evaluation = evaluation;
    problems.push(...problemsForEntry(item.exp.requirementId, evaluation));
    infos.push(...infoForEntry(item.exp.requirementId, evaluation));
  }
  for (const item of excludedFeatures) {
    item.evaluation = await evaluateExcludedFeature(item.entry, item.exp, projectRoot);
    problems.push(...excludedFeatureProblems(item.evaluation));
  }
  return { perFeature, addedFeatures, excludedFeatures, problems, infos };
}

function finalizeAreaFields(draft, expected, evaluated) {
  const featuresObj = {};
  const expByRequirementId = new Map(expected.features.map((exp) => [exp.requirementId, exp]));
  for (const item of evaluated.perFeature) {
    if (item.error !== undefined) {
      featuresObj[item.exp.featureId] = {
        status: "error",
        error: item.error,
        citationsValid: false,
        restatedFactsValid: false
      };
      continue;
    }
    if (item.merged) {
      // The merged entry's own title (not any single member's template) is
      // the correct leading-title-line strip target — see evaluateMergedEntry.
      const fields = finalizeEntryFields(item.entry, item.exp, item.evaluation, item.entry?.title);
      const mergedFeatureIds = item.coveredIds
        .map((id) => expByRequirementId.get(id)?.featureId)
        .filter((id) => id !== undefined);
      featuresObj[item.exp.featureId] = { ...fields, mergedFeatureIds };
    } else {
      featuresObj[item.exp.featureId] = finalizeEntryFields(item.entry, item.exp, item.evaluation);
    }
  }
  const addedFeatures = evaluated.addedFeatures.map(finalizeAgentAddedFeature);
  const excludedFeatures = evaluated.excludedFeatures.map((item) =>
    finalizeExcludedFeature(item.evaluation)
  );
  return {
    status: "ok",
    areaId: expected.areaId,
    ...(draft.areaDescription === undefined ? {} : { areaDescription: draft.areaDescription }),
    ...(draft.accessPath === undefined ? {} : { accessPath: draft.accessPath }),
    ...(expected.needsAccessPath === true ? { accessPathValid: true } : {}),
    ...(draft.reachable === undefined ? {} : { reachable: draft.reachable }),
    features: featuresObj,
    ...(addedFeatures.length === 0 ? {} : { addedFeatures }),
    ...(excludedFeatures.length === 0 ? {} : { excludedFeatures }),
    attempt: 1
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function loadInputs(path_, expectedPath, projectRoot) {
  const draft = await readJson(path_, "outputPath");
  const expected = await readJson(expectedPath, "expectedPath");
  let taskText = "";
  try {
    taskText = await readFile(path.join(path.dirname(expectedPath), "task.md"), "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      fail(`Cannot read task.md next to expectedPath ${expectedPath}: ${error instanceof Error
        ? error.message
        : String(error)}`);
    }
  }
  await requireDirectory(path.resolve(projectRoot), "projectRoot");
  if (expected.kind !== "feature" && expected.kind !== "area") {
    fail(`expectedPath at ${expectedPath} has unknown "kind": ${String(expected.kind)}`);
  }
  return { draft, expected, taskText };
}

async function runCheck(path_, expectedPath, projectRoot) {
  const { draft, expected, taskText } = await loadInputs(path_, expectedPath, projectRoot);
  let problems;
  let infoItems = [];
  if (expected.kind === "feature") {
    const evaluation = await evaluateEntry(draft, expected, projectRoot, taskText);
    problems = problemsForEntry(expected.requirementId, evaluation);
    infoItems = infoForEntry(expected.requirementId, evaluation);
  } else {
    const evaluated = await evaluateArea(draft, expected, projectRoot, taskText);
    problems = evaluated.problems;
    infoItems = evaluated.infos;
  }
  const report = explainReport(problems, infoItems);
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, ...report }, null, 2)}\n`);
}

// In-place: reads `path_` (the subagent's raw, not-yet-validated write) and
// overwrites that same path with the finalized result — no separate
// draft/output pair, nothing to copy between two files. `finalized: true`
// is the marker that distinguishes "actually went through finalize" from a
// raw draft that merely happens to have status "ok" (its own self-report,
// not a validation verdict). It is written only when validation has no
// problems, so callers (isUnitDone, snapshot.ts) must check it together with
// status instead of trusting a raw draft.
async function runFinalize(path_, expectedPath, projectRoot) {
  const { draft, expected, taskText } = await loadInputs(path_, expectedPath, projectRoot);
  let result;
  let problems;
  let infoItems = [];
  if (expected.kind === "feature") {
    const evaluation = await evaluateEntry(draft, expected, projectRoot, taskText);
    problems = problemsForEntry(expected.requirementId, evaluation);
    infoItems = infoForEntry(expected.requirementId, evaluation);
    result = {
      ...draft,
      ...finalizeEntryFields(draft, expected, evaluation),
      attempt: 1
    };
  } else {
    const evaluated = await evaluateArea(draft, expected, projectRoot, taskText);
    problems = evaluated.problems;
    infoItems = evaluated.infos;
    result = { ...finalizeAreaFields(draft, expected, evaluated) };
  }
  const ok = problems.length === 0;
  const report = explainReport(problems, infoItems);
  result = {
    ...result,
    status: "ok",
    info: report.info,
    ...(ok ? {} : report),
    finalized: ok
  };
  await writeFile(path_, JSON.stringify(result, null, 2), "utf8");
  process.stdout.write(`${JSON.stringify({ ok, outputPath: path_, info: report.info, ...(ok ? {} : report) }, null, 2)}\n`);
}

async function main() {
  const [, , mode, ...rest] = process.argv;
  if (mode === "check" && rest.length === 3) {
    await runCheck(rest[0], rest[1], rest[2]);
    return;
  }
  if (mode === "finalize" && rest.length === 3) {
    await runFinalize(rest[0], rest[1], rest[2]);
    return;
  }
  fail(
    "Usage:\n" +
    "  node reqgen-selfcheck.mjs check    <outputPath> <expectedPath> <projectRoot>\n" +
    "  node reqgen-selfcheck.mjs finalize <outputPath> <expectedPath> <projectRoot>"
  );
}

await main();
