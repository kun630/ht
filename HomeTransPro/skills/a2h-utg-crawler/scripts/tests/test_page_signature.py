#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for page_signature's in-collection lead tokens.

  python tests/test_page_signature.py

App-agnostic: synthetic class names and placeholder text throughout.

WHAT REGRESSED AND WHY THIS EXISTS
----------------------------------
page_signature deliberately ignores everything inside a scrollable collection:
list rows vary per visit (different songs, timestamps, live values), so hashing
them splits ONE physical page across many signatures and revisits stop being
recognised. The rule assumed page-identifying chrome always lives OUTSIDE the
collection — true for a View-based toolbar.

It is false for Compose dialogs and sheets, whose ROOT is itself commonly a
scrollable column. For those, every text node counts as "inside a collection",
so the signature saw no labels whatsoever and every such overlay hashed to the
same value. Downstream that reads as "this node landed on a page another node
already claimed", so genuinely distinct dialogs either lost their capture to a
duplicate-signature rejection or silently shared one.

Fix: feed the FIRST few in-collection text nodes into the hash. A dialog's
heading is at the top of its scrollable root; a list's volatile rows are further
down. Both intents are satisfied. Exit 0 = pass.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from crawl_engine import page_signature, _LEAD_TOKENS_IN_COLLECTION  # noqa: E402

FAILS = []
FOCUS = "mCurrentFocus=Window{abc u0 com.example.app/com.example.app.MainActivity}"


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def scrollable_page(*texts, container="androidx.compose.foundation.lazy.LazyColumn"):
    """A page whose ROOT content is a scrollable collection — the Compose
    dialog/sheet shape that regressed."""
    rows = "".join(
        f'<node class="android.view.View" resource-id="" content-desc="" text="{t}" />'
        for t in texts)
    return ('<?xml version="1.0"?><hierarchy>'
            f'<node class="android.widget.FrameLayout" resource-id="" '
            f'content-desc="" text="">'
            f'<node class="{container}" resource-id="" content-desc="" text="">'
            f'{rows}</node></node></hierarchy>')


def main() -> int:
    print("page_signature in-collection lead tokens")

    # --- the regression: two distinct dialogs must not collide ---------------
    a = page_signature(FOCUS, scrollable_page("HEADING_A", "ROW_A1", "ROW_A2"))
    b = page_signature(FOCUS, scrollable_page("HEADING_B", "ROW_B1", "ROW_B2"))
    check(a != b,
          "two different scrollable-root dialogs get DIFFERENT signatures")

    # Three, to be sure it isn't a lucky pair.
    c = page_signature(FOCUS, scrollable_page("HEADING_C"))
    check(len({a, b, c}) == 3,
          "three distinct dialogs yield three distinct signatures")

    # --- the original intent must survive: volatile rows still collapse ------
    # Same heading, different rows BEYOND the lead window => same signature, so a
    # revisit of one list page is still recognised as that page.
    tail = ["ROW_%d" % i for i in range(_LEAD_TOKENS_IN_COLLECTION, 12)]
    v1 = page_signature(FOCUS, scrollable_page(
        *(["HEAD", "L2", "L3"][:_LEAD_TOKENS_IN_COLLECTION] + tail)))
    v2 = page_signature(FOCUS, scrollable_page(
        *(["HEAD", "L2", "L3"][:_LEAD_TOKENS_IN_COLLECTION]
          + [t + "_CHANGED" for t in tail])))
    check(v1 == v2,
          "rows past the lead window still do NOT split one page's signature")

    # --- activity still participates ----------------------------------------
    other_focus = FOCUS.replace("MainActivity", "OtherActivity")
    check(page_signature(other_focus, scrollable_page("HEADING_A", "ROW_A1", "ROW_A2")) != a,
          "the same content under a different Activity is a different signature")

    # --- degenerate inputs ---------------------------------------------------
    check(page_signature(FOCUS, "").endswith("|" + page_signature(FOCUS, "").split("|")[-1]),
          "an empty view tree still yields a well-formed signature")
    check(page_signature("", scrollable_page("X")).startswith("unknown|"),
          "an unparseable focus falls back to the 'unknown' activity")
    check(page_signature(FOCUS, "<not xml") .split("|")[0] == "com.example.app/com.example.app.MainActivity",
          "malformed XML does not raise (parse failure degrades gracefully)")

    # --- determinism ---------------------------------------------------------
    x = scrollable_page("HEADING_A", "ROW_A1", "ROW_A2")
    check(page_signature(FOCUS, x) == page_signature(FOCUS, x),
          "the same input always hashes to the same signature")

    print()
    if FAILS:
        print(f"FAILED {len(FAILS)} check(s)")
        return 1
    print("all page_signature checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
