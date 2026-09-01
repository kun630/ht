import assert from "node:assert/strict";
import test from "node:test";

import type { SourceLocation } from "../src/contracts/common.ts";
import {
  INTERACTION_ANALYSIS_CONTRACT_VERSION,
  finalizeInteractionShards,
  planInteractionShards,
  parseInteractionShardOutput,
  validateInteractionShardOutput,
  type AgentAreaCandidateOverride,
  type AgentAreaControlGroup,
  type InteractionAreaSeed,
  type InteractionCandidate,
  type InteractionShardManifest
} from "../src/interaction-analysis/index.ts";
import {
  bindExactUtgTriggerControls,
  bindInteractionEffectToUtgLinks,
  hasNoResolvedInteractionTarget,
  linkControlIdentifiers,
  utgTriggerSourceLocation
} from "../src/stagem/assemble.ts";
import { validateRestatedFacts } from "../src/agent-render/validate.ts";
import {
  receiverHintForCallLine,
  receiverTargetCompatibility
} from "../src/source-index/homegraph.ts";

const evidence: [SourceLocation] = [{
  sourceKind: "kotlin",
  path: "app/src/main/Foo.kt",
  anchor: "Foo#button",
  range: { startLine: 10, endLine: 12 },
  symbol: "Foo.render"
}];

function area(areaRef: string): InteractionAreaSeed {
  return {
    areaRef,
    utgNodeId: areaRef,
    kind: "fragment",
    sourceAnchors: [{
      path: "app/src/main/Foo.kt",
      symbol: areaRef,
      role: "declaration"
    }],
    outgoingLinks: []
  };
}

function candidate(input: {
  readonly index: number;
  readonly areaRef?: string;
  readonly controlValue?: string;
  readonly trigger?: "click" | "long-press";
  readonly label?: string;
  readonly unknownEffect?: boolean;
  readonly emptyEffects?: boolean;
}): InteractionCandidate {
  const areaRef = input.areaRef ?? "fragment:MineFragment";
  const trigger = input.trigger ?? "click";
  const controlValue = input.controlValue ?? `button-${input.index}`;
  return {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    candidateKey: `candidate:test/interaction/${String(input.index).padStart(20, "0")}`,
    sourceRecordKey: `source:${input.index}`,
    observationKey: `observation:${input.index}`,
    framework: "view",
    identityAnchors: {
      control: { kind: "binding-symbol", value: controlValue },
      action: {
        kind: "callback-symbol",
        value: `MineFragment.${controlValue}.${trigger}`
      }
    },
    interaction: {
      areaRef,
      areaCandidates: [areaRef],
      control: {
        semanticKey: `scanner-control:${input.index}`,
        kind: "button",
        visibleText: input.label ?? "设置",
        symbol: controlValue
      },
      action: {
        semanticKey: `scanner-action:${input.index}`,
        trigger,
        bindingApi: "setOnClickListener",
        callableSymbol: `MineFragment.${controlValue}.${trigger}`,
        callbackKind: "lambda",
        conditions: [],
        effects: input.emptyEffects ? [] : input.unknownEffect ? [{
          semanticKey: `effect:${input.index}`,
          kind: "unknown",
          target: { kind: "unresolved", reasonCode: "DYNAMIC_DETAIL" },
          conditionKeys: [],
          confidence: "low",
          evidence
        }] : [{
          semanticKey: `effect:${input.index}`,
          kind: "show-feedback",
          description: "显示结果",
          conditionKeys: [],
          confidence: "high",
          evidence
        }]
      }
    },
    evidence,
    confidence: "high",
    diagnostics: []
  };
}

function manifestFor(
  candidates: readonly InteractionCandidate[],
  areas: readonly InteractionAreaSeed[] = [area("fragment:MineFragment")],
  maxCandidatesPerShard = 12
): InteractionShardManifest {
  return planInteractionShards({
    caseId: "test",
    inputFingerprint: "run-fingerprint",
    areas,
    candidates,
    options: { maxCandidatesPerShard, outputRoot: "interaction" }
  });
}

function acceptedReviewOutputs(
  manifest: InteractionShardManifest,
  candidates: readonly InteractionCandidate[] = []
): Map<string, unknown> {
  const candidateByKey = new Map(candidates.map((item) => [item.candidateKey, item]));
  return new Map(manifest.shards.map((plan) => [plan.shardId, {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    taskId: plan.expected.taskId,
    inputFingerprint: plan.expected.inputFingerprint,
    finalized: true,
    decisions: plan.expected.candidateKeys.map((candidateKey) => {
      const item = candidateByKey.get(candidateKey);
      if (item?.interaction.action.effects.some((effect) => effect.kind === "unknown")) {
        return {
          candidateKey,
          disposition: "correct",
          rationale: "已复核源码；该动态结果仍无法静态确定",
          correctedInteraction: item.interaction,
          citations: [{
            file: "app/src/main/Foo.kt",
            startLine: 10,
            endLine: 12,
            snippet: "button.setOnClickListener { dynamicResult() }"
          }]
        };
      }
      return {
        candidateKey,
        disposition: "accept",
        rationale: "源码存在该交互"
      };
    })
  }]));
}

function controlGroup(input: {
  readonly key: string;
  readonly anchor: string;
  readonly candidates: readonly InteractionCandidate[];
}): AgentAreaControlGroup {
  const byTrigger = new Map<string, InteractionCandidate[]>();
  for (const item of input.candidates) {
    const values = byTrigger.get(item.interaction.action.trigger) ?? [];
    values.push(item);
    byTrigger.set(item.interaction.action.trigger, values);
  }
  return {
    controlGroupKey: input.key,
    identityAnchor: { kind: "resource-id", value: input.anchor },
    candidateKeys: input.candidates.map((item) => item.candidateKey),
    discoveryKeys: [],
    actions: [...byTrigger.entries()].map(([trigger, values]) => ({
      actionGroupKey: `${input.key}:${trigger}`,
      trigger: trigger as "click" | "long-press",
      identityAnchor: {
        kind: "callback-symbol",
        value: `${input.anchor}:${trigger}`
      },
      candidateKeys: values.map((item) => item.candidateKey),
      discoveryKeys: []
    })) as AgentAreaControlGroup["actions"]
  };
}

async function finalizeWithGroups(
  candidates: readonly InteractionCandidate[],
  groups: readonly AgentAreaControlGroup[],
  overrides: readonly AgentAreaCandidateOverride[] = []
) {
  const areas = [area("fragment:MineFragment")];
  const manifest = manifestFor(candidates, areas);
  const outputs = acceptedReviewOutputs(manifest, candidates);
  const areaPlan = manifest.areaPlans[0] as InteractionShardManifest["areaPlans"][number];
  outputs.set(areaPlan.areaTaskId, {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    taskId: areaPlan.expected.taskId,
    inputFingerprint: areaPlan.expected.inputFingerprint,
    finalized: true,
    restorations: [],
    overrides,
    discoveries: [],
    controlGroups: groups,
    coverage: { status: "extracted-with-interactions", rationale: "已检查完整页面" }
  });
  return finalizeInteractionShards({
    manifest,
    areas,
    candidates,
    outputs,
    projectRoot: "/project",
    sourceFiles: [{ path: "app/src/main/Foo.kt", sha256: "frozen" }],
    readFile: async () => "\n".repeat(40)
  });
}

test("13 candidates create multiple reviews but exactly one Area task", () => {
  const candidates = Array.from({ length: 13 }, (_, index) => candidate({
    index: index + 1
  }));
  const manifest = manifestFor(candidates);
  assert.equal(manifest.shards.length, 2);
  assert.equal(manifest.areaPlans.length, 1);
  assert.equal(manifest.areaPlans[0]?.expected.reviewTaskIds.length, 2);
  assert.ok(manifest.shards.every((plan) =>
    plan.expected.areaRefs.length === 1 &&
    plan.expected.areaRef === "fragment:MineFragment"
  ));
});

test("an unowned candidate does not block independently owned Areas", () => {
  const unowned = candidate({ index: 99 });
  const value: InteractionCandidate = {
    ...unowned,
    interaction: {
      ...unowned.interaction,
      areaRef: undefined,
      areaCandidates: []
    }
  };
  const manifest = manifestFor([value]);
  assert.deepEqual(manifest.candidateKeys, [value.candidateKey]);
  assert.equal(manifest.shards.length, 0);
  assert.equal(manifest.areaPlans.length, 1);
  assert.deepEqual(manifest.areaPlans[0]?.expected.candidateKeys, []);
});

test("one Control's click and long-press remain one atomic ReviewUnit", () => {
  const candidates = [
    candidate({ index: 1, controlValue: "db.item", trigger: "click" }),
    candidate({ index: 2, controlValue: "db.item", trigger: "long-press" })
  ];
  const manifest = manifestFor(candidates, undefined, 1);
  assert.equal(manifest.shards.length, 1);
  assert.deepEqual(
    manifest.shards[0]?.expected.reviewUnits[0]?.candidateKeys,
    candidates.map((item) => item.candidateKey)
  );
});

test("review schema rejects merge, unresolved, and discovery fields", () => {
  const base = {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    taskId: "task",
    inputFingerprint: "fingerprint",
    finalized: true
  };
  assert.equal(parseInteractionShardOutput({
    ...base,
    decisions: [{
      candidateKey: "candidate",
      disposition: "merge",
      rationale: "same"
    }]
  }).success, false);
  assert.equal(parseInteractionShardOutput({
    ...base,
    decisions: [{
      candidateKey: "candidate",
      disposition: "unresolved",
      rationale: "unknown"
    }]
  }).success, false);
  assert.equal(parseInteractionShardOutput({
    ...base,
    decisions: [],
    discoveries: []
  }).success, false);
});

test("HomeGraph call-site guard rejects unrelated same-name dialog methods", () => {
  assert.equal(
    receiverTargetCompatibility(
      "inputDialog",
      "com.example.dialog::BaseMainInputDialog::show"
    ),
    "compatible"
  );
  assert.equal(
    receiverTargetCompatibility(
      "inputDialog",
      "com.example.dialog::ReceiveCouponDialog::show"
    ),
    "incompatible"
  );
  assert.equal(
    receiverTargetCompatibility(
      "reportDialog",
      "com.example.dialog::CommonReportDialog::show"
    ),
    "compatible"
  );
});

test("HomeGraph call-site guard leaves generic receivers undecided", () => {
  assert.equal(
    receiverTargetCompatibility(
      "dialog",
      "com.example.dialog::CommonReportDialog::show"
    ),
    "unknown"
  );
  assert.equal(
    receiverTargetCompatibility(
      "getDialog()",
      "com.example.dialog::CommonReportDialog::show"
    ),
    "unknown"
  );
});

test("HomeGraph traversal reads receiver hints from an outgoing call site", () => {
  assert.equal(
    receiverHintForCallLine("inputDialog.show();", "show"),
    "inputDialog"
  );
  assert.equal(
    receiverHintForCallLine("this.receiveCouponDialog.show();", "show"),
    "this.receiveCouponDialog"
  );
  assert.equal(
    receiverHintForCallLine("showInputRoomNameDialog();", "showInputRoomNameDialog"),
    undefined
  );
});

test("Area grouping merges duplicate source records into one Control and Action", async () => {
  const candidates = [
    candidate({ index: 1, controlValue: "db.llSystemSet" }),
    candidate({ index: 2, controlValue: "ll_system_set" })
  ];
  const result = await finalizeWithGroups(candidates, [controlGroup({
    key: "system-settings",
    anchor: "ll_system_set",
    candidates
  })]);
  assert.equal(result.controls.length, 1);
  assert.equal(result.controls[0]?.actions.length, 1);
  assert.equal(result.controls[0]?.actions[0]?.candidateRefs.length, 2);
  assert.equal(result.conservation.merged, 1);
});

test("same label and effect remain separate when structural anchors differ", async () => {
  const first = candidate({ index: 1, controlValue: "db.first", label: "设置" });
  const second = candidate({ index: 2, controlValue: "db.second", label: "设置" });
  const result = await finalizeWithGroups([first, second], [
    controlGroup({ key: "first", anchor: "first", candidates: [first] }),
    controlGroup({ key: "second", anchor: "second", candidates: [second] })
  ]);
  assert.equal(result.controls.length, 2);
  assert.notEqual(
    result.controls[0]?.control.semanticKey,
    result.controls[1]?.control.semanticKey
  );
});

test("duplicate Control anchors are rejected instead of silently merged", async () => {
  const first = candidate({ index: 1, controlValue: "db.first" });
  const second = candidate({ index: 2, controlValue: "db.second" });
  const result = await finalizeWithGroups([first, second], [
    controlGroup({ key: "first", anchor: "same-id", candidates: [first] }),
    controlGroup({ key: "second", anchor: "same-id", candidates: [second] })
  ]);
  assert.equal(result.controls.length, 0);
  assert.equal(result.failedShardIds.length, 1);
  assert.match(result.diagnostics[0]?.message ?? "", /duplicate canonical Control anchors/u);
});

test("known Action survives when an Effect detail remains unknown", async () => {
  const item = candidate({ index: 1, unknownEffect: true });
  const result = await finalizeWithGroups([item], [controlGroup({
    key: "unknown-detail",
    anchor: "unknown_detail",
    candidates: [item]
  })]);
  assert.equal(result.controls.length, 1);
  assert.equal(result.controls[0]?.actions.length, 1);
  assert.equal(result.controls[0]?.actions[0]?.effects[0]?.kind, "unknown");
  assert.equal(result.unresolved.length, 0);
});

test("review accept rejects a callback with no observable Effect", async () => {
  const item = candidate({ index: 1, emptyEffects: true });
  const areas = [area("fragment:MineFragment")];
  const manifest = manifestFor([item], areas);
  const plan = manifest.shards[0] as InteractionShardManifest["shards"][number];
  await assert.rejects(validateInteractionShardOutput({
    value: {
      contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
      taskId: plan.expected.taskId,
      inputFingerprint: plan.expected.inputFingerprint,
      finalized: true,
      decisions: [{
        candidateKey: item.candidateKey,
        disposition: "accept",
        rationale: "listener 与源码一致"
      }]
    },
    expected: plan.expected,
    areas,
    candidates: [item],
    projectRoot: "/project",
    sourceFiles: [{ path: "app/src/main/Foo.kt", sha256: "frozen" }],
    readFile: async () => "\n".repeat(40)
  }), /at least one source-backed Effect/u);
});

test("review accept rejects unknown Effects that were not explicitly audited", async () => {
  const item = candidate({ index: 1, unknownEffect: true });
  const areas = [area("fragment:MineFragment")];
  const manifest = manifestFor([item], areas);
  const plan = manifest.shards[0] as InteractionShardManifest["shards"][number];
  await assert.rejects(validateInteractionShardOutput({
    value: {
      contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
      taskId: plan.expected.taskId,
      inputFingerprint: plan.expected.inputFingerprint,
      finalized: true,
      decisions: [{
        candidateKey: item.candidateKey,
        disposition: "accept",
        rationale: "unknown 与 scanner 一致"
      }]
    },
    expected: plan.expected,
    areas,
    candidates: [item],
    projectRoot: "/project",
    sourceFiles: [{ path: "app/src/main/Foo.kt", sha256: "frozen" }],
    readFile: async () => "\n".repeat(40)
  }), /accept cannot retain an unknown Effect/u);
});

test("Area reconciliation may correct an accepted review interaction", async () => {
  const item = candidate({ index: 1 });
  const correctedInteraction = {
    ...item.interaction,
    action: {
      ...item.interaction.action,
      effects: [{
        semanticKey: "effect:area-corrected",
        kind: "update-state" as const,
        description: "清空输入框内容",
        conditionKeys: [],
        confidence: "high" as const,
        evidence
      }]
    }
  };
  const result = await finalizeWithGroups([item], [controlGroup({
    key: "area-corrected",
    anchor: "button-1",
    candidates: [item]
  })], [{
    candidateKey: item.candidateKey,
    disposition: "correct",
    rationale: "Area 复核确认 scanner 错分了 Effect",
    correctedInteraction,
    citations: [{
      file: "app/src/main/Foo.kt",
      startLine: 10,
      endLine: 12,
      snippet: "button.setOnClickListener { input.setText(\"\") }"
    }]
  }]);
  assert.equal(result.failedShardIds.length, 0, JSON.stringify(result.diagnostics));
  assert.equal(result.controls[0]?.actions[0]?.effects[0]?.kind, "update-state");
  assert.equal(result.controls[0]?.actions[0]?.effects[0]?.description, "清空输入框内容");
  assert.equal(result.conservation.corrected, 1);
});

test("Area reconciliation may exclude an accepted no-op review candidate", async () => {
  const item = candidate({ index: 1 });
  const result = await finalizeWithGroups([item], [], [{
    candidateKey: item.candidateKey,
    disposition: "exclude",
    reasonCode: "NO_OBSERVABLE_EFFECT",
    rationale: "Area 复核确认回调只修改未使用的局部对象",
    citations: [{
      file: "app/src/main/Foo.kt",
      startLine: 10,
      endLine: 12,
      snippet: "button.setOnClickListener { Bundle().putString(\"x\", \"y\") }"
    }]
  }]);
  assert.equal(result.failedShardIds.length, 0, JSON.stringify(result.diagnostics));
  assert.equal(result.controls.length, 0);
  assert.equal(result.conservation.excluded, 1);
});

test("a corrected interaction may remove a false-positive scanner Effect", async () => {
  const item = candidate({ index: 1 });
  const areas = [area("fragment:MineFragment")];
  const manifest = manifestFor([item], areas);
  const outputs = acceptedReviewOutputs(manifest);
  const reviewPlan = manifest.shards[0] as InteractionShardManifest["shards"][number];
  outputs.set(reviewPlan.shardId, {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    taskId: reviewPlan.expected.taskId,
    inputFingerprint: reviewPlan.expected.inputFingerprint,
    finalized: true,
    decisions: [{
      candidateKey: item.candidateKey,
      disposition: "correct",
      rationale: "scanner Effect belongs to an unrelated same-name target",
      correctedInteraction: {
        ...item.interaction,
        action: {
          ...item.interaction.action,
          effects: [{
            semanticKey: "effect:corrected",
            kind: "show-surface",
            description: "打开当前操作对应的输入界面",
            conditionKeys: [],
            confidence: "high",
            evidence
          }]
        }
      },
      citations: [{
        file: "app/src/main/Foo.kt",
        startLine: 10,
        endLine: 12,
        snippet: "button.setOnClickListener { showInputDialog() }"
      }]
    }]
  });
  const areaPlan = manifest.areaPlans[0] as InteractionShardManifest["areaPlans"][number];
  outputs.set(areaPlan.areaTaskId, {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    taskId: areaPlan.expected.taskId,
    inputFingerprint: areaPlan.expected.inputFingerprint,
    finalized: true,
    restorations: [],
    overrides: [],
    discoveries: [],
    controlGroups: [controlGroup({
      key: "corrected",
      anchor: "button-1",
      candidates: [item]
    })],
    coverage: { status: "extracted-with-interactions", rationale: "已检查完整页面" }
  });

  const result = await finalizeInteractionShards({
    manifest,
    areas,
    candidates: [item],
    outputs,
    projectRoot: "/project",
    sourceFiles: [{ path: "app/src/main/Foo.kt", sha256: "frozen" }],
    readFile: async () => "\n".repeat(40)
  });

  assert.equal(
    result.failedShardIds.length,
    0,
    JSON.stringify(result.diagnostics)
  );
  assert.deepEqual(
    result.controls[0]?.actions[0]?.effects.map((effect) => effect.semanticKey),
    ["effect:corrected"]
  );
  assert.equal(result.conservation.corrected, 1);
});

test("UTG view-id label_key participates in exact Control binding", () => {
  const link = {
    args: {
      label_source: "view-id",
      label: "注销账户",
      label_key: "tv_cancel_account"
    }
  } as Parameters<typeof linkControlIdentifiers>[0];
  assert.deepEqual([...linkControlIdentifiers(link)], ["tv_cancel_account"]);
});

test("UTG non-view label_key does not become a Control identity", () => {
  const link = {
    args: {
      label_source: "code-name",
      label_key: "widget:settings-row"
    }
  } as Parameters<typeof linkControlIdentifiers>[0];
  assert.deepEqual([...linkControlIdentifiers(link)], []);
});

test("exact UTG binding may replace only absent or unresolved targets", () => {
  const unresolved = {
    target: { kind: "unresolved", reasonCode: "NAVIGATION_TARGET_UNRESOLVED" }
  } as Parameters<typeof hasNoResolvedInteractionTarget>[0];
  const resolved = {
    target: { kind: "area", areaRef: "activity:OtherActivity" }
  } as Parameters<typeof hasNoResolvedInteractionTarget>[0];
  assert.equal(hasNoResolvedInteractionTarget({} as typeof unresolved), true);
  assert.equal(hasNoResolvedInteractionTarget(unresolved), true);
  assert.equal(hasNoResolvedInteractionTarget(resolved), false);
});

test("exact UTG binding corroborates an already resolved matching target", () => {
  const interactions = {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    caseId: "test",
    inputFingerprint: "fingerprint",
    controls: [{
      areaRef: "activity:AboutUsActivity",
      control: {
        semanticKey: "control:user-agreement",
        kind: "interactive-control",
        resourceId: "tv_user_agreement",
        symbol: "db.tvUserAgreement"
      },
      actions: [{
        semanticKey: "action:user-agreement",
        trigger: "click",
        bindingApi: "setOnClickListener",
        callableSymbol: "AboutUsActivity.onEvent",
        callbackKind: "lambda",
        conditions: [],
        effects: [{
          semanticKey: "effect:user-agreement",
          kind: "navigate-area",
          target: { kind: "area", areaRef: "activity:WebViewActivity" },
          conditionKeys: [],
          confidence: "high",
          evidence
        }, {
          semanticKey: "effect:unresolved-route",
          kind: "navigate-area",
          target: { kind: "unresolved", reasonCode: "DYNAMIC_DESTINATION" },
          conditionKeys: [],
          confidence: "medium",
          evidence
        }],
        candidateRefs: ["candidate:user-agreement"],
        evidence,
        confidence: "high"
      }]
    }],
    unresolved: [],
    diagnostics: [],
    failedShardIds: [],
    incompleteAreaRefs: [],
    utgNavConflicts: 0,
    conservation: {
      candidateTotal: 1,
      agentAccepted: 1,
      corrected: 0,
      merged: 0,
      excluded: 0,
      unresolved: 0,
      discoveryAccepted: 0
    },
    semanticCompleteness: "complete"
  } as Parameters<typeof bindExactUtgTriggerControls>[0];
  const topology = {
    nodes: [
      { id: "activity:WebViewActivity", kind: "activity" },
      { id: "activity:PrivacyActivity", kind: "activity" }
    ],
    links: [{
      id: "utg-link:user-agreement",
      sourceAreaRef: "activity:AboutUsActivity",
      targetAreaRef: "activity:WebViewActivity",
      trigger: "onClick@app/src/main/Foo.kt:11",
      transitionClass: "user",
      args: {
        label_source: "view-id",
        label_key: "tv_user_agreement",
        label: "用户协议"
      }
    }, {
      id: "utg-link:privacy-policy",
      sourceAreaRef: "activity:AboutUsActivity",
      targetAreaRef: "activity:PrivacyActivity",
      trigger: "onClick@app/src/main/Foo.kt:11",
      transitionClass: "user",
      args: {
        label_source: "view-id",
        label_key: "tv_user_agreement",
        label: "隐私政策"
      }
    }],
    canonicalPaths: []
  } as Parameters<typeof bindExactUtgTriggerControls>[1];

  const bound = bindExactUtgTriggerControls(interactions, topology);
  assert.equal(
    bound.controls[0]?.actions[0]?.effects[0]?.utgEdgeRef,
    "utg-link:user-agreement"
  );
  assert.deepEqual(bound.controls[0]?.actions[0]?.effects[0]?.target, {
    kind: "area",
    areaRef: "activity:WebViewActivity"
  });
  assert.equal(
    bound.controls[0]?.actions[0]?.effects[1]?.utgEdgeRef,
    "utg-link:privacy-policy"
  );
  assert.deepEqual(bound.controls[0]?.actions[0]?.effects[1]?.target, {
    kind: "area",
    areaRef: "activity:PrivacyActivity"
  });
});

test("exact UTG binding does not attach a resolved mismatched target", () => {
  const source = {
    semanticKey: "effect:source-target",
    kind: "navigate-area" as const,
    target: { kind: "area" as const, areaRef: "activity:WebViewActivity" },
    conditionKeys: [],
    confidence: "high" as const,
    evidence
  };
  const interactions = {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    caseId: "test",
    inputFingerprint: "fingerprint",
    controls: [{
      areaRef: "activity:AboutUsActivity",
      control: {
        semanticKey: "control:user-agreement",
        kind: "interactive-control",
        resourceId: "tv_user_agreement"
      },
      actions: [{
        semanticKey: "action:user-agreement",
        trigger: "click",
        bindingApi: "setOnClickListener",
        callableSymbol: "AboutUsActivity.onEvent",
        callbackKind: "lambda",
        conditions: [],
        effects: [source],
        candidateRefs: ["candidate:user-agreement"],
        evidence,
        confidence: "high"
      }]
    }],
    unresolved: [],
    diagnostics: [],
    failedShardIds: [],
    incompleteAreaRefs: [],
    utgNavConflicts: 0,
    conservation: {
      candidateTotal: 1,
      agentAccepted: 1,
      corrected: 0,
      merged: 0,
      excluded: 0,
      unresolved: 0,
      discoveryAccepted: 0
    },
    semanticCompleteness: "complete"
  } as Parameters<typeof bindExactUtgTriggerControls>[0];
  const topology = {
    nodes: [{ id: "activity:OtherActivity", kind: "activity" }],
    links: [{
      id: "utg-link:other",
      sourceAreaRef: "activity:AboutUsActivity",
      targetAreaRef: "activity:OtherActivity",
      trigger: "onClick@app/src/main/Foo.kt:11",
      transitionClass: "user",
      args: {
        label_source: "view-id",
        label_key: "tv_user_agreement"
      }
    }],
    canonicalPaths: []
  } as Parameters<typeof bindExactUtgTriggerControls>[1];

  const bound = bindExactUtgTriggerControls(interactions, topology);
  assert.equal(bound.controls[0]?.actions[0]?.effects[0]?.utgEdgeRef, undefined);
  assert.deepEqual(bound.controls[0]?.actions[0]?.effects[0]?.target, source.target);
});

test("one unresolved source Effect expands into distinct conditional UTG links", () => {
  const effect = {
    semanticKey: "effect:login-route",
    kind: "navigate-area",
    target: { kind: "unresolved", reasonCode: "NAVIGATION_TARGET_UNRESOLVED" },
    conditionKeys: [],
    confidence: "medium",
    evidence
  } as Parameters<typeof bindInteractionEffectToUtgLinks>[0];
  const links = [
    { id: "utg-link:code", targetAreaRef: "activity:LoginCodeActivity" },
    { id: "utg-link:wechat", targetAreaRef: "activity:LoginWechatActivity" }
  ];
  const bound = bindInteractionEffectToUtgLinks(effect, links);
  assert.deepEqual(bound.map((item) => item.semanticKey), [
    "effect:login-route#utg-link:code",
    "effect:login-route#utg-link:wechat"
  ]);
  assert.deepEqual(bound.map((item) => item.target), [
    { kind: "area", areaRef: "activity:LoginCodeActivity" },
    { kind: "area", areaRef: "activity:LoginWechatActivity" }
  ]);
  assert.deepEqual(bound.map((item) => item.utgEdgeRef), [
    "utg-link:code",
    "utg-link:wechat"
  ]);
});

test("UTG trigger source location binds a list selection to its navigation link", () => {
  const sourceEvidence: [SourceLocation] = [{
    sourceKind: "java",
    path: "app/src/main/ChatSettingOwnerActivity.java",
    anchor: "ChatSettingOwnerActivity#userAdapter",
    range: { startLine: 99, endLine: 120 }
  }];
  const interactions = {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    caseId: "test",
    inputFingerprint: "fingerprint",
    controls: [{
      areaRef: "activity:ChatSettingOwnerActivity",
      control: {
        semanticKey: "control:user-adapter",
        kind: "interactive-control",
        visibleText: "您不是群主，不能操作",
        symbol: "userAdapter"
      },
      actions: [{
        semanticKey: "action:user-adapter-select",
        trigger: "select",
        bindingApi: "setOnItemClickListener",
        callableSymbol: "ChatSettingOwnerActivity.onEvent",
        callbackKind: "lambda",
        conditions: [],
        effects: [{
          semanticKey: "effect:start-activity",
          kind: "navigate-area",
          target: {
            kind: "unresolved",
            reasonCode: "NAVIGATION_TARGET_UNRESOLVED"
          },
          conditionKeys: [],
          confidence: "high",
          evidence: sourceEvidence
        }],
        candidateRefs: ["candidate:user-adapter"],
        evidence: sourceEvidence,
        confidence: "high"
      }]
    }],
    unresolved: [],
    diagnostics: [],
    failedShardIds: [],
    incompleteAreaRefs: [],
    utgNavConflicts: 0,
    conservation: {
      candidateTotal: 1,
      agentAccepted: 1,
      corrected: 0,
      merged: 0,
      excluded: 0,
      unresolved: 0,
      discoveryAccepted: 0
    },
    semanticCompleteness: "complete"
  } as Parameters<typeof bindExactUtgTriggerControls>[0];
  const topology = {
    nodes: [{ id: "activity:SelectChatUserActivity", kind: "activity" }],
    links: [{
      id: "utg-link:select-chat-user",
      sourceAreaRef: "activity:ChatSettingOwnerActivity",
      targetAreaRef: "activity:SelectChatUserActivity",
      trigger: "onClick@app/src/main/ChatSettingOwnerActivity.java:117",
      transitionClass: "user",
      args: {}
    }],
    canonicalPaths: [{
      steps: [{
        linkRefs: ["utg-link:select-chat-user"],
        labelSource: "code-name",
        nlHint: "点击成员管理区的“移除成员”操作项"
      }]
    }]
  } as Parameters<typeof bindExactUtgTriggerControls>[1];

  assert.deepEqual(utgTriggerSourceLocation(topology.links[0]!), {
    path: "app/src/main/ChatSettingOwnerActivity.java",
    line: 117
  });
  const bound = bindExactUtgTriggerControls(interactions, topology);
  assert.equal(bound.controls[0]?.actions[0]?.trigger, "select");
  assert.deepEqual(bound.controls[0]?.actions[0]?.effects[0]?.target, {
    kind: "area",
    areaRef: "activity:SelectChatUserActivity"
  });
  assert.equal(
    bound.controls[0]?.actions[0]?.effects[0]?.utgEdgeRef,
    "utg-link:select-chat-user"
  );
  assert.equal(bound.controls[0]?.control.visibleText, undefined);
  assert.equal(
    bound.controls[0]?.control.associatedLabel,
    "点击成员管理区的“移除成员”操作项"
  );
});

test("ambiguous UTG trigger source location does not guess a Control", () => {
  const sourceEvidence: [SourceLocation] = [{
    sourceKind: "java",
    path: "app/src/main/MainActivity.java",
    anchor: "MainActivity#shared-login",
    range: { startLine: 166, endLine: 172 }
  }];
  const action = (key: string) => ({
    semanticKey: `action:${key}`,
    trigger: "click" as const,
    bindingApi: "setOnClickListener",
    callableSymbol: `MainActivity.${key}`,
    callbackKind: "lambda" as const,
    conditions: [],
    effects: [{
      semanticKey: `effect:${key}`,
      kind: "navigate-area" as const,
      target: {
        kind: "unresolved" as const,
        reasonCode: "NAVIGATION_TARGET_UNRESOLVED"
      },
      conditionKeys: [],
      confidence: "high" as const,
      evidence: sourceEvidence
    }],
    candidateRefs: [`candidate:${key}`],
    evidence: sourceEvidence,
    confidence: "high" as const
  });
  const interactions = {
    contractVersion: INTERACTION_ANALYSIS_CONTRACT_VERSION,
    caseId: "test",
    inputFingerprint: "fingerprint",
    controls: ["home", "mine"].map((key) => ({
      areaRef: "activity:MainActivity",
      control: { semanticKey: `control:${key}`, kind: "button", symbol: key },
      actions: [action(key)]
    })),
    unresolved: [],
    diagnostics: [],
    failedShardIds: [],
    incompleteAreaRefs: [],
    utgNavConflicts: 0,
    conservation: {
      candidateTotal: 2,
      agentAccepted: 2,
      corrected: 0,
      merged: 0,
      excluded: 0,
      unresolved: 0,
      discoveryAccepted: 0
    },
    semanticCompleteness: "complete"
  } as Parameters<typeof bindExactUtgTriggerControls>[0];
  const topology = {
    nodes: [{ id: "activity:LoginActivity", kind: "activity" }],
    links: [{
      id: "utg-link:shared-login",
      sourceAreaRef: "activity:MainActivity",
      targetAreaRef: "activity:LoginActivity",
      trigger: "onClick@app/src/main/MainActivity.java:170",
      transitionClass: "user",
      args: {}
    }]
  } as Parameters<typeof bindExactUtgTriggerControls>[1];

  const bound = bindExactUtgTriggerControls(interactions, topology);
  assert.ok(bound.controls.every((control) =>
    control.actions.every((item) =>
      item.effects.every((effect) => effect.utgEdgeRef === undefined)
    )
  ));
});

test("Stage2 restated facts require every non-unknown Effect id", () => {
  const feature = {
    options: [],
    effects: [
      { id: "effect:feedback", kind: "show-feedback" },
      { id: "effect:navigation", kind: "navigate-area" },
      { id: "effect:unknown", kind: "unknown" }
    ]
  } as Parameters<typeof validateRestatedFacts>[1];
  assert.deepEqual(
    validateRestatedFacts({ options: [], effectIds: ["effect:feedback"] }, feature),
    { valid: false, mismatches: ["effects"] }
  );
  assert.deepEqual(
    validateRestatedFacts({
      options: [],
      effectIds: ["effect:navigation", "effect:feedback"]
    }, feature),
    { valid: true, mismatches: [] }
  );
});
