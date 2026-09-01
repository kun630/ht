import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import Parser from "web-tree-sitter";

import type { JsonValue, SourceLocation } from "../contracts/common.ts";
import type { InteractionTrigger } from "../contracts/raw-fact.ts";
import {
  resolveComposeControlApi
} from "../analysis/source-facts/compose-api-registry.ts";
import type {
  InteractionConditionDraft,
  SourceCallbackObservation,
  SourceEffectObservation,
  SourceInteractionObservation
} from "./contracts.ts";

export type TreeSitterSourceLanguage = "kotlin" | "java";

export interface TreeSitterSourceInput {
  readonly path: string;
  readonly language: TreeSitterSourceLanguage;
  readonly source: string;
  readonly explicitAreaRef?: string;
}

export interface ReferencedCallbackSourceInput extends TreeSitterSourceInput {
  readonly callbackNames: readonly string[];
}

interface ImportedApi {
  readonly owner: string;
  readonly name: string;
}

interface LambdaArgument {
  readonly parameterName?: string;
  readonly lambda: Parser.SyntaxNode;
}

const languageFiles: Readonly<Record<TreeSitterSourceLanguage, string>> = {
  kotlin: "tree-sitter-wasms/out/tree-sitter-kotlin.wasm",
  java: "tree-sitter-wasms/out/tree-sitter-java.wasm"
};

const languagePromiseByKind = new Map<
  TreeSitterSourceLanguage,
  Promise<Parser.Language>
>();
let parserInitialization: Promise<void> | undefined;

async function language(kind: TreeSitterSourceLanguage): Promise<Parser.Language> {
  parserInitialization ??= Parser.init();
  await parserInitialization;
  let pending = languagePromiseByKind.get(kind);
  if (!pending) {
    const url = new URL(import.meta.resolve(languageFiles[kind]));
    pending = Parser.Language.load(fileURLToPath(url));
    languagePromiseByKind.set(kind, pending);
  }
  return pending;
}

function digest(value: string): string {
  return createHash("sha256")
    .update(value.trim().replace(/\s+/gu, " ").normalize("NFC"))
    .digest("hex")
    .slice(0, 20);
}

function location(
  input: TreeSitterSourceInput,
  node: Parser.SyntaxNode,
  anchor: string,
  symbol?: string
): SourceLocation {
  return {
    sourceKind: input.language,
    path: input.path.replaceAll("\\", "/"),
    anchor,
    range: {
      startLine: node.startPosition.row + 1,
      endLine: Math.max(node.startPosition.row + 1, node.endPosition.row + 1),
      startColumn: node.startPosition.column + 1,
      endColumn: node.endPosition.column + 1
    },
    ...(symbol ? { symbol } : {})
  };
}

function imports(input: TreeSitterSourceInput): ReadonlyMap<string, ImportedApi> {
  const result = new Map<string, ImportedApi>();
  const pattern = input.language === "kotlin"
    ? /^\s*import\s+([A-Za-z_][\w.]*(?:\.\*)?)(?:\s+as\s+([A-Za-z_]\w*))?/gmu
    : /^\s*import\s+(?:static\s+)?([A-Za-z_][\w.]*(?:\.\*)?)\s*;/gmu;
  for (const match of input.source.matchAll(pattern)) {
    const qualified = match[1];
    if (!qualified) continue;
    if (qualified.endsWith(".*")) {
      result.set(`*:${qualified.slice(0, -2)}`, {
        owner: qualified.slice(0, -2),
        name: "*"
      });
      continue;
    }
    const parts = qualified.split(".");
    const importedName = parts.pop();
    if (!importedName) continue;
    result.set(match[2] ?? importedName, {
      owner: parts.join("."),
      name: importedName
    });
  }
  return result;
}

function importedApi(
  imported: ReadonlyMap<string, ImportedApi>,
  apiName: string
): ImportedApi | undefined {
  const exact = imported.get(apiName);
  if (exact) return { ...exact, owner: `${exact.owner}.${exact.name}` };
  const wildcard = [...imported.values()].filter((value) => value.name === "*");
  const compose = wildcard.find((value) =>
    value.owner.startsWith("androidx.compose.")
  );
  return compose
    ? { owner: `${compose.owner}.${apiName}`, name: apiName }
    : undefined;
}

function ancestors(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const result: Parser.SyntaxNode[] = [];
  let current = node.parent;
  while (current) {
    result.push(current);
    current = current.parent;
  }
  return result;
}

function nearestAncestor(
  node: Parser.SyntaxNode,
  types: ReadonlySet<string>
): Parser.SyntaxNode | undefined {
  return ancestors(node).find((candidate) => types.has(candidate.type));
}

function declarationName(
  node: Parser.SyntaxNode,
  languageKind: TreeSitterSourceLanguage
): string | undefined {
  if (languageKind === "java") {
    return node.childForFieldName("name")?.text ??
      node.namedChildren.find((child) => child.type === "identifier")?.text;
  }
  return node.namedChildren.find((child) =>
    child.type === "simple_identifier"
  )?.text;
}

function enclosingSymbol(
  node: Parser.SyntaxNode,
  input: TreeSitterSourceInput
): string {
  const declarationTypes = input.language === "kotlin"
    ? new Set(["class_declaration", "object_declaration", "function_declaration"])
    : new Set(["class_declaration", "interface_declaration", "method_declaration"]);
  const names = ancestors(node)
    .filter((ancestor) => declarationTypes.has(ancestor.type))
    .reverse()
    .flatMap((ancestor) => {
      const name = declarationName(ancestor, input.language);
      return name ? [name] : [];
    });
  return `${input.path.replaceAll("\\", "/")}#${names.join(".") || "<top-level>"}`;
}

function kotlinCallName(node: Parser.SyntaxNode): {
  readonly name: string;
  readonly receiver?: string;
} | undefined {
  const callee = node.namedChildren[0];
  if (!callee) return undefined;
  if (callee.type === "simple_identifier") return { name: callee.text };
  if (callee.type !== "navigation_expression") return undefined;
  const identifiers = callee.descendantsOfType("simple_identifier");
  const name = identifiers.at(-1)?.text;
  if (!name) return undefined;
  const receiver = identifiers.slice(0, -1).map((item) => item.text).join(".");
  return { name, ...(receiver ? { receiver } : {}) };
}

function javaCallName(node: Parser.SyntaxNode): {
  readonly name: string;
  readonly receiver?: string;
} | undefined {
  const name = node.childForFieldName("name")?.text;
  if (!name) return undefined;
  const receiver = node.childForFieldName("object")?.text;
  return { name, ...(receiver ? { receiver } : {}) };
}

function callName(
  node: Parser.SyntaxNode,
  languageKind: TreeSitterSourceLanguage
): { readonly name: string; readonly receiver?: string } | undefined {
  return languageKind === "kotlin"
    ? kotlinCallName(node)
    : javaCallName(node);
}

function actualKotlinCalls(root: Parser.SyntaxNode): Parser.SyntaxNode[] {
  return root.descendantsOfType("call_expression").filter((node) =>
    kotlinCallName(node) !== undefined
  );
}

function actualCalls(
  root: Parser.SyntaxNode,
  languageKind: TreeSitterSourceLanguage
): Parser.SyntaxNode[] {
  return languageKind === "kotlin"
    ? actualKotlinCalls(root)
    : root.descendantsOfType("method_invocation");
}

function outerKotlinCall(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let result = node;
  while (
    result.parent?.type === "call_expression" &&
    result.parent.namedChildren[0]?.id === result.id
  ) result = result.parent;
  return result;
}

function nearestCall(
  node: Parser.SyntaxNode,
  languageKind: TreeSitterSourceLanguage
): Parser.SyntaxNode | undefined {
  const types = languageKind === "kotlin"
    ? new Set(["call_expression"])
    : new Set(["method_invocation"]);
  return nearestAncestor(node, types);
}

function directKotlinArguments(call: Parser.SyntaxNode): Parser.SyntaxNode[] {
  return call.descendantsOfType("value_argument").filter((argument) => {
    const owner = nearestCall(argument, "kotlin");
    return owner?.id === call.id;
  });
}

function callbackParameter(argument: Parser.SyntaxNode): string | undefined {
  const equals = argument.children.some((child) => child.type === "=");
  if (!equals) return undefined;
  return argument.namedChildren[0]?.text;
}

function kotlinLambdaArguments(call: Parser.SyntaxNode): LambdaArgument[] {
  const result = directKotlinArguments(call).flatMap((argument) => {
    const lambda = argument.descendantsOfType("lambda_literal")[0];
    return lambda ? [{
      ...(callbackParameter(argument)
        ? { parameterName: callbackParameter(argument) }
        : {}),
      lambda
    }] : [];
  });
  const outer = outerKotlinCall(call);
  for (const suffix of outer.namedChildren.filter((child) =>
    child.type === "call_suffix"
  )) {
    const lambda = suffix.descendantsOfType("lambda_literal")[0];
    if (lambda && !result.some((item) => item.lambda.id === lambda.id)) {
      result.push({ lambda });
    }
  }
  return result;
}

function javaLambdaArguments(call: Parser.SyntaxNode): LambdaArgument[] {
  const argumentsNode = call.childForFieldName("arguments");
  if (!argumentsNode) return [];
  return argumentsNode.descendantsOfType("lambda_expression")
    .filter((lambda) => nearestCall(lambda, "java")?.id === call.id)
    .map((lambda) => ({ lambda }));
}

const supplementaryComposeCallbacks: Readonly<Record<
  string,
  Readonly<Record<string, InteractionTrigger>>
>> = {
  Slider: { onValueChange: "drag", onValueChangeFinished: "drag" },
  RangeSlider: { onValueChange: "drag", onValueChangeFinished: "drag" },
  BackHandler: { onBack: "back" },
  KeyboardActions: {
    onDone: "text-submit",
    onGo: "text-submit",
    onNext: "text-submit",
    onSearch: "text-submit",
    onSend: "text-submit"
  }
};

const listenerTriggers: Readonly<Record<string, InteractionTrigger>> = {
  setOnClickListener: "click",
  setOnLongClickListener: "long-press",
  setOnCheckedChangeListener: "toggle",
  setOnEditorActionListener: "text-submit",
  addTextChangedListener: "text-input",
  setOnItemClickListener: "select",
  setOnItemLongClickListener: "long-press",
  setOnTouchListener: "drag",
  setOnSeekBarChangeListener: "drag"
};

function callbackContract(
  owner: string | undefined,
  apiName: string
): Readonly<Record<string, InteractionTrigger>> {
  return resolveComposeControlApi(owner, apiName)?.callbacks ??
    supplementaryComposeCallbacks[apiName] ?? {};
}

function parameterForTrailingLambda(
  contract: Readonly<Record<string, InteractionTrigger>>,
  alreadyBound: ReadonlySet<string>
): string | undefined {
  const remaining = Object.keys(contract).filter((key) => !alreadyBound.has(key));
  return remaining.length === 1 ? remaining[0] : undefined;
}

function unquote(value: string): string | undefined {
  const trimmed = value.trim();
  if (!/^"(?:[^"\\]|\\.)*"$/u.test(trimmed)) return undefined;
  try {
    return JSON.parse(trimmed) as string;
  } catch {
    return trimmed.slice(1, -1);
  }
}

function visibleText(call: Parser.SyntaxNode, languageKind: TreeSitterSourceLanguage): string | undefined {
  const searchRoot = languageKind === "kotlin" ? outerKotlinCall(call) : call;
  const literalType = languageKind === "kotlin" ? "string_literal" : "string_literal";
  return searchRoot.descendantsOfType(literalType)
    .map((node) => unquote(node.text))
    .find((value): value is string => value !== undefined);
}

function jsonLiteral(node: Parser.SyntaxNode | undefined): JsonValue | undefined {
  if (!node) return undefined;
  const text = node.text.trim();
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null") return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)$/u.test(text)) return Number(text);
  return unquote(text);
}

function conditionForBranch(
  branch: Parser.SyntaxNode,
  input: TreeSitterSourceInput,
  callbackKey: string
): InteractionConditionDraft | undefined {
  const conditional = branch.parent;
  if (!conditional) return undefined;
  if (conditional.type === "if_expression") {
    const named = conditional.namedChildren;
    const condition = named[0];
    const bodies = named.filter((node) => node.type === "control_structure_body");
    if (!condition) return undefined;
    const negative = bodies[1]?.id === branch.id;
    const expression = negative ? `!(${condition.text})` : condition.text;
    return {
      semanticKey: `${callbackKey}:guard:${digest(expression)}`,
      expression,
      plainLanguage: negative
        ? `不满足条件：${condition.text}`
        : `满足条件：${condition.text}`,
      valueKind: "runtime"
    };
  }
  if (conditional.type === "if_statement") {
    const condition = conditional.childForFieldName("condition");
    if (!condition) return undefined;
    const alternative = conditional.childForFieldName("alternative");
    const negative = alternative?.id === branch.id;
    const raw = condition.text.replace(/^\(|\)$/gu, "");
    const expression = negative ? `!(${raw})` : raw;
    return {
      semanticKey: `${callbackKey}:guard:${digest(expression)}`,
      expression,
      plainLanguage: negative ? `不满足条件：${raw}` : `满足条件：${raw}`,
      valueKind: "runtime"
    };
  }
  return undefined;
}

function conditionsForNode(
  node: Parser.SyntaxNode,
  lambda: Parser.SyntaxNode,
  input: TreeSitterSourceInput,
  callbackKey: string
): InteractionConditionDraft[] {
  const result = new Map<string, InteractionConditionDraft>();
  let current: Parser.SyntaxNode | null = node;
  while (current && current.id !== lambda.id) {
    if (
      current.type === "control_structure_body" ||
      current.type === "expression_statement" ||
      current.type === "block"
    ) {
      const condition = conditionForBranch(current, input, callbackKey);
      if (condition) result.set(condition.semanticKey, condition);
    }
    current = current.parent;
  }
  return [...result.values()].sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}

function closestLambda(
  node: Parser.SyntaxNode,
  languageKind: TreeSitterSourceLanguage
): Parser.SyntaxNode | undefined {
  const type = languageKind === "kotlin" ? "lambda_literal" : "lambda_expression";
  return nearestAncestor(node, new Set([type]));
}

function effectRole(apiName: string): SourceEffectObservation["semanticRole"] {
  if (apiName === "navigate" || apiName === "push" || apiName === "replace") {
    return "navigation";
  }
  if (
    /^(?:cancel|dismiss|dismissAllowingStateLoss|dismissNow|exitApp|finish|finishAffinity|finishAfterTransition|finishAndRemoveTask|navigateUp|onBackPressed|popBackStack|popBackStackImmediate)$/u
      .test(apiName)
  ) {
    return "close-surface";
  }
  if (/^(?:showToast|toast|showSnackbar)$/u.test(apiName)) return "feedback";
  return undefined;
}

function callbackEffects(
  lambda: Parser.SyntaxNode,
  input: TreeSitterSourceInput,
  callbackKey: string,
  root: Parser.SyntaxNode
): SourceEffectObservation[] {
  const result: SourceEffectObservation[] = [];
  const callType = input.language === "kotlin" ? "call_expression" : "method_invocation";
  for (const call of lambda.descendantsOfType(callType)) {
    if (closestLambda(call, input.language)?.id !== lambda.id) continue;
    const called = callName(call, input.language);
    if (!called) continue;
    const key = `${callbackKey}:call:${called.name}:${digest(call.text)}`;
    const conditions = conditionsForNode(call, lambda, input, callbackKey);
    result.push({
      semanticKey: key,
      source: "syntax",
      ...(called.receiver ? { calleeOwner: called.receiver } : {}),
      calleeName: called.name,
      ...(effectRole(called.name) ? { semanticRole: effectRole(called.name) } : {}),
      conditions,
      evidence: [location(input, call, key)]
    });
  }
  const assignmentTypes = input.language === "kotlin"
    ? ["assignment"]
    : ["assignment_expression"];
  for (const assignment of lambda.descendantsOfType(assignmentTypes)) {
    if (closestLambda(assignment, input.language)?.id !== lambda.id) continue;
    const named = assignment.namedChildren;
    const stateKey = named[0]?.text;
    if (!stateKey) continue;
    const key = `${callbackKey}:assignment:${digest(assignment.text)}`;
    result.push({
      semanticKey: key,
      source: "syntax",
      semanticRole: "state-write",
      stateKey,
      ...(jsonLiteral(named.at(-1)) !== undefined
        ? { value: jsonLiteral(named.at(-1)) }
        : {}),
      conditions: conditionsForNode(assignment, lambda, input, callbackKey),
      evidence: [location(input, assignment, key)]
    });
  }
  result.push(...sameFileHelperEffects(
    result.flatMap((effect) =>
      effect.calleeName && effect.calleeOwner === undefined
        ? [effect.calleeName]
        : []
    ),
    root,
    input,
    callbackKey
  ));
  return result.sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}

function sameFileHelperEffects(
  initialNames: readonly string[],
  root: Parser.SyntaxNode,
  input: TreeSitterSourceInput,
  callbackKey: string
): SourceEffectObservation[] {
  const declarationType = input.language === "java"
    ? "method_declaration"
    : "function_declaration";
  const declarations = root.descendantsOfType(declarationType);
  const pending = initialNames.map((name) => ({ name, depth: 0 }));
  const visited = new Set<string>();
  const result: SourceEffectObservation[] = [];
  while (pending.length > 0) {
    const current = pending.shift();
    if (!current || current.depth >= 4 || visited.has(current.name)) continue;
    visited.add(current.name);
    const matches = declarations.filter((candidate) =>
      declarationName(candidate, input.language) === current.name
    );
    // Overloads need type resolution. Leave them to HomeGraph/Agent rather
    // than selecting a same-name method by source order.
    if (matches.length !== 1) continue;
    const declaration = matches[0] as Parser.SyntaxNode;
    for (const call of actualCalls(declaration, input.language)) {
      const owner = nearestAncestor(call, new Set([declarationType]));
      if (owner?.id !== declaration.id) continue;
      const called = callName(call, input.language);
      if (!called) continue;
      const semanticKey = `${callbackKey}:same-file:${current.name}:` +
        `${called.name}:${digest(call.text)}`;
      result.push({
        semanticKey,
        source: "syntax",
        ...(called.receiver ? { calleeOwner: called.receiver } : {}),
        calleeName: called.name,
        ...(effectRole(called.name)
          ? { semanticRole: effectRole(called.name) }
          : {}),
        evidence: [location(
          input,
          call,
          semanticKey,
          enclosingSymbol(call, input)
        )]
      });
      if (!called.receiver || called.receiver === "this") {
        pending.push({ name: called.name, depth: current.depth + 1 });
      }
    }
  }
  return result;
}

function actionConditions(effects: readonly SourceEffectObservation[]): InteractionConditionDraft[] {
  const result = new Map<string, InteractionConditionDraft>();
  for (const condition of effects.flatMap((effect) => effect.conditions ?? [])) {
    result.set(condition.semanticKey, condition);
  }
  return [...result.values()].sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}

function isComposableContext(node: Parser.SyntaxNode): boolean {
  const declaration = nearestAncestor(node, new Set(["function_declaration"]));
  return declaration?.text.includes("@Composable") ?? false;
}

function interactionFramework(
  input: TreeSitterSourceInput,
  call: Parser.SyntaxNode,
  owner: string | undefined,
  apiName: string
): "compose" | "view" | undefined {
  if (owner?.startsWith("androidx.compose.")) return "compose";
  if (listenerTriggers[apiName]) return "view";
  if (supplementaryComposeCallbacks[apiName] || isComposableContext(call)) {
    return "compose";
  }
  if (input.language === "java") return "view";
  return undefined;
}

function javaAnonymousBackObservations(
  tree: Parser.Tree,
  input: TreeSitterSourceInput
): SourceInteractionObservation[] {
  if (input.language !== "java") return [];
  const result: SourceInteractionObservation[] = [];
  for (const creation of tree.rootNode.descendantsOfType("object_creation_expression")) {
    const type = creation.childForFieldName("type") ??
      creation.namedChildren.find((child) => child.type === "type_identifier");
    if (type?.text !== "OnBackPressedCallback") continue;
    const methods = creation.descendantsOfType("method_declaration").filter((method) =>
      declarationName(method, "java") === "handleOnBackPressed"
    );
    if (methods.length !== 1) continue;
    const method = methods[0] as Parser.SyntaxNode;
    const symbol = enclosingSymbol(method, input);
    const observationKey = `${input.path.replaceAll("\\", "/")}#${symbol}:` +
      `OnBackPressedCallback:${digest(creation.text)}`;
    const callbackKey = `${observationKey}:callback:handleOnBackPressed`;
    const direct: SourceEffectObservation[] = [];
    for (const call of actualCalls(method, "java")) {
      const owner = nearestAncestor(call, new Set(["method_declaration"]));
      if (owner?.id !== method.id) continue;
      const called = callName(call, "java");
      if (!called) continue;
      const semanticKey = `${callbackKey}:call:${called.name}:${digest(call.text)}`;
      direct.push({
        semanticKey,
        source: "syntax",
        ...(called.receiver ? { calleeOwner: called.receiver } : {}),
        calleeName: called.name,
        ...(effectRole(called.name)
          ? { semanticRole: effectRole(called.name) }
          : {}),
        evidence: [location(input, call, semanticKey, symbol)]
      });
    }
    const effects = [
      ...direct,
      ...sameFileHelperEffects(
        direct.flatMap((effect) =>
          effect.calleeName && effect.calleeOwner === undefined
            ? [effect.calleeName]
            : []
        ),
        tree.rootNode,
        input,
        callbackKey
      )
    ].sort((left, right) => left.semanticKey.localeCompare(right.semanticKey, "en"));
    result.push({
      semanticKey: observationKey,
      framework: "view",
      sourceApi: {
        owner: "androidx.activity.OnBackPressedCallback",
        name: "handleOnBackPressed"
      },
      control: {
        semanticKey: `${observationKey}:control`,
        kind: "system-back"
      },
      callbacks: [{
        semanticKey: callbackKey,
        callableSymbol: `${symbol}#handleOnBackPressed`,
        callbackKind: "anonymous-class",
        callbackName: "handleOnBackPressed",
        triggerHint: "back",
        evidence: [location(input, method, callbackKey, symbol)],
        effects
      }],
      evidence: [location(input, creation, observationKey, symbol)],
      ...(input.explicitAreaRef ? { explicitAreaRef: input.explicitAreaRef } : {}),
      enclosingSymbol: symbol
    });
  }
  return result;
}

function directHelperNames(
  observation: SourceInteractionObservation
): string[] {
  return [...new Set(observation.callbacks.flatMap((callback) =>
    (callback.effects ?? []).flatMap((effect) =>
      effect.calleeName && effect.calleeOwner === undefined &&
          effect.semanticKey.includes(":call:") &&
          !effect.semanticKey.includes(":same-file:")
        ? [effect.calleeName]
        : []
    )
  ))].sort();
}

function hasHistoryClose(observation: SourceInteractionObservation): boolean {
  return observation.callbacks.some((callback) =>
    (callback.effects ?? []).some((effect) =>
      effect.semanticRole === "close-surface" &&
      /^(?:navigateUp|onBackPressed|popBackStack|popBackStackImmediate)$/u.test(
        effect.calleeName ?? ""
      )
    )
  );
}

/**
 * A toolbar/back button and OnBackPressedCallback are two entry Actions for
 * one user capability when both invoke the same unique local helper and that
 * helper reaches an exact history-pop sink. The helper symbol—not a label—is
 * the identity proof, so unrelated buttons are never folded by display name.
 */
function coalesceJavaHistoryBackControls(
  observations: readonly SourceInteractionObservation[],
  input: TreeSitterSourceInput
): SourceInteractionObservation[] {
  if (input.language !== "java") return [...observations];
  const backByHelper = new Map<string, SourceInteractionObservation[]>();
  for (const observation of observations) {
    if (
      !observation.callbacks.some((callback) => callback.triggerHint === "back") ||
      !hasHistoryClose(observation)
    ) continue;
    for (const helper of directHelperNames(observation)) {
      const values = backByHelper.get(helper) ?? [];
      values.push(observation);
      backByHelper.set(helper, values);
    }
  }
  const helperForObservation = new Map<SourceInteractionObservation, string>();
  for (const observation of observations) {
    if (!hasHistoryClose(observation)) continue;
    const helpers = directHelperNames(observation).filter((helper) =>
      backByHelper.has(helper)
    );
    if (helpers.length === 1) helperForObservation.set(observation, helpers[0] as string);
  }
  return observations.map((observation) => {
    const helper = helperForObservation.get(observation);
    if (!helper) return observation;
    const key = `${input.path.replaceAll("\\", "/")}#history-back:${helper}`;
    return {
      ...observation,
      control: {
        semanticKey: key,
        kind: "history-back"
      },
      sharedScopeKey: key
    };
  });
}

function observationsFromTree(
  tree: Parser.Tree,
  input: TreeSitterSourceInput
): SourceInteractionObservation[] {
  const imported = imports(input);
  const result: SourceInteractionObservation[] = [];
  for (const call of actualCalls(tree.rootNode, input.language)) {
    const called = callName(call, input.language);
    if (!called) continue;
    const resolvedImport = importedApi(imported, called.name);
    const owner = resolvedImport?.owner;
    const contract = callbackContract(owner, called.name);
    const lambdaArguments: readonly LambdaArgument[] = input.language === "kotlin"
      ? kotlinLambdaArguments(call)
      : javaLambdaArguments(call);
    const boundNames = new Set(lambdaArguments.flatMap((item) =>
      item.parameterName ? [item.parameterName] : []
    ));
    const callbacks = lambdaArguments.flatMap((item) => {
      let parameterName = item.parameterName;
      if (!parameterName) {
        parameterName = parameterForTrailingLambda(contract, boundNames);
      }
      const triggerHint = parameterName
        ? contract[parameterName]
        : listenerTriggers[called.name];
      const isContractCallback = Boolean(triggerHint) ||
        Boolean(parameterName?.startsWith("on")) ||
        Boolean(listenerTriggers[called.name]);
      if (!isContractCallback) return [];
      const symbol = enclosingSymbol(call, input);
      const callKey = `${input.path.replaceAll("\\", "/")}#${symbol}:` +
        `${called.name}:${digest(call.text)}`;
      const callbackKey = `${callKey}:callback:${parameterName ?? called.name}:` +
        digest(item.lambda.text);
      const effects = callbackEffects(item.lambda, input, callbackKey, tree.rootNode);
      const callback: SourceCallbackObservation = {
        semanticKey: callbackKey,
        callableSymbol: `${symbol}#${called.name}:${parameterName ?? digest(item.lambda.text)}`,
        callbackKind: "lambda",
        ...(parameterName ? { parameterName } : {}),
        ...(triggerHint ? { triggerHint } : {}),
        evidence: [location(input, item.lambda, callbackKey, symbol)],
        conditions: actionConditions(effects),
        effects
      };
      return [callback];
    });
    if (callbacks.length === 0) continue;
    const framework = interactionFramework(input, call, owner, called.name);
    if (!framework) continue;
    const symbol = enclosingSymbol(call, input);
    const callKey = `${input.path.replaceAll("\\", "/")}#${symbol}:` +
      `${called.name}:${digest(call.text)}`;
    // A View listener registration contains the callback body. String
    // literals below setOnClickListener/setOnItemClickListener are commonly
    // toast messages, API values, or dialog text—not the Control's label.
    // Compose control calls, in contrast, carry their visible content in the
    // call itself and may use this syntax-level fallback.
    const controlVisibleText = framework === "compose"
      ? visibleText(call, input.language)
      : undefined;
    result.push({
      semanticKey: callKey,
      framework,
      sourceApi: {
        ...(owner ? { owner } : {}),
        name: called.name
      },
      control: {
        semanticKey: `${callKey}:control`,
        ...(resolveComposeControlApi(owner, called.name)?.elementType
          ? { kind: resolveComposeControlApi(owner, called.name)?.elementType }
          : {}),
        ...(controlVisibleText
          ? { visibleText: controlVisibleText }
          : {}),
        ...(called.receiver ? { symbol: called.receiver } : {})
      },
      callbacks: callbacks as [SourceCallbackObservation, ...SourceCallbackObservation[]],
      evidence: [location(input, call, callKey, symbol)],
      ...(input.explicitAreaRef ? { explicitAreaRef: input.explicitAreaRef } : {}),
      enclosingSymbol: symbol
    });
  }
  result.push(...javaAnonymousBackObservations(tree, input));
  return coalesceJavaHistoryBackControls(result, input);
}

/** Parse Kotlin/Java source with prebuilt WASM grammars and emit adapter facts. */
export async function scanTreeSitterInteractions(
  inputs: readonly TreeSitterSourceInput[]
): Promise<readonly SourceInteractionObservation[]> {
  const observations: SourceInteractionObservation[] = [];
  for (const input of [...inputs].sort((left, right) =>
    left.path.localeCompare(right.path, "en")
  )) {
    const loadedLanguage = await language(input.language);
    const parser = new Parser();
    parser.setLanguage(loadedLanguage);
    const tree = parser.parse(input.source);
    try {
      if (tree.rootNode.hasError()) {
        throw new Error(`Tree-sitter could not parse ${input.path} without syntax errors`);
      }
      observations.push(...observationsFromTree(tree, input));
    } finally {
      tree.delete();
      parser.delete();
    }
  }
  return observations.sort((left, right) =>
    left.semanticKey.localeCompare(right.semanticKey, "en")
  );
}

/**
 * Extract direct callsites from exact method/function declarations referenced
 * by a listener. Calls intentionally remain unclassified syntax observations;
 * HomeGraph or the Agent must establish their product meaning.
 */
export async function scanTreeSitterReferencedCallbackEffects(
  inputs: readonly ReferencedCallbackSourceInput[]
): Promise<ReadonlyMap<string, readonly SourceEffectObservation[]>> {
  const result = new Map<string, SourceEffectObservation[]>();
  for (const input of [...inputs].sort((left, right) =>
    left.path.localeCompare(right.path, "en")
  )) {
    if (input.callbackNames.length === 0) continue;
    const loadedLanguage = await language(input.language);
    const parser = new Parser();
    parser.setLanguage(loadedLanguage);
    const tree = parser.parse(input.source);
    try {
      if (tree.rootNode.hasError()) {
        throw new Error(`Tree-sitter could not parse ${input.path} without syntax errors`);
      }
      const declarationType = input.language === "java"
        ? "method_declaration"
        : "function_declaration";
      const declarations = tree.rootNode.descendantsOfType(declarationType);
      for (const callbackName of [...new Set(input.callbackNames)].sort()) {
        const effects: SourceEffectObservation[] = [];
        for (const declaration of declarations.filter((candidate) =>
          declarationName(candidate, input.language) === callbackName
        )) {
          for (const call of actualCalls(declaration, input.language)) {
            const ownerDeclaration = nearestAncestor(
              call,
              new Set([declarationType])
            );
            if (ownerDeclaration?.id !== declaration.id) continue;
            const called = callName(call, input.language);
            if (!called) continue;
            const semanticKey = `${input.path.replaceAll("\\", "/")}#` +
              `${callbackName}:direct-call:${called.name}:${digest(call.text)}`;
            effects.push({
              semanticKey,
              source: "syntax",
              calleeName: called.name,
              evidence: [location(
                input,
                call,
                semanticKey,
                enclosingSymbol(call, input)
              )]
            });
          }
        }
        result.set(
          `${input.path.replaceAll("\\", "/")}\u0000${callbackName}`,
          effects.sort((left, right) =>
            left.semanticKey.localeCompare(right.semanticKey, "en")
          )
        );
      }
    } finally {
      tree.delete();
      parser.delete();
    }
  }
  return result;
}
