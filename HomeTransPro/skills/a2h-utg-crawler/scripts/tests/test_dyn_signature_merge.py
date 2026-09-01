#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained tests: no two nodes counted as reached may claim one screen.

  python tests/test_dyn_signature_merge.py

App-agnostic: synthetic node ids and signatures only. Exit 0 = pass.

WHAT REGRESSED AND WHY THIS EXISTS
----------------------------------
Minting a `dyn:NNN` node checks `bridge_signature` first, but that only knows
static nodes that have ALREADY bound a runtime signature. When bounded
exploration opens a page BEFORE that page's own guided visit, the check finds
nothing, a dyn node is created, and the static node later binds the SAME
signature. Both then claim one physical screen.

The existing fold pass caught only half of this: it matched dyn signatures
against UNREACHED static nodes' `last_attempt_sig`. A static node that had
already been REACHED was never a fold candidate, so that collision survived to
the end of the run — measured as a detail route and a dyn node owning one screen,
with the dyn node also reported as a "page static analysis missed".

Two properties are asserted:
  * a dyn node duplicating a REACHED static node is merged, edges preserved, and
    the static node's verified capture is NOT overwritten (its identity was
    confirmed by a strict verify; the dyn node's never was);
  * `reconcile_stats` reports any residual collision, so an unproven one is
    visible in the run summary instead of only in the report tail.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from utg_graph import UTG  # noqa: E402

FAILS = []


def check(cond, msg):
    if cond:
        print(f"  ok   {msg}")
    else:
        print(f"  FAIL {msg}")
        FAILS.append(msg)


def _merge(g, dyn_id, static_id):
    """The engine's edge-merge, exercised directly on a graph.

    Mirrors CrawlEngine._merge_dyn_edges_into; kept here so the graph invariant
    is testable without constructing an engine (which needs a device + config).
    """
    for u, _v, k, ed in list(g.in_edges(dyn_id, keys=True, data=True)):
        if u != static_id:
            g.add_edge(u, static_id, key=k, **ed)
        g.remove_edge(u, dyn_id, key=k)
    for _u, v, k, ed in list(g.out_edges(dyn_id, keys=True, data=True)):
        if v != static_id:
            g.add_edge(static_id, v, key=k, **ed)
        g.remove_edge(dyn_id, v, key=k)
    g.remove_node(dyn_id)


SIG = "pkg/pkg.MainActivity|abc123"

# --- build a graph with the collision ------------------------------------
utg = UTG()
g = utg.g
g.add_node("route:LIST", kind="compose-route", reached=True,
           view_signature="pkg/pkg.MainActivity|list0", screenshot="list.png",
           verify="invariant")
g.add_node("route:DETAIL", kind="compose-route", reached=True,
           view_signature=SIG, screenshot="detail.png", verify="invariant")
g.add_node("dyn:007", kind="dynamic", reached=True, view_signature=SIG,
           screenshot="dyn.png", label="项目")
g.add_edge("route:LIST", "dyn:007", key="dyn:tap:项目", mechanism="dynamic-tap",
           status="dynamic-only")
g.add_edge("dyn:007", "route:LIST", key="dyn:tap:back", mechanism="dynamic-tap",
           status="dynamic-only")

print("collision is detected before reconciliation")
st = utg.reconcile_stats()
check(st.get("signature_collisions") == 1,
      f"one collision reported (got {st.get('signature_collisions')})")

print("merging a dyn duplicate of a REACHED node preserves edges")
_merge(g, "dyn:007", "route:DETAIL")
check("dyn:007" not in g, "duplicate dyn node removed")
check(g.has_edge("route:LIST", "route:DETAIL"),
      "the dyn node's inbound edge was re-pointed at the static node")
check(g.has_edge("route:DETAIL", "route:LIST"),
      "the dyn node's outbound edge was re-pointed at the static node")
ed = list(g["route:LIST"]["route:DETAIL"].values())[0]
check(ed.get("status") == "dynamic-only",
      f"what was OBSERVED is preserved (status={ed.get('status')!r})")

print("the verified static capture is not overwritten by the dyn one")
check(g.nodes["route:DETAIL"].get("screenshot") == "detail.png",
      "static node keeps its strict-verified screenshot")
check(g.nodes["route:DETAIL"].get("verify") == "invariant",
      "static node keeps its verification provenance")

print("no collision remains after reconciliation")
st2 = utg.reconcile_stats()
check(st2.get("signature_collisions") == 0,
      f"collisions cleared (got {st2.get('signature_collisions')})")
check(st2["dynamic_nodes"] < st["dynamic_nodes"],
      "dyn-node count is monotonically non-increasing across the pass")

print("a genuinely new dynamic page is NOT merged away")
g.add_node("dyn:008", kind="dynamic", reached=True,
           view_signature="pkg/pkg.Other|zzz999", screenshot="new.png")
st3 = utg.reconcile_stats()
check("dyn:008" in g and st3.get("signature_collisions") == 0,
      "an unmatched dyn node survives and reports no collision")

print()
if FAILS:
    print(f"FAILED ({len(FAILS)}):")
    for f in FAILS:
        print("  -", f)
    sys.exit(1)
print("all dyn-signature merge tests passed")
