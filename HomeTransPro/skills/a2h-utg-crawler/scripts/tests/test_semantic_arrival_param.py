#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""navigate_to_semantic must not frame an ANCHOR as the page to reach.

  python tests/test_semantic_arrival_param.py

App-agnostic: inspects the composed prompt without touching a device. Exit 0 = pass.

WHY THIS EXISTS: two properties of two different strings were carried by one
parameter.

  anchor  — visible and tappable BEFORE arriving; renders on the SOURCE page
            (an inbound edge's args.label)
  token   — renders ON the arrived page (expected.title_any)

The two-step fallback passes an edge label, so the prompt
"找到并进入与'X'相关的功能页面" asked the agent to find a page named after a
BUTTON. Measured on one app: '隐藏' was aimed at instead of '隐藏文件夹', and
'开始扫描' instead of '权限授权说明' — the agent could neither find such a page
nor confirm the real destination.

Also pins backward compatibility: with no `arrival`, the prompt must be exactly
what it was, since every other caller relies on that wording.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import autoglm_nav  # noqa: E402

FAILED = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        FAILED.append(msg)


class _Nav(autoglm_nav.AutoGLMNavigator):
    """Capture the prompt instead of driving a device."""

    def __init__(self):
        self.app_name = "App"
        self.max_steps = 15
        self.prompt = None

    def _steps_for_anchor(self, tier):
        return 5

    def _run(self, prompt, max_steps=None):
        self.prompt = prompt
        return True


def main():
    print("test_semantic_arrival_param")

    # 1. Anchor + distinct arrival -> BOTH roles named, and the agent is told
    #    which one confirms arrival.
    n = _Nav()
    n.navigate_to_semantic("隐藏", arrival="隐藏文件夹")
    check("隐藏文件夹" in n.prompt, "names the destination's own identity text")
    check("入口控件" in n.prompt, "says the anchor is a CONTROL, not a page")
    check("确认是否到达" in n.prompt, "tells the agent which string confirms arrival")
    check("找到并进入与'隐藏'相关的功能页面" not in n.prompt,
          "does NOT frame the button label as a page to find")

    # 2. No arrival -> byte-identical to the historical wording. Other callers
    #    (icon/identity/derived tiers) depend on this phrasing.
    n = _Nav()
    n.navigate_to_semantic("设置")
    expected_head = "在App中，找到并进入与'设置'相关的功能页面。"
    check(n.prompt.startswith(expected_head),
          "without arrival, the original prompt is unchanged")

    # 3. arrival == description (the identity tier, where the anchor already IS
    #    the title) -> collapses to the original wording rather than emitting a
    #    tautology telling the agent the two strings differ.
    n = _Nav()
    n.navigate_to_semantic("设置", arrival="设置")
    check(n.prompt.startswith(expected_head),
          "arrival identical to description collapses to the plain form")

    # 4. The safety and overlay-preservation clauses survive on both paths —
    #    these are load-bearing (never log in / pay; don't dismiss the target).
    for kwargs in ({}, {"arrival": "隐藏文件夹"}):
        n = _Nav()
        n.navigate_to_semantic("隐藏", **kwargs)
        check("不要点击取消、返回或关闭它" in n.prompt,
              f"overlay-preservation clause kept (arrival={'yes' if kwargs else 'no'})")
        check(autoglm_nav.SAFETY_SUFFIX in n.prompt,
              f"safety suffix kept (arrival={'yes' if kwargs else 'no'})")

    print(f"\n{'FAILED: ' + str(len(FAILED)) if FAILED else 'all passed'}")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
