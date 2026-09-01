import { z } from "zod";

import {
  INTERACTION_ANALYSIS_CONTRACT_VERSION,
  type InteractionAreaOutput,
  type InteractionShardOutput
} from "./contracts.ts";

const nonBlank = z.string().trim().min(1);

const citationSchema = z.object({
  file: nonBlank,
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  snippet: nonBlank
}).superRefine((citation, context) => {
  if (citation.endLine < citation.startLine) {
    context.addIssue({
      code: "custom",
      path: ["endLine"],
      message: "endLine must not precede startLine"
    });
  }
});

const conditionSchema = z.object({
  semanticKey: nonBlank,
  expression: nonBlank,
  plainLanguage: nonBlank.optional(),
  valueKind: z.enum(["static", "runtime", "configuration"])
});

const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("area"), areaRef: nonBlank }),
  z.object({
    kind: z.literal("external"),
    uri: nonBlank.optional(),
    intentAction: nonBlank.optional()
  }),
  z.object({ kind: z.literal("unresolved"), reasonCode: nonBlank })
]);

const sourceLocationSchema = z.object({
  sourceKind: z.enum([
    "manifest",
    "resource",
    "xml",
    "java",
    "kotlin",
    "generated",
    "other"
  ]),
  path: nonBlank,
  anchor: nonBlank,
  range: z.object({
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    startColumn: z.number().int().min(1).optional(),
    endColumn: z.number().int().min(1).optional()
  }),
  symbol: nonBlank.optional()
});

const controlPropertySchema = z.discriminatedUnion("status", [
  z.object({
    semanticKey: nonBlank,
    property: nonBlank,
    status: z.literal("resolved"),
    value: z.unknown(),
    confidence: z.enum(["high", "medium", "low"]),
    evidence: z.array(sourceLocationSchema).min(1),
    provenance: z.object({
      kind: z.enum(["source", "framework-contract"]),
      id: nonBlank
    })
  }),
  z.object({
    semanticKey: nonBlank,
    property: nonBlank,
    status: z.literal("unresolved"),
    reasonCode: nonBlank,
    message: nonBlank,
    evidence: z.array(sourceLocationSchema).min(1),
    provenance: z.object({
      kind: z.enum(["source", "framework-contract"]),
      id: nonBlank
    })
  })
]);

const effectSchema = z.object({
  semanticKey: nonBlank,
  kind: z.enum([
    "navigate-area",
    "open-external",
    "update-state",
    "business-action",
    "show-surface",
    "show-feedback",
    "close-surface",
    "input",
    "unknown"
  ]),
  target: targetSchema.optional(),
  stateKey: nonBlank.optional(),
  value: z.unknown().optional(),
  description: nonBlank.optional(),
  closePolicy: z.enum([
    "history-pop",
    "host-exit",
    "overlay-dismiss"
  ]).optional(),
  conditionKeys: z.array(nonBlank),
  confidence: z.enum(["high", "medium", "low"]),
  evidence: z.array(sourceLocationSchema).min(1),
  utgEdgeRef: nonBlank.optional()
});

export const interactionDraftSchema = z.object({
  areaRef: nonBlank.optional(),
  areaCandidates: z.array(nonBlank),
  control: z.object({
    semanticKey: nonBlank,
    kind: nonBlank,
    visibleText: nonBlank.optional(),
    contentDescription: nonBlank.optional(),
    associatedLabel: nonBlank.optional(),
    resourceId: nonBlank.optional(),
    symbol: nonBlank.optional(),
    properties: z.array(controlPropertySchema).optional()
  }),
  action: z.object({
    semanticKey: nonBlank,
    trigger: z.enum([
      "click",
      "long-press",
      "select",
      "toggle",
      "text-input",
      "text-submit",
      "back",
      "swipe",
      "drag",
      "unknown"
    ]),
    bindingApi: nonBlank,
    callableSymbol: nonBlank,
    callbackKind: z.enum([
      "lambda",
      "anonymous-class",
      "method-reference",
      "xml-handler",
      "function"
    ]),
    conditions: z.array(conditionSchema),
    effects: z.array(effectSchema)
  }),
  utgEdgeRef: nonBlank.optional()
});

const controlIdentityAnchorSchema = z.object({
  kind: z.enum([
    "resource-id",
    "preference-key",
    "menu-id",
    "test-tag",
    "binding-symbol",
    "ast-binding"
  ]),
  value: nonBlank,
  sourcePath: nonBlank.optional(),
  ownerSymbol: nonBlank.optional()
}).strict();

const actionIdentityAnchorSchema = z.object({
  kind: z.enum(["callback-symbol", "xml-handler", "binding-site"]),
  value: nonBlank,
  sourcePath: nonBlank.optional(),
  ownerSymbol: nonBlank.optional()
}).strict();

const identityAnchorsSchema = z.object({
  control: controlIdentityAnchorSchema,
  action: actionIdentityAnchorSchema
}).strict();

const decisionSchema = z.object({
  candidateKey: nonBlank,
  disposition: z.enum(["accept", "correct", "exclude"]),
  rationale: nonBlank,
  reasonCode: nonBlank.optional(),
  correctedInteraction: interactionDraftSchema.optional(),
  citations: z.array(citationSchema).optional()
}).strict().superRefine((decision, context) => {
  if (decision.disposition === "correct" && !decision.correctedInteraction) {
    context.addIssue({
      code: "custom",
      path: ["correctedInteraction"],
      message: "correct disposition requires correctedInteraction"
    });
  }
  if (decision.disposition === "correct" && !decision.citations?.length) {
    context.addIssue({
      code: "custom",
      path: ["citations"],
      message: "correct disposition requires at least one citation"
    });
  }
  if (decision.disposition === "exclude" && !decision.reasonCode) {
    context.addIssue({
      code: "custom",
      path: ["reasonCode"],
      message: "exclude disposition requires reasonCode"
    });
  }
});

const discoverySchema = z.object({
  discoveryKey: nonBlank,
  interaction: interactionDraftSchema,
  identityAnchors: identityAnchorsSchema,
  rationale: nonBlank,
  citations: z.array(citationSchema).min(1)
}).strict();

const coverageSchema = z.object({
  status: z.enum([
    "extracted-with-interactions",
    "extracted-no-interaction",
    "incomplete"
  ]),
  rationale: nonBlank
}).strict();

export const interactionShardOutputSchema = z.object({
  contractVersion: z.literal(INTERACTION_ANALYSIS_CONTRACT_VERSION),
  taskId: nonBlank,
  inputFingerprint: nonBlank,
  finalized: z.literal(true),
  decisions: z.array(decisionSchema)
}).strict();

const restorationSchema = z.object({
  candidateKey: nonBlank,
  rationale: nonBlank,
  citations: z.array(citationSchema).min(1)
}).strict();

const areaOverrideSchema = z.object({
  candidateKey: nonBlank,
  disposition: z.enum(["correct", "exclude"]),
  rationale: nonBlank,
  reasonCode: nonBlank.optional(),
  correctedInteraction: interactionDraftSchema.optional(),
  citations: z.array(citationSchema).min(1)
}).strict().superRefine((override, context) => {
  if (override.disposition === "correct" && !override.correctedInteraction) {
    context.addIssue({
      code: "custom",
      path: ["correctedInteraction"],
      message: "Area correct override requires correctedInteraction"
    });
  }
  if (override.disposition === "exclude" && !override.reasonCode) {
    context.addIssue({
      code: "custom",
      path: ["reasonCode"],
      message: "Area exclude override requires reasonCode"
    });
  }
});

const actionGroupSchema = z.object({
  actionGroupKey: nonBlank,
  trigger: z.enum([
    "click",
    "long-press",
    "select",
    "toggle",
    "text-input",
    "text-submit",
    "back",
    "swipe",
    "drag"
  ]),
  identityAnchor: actionIdentityAnchorSchema,
  candidateKeys: z.array(nonBlank),
  discoveryKeys: z.array(nonBlank)
}).strict();

const controlGroupSchema = z.object({
  controlGroupKey: nonBlank,
  identityAnchor: controlIdentityAnchorSchema,
  candidateKeys: z.array(nonBlank),
  discoveryKeys: z.array(nonBlank),
  actions: z.array(actionGroupSchema).min(1)
}).strict();

export const interactionAreaOutputSchema = z.object({
  contractVersion: z.literal(INTERACTION_ANALYSIS_CONTRACT_VERSION),
  taskId: nonBlank,
  inputFingerprint: nonBlank,
  finalized: z.literal(true),
  restorations: z.array(restorationSchema),
  overrides: z.array(areaOverrideSchema),
  discoveries: z.array(discoverySchema),
  controlGroups: z.array(controlGroupSchema),
  coverage: coverageSchema
}).strict();

export type ParsedInteractionShardOutput =
  | {
    readonly success: true;
    readonly data: InteractionShardOutput;
  }
  | {
    readonly success: false;
    readonly issues: readonly string[];
  };

export function parseInteractionShardOutput(
  value: unknown
): ParsedInteractionShardOutput {
  const result = interactionShardOutputSchema.safeParse(value);
  if (result.success) {
    return {
      success: true,
      data: result.data as unknown as InteractionShardOutput
    };
  }
  return {
    success: false,
    issues: result.error.issues.map((issue) =>
      `${issue.path.join(".") || "output"}: ${issue.message}`
    )
  };
}

export type ParsedInteractionAreaOutput =
  | { readonly success: true; readonly data: InteractionAreaOutput }
  | { readonly success: false; readonly issues: readonly string[] };

export function parseInteractionAreaOutput(
  value: unknown
): ParsedInteractionAreaOutput {
  const result = interactionAreaOutputSchema.safeParse(value);
  if (result.success) {
    return {
      success: true,
      data: result.data as unknown as InteractionAreaOutput
    };
  }
  return {
    success: false,
    issues: result.error.issues.map((issue) =>
      `${issue.path.join(".") || "output"}: ${issue.message}`
    )
  };
}
