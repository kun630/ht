#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for StaticPrior._axis_of / .required_state().

  python tests/test_complement_arm_axis.py

Pure-function tests, no device/adb, no app-specific data. Exit 0 = pass.

Covers two coupled defects found on a real crawl (SuvineMusicX, crawl_08007):

1. `_axis_of` mapped guard kind -> axis by a plain dict lookup, so every arm of
   a device-branched conditional came back `env:device`. android-utg-static
   stamps ALL arms with kind "device-env" and marks only the `else` arm with
   `device_env.complement_of_arms` — that arm is the branch taken when no
   specific gate holds, i.e. the broadest one, and static's own path chooser
   already exempts it. Erasing the distinction bypassed 9 nodes behind a 4-arm
   layout `when` as env-locked; they were never attempted, though their real
   precondition was only a non-empty playback queue.

The `required_state` cases additionally pin the contract that made a tempting
"read the precomputed click_paths.json steps instead of re-solving" change WRONG,
so it is not reintroduced: required_state asks whether ANY route avoids a
precondition, while click_paths stores ONE demonstration route that may cross a
guarded hop. Reading the stored path over-reports preconditions, and an
over-reported env axis is a permanent bypass, not a mis-scheduling — it moved 7
pages the device had actually REACHED into BYPASS_env.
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


# --- guard fixtures: the shapes android-utg-static actually emits ----------- #
SPECIFIC_ARM = {
    "text": "branch:forCar && maxWidth > maxHeight && maxWidth > 600.dp",
    "kind": "device-env",
    "device_env": {"apis": ["BoxWithConstraints"], "thresholds_dp": [600],
                   "thresholds_known": True, "orientation_cmp": True},
}
COMPLEMENT_ARM = {
    "text": "branch:else",
    "kind": "device-env",
    "device_env": {"complement_of_arms": 3},
}
CONTENT_GUARD = {"text": "branch:queue.isNotEmpty()", "kind": "data-state"}
HARDWARE_GUARD = {"text": "branch:hasBluetooth", "kind": "hardware"}
BUILD_GUARD = {"text": "branch:AppChannel.isGooglePlay()", "kind": "build-flavor"}


def _prior(edges, nodes=()):
    """A StaticPrior over a small graph. `edges` is a list of
    (src, dst, guard) — several entries with the same (src, dst) become
    PARALLEL edges, which is the case that matters here.

    Built via __new__ so the test needs no on-disk utg.json: required_state
    touches only .g, .click_paths and ._root. click_paths is left EMPTY on
    purpose — required_state must derive axes from the graph (it answers "does
    any route avoid this precondition?", which a single stored path cannot).
    """
    import networkx as nx
    p = StaticPrior.__new__(StaticPrior)
    g = nx.MultiDiGraph()
    g.add_node("compose-route:HOME", kind="compose-route")
    for nid, kind in nodes:
        g.add_node(nid, kind=kind)
    for src, dst, guard in edges:
        for n in (src, dst):
            if n not in g:
                g.add_node(n, kind="compose-route")
        g.add_edge(src, dst, guard=guard)
    p.g = g
    p._root = "compose-route:HOME"
    p.click_paths = {}
    return p


def main():
    print("_axis_of: guard kind -> state axis")
    check(StaticPrior._axis_of(SPECIFIC_ARM) == "env:device",
          "positive device-env arm -> env:device (still locked)")
    check(StaticPrior._axis_of(COMPLEMENT_ARM) is None,
          "complement (else) arm -> no axis (NOT a device lock)")
    check(StaticPrior._axis_of(CONTENT_GUARD) == "content",
          "data-state guard -> content")
    check(StaticPrior._axis_of(HARDWARE_GUARD) == "env:hardware",
          "hardware guard -> env:hardware")
    check(StaticPrior._axis_of(None) is None, "no guard -> no axis")
    check(StaticPrior._axis_of({"kind": "device-env"}) == "env:device",
          "device-env with no device_env payload -> still env:device")
    check(StaticPrior._axis_of(
        {"kind": "device-env", "device_env": {"complement_of_arms": 0}}) == "env:device",
        "complement_of_arms=0 is not a complement arm -> env:device")

    print()
    print("required_state: the 4-arm layout `when` (the 9-node bug)")
    # Real shape: HOME -> Player (content-gated) -> pager, where the pager hop
    # has FOUR parallel device-env arms and only the last is the complement.
    prior = _prior([
        ("compose-route:HOME", "sheet-screen:Player", CONTENT_GUARD),
        ("sheet-screen:Player", "pager:PanelUI", SPECIFIC_ARM),     # car
        ("sheet-screen:Player", "pager:PanelUI", SPECIFIC_ARM),     # pad
        ("sheet-screen:Player", "pager:PanelUI", SPECIFIC_ARM),     # horizontal
        ("sheet-screen:Player", "pager:PanelUI", COMPLEMENT_ARM),   # normal/else
        ("sheet-screen:Player", "pager:CarOnly", SPECIFIC_ARM),     # no else arm
    ], nodes=[("sheet-screen:Player", "sheet-screen"),
              ("pager:PanelUI", "pager"), ("pager:CarOnly", "pager")])
    check(prior.required_state("pager:PanelUI") == {"content"},
          "pager with an else arm needs content only — not env:device")
    check(prior.required_state("pager:CarOnly") == {"content", "env:device"},
          "pager with NO else arm still needs env:device")

    print()
    print("required_state: an unguarded alternative route wins")
    # The existential the docstring names: PRO is guarded on one route and free
    # on another, so it must NOT be reported as needing env:build. This is the
    # regression that reading a single stored path introduced.
    prior2 = _prior([
        ("compose-route:HOME", "compose-route:SETTINGS", None),
        ("compose-route:SETTINGS", "compose-route:PRO", BUILD_GUARD),
        ("compose-route:HOME", "compose-route:PRO", None),
    ])
    check(prior2.required_state("compose-route:PRO") == set(),
          "guarded route + unguarded route -> P0, guard not reported")
    check(_prior([
        ("compose-route:HOME", "compose-route:ONLYPRO", BUILD_GUARD),
    ]).required_state("compose-route:ONLYPRO") == {"env:build"},
        "guarded route as the ONLY route -> env:build")

    print()
    print("required_state: #empty variant keeps its own axis")
    prior3 = _prior([
        ("compose-route:HOME", "compose-route:SONG", None),
        ("compose-route:SONG", "compose-route:SONG#empty",
         {"text": "branch:list.isEmpty()", "kind": "condition"}),
    ], nodes=[("compose-route:SONG#empty", "compose-route-variant")])
    check(prior3.required_state("compose-route:SONG#empty") == {"empty-state"},
          "#empty variant's own content guard does not add a content axis")

    print()
    print("required_state: unrouted node -> orphan")
    prior4 = _prior([("compose-route:HOME", "compose-route:A", None)])
    prior4.g.add_node("compose-route:ORPHAN", kind="compose-route")
    check("orphan" in prior4.required_state("compose-route:ORPHAN"),
          "node with no route from home -> orphan")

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
