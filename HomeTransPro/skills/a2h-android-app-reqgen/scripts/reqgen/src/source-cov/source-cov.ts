import type { SourceLocation } from "../contracts/common.ts";
import type { SourceFactsArtifact } from "../contracts/source-facts.ts";

export interface SourceCovSourceFile {
  readonly path: string;
  readonly text: string;
}

export interface RenderSourceCovInput {
  readonly artifact: string;
  readonly caseId: string;
  readonly evidence: readonly Pick<SourceLocation, "path" | "range">[];
  /** Source files belonging to the selected analysis target. */
  readonly sourceFiles: readonly SourceCovSourceFile[];
}

interface FileCoverage {
  readonly path: string;
  readonly module: string;
  readonly covered: readonly number[];
  readonly source: number;
}

function moduleFor(path: string): string {
  return path.split(/[\\/]/u)[0] || ".";
}

/** A line is eligible when it contains source rather than only whitespace,
 * an import, or a comment. Inline comments keep the line eligible because
 * they still contain executable/markup source. */
function eligibleLines(text: string): ReadonlySet<number> {
  const eligible = new Set<number>();
  let inBlockComment = false;
  let inXmlComment = false;
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    let line = raw.trim();
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      inBlockComment = false;
      line = line.slice(end + 2).trim();
    }
    if (inXmlComment) {
      const end = line.indexOf("-->");
      if (end === -1) continue;
      inXmlComment = false;
      line = line.slice(end + 3).trim();
    }
    if (line.length === 0 || line.startsWith("//") || line.startsWith("import ")) continue;
    if (line.startsWith("/*")) {
      const end = line.indexOf("*/", 2);
      if (end === -1) {
        inBlockComment = true;
        continue;
      }
      line = line.slice(end + 2).trim();
    }
    if (line.startsWith("<!--")) {
      const end = line.indexOf("-->", 4);
      if (end === -1) {
        inXmlComment = true;
        continue;
      }
      line = line.slice(end + 3).trim();
    }
    if (line.length > 0) eligible.add(index + 1);
  }
  return eligible;
}

function compress(lines: readonly number[]): string {
  const ranges: string[] = [];
  for (let index = 0; index < lines.length;) {
    const start = lines[index]!;
    let end = start;
    while (lines[index + 1] === end + 1) end = lines[++index]!;
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    index += 1;
  }
  return ranges.join(", ");
}

function percent(covered: number, source: number): string {
  return source === 0 ? "0.0%" : `${((covered / source) * 100).toFixed(1)}%`;
}

function coverage(input: RenderSourceCovInput): readonly FileCoverage[] {
  const rangesByPath = new Map<string, { readonly start: number; readonly end: number }[]>();
  for (const evidence of input.evidence) {
    const ranges = rangesByPath.get(evidence.path) ?? [];
    ranges.push({ start: evidence.range.startLine, end: evidence.range.endLine });
    rangesByPath.set(evidence.path, ranges);
  }
  return input.sourceFiles.flatMap((file) => {
    const ranges = rangesByPath.get(file.path);
    if (!ranges) return [];
    const eligible = eligibleLines(file.text);
    const covered = [...eligible].filter((line) => ranges.some((range) =>
      line >= range.start && line <= range.end
    ));
    return [{ path: file.path, module: moduleFor(file.path), covered, source: eligible.size }];
  }).sort((left, right) => left.path.localeCompare(right.path, "en"));
}

/**
 * SourceCov v1 text format. The denominator is the eligible lines in files
 * referenced by this Artifact's evidence; callers choose the source-file
 * universe, so the renderer does not silently read a different checkout.
 */
export function renderSourceCov(input: RenderSourceCovInput): string {
  const files = coverage(input);
  const covered = files.reduce((total, file) => total + file.covered.length, 0);
  const source = files.reduce((total, file) => total + file.source, 0);
  const lines = [
    `SourceCov ${input.artifact} <${input.caseId}>`,
    `Summary: covered=${covered} / source=${source} (${percent(covered, source)})`,
    "Modules:"
  ];
  for (const module of [...new Set(files.map((file) => file.module))].sort((a, b) => a.localeCompare(b, "en"))) {
    const moduleFiles = files.filter((file) => file.module === module);
    const moduleCovered = moduleFiles.reduce((total, file) => total + file.covered.length, 0);
    const moduleSource = moduleFiles.reduce((total, file) => total + file.source, 0);
    lines.push(`  ${module}: covered=${moduleCovered} / source=${moduleSource} (${percent(moduleCovered, moduleSource)})`);
    for (const file of moduleFiles) {
      lines.push(`    ${file.path}: covered=${file.covered.length} / source=${file.source} (${percent(file.covered.length, file.source)})`);
      if (file.covered.length > 0) lines.push(`      lines: ${compress(file.covered)}`);
    }
  }
  return lines.join("\n");
}

/** Resolves an Artifact's source-fact references to the concrete evidence
 * anchors. The generic walk deliberately follows only values that are real
 * SourceFact ids, so other cross-artifact references cannot inflate coverage. */
export function evidenceForArtifact(
  artifact: unknown,
  sourceFacts: SourceFactsArtifact
): readonly Pick<SourceLocation, "path" | "range">[] {
  if (artifact === sourceFacts) return sourceFacts.evidence;
  const facts = new Map(sourceFacts.facts.map((fact) => [fact.id, fact]));
  const evidence = new Map(sourceFacts.evidence.map((item) => [item.id, item]));
  const refs = new Set<string>();
  const directLocations = new Map<string, Pick<SourceLocation, "path" | "range">>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value !== null && typeof value === "object") {
      const location = value as Partial<SourceLocation>;
      if (typeof location.path === "string" && location.range?.startLine !== undefined && location.range.endLine !== undefined) {
        directLocations.set(`${location.path}:${location.range.startLine}-${location.range.endLine}`, {
          path: location.path,
          range: location.range
        });
      }
      for (const [key, nested] of Object.entries(value)) {
        if ((key.endsWith("Ref") || key.endsWith("Refs")) && Array.isArray(nested)) {
          nested.filter((item): item is string => typeof item === "string").forEach((item) => refs.add(item));
        } else if (key.endsWith("Ref") && typeof nested === "string") {
          refs.add(nested);
        }
        visit(nested);
      }
    }
  };
  visit(artifact);
  const result = new Map<string, Pick<SourceLocation, "path" | "range">>();
  for (const ref of refs) {
    const fact = facts.get(ref);
    if (!fact) continue;
    for (const support of fact.support) {
      const location = evidence.get(support.evidenceRef);
      if (location) result.set(location.id, location);
    }
  }
  return [...result.values(), ...directLocations.values()];
}
