import type { JsonValue, SourceLocation } from "../contracts/common.ts";
import type { InteractionTrigger } from "../contracts/raw-fact.ts";
import type {
  ImportedUtgLink,
  ImportedUtgNode,
  ImportedUtgTopology,
  UtgJsonObject,
  UtgJsonValue
} from "../contracts/utg.ts";
import type {
  InteractionAreaSeed,
  InteractionConditionDraft,
  SourceEffectObservation,
  SourceInteractionObservation
} from "./contracts.ts";
import { interactionFingerprint } from "./stable-key.ts";

export interface UniAppSourceFile {
  readonly path: string;
  readonly source: string;
}

interface SourceDocument extends UniAppSourceFile {
  readonly lineStarts: readonly number[];
}

interface OpeningTag {
  readonly name: string;
  readonly text: string;
  readonly normalized: string;
  readonly startLine: number;
  readonly endLine: number;
}

interface EventBinding {
  readonly eventName: string;
  readonly expression: string;
}

interface TriggerAnchor {
  readonly handler: string;
  readonly path: string;
  readonly line: number;
}

interface LinkFact {
  readonly link: ImportedUtgLink;
  readonly anchor: TriggerAnchor;
  readonly location: SourceLocation;
  readonly actionName: string;
}

function isJsonObject(
  value: UtgJsonValue | undefined
): value is UtgJsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizedPath(value: string): string | undefined {
  const path = value.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  if (!path || path.startsWith("/") || path.split("/").includes("..")) {
    return undefined;
  }
  return path;
}

function stringValue(value: UtgJsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function provenanceContainsUniApp(node: ImportedUtgNode): boolean {
  const values = Array.isArray(node.provenance)
    ? node.provenance
    : [node.provenance];
  return values.some((value) => /uniapp/iu.test(value));
}

function isUniAppNode(node: ImportedUtgNode): boolean {
  const runtime = stringValue(node.raw.runtime);
  const launchHint = stringValue(node.raw.launch_hint);
  const sourceFile = stringValue(node.raw.source_file);
  return runtime?.toLowerCase() === "uniapp" ||
    /(?:^|;)runtime:uniapp(?:;|$)/iu.test(launchHint ?? "") ||
    (sourceFile?.toLowerCase().endsWith(".vue") === true &&
      provenanceContainsUniApp(node));
}

/** Select the UniApp scanner only when every frozen Area belongs to that
 * runtime. Mixed topologies stay on the ordinary Android/provider path. */
export function isUniAppTopology(topology: ImportedUtgTopology): boolean {
  return topology.nodes.length > 0 && topology.nodes.every(isUniAppNode);
}

function lineStarts(source: string): readonly number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineForOffset(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((starts[middle] ?? 0) <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(1, low);
}

function openingTagEnd(source: string, start: number): number | undefined {
  let quote: "\"" | "'" | undefined;
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (character === quote && source[index - 1] !== "\\") quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      continue;
    }
    if (character === ">") return index;
  }
  return undefined;
}

function openingTagFrom(
  document: SourceDocument,
  start: number,
  requiredOffset: number
): OpeningTag | undefined {
  if (
    document.source.startsWith("<!--", start) ||
    document.source.startsWith("</", start) ||
    document.source.startsWith("<!", start) ||
    document.source.startsWith("<?", start)
  ) return undefined;
  const nameMatch = /^<\s*([A-Za-z][\w.-]*)/u.exec(document.source.slice(start));
  if (!nameMatch?.[1]) return undefined;
  const end = openingTagEnd(document.source, start);
  if (end === undefined || end < requiredOffset) return undefined;
  const text = document.source.slice(start, end + 1);
  return {
    name: nameMatch[1],
    text,
    normalized: text.replace(/\s+/gu, " ").trim().normalize("NFC"),
    startLine: lineForOffset(document.lineStarts, start),
    endLine: lineForOffset(document.lineStarts, end)
  };
}

function openingTagAt(
  document: SourceDocument,
  line: number
): OpeningTag | undefined {
  if (!Number.isSafeInteger(line) || line < 1 || line > document.lineStarts.length) {
    return undefined;
  }
  const requiredOffset = document.lineStarts[line - 1] as number;
  const lineEnd = document.lineStarts[line] ?? document.source.length;
  let start = document.source.indexOf("<", requiredOffset);
  while (start >= 0 && start < lineEnd) {
    const tag = openingTagFrom(document, start, requiredOffset);
    if (tag) return tag;
    start = document.source.indexOf("<", start + 1);
  }
  start = document.source.lastIndexOf("<", requiredOffset);
  return start >= 0 ? openingTagFrom(document, start, requiredOffset) : undefined;
}

function eventBindings(tag: OpeningTag): readonly EventBinding[] {
  const result: EventBinding[] = [];
  const expression = /(?:^|\s)(?:@|v-on:)([A-Za-z][\w:-]*)(?:\.[\w-]+)*\s*=\s*(["'])([\s\S]*?)\2/gu;
  for (const match of tag.text.matchAll(expression)) {
    const eventName = match[1]?.trim();
    const value = match[3]?.trim();
    if (eventName && value) result.push({ eventName, expression: value });
  }
  return result;
}

function triggerAnchor(value: string): TriggerAnchor | undefined {
  const marker = value.lastIndexOf("@");
  if (marker <= 0) return undefined;
  const handler = value.slice(0, marker).trim();
  const location = /^(.*):(\d+)$/u.exec(value.slice(marker + 1).trim());
  const path = location?.[1] ? normalizedPath(location[1]) : undefined;
  const line = Number(location?.[2]);
  return handler && path && Number.isSafeInteger(line) && line > 0
    ? { handler, path, line }
    : undefined;
}

function handlerName(expression: string): string | undefined {
  const value = expression.trim().replace(/;$/u, "");
  return /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:\(|$)/u
    .exec(value)?.[1];
}

function triggerForAction(value: string): InteractionTrigger | undefined {
  switch (value.trim().toLowerCase()) {
    case "tap":
    case "click":
      return "click";
    case "longtap":
    case "longpress":
      return "long-press";
    case "change":
    case "select":
      return "select";
    case "input":
      return "text-input";
    case "confirm":
    case "submit":
      return "text-submit";
    case "swipe":
      return "swipe";
    case "touchmove":
      return "drag";
    default:
      return undefined;
  }
}

function stablePart(value: unknown): string {
  return interactionFingerprint(value).slice(0, 24);
}

function sourceLocation(
  document: SourceDocument,
  range: { readonly startLine: number; readonly endLine: number },
  anchor: string,
  symbol?: string
): SourceLocation {
  return {
    sourceKind: "other",
    path: document.path,
    anchor,
    range,
    ...(symbol ? { symbol } : {})
  };
}

function parsedLiteral(value: string): { readonly matched: boolean; readonly value?: JsonValue } {
  const normalized = value.trim();
  if (normalized === "true") return { matched: true, value: true };
  if (normalized === "false") return { matched: true, value: false };
  if (normalized === "null") return { matched: true, value: null };
  if (/^-?\d+(?:\.\d+)?$/u.test(normalized)) {
    return { matched: true, value: Number(normalized) };
  }
  if (
    normalized.length >= 2 &&
    ((normalized.startsWith("\"") && normalized.endsWith("\"")) ||
      (normalized.startsWith("'") && normalized.endsWith("'")))
  ) return { matched: true, value: normalized.slice(1, -1) };
  return { matched: false };
}

function inlineStateEffect(
  expression: string,
  location: SourceLocation,
  identity: unknown
): SourceEffectObservation | undefined {
  const assignment = /^\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\s*=\s*([\s\S]+?)\s*;?\s*$/u
    .exec(expression);
  if (!assignment?.[1] || !assignment[2]) return undefined;
  const literal = parsedLiteral(assignment[2]);
  if (!literal.matched) return undefined;
  return {
    semanticKey: `uniapp:state-effect:${stablePart(identity)}`,
    source: "syntax",
    semanticRole: "state-write",
    stateKey: assignment[1],
    ...(literal.value !== undefined ? { value: literal.value } : {}),
    description: `Set ${assignment[1]} from the UniApp template event binding`,
    evidence: [location]
  };
}

function conditionForLink(link: ImportedUtgLink): InteractionConditionDraft | undefined {
  const text = link.guard?.text.trim();
  if (!text) return undefined;
  return {
    semanticKey: `uniapp:utg-condition:${stablePart([link.id, text])}`,
    expression: text,
    plainLanguage: text,
    valueKind: "runtime"
  };
}

function effectForLink(fact: LinkFact): SourceEffectObservation {
  const condition = conditionForLink(fact.link);
  return {
    semanticKey: `uniapp:utg-effect:${stablePart(fact.link.id)}`,
    source: "utg",
    semanticRole: "navigation",
    target: { kind: "area", areaRef: fact.link.targetAreaRef },
    description: `Frozen UniApp ${fact.link.mechanism} transition`,
    utgEdgeRef: fact.link.id,
    ...(condition ? { conditions: [condition] } : {}),
    evidence: [fact.location]
  };
}

function uniqueConditions(
  values: readonly (InteractionConditionDraft | undefined)[]
): readonly InteractionConditionDraft[] {
  const byKey = new Map<string, InteractionConditionDraft>();
  for (const value of values) {
    if (value) byKey.set(value.semanticKey, value);
  }
  return [...byKey.values()].sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}

function documentsFor(
  files: readonly UniAppSourceFile[]
): ReadonlyMap<string, SourceDocument> {
  const documents = new Map<string, SourceDocument>();
  for (const file of files) {
    const path = normalizedPath(file.path);
    if (!path) throw new Error(`UniApp source path is not project-relative: ${file.path}`);
    if (documents.has(path)) throw new Error(`Duplicate UniApp source path: ${path}`);
    documents.set(path, { path, source: file.source, lineStarts: lineStarts(file.source) });
  }
  return documents;
}

function linkFactsFor(
  node: ImportedUtgNode,
  topology: ImportedUtgTopology,
  documents: ReadonlyMap<string, SourceDocument>
): readonly LinkFact[] {
  return topology.links.flatMap((link) => {
    if (link.sourceAreaRef !== node.id || link.transitionClass !== "user") return [];
    const anchor = triggerAnchor(link.trigger);
    const document = anchor ? documents.get(anchor.path) : undefined;
    if (!anchor || !document || anchor.line > document.lineStarts.length) return [];
    const actionName = stringValue(link.args.action) ?? "utg-action";
    return [{
      link,
      anchor,
      actionName,
      location: sourceLocation(
        document,
        { startLine: anchor.line, endLine: anchor.line },
        `uniapp-utg-trigger:${stablePart(link.id)}`,
        anchor.handler
      )
    }];
  }).sort((left, right) => left.link.id.localeCompare(right.link.id, "en"));
}

function componentKind(link: ImportedUtgLink): string {
  const component = stringValue(link.args.component);
  if (!component) return "route-control";
  return component.replaceAll("\\", "/").split("/").at(-1)
    ?.replace(/\.vue$/iu, "") || "route-control";
}

function widgetObservations(input: {
  readonly node: ImportedUtgNode;
  readonly documents: ReadonlyMap<string, SourceDocument>;
  readonly linkFacts: readonly LinkFact[];
  readonly matchedLinks: Set<string>;
}): readonly SourceInteractionObservation[] {
  const widgets = input.node.raw.widgets;
  if (!Array.isArray(widgets)) return [];
  const result: SourceInteractionObservation[] = [];
  for (const value of widgets) {
    if (!isJsonObject(value) || stringValue(value.kind) !== "action") continue;
    const at = stringValue(value.at);
    const anchor = at ? /^(.*):(\d+)$/u.exec(at) : undefined;
    const path = anchor?.[1] ? normalizedPath(anchor[1]) : undefined;
    const line = Number(anchor?.[2]);
    const document = path ? input.documents.get(path) : undefined;
    if (!document || !Number.isSafeInteger(line) || line < 1) continue;
    const tag = openingTagAt(document, line);
    if (!tag) continue;
    const controlKind = stringValue(value.widget) ?? tag.name;
    const visibleText = stringValue(value.text);
    const controlIdentity = stablePart([
      input.node.id,
      document.path,
      tag.normalized
    ]);
    for (const binding of eventBindings(tag)) {
      const handler = handlerName(binding.expression);
      const matchingLinks = handler
        ? input.linkFacts.filter((fact) =>
          fact.anchor.handler === handler && fact.anchor.path === document.path
        )
        : [];
      for (const fact of matchingLinks) input.matchedLinks.add(fact.link.id);
      const observationIdentity = [
        input.node.id,
        document.path,
        tag.normalized,
        binding.eventName,
        binding.expression
      ];
      const observationPart = stablePart(observationIdentity);
      const location = sourceLocation(
        document,
        { startLine: tag.startLine, endLine: tag.endLine },
        `uniapp-template-binding:${observationPart}`,
        `vue:${controlIdentity}`
      );
      const inlineEffect = inlineStateEffect(
        binding.expression,
        location,
        observationIdentity
      );
      const effects = [
        ...(inlineEffect ? [inlineEffect] : []),
        ...matchingLinks.map(effectForLink)
      ];
      const triggerHint = matchingLinks.map((fact) =>
        triggerForAction(fact.actionName)
      ).find((item) => item !== undefined);
      result.push({
        semanticKey: `uniapp:observation:${observationPart}`,
        framework: "uniapp",
        sourceApi: {
          owner: "uniapp",
          name: binding.eventName,
          attributeName: `@${binding.eventName}`
        },
        control: {
          semanticKey: `uniapp:control:${controlIdentity}`,
          kind: controlKind,
          ...(visibleText ? { visibleText } : {}),
          symbol: `vue-binding:${controlIdentity}`
        },
        callbacks: [{
          semanticKey: `uniapp:callback:${stablePart([observationIdentity, handler ?? "inline"])}`,
          callableSymbol: handler ?? `inline:${observationPart}`,
          callbackKind: handler ? "function" : "lambda",
          ...(handler ? { callbackName: handler } : {}),
          ...(triggerHint ? { triggerHint } : {}),
          evidence: [location],
          conditions: uniqueConditions(matchingLinks.map((fact) =>
            conditionForLink(fact.link)
          )),
          effects
        }],
        evidence: [location],
        explicitAreaRef: input.node.id
      });
    }
  }
  return result;
}

function unmatchedLinkObservations(input: {
  readonly node: ImportedUtgNode;
  readonly linkFacts: readonly LinkFact[];
  readonly matchedLinks: ReadonlySet<string>;
}): readonly SourceInteractionObservation[] {
  return input.linkFacts.flatMap((fact) => {
    if (input.matchedLinks.has(fact.link.id)) return [];
    const identity = stablePart([input.node.id, fact.link.id]);
    const condition = conditionForLink(fact.link);
    const label = fact.link.guard?.text.trim() || undefined;
    const triggerHint = triggerForAction(fact.actionName);
    return [{
      semanticKey: `uniapp:utg-observation:${identity}`,
      framework: "uniapp" as const,
      sourceApi: {
        owner: "uniapp",
        name: fact.actionName,
        attributeName: `@${fact.actionName}`
      },
      control: {
        semanticKey: `uniapp:utg-control:${identity}`,
        kind: componentKind(fact.link),
        ...(label ? { visibleText: label } : {}),
        symbol: `utg-route:${fact.link.id}`
      },
      callbacks: [{
        semanticKey: `uniapp:utg-callback:${identity}`,
        callableSymbol: fact.anchor.handler,
        callbackKind: "function" as const,
        callbackName: fact.anchor.handler,
        ...(triggerHint ? { triggerHint } : {}),
        evidence: [fact.location],
        ...(condition ? { conditions: [condition] } : {}),
        effects: [effectForLink(fact)]
      }],
      evidence: [fact.location],
      explicitAreaRef: input.node.id
    }];
  });
}

/** Convert frozen UniApp UTG widget/route facts plus their cited Vue binding
 * sites into the scanner's framework-neutral observations. This adapter does
 * not discover Areas or links and never reads outside the frozen source set. */
export function scanUniAppInteractions(input: {
  readonly topology: ImportedUtgTopology;
  readonly sourceFiles: readonly UniAppSourceFile[];
  readonly areas: readonly InteractionAreaSeed[];
}): readonly SourceInteractionObservation[] {
  if (!isUniAppTopology(input.topology)) {
    throw new Error("UniApp scanner received a non-UniApp or mixed UTG topology");
  }
  const knownAreas = new Set(input.areas.map((area) => area.areaRef));
  if (
    knownAreas.size !== input.areas.length ||
    input.topology.nodes.some((node) => !knownAreas.has(node.id))
  ) throw new Error("UniApp scanner Area seeds do not match the frozen UTG nodes");
  const documents = documentsFor(input.sourceFiles);
  const observations: SourceInteractionObservation[] = [];
  for (const node of [...input.topology.nodes].sort((left, right) =>
    left.id.localeCompare(right.id, "en")
  )) {
    const linkFacts = linkFactsFor(node, input.topology, documents);
    const matchedLinks = new Set<string>();
    observations.push(...widgetObservations({
      node,
      documents,
      linkFacts,
      matchedLinks
    }));
    observations.push(...unmatchedLinkObservations({
      node,
      linkFacts,
      matchedLinks
    }));
  }
  const byKey = new Map<string, SourceInteractionObservation>();
  for (const observation of observations) {
    byKey.set(observation.semanticKey, observation);
  }
  return [...byKey.values()].sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}
