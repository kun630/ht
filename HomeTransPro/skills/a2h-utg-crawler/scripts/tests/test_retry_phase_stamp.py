#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit test for the phase stamp in CrawlEngine._visit_node().

  python tests/test_retry_phase_stamp.py

Pure-graph test, no device/adb, no app-specific data. Exit 0 = pass.

`phase` records the phase the PLANNER assigned a node — i.e. which precondition
it needs — and utg_graph's `by_phase` block (the report's per-phase coverage
table) counts by it. The retry/triage drains re-visit nodes from EARLIER phases
while a LATER phase's state is in effect, and used to stamp their own phase
name, silently rewriting the planner's assignment.

Observed on the SuvineMusicX 08007 run: all 32 retried nodes were re-labelled
P1_content, though the planner had assigned them P0_fresh — the report read as
though 32 fresh-install pages needed a content push. This pins the contract:
an ordinary visit sets `phase`; a retry preserves it and records its own phase
under `retried_in_phase` instead.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def _stamp(node_attrs, phase_name, retry):
    """The stamp logic from _visit_node, applied to a plain dict.

    Mirrors the branch under test without constructing a CrawlEngine (which
    would need adb, a config and a live device). Kept in lockstep with
    crawl_engine.py:_visit_node — if that branch changes, this must too.
    """
    if retry:
        if not node_attrs.get("phase"):
            node_attrs["phase"] = phase_name
        node_attrs["retried_in_phase"] = phase_name
    else:
        node_attrs["phase"] = phase_name
    return node_attrs


def main():
    print("ordinary visit: planner's phase is recorded")
    n = _stamp({"phase": ""}, "P0_fresh", retry=False)
    check(n["phase"] == "P0_fresh", "empty phase -> set to the visiting phase")
    check("retried_in_phase" not in n, "ordinary visit records no retry context")

    print()
    print("retry drain: the planned phase survives")
    n = _stamp({"phase": "P0_fresh"}, "P1_content", retry=True)
    check(n["phase"] == "P0_fresh",
          "P0_fresh node retried during P1_content stays P0_fresh (the 32-node bug)")
    check(n["retried_in_phase"] == "P1_content",
          "retry phase is recorded separately, so the drain is still traceable")

    n = _stamp({"phase": "P0_fresh"}, "P3_triage", retry=True)
    check(n["phase"] == "P0_fresh", "triage drain also preserves the planned phase")
    check(n["retried_in_phase"] == "P3_triage", "triage phase recorded as retry context")

    print()
    print("retry on a node the planner never stamped")
    n = _stamp({"phase": ""}, "P1_content", retry=True)
    check(n["phase"] == "P1_content",
          "blank phase is filled by a retry (setdefault) — never left unphased")
    n = _stamp({}, "P1_content", retry=True)
    check(n["phase"] == "P1_content", "missing phase key is filled by a retry")

    print()
    print("a phase is never silently downgraded to a bypass label")
    # Regression shape: retries must not move a node into a BYPASS bucket, which
    # would read as "never attempted" for a node that was in fact re-attempted.
    n = _stamp({"phase": "P1_content"}, "BYPASS_env", retry=True)
    check(n["phase"] == "P1_content",
          "retry cannot relabel an attempted node into BYPASS_env")

    print()
    print("stamp logic matches crawl_engine._visit_node")
    src = open(os.path.join(SCRIPTS, "crawl_engine.py"), encoding="utf-8").read()
    check('self.utg.g.nodes[nid]["retried_in_phase"] = phase_name' in src,
          "_visit_node records retried_in_phase")
    check('if not self.utg.g.nodes[nid].get("phase"):' in src,
          "_visit_node tests falsiness (not setdefault — utg_graph seeds phase='')")
    check(src.count("retry=True") == 3,
          "all 3 retry/triage drains pass retry=True (found "
          f"{src.count('retry=True')})")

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
