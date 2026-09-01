import assert from "node:assert/strict";
import test from "node:test";

import type { ImportedUtgTopology } from "../src/contracts/utg.ts";
import {
  isUniAppTopology,
  scanInteractionCandidates,
  scanUniAppInteractions
} from "../src/interaction-analysis/index.ts";
import { interactionAreaSeeds } from "../src/stagem/seeds.ts";

const homeAreaRef = "hybrid-page:test/pages/home";
const detailAreaRef = "hybrid-page:test/pages/detail";

function topology(): ImportedUtgTopology {
  return {
    contractVersion: "1.0.0",
    directed: true,
    multigraph: true,
    rootAreaRef: homeAreaRef,
    entryRootAreaRefs: [homeAreaRef],
    nodes: [{
      id: homeAreaRef,
      kind: "hybrid-page",
      label: "首页",
      status: "static-only",
      provenance: "static:uniapp-source",
      raw: {
        runtime: "UniApp",
        source_file: "pages/home.vue",
        widgets: [{
          widget: "button",
          kind: "action",
          at: "pages/home.vue:2",
          text: "打开"
        }, {
          widget: "button",
          kind: "action",
          at: "pages/home.vue:3",
          text: "详情"
        }]
      }
    }, {
      id: detailAreaRef,
      kind: "hybrid-page",
      label: "详情",
      status: "static-only",
      provenance: "static:uniapp-source",
      raw: {
        runtime: "UniApp",
        source_file: "pages/detail.vue",
        widgets: []
      }
    }],
    links: [{
      id: "edge:home-detail",
      sourceAreaRef: homeAreaRef,
      targetAreaRef: detailAreaRef,
      mechanism: "hybrid-route",
      trigger: "goDetail@pages/home.vue:7",
      guard: null,
      args: { action: "tap", api: "navigateTo" },
      status: "static-only",
      provenance: "static:uniapp-source",
      confidence: 1,
      transitionClass: "user",
      raw: {}
    }],
    canonicalPaths: [],
    unreachableAreaRefs: []
  };
}

test("UniApp UTG/Vue observations scan without HomeGraph", async () => {
  const utg = topology();
  assert.equal(isUniAppTopology(utg), true);
  const sourceFiles = [{
    path: "pages/home.vue",
    source: [
      "<template>",
      "  <button @tap=\"state.open = true\">打开</button>",
      "  <button @tap=\"goDetail\">详情</button>",
      "</template>",
      "<script setup>",
      "const state = reactive({ open: false })",
      "function goDetail() {",
      "  uni.navigateTo({ url: '/pages/detail' })",
      "}",
      "</script>"
    ].join("\n")
  }, {
    path: "pages/detail.vue",
    source: "<template><view>详情</view></template>"
  }];
  const areas = interactionAreaSeeds(
    utg,
    new Set(sourceFiles.map((file) => file.path))
  );
  const observations = scanUniAppInteractions({
    topology: utg,
    sourceFiles,
    areas
  });
  const candidates = await scanInteractionCandidates({
    caseId: "uniapp-test",
    areas,
    observations
  });

  assert.equal(observations.length, 2);
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every((candidate) => candidate.framework === "uniapp"));

  const stateCandidate = candidates.find((candidate) =>
    candidate.interaction.control.visibleText === "打开"
  );
  assert.equal(stateCandidate?.interaction.action.trigger, "click");
  assert.deepEqual(
    stateCandidate?.interaction.action.effects.map((effect) => ({
      kind: effect.kind,
      stateKey: effect.stateKey,
      value: effect.value
    })),
    [{ kind: "update-state", stateKey: "state.open", value: true }]
  );

  const navigationCandidate = candidates.find((candidate) =>
    candidate.interaction.control.visibleText === "详情"
  );
  assert.equal(navigationCandidate?.interaction.action.trigger, "click");
  assert.deepEqual(
    navigationCandidate?.interaction.action.effects.map((effect) => ({
      kind: effect.kind,
      target: effect.target,
      utgEdgeRef: effect.utgEdgeRef
    })),
    [{
      kind: "navigate-area",
      target: { kind: "area", areaRef: detailAreaRef },
      utgEdgeRef: "edge:home-detail"
    }]
  );
});

test("mixed runtime topology is not routed to the UniApp scanner", () => {
  const utg = topology();
  const mixed: ImportedUtgTopology = {
    ...utg,
    nodes: [...utg.nodes, {
      id: "activity:test.MainActivity",
      kind: "activity",
      label: "MainActivity",
      status: "static-only",
      provenance: "static:android-source",
      raw: { runtime: "Android", source_file: "MainActivity.kt" }
    }]
  };
  assert.equal(isUniAppTopology(mixed), false);
});
