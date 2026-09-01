import type {
  GapAuditCandidate,
  ReqArea,
  ReqFeature,
  ReqInteraction,
  ReqModelArtifact,
  UnresolvedItem
} from "../contracts/index.ts";
import type { GapAuditLinks } from "./gap-audit-link.ts";
import { computeShortIds } from "./short-id.ts";
import type { AreaRenderItem, RenderItem } from "./types.ts";
import {
  nameTraceBlockFor,
  renderNameTraceSection,
  resolveDisplayName,
  type NameResolution,
  type NameTraceLookup
} from "./name-trace.ts";
import { getSection, renderSection } from "./prompt-loader.ts";

// ROLE/LAW/STYLE/OUTPUT/BOUNDARIES are a verbatim migration of the old
// ai-render.mjs prompt (Chinese law text included); only the interpolated
// fields were rewired to the new req-model, and `title` changed from an
// echoed field into an Agent-produced field (SPEC-0001 decision 2/3).

const ROLE = getSection("ROLE");

function renderLaw(analysisMode: string): string {
  return [
    getSection("FACT_SCOPE"),
    getSection("REQUIREMENT_WRITING"),
    getSection("OPTIONS"),
    getSection("CITATIONS"),
    renderSection("ANALYSIS_BOUNDARY", { analysisMode })
  ].join("\n\n");
}

const STYLE = getSection("DOCUMENT_LAYOUT");

function renderOutput(requirementId: string): string {
  return renderSection("OUTPUT", { requirementId });
}

const BOUNDARIES = getSection("BOUNDARIES");

export interface FeatureTitleParts {
  readonly areaName: string;
  readonly featureName: string;
  readonly areaResolved: boolean;
  readonly featureResolved: boolean;
  /** Resolved from a code identifier rather than real UI text — the Agent
   * may translate this segment instead of preserving it verbatim. */
  readonly areaTranslatable: boolean;
  readonly featureTranslatable: boolean;
  readonly title: string;
}

function oneLine(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

export function featureTitleParts(
  item: RenderItem,
  nameTrace?: NameTraceLookup
): FeatureTitleParts {
  const area = resolveDisplayName(
    item.area.displayName, "Area 名称待确认", "area", item.area.areaRef, nameTrace
  );
  const feature = resolveDisplayName(
    item.feature.displayName, "控件名称待确认", "control", item.feature.controlRef, nameTrace
  );
  return {
    areaName: area.name,
    featureName: feature.name,
    areaResolved: area.resolved,
    featureResolved: feature.resolved,
    areaTranslatable: area.translatable,
    featureTranslatable: feature.translatable,
    title: `${area.name}页面 - ${feature.name}`
  };
}

function renderProjectSection(ctx: PromptContext): string {
  return [
    "## project",
    `root: ${ctx.projectRoot}`,
    `module: ${ctx.module} / variant: ${ctx.variant}`,
    `analysisMode: ${ctx.analysisMode}`
  ].join("\n");
}

function pathActionLabel(action: string): string {
  const knownLabels: Readonly<Record<string, string>> = {
    click: "点击",
    "long-click": "长按",
    toggle: "切换",
    select: "选择",
    input: "输入",
    back: "返回"
  };
  return knownLabels[action] ?? `执行 ${oneLine(action)}`;
}

function renderPagesSection(area: ReqArea): string {
  const path = area.canonicalPath;
  if (path.status !== "resolved" || path.segments.length === 0) {
    return "## pages\n（访问路径未解析）";
  }
  const steps = path.segments.flatMap((segment, index) => {
    if (segment.action === undefined && segment.targetAreaName === undefined) return [];
    const action = segment.action === undefined
      ? undefined
      : pathActionLabel(segment.action);
    const control = segment.controlName === undefined
      ? undefined
      : `“${oneLine(segment.controlName)}”`;
    const operation = action === undefined
      ? undefined
      : control === undefined ? action : `${action}${control}`;
    const target = segment.targetAreaName === undefined
      ? undefined
      : oneLine(segment.targetAreaName);
    return [`- 第 ${index + 1} 步：${[operation, target].filter(
      (part): part is string => part !== undefined
    ).join(" -> ")}`];
  });
  return [
    "## pages",
    "已确认导航草图（按此顺序生成一条访问路径，不要遗漏或重排关系）：",
    `- 起点区域：${oneLine(path.segments[0].areaName)}`,
    ...steps
  ].join("\n");
}

function renderControlSection(feature: ReqFeature): string {
  const enabled = feature.enabled === undefined
    ? "（未提供）"
    : feature.enabled.status === "resolved"
      ? JSON.stringify(feature.enabled.value)
      : `（未解析：${feature.enabled.unresolvedRef}）`;
  const defaultValue = feature.defaultValue?.status === "resolved"
    ? JSON.stringify(feature.defaultValue.value)
    : "（未解析；body 必须省略默认值，restatedFacts.default 保持 {\"status\":\"unresolved\"}）";
  const triggers = feature.interactions && feature.interactions.length > 0
    ? feature.interactions.map((interaction) => interaction.trigger)
    : [feature.trigger];
  return [
    "## control",
    `triggers: ${JSON.stringify(triggers)}`,
    `enabled: ${enabled}`,
    `default: ${defaultValue}`,
    `options: ${JSON.stringify(feature.options.map((o) => o.value))}`,
    ...(feature.areaScope === undefined
      ? []
      : [
          `areaScope: ${JSON.stringify(feature.areaScope)} ` +
          "（仅 relation 的精确 key/证据证明 supportingAreaRefs 属于本交互；" +
          "将其作为当前 Feature 的后续界面核对，不另建重复需求）"
        ]),
    `supportRefs: ${feature.supportRefs.join(", ")}`
  ].join("\n");
}

function normalizedInteractions(feature: ReqFeature): readonly ReqInteraction[] {
  if (feature.interactions !== undefined && feature.interactions.length > 0) {
    return feature.interactions;
  }
  return [{
    id: `${feature.id}:legacy-interaction`,
    actionRef: feature.id,
    trigger: feature.trigger,
    conditions: feature.conditions,
    effects: feature.effects,
    ...(feature.target === undefined ? {} : { target: feature.target }),
    unresolvedRefs: feature.unresolvedRefs,
    supportRefs: feature.supportRefs
  }];
}

function renderInteractionsSection(feature: ReqFeature): string {
  const lines = ["## interactions"];
  for (const [index, interaction] of normalizedInteractions(feature).entries()) {
    lines.push(`### interaction ${index + 1}`);
    lines.push(`- actionRef: ${interaction.actionRef}`);
    lines.push(`- trigger: ${interaction.trigger}`);
    for (const condition of interaction.conditions) {
      lines.push(`- condition: ${condition.text} (${condition.supportRefs.join(", ")})`);
    }
    for (const effect of interaction.effects) {
      lines.push(`- effect: ${JSON.stringify({
        id: effect.id,
        ...(effect.kind === undefined ? {} : { kind: effect.kind }),
        text: effect.text,
        ...(effect.stateKey === undefined ? {} : { stateKey: effect.stateKey }),
        ...(effect.value === undefined ? {} : { value: effect.value }),
        ...(effect.conditionAlternatives === undefined
          ? {}
          : { conditionAlternatives: effect.conditionAlternatives }),
        supportRefs: effect.supportRefs
      })}`);
    }
    if (interaction.target !== undefined) {
      lines.push(`- target: ${JSON.stringify(interaction.target)}`);
    }
    if (interaction.unresolvedRefs.length > 0) {
      lines.push(`- unresolvedRefs: ${interaction.unresolvedRefs.join(", ")}`);
    }
    if (interaction.supportRefs.length > 0) {
      lines.push(`- supportRefs: ${interaction.supportRefs.join(", ")}`);
    }
  }
  return lines.join("\n");
}

function renderConfigStateSection(feature: ReqFeature): string {
  const stateful = normalizedInteractions(feature)
    .flatMap((interaction) => interaction.effects)
    .filter((effect) => effect.stateKey !== undefined);
  if (stateful.length === 0) return "## configState\n（无配置状态读写）";
  return [
    "## configState",
    ...stateful.map((effect) => {
      const key = effect.stateKey?.status === "resolved"
        ? effect.stateKey.value
        : "（未解析）";
      const value = effect.value?.status === "resolved"
        ? JSON.stringify(effect.value.value)
        : effect.value === undefined ? "（未提供）" : "（未解析）";
      return `key: ${key}\n  - value: ${value}\n  - ${effect.text} (${effect.supportRefs.join(", ")})`;
    })
  ].join("\n");
}

interface GapAuditCandidateAt {
  readonly candidate: GapAuditCandidate;
  readonly evidence: NonNullable<GapAuditCandidate["evidence"]>;
}

function gapAuditCandidateLine(entry: GapAuditCandidateAt): string {
  const { startLine, endLine } = entry.evidence.range;
  const lineLabel = endLine > startLine ? `${startLine}-${endLine}` : `${startLine}`;
  // Keep the Stage2 side channel intentionally terse: status + stable locator
  // only. In particular, do not render reason, rawRecordRef, expectedFactKinds,
  // snippets, or any interaction/control/effect payload from the audit record.
  return `- [${entry.candidate.status}] ${entry.candidate.semanticKey} { ${entry.candidate.category} }: ${lineLabel}`;
}

/** Groups by evidence.path (candidates without evidence are dropped — see
 * PRD-0007 FR-2, they cannot occur for the unresolved/limited statuses this
 * link considers, but the type keeps `evidence` optional). Returns [] when
 * there is nothing to add, so callers stay byte-identical to the pre-PRD-0007
 * output when a Feature/Area has no linked gap-audit candidates. */
function renderGapAuditCandidatesBlock(
  candidates: readonly GapAuditCandidate[]
): readonly string[] {
  const withEvidence: GapAuditCandidateAt[] = candidates.flatMap((candidate) =>
    candidate.evidence === undefined ? [] : [{ candidate, evidence: candidate.evidence }]
  );
  if (withEvidence.length === 0) return [];
  const byPath = new Map<string, GapAuditCandidateAt[]>();
  for (const entry of withEvidence) {
    const group = byPath.get(entry.evidence.path) ?? [];
    group.push(entry);
    byPath.set(entry.evidence.path, group);
  }
  const lines: string[] = ["关联的语义缺口(gap-audit)："];
  for (const path of [...byPath.keys()].sort((left, right) => left.localeCompare(right, "en"))) {
    const group = (byPath.get(path) as GapAuditCandidateAt[]).slice()
      .sort((left, right) => left.evidence.range.startLine - right.evidence.range.startLine);
    lines.push(path, ...group.map(gapAuditCandidateLine));
  }
  return lines;
}

function renderUnresolvedSection(
  feature: ReqFeature,
  unresolved: readonly UnresolvedItem[],
  gapAuditCandidates: readonly GapAuditCandidate[]
): string {
  const refs = new Set(feature.unresolvedRefs);
  const relevant = unresolved.filter((entry) => refs.has(entry.id));
  const gapAuditLines = renderGapAuditCandidatesBlock(gapAuditCandidates);
  if (relevant.length === 0 && gapAuditLines.length === 0) {
    return "## unresolved\n(无与本条相关的未解析项)";
  }
  return [
    "## unresolved",
    ...relevant.flatMap(renderUnresolvedItemLines),
    ...gapAuditLines
  ].join("\n");
}

function renderUnresolvedItemLines(entry: UnresolvedItem): readonly string[] {
  const field = `${entry.ownerRef}#${entry.fieldPath}`;
  return [
    `- reason: ${entry.reasonCode}: ${entry.message} (${field})`,
    `  bodyBoundary: omit-unresolved-field ${field}；正文只能描述同一实体中已经确认的事实，` +
      "必须省略这个字段，不得用源码、资源文案或引用把未知值补成确定值。"
  ];
}

function renderTitleSection(parts: FeatureTitleParts): string {
  const lines = ["## title", parts.title];
  lines.push(
    "这是当前区域和控件的局部名称草稿；最终 title 仍必须按访问路径规则写成完整 REQ 标题。" +
    "其中来自界面可见文字的已解析段必须逐字保留，不得改写。"
  );
  if (!parts.areaResolved || !parts.featureResolved) {
    lines.push(
      "标注“待确认”的段为未解析名称：必须在源码中定位对应控件/区域的类名、" +
      "view id、资源标识或其他可用标识符，按标识符翻译（可自由发挥，可根据" +
      "实际含义选择直译或意译）替换掉该段——最终输出的 title 不允许原样保留" +
      "“控件名称待确认”或“Area 名称待确认”这类占位文字；哪怕只找到片段化的" +
      "英文标识符，也要据此给出翻译，不能空着或照抄占位符。"
    );
  }
  if (parts.areaTranslatable || parts.featureTranslatable) {
    lines.push(
      "已给出但非界面可见文字的任何英文字符串（包括代码标识符、无障碍标签等）：" +
      "如为英文，按类名翻译（可自由发挥，可根据实际含义选择直译或意译）改写成中文。"
    );
  }
  return lines.join("\n");
}

export interface PromptContext {
  readonly projectRoot: string;
  readonly module: string;
  readonly variant: string;
  readonly analysisMode: string;
}

export function buildInputMd(
  item: RenderItem,
  reqModel: ReqModelArtifact,
  ctx: PromptContext,
  gapAuditLinks: GapAuditLinks,
  nameTrace?: NameTraceLookup
): string {
  const parts = featureTitleParts(item, nameTrace);
  const requirementInformation = [
    "# Requirement information",
    renderProjectSection(ctx),
    renderTitleSection(parts),
    renderPagesSection(item.area),
    renderControlSection(item.feature),
    renderInteractionsSection(item.feature),
    renderConfigStateSection(item.feature),
    renderUnresolvedSection(
      item.feature,
      reqModel.unresolved,
      gapAuditLinks.byFeature.get(item.feature.id) ?? []
    ),
    renderNameTraceSection(item, parts, nameTrace)
  ].filter((section): section is string => section !== undefined)
    .join("\n\n");
  return [
    ROLE,
    renderLaw(ctx.analysisMode),
    renderResolvedAccessPathLaw(),
    STYLE,
    requirementInformation,
    renderOutput(item.feature.id),
    BOUNDARIES
  ].join("\n\n");
}

// =============================================================================
// Per-Area rendering (one session per Area)
// =============================================================================

const AREA_ROLE = ROLE;
const AREA_CONTROL_RECONCILIATION_LAW = getSection("AREA_CONTROL_RECONCILIATION");

function renderAccessPathFormatRules(): string {
  return getSection("TITLE_AND_ACCESS_PATH");
}

function renderResolvedAccessPathLaw(): string {
  return renderAccessPathFormatRules();
}




function renderAreaAccessPathLaw(exampleTitles: readonly string[]): string {
  const examplesBullet = exampleTitles.length === 0
    ? ""
    : `\n- 参考：这个应用里其他已确认可达区域的名称示例——` +
      `${exampleTitles.map((title) => `“${title}”`).join("、")}` +
      `。这仅用于了解本应用区域命名的真实风格，不代表这个区域与它们存在导航` +
      `关系——你写的路径必须来自源码查证，不能照抄这些名称拼凑路径。`;
  return renderSection("UNREACHABLE_AREAS", {
    examplesBullet,
    ACCESS_PATH_FORMAT_RULES: renderAccessPathFormatRules()
  });
}

const PLACEHOLDER_CONTROL_NAME = "控件名称待确认";
const PLACEHOLDER_AREA_NAME = "Area 名称待确认";

/** True when the area's canonicalPath is resolved but at least one segment
 * carries an unresolved placeholder name that the Agent should fill in. */
export function hasUnresolvedPathSegmentNames(
  area: ReqModelArtifact["areas"][number]
): boolean {
  const path = area.canonicalPath;
  if (path.status !== "resolved") return false;
  return path.segments.some((segment) =>
    segment.controlName === PLACEHOLDER_CONTROL_NAME ||
    segment.areaName === PLACEHOLDER_AREA_NAME ||
    segment.targetAreaName === PLACEHOLDER_AREA_NAME
  );
}

/** Unresolved items behind this area's path-segment placeholders whose root
 * cause is a display-name collision (AMBIGUOUS_AREA_DISPLAY_NAME, set by
 * disambiguateAreaDisplayNames in req-model/build.ts) rather than a plain
 * unresolved name. These need extra law text (see renderPathNameCompletionLaw)
 * because the underlying name is already known — just duplicated — so an
 * Agent following the generic "go find the name in source" instruction would
 * most likely re-derive the exact same string and reproduce the collision
 * invisibly instead of fixing it. */
function collisionUnresolvedItemsInPath(
  area: ReqModelArtifact["areas"][number],
  unresolved: readonly UnresolvedItem[]
): readonly UnresolvedItem[] {
  const path = area.canonicalPath;
  if (path.status !== "resolved") return [];
  const areaRefs = new Set(path.segments.map((segment) => segment.areaRef));
  return unresolved.filter((item) =>
    item.fieldPath === "displayName" &&
    item.reasonCode === "AMBIGUOUS_AREA_DISPLAY_NAME" &&
    areaRefs.has(item.ownerRef)
  );
}

function renderPathNameCompletionLaw(
  collisionItems: readonly UnresolvedItem[] = []
): string {
  const formatRules = renderAccessPathFormatRules();
  const base = `# 访问路径名称补全规则（该区域的访问路径中存在待确认的控件/区域名称，仅此情形适用）

- 该区域的访问路径已由静态分析确定（导航关系已核实），但路径中部分控件或
  区域的名称未能从界面文字或资源文件中解析，当前以"${PLACEHOLDER_CONTROL_NAME}"或
  "${PLACEHOLDER_AREA_NAME}"占位。请在源码中定位这些控件/区域的类名、view id、
  资源标识或其他可用标识符，按标识符翻译（可自由发挥，可根据实际含义选择直译
  或意译）补全——路径中的占位名称不允许原样保留，必须全部替换为有源码依据的
  实际名称。
- 将补全后的完整访问路径写入 "accessPath" 字段，按上方“访问路径与标题格式
  规范”的自然语言步骤描述，并给出对应 citations。
- "reachable" 字段必须设为 true（该区域确实是可达的，只是路径中的名称需要
  补全）。

${formatRules}`;
  if (collisionItems.length === 0) return base;
  const notes = collisionItems
    .map((item) => {
      const evidence = item.evidenceRefs.length > 0
        ? `（可参考的源码标识符：${item.evidenceRefs.join("、")}）`
        : "";
      return `- ${item.message}${evidence}`;
    })
    .join("\n");
  return `${base}

# 名称重复消歧补充说明（上述占位中，至少一处的真实原因是与其他区域完全同名，
而不是彻底无法解析——仅此情形适用）

${notes}
- 这类占位对应的真实名称本身是已知的，只是与另一个区域完全同名；不要只是
  照抄找到的同一个名字——需要在源码中找出能区分这两个区域的具体差异（所属
  类、路由、模块、渠道等），把这部分差异转成一个有意义的中文限定语，追加在
  原名称后：格式统一为"原名 (限定语)"（半角括号，括号前一个空格），不要用
  占位符或泛泛的词语（如"渠道版""变体"等）。`;
}

/** Shuffles a copy in place (Fisher–Yates); `random` is injected so callers
 * (tests) can pass a deterministic source instead of Math.random. */
function shuffledCopy<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** Up to 5 random resolved titles of other reachable Areas in this run, given
 * as naming-style reference to an Agent rendering an unreachable Area — a
 * per-Area session otherwise has no visibility into any other Area's name. */
function reachableAreaTitleExamples(
  reqModel: ReqModelArtifact,
  currentAreaId: string,
  nameTrace: NameTraceLookup | undefined,
  random: () => number
): readonly string[] {
  const titles = reqModel.areas
    .filter((candidate) =>
      candidate.id !== currentAreaId && candidate.canonicalPath.status !== "unreachable"
    )
    .map((candidate) =>
      resolveDisplayName(candidate.displayName, "", "area", candidate.areaRef, nameTrace)
    )
    .filter((resolution) => resolution.resolved)
    .map((resolution) => resolution.name);
  return shuffledCopy(titles, random).slice(0, 5);
}

const AREA_DESCRIPTION_LAW = getSection("AREA_AND_FEATURE_RESPONSIBILITIES");

const AREA_MERGE_LAW = getSection("AREA_MERGE");

function renderAreaFeatureTitle(
  featureResolution: NameResolution,
  areaResolution: NameResolution
): string {
  return `${areaResolution.name}页面 - ${featureResolution.name}`;
}

function renderAreaFeatureSection(
  feature: ReqFeature,
  shortId: string,
  controlIndex: number,
  areaResolution: NameResolution,
  reqModel: ReqModelArtifact,
  gapAuditLinks: GapAuditLinks,
  nameTrace?: NameTraceLookup
): string {
  const featureResolution = resolveDisplayName(
    feature.displayName, "控件名称待确认", "control", feature.controlRef, nameTrace
  );
  const title = renderAreaFeatureTitle(featureResolution, areaResolution);
  const lines = [
    `### 控件: ${title}`,
    `requirementId: ${shortId}`,
    `controlIndex: ${controlIndex}`,
    "",
    renderControlSection(feature),
    renderInteractionsSection(feature),
    renderConfigStateSection(feature)
  ];

  // Add unresolved section for this feature
  const refs = new Set(feature.unresolvedRefs);
  const relevant = reqModel.unresolved.filter((entry) => refs.has(entry.id));
  const gapAuditLines = renderGapAuditCandidatesBlock(
    gapAuditLinks.byFeature.get(feature.id) ?? []
  );
  if (relevant.length > 0 || gapAuditLines.length > 0) {
    lines.push("#### 未解析项");
    for (const entry of relevant) {
      lines.push(...renderUnresolvedItemLines(entry));
    }
    lines.push(...gapAuditLines);
  }

  if (!featureResolution.resolved) {
    lines.push(
      "控件名称未解析：必须在源码中定位该控件的类名、view id、资源标识或" +
      "其他可用标识符，按标识符翻译（可自由发挥，可根据实际含义选择直译或" +
      "意译）替换掉标题中的“控件名称待确认”——不允许原样保留这段占位文字，" +
      "哪怕只找到片段化的英文标识符，也要据此给出翻译。"
    );
  }

  // Add title hint when unresolved, or resolved-but-translatable
  if (nameTrace !== undefined) {
    const hint = nameTraceBlockFor(
      "控件名称", "control", feature.controlRef,
      featureResolution.resolved, featureResolution.translatable, nameTrace
    );
    if (hint !== undefined) lines.push("#### 标题补全提示", hint);
  }

  return lines.join("\n");
}

function renderAreaFeaturesSection(
  area: ReqArea,
  areaResolution: NameResolution,
  reqModel: ReqModelArtifact,
  gapAuditLinks: GapAuditLinks,
  shortIds: ReadonlyMap<string, string>,
  nameTrace?: NameTraceLookup
): string {
  const sections = area.features.map((feature, index) =>
    renderAreaFeatureSection(
      feature,
      shortIds.get(feature.id) as string,
      index + 1,
      areaResolution,
      reqModel,
      gapAuditLinks,
      nameTrace
    )
  );
  return [
    "## features",
    `StageM 向本区域提供 ${area.features.length} 个 resolved 控件候选。`,
    "根据项目源码逐项复核，并允许增加、修改或减少 Control。既有 requirementId 必须在" +
      "features（保留/合并）与 excludedFeatures（排除）之间恰好归属一次；源码中明确存在的" +
      "漏项用 kind: agent-added 增加。新增和排除都必须提供 citation。",
    "",
    ...sections
  ].join("\n\n");
}

function renderAreaTitleSection(areaResolution: NameResolution): string {
  const lines = ["## area", `名称: ${areaResolution.name}`];
  if (!areaResolution.resolved) {
    lines.push(
      "区域名称未解析：必须在源码中定位对应区域的类名、资源标识或其他可用" +
      "标识符，按标识符翻译（可自由发挥，可根据实际含义选择直译或意译）" +
      "补全——最终所有控件标题里的区域名部分不允许原样保留“Area 名称待确认”" +
      "这类占位文字；哪怕只找到片段化的英文标识符，也要据此给出翻译。"
    );
  } else if (areaResolution.translatable) {
    lines.push(
      "该名称非界面可见文字（来自代码标识符或无障碍标签等）：如为英文，按" +
      "类名翻译（可自由发挥，可根据实际含义选择直译或意译）改写成中文；改写后，" +
      "输出时所有控件标题的区域名部分必须统一使用改写后的名称。"
    );
  } else {
    lines.push(
      "来自界面可见文字的已解析区域名称必须逐字保留，不得改写；输出时所有" +
      "控件标题的区域名部分必须统一使用该名称。"
    );
  }
  return lines.join("\n");
}

function renderAreaPagesSection(area: ReqArea): string {
  const path = area.canonicalPath;
  if (path.status === "unreachable") {
    return "## pages\n（静态分析判定为从正常启动流程无法到达——见下方"
      + "“访问路径生成规则”，需要你自行探索确认）";
  }
  const base = renderPagesSection(area);
  if (hasUnresolvedPathSegmentNames(area)) {
    return `${base}\n（路径中的“${PLACEHOLDER_CONTROL_NAME}”或“${PLACEHOLDER_AREA_NAME}”`
      + "为未解析名称——见下方“访问路径名称补全规则”，需要你自行补全）";
  }
  return base;
}

function renderAreaDescriptionFactsSection(
  area: ReqArea,
  gapAuditCandidates: readonly GapAuditCandidate[]
): string {
  const facts = area.descriptionItems.map((item) => `- ${item.text}`);
  const gapAuditLines = renderGapAuditCandidatesBlock(gapAuditCandidates);
  if (facts.length === 0 && gapAuditLines.length === 0) {
    return "## areaDescriptionFacts\n（无额外区域说明事实，可基于下方控件内容判断区域用途）";
  }
  return ["## areaDescriptionFacts", ...facts, ...gapAuditLines].join("\n");
}

function renderAreaOutput(
  areaId: string,
  requirementIds: readonly string[],
  needsAccessPath: boolean,
  unreachable: boolean
): string {
  const accessPathField = needsAccessPath
    ? unreachable
      ? `  "accessPath": "……按上方“访问路径生成规则”和“访问路径与标题格式规范”产出：找到的可达路径` +
        `（如 主界面 - 点击"控件B" - 页面A），或有依据的` +
        `“确认不可达”结论……",\n  "reachable": true 或 false（找到路径为 true，确认不可达为 false）,\n`
      : `  "accessPath": "……按上方“访问路径生成规则”和“访问路径与标题格式规范”产出：` +
              `完整访问路径（如 主界面 - 点击"控件B" - 页面A）……",
` +
        `  "reachable": true,\n`
    : "";
  const staticFeatureExamples = requirementIds.map((id, index) => `{
      "requirementId": "${id}",
      "mergedRequirementIds": ["（可选：仅合并情形填写——见上方“合并规则”——按数组列出这一组覆盖的全部 requirementId，含自己；不合并时省略这个字段）"],
      "controlIndex": ${index + 1},
      "title": "完整 REQ 标题：主界面 - 一次动作 - 一个区域 - … - 当前控件（界面文字逐字保留；待确认段与非界面可见文字的英文段按源码翻译；合并时体现每个成员）",
      "body": "……完整正文（不含标题）……",
      "restatedFacts": {"controlType": "...", "default": "...", "options": ["..."], "effectIds": ["正文实际覆盖的全部非 unknown effect id"]},
      "citations": [{"file": "...", "startLine": 0, "endLine": 0, "snippet": "..."}],
      "confidence": "high|medium|low",
      "status": "ok|insufficient-evidence|error"
    }`).join(",\n    ");
  const agentAddedExample = `{
      "kind": "agent-added",
      "title": "完整 REQ 标题：主界面 - … - 新增控件",
      "body": "……源码明确支持的交互及用户可感知结果……",
      "citations": [{"file": "...", "startLine": 0, "endLine": 0, "snippet": "..."}],
      "confidence": "high|medium|low",
      "status": "ok|insufficient-evidence|error"
    }`;
  const featureExamples = [staticFeatureExamples, agentAddedExample]
    .filter((value) => value.length > 0)
    .join(",\n    ");
  const excludedExampleId = requirementIds[0] ?? "（仅能填写上方列出的 requirementId）";
  return `# Output

只输出一个 \`\`\`json 代码块，schema 如下，代码块之外不要有任何文字：

\`\`\`json
{
  "areaId": "${areaId}",
  "areaDescription": "……这个区域本身是做什么用的，一句话（不含标题、访问路径、前置条件）……",
${accessPathField}  "features": [
    ${featureExamples}
  ],
  "excludedFeatures": [{
    "requirementId": "${excludedExampleId}",
    "rationale": "……源码表明该候选不存在、不构成交互或仅属静态呈现……",
    "citations": [{"file": "...", "startLine": 0, "endLine": 0, "snippet": "..."}]
  }],
  "confidence": "high|medium|low",
  "status": "ok|insufficient-evidence|error"
}
\`\`\`

**重要**: 上述 ${requirementIds.length} 个 StageM requirementId 必须在 features（保留或合并）
与 excludedFeatures（排除）之间恰好归属一次；不允许遗漏、重复或同时保留和排除。
features 中的既有项可以一条对应一个，也可以通过 \`mergedRequirementIds\` 覆盖多个。
每个保留项的 requirementId 和 controlIndex 必须原样复制自
上方"### 控件"小节里紧跟在控件标题后的 \`requirementId:\`/\`controlIndex:\` 两行——
这两个值来自同一个控件，一起复制、不要分别从不同控件那里各拿一个；requirementId
是这个较短的 id，不是完整哈希，也不要自己编造 id；合并情形下 controlIndex 仍填组内
代表控件自己的序号即可，校验时不再交叉核对。源码中新增的 Control 使用
\`kind: "agent-added"\`，不得伪造 requirementId；新增项和 excludedFeatures 每项都必须有
非空理由/正文及真实 citation。`;
}

/** Build input.md for per-Area rendering: one Agent session renders all Features. */
export function buildAreaInputMd(
  item: AreaRenderItem,
  reqModel: ReqModelArtifact,
  ctx: PromptContext,
  gapAuditLinks: GapAuditLinks,
  nameTrace?: NameTraceLookup,
  random: () => number = Math.random
): string {
  const { area } = item;
  const shortIds = computeShortIds(area.features);
  const areaResolution = resolveDisplayName(
    area.displayName, "Area 名称待确认", "area", area.areaRef, nameTrace
  );

  // Area-level name trace hint: unresolved, or resolved-but-translatable
  const areaTraceBlock = nameTrace === undefined
    ? undefined
    : nameTraceBlockFor(
        "区域名称", "area", area.areaRef,
        areaResolution.resolved, areaResolution.translatable, nameTrace
      );

  const requirementInformation = [
    "# Requirement information",
    renderProjectSection(ctx),
    renderAreaTitleSection(areaResolution),
    renderAreaPagesSection(area),
    areaTraceBlock,
    renderAreaDescriptionFactsSection(area, gapAuditLinks.byArea.get(area.id) ?? []),
    renderAreaFeaturesSection(area, areaResolution, reqModel, gapAuditLinks, shortIds, nameTrace)
  ].filter((section): section is string => section !== undefined)
    .join("\n\n");

  const requirementIds = area.features.map((f) => shortIds.get(f.id) as string);
  const unreachable = area.canonicalPath.status === "unreachable";
  const needsPathNames = hasUnresolvedPathSegmentNames(area);
  const needsAccessPath = true;
  const accessPathLaw = unreachable
    ? renderAreaAccessPathLaw(reachableAreaTitleExamples(reqModel, area.id, nameTrace, random))
    : renderResolvedAccessPathLaw();
  const pathNameCompletionLaw = needsPathNames
    ? renderPathNameCompletionLaw(collisionUnresolvedItemsInPath(area, reqModel.unresolved))
    : undefined;

  return [
    AREA_ROLE,
    renderLaw(ctx.analysisMode),
    AREA_CONTROL_RECONCILIATION_LAW,
    AREA_DESCRIPTION_LAW,
    AREA_MERGE_LAW,
    accessPathLaw,
    pathNameCompletionLaw,
    STYLE,
    requirementInformation,
    renderAreaOutput(area.id, requirementIds, needsAccessPath, unreachable),
    BOUNDARIES
  ].filter((section): section is string => section !== undefined)
    .join("\n\n");
}

// =============================================================================
// Subagent-mode rendering: renderer is a Claude Code Agent-tool
// subagent instead of a cmd/opencode backend. Role/Law/Style/requirement
// sections are shared verbatim with the cmd-call path above; only Output and
// Boundaries differ, because the subagent must write its own draft/output
// files (via scripts/reqgen-selfcheck.mjs) instead of printing a JSON block
// for a CLI backend to parse. buildInputMd/buildAreaInputMd above are never
// modified by any of this.
// =============================================================================

export interface SubagentPaths {
  readonly expectedPath: string;
  /** The one file the subagent is allowed to write. Its first write puts a
   * raw, not-yet-validated judgment here; `finalize` then reads and
   * overwrites this same path in place — there is deliberately no separate
   * draft/output pair, so there is nothing to copy between two files (see
   * this protocol). Readers must not trust this file until it carries
   * `finalized: true`, which only `finalize` ever sets. */
  readonly outputPath: string;
  readonly checkScriptPath: string;
}

export interface ExpectedTitleParts {
  readonly areaName: string;
  readonly featureName: string;
  readonly areaResolved: boolean;
  readonly featureResolved: boolean;
  readonly areaTranslatable: boolean;
  readonly featureTranslatable: boolean;
  /** Deterministic pre-resolution title string, used only to strip an
   * echoed-verbatim leading title line from body (see stripLeadingTitle). */
  readonly template: string;
}

export type ExpectedDefault =
  | { readonly status: "resolved"; readonly value: unknown }
  | { readonly status: "unresolved" };

export interface ExpectedRestatedFacts {
  readonly default: ExpectedDefault;
  readonly options: readonly string[];
  readonly effectIds: readonly string[];
}

export interface FeatureExpected {
  readonly kind: "feature";
  readonly requirementId: string;
  readonly title: ExpectedTitleParts;
  readonly restatedFacts: ExpectedRestatedFacts;
}

export interface AreaExpectedFeatureEntry {
  /** Short id the subagent must echo back (matches ## features requirementId
   * in the prompt). */
  readonly requirementId: string;
  /** Real (long) Feature id — the key under which reqgen-selfcheck.mjs
   * writes this Feature's result in output.json's `features` map, matching
   * validateAreaOutput's keying in orchestrate.ts. */
  readonly featureId: string;
  readonly controlIndex: number;
  readonly title: ExpectedTitleParts;
  readonly restatedFacts: ExpectedRestatedFacts;
}

export interface AreaExpected {
  readonly kind: "area";
  readonly areaId: string;
  readonly unreachable: boolean;
  /** Every per-Area Agent produces accessPath. It is the source-grounded
   * complete route for reachable Areas, or a source-grounded conclusion for
   * an Area that remains unreachable. */
  readonly needsAccessPath: boolean;
  readonly features: readonly AreaExpectedFeatureEntry[];
}

function expectedRestatedFacts(feature: ReqFeature): ExpectedRestatedFacts {
  const defaultValue: ExpectedDefault = feature.defaultValue?.status === "resolved"
    ? { status: "resolved", value: feature.defaultValue.value }
    : { status: "unresolved" };
  return {
    default: defaultValue,
    options: feature.options.map((option) => option.value),
    effectIds: [...new Set(
      normalizedInteractions(feature).flatMap((interaction) =>
        interaction.effects.flatMap((effect) =>
          effect.kind === "unknown" ? [] : [effect.id]
        )
      )
    )].sort((left, right) => left.localeCompare(right, "en"))
  };
}

function expectedTitleParts(parts: FeatureTitleParts): ExpectedTitleParts {
  return {
    areaName: parts.areaName,
    featureName: parts.featureName,
    areaResolved: parts.areaResolved,
    featureResolved: parts.featureResolved,
    areaTranslatable: parts.areaTranslatable,
    featureTranslatable: parts.featureTranslatable,
    template: parts.title
  };
}

/** Structured comparison data reqgen-selfcheck.mjs needs to judge a
 * per-Feature subagent's draft — the machine-checkable subset of what
 * buildTaskMdForSubagent already told the subagent in prose. */
export function buildFeatureExpected(
  item: RenderItem,
  nameTrace?: NameTraceLookup
): FeatureExpected {
  const parts = featureTitleParts(item, nameTrace);
  return {
    kind: "feature",
    requirementId: item.feature.id,
    title: expectedTitleParts(parts),
    restatedFacts: expectedRestatedFacts(item.feature)
  };
}

/** Same as buildFeatureExpected, for the per-Area subagent prompt — one
 * entry per Feature in the Area, keyed for reqgen-selfcheck.mjs the same way
 * validateAreaOutput keys them (short requirementId to match the subagent's
 * draft, long featureId to key the finalized output.json). */
export function buildAreaExpected(
  item: AreaRenderItem,
  nameTrace?: NameTraceLookup
): AreaExpected {
  const { area } = item;
  const shortIds = computeShortIds(area.features);
  const areaResolution = resolveDisplayName(
    area.displayName, "Area 名称待确认", "area", area.areaRef, nameTrace
  );
  const features = area.features.map((feature, index) => {
    const featureResolution = resolveDisplayName(
      feature.displayName, "控件名称待确认", "control", feature.controlRef, nameTrace
    );
    const parts: FeatureTitleParts = {
      areaName: areaResolution.name,
      featureName: featureResolution.name,
      areaResolved: areaResolution.resolved,
      featureResolved: featureResolution.resolved,
      areaTranslatable: areaResolution.translatable,
      featureTranslatable: featureResolution.translatable,
      title: renderAreaFeatureTitle(featureResolution, areaResolution)
    };
    return {
      requirementId: shortIds.get(feature.id) as string,
      featureId: feature.id,
      controlIndex: index + 1,
      title: expectedTitleParts(parts),
      restatedFacts: expectedRestatedFacts(feature)
    };
  });
  return {
    kind: "area",
    areaId: area.id,
    unreachable: area.canonicalPath.status === "unreachable",
    needsAccessPath: true,
    features
  };
}

function renderSubagentBoundaries(): string {
  return [BOUNDARIES, getSection("SUBAGENT_BOUNDARIES")].join("\n\n");
}

function renderSubagentIoSection(
  paths: SubagentPaths,
  projectRoot: string
): string {
  return renderSection("SUBAGENT_IO", {
    outputPath: paths.outputPath,
    expectedPath: paths.expectedPath,
    checkScript: paths.checkScriptPath,
    projectRoot
  });
}

function renderSubagentFeatureOutput(requirementId: string): string {
  return renderSection("SUBAGENT_OUTPUT", { requirementId });
}

function renderSubagentAreaOutput(
  requirementIds: readonly string[],
  needsAccessPath: boolean,
  unreachable: boolean
): string {
  const accessPathField = needsAccessPath
    ? unreachable
      ? `  "accessPath": "……按上方“访问路径生成规则”和“访问路径与标题格式规范”产出：找到的可达路径` +
        `（如 主界面 - 点击"控件B" - 页面A），或有依据的` +
        `“确认不可达”结论……",\n  "reachable": true 或 false（找到路径为 true，确认不可达为 false）,\n`
      : `  "accessPath": "……按上方“访问路径生成规则”和“访问路径与标题格式规范”产出：` +
              `完整访问路径（如 主界面 - 点击"控件B" - 页面A）……",
` +
        `  "reachable": true,\n`
    : "";
  return `# Output

分析完成后，按以下 schema 把结果写入 outputPath（见下方"## subagentIO"），
不是输出到对话中：

\`\`\`json
{
  "areaId": "...",
  "areaDescription": "……这个区域本身是做什么用的，一句话（不含标题、访问路径、前置条件）……",
${accessPathField}  "features": [
    ${requirementIds.map((id, index) => `{
      "requirementId": "${id}",
      "mergedRequirementIds": ["（可选：仅合并情形填写——见上方“合并规则”——按数组列出这一组覆盖的全部 requirementId，含自己；不合并时省略这个字段）"],
      "controlIndex": ${index + 1},
      "title": "完整 REQ 标题：主界面 - 一次动作 - 一个区域 - … - 当前控件（界面文字逐字保留；待确认段与非界面可见文字的英文段按源码翻译；合并时体现每个成员）",
      "body": "……完整正文（不含标题）……",
      "restatedFacts": {"controlType": "...", "default": "...", "options": ["..."], "effectIds": ["正文实际覆盖的全部非 unknown effect id"]},
      "citations": [{"file": "...", "startLine": 0, "endLine": 0, "snippet": "..."}],
      "confidence": "high|medium|low",
      "status": "ok|insufficient-evidence|error"
    }`).join(",\n    ")}${requirementIds.length > 0 ? "," : ""}
    {
      "kind": "agent-added",
      "title": "完整 REQ 标题：主界面 - … - 新增控件",
      "body": "……源码明确支持的交互及用户可感知结果……",
      "citations": [{"file": "...", "startLine": 0, "endLine": 0, "snippet": "..."}],
      "confidence": "high|medium|low",
      "status": "ok|insufficient-evidence|error"
    }
  ],
  "excludedFeatures": [{
    "requirementId": "${requirementIds[0] ?? "（仅能填写上方列出的 requirementId）"}",
    "rationale": "……源码表明该候选不存在、不构成交互或仅属静态呈现……",
    "citations": [{"file": "...", "startLine": 0, "endLine": 0, "snippet": "..."}]
  }],
  "confidence": "high|medium|low",
  "status": "ok|insufficient-evidence|error"
}
\`\`\`

**重要**: 上述 ${requirementIds.length} 个 requirementId 必须在 features（保留或合并）与
excludedFeatures（排除）之间恰好归属一次；不允许遗漏、重复或同时保留和排除。features
中的既有项可以一条对应一个，也可以通过 \`mergedRequirementIds\` 覆盖多个。每个保留项的
requirementId 和 controlIndex 必须原样复制自上方"### 控件"小节里紧跟
在控件标题后的 \`requirementId:\`/\`controlIndex:\` 两行——这两个值来自同一个
控件，一起复制、不要分别从不同控件那里各拿一个；requirementId 是这个较短的
id，不是完整哈希，也不要自己编造 id；合并情形下 controlIndex 仍填组内代表
控件自己的序号即可，校验时不再交叉核对。源码中新增的 Control 使用
\`kind: "agent-added"\`，不得伪造 requirementId；新增项和 excludedFeatures 每项都必须有
非空理由/正文及真实 citation。`;
}

/** Subagent-mode variant of buildInputMd: same Role/Law/Style/requirement
 * sections, different Output/Boundaries. Writes/reads as task.md — see
 * the 2026-07-25 revision (protocol unification with the shell-mode
 * backend). */
export function buildTaskMdForSubagent(
  item: RenderItem,
  reqModel: ReqModelArtifact,
  ctx: PromptContext,
  gapAuditLinks: GapAuditLinks,
  paths: SubagentPaths,
  nameTrace?: NameTraceLookup
): string {
  const parts = featureTitleParts(item, nameTrace);
  const requirementInformation = [
    "# Requirement information",
    renderProjectSection(ctx),
    renderTitleSection(parts),
    renderPagesSection(item.area),
    renderControlSection(item.feature),
    renderInteractionsSection(item.feature),
    renderConfigStateSection(item.feature),
    renderUnresolvedSection(
      item.feature,
      reqModel.unresolved,
      gapAuditLinks.byFeature.get(item.feature.id) ?? []
    ),
    renderNameTraceSection(item, parts, nameTrace)
  ].filter((section): section is string => section !== undefined)
    .join("\n\n");
  return [
    ROLE,
    renderLaw(ctx.analysisMode),
    renderResolvedAccessPathLaw(),
    STYLE,
    requirementInformation,
    renderSubagentFeatureOutput(item.feature.id),
    renderSubagentIoSection(paths, ctx.projectRoot),
    renderSubagentBoundaries()
  ].join("\n\n");
}

/** Subagent-mode variant of buildAreaInputMd: same Role/Law/Style/requirement
 * sections, different Output/Boundaries. Writes/reads as task.md — see
 * the 2026-07-25 revision (protocol unification with the shell-mode
 * backend). */
export function buildAreaTaskMdForSubagent(
  item: AreaRenderItem,
  reqModel: ReqModelArtifact,
  ctx: PromptContext,
  gapAuditLinks: GapAuditLinks,
  paths: SubagentPaths,
  nameTrace?: NameTraceLookup,
  random: () => number = Math.random
): string {
  const { area } = item;
  const shortIds = computeShortIds(area.features);
  const areaResolution = resolveDisplayName(
    area.displayName, "Area 名称待确认", "area", area.areaRef, nameTrace
  );

  const areaTraceBlock = nameTrace === undefined
    ? undefined
    : nameTraceBlockFor(
        "区域名称", "area", area.areaRef,
        areaResolution.resolved, areaResolution.translatable, nameTrace
      );

  const requirementInformation = [
    "# Requirement information",
    renderProjectSection(ctx),
    renderAreaTitleSection(areaResolution),
    renderAreaPagesSection(area),
    areaTraceBlock,
    renderAreaDescriptionFactsSection(area, gapAuditLinks.byArea.get(area.id) ?? []),
    renderAreaFeaturesSection(area, areaResolution, reqModel, gapAuditLinks, shortIds, nameTrace)
  ].filter((section): section is string => section !== undefined)
    .join("\n\n");

  const requirementIds = area.features.map((f) => shortIds.get(f.id) as string);
  const unreachable = area.canonicalPath.status === "unreachable";
  const needsPathNames = hasUnresolvedPathSegmentNames(area);
  const needsAccessPath = true;
  const accessPathLaw = unreachable
    ? renderAreaAccessPathLaw(reachableAreaTitleExamples(reqModel, area.id, nameTrace, random))
    : renderResolvedAccessPathLaw();
  const pathNameCompletionLaw = needsPathNames
    ? renderPathNameCompletionLaw(collisionUnresolvedItemsInPath(area, reqModel.unresolved))
    : undefined;

  return [
    AREA_ROLE,
    renderLaw(ctx.analysisMode),
    AREA_CONTROL_RECONCILIATION_LAW,
    AREA_DESCRIPTION_LAW,
    AREA_MERGE_LAW,
    accessPathLaw,
    pathNameCompletionLaw,
    STYLE,
    requirementInformation,
    renderSubagentAreaOutput(requirementIds, needsAccessPath, unreachable),
    renderSubagentIoSection(paths, ctx.projectRoot),
    renderSubagentBoundaries()
  ].filter((section): section is string => section !== undefined)
    .join("\n\n");
}
