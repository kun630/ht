import type { SourceLocation } from "../contracts/common.ts";
import { createStableId } from "../core/stable-id.ts";
import type {
  ActionIdentityAnchor,
  ControlIdentityAnchor,
  InteractionDraft,
  InteractionIdentityAnchors
} from "./contracts.ts";

function normalize(value: string): string {
  return value.trim().normalize("NFC");
}

function normalizedPath(value: string): string {
  return normalize(value).replaceAll("\\", "/");
}

function sourcePath(evidence: readonly SourceLocation[]): string | undefined {
  return evidence.map((item) => normalizedPath(item.path))
    .sort((left, right) => left.localeCompare(right, "en"))[0];
}

function ownerSymbol(evidence: readonly SourceLocation[]): string | undefined {
  return evidence.map((item) => item.symbol?.trim()).find(Boolean);
}

function propertyValue(
  draft: InteractionDraft,
  names: readonly string[]
): string | undefined {
  for (const property of draft.control.properties ?? []) {
    if (
      property.status === "resolved" && names.includes(property.property) &&
      typeof property.value === "string" && property.value.trim()
    ) return property.value.trim();
  }
  return undefined;
}

function withoutVolatileDigest(value: string): string {
  return normalize(value)
    .replace(/:[a-f0-9]{12,64}(?=[:#]|$)/giu, "")
    .replace(/\b[a-f0-9]{12,64}\b/giu, "<digest>")
    .replace(/:callback(?::.*)?$/u, "")
    .replace(/:control$/u, "");
}

/** Derive the scanner's best structured Control fact without inventing an ID. */
export function deriveControlIdentityAnchor(
  draft: InteractionDraft,
  evidence: readonly SourceLocation[]
): ControlIdentityAnchor {
  const path = sourcePath(evidence);
  const owner = ownerSymbol(evidence);
  const preferenceKey = propertyValue(draft, ["preferenceKey", "key"]);
  if (preferenceKey) {
    return {
      kind: "preference-key",
      value: normalize(preferenceKey),
      ...(path ? { sourcePath: path } : {}),
      ...(owner ? { ownerSymbol: owner } : {})
    };
  }
  const testTag = propertyValue(draft, ["testTag", "test-tag"]);
  if (testTag) {
    return {
      kind: "test-tag",
      value: normalize(testTag),
      ...(path ? { sourcePath: path } : {}),
      ...(owner ? { ownerSymbol: owner } : {})
    };
  }
  if (draft.control.resourceId) {
    const menuLike = path?.includes("/res/menu") ||
      /menu[-_ ]?item/iu.test(draft.control.kind);
    return {
      kind: menuLike ? "menu-id" : "resource-id",
      value: normalize(draft.control.resourceId),
      ...(path ? { sourcePath: path } : {}),
      ...(owner ? { ownerSymbol: owner } : {})
    };
  }
  if (draft.control.symbol) {
    return {
      kind: "binding-symbol",
      value: normalize(draft.control.symbol),
      ...(path ? { sourcePath: path } : {}),
      ...(owner ? { ownerSymbol: owner } : {})
    };
  }
  return {
    kind: "ast-binding",
    value: withoutVolatileDigest(draft.control.semanticKey),
    ...(path ? { sourcePath: path } : {}),
    ...(owner ? { ownerSymbol: owner } : {})
  };
}

/** Derive a callback/binding fact while excluding line numbers and body hashes. */
export function deriveActionIdentityAnchor(
  draft: InteractionDraft,
  evidence: readonly SourceLocation[]
): ActionIdentityAnchor {
  const path = sourcePath(evidence);
  const owner = ownerSymbol(evidence);
  const callback = withoutVolatileDigest(draft.action.callableSymbol);
  const kind = draft.action.callbackKind === "xml-handler"
    ? "xml-handler" as const
    : callback && !callback.startsWith("xml-implicit:")
      ? "callback-symbol" as const
      : "binding-site" as const;
  const value = callback || `${draft.action.bindingApi}:${draft.action.trigger}`;
  return {
    kind,
    value,
    ...(path ? { sourcePath: path } : {}),
    ...(owner ? { ownerSymbol: owner } : {})
  };
}

export function deriveInteractionIdentityAnchors(
  draft: InteractionDraft,
  evidence: readonly SourceLocation[]
): InteractionIdentityAnchors {
  return {
    control: deriveControlIdentityAnchor(draft, evidence),
    action: deriveActionIdentityAnchor(draft, evidence)
  };
}

export function canonicalControlAnchor(anchor: ControlIdentityAnchor): string {
  return JSON.stringify([
    anchor.kind,
    normalize(anchor.value),
    anchor.sourcePath ? normalizedPath(anchor.sourcePath) : "",
    anchor.ownerSymbol ? normalize(anchor.ownerSymbol) : ""
  ]);
}

export function canonicalActionAnchor(anchor: ActionIdentityAnchor): string {
  return JSON.stringify([
    anchor.kind,
    normalize(anchor.value),
    anchor.sourcePath ? normalizedPath(anchor.sourcePath) : "",
    anchor.ownerSymbol ? normalize(anchor.ownerSymbol) : ""
  ]);
}

export function createFinalControlId(input: {
  readonly caseId: string;
  readonly areaRef: string;
  readonly anchor: ControlIdentityAnchor;
}): string {
  return createStableId({
    namespace: "control",
    caseId: input.caseId,
    entityKind: "ui-control",
    identity: [
      { kind: "component", value: input.areaRef },
      { kind: "control", value: canonicalControlAnchor(input.anchor) }
    ]
  });
}

export function createFinalActionId(input: {
  readonly caseId: string;
  readonly controlId: string;
  readonly trigger: string;
  readonly anchor: ActionIdentityAnchor;
}): string {
  return createStableId({
    namespace: "action",
    caseId: input.caseId,
    entityKind: "ui-action",
    identity: [
      { kind: "control", value: input.controlId },
      { kind: "semantic-key", value: `trigger:${normalize(input.trigger)}` },
      { kind: "callback", value: canonicalActionAnchor(input.anchor) }
    ]
  });
}
