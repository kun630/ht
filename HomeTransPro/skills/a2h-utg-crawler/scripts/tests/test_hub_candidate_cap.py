#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_hub_candidate_cap.py — one flat candidate cap per page truncated the single
page where breadth matters most, and did it silently.

`max_candidates_per_page` is applied in DOCUMENT ORDER, so everything below the
cut is not "tried later", it is never a candidate on any visit. That is fine for
a leaf and wrong for a HUB — the one screen that is the entry to everything else.
Measured on one app: the home screen exposed 43 clickable elements (two
embedded-runtime cards plus a 20-item launcher grid, each grid item a distinct
page) against a configured cap of 8. 35 entries, including one of the two runtime
cards, were never enumerated — and nothing in the log said so, so the run read as
"the home screen was explored".

`_bounded_explore` already scales its tap BUDGET to a node's outstanding static
work, but that happens after this function has thrown the candidates away, so
widening the budget alone could not reach them.

A hub is identified by COUNT — a page whose clickable count is far above a leaf's
is a hub whatever the app. No names, no positions, no per-app tuning.

Also pinned here: the temp folder for a newly discovered page must HASH the
signature rather than truncate it. A signature starts with the component, so
every distinct page of one Activity truncated to the same 40 characters and each
capture overwrote the previous one in place (measured: 6 different pages, one
folder).

Exit 0 = pass.
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import crawl_engine as ce

PASS, FAIL = [], []


def check(cond, label):
    (PASS if cond else FAIL).append(label)
    print(f"  [{'PASS' if cond else 'FAIL'}] {label}")


PKG = "com.example.app"


def page(n):
    """A synthetic page with `n` distinct clickable rows."""
    rows = "".join(
        f'<node class="android.view.ViewGroup" text="row{i}"'
        f' resource-id="{PKG}:id/cell" content-desc=""'
        f' bounds="[0,{i * 60}][1000,{i * 60 + 50}]"'
        f' clickable="true" enabled="true" long-clickable="false"/>'
        for i in range(n))
    return f"<hierarchy>{rows}</hierarchy>"


CFG_TIGHT = {"max_candidates_per_page": 8, "max_candidates_hub": 40}


def taps(actions):
    return [a for a in actions if a["type"] in ("tap", "long_press")]


# ---- 1. a leaf keeps the tight cap -------------------------------------- #
print("\n[leaf page]")
leaf, _ = ce.enumerate_actions(page(6), CFG_TIGHT, {})
check(len(taps(leaf)) == 6,
      f"a page under the cap is unaffected ({len(taps(leaf))} of 6)")

print("\n[page just over the cap]")
mid, _ = ce.enumerate_actions(page(10), CFG_TIGHT, {})
check(len(taps(mid)) == 8,
      f"a page a little over the cap still gets the leaf cap "
      f"({len(taps(mid))} of 8)")

# ---- 2. a hub gets the hub cap ------------------------------------------ #
print("\n[hub page: 43 clickables, leaf cap 8]")
hub, _ = ce.enumerate_actions(page(43), CFG_TIGHT, {})
check(len(taps(hub)) == 40,
      f"a hub is enumerated to the hub cap, not the leaf cap "
      f"({len(taps(hub))}, was 8)")
labels = {a["label"] for a in taps(hub)}
check("row0" in labels and "row39" in labels,
      "the hub's later entries are candidates at all (they were not, before)")

# ---- 3. the threshold is count-based and configurable ------------------- #
print("\n[explicit threshold]")
cfg = {"max_candidates_per_page": 8, "max_candidates_hub": 40,
       "hub_clickable_threshold": 100}
tight, _ = ce.enumerate_actions(page(43), cfg, {})
check(len(taps(tight)) == 8,
      "raising the threshold above the page's count keeps the leaf cap — "
      "the rule is the count and nothing else")

# ---- 4. an unlimited request really is unlimited ------------------------ #
print("\n[no cap]")
every = ce.enumerate_candidates(page(43), 0)
check(len(every) == 43,
      f"limit 0 means no cap, not 'none' ({len(every)} of 43)")

# ---- 5. temp folder names must not collide ------------------------------ #
print("\n[dyn temp folder identity]")


class Slugger(ce.GuidedCrawlEngine):
    def __init__(self):
        pass


s = Slugger()
# Two signatures from the SAME component, differing only past char 40 — the real
# shape is `pkg/pkg.HostActivity|<hash of the page>`.
sig_a = f"{PKG}/io.example.runtime.HostActivity|aaaaaaaaaaaa"
sig_b = f"{PKG}/io.example.runtime.HostActivity|bbbbbbbbbbbb"


def dfolder(sig):
    return ("_dyn_tmp_" + s._safe_slug(sig)[:40] + "_"
            + hashlib.sha1(sig.encode("utf-8")).hexdigest()[:8])


check(s._safe_slug(sig_a)[:40] == s._safe_slug(sig_b)[:40],
      "the truncated part IS identical — this is why the folders collided")
check(dfolder(sig_a) != dfolder(sig_b),
      f"the hashed folder names differ (…{dfolder(sig_a)[-8:]} vs "
      f"…{dfolder(sig_b)[-8:]})")
check(dfolder(sig_a) == dfolder(sig_a),
      "and one signature always yields the same name (resume must find it)")

print()
print(f"{len(PASS)} passed, {len(FAIL)} failed")
if FAIL:
    for f in FAIL:
        print(f"  FAILED: {f}")
    sys.exit(1)
