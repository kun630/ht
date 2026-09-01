import { createHash } from "node:crypto";

import {
  semanticIdentityKinds,
  type NonEmptyReadonlyArray,
  type SemanticIdentityPart
} from "../contracts/common.ts";

const namespacePattern = /^[a-z][a-z0-9-]*$/u;
const caseIdPattern = /^[a-z0-9][a-z0-9._-]*$/u;
const idPattern =
  /^[a-z][a-z0-9-]*:[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9._~:@#+=-]+)+$/u;
const identityKindSet = new Set<string>(semanticIdentityKinds);

export function isValidCaseId(value: string): boolean {
  return caseIdPattern.test(value);
}

/**
 * Derives a stable-ID-safe default from a project directory name. Explicit
 * case IDs remain a caller-owned contract and are validated instead of being
 * silently rewritten.
 */
export function deriveCaseId(projectName: string): string {
  const canonicalName = projectName.trim().normalize("NFC");
  const slug = canonicalName
    .normalize("NFKD")
    .replace(/\p{Mark}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/gu, "");
  if (isValidCaseId(slug)) {
    return slug;
  }
  const digest = createHash("sha256")
    .update(canonicalName)
    .digest("hex")
    .slice(0, 12);
  return `case-${digest}`;
}

export interface StableIdInput {
  readonly namespace: string;
  readonly caseId: string;
  readonly entityKind: string;
  readonly identity: NonEmptyReadonlyArray<SemanticIdentityPart>;
}

function normalize(value: string): string {
  return value
    .replace(/\r\n?/gu, "\n")
    .trim()
    .normalize("NFC");
}

function entityKindSlug(value: string): string {
  const slug = normalize(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (!namespacePattern.test(slug)) {
    throw new Error(`entityKind cannot form a stable slug: ${value}`);
  }
  return slug;
}

function normalizedIdentity(
  identity: NonEmptyReadonlyArray<SemanticIdentityPart>
): Array<readonly [string, string]> {
  const unique = new Map<string, readonly [string, string]>();
  identity.forEach((part, index) => {
    if (!identityKindSet.has(part.kind)) {
      throw new Error(`identity[${index}].kind is not semantic: ${part.kind}`);
    }
    const value = normalize(part.value);
    if (value.length === 0) {
      throw new Error(`identity[${index}].value must not be blank`);
    }
    const item = [part.kind, value] as const;
    unique.set(JSON.stringify(item), item);
  });
  return [...unique.values()].sort((left, right) => {
    const leftKey = `${left[0]}\u0000${left[1]}`;
    const rightKey = `${right[0]}\u0000${right[1]}`;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}

export function stableIdentityDigest(input: StableIdInput): string {
  if (!namespacePattern.test(input.namespace)) {
    throw new Error(`Invalid stable ID namespace: ${input.namespace}`);
  }
  if (!isValidCaseId(input.caseId)) {
    throw new Error(`Invalid stable ID caseId: ${input.caseId}`);
  }
  const canonical = JSON.stringify({
    namespace: input.namespace,
    caseId: input.caseId,
    entityKind: entityKindSlug(input.entityKind),
    identity: normalizedIdentity(input.identity)
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Builds an ID from semantic anchors only. The API intentionally has no array
 * index or discovery-order argument, so reordering extractor output cannot
 * change an entity's ID.
 */
export function createStableId(input: StableIdInput): string {
  const kind = entityKindSlug(input.entityKind);
  const digest = stableIdentityDigest(input).slice(0, 20);
  return `${input.namespace}:${input.caseId}/${kind}/${digest}`;
}

export function isStableId(value: string): boolean {
  return idPattern.test(value);
}
