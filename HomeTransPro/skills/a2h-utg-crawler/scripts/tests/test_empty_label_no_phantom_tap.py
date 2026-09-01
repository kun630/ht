#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""operation_text() must never tell an agent to tap the empty string.

  python tests/test_empty_label_no_phantom_tap.py

App-agnostic: builds a tiny synthetic prior in memory. Exit 0 = pass.

WHY THIS EXISTS: a `data-variant` edge (a route -> its own #empty/#populated
render state) has `trigger: "render-branch"` and NO label. click_paths.py stamps
`action: "tap"` anyway — there is no gesture arg to say otherwise — so the
`elif verb:` branch produced the literal instruction 点击「」: a tap on the empty
string. No agent can execute it, and it consumed the node's whole step budget.
Measured on one app: all 7 of its #empty variants carried this instruction.

Two independent guards are pinned here, because either alone leaves a hole:
  * the producer's `non_gesture` flag -> no phrase at all (these states are
    established by pushing/clearing content, not by touching the screen);
  * an empty label -> never a tap phrase, whatever the producer said, so a
    future producer bug cannot resurrect the phantom tap.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import networkx as nx  # noqa: E402
from static_prior import StaticPrior  # noqa: E402

FAILED = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        FAILED.append(msg)


LAUNCH = {"action": "launch", "label": None,
          "target_id": "compose-route:HOME", "target_kind": "compose-route"}


def _prior(steps, target_title=None, target_kind="compose-route-variant"):
    g = nx.MultiDiGraph()
    g.add_node("compose-route:HOME", kind="compose-route", label="首页")
    tgt = {"kind": target_kind, "label": "LIST (empty)"}
    if target_title:
        tgt["expected"] = {"title_any": [target_title]}
    g.add_node("compose-route:LIST#empty", **tgt)
    g.add_edge("compose-route:HOME", "compose-route:LIST#empty")
    cp = {"root": "compose-route:HOME",
          "paths": {"compose-route:LIST#empty": {"clicks": 1, "steps": steps}}}
    return StaticPrior(g, cp)


def main():
    print("test_empty_label_no_phantom_tap")

    EMPTY = {"action": "tap", "label": None,
             "target_id": "compose-route:LIST#empty",
             "target_kind": "compose-route-variant"}

    # 1. The exact real shape: unlabelled + flagged non_gesture -> no tap phrase.
    p = _prior([LAUNCH, {**EMPTY, "non_gesture": True}], target_title="扫描音乐")
    out = p.operation_text("compose-route:LIST#empty", "App")
    check("点击「」" not in out, "non_gesture step emits no 点击「」")
    check("点击" not in out, "non_gesture step emits no tap verb at all")

    # 2. Unlabelled but NOT flagged (a producer that never learned to stamp it):
    #    still no phantom tap. This is the guard that makes the bug
    #    unrepresentable rather than merely fixed at the source.
    p = _prior([LAUNCH, EMPTY], target_title="扫描音乐")
    out = p.operation_text("compose-route:LIST#empty", "App")
    check("点击「」" not in out, "unflagged empty label still never taps \"\"")
    check("扫描音乐" in out, "states the goal via the destination's own title")

    # 3. Unlabelled, unflagged, and NO destination title either -> the step
    #    contributes nothing rather than an information-free phrase.
    p = _prior([LAUNCH, EMPTY])
    out = p.operation_text("compose-route:LIST#empty", "App")
    check("点击「」" not in out and "「」" not in out,
          "no empty quotes anywhere when nothing is known")

    # 4. REGRESSION GUARD: an ordinary labelled tap is untouched.
    p = _prior([LAUNCH,
                {"action": "tap", "label": "专辑",
                 "target_id": "compose-route:LIST#empty",
                 "target_kind": "compose-route"}],
               target_title="专辑列表", target_kind="compose-route")
    out = p.operation_text("compose-route:LIST#empty", "App")
    check("点击「专辑」" in out, "a normal labelled tap is unchanged")
    check("专辑列表" in out, "and still reports arrival at the destination")

    print(f"\n{'FAILED: ' + str(len(FAILED)) if FAILED else 'all passed'}")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
