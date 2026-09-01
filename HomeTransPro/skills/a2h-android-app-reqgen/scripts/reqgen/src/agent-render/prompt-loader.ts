import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const promptPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "prompts.md"
);

const raw = readFileSync(promptPath, "utf8").replaceAll("\r\n", "\n");

// Parse every level-two heading as a prompt section. Human-readable headings
// such as `## Area Control Reconciliation` are normalized to stable lookup
// keys such as `AREA_CONTROL_RECONCILIATION`; this keeps prompts.md readable
// without coupling its visible headings to an all-caps machine syntax.
const SECTION_RE = /^## ([^\n]+)\n([\s\S]*?)(?=^## [^\n]+\n|(?![\s\S]))/gm;

function sectionKey(title: string): string {
  return title
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

const sections = new Map<string, string>();
let match: RegExpExecArray | null;
while ((match = SECTION_RE.exec(raw)) !== null) {
  const name = sectionKey(match[1]);
  let content = match[2];
  // Strip exactly one trailing \n (the blank-line separator before the next
  // section header). The original TS template literals never end with \n.
  if (content.endsWith("\n")) {
    content = content.slice(0, -1);
  }
  sections.set(name, content);
}

/**
 * Return the raw text of a prompt section, with `${placeholder}` markers
 * intact (no interpolation).
 */
export function getSection(name: string): string {
  const text = sections.get(name);
  if (text === undefined) {
    throw new Error(`Unknown prompt section: ${name}`);
  }
  return text;
}

/**
 * Return a prompt section with `${varName}` placeholders replaced by values
 * from `vars`. Unknown `${...}` references (no matching key) are left as-is.
 */
export function renderSection(
  name: string,
  vars?: Record<string, string>
): string {
  let text = getSection(name);
  if (vars) {
    for (const [key, value] of Object.entries(vars)) {
      text = text.replaceAll(`\${${key}}`, value);
    }
  }
  return text;
}
