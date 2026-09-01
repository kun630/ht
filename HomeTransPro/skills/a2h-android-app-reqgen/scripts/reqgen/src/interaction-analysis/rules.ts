import type { EffectKind } from "../contracts/common.ts";
import type { InteractionTrigger } from "../contracts/raw-fact.ts";
import {
  resolveAndroidInteractionTrigger
} from "../analysis/source-facts/android-interaction-registry.ts";
import {
  resolveComposeControlApi
} from "../analysis/source-facts/compose-api-registry.ts";
import type {
  InteractionClosePolicy,
  SourceCallbackObservation,
  SourceEffectObservation,
  SourceInteractionObservation
} from "./contracts.ts";

export interface ResolvedInteractionApi {
  readonly elementType?: string;
  readonly trigger?: InteractionTrigger;
  readonly bindingApi: string;
  readonly registryMatched: boolean;
}

const callbackNameTriggers: Readonly<Record<string, InteractionTrigger>> = {
  onClick: "click",
  onLongClick: "long-press",
  onCheckedChange: "toggle",
  onValueChange: "text-input",
  onSubmit: "text-submit",
  onDismiss: "back",
  onBack: "back",
  onSwipe: "swipe",
  onDrag: "drag",
  onSelect: "select"
};

const exactViewCallbackTriggers: Readonly<Record<string, InteractionTrigger>> = {
  setOnClickListener: "click",
  setOnLongClickListener: "long-press",
  setOnCheckedChangeListener: "toggle",
  setOnEditorActionListener: "text-submit",
  addTextChangedListener: "text-input",
  setOnItemClickListener: "select",
  setOnItemLongClickListener: "long-press",
  setOnTouchListener: "drag",
  setOnSeekBarChangeListener: "drag",
  handleOnBackPressed: "back"
};

/** Public UniApp/Vue template events whose user gesture is deterministic at
 * the binding site. Project-local component events deliberately stay unknown
 * unless the frozen UTG supplies a trigger hint. */
const uniAppEventTriggers: Readonly<Record<string, InteractionTrigger>> = {
  tap: "click",
  click: "click",
  longtap: "long-press",
  longpress: "long-press",
  change: "select",
  select: "select",
  input: "text-input",
  confirm: "text-submit",
  submit: "text-submit",
  swipe: "swipe",
  touchmove: "drag"
};

function uniAppEventName(value: string): string {
  return value.trim()
    .replace(/^@/u, "")
    .replace(/^v-on:/u, "")
    .split(".")[0]
    ?.toLowerCase() ?? "";
}

function xmlTrigger(
  observation: SourceInteractionObservation,
  callback: SourceCallbackObservation
): InteractionTrigger | undefined {
  const attribute = observation.sourceApi.attributeName;
  if (attribute === "android:onClick" || attribute === "onClick") {
    return "click";
  }
  if (observation.sourceApi.xmlKind === "menu-item") return "select";
  if (observation.sourceApi.xmlKind === "preference") {
    return callback.triggerHint ?? (
      /change|checked|value/iu.test(callback.callbackName ?? callback.parameterName ?? "")
        ? "select"
        : "click"
    );
  }
  return callback.triggerHint;
}

export function resolveInteractionApi(
  observation: SourceInteractionObservation,
  callback: SourceCallbackObservation
): ResolvedInteractionApi {
  if (observation.framework === "compose") {
    const api = resolveComposeControlApi(
      observation.sourceApi.owner,
      observation.sourceApi.name
    );
    const parameter = callback.parameterName ?? callback.callbackName;
    const trigger = parameter ? api?.callbacks[parameter] : undefined;
    return {
      ...(api ? { elementType: api.elementType } : {}),
      ...(trigger ?? callback.triggerHint
        ? { trigger: trigger ?? callback.triggerHint }
        : {}),
      bindingApi: [observation.sourceApi.owner, observation.sourceApi.name]
        .filter(Boolean)
        .join("#") + (parameter ? `#${parameter}` : ""),
      registryMatched: api !== undefined && trigger !== undefined
    };
  }
  if (observation.framework === "view") {
    const owner = observation.sourceApi.owner;
    const registryTrigger = owner
      ? resolveAndroidInteractionTrigger(
        owner,
        observation.sourceApi.name,
        callback.callbackName
      )
      : undefined;
    const exactTrigger = exactViewCallbackTriggers[observation.sourceApi.name];
    const trigger = registryTrigger ?? exactTrigger;
    return {
      ...(trigger ?? callback.triggerHint
        ? { trigger: trigger ?? callback.triggerHint }
        : {}),
      bindingApi: [owner, observation.sourceApi.name]
        .filter(Boolean)
        .join("#"),
      registryMatched: registryTrigger !== undefined ||
        (exactTrigger !== undefined && exactTrigger === callback.triggerHint)
    };
  }
  if (observation.framework === "uniapp") {
    const eventName = uniAppEventName(
      observation.sourceApi.attributeName ?? observation.sourceApi.name
    );
    const registryTrigger = uniAppEventTriggers[eventName];
    const trigger = registryTrigger ?? callback.triggerHint;
    return {
      ...(trigger ? { trigger } : {}),
      bindingApi: `uniapp#@${eventName || observation.sourceApi.name}`,
      registryMatched: registryTrigger !== undefined
    };
  }
  const trigger = xmlTrigger(observation, callback);
  return {
    ...(trigger ? { trigger } : {}),
    bindingApi: `xml#${observation.sourceApi.xmlKind ?? "view"}#` +
      `${observation.sourceApi.attributeName ?? observation.sourceApi.name}`,
    registryMatched: trigger !== undefined
  };
}

/**
 * A project-local onXxx callback is a review candidate, never an automatically
 * trusted framework match. This convention is intentionally narrow.
 */
export function conventionalTrigger(
  callback: SourceCallbackObservation
): InteractionTrigger | undefined {
  const name = callback.parameterName ?? callback.callbackName;
  return name ? callbackNameTriggers[name] : undefined;
}

const roleKinds: Readonly<Record<
  NonNullable<SourceEffectObservation["semanticRole"]>,
  EffectKind
>> = {
  navigation: "navigate-area",
  "show-surface": "show-surface",
  "close-surface": "close-surface",
  "state-write": "update-state",
  "business-command": "business-action",
  feedback: "show-feedback",
  external: "open-external",
  input: "input"
};

function knownEffectKind(effect: SourceEffectObservation): EffectKind | undefined {
  const owner = effect.calleeOwner ?? "";
  const name = effect.calleeName ?? "";
  if (
    name === "navigate" && (
      owner.startsWith("androidx.navigation.") ||
      owner.startsWith("cafe.adriel.voyager.")
    )
  ) return "navigate-area";
  if (
    (name === "show" || name === "makeText") &&
    /(?:Toast|Snackbar|Dialog)/u.test(owner)
  ) return /Dialog/u.test(owner) ? "show-surface" : "show-feedback";
  if (
    /^(?:cancel|dismiss|dismissAllowingStateLoss|dismissNow|exitApp|finish|finishAffinity|finishAfterTransition|finishAndRemoveTask|navigateUp|onBackPressed|popBackStack|popBackStackImmediate)$/u
      .test(name) &&
    (
      owner.length === 0 ||
      /(?:Activity|BackPressed|Dialog|FragmentManager|NavController|Navigator)/u
        .test(owner)
    )
  ) return "close-surface";
  if (
    (name === "emit" || name === "setValue" || name === "update") &&
    /(?:StateFlow|MutableState|LiveData|DataStore|SharedPreferences|MMKV)/u
      .test(owner)
  ) return "update-state";
  return undefined;
}

/**
 * Exact framework close APIs have materially different product semantics.
 * Keep this independent of UTG: an absent reverse link must not turn a proven
 * history operation into an unresolved navigation, while Activity exit must
 * never invent an in-app predecessor.
 */
export function closePolicyForEffect(
  effect: SourceEffectObservation
): InteractionClosePolicy | undefined {
  if (effect.closePolicy) return effect.closePolicy;
  const name = effect.calleeName ?? "";
  if (
    /^(?:navigateUp|onBackPressed|popBackStack|popBackStackImmediate)$/u
      .test(name)
  ) return "history-pop";
  if (
    /^(?:exitApp|finish|finishAffinity|finishAfterTransition|finishAndRemoveTask)$/u
      .test(name)
  ) return "host-exit";
  if (/^(?:cancel|dismiss|dismissAllowingStateLoss|dismissNow)$/u.test(name)) {
    return "overlay-dismiss";
  }
  return undefined;
}

export function classifyEffect(
  effect: SourceEffectObservation
): {
  readonly kind: EffectKind;
  readonly deterministic: boolean;
  readonly closePolicy?: InteractionClosePolicy;
} {
  const closePolicy = closePolicyForEffect(effect);
  if (effect.effectKindHint) {
    return {
      kind: effect.effectKindHint,
      deterministic: true,
      ...(effect.effectKindHint === "close-surface" && closePolicy
        ? { closePolicy }
        : {})
    };
  }
  if (effect.semanticRole) {
    const kind = roleKinds[effect.semanticRole];
    return {
      kind,
      deterministic: true,
      ...(kind === "close-surface" && closePolicy ? { closePolicy } : {})
    };
  }
  const known = knownEffectKind(effect);
  return known
    ? {
      kind: known,
      deterministic: true,
      ...(known === "close-surface" && closePolicy ? { closePolicy } : {})
    }
    : { kind: "unknown", deterministic: false };
}
