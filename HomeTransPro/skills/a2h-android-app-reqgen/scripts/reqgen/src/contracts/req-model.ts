import type {
  CommonArtifact,
  SupportedValue,
  UnresolvedItem,
  UnresolvedValue
} from "./artifact.ts";
import type {
  SemanticCompleteness,
  SemanticLimitation
} from "./semantic-completeness.ts";
import type { EffectKind } from "./common.ts";

export interface TextItem {
  readonly id: string;
  readonly text: string;
  readonly supportRefs: readonly string[];
}

export interface ReqConditionAlternative {
  readonly conditions: readonly TextItem[];
  readonly supportRefs: readonly string[];
}

export interface ReqEffectItem extends TextItem {
  readonly kind?: EffectKind;
  readonly conditionAlternatives?: readonly ReqConditionAlternative[];
  readonly stateKey?: SupportedValue<string>;
  readonly value?: SupportedValue;
}

export interface ReqFeatureAreaTarget {
  readonly kind: "area";
  readonly ref: string;
  readonly displayName: SupportedValue<string>;
  readonly supportRefs: readonly string[];
}

export interface ReqFeatureExternalTarget {
  readonly kind: "external";
  readonly ref: string;
  readonly displayName: SupportedValue<string>;
  readonly presentation?: "direct" | "chooser";
  readonly intentAction?: SupportedValue<string>;
  readonly mimeType?: SupportedValue<string>;
  readonly uri?: SupportedValue<string>;
  readonly supportRefs: readonly string[];
}

export interface ReqFeatureHistoryTarget {
  readonly kind: "history-back";
  readonly refs: readonly string[];
  readonly displayName: SupportedValue<string>;
  readonly supportRefs: readonly string[];
}

export interface ReqFeatureConditionalTarget {
  readonly kind: "conditional-area-set";
  readonly refs: readonly string[];
  readonly branches?: readonly {
    readonly ref: string;
    readonly conditions: readonly TextItem[];
    readonly conditionAlternatives: readonly ReqConditionAlternative[];
    readonly supportRefs: readonly string[];
  }[];
  readonly displayName: SupportedValue<string>;
  readonly supportRefs: readonly string[];
}

export type ReqFeatureAlternativeBranchTarget =
  | ReqFeatureAreaTarget
  | ReqFeatureExternalTarget
  | UnresolvedValue;

/**
 * Preserves every target branch when one Action has a target combination that
 * cannot be represented by the legacy Area-only conditional target. This is
 * intentionally branch-oriented: a resolved target must not erase an
 * unresolved sibling, and an unresolved sibling must not hide known targets.
 */
export interface ReqFeatureAlternativeTargetBranch {
  readonly target: ReqFeatureAlternativeBranchTarget;
  readonly conditions: readonly TextItem[];
  readonly conditionAlternatives: readonly ReqConditionAlternative[];
  readonly supportRefs: readonly string[];
}

export interface ReqFeatureAlternativeTargetSet {
  readonly kind: "alternative-target-set";
  readonly branches: readonly ReqFeatureAlternativeTargetBranch[];
  readonly displayName: SupportedValue<string>;
  readonly supportRefs: readonly string[];
}

export type ReqInteractionTarget =
  | ReqFeatureAreaTarget
  | ReqFeatureExternalTarget
  | ReqFeatureHistoryTarget
  | ReqFeatureConditionalTarget
  | ReqFeatureAlternativeTargetSet
  | UnresolvedValue;

/**
 * One independently observable way to operate a Control. Keeping the Action
 * reference and all Action-owned semantics together prevents click, long-press
 * and value-commit callbacks on the same physical Control from being projected
 * as duplicate REQ features.
 */
export interface ReqInteraction {
  readonly id: string;
  readonly actionRef: string;
  readonly trigger: string;
  readonly conditions: readonly TextItem[];
  readonly effects: readonly ReqEffectItem[];
  readonly target?: ReqInteractionTarget;
  readonly unresolvedRefs: readonly string[];
  readonly supportRefs: readonly string[];
}

/** End-to-end Feature boundary across one owning Area and subordinate Areas. */
export interface ReqFeatureBundle {
  readonly ownerAreaRef: string;
  readonly supportingAreaRefs: readonly string[];
  /** Exact, non-display-name evidence that establishes the bundle boundary. */
  readonly relation?: {
    readonly kind: "preference-choice";
    readonly semanticKey: string;
    readonly supportRefs: readonly string[];
  };
}

export interface ReqFeature {
  readonly id: string;
  readonly controlRef: string;
  readonly displayName: SupportedValue<string>;
  /**
   * Canonical interaction representation. Current StageM artifacts always
   * populate this with exactly one item for every Action owned by the Control.
   * It remains optional so v1 artifacts produced before the Control-centric
   * representation was introduced can still be rendered.
   */
  readonly interactions?: readonly ReqInteraction[];
  /** @deprecated Read `interactions[].trigger` for Action-specific semantics. */
  readonly trigger: string;
  readonly enabled?: SupportedValue<boolean>;
  readonly defaultValue?: SupportedValue;
  readonly options: readonly {
    readonly value: string;
    readonly supportRefs: readonly string[];
  }[];
  /** @deprecated Read `interactions[].conditions` for Action-specific semantics. */
  readonly conditions: readonly TextItem[];
  /** @deprecated Read `interactions[].effects` for Action-specific semantics. */
  readonly effects: readonly ReqEffectItem[];
  /** @deprecated Read `interactions[].target` for Action-specific semantics. */
  readonly target?: ReqInteractionTarget;
  readonly unresolvedRefs: readonly string[];
  readonly supportRefs: readonly string[];
  /**
   * Area provenance for the end-to-end requirement represented by this
   * Feature. `ownerAreaRef` is always the Area that owns `controlRef` in the
   * AreaGraph. A supporting Area is a subordinate surface (for example a
   * single-owner choice dialog) that participates in the interaction without
   * becoming a second, duplicate requirement section.
   *
   * Optional for req-model v1 readers; current StageM output populates it
   * during deterministic REQ projection.
   */
  readonly areaScope?: ReqFeatureBundle;
}

export interface ResolvedCanonicalPath {
  readonly status: "resolved";
  readonly reachability: "unconditional" | "conditional";
  readonly pathRef: string;
  readonly segments: readonly {
    readonly areaRef: string;
    readonly areaName: string;
    readonly action?: string;
    readonly controlName?: string;
    readonly targetAreaName?: string;
  }[];
}

export interface UnreachableCanonicalPath {
  readonly status: "unreachable";
  readonly reachability: "unreachable";
  readonly pathRef: string;
  readonly alternatePathRefs: readonly string[];
}

export interface ReqArea {
  readonly id: string;
  readonly areaRef: string;
  readonly displayName: SupportedValue<string>;
  readonly canonicalPath:
    | ResolvedCanonicalPath
    | UnreachableCanonicalPath
    | UnresolvedValue;
  readonly preconditions: readonly TextItem[];
  readonly descriptionItems: readonly TextItem[];
  readonly features: readonly ReqFeature[];
  readonly unresolvedRefs: readonly string[];
  readonly supportRefs: readonly string[];
  /**
   * Presentation projection over the lossless AreaGraph. Every graph Area is
   * still present exactly once in req-model.json. Stage2 renders only
   * `primary` Areas and structurally moves Features from a positively proven
   * host-shell `supporting` Area into its primary Area before prompting the
   * Agent. Mere visual containment does not make an Area supporting.
   */
  readonly projection?:
    | {
        readonly kind: "primary";
        readonly supportingAreaRefs: readonly string[];
      }
    | {
        readonly kind: "supporting";
        readonly primaryAreaRef: string;
        /** `embedded-content` is retained as the v1 wire value for a proven
         * structural host shell; it must not be inferred from embed alone. */
        readonly reason: "embedded-content" | "transient-surface";
        /** Present when one Feature exclusively owns a transient surface. */
        readonly ownerFeatureRef?: string;
      };
}

export interface ReqModelArtifact extends CommonArtifact<"req-model"> {
  /** Always populated by the StageM finalizer. */
  readonly semanticCompleteness?: SemanticCompleteness;
  /** Known analyzer boundaries retained for draft consumers and human review. */
  readonly limitations?: readonly SemanticLimitation[];
  readonly areas: readonly ReqArea[];
  readonly unresolved: readonly UnresolvedItem[];
}
