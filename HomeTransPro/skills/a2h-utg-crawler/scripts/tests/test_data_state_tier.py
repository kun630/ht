#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for the data-state verification tier and the
content-probe cache invalidation.

  python tests/test_data_state_tier.py

Pure-function tests, no device/adb, no app-specific data. Exit 0 = pass.

A `#empty`/`#populated` data-state variant is the SAME physical page as its base
route, rendered in a different data state. So it has no title of its own — its
static `expected` holds nothing but inbound tap labels (`hint_any`), which
_check_invariant treats as weak by design. Two independent defects made all 7
`#empty` variants on the SuvineMusicX 08007 run unreachable even though their
captures were correct:

  1. `_device_has_content` memoises only its True result — sound while content is
     append-only, stale the moment the empty-state phase wipes content with
     `pm clear`. The stale True told variant_can_infer_from_base the device was
     populated, so no `#empty` variant could be inferred from its base.
  2. The fallback navigate+verify path could not confirm either: the data-state
     comparison lived INSIDE _strict_verify's duplicate-signature branch, which
     only runs when another node already owns the page. After a wipe the base's
     signature differs from the variant's, so dedup never fires and the check was
     never consulted — every variant fell through to `hint-only`.

These tests pin the structural marker, the promoted tier's discrimination, and
the cache-invalidation contract.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from crawl_engine import data_state_marker, variant_can_infer_from_base  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def _tree(inner=""):
    return f'<?xml version="1.0"?><hierarchy rotation="0">{inner}</hierarchy>'


LIST_WITH_ITEMS = _tree(
    '<node class="androidx.recyclerview.widget.RecyclerView">'
    '<node class="android.widget.TextView" text="Song A"/>'
    '<node class="android.widget.TextView" text="Song B"/>'
    '</node>')
LIST_EMPTY = _tree(
    '<node class="androidx.recyclerview.widget.RecyclerView"/>'
    '<node class="android.widget.Button" text="Scan"/>')


def _verify_tier(node, base, xml):
    """The promoted data-state branch from _strict_verify, as a pure decision.

    Mirrors the branch under test without a live CrawlEngine. Kept in lockstep
    with crawl_engine.py:_strict_verify — if that branch changes, this must too.
    """
    variant = node.get("variant", "")
    if variant not in ("empty", "populated"):
        return None
    if base and base.get("reached") and data_state_marker(xml) == variant:
        return f"data-state:{variant}"
    return None


def main():
    print("data_state_marker: structural, no app strings")
    check(data_state_marker(LIST_WITH_ITEMS) == "populated",
          "collection with children -> populated")
    check(data_state_marker(LIST_EMPTY) == "empty",
          "collection with no children -> empty")
    check(data_state_marker("") == "empty", "empty tree -> empty")
    check(data_state_marker("<not xml") == "empty", "unparseable tree -> empty")

    print()
    print("the promoted tier confirms an #empty variant with NO signature collision")
    empty_node = {"variant": "empty", "variant_of": "compose-route:SONG"}
    reached_base = {"reached": True}
    check(_verify_tier(empty_node, reached_base, LIST_EMPTY) == "data-state:empty",
          "empty variant + reached base + empty page -> confirms (the 7-node bug)")

    print()
    print("the tier still DISCRIMINATES")
    check(_verify_tier({"variant": "populated", "variant_of": "compose-route:SONG"},
                       reached_base, LIST_EMPTY) is None,
          "populated variant on an empty page -> does NOT confirm")
    check(_verify_tier(empty_node, reached_base, LIST_WITH_ITEMS) is None,
          "empty variant on a populated page -> does NOT confirm")
    check(_verify_tier(empty_node, {"reached": False}, LIST_EMPTY) is None,
          "base route not reached -> does NOT confirm (page family unproven)")
    check(_verify_tier(empty_node, None, LIST_EMPTY) is None,
          "no base route at all -> does NOT confirm")
    check(_verify_tier({"variant": ""}, reached_base, LIST_EMPTY) is None,
          "non-variant node is untouched by this tier")

    print()
    print("variant_can_infer_from_base needs a LIVE content answer")
    check(variant_can_infer_from_base("empty", base_reached=True,
                                      live_populated=False) is True,
          "empty variant infers when the device is really empty")
    check(variant_can_infer_from_base("empty", base_reached=True,
                                      live_populated=True) is False,
          "a stale live_populated=True blocks it — what the cache bug caused")

    print()
    print("engine wires cache invalidation to content REMOVAL")
    eng = open(os.path.join(SCRIPTS, "crawl_engine.py"), encoding="utf-8").read()
    res = open(os.path.join(SCRIPTS, "state_resolver.py"), encoding="utf-8").read()
    check("def _invalidate_content_cache" in eng,
          "engine exposes _invalidate_content_cache")
    check("self._content_verified = False" in eng,
          "invalidation actually clears the memo")
    check("content_changed_fn=self._invalidate_content_cache" in eng,
          "engine passes the hook to StateResolver")
    check("content_changed_fn" in res and "self._content_changed" in res,
          "resolver accepts and stores the hook")
    check(res.count("self._content_changed()") == 2,
          "both empty-state tiers (in-app clear + pm clear) fire it "
          f"(found {res.count('self._content_changed()')})")
    # The promoted tier must sit OUTSIDE the duplicate-signature branch, which is
    # the whole point of the fix.
    dedup_at = eng.find('return False, "duplicate-signature"')
    tier_at = eng.find('node_variant = self.utg.g.nodes.get(node_id, {}).get("variant", "")',
                       dedup_at)
    check(tier_at > dedup_at > 0,
          "data-state tier is reached after the dedup branch, not nested inside it")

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
