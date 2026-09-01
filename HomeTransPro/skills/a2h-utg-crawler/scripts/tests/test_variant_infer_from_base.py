#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for crawl_engine.variant_can_infer_from_base().

  python tests/test_variant_infer_from_base.py

Pure-function test, no device/adb, no app-specific data. Covers the B5 fix:
a `#empty`/`#populated` data-state variant node can be confirmed from its
already-visited base route whenever the base is reached AND the device's
CURRENT live content state matches what the variant represents — regardless
of what data_state happened to be recorded when the base was originally
captured. Exit 0 = pass.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from crawl_engine import variant_can_infer_from_base  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def main():
    # Base reached, device currently populated -> #populated variant confirms.
    check(variant_can_infer_from_base("populated", base_reached=True, live_populated=True) is True,
          "base reached + device populated -> #populated variant confirms")

    # Base reached, device currently empty -> #empty variant confirms.
    check(variant_can_infer_from_base("empty", base_reached=True, live_populated=False) is True,
          "base reached + device empty -> #empty variant confirms")

    # Mismatch: device is populated but we're asking about the #empty variant.
    check(variant_can_infer_from_base("empty", base_reached=True, live_populated=True) is False,
          "base reached but device populated -> #empty variant does NOT confirm")

    # Mismatch: device is empty but we're asking about the #populated variant.
    check(variant_can_infer_from_base("populated", base_reached=True, live_populated=False) is False,
          "base reached but device empty -> #populated variant does NOT confirm")

    # Base not reached at all -> neither variant can be inferred, regardless
    # of live state.
    check(variant_can_infer_from_base("populated", base_reached=False, live_populated=True) is False,
          "base NOT reached -> #populated variant does NOT confirm even if device populated")
    check(variant_can_infer_from_base("empty", base_reached=False, live_populated=False) is False,
          "base NOT reached -> #empty variant does NOT confirm even if device empty")

    # The key regression this fixes: it must NOT matter what data_state the
    # base happened to be captured in originally — only the CURRENT live
    # state matters. This function takes no such historical parameter at all,
    # which is itself the fix; assert the signature only needs base_reached +
    # live_populated, nothing else.
    import inspect
    sig = inspect.signature(variant_can_infer_from_base)
    params = set(sig.parameters)
    check(params == {"variant", "base_reached", "live_populated"},
          f"function depends only on variant/base_reached/live_populated, "
          f"not on the base's historical captured data_state (got {params})")

    print()
    if FAILS:
        print(f"FAILED {len(FAILS)} check(s)")
        return 1
    print("all variant_can_infer_from_base checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
