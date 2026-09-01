import type { JsonValue, SourceLocation } from "../contracts/common.ts";

export interface AndroidResourceSourceInput {
  readonly path: string;
  readonly source: string;
}

interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: XmlElement[];
  readonly text: string[];
  readonly orderedContent: (string | XmlElement)[];
  readonly startOffset: number;
  endOffset: number;
}

interface ResourceDefinition {
  readonly type: string;
  readonly name: string;
  readonly configuration: string;
  readonly rawValue: JsonValue;
  readonly evidence: SourceLocation;
}

export interface ResolvedAndroidResource {
  readonly status: "resolved";
  readonly resourceType: string;
  readonly resourceName: string;
  readonly configuration: "base";
  readonly value: JsonValue;
  readonly evidence: readonly [SourceLocation, ...SourceLocation[]];
}

export interface UnresolvedAndroidResource {
  readonly status: "unresolved";
  readonly resourceType: string;
  readonly resourceName: string;
  readonly reasonCode:
    | "RESOURCE_NOT_FOUND"
    | "RESOURCE_CONFIGURATION_UNRESOLVED"
    | "RESOURCE_DEFINITION_CONFLICT"
    | "RESOURCE_REFERENCE_CYCLE"
    | "RESOURCE_VALUE_UNSUPPORTED";
  readonly message: string;
  readonly evidence: readonly SourceLocation[];
}

export type AndroidResourceResolution =
  | ResolvedAndroidResource
  | UnresolvedAndroidResource;

export interface AndroidResourceResolver {
  resolve(reference: string): AndroidResourceResolution;
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseAttributes(raw: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const name = /^<\/?\s*[^\s/>]+/u.exec(raw)?.[0] ?? "";
  const body = raw.slice(name.length).replace(/\/?>\s*$/u, "");
  const pattern = /([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/gu;
  for (const match of body.matchAll(pattern)) {
    const key = match[1];
    const quoted = match[2];
    if (!key || !quoted) continue;
    result[key] = decodeXml(quoted.slice(1, -1));
  }
  return result;
}

function xmlTree(source: string): XmlElement {
  const document: XmlElement = {
    name: "#document",
    attributes: {},
    children: [],
    text: [],
    orderedContent: [],
    startOffset: 0,
    endOffset: source.length
  };
  const stack: XmlElement[] = [document];
  const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>|[^<]+/gu;
  for (const match of source.matchAll(tokens)) {
    const raw = match[0];
    const offset = match.index;
    if (offset === undefined || !raw || raw.startsWith("<!--") || raw.startsWith("<?")) {
      continue;
    }
    if (raw.startsWith("<![CDATA[")) {
      const value = raw.slice(9, -3);
      stack.at(-1)?.text.push(value);
      stack.at(-1)?.orderedContent.push(value);
      continue;
    }
    if (raw.startsWith("</")) {
      if (stack.length > 1) {
        const element = stack.pop();
        if (element) element.endOffset = offset + raw.length;
      }
      continue;
    }
    if (raw.startsWith("<!")) continue;
    if (raw.startsWith("<")) {
      const name = /^<\s*([^\s/>]+)/u.exec(raw)?.[1];
      if (!name) continue;
      const element: XmlElement = {
        name,
        attributes: parseAttributes(raw),
        children: [],
        text: [],
        orderedContent: [],
        startOffset: offset,
        endOffset: offset + raw.length
      };
      stack.at(-1)?.children.push(element);
      stack.at(-1)?.orderedContent.push(element);
      if (!/\/\s*>$/u.test(raw)) stack.push(element);
      continue;
    }
    stack.at(-1)?.text.push(raw);
    stack.at(-1)?.orderedContent.push(raw);
  }
  return document;
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function elementText(element: XmlElement): string {
  return element.orderedContent.map((item) =>
    typeof item === "string" ? decodeXml(item) : elementText(item)
  ).join("").trim();
}

function scalar(type: string, value: string): JsonValue {
  const trimmed = value.trim();
  if (type === "bool" && /^(?:true|false)$/u.test(trimmed)) {
    return trimmed === "true";
  }
  if (type === "integer" && /^-?\d+$/u.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function resourceDirectory(path: string): string | undefined {
  return /(?:^|\/)res\/(values(?:-[^/]+)?)\//u.exec(
    path.replaceAll("\\", "/")
  )?.[1];
}

function definitions(inputs: readonly AndroidResourceSourceInput[]): ResourceDefinition[] {
  const result: ResourceDefinition[] = [];
  for (const input of [...inputs].sort((left, right) =>
    left.path.localeCompare(right.path, "en")
  )) {
    const directory = resourceDirectory(input.path);
    if (!directory) continue;
    const root = xmlTree(input.source).children.find((element) =>
      element.name.split(":").at(-1) === "resources"
    );
    if (!root) continue;
    for (const element of root.children) {
      const localName = element.name.split(":").at(-1) ?? element.name;
      const name = element.attributes.name?.trim();
      const declaredType = element.attributes.type?.trim();
      const type = localName === "item" ? declaredType : localName;
      if (!name || !type) continue;
      let rawValue: JsonValue;
      if (/^(?:array|string-array|integer-array)$/u.test(type)) {
        rawValue = element.children
          .filter((child) => child.name.split(":").at(-1) === "item")
          .map((item) => scalar(type === "integer-array" ? "integer" : "string", elementText(item)));
      } else if (/^(?:string|bool|integer)$/u.test(type)) {
        rawValue = scalar(type, elementText(element));
      } else {
        continue;
      }
      const normalizedPath = input.path.replaceAll("\\", "/");
      result.push({
        type: type === "string-array" || type === "integer-array" ? "array" : type,
        name,
        configuration: directory === "values" ? "base" : directory.slice("values-".length),
        rawValue,
        evidence: {
          sourceKind: "resource",
          path: normalizedPath,
          anchor: `resource:${type}/${name}:${directory}`,
          range: {
            startLine: lineAt(input.source, element.startOffset),
            endLine: lineAt(input.source, element.endOffset)
          }
        }
      });
    }
  }
  return result;
}

function referenceIdentity(reference: string): {
  readonly type: string;
  readonly name: string;
} | undefined {
  const match = /^@(?:[A-Za-z_][\w.]*:)?([A-Za-z_][\w]*)\/([A-Za-z_][\w.]*)$/u
    .exec(reference.trim());
  return match?.[1] && match[2] ? { type: match[1], name: match[2] } : undefined;
}

function jsonKey(value: JsonValue): string {
  return JSON.stringify(value, (_key, child) =>
    child !== null && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => a.localeCompare(b, "en")))
      : child
  );
}

function uniqueEvidence(values: readonly SourceLocation[]): SourceLocation[] {
  return [...new Map(values.map((item) => [JSON.stringify([
    item.path,
    item.anchor,
    item.range
  ]), item])).values()];
}

/**
 * Pure-Node resolver for the source-declared base values resource set. It does
 * not emulate Gradle resource merging: qualifier-only or conflicting base
 * definitions stay explicit unresolved facts instead of choosing arbitrarily.
 */
export function createAndroidResourceResolver(
  inputs: readonly AndroidResourceSourceInput[]
): AndroidResourceResolver {
  const byIdentity = new Map<string, ResourceDefinition[]>();
  for (const item of definitions(inputs)) {
    const key = `${item.type}/${item.name}`;
    const group = byIdentity.get(key) ?? [];
    group.push(item);
    byIdentity.set(key, group);
  }

  const resolveIdentity = (
    type: string,
    name: string,
    stack: readonly string[]
  ): AndroidResourceResolution => {
    const key = `${type}/${name}`;
    if (stack.includes(key)) {
      return {
        status: "unresolved",
        resourceType: type,
        resourceName: name,
        reasonCode: "RESOURCE_REFERENCE_CYCLE",
        message: `Resource reference cycle: ${[...stack, key].join(" -> ")}`,
        evidence: []
      };
    }
    const candidates = byIdentity.get(key) ?? [];
    if (candidates.length === 0) {
      return {
        status: "unresolved",
        resourceType: type,
        resourceName: name,
        reasonCode: "RESOURCE_NOT_FOUND",
        message: `Resource ${key} is not declared in source values directories`,
        evidence: []
      };
    }
    const base = candidates.filter((candidate) => candidate.configuration === "base");
    if (base.length === 0) {
      return {
        status: "unresolved",
        resourceType: type,
        resourceName: name,
        reasonCode: "RESOURCE_CONFIGURATION_UNRESOLVED",
        message: `Resource ${key} has no unqualified base definition`,
        evidence: candidates.map((item) => item.evidence)
      };
    }

    const resolveValue = (raw: JsonValue): {
      readonly status: "resolved";
      readonly value: JsonValue;
      readonly evidence: readonly SourceLocation[];
    } | UnresolvedAndroidResource => {
      if (typeof raw === "string") {
        const nested = referenceIdentity(raw);
        if (!nested) return { status: "resolved", value: raw, evidence: [] };
        const resolved = resolveIdentity(nested.type, nested.name, [...stack, key]);
        return resolved.status === "resolved"
          ? { status: "resolved", value: resolved.value, evidence: resolved.evidence }
          : resolved;
      }
      if (Array.isArray(raw)) {
        const values: JsonValue[] = [];
        const evidence: SourceLocation[] = [];
        for (const item of raw) {
          const resolved = resolveValue(item);
          if (resolved.status === "unresolved") return resolved;
          values.push(resolved.value);
          evidence.push(...resolved.evidence);
        }
        return { status: "resolved", value: values, evidence };
      }
      if (raw === null || typeof raw === "boolean" || typeof raw === "number") {
        return { status: "resolved", value: raw, evidence: [] };
      }
      return {
        status: "unresolved",
        resourceType: type,
        resourceName: name,
        reasonCode: "RESOURCE_VALUE_UNSUPPORTED",
        message: `Resource ${key} has an unsupported structured value`,
        evidence: base.map((item) => item.evidence)
      };
    };

    const resolved = base.map((candidate) => ({
      candidate,
      result: resolveValue(candidate.rawValue)
    }));
    const failed = resolved.find((item) => item.result.status === "unresolved");
    if (failed?.result.status === "unresolved") {
      return {
        ...failed.result,
        evidence: uniqueEvidence([
          ...base.map((item) => item.evidence),
          ...failed.result.evidence
        ])
      };
    }
    const values = new Map(resolved.map((item) => [
      jsonKey(item.result.status === "resolved" ? item.result.value : null),
      item.result
    ]));
    if (values.size !== 1) {
      return {
        status: "unresolved",
        resourceType: type,
        resourceName: name,
        reasonCode: "RESOURCE_DEFINITION_CONFLICT",
        message: `Resource ${key} has conflicting unqualified definitions`,
        evidence: base.map((item) => item.evidence)
      };
    }
    const selected = values.values().next().value;
    if (!selected || selected.status !== "resolved") {
      throw new Error(`Resolved resource ${key} has no selected value`);
    }
    const evidence = uniqueEvidence([
      ...base.map((item) => item.evidence),
      ...selected.evidence
    ]);
    return {
      status: "resolved",
      resourceType: type,
      resourceName: name,
      configuration: "base",
      value: selected.value,
      evidence: evidence as [SourceLocation, ...SourceLocation[]]
    };
  };

  return {
    resolve(reference: string): AndroidResourceResolution {
      const identity = referenceIdentity(reference);
      if (!identity) {
        return {
          status: "unresolved",
          resourceType: "literal",
          resourceName: reference,
          reasonCode: "RESOURCE_VALUE_UNSUPPORTED",
          message: `Not an Android resource reference: ${reference}`,
          evidence: []
        };
      }
      return resolveIdentity(identity.type, identity.name, []);
    }
  };
}
