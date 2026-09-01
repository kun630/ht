import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
  UTG_TOPOLOGY_CONTRACT_VERSION,
  type ImportedUtgGuard,
  type ImportedUtgLink,
  type ImportedUtgNode,
  type ImportedUtgPath,
  type ImportedUtgPathStep,
  type ImportedUtgTopology,
  type ImportedUtgWorkspace,
  type UtgJsonObject,
  type UtgJsonValue,
  type UtgTransitionClass,
  type UtgTransitionDescriptor
} from "../contracts/utg.ts";

// Supported source contract: the current root UTG-Gen.zip implementation in
// android-utg-static/{assemble,click_paths,nl_hints}.py plus the reconciled
// lifecycle fields written by android-utg-crawler/utg_graph.py.

export const UTG_GRAPH_FILENAME = "utg.json" as const;
export const UTG_CLICK_PATHS_FILENAME = "click_paths.json" as const;

const nonBlankStringSchema = z.string().refine(
  (value) => value.trim().length > 0,
  "must not be blank"
);

const guardSchema = z.object({
  text: z.string(),
  kind: nonBlankStringSchema
}).catchall(z.json());

const provenanceSchema = z.union([
  nonBlankStringSchema,
  z.array(nonBlankStringSchema)
]);

const lifecycleStatusSchema = z.enum([
  "static-only",
  "confirmed",
  "dynamic-only",
  "unreachable",
  "blocked"
]);

const nodeSchema = z.object({
  id: nonBlankStringSchema,
  kind: nonBlankStringSchema,
  label: z.string(),
  name: z.string().optional(),
  fqn: nonBlankStringSchema.optional(),
  declared_at: nonBlankStringSchema.nullable().optional(),
  status: lifecycleStatusSchema,
  provenance: provenanceSchema,
  confidence: z.number().min(0).max(1).optional()
}).catchall(z.json());

const linkSchema = z.object({
  source: nonBlankStringSchema,
  target: nonBlankStringSchema,
  mechanism: nonBlankStringSchema,
  // Reconciled dynamic links intentionally have no static call-site trigger.
  trigger: z.string(),
  guard: guardSchema.nullable(),
  args: z.record(z.string(), z.json()),
  provenance: provenanceSchema,
  status: lifecycleStatusSchema,
  confidence: z.number().min(0).max(1)
}).catchall(z.json());

const graphSchema = z.object({
  directed: z.literal(true),
  multigraph: z.literal(true),
  nodes: z.array(nodeSchema).min(1),
  links: z.array(linkSchema)
}).catchall(z.json());

const pathStepSchema = z.object({
  action: nonBlankStringSchema,
  label: z.string().nullable(),
  target_id: nonBlankStringSchema,
  target_kind: nonBlankStringSchema,
  guard: guardSchema.nullable(),
  label_alt: z.string().optional(),
  label_source: nonBlankStringSchema.optional(),
  label_ambiguous: z.boolean().optional(),
  nl_hint: z.string().optional(),
  action_source: nonBlankStringSchema.optional(),
  non_gesture: z.boolean().optional()
}).catchall(z.json());

const pathSchema = z.object({
  clicks: z.number().int().nonnegative(),
  labels: z.array(z.string().nullable()),
  steps: z.array(pathStepSchema).min(1),
  kind: nonBlankStringSchema,
  path_text: z.string(),
  nl_path_text: z.string().optional(),
  entry_root: nonBlankStringSchema.optional()
}).catchall(z.json());

const clickPathsSchema = z.object({
  root: nonBlankStringSchema,
  paths: z.record(nonBlankStringSchema, pathSchema),
  unreachable: z.array(nonBlankStringSchema),
  entry_roots: z.array(nonBlankStringSchema).optional()
}).catchall(z.json());

// Current `not_clickable` answers are applied before this file is generated:
// nl_hints.py writes nl_hints_vetoes.json and click_paths.py removes vetoed
// edges from path search. There is intentionally no veto field to parse here.

type ParsedGraph = z.output<typeof graphSchema>;
type ParsedNode = z.output<typeof nodeSchema>;
type ParsedLink = z.output<typeof linkSchema>;
type ParsedClickPaths = z.output<typeof clickPathsSchema>;
type ParsedPath = z.output<typeof pathSchema>;
type ParsedPathStep = z.output<typeof pathStepSchema>;

export class UtgImportError extends Error {
  readonly code: string;
  readonly details: readonly string[];

  constructor(
    code: string,
    message: string,
    options: {
      readonly cause?: unknown;
      readonly details?: readonly string[];
    } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = "UtgImportError";
    this.code = code;
    this.details = options.details ?? [];
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseJson(text: string, filename: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new UtgImportError(
      "UTG_INPUT_JSON_INVALID",
      `${filename} is not valid JSON`,
      { cause: error }
    );
  }
}

function formatZodIssues(error: z.ZodError): readonly string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    return `${path}: ${issue.message}`;
  });
}

function parseSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  filename: string
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new UtgImportError(
      "UTG_INPUT_SCHEMA_INVALID",
      `${filename} does not satisfy the supported UTG contract`,
      { details: formatZodIssues(result.error) }
    );
  }
  return result.data;
}

function canonicalJson(value: UtgJsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const fields = Object.entries(value)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${fields.join(",")}}`;
}

function linkIdentity(link: ParsedLink): UtgJsonObject {
  return {
    source: link.source,
    target: link.target,
    mechanism: link.mechanism,
    trigger: link.trigger,
    guard: link.guard as UtgJsonValue,
    args: link.args as UtgJsonObject
  };
}

function stableLinkId(link: ParsedLink): string {
  const digest = sha256(canonicalJson(linkIdentity(link))).slice(0, 24);
  return `utg-link:${digest}`;
}

function triggerName(trigger: string): string {
  return trigger.split("@", 1)[0] ?? trigger;
}

const userActions = new Set([
  "tap",
  "click",
  "double_tap",
  "double-click",
  "long_press",
  "long-press",
  "swipe",
  "swipe-left",
  "swipe-right",
  "swipe-up",
  "swipe-down",
  "back",
  "select",
  "toggle",
  "value-change",
  "text-input",
  "text-submit",
  "drag"
]);

const userTriggerPattern = /^(?:on)?(?:click|doubleclick|longclick|longpress|checkedchange|valuechange|select|submit|editoraction|back|swipe|drag|touch|itemclick)$/iu;

/** Classify topology links without inventing a user interaction. */
export function classifyUtgTransition(
  link: UtgTransitionDescriptor
): UtgTransitionClass {
  const action = link.args.action;
  const dynamicAction = link.mechanism.startsWith("dynamic-")
    ? link.mechanism.slice("dynamic-".length)
    : undefined;
  if (
    link.mechanism === "data-variant" ||
    triggerName(link.trigger) === "render-branch"
  ) {
    return "state";
  }
  if (
    action === "default" ||
    link.mechanism === "fragment-embed" ||
    link.args.relation === "containment" ||
    triggerName(link.trigger) === "startDestination" ||
    triggerName(link.trigger) === "createFragment"
  ) {
    return "structural";
  }
  if (
    (typeof action === "string" && userActions.has(action)) ||
    (dynamicAction !== undefined && userActions.has(dynamicAction)) ||
    (typeof link.args.gesture === "string" && userActions.has(link.args.gesture)) ||
    userTriggerPattern.test(triggerName(link.trigger))
  ) {
    return "user";
  }
  return "structural";
}

function rawObject(value: object): UtgJsonObject {
  return value as UtgJsonObject;
}

function importNode(node: ParsedNode): ImportedUtgNode {
  return {
    id: node.id,
    kind: node.kind,
    label: node.label,
    ...(node.name === undefined ? {} : { name: node.name }),
    ...(node.fqn === undefined ? {} : { fqn: node.fqn }),
    ...(node.declared_at === undefined || node.declared_at === null
      ? {}
      : { declaredAt: node.declared_at }),
    status: node.status,
    provenance: node.provenance,
    ...(node.confidence === undefined ? {} : { confidence: node.confidence }),
    raw: rawObject(node)
  };
}

function importLinks(links: readonly ParsedLink[]): readonly ImportedUtgLink[] {
  const ids = new Set<string>();
  return links.map((link) => {
    const id = stableLinkId(link);
    if (ids.has(id)) {
      throw new UtgImportError(
        "UTG_LINK_IDENTITY_DUPLICATE",
        `UTG contains indistinguishable parallel links for ${link.source} -> ${link.target}`
      );
    }
    ids.add(id);
    return {
      id,
      sourceAreaRef: link.source,
      targetAreaRef: link.target,
      mechanism: link.mechanism,
      trigger: link.trigger,
      guard: link.guard as ImportedUtgGuard | null,
      args: link.args as UtgJsonObject,
      status: link.status,
      provenance: link.provenance,
      confidence: link.confidence,
      transitionClass: classifyUtgTransition(link),
      raw: rawObject(link)
    };
  });
}

function assertUnique(values: readonly string[], field: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new UtgImportError(
        "UTG_REFERENCE_DUPLICATE",
        `${field} contains duplicate reference ${value}`
      );
    }
    seen.add(value);
  }
}

function assertGraphReferences(
  graph: ParsedGraph,
  clickPaths: ParsedClickPaths
): ReadonlySet<string> {
  const nodeIds = graph.nodes.map((node) => node.id);
  assertUnique(nodeIds, "utg.json nodes");
  const knownNodes = new Set(nodeIds);

  for (const link of graph.links) {
    for (const [field, reference] of [
      ["source", link.source],
      ["target", link.target]
    ] as const) {
      if (!knownNodes.has(reference)) {
        throw new UtgImportError(
          "UTG_GRAPH_REFERENCE_INVALID",
          `UTG link ${field} references unknown node ${reference}`
        );
      }
    }
  }

  if (!knownNodes.has(clickPaths.root)) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_REFERENCE_INVALID",
      `click_paths.json root references unknown node ${clickPaths.root}`
    );
  }
  assertUnique(clickPaths.entry_roots ?? [], "click_paths.json entry_roots");
  assertUnique(
    [clickPaths.root, ...(clickPaths.entry_roots ?? [])],
    "click_paths.json launch roots"
  );
  assertUnique(clickPaths.unreachable, "click_paths.json unreachable");
  for (const reference of clickPaths.entry_roots ?? []) {
    if (!knownNodes.has(reference)) {
      throw new UtgImportError(
        "UTG_CLICK_PATH_REFERENCE_INVALID",
        `click_paths.json entry_roots references unknown node ${reference}`
      );
    }
  }
  for (const reference of clickPaths.unreachable) {
    if (!knownNodes.has(reference)) {
      throw new UtgImportError(
        "UTG_CLICK_PATH_REFERENCE_INVALID",
        `click_paths.json unreachable references unknown node ${reference}`
      );
    }
  }
  return knownNodes;
}

function normalizedLabel(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function pathActionForLink(link: ImportedUtgLink): string {
  if (typeof link.args.action === "string") return link.args.action;
  if (typeof link.args.gesture === "string") return link.args.gesture;
  return "tap";
}

function narrowIfAny<T>(
  candidates: readonly T[],
  predicate: (candidate: T) => boolean
): readonly T[] {
  const narrowed = candidates.filter(predicate);
  return narrowed.length > 0 ? narrowed : candidates;
}

function compatibleLinkRefs(
  links: readonly ImportedUtgLink[],
  sourceAreaRef: string,
  step: ParsedPathStep
): readonly string[] {
  let candidates = links.filter((link) =>
    link.sourceAreaRef === sourceAreaRef &&
    link.targetAreaRef === step.target_id
  );
  if (candidates.length === 0) return [];

  candidates = [...narrowIfAny(
    candidates,
    (link) => pathActionForLink(link) === step.action
  )];
  candidates = [...narrowIfAny(
    candidates,
    (link) => canonicalJson(link.guard) === canonicalJson(step.guard as UtgJsonValue)
  )];
  if (step.label !== null) {
    const wanted = normalizedLabel(step.label);
    candidates = [...narrowIfAny(candidates, (link) => {
      const labels = [link.args.label, link.args.label_base, link.args.label_en]
        .filter((value): value is string => typeof value === "string");
      return labels.some((label) => normalizedLabel(label) === wanted);
    })];
  }
  return candidates.map((link) => link.id).sort();
}

function importPathStep(
  step: ParsedPathStep,
  sourceAreaRef: string | undefined,
  links: readonly ImportedUtgLink[]
): ImportedUtgPathStep {
  const linkRefs = sourceAreaRef === undefined
    ? []
    : compatibleLinkRefs(links, sourceAreaRef, step);
  return {
    action: step.action,
    label: step.label,
    ...(sourceAreaRef === undefined ? {} : { sourceAreaRef }),
    targetAreaRef: step.target_id,
    targetKind: step.target_kind,
    guard: step.guard as ImportedUtgGuard | null,
    ...(step.label_alt === undefined ? {} : { labelAlt: step.label_alt }),
    ...(step.label_source === undefined ? {} : { labelSource: step.label_source }),
    ...(step.label_ambiguous === undefined
      ? {}
      : { labelAmbiguous: step.label_ambiguous }),
    ...(step.nl_hint === undefined ? {} : { nlHint: step.nl_hint }),
    ...(step.action_source === undefined
      ? {}
      : { actionSource: step.action_source }),
    ...(step.non_gesture === undefined
      ? {}
      : { nonGesture: step.non_gesture }),
    linkRefs,
    raw: rawObject(step)
  };
}

function isEmbeddedPath(path: ParsedPath): boolean {
  return path.embedded === true;
}

function importPath(
  targetAreaRef: string,
  path: ParsedPath,
  knownNodes: ReadonlySet<string>,
  launchRoots: ReadonlySet<string>,
  nodesById: ReadonlyMap<string, ImportedUtgNode>,
  links: readonly ImportedUtgLink[]
): ImportedUtgPath {
  if (!knownNodes.has(targetAreaRef)) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_REFERENCE_INVALID",
      `click_paths.json paths key references unknown node ${targetAreaRef}`
    );
  }
  if (path.clicks !== path.labels.length) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_INVALID",
      `Path ${targetAreaRef} has clicks=${path.clicks} but ${path.labels.length} labels`
    );
  }
  const importedSteps: ImportedUtgPathStep[] = [];
  for (const [index, step] of path.steps.entries()) {
    const node = nodesById.get(step.target_id);
    if (node === undefined) {
      throw new UtgImportError(
        "UTG_CLICK_PATH_REFERENCE_INVALID",
        `Path ${targetAreaRef} step ${index} references unknown node ${step.target_id}`
      );
    }
    if (node.kind !== step.target_kind) {
      throw new UtgImportError(
        "UTG_CLICK_PATH_KIND_MISMATCH",
        `Path ${targetAreaRef} step ${index} says ${step.target_kind} but node ${step.target_id} is ${node.kind}`
      );
    }
    if (index === 0 && step.action !== "launch") {
      throw new UtgImportError(
        "UTG_CLICK_PATH_INVALID",
        `Path ${targetAreaRef} must begin with a launch step`
      );
    }
    if (index > 0 && step.action === "launch") {
      throw new UtgImportError(
        "UTG_CLICK_PATH_INVALID",
        `Path ${targetAreaRef} contains a non-initial launch step`
      );
    }
    const sourceAreaRef = index === 0
      ? undefined
      : path.steps[index - 1]?.target_id;
    const imported = importPathStep(step, sourceAreaRef, links);
    if (
      index > 0 &&
      imported.linkRefs.length === 0 &&
      !isEmbeddedPath(path)
    ) {
      throw new UtgImportError(
        "UTG_CLICK_PATH_LINK_MISSING",
        `Path ${targetAreaRef} step ${index} has no matching UTG link`
      );
    }
    importedSteps.push(imported);
  }

  const first = path.steps[0];
  if (first !== undefined && !launchRoots.has(first.target_id)) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_INVALID",
      `Path ${targetAreaRef} launches from undeclared entry root ${first.target_id}`
    );
  }
  const expectedRoot = path.entry_root;
  if (expectedRoot !== undefined && !launchRoots.has(expectedRoot)) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_REFERENCE_INVALID",
      `Path ${targetAreaRef} declares unknown entry_root ${expectedRoot}`
    );
  }
  if (expectedRoot !== undefined && first?.target_id !== expectedRoot) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_INVALID",
      `Path ${targetAreaRef} does not start at its entry_root ${expectedRoot}`
    );
  }
  const lastTarget = path.steps.at(-1)?.target_id;
  if (lastTarget !== targetAreaRef && !isEmbeddedPath(path)) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_INVALID",
      `Path ${targetAreaRef} ends at ${lastTarget ?? "<missing>"}`
    );
  }
  const target = nodesById.get(targetAreaRef);
  if (target?.kind !== path.kind) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_KIND_MISMATCH",
      `Path ${targetAreaRef} says ${path.kind} but its target node is ${target?.kind}`
    );
  }

  return {
    targetAreaRef,
    kind: path.kind,
    clicks: path.clicks,
    labels: path.labels,
    steps: importedSteps,
    pathText: path.path_text,
    ...(path.nl_path_text === undefined
      ? {}
      : { nlPathText: path.nl_path_text }),
    ...(path.entry_root === undefined
      ? {}
      : { entryRootAreaRef: path.entry_root }),
    raw: rawObject(path)
  };
}

function assertPathCoverage(
  nodesById: ReadonlyMap<string, ImportedUtgNode>,
  paths: readonly ImportedUtgPath[],
  unreachable: readonly string[]
): void {
  const covered = new Set(paths.map((path) => path.targetAreaRef));
  for (const reference of unreachable) {
    if (covered.has(reference)) {
      throw new UtgImportError(
        "UTG_CLICK_PATH_COVERAGE_INVALID",
        `Node ${reference} is both reachable and unreachable`
      );
    }
    covered.add(reference);
  }
  // Reconciled dynamic-only nodes are discovered after static click-path
  // generation and legitimately have no static breadcrumb.
  const missing = [...nodesById.values()].filter((node) =>
    !covered.has(node.id) && node.status !== "dynamic-only"
  ).map((node) => node.id);
  if (missing.length > 0) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_COVERAGE_INVALID",
      `click_paths.json does not classify ${missing.length} UTG node(s)`,
      { details: missing.sort() }
    );
  }
}

function assertPrimaryRootPath(
  paths: readonly ImportedUtgPath[],
  rootAreaRef: string
): void {
  const pathsByTarget = new Map(paths.map((path) => [path.targetAreaRef, path]));
  const path = pathsByTarget.get(rootAreaRef);
  if (path?.steps[0]?.targetAreaRef !== rootAreaRef) {
    throw new UtgImportError(
      "UTG_CLICK_PATH_INVALID",
      `Primary root ${rootAreaRef} must have its own launch path`
    );
  }
}

/**
 * The current UTG pipeline can resolve a gesture during click-path
 * post-processing even when the raw link trigger is a framework callback
 * such as `onOptionsItemSelected` or a parameterized navigation wrapper.
 * A canonical, executable path is stronger evidence than the trigger-name
 * heuristic. `non_gesture` is the producer's explicit veto and keeps render
 * branches (notably data variants) out of the user-interaction set.
 */
function applyCanonicalPathActions(
  links: readonly ImportedUtgLink[],
  paths: readonly ImportedUtgPath[]
): readonly ImportedUtgLink[] {
  const userLinkRefs = new Set(paths.flatMap((path) =>
    path.steps.flatMap((step) =>
      step.nonGesture !== true && userActions.has(step.action)
        ? step.linkRefs
        : []
    )
  ));
  return links.map((link) =>
    userLinkRefs.has(link.id) && link.transitionClass !== "state"
      ? { ...link, transitionClass: "user" as const }
      : link
  );
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function importTopology(
  graph: ParsedGraph,
  clickPaths: ParsedClickPaths
): ImportedUtgTopology {
  const knownNodes = assertGraphReferences(graph, clickPaths);
  const entryRootAreaRefs = [
    clickPaths.root,
    ...(clickPaths.entry_roots ?? [])
  ];
  const launchRoots = new Set(entryRootAreaRefs);
  const nodes = graph.nodes.map(importNode);
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const importedLinks = importLinks(graph.links);
  const canonicalPaths = Object.entries(clickPaths.paths)
    .map(([targetAreaRef, path]) =>
      importPath(
        targetAreaRef,
        path,
        knownNodes,
        launchRoots,
        nodesById,
        importedLinks
      )
    )
    .sort((left, right) => left.targetAreaRef.localeCompare(right.targetAreaRef));
  const links = applyCanonicalPathActions(importedLinks, canonicalPaths);
  assertPathCoverage(nodesById, canonicalPaths, clickPaths.unreachable);
  assertPrimaryRootPath(canonicalPaths, clickPaths.root);

  return deepFreeze({
    contractVersion: UTG_TOPOLOGY_CONTRACT_VERSION,
    directed: true,
    multigraph: true,
    rootAreaRef: clickPaths.root,
    entryRootAreaRefs,
    nodes,
    links,
    canonicalPaths,
    unreachableAreaRefs: [...clickPaths.unreachable]
  });
}

/** Parse, validate, cross-check and freeze the two upstream UTG documents. */
export function parseUtgWorkspaceTexts(
  utgText: string,
  clickPathsText: string
): ImportedUtgWorkspace {
  const graph = parseSchema(
    graphSchema,
    parseJson(utgText, UTG_GRAPH_FILENAME),
    UTG_GRAPH_FILENAME
  );
  const clickPaths = parseSchema(
    clickPathsSchema,
    parseJson(clickPathsText, UTG_CLICK_PATHS_FILENAME),
    UTG_CLICK_PATHS_FILENAME
  );
  const utgHash = sha256(utgText);
  const clickPathsHash = sha256(clickPathsText);
  return deepFreeze({
    topology: importTopology(graph, clickPaths),
    hashes: {
      utg: utgHash,
      clickPaths: clickPathsHash,
      fingerprint: sha256(canonicalJson({
        utg: utgHash,
        clickPaths: clickPathsHash
      }))
    }
  });
}

async function readRequiredFile(
  workspaceDirectory: string,
  filename: string
): Promise<string> {
  try {
    return await readFile(join(workspaceDirectory, filename), "utf8");
  } catch (error) {
    throw new UtgImportError(
      "UTG_INPUT_MISSING",
      `UTG workspace requires ${filename}`,
      { cause: error }
    );
  }
}

/** Load a completed upstream UTG workspace without invoking UTG itself. */
export async function loadUtgWorkspace(
  workspaceDirectory: string
): Promise<ImportedUtgWorkspace> {
  const [utgText, clickPathsText] = await Promise.all([
    readRequiredFile(workspaceDirectory, UTG_GRAPH_FILENAME),
    readRequiredFile(workspaceDirectory, UTG_CLICK_PATHS_FILENAME)
  ]);
  return parseUtgWorkspaceTexts(utgText, clickPathsText);
}
