import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkStageMTask,
  finalizeStageM,
  prepareStageM,
  queryStageM,
  type StageMFinalizeResult,
  type StageMPrepareResult,
  type StageMQuery
} from "./stagem/index.ts";
import { HomeGraphIndexError } from "./source-index/homegraph.ts";

export const STAGEM_USAGE = `Usage:
  npm run stagem -- prepare --utg <workspace> --source <project> --output <run> \\
    --case-id <id> --application <module> --configuration <name> [--homegraph <db>] \\
    [--reqgen-root <path>] [--max-areas-per-shard <n>] [--max-candidates-per-shard <n>]
  npm run stagem -- query --input <run> --task <id> --area <area-ref>
  npm run stagem -- query --input <run> --task <id> --candidate <candidate-key>
  npm run stagem -- query --input <run> --task <id> --source <path> --start <line> --end <line>
  npm run stagem -- check-task --input <run> --task <id>
  npm run stagem -- finalize --input <run>

prepare/finalize are pure Node workflows. They consume an already completed UTG
workspace and never invoke Android, Gradle, Lint, JDK/SDK, Python, or UTG itself.
Review tasks contain one Area and at most 12 candidates by default (one Control
ReviewUnit remains atomic); changing either configured limit
changes the input fingerprint, so outputs prepared with different limits are not reusable.

HomeGraph and scanner are deterministic evidence providers, not prepare gates.
When either provider fails, StageM records the reason and still creates one
Agent reconciliation task for every Area. Vue/JS/TS sources referenced by the
UTG remain available to Agent source queries.
`;

export class StageMCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StageMCliUsageError";
  }
}

export type ParsedStageMArguments =
  | {
    readonly command: "prepare";
    readonly options: {
      readonly caseId: string;
      readonly applicationModule: string;
      readonly configuration: string;
      readonly utgWorkspace: string;
      readonly sourceRoot: string;
      readonly outputDirectory: string;
      readonly homeGraphDatabase?: string;
      readonly reqgenRoot?: string;
      readonly maxAreasPerShard?: number;
      readonly maxCandidatesPerShard?: number;
    };
  }
  | {
    readonly command: "query";
    readonly options: {
      readonly inputDirectory: string;
      readonly taskId: string;
      readonly query: StageMQuery;
    };
  }
  | {
    readonly command: "check-task";
    readonly inputDirectory: string;
    readonly taskId: string;
  }
  | { readonly command: "finalize"; readonly inputDirectory: string };

interface StageMCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface StageMCliDependencies {
  readonly prepareStageM: typeof prepareStageM;
  readonly queryStageM: typeof queryStageM;
  readonly checkStageMTask: typeof checkStageMTask;
  readonly finalizeStageM: typeof finalizeStageM;
}

const defaultDependencies: StageMCliDependencies = {
  prepareStageM,
  queryStageM,
  checkStageMTask,
  finalizeStageM
};

const defaultIo: StageMCliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
};

function optionMap(values: readonly string[]): ReadonlyMap<string, string> {
  if (values.length % 2 !== 0) {
    throw new StageMCliUsageError(`Option ${values.at(-1) ?? ""} has no value`);
  }
  const result = new Map<string, string>();
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    const value = values[index + 1];
    if (!key?.startsWith("--") || !value || value.startsWith("--")) {
      throw new StageMCliUsageError(`Invalid option pair: ${key ?? ""}`);
    }
    if (result.has(key)) throw new StageMCliUsageError(`Duplicate option ${key}`);
    result.set(key, value);
  }
  return result;
}

function rejectUnknown(
  values: ReadonlyMap<string, string>,
  allowed: readonly string[]
): void {
  const supported = new Set(allowed);
  const unknown = [...values.keys()].filter((key) => !supported.has(key));
  if (unknown.length > 0) {
    throw new StageMCliUsageError(`Unknown option(s): ${unknown.join(", ")}`);
  }
}

function required(values: ReadonlyMap<string, string>, key: string): string {
  const value = values.get(key)?.trim();
  if (!value) throw new StageMCliUsageError(`Missing required option ${key}`);
  return value;
}

function positiveInteger(
  values: ReadonlyMap<string, string>,
  key: string
): number | undefined {
  const value = values.get(key);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new StageMCliUsageError(`${key} must be a positive integer`);
  }
  return parsed;
}

function parsePrepare(values: ReadonlyMap<string, string>): ParsedStageMArguments {
  rejectUnknown(values, [
    "--utg",
    "--source",
    "--output",
    "--case-id",
    "--application",
    "--configuration",
    "--homegraph",
    "--reqgen-root",
    "--max-areas-per-shard",
    "--max-candidates-per-shard"
  ]);
  const homeGraph = values.get("--homegraph")?.trim();
  const explicitReqgenRoot = values.get("--reqgen-root")?.trim();
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const reqgenRoot = explicitReqgenRoot ?? join(moduleDir, "..");
  const maxAreasPerShard = positiveInteger(values, "--max-areas-per-shard");
  const maxCandidatesPerShard = positiveInteger(
    values,
    "--max-candidates-per-shard"
  );
  return {
    command: "prepare",
    options: {
      caseId: required(values, "--case-id"),
      applicationModule: required(values, "--application"),
      configuration: required(values, "--configuration"),
      utgWorkspace: resolve(required(values, "--utg")),
      sourceRoot: resolve(required(values, "--source")),
      outputDirectory: resolve(required(values, "--output")),
      ...(homeGraph ? { homeGraphDatabase: resolve(homeGraph) } : {}),
      reqgenRoot: resolve(reqgenRoot),
      ...(maxAreasPerShard ? { maxAreasPerShard } : {}),
      ...(maxCandidatesPerShard ? { maxCandidatesPerShard } : {})
    }
  };
}

function parseQuery(values: ReadonlyMap<string, string>): ParsedStageMArguments {
  rejectUnknown(values, [
    "--input",
    "--task",
    "--area",
    "--candidate",
    "--source",
    "--start",
    "--end"
  ]);
  const selectors = ["--area", "--candidate", "--source"].filter((key) =>
    values.has(key)
  );
  if (selectors.length !== 1) {
    throw new StageMCliUsageError(
      "query requires exactly one of --area, --candidate, or --source"
    );
  }
  let query: StageMQuery;
  if (selectors[0] === "--area") {
    query = { kind: "area", areaRef: required(values, "--area") };
  } else if (selectors[0] === "--candidate") {
    query = {
      kind: "candidate",
      candidateKey: required(values, "--candidate")
    };
  } else {
    const startLine = positiveInteger(values, "--start");
    const endLine = positiveInteger(values, "--end");
    if (!startLine || !endLine) {
      throw new StageMCliUsageError("--source requires --start and --end");
    }
    query = {
      kind: "source",
      path: required(values, "--source"),
      startLine,
      endLine
    };
  }
  return {
    command: "query",
    options: {
      inputDirectory: resolve(required(values, "--input")),
      taskId: required(values, "--task"),
      query
    }
  };
}

export function parseStageMArguments(argv: readonly string[]): ParsedStageMArguments {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const command = args[0];
  const values = optionMap(args.slice(1));
  if (command === "prepare") return parsePrepare(values);
  if (command === "query") return parseQuery(values);
  if (command === "check-task") {
    rejectUnknown(values, ["--input", "--task"]);
    return {
      command: "check-task",
      inputDirectory: resolve(required(values, "--input")),
      taskId: required(values, "--task")
    };
  }
  if (command === "finalize") {
    rejectUnknown(values, ["--input"]);
    return {
      command,
      inputDirectory: resolve(required(values, "--input"))
    };
  }
  throw new StageMCliUsageError(`Unknown StageM command: ${command ?? ""}`);
}

function prepareMessage(result: StageMPrepareResult): string {
  return `StageM prepared: ${result.outputDirectory}\n` +
    `Areas=${result.manifest.counts.utgAreas}, links=${result.manifest.counts.utgLinks}, ` +
    `candidates=${result.manifest.counts.candidates}, ` +
    `review tasks=${result.manifest.counts.shards}, ` +
    `Area tasks=${result.manifest.counts.areaTasks}\n` +
    `Providers: HomeGraph=${result.manifest.providers.homeGraph.status}, ` +
    `scanner=${result.manifest.providers.scanner.status}\n` +
    `Pending reviews: ${result.pendingShardIds.length}; ` +
    `pending Area tasks: ${result.pendingAreaTaskIds.length}\n`;
}

function finalizeMessage(result: StageMFinalizeResult): string {
  const quality = result.report.semanticCompleteness === "incomplete-known"
    ? "incomplete-known (published; Stage 2 may continue; report the limitations)"
    : result.report.semanticCompleteness ?? "unknown";
  return `StageM finalized: ${result.outputDirectory}\n` +
    `Quality: ${quality}\n` +
    `Areas=${result.statistics.areas}, links=${result.statistics.utgLinks}, ` +
    `features=${result.statistics.visibleFeatures}\n`;
}

export async function runStageMCli(
  argv: readonly string[],
  dependencies: StageMCliDependencies = defaultDependencies,
  io: StageMCliIo = defaultIo
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(STAGEM_USAGE);
    return 0;
  }
  let parsed: ParsedStageMArguments;
  try {
    parsed = parseStageMArguments(argv);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${STAGEM_USAGE}`);
    return 2;
  }
  try {
    if (parsed.command === "prepare") {
      io.stdout(prepareMessage(await dependencies.prepareStageM(parsed.options)));
    } else if (parsed.command === "query") {
      const result = await dependencies.queryStageM(parsed.options);
      io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    } else if (parsed.command === "check-task") {
      const result = await dependencies.checkStageMTask(
        parsed.inputDirectory,
        parsed.taskId
      );
      io.stdout(`Interaction task output is valid: ${result.outputPath}\n`);
    } else {
      io.stdout(finalizeMessage(await dependencies.finalizeStageM({
        inputDirectory: parsed.inputDirectory
      })));
    }
    return 0;
  } catch (error) {
    if (error instanceof HomeGraphIndexError) {
      const details = error.details.length > 0
        ? `\n${error.details.map((detail) => `- ${detail}`).join("\n")}`
        : "";
      io.stderr(
        `StageM ${parsed.command} failed [${error.code}]: ${error.message}${details}\n`
      );
    } else {
      io.stderr(`StageM ${parsed.command} failed: ${
        error instanceof Error ? error.message : String(error)
      }\n`);
    }
    return 1;
  }
}

const isDirectExecution = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  process.exitCode = await runStageMCli(process.argv.slice(2));
}
