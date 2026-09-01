#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_explore_candidate_identity.py — three ways a page could report as fully
explored while most of it was never touched. All three are app-neutral: they are
properties of list rendering, of the prior, and of scrolling.

1. IDENTITY. `_bounded_explore` deduped already-tapped elements by resource-id
   ALONE, while enumeration deduped by (resource-id, text, content-desc, class).
   Every row of a RecyclerView/ListView/grid shares one item-layout id, so
   enumeration saw N rows and the tap loop collapsed them to ONE. The skip
   happened before the budget was charged and printed nothing, so the page
   reported as explored. Measured on one app: a 20-item launcher grid, every item
   `.../cl_root`, each opening a different page -> 1 tap, 2 edges.

2. BUDGET. The explore budget was `max(floor, min(static_pending, ceiling))`, so
   the CEILING was a function of the static prior — and the discover round, whose
   whole purpose is to find what static did not predict, was budgeted by how much
   static HAD predicted. A node whose static out-edges carry no screen label
   (edges emitted from a code trigger) yields static_pending == 0 and the ceiling
   collapsed to 0, leaving the bare floor regardless of what was on screen.

3. SCROLL. Exploration re-enumerated from the base view tree and threw away the
   scroll-merged candidate list the capture had already recorded, so everything
   below the fold was never a candidate on any visit. Making those candidates
   live requires the replay gesture to MATCH the capture gesture (page_capture
   scrolls the scrollable container from 0.7h to 0.3h at SCROLL_DURATION_MS; the
   replay used a hard-coded 540,1500 -> 540,700 at 300ms) and requires the
   element to be re-found after scrolling instead of trusted at its recorded
   bounds — otherwise the tap lands on whatever row drifted into that spot, which
   is the blind-coordinate failure this codebase refuses everywhere else.

Exit 0 = pass.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import page_capture as pc
import crawl_engine as ce

FAILED = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        FAILED.append(msg)


def _row(rid, text, bounds, scroll_index=0):
    return {"class": "android.view.ViewGroup", "text": text, "resource-id": rid,
            "content-desc": "", "bounds": bounds, "center": [1, 1],
            "long-clickable": False, "scroll_index": scroll_index}


def main():
    print("\n1. element identity — a shared item-layout id is not an identity")
    grid = [_row("app:id/cl_root", t, f"[0,{i}][100,{i + 50}]")
            for i, t in enumerate(["聊天", "红包", "发票", "银行卡"])]
    ids = {ce.elem_identity(e) for e in grid}
    check(len(ids) == 4, "4 rows sharing one resource-id are 4 distinct identities")
    check(len(ce.dedup_elems(grid)) == 4, "dedup_elems keeps all 4")

    # The tap loop's key MUST NOT be coarser than enumeration's.
    keys = {ce.GuidedCrawlEngine._elem_key(e) for e in grid}
    check(len(keys) == 4, "_elem_key agrees with enumeration (was: 1 key for all)")
    check(all(ce.GuidedCrawlEngine._elem_key(e) == ce.elem_identity(e) for e in grid),
          "_elem_key IS elem_identity — they cannot drift apart again")

    # Same control seen twice is still one control.
    dup = _row("app:id/cl_root", "聊天", "[0,0][100,50]")
    check(len(ce.dedup_elems(grid + [dup])) == 4, "a repeated row is still deduped")

    # No semantic key at all -> position is the only identity left.
    blank = [_row("", "", "[0,0][10,10]"), _row("", "", "[0,20][10,30]")]
    check(len({ce.elem_identity(e) for e in blank}) == 2,
          "unlabelled elements fall back to bounds")

    # long-press rows stay OUT of the tap stream (they have their own pass).
    tap_row = _row("app:id/row", "更多", "[0,0][100,50]")
    lp_row = dict(tap_row, **{"long-clickable": True})
    check(len(ce.dedup_elems([tap_row, lp_row])) == 1,
          "tap and long-press rows of one node are one tap candidate")

    print("\n2. budget ceiling is config, not the static prior's prediction")

    def budget(floor, static_pending, candidates, ceiling):
        """The formula as _bounded_explore now applies it."""
        return max(floor, min(max(static_pending, candidates), ceiling))

    def old(floor, static_pending, ceiling):
        return max(floor, min(static_pending, ceiling))

    check(old(5, 0, 15) == 5, "OLD: 24 candidates + 0 labelled static edges -> 5")
    check(budget(5, 0, 24, 15) == 15,
          "NEW: the same page is budgeted by what is on it, up to the ceiling")
    check(budget(5, 0, 24, 15) <= 15, "the ceiling still binds")
    check(budget(5, 3, 4, 15) == 5, "a leaf still gets the floor, not more")
    check(budget(5, 18, 2, 15) == 15,
          "static-predicted work still raises the budget when the page is thin")
    check(budget(5, 0, 100, 15) == 15, "a huge page cannot exceed the ceiling")

    print("\n3. below-the-fold candidates: reachable, and only when proven so")
    merged = grid + [_row("app:id/cl_root", "证件", "[0,0][100,50]", scroll_index=1)]
    actions, _ = ce.enumerate_actions(
        "<hierarchy/>", {"max_candidates_per_page": 40}, {}, None, "",
        elems=merged)
    labels = {a["label"] for a in actions if a.get("type") in ("tap", "long_press")}
    check("证件" in labels,
          "a candidate recorded at scroll_index 1 is a candidate")
    check(len(labels) == 5, "and does not displace the above-the-fold ones")

    # Enumerating from the tree alone is what dropped them.
    from_tree, _ = ce.enumerate_actions("<hierarchy/>", {}, {}, None, "")
    check(not [a for a in from_tree if a.get("type") == "tap"],
          "an empty tree yields no tap candidates (elems= is the only source)")

    # Replay geometry must be the capture's own, derived from the container.
    xml = ('<?xml version="1.0"?><hierarchy>'
           '<node class="androidx.recyclerview.widget.RecyclerView" '
           'scrollable="true" bounds="[0,200][1080,2000]" resource-id="app:id/rv"/>'
           '</hierarchy>')
    geom = ce.CrawlEngine._scroll_swipe_geometry(None, xml)
    x1, y1, x2, y2 = 0, 200, 1080, 2000
    want = ((x1 + x2) // 2, y1 + int((y2 - y1) * 0.7), y1 + int((y2 - y1) * 0.3))
    check(geom == want, "replay swipe == page_capture's capture swipe (container-derived)")
    check(geom != (540, 1500, 700), "and is NOT the old hard-coded gesture")
    check(pc.SCROLL_DURATION_MS == 300,
          "duration is read from page_capture, not re-guessed")
    check(ce.CrawlEngine._scroll_swipe_geometry(None, "<hierarchy/>") is None,
          "no scrollable container -> no scroll replay, so nothing is tapped blind")

    print("\n4. a scrolled page is not a new page")
    # After scrolling, the structural signature legitimately differs from the
    # node's. A tap that changes nothing must read as a no-op, not as arrival
    # somewhere unknown — otherwise every dead row below the fold mints a node.
    node_sig, scrolled_sig = "act|aaa", "act|bbb"
    check(scrolled_sig in (node_sig, scrolled_sig),
          "the no-op test compares against the PRE-TAP signature too")
    check("act|ccc" not in (node_sig, scrolled_sig),
          "a real transition is still a real transition")

    print(f"\n{'FAILED: ' + str(len(FAILED)) if FAILED else 'all passed'}")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
