#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained test for operation_text()'s `label_ambiguous` branch.

  python tests/test_ambiguous_label_phrase.py

App-agnostic: builds a tiny synthetic prior in memory. Exit 0 = pass.

WHY SYNTHETIC: the branch fires only for a step whose label is REAL screen text
(not a code name) that names more than one control on the source page with the
SAME gesture. The project this was developed against has three ambiguous labels
and all three are code names, so its own `label_source: "code-name"` branch
claims them first and this one never runs there. A test is the only way to keep
the branch honest rather than unverified dead code — and it pins the precedence:
code-name must win, because a code name renders nowhere and must never be handed
over as literal tap text, ambiguous or not.
"""

import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import networkx as nx  # noqa: E402
from static_prior import StaticPrior  # noqa: E402

FAILED = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        FAILED.append(msg)


def _prior(steps, expected_title=None):
    """A 2-node prior whose click_paths carries exactly `steps`."""
    g = nx.MultiDiGraph()
    g.add_node("compose-route:HOME", kind="compose-route", label="HOME")
    tgt = {"kind": "compose-route", "label": "TARGET"}
    if expected_title:
        tgt["expected"] = {"title_any": [expected_title]}
    g.add_node("compose-route:TARGET", **tgt)
    g.add_edge("compose-route:HOME", "compose-route:TARGET")
    cp = {"root": "compose-route:HOME",
          "paths": {"compose-route:TARGET": {"clicks": 1, "steps": steps}}}
    return StaticPrior(g, cp)


LAUNCH = {"action": "launch", "label": None,
          "target_id": "compose-route:HOME", "target_kind": "compose-route"}


def main():
    print("test_ambiguous_label_phrase")

    # 1. Ambiguous CJK label + a distinct destination title -> the phrase keeps
    #    the literal text AND names the destination to disambiguate.
    p = _prior([LAUNCH,
                {"action": "tap", "label": "菜单",
                 "target_id": "compose-route:TARGET",
                 "target_kind": "compose-route", "label_ambiguous": True}],
               expected_title="设置")
    out = p.operation_text("compose-route:TARGET", "App")
    check("点击「菜单」" in out, "keeps the real gesture + literal label")
    check("设置" in out, "names the destination to disambiguate")
    check("多个同名控件" in out, "warns that the label is not unique")

    # 2. Same step WITHOUT the flag -> plain phrasing, no warning. Guards against
    #    the branch leaking into every ordinary tap.
    p = _prior([LAUNCH,
                {"action": "tap", "label": "菜单",
                 "target_id": "compose-route:TARGET",
                 "target_kind": "compose-route"}],
               expected_title="设置")
    out = p.operation_text("compose-route:TARGET", "App")
    check("多个同名控件" not in out, "unflagged step is phrased as before")

    # 3. A code name that is ALSO flagged ambiguous -> the code-name branch wins.
    #    Precedence matters: a code name renders NOWHERE, so it must never be
    #    emitted as literal tap text, and "tap 「Dialog Item」, pick the one
    #    leading to X" would instruct the agent to hunt invisible text.
    p = _prior([LAUNCH,
                {"action": "tap", "label": "Dialog Item",
                 "target_id": "compose-route:TARGET",
                 "target_kind": "compose-route",
                 "label_source": "code-name", "label_ambiguous": True}],
               expected_title="专辑详情")
    out = p.operation_text("compose-route:TARGET", "App")
    check("点击「Dialog Item」" not in out,
          "code-name is never emitted as literal tap text")
    check("多个同名控件" not in out, "code-name branch wins over ambiguous")
    check("专辑详情" in out, "code-name path still describes the destination")

    # 4. Ambiguous but NO destination title -> nothing to disambiguate with, so
    #    fall through to plain phrasing rather than emit a tautology
    #    ("tap 「菜单」, pick the one leading to 「菜单」").
    p = _prior([LAUNCH,
                {"action": "tap", "label": "菜单",
                 "target_id": "compose-route:TARGET",
                 "target_kind": "compose-route", "label_ambiguous": True}])
    out = p.operation_text("compose-route:TARGET", "App")
    check("多个同名控件" not in out,
          "no destination title -> no tautological warning")

    # 5. The flag must not disturb a non-tap gesture's own phrasing.
    p = _prior([LAUNCH,
                {"action": "long_press", "label": "菜单",
                 "target_id": "compose-route:TARGET",
                 "target_kind": "compose-route", "label_ambiguous": True}],
               expected_title="歌曲菜单")
    out = p.operation_text("compose-route:TARGET", "App")
    check("长按「菜单」" in out, "long_press keeps its own verb when ambiguous")

    print(f"\n{'FAILED: ' + str(len(FAILED)) if FAILED else 'all passed'}")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
