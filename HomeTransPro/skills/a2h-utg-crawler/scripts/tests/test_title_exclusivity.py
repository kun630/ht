#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for the strong-token exclusivity check
(_title_token_owners / _ambiguous_title_match).

  python tests/test_title_exclusivity.py

App-agnostic: synthetic node ids and placeholder tokens throughout.

WHAT REGRESSED AND WHY THIS EXISTS
----------------------------------
A node's identity was confirmed by testing whether its `expected.title_any`
token appears ANYWHERE in the captured view tree. That test is not a test of
identity: a hub screen displays the titles of the pages it links to (a settings
list shows one row per sub-page), so a sub-page's token matches while the screen
on display is the hub. Two different nodes then confirm against the same capture
and end up sharing one screenshot and one view_signature.

The fix keys on DOCUMENT ORDER rather than presence: a page's own title renders
in its header, ahead of its body, so whichever node's token appears FIRST owns
the screen. A node whose token appears only later matched a row, not a heading.
This preserves hub screens (their own title leads) while rejecting the sub-page
nodes that merely appear in their body. Exit 0 = pass.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

import networkx as nx  # noqa: E402
import crawl_engine  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


class _FakeUTG:
    def __init__(self, g):
        self.g = g


class _Probe:
    """Minimal object exposing just the two methods under test, bound from the
    real class so the tested code path is the production one."""
    _title_token_owners = crawl_engine.GuidedCrawlEngine._title_token_owners
    _ambiguous_title_match = crawl_engine.GuidedCrawlEngine._ambiguous_title_match

    def __init__(self, g):
        self.utg = _FakeUTG(g)


def build():
    g = nx.MultiDiGraph()
    # A hub screen that lists the titles of two detail pages as rows.
    g.add_node("route:HUB", kind="compose-route",
               expected={"title_any": ["TOKEN_HUB"]})
    g.add_node("route:DETAIL_A", kind="compose-route",
               expected={"title_any": ["TOKEN_A"]})
    g.add_node("route:DETAIL_B", kind="compose-route",
               expected={"title_any": ["TOKEN_B"]})
    # A route with a data-state variant: same physical page, shared token.
    g.add_node("route:LIST", kind="compose-route",
               expected={"title_any": ["TOKEN_LIST"]})
    g.add_node("route:LIST#populated", kind="compose-route-variant",
               variant="populated", variant_of="route:LIST",
               expected={"title_any": ["TOKEN_LIST"]})
    # A node with no strong tokens at all (hint-only).
    g.add_node("route:NAKED", kind="compose-route",
               expected={"hint_any": ["TOKEN_TAP"]})
    return g


def xml_of(*texts):
    nodes = "".join(f'<node text="{t}" class="android.view.View" />' for t in texts)
    return f'<?xml version="1.0"?><hierarchy>{nodes}</hierarchy>'


def main() -> int:
    print("strong-token exclusivity")
    p = _Probe(build())

    idx = p._title_token_owners()
    check(idx.get("TOKEN_A") == {"route:DETAIL_A"},
          "reverse index maps a token to its owning node")
    check(idx.get("TOKEN_LIST") == {"route:LIST", "route:LIST#populated"},
          "a base route and its data-state variant both own their shared token")
    check("TOKEN_TAP" not in idx,
          "weak hint_any tokens do NOT enter the strong-token index")

    # The hub screen: its own title leads, detail titles follow as rows.
    hub_xml = xml_of("TOKEN_HUB", "TOKEN_A", "TOKEN_B")
    check(not p._ambiguous_title_match("route:HUB", hub_xml),
          "the hub confirms on its own screen even though rival tokens are present")
    check(p._ambiguous_title_match("route:DETAIL_A", hub_xml),
          "a detail node is REJECTED on the hub screen (its token is only a row)")
    check(p._ambiguous_title_match("route:DETAIL_B", hub_xml),
          "every detail node listed on the hub is rejected, not just the first")

    # The detail page itself: its own token leads, hub token absent.
    detail_xml = xml_of("TOKEN_A", "TOKEN_UNRELATED")
    check(not p._ambiguous_title_match("route:DETAIL_A", detail_xml),
          "the detail node confirms on its OWN screen")

    # A back-navigation header can leave the parent's token on screen but later
    # than the current page's own heading — still unambiguous.
    check(not p._ambiguous_title_match("route:DETAIL_A", xml_of("TOKEN_A", "TOKEN_HUB")),
          "a rival token appearing AFTER our own title does not make it ambiguous")

    # Variants are family, not rivals: neither should reject the other.
    list_xml = xml_of("TOKEN_LIST", "TOKEN_ITEM")
    check(not p._ambiguous_title_match("route:LIST", list_xml),
          "a base route is not made ambiguous by its own variant sharing the token")
    check(not p._ambiguous_title_match("route:LIST#populated", list_xml),
          "a data-state variant is not made ambiguous by its base route")

    # Degenerate cases must not fire.
    check(not p._ambiguous_title_match("route:NAKED", hub_xml),
          "a node with no strong token of its own is never flagged ambiguous")
    check(not p._ambiguous_title_match("route:DETAIL_A", xml_of("TOKEN_NOTHING")),
          "when our own token is absent entirely, the check defers (mismatch "
          "handles that case, not ambiguity)")

    print()
    if FAILS:
        print(f"FAILED {len(FAILS)} check(s)")
        return 1
    print("all exclusivity checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
