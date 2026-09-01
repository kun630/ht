#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for StaticPrior.inbound_edges().

  python tests/test_inbound_edges.py

App-agnostic: builds a tiny synthetic MultiDiGraph by hand (no real project,
no SuvineMusicX or any other app's route/node names) and asserts inbound_edges()
returns EVERY in-edge of a node, not just the one click_paths.py would pick as
the shortest-path breadcrumb. This is the fix for a shared node (e.g. a confirm
dialog opened from many different screens) where only one of its many call
sites was ever tried by the crawler. Exit 0 = pass.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

import networkx as nx  # noqa: E402
from static_prior import StaticPrior  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def _fixture_graph() -> nx.MultiDiGraph:
    """A generic hub-and-shared-dialog shape: three unrelated pages
    (PAGE_A/PAGE_B/PAGE_C) each independently open the SAME confirm dialog
    (SHARED_DIALOG) from a different call site. Node/edge names are synthetic
    placeholders, not any real app's route names."""
    g = nx.MultiDiGraph()
    g.add_node("activity:Root", kind="activity", label="Root",
               launch_hint={"is_launcher": True, "exported": True})
    for name in ("PAGE_A", "PAGE_B", "PAGE_C"):
        g.add_node(f"compose-route:{name}", kind="compose-route", label=name)
    g.add_node("dialog:SHARED_DIALOG", kind="dialog", label="SHARED_DIALOG")
    g.add_edge("activity:Root", "compose-route:PAGE_A",
               mechanism="compose-navigate", trigger="onClick@A.kt:1",
               args={"label": "打开 A"}, status="static-only")
    g.add_edge("activity:Root", "compose-route:PAGE_B",
               mechanism="compose-navigate", trigger="onClick@B.kt:1",
               args={"label": "打开 B"}, status="static-only")
    g.add_edge("activity:Root", "compose-route:PAGE_C",
               mechanism="compose-navigate", trigger="onClick@C.kt:1",
               args={"label": "打开 C"}, status="static-only")
    for name, line in (("PAGE_A", 10), ("PAGE_B", 20), ("PAGE_C", 30)):
        g.add_edge(f"compose-route:{name}", "dialog:SHARED_DIALOG",
                   mechanism="open-overlay",
                   trigger=f"onClick@{name}.kt:{line}",
                   args={"label": f"删除（来自 {name}）"}, status="static-only")
    return g


def main():
    g = _fixture_graph()
    prior = StaticPrior(g)

    edges = prior.inbound_edges("dialog:SHARED_DIALOG")
    check(len(edges) == 3,
          f"inbound_edges returns all 3 in-edges of the shared node (got {len(edges)})")
    sources = {e["source"] for e in edges}
    check(sources == {"compose-route:PAGE_A", "compose-route:PAGE_B",
                       "compose-route:PAGE_C"},
          f"inbound_edges lists every distinct source (got {sources})")
    for e in edges:
        check(e.get("mechanism") == "open-overlay",
              f"edge from {e['source']} carries its own mechanism")
        check(bool(e.get("trigger")),
              f"edge from {e['source']} carries its own trigger (file:line)")
        check(bool(e.get("label")),
              f"edge from {e['source']} carries its own on-screen label")

    # A node with a single in-edge (the common case) still works and returns
    # exactly that one edge — no regression for the non-shared case.
    single = prior.inbound_edges("compose-route:PAGE_A")
    check(len(single) == 1 and single[0]["source"] == "activity:Root",
          "a node with one in-edge returns exactly that edge")

    # A node with NO in-edges (e.g. dead code / orphan) returns an empty list,
    # not an error.
    g.add_node("dialog:ORPHAN_DIALOG", kind="dialog", label="ORPHAN_DIALOG")
    prior2 = StaticPrior(g)
    orphan = prior2.inbound_edges("dialog:ORPHAN_DIALOG")
    check(orphan == [], "an orphan node with zero in-edges returns an empty list")

    # A node id that isn't even in the graph returns an empty list too.
    missing = prior.inbound_edges("dialog:DOES_NOT_EXIST")
    check(missing == [], "a nonexistent node id returns an empty list, not an error")

    print()
    if FAILS:
        print(f"FAILED {len(FAILS)} check(s)")
        return 1
    print("all inbound_edges checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
