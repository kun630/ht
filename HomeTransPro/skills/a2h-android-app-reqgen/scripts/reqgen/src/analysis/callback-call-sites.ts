import type { CallbackFlowData } from "../contracts/raw-fact.ts";

export interface ContextualExecutionStep {
  readonly flowKind: CallbackFlowData["flowKind"];
  readonly callSiteKey?: string;
  readonly parameterName?: string;
}

export interface CallSiteTransition {
  readonly accepted: boolean;
  readonly callSiteStack: readonly string[];
}

export function executionFlowsForward(
  flowKind: CallbackFlowData["flowKind"]
): boolean {
  return flowKind === "listener-invocation" ||
    flowKind === "direct-call" ||
    flowKind === "event-channel";
}

/**
 * True only for value-flow edges that represent an argument supplied to one
 * concrete invocation. Declaration aliases intentionally have no call-site
 * identity and keep their previous context-free behavior.
 */
export function isCallSiteArgumentStep(
  step: ContextualExecutionStep
): boolean {
  return step.flowKind === "argument-to-parameter" ||
    (
      step.flowKind === "method-reference" &&
      (step.callSiteKey !== undefined || step.parameterName !== undefined)
    );
}

/**
 * Maintains the minimum call string needed to pair a formal callback slot
 * with the actual callback supplied at the same invocation.
 *
 * A direct call pushes its raw call-site identity. Traversing a callback
 * argument backwards (formal slot -> actual implementation) must match and
 * pop that identity. If execution starts inside a reusable declaration there
 * is no call-site frame; a unique actual is safe, while multiple actuals are
 * deliberately rejected instead of being cross-wired.
 */
export function advanceCallSiteStack(
  current: readonly string[],
  step: ContextualExecutionStep,
  reverseArgumentCandidateCount: number
): CallSiteTransition {
  if (step.flowKind === "direct-call" && step.callSiteKey) {
    return {
      accepted: true,
      callSiteStack: [...current, step.callSiteKey]
    };
  }

  if (!isCallSiteArgumentStep(step)) {
    return { accepted: true, callSiteStack: current };
  }

  const expected = current.at(-1);
  if (expected !== undefined) {
    if (step.callSiteKey !== undefined) {
      if (step.callSiteKey !== expected) {
        return { accepted: false, callSiteStack: current };
      }
    } else if (reverseArgumentCandidateCount !== 1) {
      return { accepted: false, callSiteStack: current };
    }
    return {
      accepted: true,
      callSiteStack: current.slice(0, -1)
    };
  }

  if (reverseArgumentCandidateCount !== 1) {
    return { accepted: false, callSiteStack: current };
  }
  return { accepted: true, callSiteStack: current };
}
