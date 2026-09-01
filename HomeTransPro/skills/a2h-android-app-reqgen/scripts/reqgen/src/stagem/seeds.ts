import type {
  ImportedUtgLink,
  ImportedUtgNode,
  ImportedUtgTopology,
  UtgJsonValue
} from "../contracts/utg.ts";
import type {
  AreaSourceAnchor,
  InteractionAreaSeed
} from "../interaction-analysis/contracts.ts";

function isJsonObject(value: UtgJsonValue | undefined): value is {
  readonly [key: string]: UtgJsonValue;
} {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sourceAnchor(
  value: string | undefined,
  role: AreaSourceAnchor["role"],
  symbol?: string
): AreaSourceAnchor | undefined {
  if (!value) return undefined;
  const match = /^(.*):(\d+)$/u.exec(value.trim());
  const path = (match?.[1] ?? value).replaceAll("\\", "/");
  if (!/\.(?:java|kt|xml)$/u.test(path)) return undefined;
  return {
    path,
    ...(symbol ? { symbol } : {}),
    ...(match?.[2] ? { line: Number(match[2]) } : {}),
    role
  };
}

function rawSourceAnchor(
  value: UtgJsonValue | undefined,
  frozenSourcePaths: ReadonlySet<string>,
  symbol?: string
): AreaSourceAnchor | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  if (path.startsWith("/") || path.split("/").includes("..")) return undefined;
  if (!frozenSourcePaths.has(path)) return undefined;
  return {
    path,
    ...(symbol ? { symbol } : {}),
    role: "declaration"
  };
}

function linkAnchor(link: ImportedUtgLink): AreaSourceAnchor | undefined {
  const marker = link.trigger.lastIndexOf("@");
  if (marker < 0) return undefined;
  return sourceAnchor(link.trigger.slice(marker + 1), "utg-trigger");
}

function semanticGroup(node: ImportedUtgNode): string | undefined {
  for (const key of [
    "variant_of",
    "template_of",
    "embedded_in",
    "host_activity",
    "parent_id"
  ]) {
    const value: UtgJsonValue | undefined = node.raw[key];
    if (typeof value === "string" && value.trim()) return value;
    if (isJsonObject(value) && typeof value.id === "string" && value.id.trim()) {
      return value.id;
    }
  }
  return undefined;
}

function uniqueAnchors(values: readonly (AreaSourceAnchor | undefined)[]): AreaSourceAnchor[] {
  const byKey = new Map<string, AreaSourceAnchor>();
  for (const value of values) {
    if (!value) continue;
    byKey.set(JSON.stringify([value.path, value.line ?? 0, value.symbol ?? "", value.role]), value);
  }
  return [...byKey.values()].sort((left, right) =>
    `${left.path}:${left.line ?? 0}:${left.role}`.localeCompare(
      `${right.path}:${right.line ?? 0}:${right.role}`,
      "en"
    )
  );
}

export function interactionAreaSeeds(
  topology: ImportedUtgTopology,
  frozenSourcePaths: ReadonlySet<string> = new Set<string>()
): readonly InteractionAreaSeed[] {
  return topology.nodes.map((node) => {
    const outgoing = topology.links.filter((link) =>
      link.sourceAreaRef === node.id
    );
    // A link trigger belongs to the source UI. Treating an incoming trigger
    // as a target Area source anchor makes every destination look like it
    // owns the source page's control and explodes Agent ownership choices.
    const anchors = uniqueAnchors([
      sourceAnchor(node.declaredAt, "declaration", node.fqn ?? node.name),
      rawSourceAnchor(
        node.raw.source_file,
        frozenSourcePaths,
        node.fqn ?? node.name
      ),
      ...outgoing.map(linkAnchor)
    ]);
    return {
      areaRef: node.id,
      utgNodeId: node.id,
      kind: node.kind,
      sourceAnchors: anchors,
      outgoingLinks: outgoing.map((link) => ({
        edgeId: link.id,
        sourceAreaRef: link.sourceAreaRef,
        targetAreaRef: link.targetAreaRef,
        mechanism: link.mechanism,
        ...(link.trigger ? { trigger: link.trigger } : {}),
        ...(link.guard ? { guard: link.guard } : {})
      })),
      ...(semanticGroup(node) ? { semanticGroupRef: semanticGroup(node) } : {})
    };
  }).sort((left, right) => left.areaRef.localeCompare(right.areaRef, "en"));
}

/** Exact single-Area source files can bypass probabilistic ownership lookup. */
export function uniqueAreaBySourcePath(
  areas: readonly InteractionAreaSeed[]
): ReadonlyMap<string, string> {
  const owners = new Map<string, Set<string>>();
  for (const area of areas) {
    for (const anchor of area.sourceAnchors) {
      const path = anchor.path.replaceAll("\\", "/");
      const values = owners.get(path) ?? new Set<string>();
      values.add(area.areaRef);
      owners.set(path, values);
    }
  }
  return new Map([...owners.entries()].flatMap(([path, values]) =>
    values.size === 1 ? [[path, [...values][0] as string] as const] : []
  ));
}
