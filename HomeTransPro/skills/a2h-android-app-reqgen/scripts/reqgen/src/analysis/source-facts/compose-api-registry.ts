import type { JsonValue } from "../../contracts/common.ts";
import type { InteractionTrigger } from "../../contracts/raw-fact.ts";

/**
 * Version of the resolved Compose public-API semantics consumed by source
 * normalization. Bump this when an API selector or its semantic contract
 * changes; application names and project-local wrappers never belong here.
 */
export const COMPOSE_API_SEMANTIC_REGISTRY_VERSION = "1.0.0" as const;

export interface ComposeControlApi {
  readonly apiName: string;
  readonly elementType: string;
  readonly callbacks: Readonly<Record<string, InteractionTrigger>>;
  readonly namingParameters: readonly string[];
  readonly nestedTextRole: "visibleText" | "associatedLabel";
  readonly defaultValueParameter?: string;
  readonly options?: readonly JsonValue[];
}

export interface ComposeSurfaceApi {
  readonly apiName: string;
  readonly componentType:
    | "dialog"
    | "drawer"
    | "bottom-sheet"
    | "pager"
    | "popup";
  readonly bindingKind: "surface" | "pager";
  readonly contentParameters: readonly string[];
  readonly titleParameters: readonly string[];
  readonly genericName: string;
  /** Resolved state arguments used to correlate a Pager with its state. */
  readonly stateParameters: readonly string[];
  /** Finite item-count arguments, when the Pager API owns that value. */
  readonly countParameters?: readonly string[];
}

export interface ComposePagerStateFactoryApi {
  readonly apiName: string;
  readonly initialPageParameters: readonly string[];
  readonly defaultInitialPage: number;
}

export interface ComposePagerTransitionApi {
  readonly apiName: string;
  readonly targetPageParameters: readonly string[];
  readonly animation: "immediate" | "animated";
}

export interface ComposeLifecycleEffectApi {
  readonly apiName: string;
  readonly blockParameters: readonly string[];
  readonly lifecycleKind: "composition-start";
}

interface ApiSelector {
  readonly ownerPrefixes: readonly string[];
  readonly apiNames: readonly string[];
}

interface RegistryEntry<T> {
  readonly selector: ApiSelector;
  readonly semantics: Omit<T, "apiName"> & {
    readonly apiName?: string;
  };
}

const materialOwnerPrefixes = [
  "androidx.compose.material.",
  "androidx.compose.material3."
] as const;

const foundationOwnerPrefixes = [
  "androidx.compose.foundation."
] as const;

const pagerOwnerPrefixes = [
  "androidx.compose.foundation.pager.",
  "com.google.accompanist.pager."
] as const;

function controlEntries(
  apiNames: readonly string[],
  semantics: Omit<ComposeControlApi, "apiName">,
  ownerPrefixes: readonly string[] = materialOwnerPrefixes
): readonly RegistryEntry<ComposeControlApi>[] {
  return apiNames.map((apiName) => ({
    selector: { ownerPrefixes, apiNames: [apiName] },
    semantics: { ...semantics, apiName }
  }));
}

const controlRegistry: readonly RegistryEntry<ComposeControlApi>[] = [
  ...controlEntries(
    [
      "Button",
      "ElevatedButton",
      "FilledTonalButton",
      "OutlinedButton",
      "TextButton",
      "FloatingActionButton",
      "SmallFloatingActionButton",
      "LargeFloatingActionButton",
      "ExtendedFloatingActionButton"
    ],
    {
      elementType: "button",
      callbacks: { onClick: "click" },
      namingParameters: ["content", "text"],
      nestedTextRole: "visibleText"
    }
  ),
  ...controlEntries(
    ["IconButton"],
    {
      elementType: "icon-button",
      callbacks: { onClick: "click" },
      namingParameters: ["content", "text"],
      nestedTextRole: "visibleText"
    }
  ),
  ...controlEntries(
    ["IconToggleButton"],
    {
      elementType: "icon-button",
      callbacks: { onCheckedChange: "toggle" },
      namingParameters: ["content", "text"],
      nestedTextRole: "visibleText",
      defaultValueParameter: "checked",
      options: [false, true]
    }
  ),
  ...controlEntries(
    ["DropdownMenuItem", "NavigationDrawerItem"],
    {
      elementType: "menu-item",
      callbacks: { onClick: "click" },
      namingParameters: ["text", "label"],
      nestedTextRole: "visibleText"
    }
  ),
  ...controlEntries(
    ["Checkbox"],
    {
      elementType: "checkbox",
      callbacks: { onCheckedChange: "toggle" },
      namingParameters: [],
      nestedTextRole: "associatedLabel",
      defaultValueParameter: "checked",
      options: [false, true]
    }
  ),
  ...controlEntries(
    ["TriStateCheckbox"],
    {
      elementType: "checkbox",
      callbacks: { onClick: "toggle" },
      namingParameters: [],
      nestedTextRole: "associatedLabel",
      defaultValueParameter: "state",
      options: ["On", "Off", "Indeterminate"]
    }
  ),
  ...controlEntries(
    ["Switch"],
    {
      elementType: "switch",
      callbacks: { onCheckedChange: "toggle" },
      namingParameters: [],
      nestedTextRole: "associatedLabel",
      defaultValueParameter: "checked",
      options: [false, true]
    }
  ),
  ...controlEntries(
    ["RadioButton"],
    {
      elementType: "radio-button",
      callbacks: { onClick: "toggle" },
      namingParameters: [],
      nestedTextRole: "associatedLabel",
      defaultValueParameter: "selected",
      options: [false, true]
    }
  ),
  ...controlEntries(
    ["TextField", "OutlinedTextField"],
    {
      elementType: "text-field",
      callbacks: { onValueChange: "text-input" },
      namingParameters: ["label", "placeholder"],
      nestedTextRole: "associatedLabel",
      defaultValueParameter: "value"
    }
  ),
  ...controlEntries(
    ["BasicTextField"],
    {
      elementType: "text-field",
      callbacks: { onValueChange: "text-input" },
      namingParameters: ["label", "placeholder"],
      nestedTextRole: "associatedLabel",
      defaultValueParameter: "value"
    },
    foundationOwnerPrefixes
  ),
  ...controlEntries(
    ["Tab"],
    {
      elementType: "tab",
      callbacks: { onClick: "select" },
      namingParameters: ["content", "text"],
      nestedTextRole: "visibleText"
    }
  ),
  ...controlEntries(
    ["clickable"],
    {
      elementType: "modifier-action",
      callbacks: { onClick: "click" },
      namingParameters: [],
      nestedTextRole: "visibleText"
    },
    foundationOwnerPrefixes
  ),
  ...controlEntries(
    ["combinedClickable"],
    {
      elementType: "modifier-action",
      callbacks: {
        onClick: "click",
        onLongClick: "long-press"
      },
      namingParameters: [],
      nestedTextRole: "visibleText"
    },
    foundationOwnerPrefixes
  ),
  ...controlEntries(
    ["toggleable"],
    {
      elementType: "modifier-action",
      callbacks: { onValueChange: "toggle" },
      namingParameters: [],
      nestedTextRole: "visibleText",
      defaultValueParameter: "value",
      options: [false, true]
    },
    foundationOwnerPrefixes
  ),
  ...controlEntries(
    ["selectable"],
    {
      elementType: "modifier-action",
      callbacks: { onClick: "select" },
      namingParameters: [],
      nestedTextRole: "visibleText",
      defaultValueParameter: "selected",
      options: [false, true]
    },
    foundationOwnerPrefixes
  )
];

const surfaceRegistry: readonly RegistryEntry<ComposeSurfaceApi>[] = [
  {
    selector: {
      ownerPrefixes: ["androidx.compose.ui.window."],
      apiNames: ["Dialog"]
    },
    semantics: {
      componentType: "dialog",
      bindingKind: "surface",
      contentParameters: ["content"],
      titleParameters: [],
      genericName: "Dialog",
      stateParameters: []
    }
  },
  {
    selector: {
      ownerPrefixes: materialOwnerPrefixes,
      apiNames: ["AlertDialog"]
    },
    semantics: {
      componentType: "dialog",
      bindingKind: "surface",
      contentParameters: [
        "content",
        "confirmButton",
        "dismissButton",
        "icon",
        "title",
        "text"
      ],
      titleParameters: ["title"],
      genericName: "Alert Dialog",
      stateParameters: []
    }
  },
  {
    selector: {
      ownerPrefixes: materialOwnerPrefixes,
      apiNames: ["BasicAlertDialog"]
    },
    semantics: {
      componentType: "dialog",
      bindingKind: "surface",
      contentParameters: [
        "content",
        "confirmButton",
        "dismissButton",
        "icon",
        "title",
        "text"
      ],
      titleParameters: ["title"],
      genericName: "Basic Alert Dialog",
      stateParameters: []
    }
  },
  ...[
    "ModalNavigationDrawer",
    "DismissibleNavigationDrawer",
    "PermanentNavigationDrawer",
    "ModalDrawer",
    "BottomDrawer"
  ].map((apiName): RegistryEntry<ComposeSurfaceApi> => ({
    selector: { ownerPrefixes: materialOwnerPrefixes, apiNames: [apiName] },
    semantics: {
      apiName,
      componentType: "drawer",
      bindingKind: "surface",
      contentParameters: ["drawerContent"],
      titleParameters: [],
      genericName: apiName.replace(/([a-z0-9])([A-Z])/gu, "$1 $2"),
      stateParameters: ["drawerState"]
    }
  })),
  {
    selector: {
      ownerPrefixes: materialOwnerPrefixes,
      apiNames: ["ModalBottomSheet"]
    },
    semantics: {
      componentType: "bottom-sheet",
      bindingKind: "surface",
      contentParameters: ["content", "dragHandle"],
      titleParameters: [],
      genericName: "Modal Bottom Sheet",
      stateParameters: ["sheetState"]
    }
  },
  {
    selector: {
      ownerPrefixes: materialOwnerPrefixes,
      apiNames: ["BottomSheetScaffold"]
    },
    semantics: {
      componentType: "bottom-sheet",
      bindingKind: "surface",
      contentParameters: ["sheetContent", "sheetDragHandle"],
      titleParameters: [],
      genericName: "Bottom Sheet Scaffold",
      stateParameters: ["sheetState"]
    }
  },
  ...["HorizontalPager", "VerticalPager"].map(
    (apiName): RegistryEntry<ComposeSurfaceApi> => ({
      selector: { ownerPrefixes: pagerOwnerPrefixes, apiNames: [apiName] },
      semantics: {
        apiName,
        componentType: "pager",
        bindingKind: "pager",
        contentParameters: ["content", "pageContent"],
        titleParameters: [],
        genericName: apiName.replace(/([a-z0-9])([A-Z])/gu, "$1 $2"),
        stateParameters: ["state"],
        countParameters: ["count", "pageCount"]
      }
    })
  )
];

const pagerStateFactoryRegistry:
readonly RegistryEntry<ComposePagerStateFactoryApi>[] = [{
  selector: {
    ownerPrefixes: pagerOwnerPrefixes,
    apiNames: ["rememberPagerState"]
  },
  semantics: {
    initialPageParameters: ["initialPage", "initialPageIndex"],
    defaultInitialPage: 0
  }
}];

const pagerTransitionRegistry:
readonly RegistryEntry<ComposePagerTransitionApi>[] = [
  {
    selector: {
      ownerPrefixes: pagerOwnerPrefixes,
      apiNames: ["scrollToPage"]
    },
    semantics: {
      targetPageParameters: ["page", "pageIndex"],
      animation: "immediate"
    }
  },
  {
    selector: {
      ownerPrefixes: pagerOwnerPrefixes,
      apiNames: ["animateScrollToPage"]
    },
    semantics: {
      targetPageParameters: ["page", "pageIndex"],
      animation: "animated"
    }
  }
];

const lifecycleEffectRegistry:
readonly RegistryEntry<ComposeLifecycleEffectApi>[] = [{
  selector: {
    ownerPrefixes: ["androidx.compose.runtime."],
    apiNames: ["LaunchedEffect"]
  },
  semantics: {
    blockParameters: ["block"],
    lifecycleKind: "composition-start"
  }
}];

export const COMPOSE_API_SEMANTIC_REGISTRY = {
  contractVersion: COMPOSE_API_SEMANTIC_REGISTRY_VERSION,
  controls: controlRegistry,
  surfaces: surfaceRegistry,
  pagerStateFactories: pagerStateFactoryRegistry,
  pagerTransitions: pagerTransitionRegistry,
  lifecycleEffects: lifecycleEffectRegistry
} as const;

/** Normalize a resolved Kotlin/JVM target name back to its source API name. */
export function composeSourceApiName(
  targetName: string | undefined
): string | undefined {
  const normalized = targetName?.trim();
  if (!normalized) return undefined;
  const mangleSeparator = normalized.indexOf("-");
  return mangleSeparator > 0
    ? normalized.slice(0, mangleSeparator)
    : normalized;
}

export function isComposeFrameworkOwner(
  ownerQualifiedName: string | undefined
): boolean {
  return ownerQualifiedName !== undefined && (
    ownerQualifiedName.startsWith("androidx.compose.") ||
    ownerQualifiedName.startsWith("androidx.navigation.compose.")
  );
}

function resolveEntry<T extends { readonly apiName: string }>(
  registry: readonly RegistryEntry<T>[],
  ownerQualifiedName: string | undefined,
  targetName: string | undefined
): T | undefined {
  const owner = ownerQualifiedName?.trim();
  const apiName = composeSourceApiName(targetName);
  if (!owner || !apiName) return undefined;
  const entry = registry.find(({ selector }) =>
    selector.apiNames.includes(apiName) &&
    selector.ownerPrefixes.some((prefix) => owner.startsWith(prefix))
  );
  return entry
    ? { ...entry.semantics, apiName } as T
    : undefined;
}

export function resolveComposeControlApi(
  ownerQualifiedName: string | undefined,
  targetName: string | undefined
): ComposeControlApi | undefined {
  return resolveEntry(controlRegistry, ownerQualifiedName, targetName);
}

export function resolveComposeSurfaceApi(
  ownerQualifiedName: string | undefined,
  targetName: string | undefined
): ComposeSurfaceApi | undefined {
  return resolveEntry(surfaceRegistry, ownerQualifiedName, targetName);
}

export function resolveComposePagerStateFactoryApi(
  ownerQualifiedName: string | undefined,
  targetName: string | undefined
): ComposePagerStateFactoryApi | undefined {
  return resolveEntry(
    pagerStateFactoryRegistry,
    ownerQualifiedName,
    targetName
  );
}

export function resolveComposePagerTransitionApi(
  ownerQualifiedName: string | undefined,
  targetName: string | undefined
): ComposePagerTransitionApi | undefined {
  return resolveEntry(
    pagerTransitionRegistry,
    ownerQualifiedName,
    targetName
  );
}

export function resolveComposeLifecycleEffectApi(
  ownerQualifiedName: string | undefined,
  targetName: string | undefined
): ComposeLifecycleEffectApi | undefined {
  return resolveEntry(
    lifecycleEffectRegistry,
    ownerQualifiedName,
    targetName
  );
}
