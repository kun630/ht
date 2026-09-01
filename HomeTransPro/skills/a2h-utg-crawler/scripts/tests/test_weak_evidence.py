#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for _check_invariant's STRONG/WEAK evidence tiers.

  python tests/test_weak_evidence.py

App-agnostic: every token below is a synthetic placeholder ("TOKEN_TITLE",
"TOKEN_TAP"), not any real app's wording.

WHAT REGRESSED AND WHY THIS EXISTS
----------------------------------
`expected.hint_any` holds INBOUND TRIGGER labels — the text a user taps to get
to a page. That text renders on the page you come FROM, so it also matches when
navigation never left, or landed on a sibling showing the same row label. The
old code returned "match" for a present hint, at the same confidence tier as a
real on-page title, and the caller recorded a reach on it.

The damage is silent and concentrated on exactly the nodes least able to defend
themselves: `hint_any` is populated when a page has NO title of its own (its
title bar is empty, or its only identifying string is a format template that
was filtered out), so there is no strong token to contradict the false match.
A title-less route whose static `expected` held nothing but two inbound tap
labels was confirmed against a completely unrelated screen that happened to
show one of those labels.

So a present hint must be "weak": it can corroborate, never confirm alone.
Exit 0 = pass.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from crawl_engine import _check_invariant  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def xml_with(*texts):
    """A minimal view tree containing the given text values."""
    nodes = "".join(f'<node text="{t}" class="android.view.View" />' for t in texts)
    return f'<?xml version="1.0"?><hierarchy>{nodes}</hierarchy>'


def main() -> int:
    print("_check_invariant evidence tiers")

    # --- the core regression: a hint alone must NOT confirm ------------------
    hint_only = {"hint_any": ["TOKEN_TAP"]}
    verdict = _check_invariant(hint_only, xml_with("TOKEN_TAP", "TOKEN_OTHER"))
    check(verdict == "weak",
          "a present hint_any token with NO title_any yields 'weak', not 'match'")
    check(verdict != "match",
          "a hint alone can never reach the confirming 'match' tier")

    # An absent hint stays inconclusive — it must NOT become a wrong-page veto,
    # or every correct arrival on an icon-only page would be rejected.
    check(_check_invariant(hint_only, xml_with("TOKEN_UNRELATED")) == "unknown",
          "an absent hint_any token stays 'unknown' (never a mismatch veto)")

    # --- strong tokens keep their decisive behaviour, both directions --------
    strong = {"title_any": ["TOKEN_TITLE"]}
    check(_check_invariant(strong, xml_with("TOKEN_TITLE")) == "match",
          "a present title_any token still confirms with 'match'")
    check(_check_invariant(strong, xml_with("TOKEN_UNRELATED")) == "mismatch",
          "title_any present but none matching is still a decisive 'mismatch'")

    # must_contain_any is the same strong tier as title_any.
    check(_check_invariant({"must_contain_any": ["TOKEN_TITLE"]},
                           xml_with("TOKEN_TITLE")) == "match",
          "must_contain_any is treated as a STRONG token")

    # --- must_not_contain still vetoes first, ahead of any positive ----------
    both = {"title_any": ["TOKEN_TITLE"], "must_not_contain": ["TOKEN_BANNED"]}
    check(_check_invariant(both, xml_with("TOKEN_TITLE", "TOKEN_BANNED")) == "mismatch",
          "a must_not_contain hit vetoes even when a title_any token is present")

    # --- when BOTH tiers exist, the strong tier decides ---------------------
    # A node can carry its own title AND inbound tap labels. The strong token
    # governs: a hint must not rescue a page whose real title is absent, which
    # is precisely the look-alike-page case.
    mixed = {"title_any": ["TOKEN_TITLE"], "hint_any": ["TOKEN_TAP"]}
    check(_check_invariant(mixed, xml_with("TOKEN_TAP")) == "mismatch",
          "with title_any present-but-unmatched, a matching hint does NOT rescue it")
    check(_check_invariant(mixed, xml_with("TOKEN_TITLE")) == "match",
          "with both tiers defined, a title match confirms regardless of hints")

    # --- degenerate inputs --------------------------------------------------
    check(_check_invariant({}, xml_with("TOKEN_TITLE")) == "unknown",
          "an empty expected block yields 'unknown'")
    check(_check_invariant(strong, "") == "unknown",
          "an empty view tree yields 'unknown' (no evidence either way)")
    check(_check_invariant({"hint_any": ["", None]}, xml_with("TOKEN_TAP")) == "unknown",
          "blank/None hint tokens are discarded, not matched")

    print()
    if FAILS:
        print(f"FAILED {len(FAILS)} check(s)")
        return 1
    print("all evidence-tier checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
