import { createHash } from "node:crypto";

import type { SourceLocation } from "../contracts/common.ts";
import type { InteractionTrigger } from "../contracts/raw-fact.ts";
import type { SourceInteractionObservation } from "./contracts.ts";

export interface XmlInteractionSourceInput {
  readonly path: string;
  readonly source: string;
  readonly explicitAreaRef?: string;
  readonly resourceKind?: "layout" | "menu" | "preference";
}

function tagName(tag: string): string {
  return tag.includes(".") ? tag.slice(tag.lastIndexOf(".") + 1) : tag;
}

function digest(value: string): string {
  return createHash("sha256")
    .update(value.trim().replace(/\s+/gu, " ").normalize("NFC"))
    .digest("hex")
    .slice(0, 20);
}

function inferResourceKind(input: XmlInteractionSourceInput):
  "layout" | "menu" | "preference" {
  if (input.resourceKind) return input.resourceKind;
  const normalized = input.path.replaceAll("\\", "/");
  if (/\/res\/menu(?:-[^/]+)?\//u.test(normalized)) return "menu";
  if (/\/res\/xml(?:-[^/]+)?\//u.test(normalized)) return "preference";
  return "layout";
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function tagEnd(source: string, start: number): number {
  let quote: "\"" | "'" | undefined;
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (character === quote) quote = undefined;
    } else if (character === "\"" || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  throw new Error(`Unterminated XML tag in ${start}`);
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseStartTag(raw: string): {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
} | undefined {
  let body = raw.slice(1, -1).trim();
  if (
    body.startsWith("/") || body.startsWith("?") || body.startsWith("!")
  ) return undefined;
  if (body.endsWith("/")) body = body.slice(0, -1).trim();
  const name = /^[^\s=/>]+/u.exec(body)?.[0];
  if (!name) return undefined;
  const attributes: Record<string, string> = {};
  let cursor = name.length;
  while (cursor < body.length) {
    while (/\s/u.test(body[cursor] ?? "")) cursor += 1;
    if (cursor >= body.length) break;
    const attributeName = /^[^\s=/>]+/u.exec(body.slice(cursor))?.[0];
    if (!attributeName) break;
    cursor += attributeName.length;
    while (/\s/u.test(body[cursor] ?? "")) cursor += 1;
    if (body[cursor] !== "=") {
      attributes[attributeName] = "";
      continue;
    }
    cursor += 1;
    while (/\s/u.test(body[cursor] ?? "")) cursor += 1;
    const quote = body[cursor];
    if (quote !== "\"" && quote !== "'") {
      throw new Error(`XML attribute ${attributeName} must be quoted`);
    }
    const end = body.indexOf(quote, cursor + 1);
    if (end < 0) throw new Error(`Unterminated XML attribute ${attributeName}`);
    attributes[attributeName] = decodeXml(body.slice(cursor + 1, end));
    cursor = end + 1;
  }
  return { name, attributes };
}

function attribute(
  attributes: Readonly<Record<string, string>>,
  name: string
): string | undefined {
  return attributes[`android:${name}`] ?? attributes[`app:${name}`] ??
    attributes[name];
}

function idName(raw: string | undefined): string | undefined {
  return raw?.replace(/^@\+?id\//u, "").trim() || undefined;
}

function literalLabel(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value && !value.startsWith("@") ? value : undefined;
}

function actionableXmlTag(
  rawTag: string,
  resourceKind: ReturnType<typeof inferResourceKind>
): boolean {
  const tag = tagName(rawTag).toLowerCase();
  if (resourceKind === "menu" && tag === "item") return true;
  if (
    resourceKind === "preference" && tag.includes("preference") &&
    !tag.endsWith("preferencecategory") && !tag.endsWith("preferencescreen")
  ) return true;
  return [
    "button",
    "imagebutton",
    "edittext",
    "checkbox",
    "radiobutton",
    "switch",
    "switchcompat",
    "togglebutton",
    "spinner",
    "seekbar",
    "ratingbar"
  ].some((name) => tag === name || tag.endsWith(name));
}

function directXmlTrigger(
  tag: string,
  resourceKind: ReturnType<typeof inferResourceKind>
): InteractionTrigger {
  const lower = tagName(tag).toLowerCase();
  if (resourceKind === "menu") return "select";
  if (lower.includes("edittext")) return "text-input";
  if (/switch|checkbox|toggle|radiobutton/u.test(lower)) return "toggle";
  if (/seekbar/u.test(lower)) return "drag";
  if (/spinner/u.test(lower)) return "select";
  // Clicking a Preference row opens/activates the row. A value commit is a
  // separate AndroidX listener callback enriched from source/framework facts.
  if (resourceKind === "preference") return "click";
  return "click";
}

/**
 * Direct, resource-merger-independent XML scan used by the new pure-Node
 * StageM. Resource references are retained as identities; resolving strings is
 * a separate adapter concern and does not require a build-system model.
 */
export function scanXmlInteractionSources(
  inputs: readonly XmlInteractionSourceInput[]
): readonly SourceInteractionObservation[] {
  const result: SourceInteractionObservation[] = [];
  for (const input of [...inputs].sort((left, right) =>
    left.path.localeCompare(right.path, "en")
  )) {
    const kind = inferResourceKind(input);
    let cursor = 0;
    while (cursor < input.source.length) {
      const opening = input.source.indexOf("<", cursor);
      if (opening < 0) break;
      if (input.source.startsWith("<!--", opening)) {
        const commentEnd = input.source.indexOf("-->", opening + 4);
        if (commentEnd < 0) throw new Error(`Unterminated XML comment in ${input.path}`);
        cursor = commentEnd + 3;
        continue;
      }
      const end = tagEnd(input.source, opening);
      const raw = input.source.slice(opening, end + 1);
      cursor = end + 1;
      const parsed = parseStartTag(raw);
      if (!parsed) continue;
      const onClick = attribute(parsed.attributes, "onClick")?.trim() || undefined;
      const actionable = onClick !== undefined ||
        attribute(parsed.attributes, "clickable") === "true" ||
        actionableXmlTag(parsed.name, kind);
      if (!actionable) continue;
      const id = idName(attribute(parsed.attributes, "id") ??
        (kind === "preference" ? attribute(parsed.attributes, "key") : undefined));
      const text = literalLabel(
        attribute(parsed.attributes, "text") ?? attribute(parsed.attributes, "title")
      );
      const hint = literalLabel(attribute(parsed.attributes, "hint"));
      const description = literalLabel(
        attribute(parsed.attributes, "contentDescription")
      );
      const normalizedPath = input.path.replaceAll("\\", "/");
      const controlKey = `${normalizedPath}#${id
        ? `id:${id}`
        : `${tagName(parsed.name)}:${digest(raw)}`}`;
      const callbackKey = onClick
        ? `${controlKey}:android:onClick:${onClick}`
        : `${controlKey}:implicit-xml-action`;
      const evidence: SourceLocation = {
        sourceKind: "xml",
        path: normalizedPath,
        anchor: controlKey,
        range: {
          startLine: lineAt(input.source, opening),
          endLine: lineAt(input.source, end)
        }
      };
      result.push({
        semanticKey: `${controlKey}:interaction`,
        framework: "xml",
        sourceApi: {
          name: onClick ?? tagName(parsed.name),
          xmlKind: kind === "menu"
            ? "menu-item"
            : kind === "preference" ? "preference" : "view",
          ...(onClick ? { attributeName: "android:onClick" } : {})
        },
        control: {
          semanticKey: controlKey,
          kind: tagName(parsed.name),
          ...(text ? { visibleText: text } : {}),
          ...(hint ? { associatedLabel: hint } : {}),
          ...(description ? { contentDescription: description } : {}),
          ...(id ? { resourceId: id } : {})
        },
        callbacks: [{
          semanticKey: callbackKey,
          callableSymbol: onClick ?? `xml-implicit:${controlKey}`,
          callbackKind: onClick ? "xml-handler" : "function",
          triggerHint: directXmlTrigger(parsed.name, kind),
          evidence: [evidence],
          effects: []
        }],
        evidence: [evidence],
        ...(input.explicitAreaRef ? { explicitAreaRef: input.explicitAreaRef } : {})
      });
    }
  }
  return result.sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}
