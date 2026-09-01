export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type NonEmptyReadonlyArray<T> = readonly [T, ...T[]];

export type EffectKind =
  | "navigate-area"
  | "open-external"
  | "update-state"
  | "business-action"
  | "show-surface"
  | "show-feedback"
  | "close-surface"
  | "input"
  | "unknown";

export interface ResourceConfiguration {
  readonly locale: string;
  /** `unspecified` is used by source-only StageM, which does not select or
   * merge an Android build resource variant. */
  readonly orientation: "portrait" | "landscape" | "unspecified";
  readonly uiMode: "notnight" | "night" | "unspecified";
  readonly apiLevel?: number;
  readonly density?: string;
  readonly smallestWidthDp?: number;
}

export interface AnalysisTarget {
  readonly applicationModule: string;
  readonly buildVariant: string;
  readonly resourceConfiguration: ResourceConfiguration;
}

export const semanticIdentityKinds = [
  "application",
  "variant",
  "component",
  "symbol",
  "resource",
  "route",
  "container",
  "control",
  "callback",
  "state",
  "entry",
  "external-target",
  "semantic-position",
  "semantic-key"
] as const;

export type SemanticIdentityKind = typeof semanticIdentityKinds[number];

/**
 * A semantic identity deliberately excludes line numbers and discovery order.
 * A pager position or another product-significant position may use
 * `semantic-position`; a worker's array index may not.
 */
export interface SemanticIdentityPart {
  readonly kind: SemanticIdentityKind;
  readonly value: string;
}

export type SourceKind =
  | "manifest"
  | "resource"
  | "xml"
  | "java"
  | "kotlin"
  | "generated"
  | "other";

export interface SourceRange {
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
}

export interface SourceLocation {
  readonly sourceKind: SourceKind;
  readonly path: string;
  readonly anchor: string;
  readonly range: SourceRange;
  readonly symbol?: string;
}
