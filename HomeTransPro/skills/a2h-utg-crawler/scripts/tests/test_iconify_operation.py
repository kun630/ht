#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""An icon-only control's label is rewritten with its position; a text control's
instruction is left byte-identical.

A control whose label lives ONLY in `content-desc` renders as an icon — the label
is drawn nowhere, so 点击「X」 sends a multimodal agent hunting a string that does
not exist on screen. Both control shapes below were measured on real device dumps:
a toolbar Button and a toolbar ImageView, each carrying content-desc only.

The regression this guards: `text` and `content-desc` both non-empty means the
label IS on screen, so rewriting it would add noise to a correct instruction.

Fixture labels are deliberately generic placeholders — the rule keys off view-tree
shape (text/content-desc/bounds), never on any app's vocabulary.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from crawl_engine import (  # noqa: E402
    icon_only_controls, iconify_operation, _position_phrase,
)

SCREEN = 'bounds="[0,0][1080,1920]"'


def _xml(*nodes: str) -> str:
    inner = "".join(nodes)
    return f'<?xml version="1.0"?><hierarchy><node {SCREEN}>{inner}</node></hierarchy>'


def _node(text="", desc="", bounds="[0,0][100,100]", clickable="true", cls="android.widget.Button"):
    return (f'<node text="{text}" content-desc="{desc}" class="{cls}" '
            f'clickable="{clickable}" bounds="{bounds}"/>')


# ── icon_only_controls ───────────────────────────────────────────────────────
# Two icon-only controls at bounds measured from a real 1080x1920 dump.
xml = _xml(
    _node(desc="选择", bounds="[954,200][1080,315]"),
    _node(desc="效果", bounds="[336,84][483,231]", cls="android.widget.ImageView"),
    # has BOTH text and desc -> label is on screen, must be excluded
    _node(text="设置", desc="设置", bounds="[0,400][200,500]"),
    # not clickable -> not a navigation target
    _node(desc="装饰图", bounds="[0,600][100,700]", clickable="false"),
)
icons = icon_only_controls(xml)
assert set(icons) == {"选择", "效果"}, icons
assert icons["选择"] == "右上角", icons
# centre x = 409.5 on a 1080-wide screen is past the left third (360), so this
# lands in the TOP-MIDDLE cell, not the top-left corner. Asserting the cell the
# geometry actually yields keeps the test honest about the 3x3 boundaries.
assert icons["效果"] == "顶部中间", icons

# ── _position_phrase geometry ────────────────────────────────────────────────
assert _position_phrase("[0,0][100,100]", (1080, 1920)) == "左上角"
assert _position_phrase("[500,900][580,1000]", (1080, 1920)) == "屏幕中间"
assert _position_phrase("[980,1800][1080,1900]", (1080, 1920)) == "右下角"
assert _position_phrase("garbage", (1080, 1920)) == ""      # unparseable -> no claim

# ── iconify_operation rewrites only icon labels ──────────────────────────────
descs = set(icons)
op = "打开App，点击「效果」，到达「效果」页面。"
out = iconify_operation(op, descs, icons)
assert "点击「效果」图标（顶部中间，只有图标没有文字）" in out, out

# A text control's instruction must be byte-identical.
op_text_only = "打开App，点击「设置」，到达「设置」页面。"
assert iconify_operation(op_text_only, descs, icons) == op_text_only

# Empty desc set / empty instruction -> no-op.
assert iconify_operation(op, set(), icons) == op
assert iconify_operation("", descs, icons) == ""

# ── idempotent ───────────────────────────────────────────────────────────────
once = iconify_operation("点击「选择」，到达「选择」页面。", descs, icons)
twice = iconify_operation(once, descs, icons)
assert once == twice, (once, twice)
assert once.count("图标（") == 1, once

# A control with no parseable bounds still gets the icon note, minus position:
# "it is an icon" is knowable, "where" is not — never invent the missing half.
no_pos = iconify_operation("点击「X」", {"X"}, {"X": ""})
assert no_pos == "点击「X」图标（只有图标没有文字）", no_pos

# ── POSITION IS PER-SCREEN, "is an icon" IS NOT ──────────────────────────────
# The bug this guards, measured on one app: a single desc names DIFFERENT controls
# on different screens — cx=74 (top-left, home), cx=598 (top-middle, another
# screen), cx=1017 (right edge, per-row buttons). One merged {desc: position}
# lexicon let file-iteration order decide, and home's real top-left control was
# described as 顶部中间 — actively aiming the agent at the wrong place.
home = _xml(_node(desc="更多", bounds="[0,63][147,200]"))
other = _xml(_node(desc="更多", bounds="[525,63][672,210]"))
assert icon_only_controls(home)["更多"] == "左上角"
assert icon_only_controls(other)["更多"] == "顶部中间"

# Same instruction, same global desc set, DIFFERENT current screen -> each screen
# must get its own position, never the other's.
instr = "打开App，点击「更多」，打开面板。"
all_descs = {"更多"}
on_home = iconify_operation(instr, all_descs, icon_only_controls(home))
on_other = iconify_operation(instr, all_descs, icon_only_controls(other))
assert "（左上角，" in on_home, on_home
assert "（顶部中间，" in on_other, on_other

# A desc known to be an icon but NOT on the current screen still gets the icon
# note, with NO position — the mid-path-hop case (the control lives in an overlay,
# while navigation starts at home). Honest, unlike borrowing another screen's.
off_screen = iconify_operation(
    "打开App，点击「效果」，到达页面。", {"效果"}, icon_only_controls(home))
assert "点击「效果」图标（只有图标没有文字）" in off_screen, off_screen

# ── a desc repeated on ONE screen claims no position ────────────────────────
# A per-row context button repeated down a list: any single coordinate is wrong
# for all but one of them, so the position is dropped while "it is an icon" lives.
rows = _xml(*[_node(desc="更多", bounds=f"[954,{743 + i * 189}][1080,{932 + i * 189}]")
              for i in range(6)])
assert icon_only_controls(rows)["更多"] == "", icon_only_controls(rows)
amb = iconify_operation(instr, {"更多"}, icon_only_controls(rows))
assert "点击「更多」图标（只有图标没有文字）" in amb, amb

print("ok")
