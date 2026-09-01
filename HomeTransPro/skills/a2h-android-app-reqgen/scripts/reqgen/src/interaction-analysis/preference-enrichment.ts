import type { JsonValue, SourceLocation } from "../contracts/common.ts";
import type {
  InteractionControlPropertyDraft,
  InteractionAreaSeed,
  SourceEffectObservation,
  SourceInteractionObservation
} from "./contracts.ts";
import type {
  AndroidResourceResolution,
  AndroidResourceResolver,
  AndroidResourceSourceInput
} from "./android-resource-resolver.ts";
import {
  ANDROIDX_LIST_PREFERENCE_CONTRACT_ID,
  isAndroidxListPreferenceKind,
  preferenceContractEvidence,
  preferenceStateKey
} from "./androidx-preference-contracts.ts";
import { scanTreeSitterReferencedCallbackEffects } from "./tree-sitter-adapter.ts";

export interface PreferenceCodeSourceInput {
  readonly path: string;
  readonly source: string;
  readonly language: "java" | "kotlin";
  readonly explicitAreaRef?: string;
}

export interface PreferenceEnrichmentInput {
  readonly observations: readonly SourceInteractionObservation[];
  readonly xmlSources: readonly AndroidResourceSourceInput[];
  readonly codeSources: readonly PreferenceCodeSourceInput[];
  readonly resources: AndroidResourceResolver;
  readonly areas: readonly InteractionAreaSeed[];
}

interface PreferenceXmlDefinition {
  readonly path: string;
  readonly resourceName: string;
  readonly kind: string;
  readonly key: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly evidence: SourceLocation;
}

interface PreferenceListenerBinding {
  readonly sourcePath: string;
  readonly preferenceKey: string;
  readonly apiName: "setOnPreferenceChangeListener" | "setOnPreferenceClickListener";
  readonly callbackName: string;
  readonly evidence: SourceLocation;
  readonly explicitAreaRef?: string;
}

interface DataStoreUse {
  readonly preferenceKey?: string;
  readonly explicitAreaRef?: string;
  readonly evidence: SourceLocation;
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function attributes(raw: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const pattern = /([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/gu;
  for (const match of raw.matchAll(pattern)) {
    const key = match[1];
    const quoted = match[2];
    if (key && quoted) result[key] = decodeXml(quoted.slice(1, -1));
  }
  return result;
}

function attribute(
  values: Readonly<Record<string, string>>,
  name: string
): string | undefined {
  return values[`android:${name}`] ?? values[`app:${name}`] ?? values[name];
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function sourceLocation(
  path: string,
  source: string,
  start: number,
  end: number,
  anchor: string,
  kind: "xml" | "java" | "kotlin"
): SourceLocation {
  return {
    sourceKind: kind,
    path: path.replaceAll("\\", "/"),
    anchor,
    range: {
      startLine: lineAt(source, start),
      endLine: lineAt(source, end)
    }
  };
}

function resourceName(path: string): string {
  return path.replaceAll("\\", "/").split("/").at(-1)?.replace(/\.xml$/u, "") ?? path;
}

function literalOrResource(
  raw: string,
  resources: AndroidResourceResolver
): { readonly status: "resolved"; readonly value: JsonValue; readonly evidence: readonly SourceLocation[] } |
  {
    readonly status: "unresolved";
    readonly resolution: Extract<AndroidResourceResolution, { readonly status: "unresolved" }>;
  } {
  if (!raw.trim().startsWith("@")) {
    const value = raw.trim();
    if (value === "true" || value === "false") {
      return { status: "resolved", value: value === "true", evidence: [] };
    }
    return { status: "resolved", value, evidence: [] };
  }
  const resolution = resources.resolve(raw.trim());
  return resolution.status === "resolved"
    ? { status: "resolved", value: resolution.value, evidence: resolution.evidence }
    : { status: "unresolved", resolution };
}

function preferenceDefinitions(
  inputs: readonly AndroidResourceSourceInput[],
  resources: AndroidResourceResolver
): PreferenceXmlDefinition[] {
  const result: PreferenceXmlDefinition[] = [];
  for (const input of [...inputs].sort((left, right) =>
    left.path.localeCompare(right.path, "en")
  )) {
    if (!/(?:^|\/)res\/xml(?:-[^/]+)?\//u.test(input.path.replaceAll("\\", "/"))) {
      continue;
    }
    const tags = /<(?![!?/])([A-Za-z_][\w.:]*)\b[^>]*>/gu;
    for (const match of input.source.matchAll(tags)) {
      const raw = match[0];
      const kind = match[1];
      const offset = match.index;
      if (!raw || !kind || offset === undefined || !kind.toLowerCase().includes("preference")) {
        continue;
      }
      const values = attributes(raw);
      const rawKey = attribute(values, "key")?.trim();
      if (!rawKey) continue;
      const keyResolution = literalOrResource(rawKey, resources);
      if (keyResolution.status !== "resolved" || typeof keyResolution.value !== "string") {
        continue;
      }
      const key = keyResolution.value.trim();
      if (!key) continue;
      result.push({
        path: input.path.replaceAll("\\", "/"),
        resourceName: resourceName(input.path),
        kind,
        key,
        attributes: values,
        evidence: sourceLocation(
          input.path,
          input.source,
          offset,
          offset + raw.length,
          `preference:${key}`,
          "xml"
        )
      });
    }
  }
  return result;
}

function codeStringConstants(input: PreferenceCodeSourceInput): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  const pattern = /\b([A-Za-z_]\w*)\s*=\s*"((?:[^"\\]|\\.)*)"/gu;
  for (const match of input.source.matchAll(pattern)) {
    if (!match[1] || match[2] === undefined) continue;
    try {
      result.set(match[1], JSON.parse(`"${match[2]}"`) as string);
    } catch {
      result.set(match[1], match[2]);
    }
  }
  return result;
}

function expressionString(
  expression: string,
  constants: ReadonlyMap<string, string>
): string | undefined {
  const value = expression.trim().replace(/^this\./u, "");
  if (/^"(?:[^"\\]|\\.)*"$/u.test(value)) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return constants.get(value);
}

function sourceResourceAreas(
  inputs: readonly PreferenceCodeSourceInput[]
): ReadonlyMap<string, readonly string[]> {
  const mapping = new Map<string, Set<string>>();
  for (const input of inputs) {
    if (!input.explicitAreaRef) continue;
    const pattern = /\bsetPreferencesFromResource\s*\(\s*(?:[A-Za-z_]\w*\.)*R\.xml\.([A-Za-z_]\w*)/gu;
    for (const match of input.source.matchAll(pattern)) {
      const name = match[1];
      if (!name) continue;
      const areas = mapping.get(name) ?? new Set<string>();
      areas.add(input.explicitAreaRef);
      mapping.set(name, areas);
    }
  }
  return new Map([...mapping].map(([key, value]) => [
    key,
    [...value].sort((left, right) => left.localeCompare(right, "en"))
  ]));
}

function preferenceBindings(inputs: readonly PreferenceCodeSourceInput[]): {
  readonly listeners: readonly PreferenceListenerBinding[];
  readonly dataStores: readonly DataStoreUse[];
} {
  const listeners: PreferenceListenerBinding[] = [];
  const dataStores: DataStoreUse[] = [];
  for (const input of [...inputs].sort((left, right) =>
    left.path.localeCompare(right.path, "en")
  )) {
    const constants = codeStringConstants(input);
    const keyByVariable = new Map<string, string>();
    const findPattern = /\b([A-Za-z_]\w*)\s*=\s*(?:\([^)]*\)\s*)?(?:this\.)?findPreference(?:\s*<[^>]+>)?\s*\(\s*([^)]+?)\s*\)/gu;
    for (const match of input.source.matchAll(findPattern)) {
      const variable = match[1];
      const key = match[2] ? expressionString(match[2], constants) : undefined;
      if (variable && key) keyByVariable.set(variable, key);
    }

    const listenerPattern = /\b([A-Za-z_]\w*)\s*(?:\?\.|\.)\s*(setOnPreference(?:Change|Click)Listener)\s*\(\s*((?:this\s*::\s*)|(?:::))([A-Za-z_]\w*)\s*\)/gu;
    for (const match of input.source.matchAll(listenerPattern)) {
      const variable = match[1];
      const apiName = match[2] as PreferenceListenerBinding["apiName"] | undefined;
      const callbackName = match[4];
      const offset = match.index;
      const preferenceKey = variable ? keyByVariable.get(variable) : undefined;
      if (!preferenceKey || !apiName || !callbackName || offset === undefined || !match[0]) {
        continue;
      }
      listeners.push({
        sourcePath: input.path.replaceAll("\\", "/"),
        preferenceKey,
        apiName,
        callbackName,
        evidence: sourceLocation(
          input.path,
          input.source,
          offset,
          offset + match[0].length,
          `preference-listener:${preferenceKey}:${apiName}:${callbackName}`,
          input.language
        ),
        ...(input.explicitAreaRef ? { explicitAreaRef: input.explicitAreaRef } : {})
      });
    }
    const directListenerPattern = /(?:this\.)?findPreference(?:\s*<[^>]+>)?\s*\(\s*([^)]+?)\s*\)\s*(?:!!\s*)?(?:\?\.|\.)\s*(setOnPreference(?:Change|Click)Listener)\s*\(\s*((?:this\s*::\s*)|(?:::))([A-Za-z_]\w*)\s*\)/gu;
    for (const match of input.source.matchAll(directListenerPattern)) {
      const preferenceKey = match[1]
        ? expressionString(match[1], constants)
        : undefined;
      const apiName = match[2] as PreferenceListenerBinding["apiName"] | undefined;
      const callbackName = match[4];
      const offset = match.index;
      if (!preferenceKey || !apiName || !callbackName || offset === undefined || !match[0]) {
        continue;
      }
      listeners.push({
        sourcePath: input.path.replaceAll("\\", "/"),
        preferenceKey,
        apiName,
        callbackName,
        evidence: sourceLocation(
          input.path,
          input.source,
          offset,
          offset + match[0].length,
          `preference-listener:${preferenceKey}:${apiName}:${callbackName}`,
          input.language
        ),
        ...(input.explicitAreaRef ? { explicitAreaRef: input.explicitAreaRef } : {})
      });
    }

    const dataStorePattern = /\b([A-Za-z_]\w*)\s*(?:\?\.|\.)\s*setPreferenceDataStore\s*\(|\.\s*setPreferenceDataStore\s*\(|\bpreferenceDataStore\s*=/gu;
    for (const match of input.source.matchAll(dataStorePattern)) {
      const offset = match.index;
      if (offset === undefined || !match[0]) continue;
      const variable = match[1];
      dataStores.push({
        ...(variable && keyByVariable.get(variable)
          ? { preferenceKey: keyByVariable.get(variable) }
          : {}),
        ...(input.explicitAreaRef ? { explicitAreaRef: input.explicitAreaRef } : {}),
        evidence: sourceLocation(
          input.path,
          input.source,
          offset,
          offset + match[0].length,
          `preference-data-store:${variable ?? "manager"}`,
          input.language
        )
      });
    }
  }
  const uniqueListeners = new Map(listeners.map((listener) => [
    JSON.stringify([
      listener.sourcePath,
      listener.preferenceKey,
      listener.apiName,
      listener.callbackName,
      listener.evidence.range.startLine
    ]),
    listener
  ]));
  return { listeners: [...uniqueListeners.values()], dataStores };
}

function propertyEvidence(
  preference: PreferenceXmlDefinition,
  evidence: readonly SourceLocation[]
): [SourceLocation, ...SourceLocation[]] {
  const byKey = new Map([preference.evidence, ...evidence].map((item) => [
    JSON.stringify([item.path, item.anchor, item.range]),
    item
  ]));
  return [...byKey.values()] as [SourceLocation, ...SourceLocation[]];
}

function sourceProperty(
  preference: PreferenceXmlDefinition,
  property: string,
  value: JsonValue,
  evidence: readonly SourceLocation[] = []
): InteractionControlPropertyDraft {
  return {
    semanticKey: `${preference.path}#preference:${preference.key}:property:${property}`,
    property,
    status: "resolved",
    value,
    confidence: "high",
    evidence: propertyEvidence(preference, evidence),
    provenance: {
      kind: "source",
      id: `${preference.path}#preference:${preference.key}`
    }
  };
}

function unresolvedProperty(
  preference: PreferenceXmlDefinition,
  property: string,
  resolution: Extract<AndroidResourceResolution, { readonly status: "unresolved" }>
): InteractionControlPropertyDraft {
  return {
    semanticKey: `${preference.path}#preference:${preference.key}:property:${property}`,
    property,
    status: "unresolved",
    reasonCode: resolution.reasonCode,
    message: resolution.message,
    evidence: propertyEvidence(preference, resolution.evidence),
    provenance: {
      kind: "source",
      id: `${preference.path}#preference:${preference.key}`
    }
  };
}

function resolvedAttributeProperty(
  preference: PreferenceXmlDefinition,
  attributeName: string,
  property: string,
  resources: AndroidResourceResolver
): InteractionControlPropertyDraft | undefined {
  const raw = attribute(preference.attributes, attributeName)?.trim();
  if (!raw) return undefined;
  const resolved = literalOrResource(raw, resources);
  return resolved.status === "resolved"
    ? sourceProperty(preference, property, resolved.value, resolved.evidence)
    : unresolvedProperty(preference, property, resolved.resolution);
}

function preferenceProperties(
  preference: PreferenceXmlDefinition,
  resources: AndroidResourceResolver,
  dataStore: DataStoreUse | undefined
): readonly InteractionControlPropertyDraft[] {
  const properties: InteractionControlPropertyDraft[] = [
    sourceProperty(preference, "preferenceKey", preference.key)
  ];
  const title = resolvedAttributeProperty(preference, "title", "title", resources);
  const entries = resolvedAttributeProperty(preference, "entries", "options", resources);
  const entryValues = resolvedAttributeProperty(
    preference,
    "entryValues",
    "entryValues",
    resources
  );
  const defaultValue = resolvedAttributeProperty(
    preference,
    "defaultValue",
    "defaultValue",
    resources
  );
  if (title) properties.push(title);
  if (entries) properties.push(entries);
  if (entryValues) properties.push(entryValues);

  let mappedDefault = false;
  if (
    entries?.status === "resolved" && Array.isArray(entries.value) &&
    entryValues?.status === "resolved" && Array.isArray(entryValues.value)
  ) {
    if (entries.value.length === entryValues.value.length) {
      const optionValues = entryValues.value;
      properties.push(sourceProperty(
        preference,
        "optionEntries",
        entries.value.map((label, index) => ({
          label,
          value: optionValues[index] ?? null
        }))
      ));
      if (defaultValue?.status === "resolved") {
        const defaultIndex = optionValues.findIndex((value) =>
          JSON.stringify(value) === JSON.stringify(defaultValue.value)
        );
        const defaultLabel = entries.value[defaultIndex];
        if (
          defaultIndex >= 0 &&
          (typeof defaultLabel === "string" ||
            typeof defaultLabel === "number" ||
            typeof defaultLabel === "boolean")
        ) {
          properties.push(sourceProperty(
            preference,
            "defaultEntryValue",
            defaultValue.value,
            defaultValue.evidence
          ));
          properties.push(sourceProperty(
            preference,
            "defaultValue",
            defaultLabel,
            [
              ...defaultValue.evidence,
              ...entries.evidence,
              ...entryValues.evidence
            ]
          ));
          mappedDefault = true;
        }
      }
    } else {
      properties.push({
        semanticKey: `${preference.path}#preference:${preference.key}:property:optionEntries`,
        property: "optionEntries",
        status: "unresolved",
        reasonCode: "PREFERENCE_ENTRY_COUNT_MISMATCH",
        message: "ListPreference entries and entryValues contain different numbers of items",
        evidence: propertyEvidence(preference, [
          ...entries.evidence,
          ...entryValues.evidence
        ]),
        provenance: {
          kind: "source",
          id: `${preference.path}#preference:${preference.key}`
        }
      });
    }
  }
  if (defaultValue && !mappedDefault) properties.push(defaultValue);

  const persistent = resolvedAttributeProperty(
    preference,
    "persistent",
    "persistent",
    resources
  );
  if (persistent?.status === "resolved" && persistent.value === false) {
    properties.push(persistent);
  } else if (dataStore) {
    properties.push({
      semanticKey: `${preference.path}#preference:${preference.key}:property:persistent`,
      property: "persistent",
      status: "unresolved",
      reasonCode: "PREFERENCE_DATA_STORE_OVERRIDE",
      message: "A custom PreferenceDataStore overrides the default SharedPreferences persistence contract",
      evidence: propertyEvidence(preference, [dataStore.evidence]),
      provenance: {
        kind: "framework-contract",
        id: ANDROIDX_LIST_PREFERENCE_CONTRACT_ID
      }
    });
  } else if (persistent?.status === "unresolved") {
    properties.push(persistent);
  } else if (persistent?.status === "resolved") {
    properties.push(persistent);
  } else {
    properties.push({
      semanticKey: `${preference.path}#preference:${preference.key}:property:persistent`,
      property: "persistent",
      status: "resolved",
      value: true,
      confidence: "medium",
      evidence: propertyEvidence(preference, [preferenceContractEvidence()]),
      provenance: {
        kind: "framework-contract",
        id: ANDROIDX_LIST_PREFERENCE_CONTRACT_ID
      }
    });
  }
  return properties.sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}

function selectedValueEffect(
  preference: PreferenceXmlDefinition,
  properties: readonly InteractionControlPropertyDraft[]
): SourceEffectObservation | undefined {
  const persistent = properties.find((property) => property.property === "persistent");
  if (persistent?.status !== "resolved" || persistent.value !== true) return undefined;
  const contractEvidence = preferenceContractEvidence();
  return {
    semanticKey: `${preference.path}#preference:${preference.key}:framework:selected-value`,
    source: "framework-contract",
    semanticRole: "state-write",
    stateKey: preferenceStateKey(preference.key),
    description: "AndroidX Preference stores the selected value for this key",
    evidence: propertyEvidence(preference, [contractEvidence])
  };
}

function utgTriggerLocation(trigger: string | undefined): {
  readonly path: string;
  readonly line: number;
} | undefined {
  if (!trigger) return undefined;
  const marker = trigger.lastIndexOf("@");
  const source = marker >= 0 ? trigger.slice(marker + 1) : trigger;
  const match = /^(.*):(\d+)$/u.exec(source.trim());
  return match?.[1] && match[2]
    ? { path: match[1].replaceAll("\\", "/"), line: Number(match[2]) }
    : undefined;
}

function utgOpeningEffect(
  preference: PreferenceXmlDefinition,
  ownerAreaRef: string | undefined,
  areas: readonly InteractionAreaSeed[]
): SourceEffectObservation | undefined {
  if (!ownerAreaRef) return undefined;
  const owner = areas.find((area) => area.areaRef === ownerAreaRef);
  if (!owner) return undefined;
  const matches = owner.outgoingLinks.filter((link) => {
    const location = utgTriggerLocation(link.trigger);
    return location?.path === preference.evidence.path &&
      location.line === preference.evidence.range.startLine;
  });
  if (matches.length !== 1) return undefined;
  const link = matches[0];
  const target = areas.find((area) => area.areaRef === link.targetAreaRef);
  if (!target) return undefined;
  const surface = /dialog|sheet|menu|popup|drawer|overlay/iu.test(target.kind);
  return {
    semanticKey: `${preference.path}#preference:${preference.key}:utg-open:${link.edgeId}`,
    source: "utg",
    semanticRole: surface ? "show-surface" : "navigation",
    target: { kind: "area", areaRef: link.targetAreaRef },
    description: surface
      ? "Open the exact UTG surface anchored at this Preference row"
      : "Navigate through the exact UTG link anchored at this Preference row",
    evidence: [preference.evidence]
  };
}

function sameAreaDataStore(
  preferenceKey: string,
  areaRef: string | undefined,
  uses: readonly DataStoreUse[]
): DataStoreUse | undefined {
  return uses.find((use) => use.preferenceKey === preferenceKey) ??
    uses.find((use) => !use.preferenceKey && (
      use.explicitAreaRef === undefined || use.explicitAreaRef === areaRef
    ));
}

function resolvedTitle(
  properties: readonly InteractionControlPropertyDraft[]
): string | undefined {
  const title = properties.find((property) => property.property === "title");
  return title?.status === "resolved" && typeof title.value === "string"
    ? title.value
    : undefined;
}

/**
 * Joins Preference XML/resource facts to exact source listener bindings. The
 * join keys are XML `key`, a literal/constant `findPreference(key)` argument,
 * and the listener receiver variable; fuzzy names are never used.
 */
export async function enrichAndroidPreferenceInteractions(
  input: PreferenceEnrichmentInput
): Promise<readonly SourceInteractionObservation[]> {
  const definitions = preferenceDefinitions(input.xmlSources, input.resources);
  const byPathAndKey = new Map(definitions.map((item) => [
    `${item.path}\u0000${item.key}`,
    item
  ]));
  const resourceAreas = sourceResourceAreas(input.codeSources);
  const bindings = preferenceBindings(input.codeSources);
  const callbackNamesByPath = new Map<string, Set<string>>();
  for (const listener of bindings.listeners) {
    const names = callbackNamesByPath.get(listener.sourcePath) ?? new Set<string>();
    names.add(listener.callbackName);
    callbackNamesByPath.set(listener.sourcePath, names);
  }
  const callbackEffects = await scanTreeSitterReferencedCallbackEffects(
    input.codeSources.flatMap((source) => {
      const names = callbackNamesByPath.get(source.path.replaceAll("\\", "/"));
      return names?.size ? [{ ...source, callbackNames: [...names] }] : [];
    })
  );
  const enriched: SourceInteractionObservation[] = [];
  const enrichedByKey = new Map<string, SourceInteractionObservation[]>();

  for (const observation of input.observations) {
    if (observation.sourceApi.xmlKind !== "preference") {
      enriched.push(observation);
      continue;
    }
    const path = observation.evidence[0].path.replaceAll("\\", "/");
    const rawKey = observation.control.resourceId;
    const keyResolution = rawKey
      ? literalOrResource(rawKey, input.resources)
      : undefined;
    const key = keyResolution?.status === "resolved" &&
        typeof keyResolution.value === "string"
      ? keyResolution.value
      : rawKey;
    const definition = key ? byPathAndKey.get(`${path}\u0000${key}`) : undefined;
    if (!definition || !isAndroidxListPreferenceKind(definition.kind)) {
      enriched.push(observation);
      continue;
    }
    const inferredAreas = resourceAreas.get(definition.resourceName) ?? [];
    const explicitAreaRef = observation.explicitAreaRef ??
      (inferredAreas.length === 1 ? inferredAreas[0] : undefined);
    const dataStore = sameAreaDataStore(definition.key, explicitAreaRef, bindings.dataStores);
    const properties = preferenceProperties(definition, input.resources, dataStore);
    const persistentEffect = selectedValueEffect(definition, properties);
    const openingEffect = utgOpeningEffect(definition, explicitAreaRef, input.areas);
    const hasSourceListener = bindings.listeners.some((listener) =>
      listener.preferenceKey === definition.key && (
        !listener.explicitAreaRef || !explicitAreaRef ||
        listener.explicitAreaRef === explicitAreaRef
      )
    );
    const enrichedCallbacks = observation.callbacks.map((callback) => ({
      ...callback,
      ...(openingEffect
        ? { effects: [...(callback.effects ?? []), openingEffect] }
        : {})
    }));
    const value: SourceInteractionObservation = {
      ...observation,
      control: {
        ...observation.control,
        resourceId: definition.key,
        ...(resolvedTitle(properties) ? { visibleText: resolvedTitle(properties) } : {}),
        properties
      },
      callbacks: enrichedCallbacks as unknown as SourceInteractionObservation["callbacks"],
      ...(explicitAreaRef ? { explicitAreaRef } : {}),
      sharedScopeKey: `preference-key:${definition.key}`
    };
    enriched.push(value);
    const group = enrichedByKey.get(definition.key) ?? [];
    group.push(value);
    enrichedByKey.set(definition.key, group);
    if (!hasSourceListener && persistentEffect) {
      const selectionKey = `${definition.path}#preference:${definition.key}:` +
        "framework:value-selection";
      enriched.push({
        semanticKey: selectionKey,
        framework: "xml",
        sourceApi: {
          name: definition.kind,
          xmlKind: "preference",
          attributeName: "androidx:valueSelection"
        },
        control: value.control,
        callbacks: [{
          semanticKey: `${selectionKey}:callback`,
          callableSymbol: `androidx.preference:value-selection:${definition.key}`,
          callbackKind: "function",
          triggerHint: "select",
          evidence: [definition.evidence],
          effects: [persistentEffect]
        }],
        evidence: [definition.evidence],
        ...(explicitAreaRef ? { explicitAreaRef } : {}),
        sharedScopeKey: `preference-key:${definition.key}`
      });
    }
  }

  for (const listener of bindings.listeners) {
    const choices = enrichedByKey.get(listener.preferenceKey) ?? [];
    const matching = listener.explicitAreaRef
      ? choices.filter((item) => item.explicitAreaRef === listener.explicitAreaRef)
      : choices;
    if (matching.length !== 1) continue;
    const base = matching[0];
    const preference = definitions.find((item) =>
      item.key === listener.preferenceKey &&
      item.path === base.evidence[0].path.replaceAll("\\", "/")
    );
    if (!preference) continue;
    const persistentEffect = selectedValueEffect(
      preference,
      base.control.properties ?? []
    );
    const directEffects = callbackEffects.get(
      `${listener.sourcePath}\u0000${listener.callbackName}`
    ) ?? [];
    const callbackKey = `${preference.path}#preference:${preference.key}:` +
      `${listener.apiName}:${listener.callbackName}`;
    const ownerAreaRef = listener.explicitAreaRef ?? base.explicitAreaRef;
    enriched.push({
      semanticKey: callbackKey,
      framework: "view",
      sourceApi: {
        owner: "androidx.preference.Preference",
        name: listener.apiName
      },
      control: base.control,
      callbacks: [{
        semanticKey: `${callbackKey}:callback`,
        callableSymbol: listener.callbackName,
        callbackName: listener.apiName === "setOnPreferenceChangeListener"
          ? "onPreferenceChange"
          : "onPreferenceClick",
        callbackKind: "method-reference",
        triggerHint: listener.apiName === "setOnPreferenceChangeListener"
          ? "select"
          : "click",
        evidence: [listener.evidence],
        effects: [
          ...(persistentEffect ? [persistentEffect] : []),
          ...directEffects
        ]
      }],
      evidence: [listener.evidence, ...base.evidence],
      ...(ownerAreaRef
        ? { explicitAreaRef: ownerAreaRef }
        : {}),
      ...(listener.evidence.symbol
        ? { enclosingSymbol: listener.evidence.symbol }
        : {}),
      sharedScopeKey: `preference-key:${preference.key}`
    });
  }

  return enriched.sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}
