import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SourceLocation } from "../contracts/common.ts";
import type {
  AreaOwnershipMatch,
  AreaOwnershipQuery,
  CallbackTraceQuery,
  CallbackTraceResult,
  HomeGraphQuery,
  SourceEffectObservation
} from "../interaction-analysis/contracts.ts";
import { interactionFingerprint } from "../interaction-analysis/stable-key.ts";

const REQUIRED_SCHEMA_VERSION = 8;
const REQUIRED_EXTRACTION_VERSION = 24;
const REQUIRED_HOMEGRAPH_VERSION = "1.5.2";
const PRODUCTION_EXTENSIONS = new Set([".java", ".kt"]);
const IGNORED_DIRECTORIES = new Set([
  ".homegraph",
  ".git",
  ".gradle",
  "androidTest",
  "build",
  "node_modules",
  "test"
]);

interface FileRow {
  readonly path: string;
  readonly content_hash: string;
  readonly language: string;
  readonly errors: string | null;
}

interface NodeRow {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly qualified_name: string;
  readonly file_path: string;
  readonly language: string;
  readonly start_line: number;
  readonly end_line: number;
}

interface EdgeRow {
  readonly id: number;
  readonly source: string;
  readonly target: string;
  readonly line: number | null;
  readonly col: number | null;
}

export type ReceiverTargetCompatibility =
  | "compatible"
  | "incompatible"
  | "unknown";

const GENERIC_RECEIVER_NAMES = new Set([
  "activity",
  "adapter",
  "binding",
  "context",
  "db",
  "dialog",
  "fragment",
  "item",
  "listener",
  "this",
  "super",
  "view"
]);

function identifierTokens(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .split(/[^A-Za-z0-9]+/u)
    .map((part) => part.toLowerCase())
    .filter(Boolean);
}

function receiverLeaf(receiverHint: string): string | undefined {
  const normalized = receiverHint.trim().replace(/^(?:this|super)\./u, "");
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u.test(normalized)) {
    return undefined;
  }
  return normalized.split(".").at(-1);
}

export function receiverHintForCallLine(
  sourceLine: string | undefined,
  calleeName: string
): string | undefined {
  if (!sourceLine || !/^[A-Za-z_$][\w$]*$/u.test(calleeName)) return undefined;
  const pattern = new RegExp(
    `([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)\\s*\\.\\s*${calleeName}\\s*\\(`,
    "gu"
  );
  let result: string | undefined;
  for (const match of sourceLine.matchAll(pattern)) result = match[1];
  return result;
}

function targetOwnerLeaf(qualifiedName: string): string | undefined {
  const segments = qualifiedName.split("::");
  if (segments.length < 2) return undefined;
  return segments.at(-2)?.split(/[.$]/u).at(-1);
}

/**
 * HomeGraph can conservatively bind a virtual call such as
 * `inputDialog.show()` to an unrelated same-name override. A meaningful
 * syntax receiver gives us a deterministic rejection signal: `inputDialog`
 * may target `BaseMainInputDialog`, but not `ReceiveCouponDialog`.
 */
export function receiverTargetCompatibility(
  receiverHint: string | undefined,
  targetQualifiedName: string
): ReceiverTargetCompatibility {
  if (!receiverHint) return "unknown";
  const receiver = receiverLeaf(receiverHint);
  const target = targetOwnerLeaf(targetQualifiedName);
  if (!receiver || !target) return "unknown";
  const receiverTokens = identifierTokens(receiver);
  const targetTokens = identifierTokens(target);
  if (
    receiverTokens.length < 2 ||
    GENERIC_RECEIVER_NAMES.has(receiver.toLowerCase())
  ) return "unknown";
  const suffix = targetTokens.slice(-receiverTokens.length);
  return suffix.length === receiverTokens.length &&
    suffix.every((token, index) => token === receiverTokens[index])
    ? "compatible"
    : "incompatible";
}

export interface HomeGraphVerification {
  readonly databasePath: string;
  readonly schemaVersion: number;
  readonly indexedWithVersion: string;
  readonly indexedWithExtractionVersion: number;
  readonly indexState: "complete";
  readonly indexedFileCount: number;
  readonly productionSourceFileCount: number;
  readonly pendingReferenceCount: number;
  readonly failedReferenceCount: number;
  readonly fingerprint: string;
}

export interface OpenHomeGraphOptions {
  readonly sourceRoot: string;
  readonly databasePath?: string;
}

export class HomeGraphIndexError extends Error {
  readonly code: string;
  readonly details: readonly string[];

  constructor(code: string, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "HomeGraphIndexError";
    this.code = code;
    this.details = details;
  }
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizedRelativePath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//u, "");
  if (
    normalized.length === 0 ||
    isAbsolute(normalized) ||
    normalized.split("/").includes("..")
  ) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_PATH_INVALID",
      `HomeGraph contains a non-project-relative file path: ${path}`
    );
  }
  return normalized;
}

function extension(path: string): string {
  const filename = path.split("/").at(-1) ?? path;
  const separator = filename.lastIndexOf(".");
  return separator < 0 ? "" : filename.slice(separator);
}

async function productionSourceFiles(root: string): Promise<string[]> {
  const result: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile() && PRODUCTION_EXTENSIONS.has(extension(entry.name))) {
        result.push(relative(root, path).replaceAll("\\", "/"));
      }
    }
  };
  await visit(root);
  return result.sort((left, right) => left.localeCompare(right, "en"));
}

function requiredTables(database: DatabaseSync): void {
  const rows = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  ).all() as unknown as readonly { readonly name: string }[];
  const present = new Set(rows.map((row) => row.name));
  const missing = [
    "edges",
    "files",
    "nodes",
    "project_metadata",
    "schema_versions",
    "unresolved_refs"
  ].filter((table) => !present.has(table));
  if (missing.length > 0) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_SCHEMA_UNSUPPORTED",
      "HomeGraph database is missing required tables",
      missing
    );
  }
}

function metadata(database: DatabaseSync): ReadonlyMap<string, string> {
  const rows = database.prepare(
    "SELECT key, value FROM project_metadata ORDER BY key"
  ).all() as unknown as readonly {
    readonly key: string;
    readonly value: string;
  }[];
  return new Map(rows.map((row) => [row.key, row.value]));
}

function requiredMetadata(
  values: ReadonlyMap<string, string>,
  key: string
): string {
  const value = values.get(key)?.trim();
  if (!value) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_INCOMPLETE",
      `HomeGraph index is missing required metadata: ${key}`
    );
  }
  return value;
}

function integerMetadata(
  values: ReadonlyMap<string, string>,
  key: string
): number {
  const raw = requiredMetadata(values, key);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_INCOMPLETE",
      `HomeGraph index metadata ${key} is invalid: ${raw}`
    );
  }
  return value;
}

function fileIndexError(errors: string | null): string | undefined {
  const text = errors?.trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed) && parsed.length === 0) return undefined;
  } catch {
    // The raw value below is the most useful diagnostic for a malformed row.
  }
  return text;
}

/** Stable digest of every HomeGraph row that the StageM query adapter consumes. */
function semanticGraphFingerprint(database: DatabaseSync): string {
  const hash = createHash("sha256");
  const addRows = (label: string, sql: string): void => {
    hash.update(`${label}\n`, "utf8");
    for (const row of database.prepare(sql).iterate()) {
      hash.update(`${JSON.stringify(row)}\n`, "utf8");
    }
  };
  addRows("nodes", `
    SELECT id, kind, name, qualified_name, file_path, language,
           start_line, end_line
    FROM nodes
    WHERE kind IN ('function', 'method', 'class', 'interface', 'object')
    ORDER BY id
  `);
  addRows("calls", `
    SELECT id, source, target, line, col
    FROM edges
    WHERE kind = 'calls'
    ORDER BY id
  `);
  return hash.digest("hex");
}

async function verifyDatabase(
  database: DatabaseSync,
  sourceRoot: string,
  databasePath: string
): Promise<HomeGraphVerification> {
  requiredTables(database);
  const versionRow = database.prepare(
    "SELECT MAX(version) AS version FROM schema_versions"
  ).get() as unknown as { readonly version: number | null };
  const schemaVersion = versionRow.version ?? 0;
  if (schemaVersion < REQUIRED_SCHEMA_VERSION) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_SCHEMA_UNSUPPORTED",
      `HomeGraph schema ${schemaVersion} is older than required schema ${REQUIRED_SCHEMA_VERSION}`
    );
  }

  const metadataValues = metadata(database);
  const indexState = requiredMetadata(metadataValues, "index_state");
  if (indexState !== "complete") {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_INCOMPLETE",
      `HomeGraph index state is ${indexState}; expected complete`
    );
  }
  const indexedWithVersion = requiredMetadata(
    metadataValues,
    "indexed_with_version"
  );
  if (indexedWithVersion !== REQUIRED_HOMEGRAPH_VERSION) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_VERSION_UNSUPPORTED",
      `HomeGraph index was built with ${indexedWithVersion}; expected ${REQUIRED_HOMEGRAPH_VERSION}`
    );
  }
  const indexedWithExtractionVersion = integerMetadata(
    metadataValues,
    "indexed_with_extraction_version"
  );
  if (indexedWithExtractionVersion < REQUIRED_EXTRACTION_VERSION) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_EXTRACTION_STALE",
      `HomeGraph extraction version ${indexedWithExtractionVersion} is older than required version ${REQUIRED_EXTRACTION_VERSION}`
    );
  }
  const discoveredFileCount = integerMetadata(
    metadataValues,
    "index_files_discovered"
  );
  const accountedFileCount = integerMetadata(
    metadataValues,
    "index_files_accounted"
  );
  if (discoveredFileCount !== accountedFileCount) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_INCOMPLETE",
      `HomeGraph accounted for ${accountedFileCount}/${discoveredFileCount} discovered files`
    );
  }
  const referenceCounts = database.prepare(`
    SELECT
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
    FROM unresolved_refs
  `).get() as unknown as {
    readonly pending: number | null;
    readonly failed: number | null;
  };
  const pendingReferenceCount = referenceCounts.pending ?? 0;
  const failedReferenceCount = referenceCounts.failed ?? 0;
  if (pendingReferenceCount > 0) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_INCOMPLETE",
      `HomeGraph index still has ${pendingReferenceCount} pending reference(s)`
    );
  }

  const rows = database.prepare(
    "SELECT path, content_hash, language, errors FROM files ORDER BY path"
  ).all() as unknown as readonly FileRow[];
  if (rows.length === 0) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_EMPTY",
      "HomeGraph index contains no files"
    );
  }
  if (
    discoveredFileCount !== rows.length ||
    accountedFileCount !== rows.length
  ) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_INCOMPLETE",
      `HomeGraph metadata accounts for ${accountedFileCount}/${discoveredFileCount} files, but the index contains ${rows.length}`
    );
  }
  const stale: string[] = [];
  const indexedPaths = new Set<string>();
  for (const row of rows) {
    const path = normalizedRelativePath(row.path);
    indexedPaths.add(path);
    const indexError = fileIndexError(row.errors);
    if (indexError) {
      stale.push(`${path}: index error: ${indexError}`);
      continue;
    }
    try {
      const content = await readFile(join(sourceRoot, ...path.split("/")));
      const actual = sha256(content);
      if (actual !== row.content_hash) {
        stale.push(`${path}: content hash differs from HomeGraph index`);
      }
    } catch (error) {
      stale.push(
        `${path}: indexed source is unavailable (${error instanceof Error ? error.message : String(error)})`
      );
    }
  }
  const productionFiles = await productionSourceFiles(sourceRoot);
  for (const path of productionFiles) {
    if (!indexedPaths.has(path)) stale.push(`${path}: production source is not indexed`);
  }
  if (stale.length > 0) {
    throw new HomeGraphIndexError(
      "HOMEGRAPH_INDEX_STALE",
      `HomeGraph does not match the current source tree (${stale.length} issue(s))`,
      stale.slice(0, 100)
    );
  }

  const graphFingerprint = semanticGraphFingerprint(database);
  return {
    databasePath,
    schemaVersion,
    indexedWithVersion,
    indexedWithExtractionVersion,
    indexState: "complete",
    indexedFileCount: rows.length,
    productionSourceFileCount: productionFiles.length,
    pendingReferenceCount,
    failedReferenceCount,
    fingerprint: interactionFingerprint({
      graphFingerprint,
      schemaVersion,
      indexedWithVersion,
      indexedWithExtractionVersion,
      indexState,
      pendingReferenceCount,
      failedReferenceCount,
      files: rows.map((row) => [
        row.path,
        row.content_hash,
        row.language,
        fileIndexError(row.errors) ?? null
      ])
    })
  };
}

function chunks<T>(values: readonly T[], size = 300): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}

function leafSymbol(value: string): string {
  return value
    .replace(/\([^)]*\)$/u, "")
    .split(/(?:::|[.#/])/u)
    .at(-1)
    ?.trim() ?? value.trim();
}

function sourceKind(language: string): "kotlin" | "java" | "other" {
  return language === "kotlin" ? "kotlin" : language === "java" ? "java" : "other";
}

function locationFor(node: NodeRow, edge: EdgeRow): SourceLocation {
  const line = Math.max(1, edge.line ?? node.start_line);
  return {
    sourceKind: sourceKind(node.language),
    path: normalizedRelativePath(node.file_path),
    anchor: `homegraph-edge:${edge.id}`,
    range: {
      startLine: line,
      endLine: line,
      ...(edge.col !== null && edge.col >= 0
        ? { startColumn: edge.col + 1, endColumn: edge.col + 1 }
        : {})
    },
    symbol: node.qualified_name
  };
}

function semanticRoleFor(
  node: NodeRow
): SourceEffectObservation["semanticRole"] | undefined {
  const name = node.name.toLocaleLowerCase("en-US");
  const owner = node.qualified_name.toLocaleLowerCase("en-US");
  if (/^(?:navigate|push|startactivity|startactivityforresult)$/u.test(name)) {
    return "navigation";
  }
  if (
    /^(?:cancel|dismiss|dismissallowingstateloss|dismissnow|finish|finishaffinity|finishaftertransition|finishandremovetask|navigateup|onbackpressed|popbackstack|popbackstackimmediate|exitapp)$/u
      .test(name)
  ) {
    return "close-surface";
  }
  if (/^(?:toast|showtoast|snackbar|maketext)$/u.test(name)) {
    return "feedback";
  }
  if (
    /^(?:openurl|openuri|openbrowser|openurlbybrowser|launchurl)$/u.test(name)
  ) {
    return "external";
  }
  if (
    /(?:sharedpreferences|datastore|mmkv|mutable(?:stateflow|livedata|state))/u.test(owner) ||
    /^(?:encode|putboolean|putfloat|putint|putlong|putstring|setvalue|tryemit)$/u.test(name)
  ) {
    return "state-write";
  }
  if (
    /^(?:delete|download|favorite|pause|play|playnext|playprevious|remove|scan|share|sync|togglefavorite|changeplaystate)/u
      .test(name)
  ) {
    return "business-command";
  }
  if (/dialog|bottomsheet/u.test(owner) && name === "show") {
    return "show-surface";
  }
  return undefined;
}

export class HomeGraphIndex implements HomeGraphQuery {
  readonly sourceRoot: string;
  readonly databasePath: string;
  readonly verification: HomeGraphVerification;
  private readonly database: DatabaseSync;
  private readonly sourceLinesByPath =
    new Map<string, Promise<readonly string[]>>();

  private constructor(
    sourceRoot: string,
    databasePath: string,
    database: DatabaseSync,
    verification: HomeGraphVerification
  ) {
    this.sourceRoot = sourceRoot;
    this.databasePath = databasePath;
    this.database = database;
    this.verification = verification;
  }

  static async open(options: OpenHomeGraphOptions): Promise<HomeGraphIndex> {
    const sourceRoot = resolve(options.sourceRoot);
    const databasePath = resolve(
      options.databasePath ?? join(sourceRoot, ".homegraph", "homegraph.db")
    );
    let database: DatabaseSync;
    try {
      database = new DatabaseSync(databasePath, { readOnly: true });
    } catch (error) {
      throw new HomeGraphIndexError(
        "HOMEGRAPH_DATABASE_UNAVAILABLE",
        `Cannot open HomeGraph database at ${databasePath}`,
        [error instanceof Error ? error.message : String(error)]
      );
    }
    try {
      const verification = await verifyDatabase(database, sourceRoot, databasePath);
      return new HomeGraphIndex(sourceRoot, databasePath, database, verification);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  private sourceLines(path: string): Promise<readonly string[]> {
    const normalized = normalizedRelativePath(path);
    let pending = this.sourceLinesByPath.get(normalized);
    if (!pending) {
      pending = readFile(join(this.sourceRoot, normalized), "utf8")
        .then((source) => source.split(/\r?\n/u));
      this.sourceLinesByPath.set(normalized, pending);
    }
    return pending;
  }

  private nodesForSymbol(symbol: string, path?: string): NodeRow[] {
    const leaf = leafSymbol(symbol);
    if (leaf.length === 0) return [];
    const exactName = this.database.prepare(`
      SELECT id, kind, name, qualified_name, file_path, language,
             start_line, end_line
      FROM nodes
      WHERE kind IN ('function', 'method', 'class', 'interface', 'object')
        AND name = ?
      ORDER BY end_line - start_line, id
    `).all(leaf) as unknown as NodeRow[];
    const exactQualified = exactName.length > 0 || symbol === leaf
      ? []
      : this.database.prepare(`
        SELECT id, kind, name, qualified_name, file_path, language,
               start_line, end_line
        FROM nodes
        WHERE kind IN ('function', 'method', 'class', 'interface', 'object')
          AND qualified_name = ?
        ORDER BY end_line - start_line, id
      `).all(symbol) as unknown as NodeRow[];
    // HomeGraph stores every declaration's leaf in `name`, which has a
    // dedicated index. A leading-wildcard qualified-name scan turns each
    // callback lookup into a full 20k+ row table scan and adds minutes on a
    // real project; exact name/FQN lookups preserve the same declarations.
    const rows = exactName.length > 0 ? exactName : exactQualified;
    if (!path) return rows;
    const normalizedPath = normalizedRelativePath(path);
    const sameFile = rows.filter((row) =>
      normalizedRelativePath(row.file_path) === normalizedPath
    );
    return sameFile.length > 0 ? sameFile : rows;
  }

  private edges(direction: "incoming" | "outgoing", nodeIds: readonly string[]): EdgeRow[] {
    const result: EdgeRow[] = [];
    for (const batch of chunks(nodeIds)) {
      if (batch.length === 0) continue;
      const placeholders = batch.map(() => "?").join(",");
      const field = direction === "incoming" ? "target" : "source";
      result.push(...this.database.prepare(`
        SELECT id, source, target, line, col
        FROM edges
        WHERE kind = 'calls' AND ${field} IN (${placeholders})
        ORDER BY id
      `).all(...batch) as unknown as EdgeRow[]);
    }
    return result;
  }

  private nodesById(ids: readonly string[]): Map<string, NodeRow> {
    const result = new Map<string, NodeRow>();
    for (const batch of chunks(ids)) {
      if (batch.length === 0) continue;
      const placeholders = batch.map(() => "?").join(",");
      const rows = this.database.prepare(`
        SELECT id, kind, name, qualified_name, file_path, language,
               start_line, end_line
        FROM nodes WHERE id IN (${placeholders})
      `).all(...batch) as unknown as NodeRow[];
      rows.forEach((row) => result.set(row.id, row));
    }
    return result;
  }

  private nodesForCallSite(
    callSite: NonNullable<CallbackTraceQuery["callSite"]>
  ): NodeRow[] {
    const sourcePath = normalizedRelativePath(callSite.path);
    const rows = this.database.prepare(`
      SELECT DISTINCT target.id, target.kind, target.name,
             target.qualified_name, target.file_path, target.language,
             target.start_line, target.end_line
      FROM edges AS edge
      JOIN nodes AS source ON source.id = edge.source
      JOIN nodes AS target ON target.id = edge.target
      WHERE edge.kind = 'calls'
        AND source.file_path = ?
        AND target.name = ?
        AND edge.line BETWEEN ? AND ?
      ORDER BY target.end_line - target.start_line, target.id
    `).all(
      sourcePath,
      callSite.calleeName,
      callSite.startLine,
      callSite.endLine
    ) as unknown as NodeRow[];
    const classified = rows.map((row) => ({
      row,
      compatibility: receiverTargetCompatibility(
        callSite.receiverHint,
        row.qualified_name
      )
    }));
    const compatible = classified.filter((item) =>
      item.compatibility === "compatible"
    );
    if (compatible.length > 0) return compatible.map((item) => item.row);
    return classified
      .filter((item) => item.compatibility === "unknown")
      .map((item) => item.row);
  }

  async findAreaOwners(query: AreaOwnershipQuery): Promise<readonly AreaOwnershipMatch[]> {
    const seeds = this.nodesForSymbol(
      query.enclosingSymbol ?? query.callbackSymbol,
      query.path
    );
    const distanceByNode = new Map(seeds.map((node) => [node.id, 0]));
    const incomingCallSitesByNode = new Map<string, EdgeRow[]>();
    let frontier = seeds.map((node) => node.id);
    for (let depth = 1; depth <= 8 && frontier.length > 0; depth += 1) {
      const incoming = this.edges("incoming", frontier);
      const next: string[] = [];
      for (const edge of incoming) {
        const callSites = incomingCallSitesByNode.get(edge.source) ?? [];
        callSites.push(edge);
        incomingCallSitesByNode.set(edge.source, callSites);
        if (!distanceByNode.has(edge.source)) {
          distanceByNode.set(edge.source, depth);
          next.push(edge.source);
        }
      }
      frontier = next;
    }
    const nodes = this.nodesById([...distanceByNode.keys()]);
    const matches: AreaOwnershipMatch[] = [];
    for (const area of query.knownAreas) {
      let bestDistance = Number.POSITIVE_INFINITY;
      let bestQuality = 0;
      let bestReason = "";
      for (const anchor of area.sourceAnchors) {
        const anchorPath = normalizedRelativePath(anchor.path);
        for (const [id, distance] of distanceByNode) {
          const node = nodes.get(id);
          if (!node) continue;
          const pathMatches = normalizedRelativePath(node.file_path) === anchorPath;
          const symbolMatches = anchor.symbol !== undefined && (
            node.name === leafSymbol(anchor.symbol) ||
            node.qualified_name === anchor.symbol ||
            node.qualified_name.endsWith(`::${leafSymbol(anchor.symbol)}`)
          );
          const callSiteMatches = pathMatches && anchor.line !== undefined &&
            (incomingCallSitesByNode.get(id) ?? []).some((edge) =>
              edge.line !== null && Math.abs(edge.line - anchor.line!) <= 1
            );
          const quality = callSiteMatches ? 3 : symbolMatches ? 2 : pathMatches ? 1 : 0;
          if (
            quality > bestQuality ||
            (quality === bestQuality && quality > 0 && distance < bestDistance)
          ) {
            bestQuality = quality;
            bestDistance = distance;
            bestReason = callSiteMatches
              ? `HomeGraph reverse call site matches UTG source line in ${distance} hop(s)`
              : symbolMatches
                ? `HomeGraph reverse call path reaches UTG symbol in ${distance} hop(s)`
                : `HomeGraph reverse call path reaches UTG source file in ${distance} hop(s)`;
          }
        }
      }
      if (Number.isFinite(bestDistance)) {
        matches.push({
          areaRef: area.areaRef,
          confidence: bestQuality >= 2 && bestDistance <= 4 ? "high" : "medium",
          reason: bestReason
        });
      }
    }
    return matches.sort((left, right) => left.areaRef.localeCompare(right.areaRef, "en"));
  }

  async traceCallback(query: CallbackTraceQuery): Promise<CallbackTraceResult> {
    const seedNodes = query.callSite
      ? this.nodesForCallSite(query.callSite)
      : this.nodesForSymbol(query.callbackSymbol);
    const visited = new Set(seedNodes.map((node) => node.id));
    let frontier = [...visited];
    const effects = new Map<string, SourceEffectObservation>();
    let truncated = false;
    for (let depth = 0; depth < query.maxDepth && frontier.length > 0; depth += 1) {
      const outgoing = this.edges("outgoing", frontier);
      const targets = this.nodesById(outgoing.map((edge) => edge.target));
      const sources = this.nodesById(outgoing.map((edge) => edge.source));
      const linesByPath = new Map(await Promise.all(
        [...new Set([...sources.values()].map((node) => node.file_path))]
          .map(async (path) => [path, await this.sourceLines(path)] as const)
      ));
      const next: string[] = [];
      for (const edge of outgoing) {
        const target = targets.get(edge.target);
        const source = sources.get(edge.source);
        if (!target || !source) continue;
        const receiverHint = edge.line === null
          ? undefined
          : receiverHintForCallLine(
              linesByPath.get(source.file_path)?.[edge.line - 1],
              target.name
            );
        if (
          receiverTargetCompatibility(receiverHint, target.qualified_name) ===
            "incompatible"
        ) continue;
        const role = semanticRoleFor(target);
        if (role) {
          const semanticKey = `homegraph:call:${edge.id}:${target.qualified_name}`;
          const location = locationFor(source, edge);
          effects.set(semanticKey, {
            semanticKey,
            source: "homegraph",
            calleeOwner: target.qualified_name.includes("::")
              ? target.qualified_name.slice(0, target.qualified_name.lastIndexOf("::"))
              : target.qualified_name,
            calleeName: target.name,
            semanticRole: role,
            description: `调用 ${target.qualified_name}`,
            evidence: [location]
          });
        }
        if (!visited.has(edge.target)) {
          if (visited.size >= query.maxVisitedSymbols) {
            truncated = true;
            continue;
          }
          visited.add(edge.target);
          next.push(edge.target);
        }
      }
      frontier = next;
    }
    if (frontier.length > 0) truncated = true;
    return {
      effects: [...effects.values()].sort((left, right) =>
        left.semanticKey.localeCompare(right.semanticKey, "en")
      ),
      truncated,
      visitedSymbols: visited.size
    };
  }
}

export async function openHomeGraphIndex(
  options: OpenHomeGraphOptions
): Promise<HomeGraphIndex> {
  return HomeGraphIndex.open(options);
}
