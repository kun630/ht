#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for label-relative dump-corruption detection.

  python tests/test_dump_corrupt_scope.py

Pure-function tests, no device/adb, no app-specific data. Exit 0 = pass.

`Adb.dump_is_corrupt(xml, for_label=...)` answers "is this tree unusable FOR THE
LABEL I need", not "does it contain U+FFFD anywhere".

The bare any-mangling test over-fires. Some app strings are not encodable by
uiautomator and come back mangled on EVERY dump — a fixed property of the screen,
so _adb_dump_raw's retry can never clear it. Measured on the SuvineMusicX 08007
run: the About page's ICP registration line is ONE decorative TextView out of 13
texts, every other CJK label intact, yet it aborted deterministic replay on 7
nodes (DEV, SKY, UPDATE_SOFTWARE, DEVELOPER_REPORT, GetUpdatePackageDialog,
FollowUs YesNo, UpdateSoftware TextDialog) and forced each onto the far more
expensive AutoGLM path — while the label each hop needed sat there readable.

Scoping by a node ATTRIBUTE cannot fix this, and both obvious choices were tried
against the real captures: `clickable="true"` misses genuinely-mangled tap
targets (the ICP line is clickable="false"), and find_label_center's own
`enabled="true"` still flags the ICP line (it is enabled="true"). What makes
mangling harmful is that it ate the text being searched for — and mangled text
can never spuriously MATCH a clean label, only hide one. Hence: label found =>
usable, wherever the mangling sits.

The original defect must still be caught: when the label is NOT found and the
tree carries mangling, the caller must report `dump-corrupt`, not
`label-not-found` — misclassifying a capture failure as a missing anchor sends
the node down the wrong diagnosis and hides a flaky dump behind an apparent
static-label problem.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from crawl_engine import Adb  # noqa: E402

FAILS = []
BAD = "�"


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def _node(text="", desc="", clickable="false", enabled="true",
          bounds="[0,0][100,50]"):
    return (f'<node text="{text}" content-desc="{desc}" resource-id="" '
            f'clickable="{clickable}" enabled="{enabled}" bounds="{bounds}" '
            f'class="android.widget.TextView"/>')


def _tree(*nodes):
    return ('<?xml version="1.0"?><hierarchy rotation="0">'
            + "".join(nodes) + "</hierarchy>")


# The real About-page shape: a decorative unencodable line, everything else fine.
ICP = f"沪{BAD}ICP{BAD}备{BAD}2023002820{BAD}号"
ABOUT = _tree(_node("关于", clickable="true"),
              _node("Salt Player 椒盐播放器™", clickable="true"),
              _node(ICP),                      # clickable=false, enabled=true
              _node("制作人员", clickable="true"))


def main():
    print("clean trees are never corrupt")
    check(Adb.dump_is_corrupt(_tree(_node("关于", clickable="true"))) is False,
          "no mangling, no label -> not corrupt")
    check(Adb.dump_is_corrupt("") is False, "empty string -> not corrupt")
    check(Adb.dump_is_corrupt(_tree(), for_label="关于") is False,
          "empty hierarchy without mangling -> not corrupt")

    print()
    print("mangling elsewhere does not block a READABLE label (the 7-node bug)")
    for lab in ("关于", "制作人员", "Salt Player"):
        check(Adb.dump_is_corrupt(ABOUT, for_label=lab) is False,
              f"{lab!r} is readable -> tree usable despite the mangled ICP line")

    print()
    print("a MISSING label on a mangled tree is still reported as corrupt")
    check(Adb.dump_is_corrupt(ABOUT, for_label="菜单") is True,
          "label absent + mangling present -> corrupt, not label-not-found")
    check(Adb.dump_is_corrupt(ABOUT, for_label="更新软件") is True,
          "a second absent label is reported the same way")

    print()
    print("mangling that ATE the wanted label is caught")
    eaten = _tree(_node(f"菜{BAD}单", clickable="true"), _node("歌曲"))
    check(Adb.dump_is_corrupt(eaten, for_label="菜单") is True,
          "the label itself is mangled -> corrupt (the original defect)")
    eaten_desc = _tree(_node("", desc=f"更新{BAD}软件", clickable="true"))
    check(Adb.dump_is_corrupt(eaten_desc, for_label="更新软件") is True,
          "mangled content-desc hiding the label -> corrupt")

    print()
    print("no label supplied -> conservative any-mangling answer")
    check(Adb.dump_is_corrupt(ABOUT) is True,
          "cache path (no for_label) still treats any mangling as degraded")
    check(Adb.dump_is_corrupt(_tree(_node("关于", clickable="true"))) is False,
          "cache path caches a genuinely clean tree")

    print()
    print("a disabled node cannot satisfy the label (find_label_center's rule)")
    disabled = _tree(_node("菜单", clickable="true", enabled="false"),
                     _node(ICP))
    check(Adb.dump_is_corrupt(disabled, for_label="菜单") is True,
          "label only on a disabled node -> unusable, reported as corrupt")

    print()
    print("unparseable tree with mangling is corrupt")
    check(Adb.dump_is_corrupt(f'<hierarchy><node text="菜{BAD}单"',
                              for_label="菜单") is True,
          "truncated XML + mangling -> corrupt")
    check(Adb.dump_is_corrupt("<not xml at all", for_label="菜单") is False,
          "unparseable but CLEAN -> not corrupt (no mangling to attribute)")

    print()
    print("callers pass the label they are about to search for")
    eng = open(os.path.join(SCRIPTS, "crawl_engine.py"), encoding="utf-8").read()
    check(eng.count("Adb.dump_is_corrupt(xml, for_label=label)") == 2,
          "both replay hops ask relative to their own label "
          f"(found {eng.count('Adb.dump_is_corrupt(xml, for_label=label)')})")
    check('if xml and "�" not in xml:' not in eng,
          "no bare U+FFFD gate left in dump_xml")
    check("def dump_is_corrupt(xml: str, for_label: str = \"\") -> bool:" in eng,
          "for_label is optional, so the cache path keeps the old behaviour")
    # page_capture must NOT have grown a rival predicate: its retry loop has no
    # label, so it retries on any mangling (some IS transient and does clear).
    pc = open(os.path.join(SCRIPTS, "page_capture.py"), encoding="utf-8").read()
    check("_corrupt_clickable" not in pc,
          "no attribute-scoped rival predicate in page_capture")

    print()
    if FAILS:
        print(f"{len(FAILS)} FAILED")
        for f in FAILS:
            print("  -", f)
        return 1
    print("all passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
