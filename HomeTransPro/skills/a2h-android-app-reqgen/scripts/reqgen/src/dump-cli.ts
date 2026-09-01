import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  dumpAreaGraph,
  dumpDiagnostics,
  dumpGapAudit,
  dumpReqModel
} from "./dump/index.ts";
import type {
  AreaGraphView,
  AreaGraphDocument,
  ArtifactKind,
  Diagnostic,
  GapAuditArtifact,
  NameTraceabilityArtifact,
  ReqModelArtifact,
  RunArtifact,
  SourceFactsArtifact
} from "./contracts/index.ts";
import { isAreaGraphDocument, withAreaGraphFlatViews } from "./contracts/index.ts";
import { sha256Text } from "./pipeline/output.ts";
import { evidenceForArtifact, renderSourceCov } from "./source-cov/index.ts";

export const DUMP_USAGE = `Usage:
  npm run dump -- --input <completed-stagem-directory> [--source <source-project-root>]

Reads the finalized StageM JSON artifacts and writes a human-readable
recursive tree dump next to each artifact this tool knows how to render:
  area-graph.json  -> area-graph.dump.txt
  req-model.json   -> req-model.dump.txt
  gap-audit.json   -> gap-audit.dump.txt
  diagnostics.json -> diagnostics.dump.txt

Every dumped JSON is verified against the sha256 recorded in run-report.json
before being rendered; a missing report or a hash mismatch fails the run
instead of dumping unverified data. An artifact the report does not record is
silently skipped, not an error.
`;

export class DumpCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DumpCliError";
  }
}

function parseAreaGraphDocument(text: string): AreaGraphDocument {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new DumpCliError("area-graph.json is not valid JSON");
  }
  if (!isAreaGraphDocument(value)) {
    throw new DumpCliError("area-graph.json has an unsupported v2 envelope");
  }
  return value;
}

interface DumpableArtifact {
  readonly kind: ArtifactKind;
  readonly filename: string;
  readonly dumpFilename: string;
  /** `areaGraph`/`sourceFacts`/`nameTraceability` are the same run's
   * area-graph.json / source-facts.json / name-traceability.json,
   * when recorded (undefined otherwise); req-model uses all three (areaGraph
   * for exact Area/Control/Action identity, see dump/dump.ts), area-graph
   * uses sourceFacts/nameTraceability, gap-audit only sourceFacts. */
  readonly dump: (
    text: string,
    areaGraph: AreaGraphView | undefined,
    sourceFacts: SourceFactsArtifact | undefined,
    nameTraceability: NameTraceabilityArtifact | undefined
  ) => string;
}

const DUMPABLE_ARTIFACTS: readonly DumpableArtifact[] = [
  {
    kind: "area-graph",
    filename: "area-graph.json",
    dumpFilename: "area-graph.dump.txt",
    dump: (text, _areaGraph, sourceFacts, nameTraceability) =>
      dumpAreaGraph(
        withAreaGraphFlatViews(parseAreaGraphDocument(text)),
        sourceFacts,
        nameTraceability
      )
  },
  {
    kind: "req-model",
    filename: "req-model.json",
    dumpFilename: "req-model.dump.txt",
    dump: (text, areaGraph, sourceFacts, nameTraceability) =>
      dumpReqModel(JSON.parse(text) as ReqModelArtifact, areaGraph, sourceFacts, nameTraceability)
  },
  {
    kind: "gap-audit",
    filename: "gap-audit.json",
    dumpFilename: "gap-audit.dump.txt",
    dump: (text, _areaGraph, sourceFacts) => dumpGapAudit(JSON.parse(text) as GapAuditArtifact, sourceFacts)
  },
  {
    kind: "diagnostics",
    filename: "diagnostics.json",
    dumpFilename: "diagnostics.dump.txt",
    dump: (text) => dumpDiagnostics(JSON.parse(text) as readonly Diagnostic[])
  }
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface ArtifactReport {
  readonly artifacts: readonly RunArtifact[];
  readonly filename: "run-report.json";
}

async function readArtifactReport(inputDirectory: string): Promise<ArtifactReport> {
  const filename = "run-report.json";
  let text: string;
  try {
    text = await readFile(join(inputDirectory, filename), "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    throw new DumpCliError(
      `${inputDirectory} does not contain run-report.json; ` +
      "dump requires a finalized StageM run so its JSON can be hash-verified."
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new DumpCliError(`${filename} is not valid JSON`);
  }
  if (!isRecord(value) || !Array.isArray(value.artifacts)) {
    throw new DumpCliError(`${filename} has an unsupported envelope`);
  }
  return { artifacts: value.artifacts as unknown as readonly RunArtifact[], filename };
}

async function writeDumpFile(
  directory: string,
  filename: string,
  content: string
): Promise<void> {
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  const target = join(root, filename);
  const normalized = content.endsWith("\n") ? content : `${content}\n`;
  const temporary = join(root, `.${filename}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(temporary, normalized, { encoding: "utf8", flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export interface DumpCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const defaultIo: DumpCliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
};

function parseDumpArguments(argv: readonly string[]): { readonly input: string; readonly source?: string } {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) {
      throw new DumpCliError(`Unexpected argument: ${token}`);
    }
    const name = token.slice(2);
    if (name !== "input" && name !== "source") {
      throw new DumpCliError(`Unknown option: --${name}`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new DumpCliError(`Option requires a value: --${name}`);
    }
    values.set(name, value);
    index += 1;
  }
  const input = values.get("input");
  if (input === undefined) {
    throw new DumpCliError("Missing required option: --input");
  }
  const source = values.get("source");
  return { input: resolve(input), ...(source ? { source: resolve(source) } : {}) };
}

async function sourceFiles(root: string, paths: ReadonlySet<string>): Promise<readonly { path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for (const path of paths) {
    try {
      files.push({ path, text: await readFile(join(root, path), "utf8") });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return files;
}

/** Reads+hash-verifies one artifact recorded in run-report.json; returns
 * undefined only when that run never recorded it (skip case). */
async function readVerifiedArtifact(
  inputDirectory: string,
  report: ArtifactReport,
  kind: ArtifactKind,
  filename: string
): Promise<string | undefined> {
  const recorded = report.artifacts.find(
    (candidate) => candidate.kind === kind && candidate.relativePath === filename
  );
  if (recorded === undefined) return undefined;
  let text: string;
  try {
    text = await readFile(join(inputDirectory, filename), "utf8");
  } catch (error) {
    throw new DumpCliError(
      `${report.filename} records ${filename} but it is missing from ${inputDirectory}`
    );
  }
  if (recorded.sha256 !== sha256Text(text)) {
    throw new DumpCliError(
      `${filename} does not match the artifact hash recorded in ` +
      `${report.filename}; refusing to dump unverified data.`
    );
  }
  return text;
}

/** Dumps every finalized StageM JSON artifact this tool renders, trusting only what
 * run-report.json's `artifacts[]` manifest actually recorded: an artifact it
 * doesn't mention is skipped, an
 * artifact it mentions but whose file is missing or hash-mismatched fails
 * the run (unverified same-named files cannot be dumped). */
export async function runDump(inputDirectory: string, sourceRoot?: string): Promise<readonly string[]> {
  const report = await readArtifactReport(inputDirectory);
  const dumped: string[] = [];

  // area-graph.dump.txt and req-model.dump.txt additionally cross-reference
  // area-graph.json, source-facts.json, and name-traceability.json
  // (the same hash verification) when that run recorded them, so they
  // can render each entity's Symbol and @Anchor (DEVELOPER.md) — req-model
  // resolves Area/Control/Action identity from the exact same graph objects
  // area-graph's own dump uses (see dump/dump.ts); name-traceability's ranked
  // identity decision is preferred over the source-facts heuristic for
  // Area/Control when present.
  const areaGraphText = await readVerifiedArtifact(
    inputDirectory,
    report,
    "area-graph",
    "area-graph.json"
  );
  const areaGraph = areaGraphText !== undefined
    ? withAreaGraphFlatViews(parseAreaGraphDocument(areaGraphText))
    : undefined;

  const sourceFactsText = await readVerifiedArtifact(
    inputDirectory,
    report,
    "source-facts",
    "source-facts.json"
  );
  const sourceFacts = sourceFactsText !== undefined
    ? (JSON.parse(sourceFactsText) as SourceFactsArtifact)
    : undefined;

  const nameTraceabilityText = await readVerifiedArtifact(
    inputDirectory,
    report,
    "name-traceability",
    "name-traceability.json"
  );
  const nameTraceability = nameTraceabilityText !== undefined
    ? (JSON.parse(nameTraceabilityText) as NameTraceabilityArtifact)
    : undefined;

  for (const artifact of DUMPABLE_ARTIFACTS) {
    const text = await readVerifiedArtifact(inputDirectory, report, artifact.kind, artifact.filename);
    if (text === undefined) continue;
    await writeDumpFile(
      inputDirectory,
      artifact.dumpFilename,
      artifact.dump(text, areaGraph, sourceFacts, nameTraceability)
    );
    dumped.push(artifact.dumpFilename);
  }
  if (sourceRoot && sourceFacts) {
    const covables: { filename: string; artifact: unknown }[] = [
      { filename: "source-facts.json", artifact: sourceFacts },
      ...(areaGraph ? [{ filename: "area-graph.json", artifact: areaGraph }] : [])
    ];
    for (const artifact of DUMPABLE_ARTIFACTS.filter((item) => item.kind !== "area-graph")) {
      const text = await readVerifiedArtifact(inputDirectory, report, artifact.kind, artifact.filename);
      if (text !== undefined) covables.push({ filename: artifact.filename, artifact: JSON.parse(text) });
    }
    for (const covable of covables) {
      const evidence = evidenceForArtifact(covable.artifact, sourceFacts);
      const files = await sourceFiles(sourceRoot, new Set(evidence.map((item) => item.path)));
      const filename = covable.filename.replace(/\.json$/u, ".cov.txt");
      await writeDumpFile(inputDirectory, filename, renderSourceCov({
        artifact: covable.filename.replace(/\.json$/u, ""),
        caseId: sourceFacts.caseId,
        evidence,
        sourceFiles: files
      }));
      dumped.push(filename);
    }
  }
  return dumped;
}

export async function runDumpCli(
  argv: readonly string[],
  io: DumpCliIo = defaultIo
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(DUMP_USAGE);
    return 0;
  }
  let options: { readonly input: string; readonly source?: string };
  try {
    options = parseDumpArguments(argv);
  } catch (error) {
    io.stderr(
      `${error instanceof Error ? error.message : String(error)}\n\n${DUMP_USAGE}`
    );
    return 2;
  }

  try {
    const dumped = await runDump(options.input, options.source);
    if (dumped.length === 0) {
      io.stderr(
        "No dumpable StageM JSON artifacts (area-graph.json, req-model.json, " +
        `gap-audit.json, diagnostics.json) were recorded in ${options.input}\n`
      );
      return 1;
    }
    for (const filename of dumped) {
      io.stdout(`${join(options.input, filename)}\n`);
    }
    return 0;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const isDirectExecution = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  process.exitCode = await runDumpCli(process.argv.slice(2));
}
