#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""An `nl_hint` must not swallow the gesture the static side already resolved.

`nl_hint` is TIER 1 and emitted verbatim — but "verbatim" used to mean the whole
gesture branch was skipped, so a hint reading only "滑动到<某页>" DISCARDED the
`swipe-left` resolved from source and the agent swiped whichever way it guessed.

Why the loss stayed invisible: sibling pages of one pager are the common case for
directional swipes, so a wrong direction lands on a REAL page — just the wrong one
— which then fails identity verify as `duplicate-signature` rather than as a
navigation error. Measured on one app, three sibling pager pages (swipe-left /
swipe-right / swipe-up) all lost their direction this way.

The regression guarded both ways: a hint that already names the gesture must come
back byte-identical (no duplicated 双击双击), and `tap` must never be annotated.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import networkx as nx  # noqa: E402
from static_prior import StaticPrior  # noqa: E402

p = StaticPrior(nx.MultiDiGraph())
m = p._merge_gesture_into_hint

# ── direction spliced in when the hint omits it ──────────────────────────────
assert m("在详情页中滑动到第二屏", "swipe-left") == "在详情页中向左滑动到第二屏"
assert m("在详情页中滑动到控制面板屏", "swipe-right") == "在详情页中向右滑动到控制面板屏"
assert m("在详情页中滑动到「列表」屏", "swipe-up") == "在详情页中向上滑动到「列表」屏"

# ── hint that already says it is left EXACTLY alone ─────────────────────────
for hint, action in [
    ("在设置页向下滑动到底部，双击页面标题文字", "double_tap"),
    ("长按列表中任意一行所在的整行区域", "long_press"),
    ("向左滑动到第二屏", "swipe-left"),
    ("左滑切换页面", "swipe-left"),        # synonym form
    ("往上滑动打开面板", "swipe-up"),       # synonym form
]:
    assert m(hint, action) == hint, (hint, action)

# ── tap and unknown actions are never annotated ─────────────────────────────
assert m("点击底部的常驻控制条", "tap") == "点击底部的常驻控制条"
assert m("某种未知操作", "launch") == "某种未知操作"
assert m("某种未知操作", "default") == "某种未知操作"

# ── gestures with no matching stem get a prefix rather than silent loss ──────
# "打开抽屉" contains none of 滑动/滑到/点击/按, so splicing has no anchor; the
# verb is prepended instead. Dropping it would be the original bug.
out = m("打开抽屉", "swipe-right")
assert out.startswith("向右滑动"), out
assert "打开抽屉" in out, out

# ── degenerate inputs are no-ops, never crashes ─────────────────────────────
assert m("", "swipe-left") == ""

# ── long_press / double_tap splice at their own stems ────────────────────────
assert m("点击列表行", "long_press") == "长按列表行"
assert m("点击页面标题文字", "double_tap") == "双击页面标题文字"

print("ok")
