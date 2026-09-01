import type {
  NonEmptyReadonlyArray,
  SemanticIdentityPart,
  SourceLocation
} from "../contracts/common.ts";
import type {
  RawFactInput,
  RawFactKind
} from "../contracts/raw-fact.ts";
import type {
  FinalizedControlPatch,
  FinalizedInteractionAnalysis
} from "./contracts.ts";

export type KeyedRawFactPatch = {
  [K in RawFactKind]: {
    readonly semanticKey: string;
    readonly fact: RawFactInput<K>;
  }
}[RawFactKind];

export interface BuildInteractionRawFactPlanInput {
  readonly analysis: FinalizedInteractionAnalysis;
  /** Local or existing SourceFact key for each frozen UTG Area. */
  readonly componentKeyByArea:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>;
}

function componentKey(
  mapping: BuildInteractionRawFactPlanInput["componentKeyByArea"],
  areaRef: string
): string | undefined {
  const possibleMap = mapping as ReadonlyMap<string, string>;
  return typeof possibleMap.get === "function"
    ? possibleMap.get(areaRef)
    : (mapping as Readonly<Record<string, string>>)[areaRef];
}

function encoded(value: string): string {
  return encodeURIComponent(value.normalize("NFC"));
}

function identity(
  areaRef: string,
  kind: "control" | "callback" | "state" | "semantic-key",
  value: string
): NonEmptyReadonlyArray<SemanticIdentityPart> {
  return [
    { kind: "component", value: areaRef },
    { kind, value }
  ];
}

function mergeEvidence(
  control: FinalizedControlPatch
): NonEmptyReadonlyArray<SourceLocation> {
  const byKey = new Map<string, SourceLocation>();
  for (const location of control.actions.flatMap((action) => action.evidence)) {
    const key = JSON.stringify([
      location.path,
      location.range,
      location.anchor,
      location.symbol ?? ""
    ]);
    byKey.set(key, location);
  }
  const result = [...byKey.values()];
  if (result.length === 0) throw new Error("Control fact has no source evidence");
  return result as [SourceLocation, ...SourceLocation[]];
}

const confidenceRank = { low: 0, medium: 1, high: 2 } as const;

function controlConfidence(control: FinalizedControlPatch): "high" | "medium" | "low" {
  return control.actions.reduce<"high" | "medium" | "low">(
    (lowest, action) => confidenceRank[action.confidence] < confidenceRank[lowest]
      ? action.confidence
      : lowest,
    "high"
  );
}

/**
 * Converts finalized Control→Action→Effect patches into keyed RawFact inputs.
 * References intentionally remain local semantic keys; the StageM integration
 * resolves them together with its UTG component facts before calling
 * SourceFactsBuilder, which remains the sole final-ID authority.
 */
export function buildInteractionRawFactPlan(
  input: BuildInteractionRawFactPlanInput
): readonly KeyedRawFactPatch[] {
  const result: KeyedRawFactPatch[] = [];
  for (const controlPatch of input.analysis.controls) {
    const ownerKey = componentKey(input.componentKeyByArea, controlPatch.areaRef);
    if (!ownerKey) {
      throw new Error(`Missing component fact key for Area ${controlPatch.areaRef}`);
    }
    const controlKey = `interaction-control:${encoded(controlPatch.areaRef)}:` +
      encoded(controlPatch.control.semanticKey);
    const controlEvidence = mergeEvidence(controlPatch);
    result.push({
      semanticKey: controlKey,
      fact: {
        kind: "ui-element",
        identity: identity(
          controlPatch.areaRef,
          "control",
          controlPatch.control.semanticKey
        ),
        confidence: controlConfidence(controlPatch),
        evidence: controlEvidence,
        data: {
          ownerKey,
          elementType: controlPatch.control.kind,
          actionable: true,
          ...(controlPatch.control.framework
            ? { framework: controlPatch.control.framework }
            : {}),
          ...(controlPatch.control.visibleText
            ? { visibleText: controlPatch.control.visibleText }
            : {}),
          ...(controlPatch.control.contentDescription
            ? { contentDescription: controlPatch.control.contentDescription }
            : {}),
          ...(controlPatch.control.associatedLabel
            ? { associatedLabel: controlPatch.control.associatedLabel }
            : {}),
          ...(controlPatch.control.resourceId
            ? { resourceId: controlPatch.control.resourceId }
            : {}),
          ...(controlPatch.control.symbol
            ? { symbol: controlPatch.control.symbol }
            : {})
        },
        relatedKeys: [ownerKey]
      }
    });
    for (const property of controlPatch.control.properties ?? []) {
      if (property.status !== "resolved") continue;
      result.push({
        semanticKey: `interaction-property:${encoded(controlPatch.areaRef)}:` +
          `${encoded(controlPatch.control.semanticKey)}:${encoded(property.semanticKey)}`,
        fact: {
          kind: "ui-property",
          identity: [
            { kind: "control", value: controlPatch.control.semanticKey },
            { kind: "semantic-key", value: property.semanticKey }
          ],
          confidence: property.confidence,
          evidence: property.evidence,
          data: {
            ownerKey: controlKey,
            property: property.property,
            value: property.value
          },
          relatedKeys: [controlKey]
        }
      });
    }
    for (const action of controlPatch.actions) {
      if (action.trigger === "unknown") {
        throw new Error(
          `Finalized Action still has an unknown trigger: ${action.semanticKey}`
        );
      }
      const callbackKey = `interaction-callback:${encoded(controlPatch.areaRef)}:` +
        encoded(action.semanticKey);
      result.push({
        semanticKey: callbackKey,
        fact: {
          kind: "callback",
          identity: identity(
            controlPatch.areaRef,
            "callback",
            action.semanticKey
          ),
          confidence: action.confidence,
          evidence: action.evidence,
          data: {
            ownerKey,
            callableSymbol: action.callableSymbol,
            callbackKind: action.callbackKind
          },
          relatedKeys: [ownerKey]
        }
      });
      const bindingKey = `interaction-binding:${encoded(controlPatch.areaRef)}:` +
        encoded(action.semanticKey);
      result.push({
        semanticKey: bindingKey,
        fact: {
          kind: "interaction-binding",
          identity: [
            { kind: "control", value: controlPatch.control.semanticKey },
            { kind: "callback", value: action.semanticKey },
            { kind: "semantic-key", value: `trigger:${action.trigger}` }
          ],
          confidence: action.confidence,
          evidence: action.evidence,
          data: {
            elementKey: controlKey,
            callbackKey,
            trigger: action.trigger,
            bindingApi: action.bindingApi
          },
          relatedKeys: [controlKey, callbackKey]
        }
      });
      const conditionKeyBySemantic = new Map<string, string>();
      for (const condition of action.conditions) {
        const key = `interaction-condition:${encoded(controlPatch.areaRef)}:` +
          `${encoded(action.semanticKey)}:${encoded(condition.semanticKey)}`;
        conditionKeyBySemantic.set(condition.semanticKey, key);
        result.push({
          semanticKey: key,
          fact: {
            kind: "condition",
            identity: [
              { kind: "callback", value: action.semanticKey },
              { kind: "semantic-key", value: condition.semanticKey }
            ],
            confidence: "high",
            evidence: action.evidence,
            data: {
              ownerKey: callbackKey,
              expressionAnchor: condition.expression,
              plainLanguage: condition.plainLanguage ?? condition.expression,
              valueKind: condition.valueKind
            },
            relatedKeys: [callbackKey]
          }
        });
      }
      for (const effect of action.effects) {
        const effectKey = `interaction-effect:${encoded(controlPatch.areaRef)}:` +
          `${encoded(action.semanticKey)}:${encoded(effect.semanticKey)}`;
        const targetKey = effect.target?.kind === "area"
          ? componentKey(input.componentKeyByArea, effect.target.areaRef)
          : undefined;
        if (effect.target?.kind === "area" && !targetKey) {
          throw new Error(
            `Missing component fact key for effect target Area ${effect.target.areaRef}`
          );
        }
        result.push({
          semanticKey: effectKey,
          fact: {
            kind: "behavior-effect",
            identity: [
              { kind: "callback", value: action.semanticKey },
              { kind: "semantic-key", value: effect.semanticKey }
            ],
            confidence: effect.confidence,
            evidence: effect.evidence,
            data: {
              callbackKey,
              effectKind: effect.kind,
              ...(effect.description
                ? { description: effect.description }
                : {}),
              ...(effect.closePolicy
                ? { closePolicy: effect.closePolicy }
                : {}),
              ...(targetKey ? { targetKey } : {}),
              ...(effect.stateKey ? { stateKey: effect.stateKey } : {}),
              ...(effect.value !== undefined ? { value: effect.value } : {}),
              conditionKeys: effect.conditionKeys.flatMap((key) => {
                const resolved = conditionKeyBySemantic.get(key);
                return resolved ? [resolved] : [];
              })
            },
            relatedKeys: [
              callbackKey,
              ...(targetKey ? [targetKey] : []),
              ...effect.conditionKeys.flatMap((key) => {
                const resolved = conditionKeyBySemantic.get(key);
                return resolved ? [resolved] : [];
              })
            ]
          }
        });
        if (
          effect.kind === "navigate-area" ||
          effect.kind === "show-surface" ||
          effect.kind === "open-external"
        ) {
          const target = effect.target;
          result.push({
            semanticKey: `interaction-target:${encoded(controlPatch.areaRef)}:` +
              `${encoded(action.semanticKey)}:${encoded(effect.semanticKey)}`,
            fact: {
              kind: "navigation-target",
              identity: [
                { kind: "semantic-key", value: effect.semanticKey },
                {
                  kind: target?.kind === "area" ? "component" : "external-target",
                  value: target?.kind === "area"
                    ? target.areaRef
                    : target?.kind === "external"
                      ? target.uri ?? target.intentAction ?? "external"
                      : "unresolved"
                }
              ],
              confidence: effect.confidence,
              evidence: effect.evidence,
              data: {
                effectKey,
                targetKind: target?.kind === "area"
                  ? "component"
                  : target?.kind === "external"
                    ? "external"
                    : "dynamic",
                ...(targetKey ? { targetKey } : {}),
                ...(target?.kind === "external" && target.uri
                  ? { uri: target.uri }
                  : {}),
                ...(target?.kind === "external" && target.intentAction
                  ? { intentAction: target.intentAction }
                  : {})
              },
              relatedKeys: [effectKey, ...(targetKey ? [targetKey] : [])]
            }
          });
        }
      }
    }
  }
  return result;
}
