#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit test for UTG.bridge_signature() reached-only ownership.

  python tests/test_bridge_reached_only.py

Pure-graph test, no device/adb, no app-specific data. Exit 0 = pass.

A runtime page signature is CLAIMED only by a node recorded as reached there.
attach_capture stores `view_signature` on failures too (the rejection mode and
attempt folder are the useful record of a miss), so an unfiltered scan let a
FAILED attempt squat on a signature and reject the next node through
_strict_verify's duplicate-signature branch — "you landed where node X already
is" when X was never there either.

Measured on the SuvineMusicX 08007 run: 3 of 17 duplicate-signature rejects were
against squatters that were themselves unreached (mode:MULTI_CHOICE@SONG,
compose-route:FOLDER_PATH, overlay:SoundEffectDialog), and their attempt
captures show the correct page. The other 14 were owned by genuinely reached
nodes and must STAY rejected — that is the real dedup this function exists for.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

import networkx as nx  # noqa: E402
from utg_graph import UTG  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def _utg(*specs):
    """UTG over nodes given as (id, view_signature, reached)."""
    u = UTG.__new__(UTG)
    g = nx.MultiDiGraph()
    for nid, sig, reached in specs:
        g.add_node(nid, view_signature=sig, reached=reached, kind="compose-route")
    u.g = g
    return u


SIG_A = "pkg/pkg.MainActivity|aaaa1111"
SIG_B = "pkg/pkg.MainActivity|bbbb2222"


def main():
    print("a reached node owns its page")
    u = _utg(("compose-route:OWNER", SIG_A, True))
    check(u.bridge_signature(SIG_A) == "compose-route:OWNER",
          "reached node claims its signature")
    check(u.bridge_signature(SIG_B) is None, "unrelated signature is unclaimed")
    check(u.bridge_signature("") is None, "empty signature is never claimed")

    print()
    print("a FAILED attempt does not own the page (the 3-node bug)")
    u = _utg(("compose-route:FAILED", SIG_A, False))
    check(u.bridge_signature(SIG_A) is None,
          "unreached node's stored signature does NOT claim the page")

    print()
    print("mixed holders: the reached one wins")
    u = _utg(("compose-route:FAILED", SIG_A, False),
             ("compose-route:REACHED", SIG_A, True))
    check(u.bridge_signature(SIG_A) == "compose-route:REACHED",
          "reached holder is returned even when an unreached one is scanned first")

    print()
    print("several failed attempts on one page block nobody")
    u = _utg(("mode:MULTI_CHOICE@SONG", SIG_A, False),
             ("mode:MULTI_CHOICE@SEARCH", SIG_A, False),
             ("overlay:SoundEffect", SIG_A, False))
    check(u.bridge_signature(SIG_A) is None,
          "3 unreached holders -> still unclaimed, so none rejects the others")

    print()
    print("real dedup survives: two nodes cannot both own one page")
    u = _utg(("compose-route:FIRST", SIG_A, True),
             ("compose-route:SECOND", SIG_B, True))
    check(u.bridge_signature(SIG_A) == "compose-route:FIRST",
          "a reached node still owns its page against a later arrival")
    check(u.bridge_signature(SIG_B) == "compose-route:SECOND",
          "distinct pages keep distinct owners")

    print()
    print("dynamic nodes claim pages (they are minted reached)")
    u = _utg(("dyn:001", SIG_A, True))
    check(u.bridge_signature(SIG_A) == "dyn:001",
          "a dyn node still resolves, so edge discovery keeps working")

    print()
    print("missing `reached` key is not ownership")
    u = UTG.__new__(UTG)
    g = nx.MultiDiGraph()
    g.add_node("compose-route:NOFLAG", view_signature=SIG_A, kind="compose-route")
    u.g = g
    check(u.bridge_signature(SIG_A) is None,
          "node with no reached flag at all does not claim the page")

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
