// Verbatim port of the old ai-render.mjs output parsing: fenced ```json
// extraction plus the unescaped-quote repair that salvages a common LLM
// mistake (a literal " inside a JSON string value).

// A quote found while inside a string only closes the string if a
// JSON-structural character (, } ] : or end-of-input) follows — otherwise it
// is treated as literal content and escaped.
export function repairUnescapedQuotes(text: string): string {
  let result = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString && ch === "\\") {
      result += ch + (text[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (!inString) {
        inString = true;
        result += ch;
        continue;
      }
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      const next = text[j];
      if (next === undefined || [",", "}", "]", ":"].includes(next)) {
        inString = false;
        result += ch;
      } else {
        result += '\\"';
      }
      continue;
    }
    result += ch;
  }
  return result;
}

export function extractJsonBlock(text: string): unknown {
  const match = text.match(/```json\s*\n([\s\S]*?)```/);
  if (!match) throw new Error("No fenced json block found in agent output");
  try {
    return JSON.parse(match[1]) as unknown;
  } catch (error) {
    try {
      return JSON.parse(repairUnescapedQuotes(match[1])) as unknown;
    } catch {
      throw error;
    }
  }
}
