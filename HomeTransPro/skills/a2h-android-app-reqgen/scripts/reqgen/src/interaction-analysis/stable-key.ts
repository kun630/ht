import { createHash } from "node:crypto";

import type { SemanticIdentityPart } from "../contracts/common.ts";
import { createStableId } from "../core/stable-id.ts";

function normalized(value: string, field: string): string {
  const result = value.trim().normalize("NFC");
  if (result.length === 0) throw new Error(`${field} must not be blank`);
  return result;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => normalized(value, "identity")))]
    .sort((left, right) => left.localeCompare(right, "en"));
}

/**
 * Candidate identity deliberately excludes source ranges and discovery order.
 * `observationKey`, `controlKey`, and `callbackKey` must come from AST/symbol
 * identity supplied by the syntax adapter.
 */
export function createInteractionCandidateKey(input: {
  readonly caseId: string;
  readonly areaRefs: readonly string[];
  readonly observationKey: string;
  readonly controlKey: string;
  readonly callbackKey: string;
  readonly trigger: string;
}): string {
  const identity: [SemanticIdentityPart, ...SemanticIdentityPart[]] = [
    {
      kind: "semantic-key",
      value: normalized(input.observationKey, "observationKey")
    },
    {
      kind: "control",
      value: normalized(input.controlKey, "controlKey")
    },
    {
      kind: "callback",
      value: normalized(input.callbackKey, "callbackKey")
    },
    {
      kind: "semantic-key",
      value: `trigger:${normalized(input.trigger, "trigger")}`
    },
    ...sortedUnique(input.areaRefs).map((areaRef) => ({
      kind: "component" as const,
      value: areaRef
    }))
  ];
  return createStableId({
    namespace: "candidate",
    caseId: input.caseId,
    entityKind: "interaction",
    identity
  });
}

export function createAgentDiscoveryCandidateKey(input: {
  readonly caseId: string;
  readonly taskId: string;
  readonly discoveryKey: string;
  readonly areaRef: string;
  readonly controlKey: string;
  readonly actionKey: string;
}): string {
  return createStableId({
    namespace: "agent-discovery",
    caseId: input.caseId,
    entityKind: "agent-discovery",
    identity: [
      { kind: "semantic-key", value: normalized(input.taskId, "taskId") },
      {
        kind: "semantic-key",
        value: normalized(input.discoveryKey, "discoveryKey")
      },
      { kind: "component", value: normalized(input.areaRef, "areaRef") },
      { kind: "control", value: normalized(input.controlKey, "controlKey") },
      { kind: "semantic-key", value: normalized(input.actionKey, "actionKey") }
    ]
  });
}

export function createInteractionShardId(input: {
  readonly caseId: string;
  readonly areaRefs: readonly string[];
  readonly candidateKeys: readonly string[];
  readonly purpose: "candidate-review";
}): string {
  return createStableId({
    namespace: "shard",
    caseId: input.caseId,
    entityKind: input.purpose,
    identity: [
      { kind: "semantic-key", value: input.purpose },
      ...sortedUnique(input.areaRefs).map((value) => ({
        kind: "component" as const,
        value
      })),
      ...sortedUnique(input.candidateKeys).map((value) => ({
        kind: "semantic-key" as const,
        value
      }))
    ]
  });
}

export function createInteractionAreaTaskId(input: {
  readonly caseId: string;
  readonly areaRef: string;
  readonly reviewTaskIds: readonly string[];
}): string {
  return createStableId({
    namespace: "area-task",
    caseId: input.caseId,
    entityKind: "interaction-reconciliation",
    identity: [
      { kind: "component", value: normalized(input.areaRef, "areaRef") },
      ...sortedUnique(input.reviewTaskIds).map((value) => ({
        kind: "semantic-key" as const,
        value
      }))
    ]
  });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Readonly<Record<string, unknown>>)
      .sort(([left], [right]) => left.localeCompare(right, "en"))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Stable content fingerprint for resumable Agent shards. */
export function interactionFingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
