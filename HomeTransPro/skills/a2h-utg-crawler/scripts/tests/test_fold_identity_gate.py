#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Reconciliation must not fold a dyn capture onto a node it contradicts.

  python tests/test_fold_identity_gate.py

Pure-function tests, no device/adb. Exit 0 = pass.

WHY THIS EXISTS
---------------
`_reconcile_dynamic_nodes` folds a dynamic node onto an unreached static node
when their signatures match, promoting it to `reached` with
`verify="folded-dynamic"`. It matched on `last_attempt_sig` alone.

A signature match is not identity. `last_attempt_sig` is the signature of
whatever screen the failed attempt LANDED on — and for a UI-less launch shell
(`startActivity(...)` then `finish()`, no `setContentView`) that is always the
page it forwards to. So the shell's attempt records the forwarded page's
signature, and any dyn node showing that page matches it.

Measured on a 26-activity app: `activity:LaunchActivity` — one of 13 shells
`assemble.py` had already reported as having "nothing to screenshot" — was folded
onto a `MainActivity` capture. Result: `verify="folded-dynamic"`,
`screenshot=dyn_001/screenshot.png`, and a `landed_focus` naming MainActivity.
A page counted as reached whose folder shows a different page (SKILL.md rule 9)
and a reach count one too high. Nothing errored; `suspect` stayed 0 because that
gate runs on captures the engine files itself, not on folds.

The sibling branch (dyn node matching an ALREADY-REACHED node) was already
correct — it merges edges only, with a comment saying the dyn node's identity
"was never checked against anything". This applies that same scepticism to the
unreached branch.

Four properties:

  1. an activity fold whose focus names a DIFFERENT activity is refused
  2. a fold whose focus agrees is still allowed (the gate cannot veto valid folds)
  3. non-activity nodes (fragment/dialog) are unaffected — they never name their
     host, so no comparison is possible and refusing would lose real folds
  4. a hybrid foreground under a native node is refused
"""

from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

import crawl_engine as ce  # noqa: E402
from utg_graph import UTG  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


class Gate(ce.GuidedCrawlEngine):
    """Only _capture_mismatch + the graph it reads. No device, no config."""

    def __init__(self, nodes, hybrid=()):
        self.utg = UTG()
        for nid, attrs in nodes.items():
            self.utg.g.add_node(nid, **attrs)
        self._hybrid_hosts = tuple(hybrid)


def _focus(pkg, cls):
    return f"mCurrentFocus=Window{{abc u0 {pkg}/{cls}}}"


PKG = "com.weiquan.xiangce"


def main() -> int:
    # label/fqn as assemble.py actually writes them: the class name, not a
    # prettified short form. Using "Main"/"Launch" here would make the gate look
    # like it rejects valid folds, when the mismatch would really be the
    # fixture's.
    g = Gate({
        "activity:LaunchActivity": {
            "kind": "activity", "label": "LaunchActivity",
            "fqn": f"{PKG}.ui.activity.LaunchActivity"},
        "activity:MainActivity": {
            "kind": "activity", "label": "MainActivity",
            "fqn": f"{PKG}.MainActivity"},
        "fragment:HomeFragment": {"kind": "fragment", "label": "HomeFragment"},
        "dialog:LoginHintDialog": {"kind": "dialog", "label": "LoginHintDialog"},
        "hybrid:UniMP": {"kind": "hybrid", "label": "UniMP"},
    }, hybrid=("io.dcloud.PandoraEntry",))

    def mismatch(node_id, focus):
        return g._capture_mismatch({"activity_info": {"current_focus": focus}},
                                   node_id)

    print("the measured bug: shell folded onto the page it forwards to")
    m = mismatch("activity:LaunchActivity",
                 _focus(PKG, f"{PKG}.MainActivity"))
    check(bool(m), "MainActivity focus contradicts activity:LaunchActivity")
    check("MainActivity" in m and "LaunchActivity" in m,
          f"reason names both the real foreground and the claim ({m!r})")

    print()
    print("a valid fold is still allowed")
    check(mismatch("activity:MainActivity",
                   _focus(PKG, f"{PKG}.MainActivity")) == "",
          "matching activity is not refused")
    check(mismatch("activity:LaunchActivity",
                   _focus(PKG, f"{PKG}.LaunchActivity")) == "",
          "shell folded onto its OWN page is allowed")

    print()
    print("non-activity nodes cannot be compared, so must not be refused")
    check(mismatch("fragment:HomeFragment",
                   _focus(PKG, f"{PKG}.MainActivity")) == "",
          "fragment node not refused (never names its host)")
    check(mismatch("dialog:LoginHintDialog",
                   _focus(PKG, f"{PKG}.MainActivity")) == "",
          "dialog node not refused")

    print()
    print("hybrid foreground under a native node")
    check(bool(mismatch("activity:MainActivity",
                        _focus(PKG, "io.dcloud.PandoraEntry"))),
          "hybrid host contradicts a native activity node")
    check(mismatch("hybrid:UniMP",
                   _focus(PKG, "io.dcloud.PandoraEntry")) == "",
          "hybrid host on a hybrid node is fine")

    print()
    print("degenerate inputs never veto")
    check(mismatch("activity:MainActivity", "") == "",
          "empty focus does not refuse (nothing proven)")
    check(mismatch("activity:MainActivity", "garbage") == "",
          "unparsable focus does not refuse")

    print()
    if FAILS:
        print(f"{len(FAILS)} FAILED")
        return 1
    print("all pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
