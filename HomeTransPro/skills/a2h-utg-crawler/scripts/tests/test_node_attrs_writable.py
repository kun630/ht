#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UTG.node_attrs() must return a WRITABLE attribute dict, for absent nodes too.

  python tests/test_node_attrs_writable.py

Pure-function tests, no device/adb. Exit 0 = pass.

WHY THIS EXISTS
---------------
`g.nodes` is a networkx NodeView: a read-only Mapping. It answers `.get()`, so
reads look fine everywhere, but it has no `setdefault` — and two write sites in
`crawl_engine.py` used `g.nodes.setdefault(nid, {})` to stamp a node whose
existence they could not assume:

  * `enumerable:false` + `enumerable_reason`, when a hybrid/WebView page yields
    no tappable candidates
  * `explore_truncated:"renavigate_failed"`, when the engine loses its position
    and must stop exploring

Both raised `AttributeError: 'NodeView' object has no attribute 'setdefault'`.
The failure is worse than a plain crash: these two lines exist precisely to
RECORD a degraded outcome honestly, so the exception fired at the moment the
graph was about to admit a gap, and killed the run instead. Measured on a
26-activity hybrid app (uni-app/DCloud): the guided crawl died at node 7 of 50
on the WebView branch, having written 2 route folders.

Reads were never affected, which is why this needs a test rather than a glance —
`nodes.get(...)` on the same object is correct and appears all over the file.

Three properties:

  1. an EXISTING node's dict is returned by reference: mutating the result is
     visible on the graph (this is what `.update(...)` at the call site needs)
  2. an ABSENT node is created rather than raising, and the returned dict is
     likewise live — the crash path, and the one a NodeView cannot serve
  3. existing attributes are preserved, never reset by the create-if-absent
     branch — a node stamped `enumerable:false` must keep its signature/kind
"""

from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from utg_graph import UTG  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def main() -> int:
    print("existing node -> live dict")
    utg = UTG()
    utg.add_page("activity:HOME", signature="sig-home")
    d = utg.node_attrs("activity:HOME")
    d["explore_truncated"] = "renavigate_failed"
    check(utg.g.nodes["activity:HOME"].get("explore_truncated")
          == "renavigate_failed",
          "assignment through node_attrs lands on the graph")
    utg.node_attrs("activity:HOME").update(enumerable=False,
                                           enumerable_reason="no-cdp-socket")
    check(utg.g.nodes["activity:HOME"].get("enumerable") is False
          and utg.g.nodes["activity:HOME"].get("enumerable_reason")
          == "no-cdp-socket",
          ".update() through node_attrs lands on the graph")
    check(utg.g.nodes["activity:HOME"].get("signature") == "sig-home",
          "pre-existing attrs survive the writes")

    print()
    print("absent node -> created, not AttributeError")
    utg2 = UTG()
    check("hybrid:UniMP" not in utg2.g, "precondition: node absent")
    try:
        d2 = utg2.node_attrs("hybrid:UniMP")
        raised = None
    except Exception as exc:            # the original bug surfaced here
        d2, raised = None, exc
    check(raised is None,
          f"no exception for an absent node (got {raised!r})")
    check("hybrid:UniMP" in utg2.g, "absent node is added to the graph")
    if d2 is not None:
        d2.update(enumerable=False, enumerable_reason="webview-no-candidates")
        check(utg2.g.nodes["hybrid:UniMP"].get("enumerable") is False
              and utg2.g.nodes["hybrid:UniMP"].get("enumerable_reason")
              == "webview-no-candidates",
              "the created node's dict is live too")

    print()
    print("NodeView really lacks setdefault (the bug this guards)")
    utg3 = UTG()
    check(not hasattr(utg3.g.nodes, "setdefault"),
          "g.nodes has no setdefault — node_attrs is the supported route")
    check(hasattr(utg3.g.nodes, "get"),
          "g.nodes.get still works, so read sites are unaffected")

    print()
    print("repeated calls do not reset the node")
    utg4 = UTG()
    utg4.add_page("activity:SETTINGS", signature="sig-set")
    utg4.node_attrs("activity:SETTINGS")["explore_truncated"] = "renavigate_failed"
    utg4.node_attrs("activity:SETTINGS")["enumerable"] = False
    n4 = utg4.g.nodes["activity:SETTINGS"]
    check(n4.get("signature") == "sig-set"
          and n4.get("explore_truncated") == "renavigate_failed"
          and n4.get("enumerable") is False,
          "second call keeps what the first wrote")
    check(len(utg4.g.nodes) == 1, "no duplicate node minted")

    print()
    if FAILS:
        print(f"{len(FAILS)} FAILED")
        return 1
    print("all pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
