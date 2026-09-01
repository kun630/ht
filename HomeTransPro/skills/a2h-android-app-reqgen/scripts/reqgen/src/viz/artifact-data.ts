import type {
  AreaGraphArtifactView,
  DumpStructureRow,
  SourceAnchor,
  SourceCoverageFile
} from "./contracts.js";

export type {
  AreaGraphArtifactView,
  DumpStructureRow,
  SourceAnchor,
  SourceCoverageFile
} from "./contracts.js";

interface MutableCoverageFile {
  path: string;
  covered: number;
  source: number;
  percent: string;
  lines: number[];
}

interface ParsedCoverage {
  readonly covered: number;
  readonly source: number;
  readonly percent: string;
  readonly files: readonly SourceCoverageFile[];
}

const SUMMARY_PATTERN =
  /^Summary: covered=(\d+) \/ source=(\d+) \(([^)]+)\)$/u;
const FILE_PATTERN =
  /^ {4}(.+): covered=(\d+) \/ source=(\d+) \(([^)]+)\)$/u;
const COVERED_LINES_PATTERN = /^ {6}lines: (.+)$/u;
const ANCHOR_PATTERN = /@([^@\r\n]+?):(\d+)(?:-(\d+))?(?=\s|$)/u;

function textLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/gu, "\n");
  return normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");
}

function expandCoveredLines(value: string): number[] {
  const result = new Set<number>();
  for (const rawPart of value.split(",")) {
    const part = rawPart.trim();
    const match = /^(\d+)(?:-(\d+))?$/u.exec(part);
    if (!match) throw new Error(`Invalid SourceCov line range: ${part}`);
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start <= 0 || end < start) {
      throw new Error(`Invalid SourceCov line range: ${part}`);
    }
    for (let line = start; line <= end; line += 1) result.add(line);
  }
  return [...result].sort((left, right) => left - right);
}

function parseCoverage(text: string): ParsedCoverage {
  const lines = textLines(text);
  if (!/^SourceCov area-graph <[^>]+>$/u.test(lines[0] ?? "")) {
    throw new Error("area-graph.cov.txt has an unsupported header");
  }
  const summary = SUMMARY_PATTERN.exec(lines[1] ?? "");
  if (!summary || lines[2] !== "Modules:") {
    throw new Error("area-graph.cov.txt has an unsupported summary");
  }

  const files: MutableCoverageFile[] = [];
  for (const line of lines.slice(3)) {
    const file = FILE_PATTERN.exec(line);
    if (file) {
      files.push({
        path: file[1]!.replaceAll("\\", "/"),
        covered: Number(file[2]),
        source: Number(file[3]),
        percent: file[4]!,
        lines: []
      });
      continue;
    }
    const coveredLines = COVERED_LINES_PATTERN.exec(line);
    if (coveredLines) {
      const current = files.at(-1);
      if (!current) {
        throw new Error("area-graph.cov.txt lists lines before a source file");
      }
      current.lines = expandCoveredLines(coveredLines[1]!);
    }
  }

  return {
    covered: Number(summary[1]),
    source: Number(summary[2]),
    percent: summary[3]!,
    files
  };
}

function basename(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function anchorResolver(files: readonly SourceCoverageFile[]): (
  displayPath: string
) => string | undefined {
  const exact = new Set(files.map((file) => file.path));
  const byBasename = new Map<string, string[]>();
  for (const file of files) {
    const name = basename(file.path);
    const paths = byBasename.get(name) ?? [];
    paths.push(file.path);
    byBasename.set(name, paths);
  }
  return (displayPath) => {
    const normalized = displayPath.replaceAll("\\", "/");
    if (exact.has(normalized)) return normalized;
    const matches = byBasename.get(basename(normalized));
    return matches?.length === 1 ? matches[0] : undefined;
  };
}

function sourceAnchor(
  line: string,
  resolveAnchor: (displayPath: string) => string | undefined
): SourceAnchor | undefined {
  const match = ANCHOR_PATTERN.exec(line);
  if (!match) return undefined;
  const displayPath = match[1]!;
  const startLine = Number(match[2]);
  const endLine = Number(match[3] ?? match[2]);
  const path = resolveAnchor(displayPath);
  return {
    displayPath,
    ...(path ? { path } : {}),
    startLine,
    endLine
  };
}

function isStructureLine(line: string, index: number): boolean {
  const trimmed = line.trim();
  return index === 0 ||
    trimmed.endsWith(":") ||
    trimmed === "Unresolved: none" ||
    /^(?:->\s+)?<[^>]+>/u.test(trimmed);
}

const ID_PATTERN = /^(-> )?(<[^>]+>)/u;
const SYMBOL_PATTERN = /^[^\s{"<@?]+/u;

/** `<tag:hash> Symbol` only — drops {kind}, "text", and anything else that
 * followed on the source line. Header/section lines (which don't start with
 * an id) are left as-is. */
function shortLabel(line: string): string {
  const idMatch = ID_PATTERN.exec(line);
  if (!idMatch) return line;
  const rest = line.slice(idMatch[0].length).trimStart();
  const symbolMatch = SYMBOL_PATTERN.exec(rest);
  return symbolMatch ? `${idMatch[0]} ${symbolMatch[0]}` : idMatch[0];
}

function dumpStructure(
  lines: readonly string[],
  files: readonly SourceCoverageFile[]
): DumpStructureRow[] {
  const resolveAnchor = anchorResolver(files);
  return lines.flatMap((line, index) => {
    if (!isStructureLine(line, index)) return [];
    const anchor = sourceAnchor(line, resolveAnchor);
    const anchorMatch = ANCHOR_PATTERN.exec(line);
    const stripped = line.trim()
      .replace(anchorMatch?.[0] ?? "", "")
      .replace(/\s{2,}/gu, " ")
      .trim();
    return [{
      line: index + 1,
      depth: Math.floor((/^ */u.exec(line)?.[0].length ?? 0) / 4),
      label: shortLabel(stripped),
      ...(anchor ? { anchor } : {})
    }];
  });
}

export function parseAreaGraphArtifact(
  dumpText: string,
  covText: string
): AreaGraphArtifactView {
  const coverage = parseCoverage(covText);
  const dumpLines = textLines(dumpText);
  if (!/^AreaGraph <[^>]+>(?: \[[^\]]+\])?$/u.test(dumpLines[0] ?? "")) {
    throw new Error("area-graph.dump.txt has an unsupported header");
  }
  return {
    dumpLines,
    structure: dumpStructure(dumpLines, coverage.files),
    coverage
  };
}
