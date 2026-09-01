import type {
  EffectKind,
  JsonValue,
  NonEmptyReadonlyArray,
  SemanticIdentityPart,
  SourceLocation
} from "./common.ts";

export const RAW_FACT_CONTRACT_VERSION = "1.0.0" as const;

export const rawFactKinds = [
  "component",
  "component-variant",
  "entry-point",
  "resource-value",
  "ui-element",
  "ui-property",
  "container-binding",
  "callback",
  "interaction-binding",
  "callback-flow",
  "condition",
  "behavior-effect",
  "navigation-target"
] as const;

export type RawFactKind = typeof rawFactKinds[number];
export type RawConfidence = "high" | "medium" | "low";
export type RawEntityKey = string;

export type ManifestComponentOwnership =
  | "app"
  | "local-module"
  | "external-dependency";

export interface ManifestComponentSource {
  readonly ownership: Exclude<
    ManifestComponentOwnership,
    "external-dependency"
  >;
  readonly modulePath: string;
  readonly manifestPath: string;
  readonly sourceLine?: number;
}

/** Provenance of a component in the selected merged Android Manifest. */
export interface ManifestComponentProvenance {
  readonly ownership: ManifestComponentOwnership;
  readonly attribution:
    | "manifest-merger-blame"
    | "active-source-manifest"
    | "merged-manifest-only";
  readonly sources: readonly ManifestComponentSource[];
}

export interface ComponentData {
  readonly componentType:
    | "application"
    | "activity"
    | "fragment"
    | "composable"
    | "compose-destination"
    | "dialog"
    | "drawer"
    | "bottom-sheet"
    | "overlay"
    | "pager"
    | "pager-page"
    | "inline-detail-surface"
    | "popup"
    | "widget"
    | "receiver"
    | "project"
    | "other";
  readonly qualifiedName: string;
  /**
   * Reusable Compose declarations can contain a surface definition that is
   * not itself one product Area. Once exact invocations are available, the
   * declaration is retained as provenance and each invocation becomes the
   * concrete surface instance used by the graph.
   */
  readonly analysisRole?: "declaration-template" | "call-site-instance";
  readonly applicationModule: string;
  /** JVM declaration shape when this component is backed by local source. */
  readonly declarationKind?:
    | "class"
    | "interface"
    | "object"
    | "enum"
    | "annotation"
    | "anonymous-class";
  /**
   * Whether a local JVM declaration can represent a concrete runtime
   * component. Missing means the component did not come from a declaration
   * that can prove this distinction (for example, a Manifest-only entry).
   */
  readonly declarationStatus?: "abstract" | "concrete";
  readonly uiTechnology?: "views" | "compose" | "remote-views" | "mixed";
  readonly layoutResource?: string;
  readonly exported?: boolean;
  readonly manifestProvenance?: ManifestComponentProvenance;
}

/**
 * A statically enumerable, user-visible state of one component. This is kept
 * separate from `component`: the underlying Android/Compose destination is
 * still one source declaration, while distinct scalar inputs can make it
 * present materially different controls or content to the user.
 */
export interface ComponentVariantData {
  readonly componentKey: RawEntityKey;
  /** Stable declaration identity of the scalar state slot. */
  readonly stateKey: string;
  readonly value: JsonValue;
  /** Human-readable name only when it is grounded in visible branch evidence. */
  readonly displayName?: string;
  /** Mutually exclusive source conditions that select this state. */
  readonly conditionKeys: readonly RawEntityKey[];
  /** User callbacks proved to enter this exact state value. */
  readonly entryCallbackKeys: readonly RawEntityKey[];
  /** Controls proved to be visible in this state; absent means not enumerated. */
  readonly visibleElementKeys?: readonly RawEntityKey[];
}

export interface EntryPointData {
  readonly entryKind:
    | "launcher"
    | "deep-link"
    | "notification"
    | "widget"
    | "shortcut";
  readonly category: "normal" | "alternate";
  readonly componentKey: RawEntityKey;
  readonly action?: string;
  readonly uri?: string;
  readonly conditionKeys: readonly RawEntityKey[];
  /**
   * Startup branches derived beneath one technical launcher. The default
   * branch is the clean-install/source-declared baseline, a conditional
   * branch requires an explicit configuration/runtime state, and an override
   * supersedes the normal start selection (for example an integrity gate).
   */
  readonly startupRole?: "default" | "conditional" | "override";
  /** Technical launcher entry from which this visible startup branch came. */
  readonly parentEntryKey?: RawEntityKey;
  /**
   * Product-facing prerequisites. `conditionKeys` remains the complete
   * routing guard set; omitted means every routing guard is also a
   * prerequisite for legacy facts.
   */
  readonly preconditionKeys?: readonly RawEntityKey[];
}

export interface ResourceValueData {
  readonly resourceType: string;
  readonly resourceName: string;
  readonly configuration: string;
  readonly value: JsonValue;
}

export interface UiElementData {
  readonly ownerKey: RawEntityKey;
  readonly elementType: string;
  readonly actionable: boolean;
  /** Framework that produced this element; `uniapp` lets the name policy fall
   * back to the component tag name when no literal text survives. */
  readonly framework?: string;
  readonly resourceId?: string;
  readonly symbol?: string;
  /**
   * A reusable Compose declaration contributes a control template. Once an
   * exact invocation is known, the product control is represented by the
   * corresponding call-site instance instead of that shared template.
   */
  readonly analysisRole?: "declaration-template" | "call-site-instance";
  readonly visibleText?: string;
  readonly contentDescription?: string;
  readonly associatedLabel?: string;
  readonly iconResource?: string;
  readonly dynamicIdentity?: string;
}

export interface UiPropertyData {
  readonly ownerKey: RawEntityKey;
  readonly property: string;
  readonly value: JsonValue;
}

export interface ContainerBindingData {
  readonly bindingKind:
    | "layout"
    | "fragment"
    | "compose-content"
    | "navigation"
    | "pager"
    | "surface"
    | "view-binding";
  readonly hostKey: RawEntityKey;
  readonly contentKeys: NonEmptyReadonlyArray<RawEntityKey>;
  readonly initialContentKey?: RawEntityKey;
}

export interface CallbackData {
  readonly ownerKey: RawEntityKey;
  readonly callableSymbol: string;
  readonly callbackKind:
    | "lambda"
    | "anonymous-class"
    | "method-reference"
    | "xml-handler"
    | "function";
  readonly parameterName?: string;
}

export type InteractionTrigger =
  | "click"
  | "long-press"
  | "select"
  | "toggle"
  | "text-input"
  | "text-submit"
  | "back"
  | "swipe"
  | "drag";

export interface InteractionBindingData {
  readonly elementKey: RawEntityKey;
  readonly callbackKey: RawEntityKey;
  readonly trigger: InteractionTrigger;
  readonly bindingApi: string;
}

export interface CallbackFlowData {
  readonly fromCallbackKey: RawEntityKey;
  readonly toCallbackKey: RawEntityKey;
  readonly flowKind:
    | "argument-to-parameter"
    | "stored-callback"
    | "listener-invocation"
    | "method-reference"
    | "direct-call"
    | "event-channel"
    | "return-flow";
  readonly parameterName?: string;
  /**
   * Stable raw invocation identity shared by a direct-call edge and callback
   * arguments supplied at that exact call site. Consumers use it to prevent a
   * reusable formal callback slot from joining unrelated invocations.
   */
  readonly callSiteKey?: string;
  /** Stable declaration identity of an asynchronous event channel. */
  readonly eventChannelKey?: string;
  /** Resolved concrete event/command subtype carried by the channel. */
  readonly eventType?: string;
  /** Structured constructor payload retained without parsing source text. */
  readonly eventPayload?: Readonly<Record<string, JsonValue>>;
  /**
   * Branch predicates that guard execution across this call edge. Value-flow
   * edges normally omit this field; direct calls and callback invocations can
   * carry exact UAST branch context.
   */
  readonly conditionKeys?: readonly RawEntityKey[];
}

export interface ConditionData {
  readonly ownerKey: RawEntityKey;
  readonly expressionAnchor: string;
  readonly plainLanguage: string;
  readonly valueKind: "static" | "runtime" | "configuration";
  /** Distinguishes whether a Control predicate governs presence or usability. */
  readonly conditionRole?: "visibility" | "enabled";
  /**
   * Marks a condition that remains a prerequisite of a user path rather than
   * an internal UI activation state established by an earlier interaction.
   */
  readonly pathRequirement?: "runtime-availability";
}

export interface BehaviorEffectData {
  readonly callbackKey: RawEntityKey;
  readonly effectKind: EffectKind;
  /** Source-backed plain-language effect description, when statically known. */
  readonly description?: string;
  readonly targetKey?: RawEntityKey;
  readonly stateKey?: RawEntityKey;
  readonly value?: JsonValue;
  /** Navigation/history semantics for close-surface effects. */
  readonly closePolicy?:
    | "history-pop"
    | "host-exit"
    | "overlay-dismiss";
  /** Whether a transition is automatic startup work or user initiated. */
  readonly transitionMode?: "startup-auto" | "user";
  /**
   * Exact branch predicates that guard this effect. An explicitly empty
   * array means the analyzer observed structured branch context and proved
   * that this effect is not guarded by one; `undefined` preserves v1
   * compatibility for imported/manual facts that predate branch contexts.
   */
  readonly conditionKeys?: readonly RawEntityKey[];
}

export interface NavigationTargetData {
  readonly effectKey: RawEntityKey;
  readonly targetKind: "component" | "route" | "external" | "dynamic";
  readonly targetKey?: RawEntityKey;
  readonly uri?: string;
  readonly intentAction?: string;
  /** How Android presents an external Intent to the user. */
  readonly presentation?: "direct" | "chooser";
  /** Statically resolved Intent MIME type, when one is declared. */
  readonly mimeType?: string;
}

export interface RawFactDataByKind {
  readonly component: ComponentData;
  readonly "component-variant": ComponentVariantData;
  readonly "entry-point": EntryPointData;
  readonly "resource-value": ResourceValueData;
  readonly "ui-element": UiElementData;
  readonly "ui-property": UiPropertyData;
  readonly "container-binding": ContainerBindingData;
  readonly callback: CallbackData;
  readonly "interaction-binding": InteractionBindingData;
  readonly "callback-flow": CallbackFlowData;
  readonly condition: ConditionData;
  readonly "behavior-effect": BehaviorEffectData;
  readonly "navigation-target": NavigationTargetData;
}

interface RawFactShape<K extends RawFactKind> {
  readonly kind: K;
  readonly identity: NonEmptyReadonlyArray<SemanticIdentityPart>;
  readonly confidence: RawConfidence;
  readonly evidence: NonEmptyReadonlyArray<SourceLocation>;
  readonly data: RawFactDataByKind[K];
  readonly relatedKeys?: readonly RawEntityKey[];
  readonly diagnosticIds?: readonly string[];
}

export type RawFactInput<K extends RawFactKind = RawFactKind> =
  K extends RawFactKind ? RawFactShape<K> : never;

export type RawFact<K extends RawFactKind = RawFactKind> =
  K extends RawFactKind
    ? RawFactShape<K> & {
      readonly contractVersion: typeof RAW_FACT_CONTRACT_VERSION;
    }
    : never;

function assertNonBlank(value: string, field: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${field} must not be blank`);
  }
}

export function defineRawFact<K extends RawFactKind>(
  input: RawFactInput<K>
): RawFact<K> {
  input.identity.forEach((part, index) =>
    assertNonBlank(part.value, `identity[${index}].value`)
  );
  input.evidence.forEach((location, index) => {
    assertNonBlank(location.path, `evidence[${index}].path`);
    assertNonBlank(location.anchor, `evidence[${index}].anchor`);
    if (
      location.range.startLine < 1 ||
      location.range.endLine < location.range.startLine
    ) {
      throw new Error(`evidence[${index}].range is invalid`);
    }
  });
  return {
    ...input,
    contractVersion: RAW_FACT_CONTRACT_VERSION
  } as RawFact<K>;
}
