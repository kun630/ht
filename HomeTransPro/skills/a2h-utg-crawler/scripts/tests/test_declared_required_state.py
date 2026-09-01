#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""StaticPrior.required_state() must read a node's OWN declared preconditions.

  python tests/test_declared_required_state.py

Pure-function tests, no device/adb. Exit 0 = pass.

WHY THIS EXISTS
---------------
`required_state()` had two sources, and both infer a precondition from graph
SHAPE: (a) the node's route-key suffix (`*_DETAIL`, `#empty`) and (b) the guards
on the cheapest inbound path. Neither can see a precondition that is a property
of the PAGE rather than of a route or an edge.

A View/Fragment app has exactly that shape. Its content gate is the Android
framework's own empty-state contract — a list that registers
`AdapterView#setEmptyView(View)` is declaring "I render nothing without content"
— and that fact appears in no route key and on no edge. `assemble.py` and
`state_guard.py` write it onto the node as `required_state:["content"]`.

The field was written, survived into `utg.json`, and was then ignored by the one
function that decides phases. Measured on a 151-node View app: all 16 declared
content-gated pages (its episode lists, the audio player, the cover and
transcript panes) sat in `P0_fresh`, so the crawler screenshotted empty shells
on a fresh install and the phase plan claimed content coverage it never had.
Nothing errored — the node count looked right, which is why this needs a test
rather than a glance.

Two properties, both about the JOIN rather than about either source:
  1. a declared axis is honoured even when the graph shape implies nothing;
  2. it is UNIONED with the shape-derived axes, never substituted for them —
     otherwise a page that is both content-gated and behind a paid arm would
     lose whichever half was declared second.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from static_prior import StaticPrior  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


BUILD_GUARD = {"text": "branch:AppChannel.isGooglePlay()", "kind": "build-flavor"}


def _prior(edges, node_attrs=None):
    """StaticPrior over a small graph, built via __new__ so no utg.json is
    needed. `node_attrs` maps node id -> extra attributes, which is how a
    declared `required_state` reaches the graph in production (assemble.py
    writes it onto the node record and StaticPrior.load copies node fields
    through)."""
    import networkx as nx
    p = StaticPrior.__new__(StaticPrior)
    g = nx.MultiDiGraph()
    g.add_node("activity:HOME", kind="activity")
    for src, dst, guard in edges:
        for n in (src, dst):
            if n not in g:
                g.add_node(n, kind="fragment")
        g.add_edge(src, dst, guard=guard)
    for nid, attrs in (node_attrs or {}).items():
        g.add_node(nid, **{**g.nodes.get(nid, {}), **attrs})
    p.g = g
    p._root = "activity:HOME"
    p.click_paths = {}
    return p


def main():
    print("declared required_state is read")
    # The exact production shape: an UNGUARDED route to a page that declares its
    # own content precondition. Shape says P0; the page says otherwise, and the
    # page is right — no edge in a View app carries this fact.
    prior = _prior(
        [("activity:HOME", "fragment:EpisodeList", None)],
        {"fragment:EpisodeList": {"required_state": ["content"],
                                  "content_state_evidence": {
                                      "signal": "setEmptyView",
                                      "at": "EpisodeList.java:88"}}})
    check(prior.required_state("fragment:EpisodeList") == {"content"},
          "unguarded route + declared content -> content (not P0)")

    # A page that declares nothing is unaffected: this must not become a source
    # of phantom preconditions for every ordinary node.
    check(prior.required_state("activity:HOME") == set(),
          "node with no declared field -> unchanged")

    print()
    print("declared axes UNION with shape-derived ones")
    # Content-gated AND reachable only through a build-flavor arm. Both must
    # survive: substituting either way would silently drop half the truth, and
    # phase_planner's highest-cost-wins precedence would then schedule the page
    # into the wrong phase while looking like a successful detection.
    prior2 = _prior(
        [("activity:HOME", "fragment:ProList", BUILD_GUARD)],
        {"fragment:ProList": {"required_state": ["content"]}})
    check(prior2.required_state("fragment:ProList") == {"content", "env:build"},
          "declared content + guarded route -> both axes")

    # An orphan that also declares content keeps BOTH: the orphan axis decides
    # HOW it is reached (semantic search) and content decides what must exist
    # first, so collapsing them loses a real requirement.
    prior3 = _prior(
        [("activity:HOME", "fragment:Other", None)],
        {"fragment:Orphan": {"required_state": ["content"], "kind": "fragment"}})
    prior3.g.add_node("fragment:Orphan", kind="fragment",
                      required_state=["content"])
    check(prior3.required_state("fragment:Orphan") == {"content", "orphan"},
          "declared content + no route -> content + orphan")

    print()
    print("malformed declarations cannot crash the planner")
    # The field is written by another skill's script. A string instead of a list
    # would otherwise iterate per-character and inject one bogus axis per letter,
    # each of which phase_planner would try to classify.
    prior4 = _prior([("activity:HOME", "fragment:Weird", None)],
                    {"fragment:Weird": {"required_state": "content"}})
    got = prior4.required_state("fragment:Weird")
    check(got == set(), f"a bare string is ignored, not split (got {got!r})")
    prior5 = _prior([("activity:HOME", "fragment:Nully", None)],
                    {"fragment:Nully": {"required_state": None}})
    check(prior5.required_state("fragment:Nully") == set(), "None -> no axes")
    prior6 = _prior([("activity:HOME", "fragment:Blanks", None)],
                    {"fragment:Blanks": {"required_state": ["", None, "content"]}})
    check(prior6.required_state("fragment:Blanks") == {"content"},
          "empty/None entries dropped, real one kept")

    print()
    if FAILS:
        print(f"{len(FAILS)} FAILED")
        return 1
    print("all pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
