#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXPECTED_HEADER = ["#", "spec", "specFilePath", "UI 可见验收动作"];
const UI_SEQUENCE_PATTERN = /^\s*UI[\s_-]*Sequence\s*[:：]\s*(.*?)\s*$/imu;
const UI_SEQUENCE_HEADING_PATTERN = /^##[ \t]*UI[ \t]*序列[ \t]*$/imu;
const DEFAULT_SCHEMA = fileURLToPath(new URL("../references/specs.schema.json", import.meta.url));

export function buildSpecs(orderFile) {
  const resolvedOrder = path.resolve(orderFile);
  assertFile(resolvedOrder, "conversion order");
  const root = path.dirname(resolvedOrder);
  const rows = parseConversionOrder(fs.readFileSync(resolvedOrder, "utf8"));
  const seenPaths = new Set();
  const specs = rows.map((row) => {
    const relativePath = normalizeSpecPath(row.specFilePath, root);
    if (seenPaths.has(relativePath)) {
      throw new Error(`duplicate specFilePath '${row.specFilePath}'`);
    }
    seenPaths.add(relativePath);
    const absolutePath = path.resolve(root, ...relativePath.split("/"));
    assertFile(absolutePath, `SPEC in row ${row.id}`);
    const markdown = fs.readFileSync(absolutePath, "utf8");
    const uiSequence = extractUISequence(markdown) || "未知";
    return {
      "so-id": row.id,
      path: `./${relativePath}`,
      ui_sequence: uiSequence,
    };
  });
  return { specs };
}

function extractUISequence(markdown) {
  const inline = UI_SEQUENCE_PATTERN.exec(markdown);
  if (inline?.[1]?.trim()) return inline[1].trim();
  const heading = UI_SEQUENCE_HEADING_PATTERN.exec(markdown);
  if (!heading) return "";
  const after = markdown.slice(heading.index + heading[0].length);
  for (const line of after.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

export function parseConversionOrder(markdown) {
  const lines = markdown.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").split("\n");
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines.at(-1).trim() === "") lines.pop();
  if (lines.length < 3) throw new Error("conversion-order.md must contain one header, one separator, and at least one data row");
  if (lines.some((line) => !line.trim().startsWith("|") || !line.trim().endsWith("|"))) {
    throw new Error("conversion-order.md may contain only one Markdown table");
  }

  const header = parseTableRow(lines[0], 1);
  if (JSON.stringify(header) !== JSON.stringify(EXPECTED_HEADER)) {
    throw new Error(`line 1 must contain exactly: ${EXPECTED_HEADER.join(" | ")}`);
  }
  const separator = parseTableRow(lines[1], 2);
  if (separator.length !== 4 || separator.some((cell) => cell !== "---")) {
    throw new Error("line 2 must be exactly '|---|---|---|---|'");
  }

  return lines.slice(2).map((line, index) => {
    const lineNumber = index + 3;
    const cells = parseTableRow(line, lineNumber);
    if (cells.length !== 4) throw new Error(`line ${lineNumber} must contain exactly four cells`);
    const id = Number(cells[0]);
    const expectedId = index + 1;
    if (!Number.isSafeInteger(id) || id !== expectedId) {
      throw new Error(`line ${lineNumber} column # must be ${expectedId}`);
    }
    if (!cells[1]) throw new Error(`line ${lineNumber} spec must be non-empty`);
    if (!cells[2]) throw new Error(`line ${lineNumber} specFilePath must be non-empty`);
    if (!cells[3]) throw new Error(`line ${lineNumber} UI 可见验收动作 must be non-empty`);
    return { id, spec: cells[1], specFilePath: cells[2], acceptance: cells[3] };
  });
}

function parseTableRow(line, lineNumber) {
  const text = line.trim();
  const cells = [];
  let cell = "";
  let escaped = false;
  for (let index = 1; index < text.length - 1; index += 1) {
    const character = text[index];
    if (escaped) {
      cell += character;
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += character;
    }
  }
  if (escaped) throw new Error(`line ${lineNumber} ends with an incomplete escape`);
  cells.push(cell.trim());
  return cells;
}

function normalizeSpecPath(rawPath, root) {
  const value = rawPath.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (!value || path.posix.isAbsolute(value) || path.win32.isAbsolute(rawPath)) {
    throw new Error(`specFilePath must be root-relative: '${rawPath}'`);
  }
  const normalized = path.posix.normalize(value);
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("\u0000")) {
    throw new Error(`specFilePath leaves the conversion-order directory: '${rawPath}'`);
  }
  const absolute = path.resolve(root, ...normalized.split("/"));
  const relative = path.relative(root, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`specFilePath leaves the conversion-order directory: '${rawPath}'`);
  }
  return relative.split(path.sep).join("/");
}

function assertFile(target, label) {
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`${label} does not exist or is not a file: '${target}'`);
  }
}

function parseArgs(argv) {
  const options = { order: "", output: "", schema: DEFAULT_SCHEMA, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error(`${argument} requires a path`);
      return value;
    };
    if (argument === "--order") options.order = next();
    else if (argument === "--output") options.output = next();
    else if (argument === "--schema") options.schema = next();
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (!options.order && !argument.startsWith("-")) options.order = argument;
    else throw new Error(`unknown argument '${argument}'`);
  }
  if (!options.help && !options.order) throw new Error("missing --order <conversion-order.md>");
  return options;
}

function helpText() {
  return [
    "Usage: node Bench.mjs --order <conversion-order.md> [--output <specs.json>] [--schema <schema.json>]",
    "",
    "Validates the conversion-order Markdown table, verifies every referenced SPEC,",
    "extracts each UI Sequence (or uses '未知'), validates against specs.schema.json,",
    "and writes specs.json. Optional schema properties such as deps are not synthesized.",
    "",
  ].join("\n");
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(helpText());
      return;
    }
    const orderFile = path.resolve(options.order);
    const outputFile = options.output ? path.resolve(options.output) : path.join(path.dirname(orderFile), "specs.json");
    if (fs.existsSync(outputFile) && fs.lstatSync(outputFile).isSymbolicLink()) {
      throw new Error(`refusing to overwrite symlink '${outputFile}'`);
    }
    const document = buildSpecs(orderFile);
    const schemaFile = path.resolve(options.schema);
    assertFile(schemaFile, "specs JSON schema");
    let schema;
    try {
      schema = JSON.parse(fs.readFileSync(schemaFile, "utf8"));
    } catch (error) {
      throw new Error(`invalid specs JSON schema '${schemaFile}': ${error instanceof Error ? error.message : String(error)}`);
    }
    validateSchema(document, schema, "$", schemaFile);
    fs.writeFileSync(outputFile, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    process.stdout.write(`${JSON.stringify({ outputPath: outputFile, specCount: document.specs.length })}\n`);
  } catch (error) {
    process.stderr.write(`[Bench] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

function validateSchema(value, schema, pointer, schemaFile) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error(`invalid schema node at ${pointer} in '${schemaFile}'`);
  }
  if (schema.type) assertSchemaType(value, schema.type, pointer);
  if (schema.type === "object") {
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (!Object.hasOwn(value, key)) throw new Error(`specs.json schema violation at ${pointer}: missing required property '${key}'`);
    }
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) throw new Error(`specs.json schema violation at ${pointer}: unexpected property '${key}'`);
      }
    }
    for (const [key, childSchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) validateSchema(value[key], childSchema, `${pointer}.${key}`, schemaFile);
    }
  }
  if (schema.type === "array") {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) {
      throw new Error(`specs.json schema violation at ${pointer}: expected at least ${schema.minItems} items`);
    }
    if (schema.items) value.forEach((item, index) => validateSchema(item, schema.items, `${pointer}[${index}]`, schemaFile));
  }
  if (schema.type === "string") {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) {
      throw new Error(`specs.json schema violation at ${pointer}: string is shorter than ${schema.minLength}`);
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      throw new Error(`specs.json schema violation at ${pointer}: value does not match pattern '${schema.pattern}'`);
    }
  }
  if (schema.type === "integer") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      throw new Error(`specs.json schema violation at ${pointer}: value is below ${schema.minimum}`);
    }
  }
}

function assertSchemaType(value, expected, pointer) {
  const matches = expected === "object"
    ? value !== null && typeof value === "object" && !Array.isArray(value)
    : expected === "array"
      ? Array.isArray(value)
      : expected === "integer"
        ? Number.isInteger(value)
        : typeof value === expected;
  if (!matches) throw new Error(`specs.json schema violation at ${pointer}: expected ${expected}`);
}
