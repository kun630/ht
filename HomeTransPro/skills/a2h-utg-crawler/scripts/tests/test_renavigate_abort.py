#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_renavigate_abort.py — `_renavigate` has always returned whether it got back
to the page, and every call site in `_bounded_explore` discarded that answer.

What that costs. A tap can land somewhere BACK cannot undo: a hybrid runtime in
its own task, an OEM surface, a flow that re-enters elsewhere. The loop then kept
going — tapping the recorded coordinates of a page that is no longer on screen,
and attributing whatever appeared to the label it MEANT to tap. So the output is
not a missing page; it is a capture that looks resolved and is not. Measured on
one app: 6 consecutive dynamic pages recorded under the labels of native controls
that were never touched (a flight-booking list filed as "create album", a moments
composer as "report").

The rule already existed one level up — the verify round refuses to mint a node
from a tap that did not land on its predicted target. This extends the same
standard to POSITION: with the page unconfirmed, emit nothing.

The invariant: **every tap is made from a CONFIRMED position**. A visit starts
on the page (confirmed by the caller), so the first tap and whatever it finds are
real and are kept — what the guard removes is everything after a renavigation
that did not get back. So the count of pages recorded can never exceed
1 + (successful renavigations), and that is what is asserted here rather than a
blanket "nothing is minted", which would delete good evidence.

Pinned below:
  1. a lost position ends the round — no further taps;
  2. NO tap is ever issued from an unconfirmed screen;
  3. pages found from a confirmed position are kept (the guard is not a veto on
     the whole visit);
  4. the truncation is RECORDED on the node, so a short exploration is
     distinguishable from a page that genuinely had nothing left;
  5. the long-press round does not fire from an unconfirmed screen;
  6. with renavigation working, every candidate is still tried (no regression).

No device: the Adb surface and the graph are fakes.
Exit 0 = pass.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import crawl_engine as ce

PASS, FAIL = [], []


def check(cond, label):
    (PASS if cond else FAIL).append(label)
    print(f"  [{'PASS' if cond else 'FAIL'}] {label}")


PKG = "com.example.app"
HOME_FOCUS = f"mCurrentFocus=Window{{a1 u0 {PKG}/{PKG}.MainActivity}}"
AWAY_FOCUS = f"mCurrentFocus=Window{{b2 u0 {PKG}/other.HostActivity}}"

# Five distinct clickable rows: enough that "stopped early" is measurable.
ROWS = "".join(
    f'<node class="android.view.ViewGroup" text="row{i}" resource-id="{PKG}:id/r{i}"'
    f' content-desc="" bounds="[0,{i * 100}][1000,{i * 100 + 90}]"'
    f' clickable="true" enabled="true" long-clickable="false"/>'
    for i in range(5))
HOME_XML = f"<hierarchy>{ROWS}</hierarchy>"
AWAY_XML = ('<hierarchy><node class="android.widget.FrameLayout" text=""'
            ' bounds="[0,0][1000,2000]" clickable="false" enabled="true"/>'
            '</hierarchy>')


class FakeAdb:
    def __init__(self):
        self.taps = 0
        self.long_presses = 0
        self.away = False

    def current_focus(self):
        return AWAY_FOCUS if self.away else HOME_FOCUS

    def focus_package(self, focus):
        return ce.Adb.focus_package(ce.Adb.__new__(ce.Adb), focus)

    def dump_xml(self, allow_cache=True):
        return AWAY_XML if self.away else HOME_XML

    def input_active(self):
        return False

    def tap(self, x, y):
        self.taps += 1

    def long_press(self, x, y, ms=800):
        self.long_presses += 1

    def back(self):
        pass

    def wait_idle(self):
        pass

    def shell(self, *a, **k):
        return ""

    def raw(self, *a, **k):
        return ""


class FakeUTG:
    def __init__(self):
        self.g = type("G", (), {"nodes": {"activity:Home": {}}})()
        self.minted = []
        self.dyn_edges = []
        self.confirmed = []

    def bridge_signature(self, sig):
        return None

    def confirm_edge(self, a, b, label):
        self.confirmed.append((a, b, label))
        return True

    def add_dynamic_edge(self, a, b, **kw):
        self.dyn_edges.append((a, b, kw.get("label")))

    def add_dynamic_node(self, sig, **kw):
        did = f"dyn_{len(self.minted) + 1:03d}"
        self.minted.append((did, kw.get("title")))
        self.g.nodes[did] = {}
        return did

    def ensure_sentinel(self, nid):
        self.g.nodes.setdefault(nid, {})

    def node_attrs(self, nid):
        # Mirrors UTG.node_attrs: create-if-absent, return the live dict.
        # The real graph's `g.nodes` is a read-only NodeView with no
        # `setdefault`; this stub's is a plain dict, which is why the engine
        # calling `g.nodes.setdefault(...)` passed here and crashed in
        # production. Stubbing the ACCESSOR rather than the mapping keeps the
        # two in step. See tests/test_node_attrs_writable.py.
        return self.g.nodes.setdefault(nid, {})

    def root_id(self):
        return "activity:Home"


class Eng(ce.GuidedCrawlEngine):
    """_bounded_explore only — no config plumbing, no device."""

    def __init__(self, adb, lose_after):
        self.adb = adb
        self.package = PKG
        self.cc = {"tap_settle_seconds": 0.0, "settle_seconds": 0.0,
                   "max_candidates_per_page": 40,
                   "webview_cdp": False}
        self.anomaly_cfg = {}
        self.prior_cfg = {"explore_budget_max": 20,
                          "explore_budget_overlay_max": 30,
                          "longpress_rows_max": 3}
        self.workspace = Path(".")
        self.utg = FakeUTG()
        self._hybrid_hosts = ()
        # after this many renavigations, the page can no longer be reached
        self._lose_after = lose_after
        self.renavs = 0
        self.captures = 0
        self.taps_from_unconfirmed = 0

    # every static edge already confirmed -> everything goes to the discover round
    def _pending_static_edges(self, node_id):
        return {}

    def _renavigate(self, node_sig, breadcrumb):
        self.renavs += 1
        if self.renavs > self._lose_after:
            self.adb.away = True
            return False
        self.adb.away = False
        return True

    def _execute_action(self, action, page_xml=""):
        # Signature mirrors the real one: `page_xml` is where scroll-replay
        # geometry comes from, and a stub that omitted it would make the real
        # call site a TypeError only on a device.
        elem = action.get("elem") or {}
        self._pretap_sig = ""
        # The invariant under test: a tap may only be issued while the engine is
        # actually on the page it thinks it is on.
        if self.adb.away:
            self.taps_from_unconfirmed += 1
        self.adb.tap(*(elem.get("center") or [0, 0]))
        # the tap leaves the page: a new signature every time
        self.adb.away = True
        return elem.get("center"), {}

    def capture_page(self, folder):
        self.captures += 1
        return AWAY_FOCUS, AWAY_XML + f"<!--{self.captures}-->", []

    def _delete_page_folder(self, *a):
        pass

    def _slug(self, did):
        return did

    def _pick_collection_item(self, xml):
        return {"center": [500, 500]}


def run(lose_after):
    adb = FakeAdb()
    eng = Eng(adb, lose_after)
    eng._bounded_explore("activity:Home", "sig-home", HOME_XML, "", 5)
    return adb, eng


# ---- 1/2/3: a loss on the FIRST renavigation stops everything ------------- #
print("\n[position lost immediately]")
adb, eng = run(lose_after=0)
check(adb.taps == 1,
      "exploration stops at the first unrecoverable tap "
      f"(taps={adb.taps}, expected 1 of 5 candidates)")
check(eng.taps_from_unconfirmed == 0,
      "no tap is ever issued from an unconfirmed screen "
      f"(bad taps={eng.taps_from_unconfirmed})")
check(len(eng.utg.minted) == 1,
      "the one tap made from the confirmed start is kept — the guard removes "
      f"what comes after a failed return, not the evidence (minted={eng.utg.minted})")
check(len(eng.utg.dyn_edges) == 1 and eng.utg.confirmed == [],
      f"exactly one edge, for that one tap (dyn={eng.utg.dyn_edges}, "
      f"confirmed={eng.utg.confirmed})")
check(eng.utg.g.nodes["activity:Home"].get("explore_truncated")
      == "renavigate_failed",
      "the truncation is recorded on the node, not left silent")
check(adb.long_presses == 0,
      "the long-press round does not fire from an unconfirmed screen")

# ---- 5: with renavigation working, nothing is lost ----------------------- #
print("\n[position always recoverable]")
adb2, eng2 = run(lose_after=99)
check(adb2.taps == 5,
      f"every candidate is still tried when renavigation works (taps={adb2.taps})")
check(len(eng2.utg.minted) == 5,
      f"each new page is still minted (minted={len(eng2.utg.minted)})")
check(eng2.taps_from_unconfirmed == 0,
      f"no tap from an unconfirmed screen (bad taps={eng2.taps_from_unconfirmed})")
check("explore_truncated" not in eng2.utg.g.nodes["activity:Home"],
      "no truncation is recorded when nothing was truncated")

# ---- 4: a loss part-way through stops the rest --------------------------- #
print("\n[position lost part-way]")
adb3, eng3 = run(lose_after=2)
check(adb3.taps == 3,
      f"the round ends at the loss, not at the budget (taps={adb3.taps})")
check(len(eng3.utg.minted) == 3,
      "pages captured from a CONFIRMED position are kept: 1 (the start) + 2 "
      f"successful returns = 3 (minted={len(eng3.utg.minted)})")
check(eng3.taps_from_unconfirmed == 0,
      f"still no tap from an unconfirmed screen "
      f"(bad taps={eng3.taps_from_unconfirmed})")
check(len(eng3.utg.minted) <= 1 + eng3._lose_after,
      "recorded pages never exceed 1 + successful renavigations")

print()
print(f"{len(PASS)} passed, {len(FAIL)} failed")
if FAIL:
    for f in FAIL:
        print(f"  FAILED: {f}")
    sys.exit(1)
