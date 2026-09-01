import assert from "node:assert/strict";
import test from "node:test";

import type { UiElementData } from "../src/contracts/raw-fact.ts";
import {
  controlNameCandidates,
  resolveNameCandidates
} from "../src/analysis/names/policy.ts";

function element(overrides: Partial<UiElementData>): UiElementData {
  return {
    ownerKey: "component:test",
    elementType: "button",
    actionable: true,
    ...overrides
  };
}

test("UniApp tag name surfaces as a translatable component-identifier candidate", () => {
  const decision = resolveNameCandidates(controlNameCandidates(
    element({
      elementType: "uni-load-more",
      symbol: "vue-binding:54bf0bfa5861ea49e8d218ce"
    }),
    "fact:test",
    "low"
  ));
  assert.equal(decision.selectedStrategy, "component-identifier");
  assert.equal(decision.value, "uni load more");
});

test("UniApp framework fact surfaces the tag name even without a symbol", () => {
  // Agent reconciliation discoveries carry `framework: "uniapp"` and a tag
  // name but no `vue-binding:` symbol; the tag name must still be surfaced.
  const decision = resolveNameCandidates(controlNameCandidates(
    element({
      elementType: "su-tabs",
      framework: "uniapp"
    }),
    "fact:test",
    "low"
  ));
  assert.equal(decision.selectedStrategy, "component-identifier");
  assert.equal(decision.value, "su tabs");
});

test("generic UniApp tags stay rejected by the framework-generic gate", () => {
  const decision = resolveNameCandidates(controlNameCandidates(
    element({
      elementType: "checkbox",
      symbol: "vue-binding:54bf0bfa5861ea49e8d218ce"
    }),
    "fact:test",
    "low"
  ));
  assert.equal(decision.value, undefined);
  assert.ok(decision.attempts.some((attempt) =>
    attempt.strategy === "component-identifier" &&
    attempt.outcome === "rejected"
  ));
});

test("non-UniApp controls do not get a component-identifier candidate", () => {
  const decision = resolveNameCandidates(controlNameCandidates(
    element({
      elementType: "icon-button",
      symbol: "onClickHandler"
    }),
    "fact:test",
    "low"
  ));
  assert.ok(!decision.attempts.some((attempt) =>
    attempt.strategy === "component-identifier"
  ));
});
