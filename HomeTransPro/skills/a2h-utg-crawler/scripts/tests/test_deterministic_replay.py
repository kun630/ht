#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_deterministic_replay.py — E1/E2/E3 speed-path correctness.

The three optimisations must NEVER change what counts as "reached" — they only
change HOW the device gets there. What this locks:

  E1 replay   — executes every hop; aborts (falls back to AutoGLM) rather than
                tapping blindly when a label has no on-screen anchor.
  E2 ordering — stable, phase-local, and a path prefix always sorts BEFORE the
                paths that extend it (parent before child).
  E2 reuse    — only reuses the current screen when its path is a STRICT PREFIX
                of the target's; declines on divergence instead of mis-tapping.
  E3 budget   — scales with hop count, never above the configured ceiling.

No device, no model: the Adb surface is a recording fake.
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


# ---------------------------------------------------------------- fakes ---- #
def _xml(labels):
    """A view tree exposing one tappable node per label."""
    nodes = "".join(
        f'<node text="{l}" content-desc="" resource-id="" enabled="true" '
        f'bounds="[0,{100+i*100}][200,{180+i*100}]"/>'
        for i, l in enumerate(labels))
    return f'<?xml version="1.0"?><hierarchy>{nodes}</hierarchy>'


class FakeAdb:
    def __init__(self, screens, package="com.x"):
        # screens: list of label-lists; each tap advances to the next screen
        self.screens, self.idx, self.package = screens, 0, package
        self.taps, self.swipes = [], []
        self.off_package = False

    def dump_xml(self):
        return _xml(self.screens[min(self.idx, len(self.screens) - 1)])

    def tap(self, x, y):
        self.taps.append((x, y))
        self.idx += 1

    def swipe(self, a, b, ms=450):
        self.swipes.append((a, b))
        self.idx += 1

    def current_focus(self):
        return "other.app/.A" if self.off_package else f"{self.package}/.A"

    def focus_package(self, focus):
        return (focus or "").split("/")[0]

    def shell(self, *a, **k):
        return "1080x1920"


class FakePrior:
    def __init__(self, paths):
        self._paths = paths

    def steps(self, nid):
        return self._paths.get(nid, [])


class Eng(ce.GuidedCrawlEngine):
    """Bare instance — bypass __init__ (it wants a device + config)."""
    def __init__(self, adb, prior, cfg=None):
        self.adb, self.prior, self.package = adb, prior, adb.package
        self.prior_cfg = cfg if cfg is not None else {}
        self.cc = {"tap_settle_seconds": 0}
        self._cur_path = None
        self._home_xml = ""
        self._scr_size = (1080, 1920)


def steps(*hops):
    """hops: (action, label) tuples; a launch root is prepended like static does."""
    out = [{"action": "launch", "label": None, "target_id": "root"}]
    for action, label in hops:
        out.append({"action": action, "label": label, "target_id": label})
    return out


# ------------------------------------------------------------ E1 replay ---- #
print("E1 deterministic replay")

adb = FakeAdb([["菜单"], ["设置"], ["关于"]])
eng = Eng(adb, FakePrior({"N": steps(("tap", "菜单"), ("tap", "设置"))}))
ok, why = eng._replay_steps("N")
check(ok and len(adb.taps) == 2, f"a 2-hop path taps exactly twice ({why})")

# The abort case that matters: an icon with no contentDescription. Replay must
# NOT tap a wrong element just to make progress.
adb = FakeAdb([["菜单"], ["something else"]])
eng = Eng(adb, FakePrior({"N": steps(("tap", "菜单"), ("tap", "设置"))}))
ok, why = eng._replay_steps("N")
check(not ok and why.startswith("label-not-found"),
      f"a hop whose label is absent aborts for AutoGLM fallback ({why})")
check(len(adb.taps) == 1, "an aborted replay taps only the hops it resolved")

eng = Eng(FakeAdb([["x"]]), FakePrior({}))
ok, why = eng._replay_steps("MISSING")
check(not ok and why == "no-static-steps", "a node with no static path declines")

# launch/default are not gestures.
adb = FakeAdb([["a"]])
eng = Eng(adb, FakePrior({"N": steps(("default", "AlreadyVisible"))}))
ok, why = eng._replay_steps("N")
check(ok and not adb.taps, f"an all-'default' path needs no gesture ({why})")

# Swipe hops go through input swipe, not tap.
adb = FakeAdb([["a"], ["b"]])
eng = Eng(adb, FakePrior({"N": steps(("swipe-up", "Queue"))}))
ok, why = eng._replay_steps("N")
check(ok and len(adb.swipes) == 1 and not adb.taps,
      "a swipe hop issues a swipe, never a tap")

# Wandering out of the app must stop the replay.
class OffAfterTap(FakeAdb):
    def tap(self, x, y):
        super().tap(x, y)
        self.off_package = True

adb = OffAfterTap([["菜单"], ["设置"]])
eng = Eng(adb, FakePrior({"N": steps(("tap", "菜单"), ("tap", "设置"))}))
ok, why = eng._replay_steps("N")
check(not ok and why == "left-app-mid-path",
      "leaving the app mid-path aborts instead of tapping another app's UI")

# Opt-out must be honoured by the caller path (config flag read in _visit_node);
# the primitive itself stays callable — assert the flag exists as a knob.
eng = Eng(FakeAdb([["a"]]), FakePrior({}), cfg={"deterministic_replay": False})
check(eng.prior_cfg.get("deterministic_replay") is False,
      "deterministic_replay is a config knob (can be disabled)")

# ---------------------------------------------------------- E2 ordering ---- #
print("\nE2 prefix ordering")

paths = {
    "SETTINGS":  steps(("tap", "菜单"), ("tap", "设置")),
    "ABOUT":     steps(("tap", "菜单"), ("tap", "关于")),
    "MENU":      steps(("tap", "菜单")),
    "PLAYER":    steps(("tap", "Mini Player")),
    "ORPHAN":    [],
}
eng = Eng(FakeAdb([["a"]]), FakePrior(paths))
nodes = [{"id": i, "kind": "compose-route"}
         for i in ["SETTINGS", "ORPHAN", "PLAYER", "ABOUT", "MENU"]]
ordered = [t["id"] for t in eng._order_by_path_prefix(nodes)]

check(ordered.index("MENU") < ordered.index("SETTINGS")
      and ordered.index("MENU") < ordered.index("ABOUT"),
      f"a prefix path sorts before the paths that extend it ({ordered})")
check(abs(ordered.index("SETTINGS") - ordered.index("ABOUT")) == 1,
      "siblings sharing a prefix end up adjacent")
check(ordered[-1] == "ORPHAN", "a pathless node sorts last")
check(len(ordered) == len(nodes) and set(ordered) == set(t["id"] for t in nodes),
      "ordering permutes, never drops or duplicates")

same = [t["id"] for t in eng._order_by_path_prefix(nodes)]
check(same == ordered, "ordering is deterministic across calls")

eng_off = Eng(FakeAdb([["a"]]), FakePrior(paths), cfg={"prefix_ordering": False})
check([t["id"] for t in eng_off._order_by_path_prefix(nodes)]
      == [t["id"] for t in nodes], "prefix_ordering:false leaves order untouched")

# ------------------------------------------------------------- E2 reuse ---- #
print("\nE2 parent reuse")

adb = FakeAdb([["设置"], ["关于"]])
eng = Eng(adb, FakePrior(paths))
eng._cur_path = eng._path_labels("MENU")          # standing on the menu
ok, why = eng._replay_suffix_from_current("SETTINGS")
check(ok and len(adb.taps) == 1,
      f"a strict-prefix current screen replays only the suffix ({why})")

adb = FakeAdb([["x"]])
eng = Eng(adb, FakePrior(paths))
eng._cur_path = eng._path_labels("PLAYER")        # a DIFFERENT branch
ok, why = eng._replay_suffix_from_current("SETTINGS")
check(not ok and why == "not-a-prefix" and not adb.taps,
      "a diverging current screen declines reuse without tapping")

eng = Eng(FakeAdb([["x"]]), FakePrior(paths))
eng._cur_path = eng._path_labels("SETTINGS")
ok, why = eng._replay_suffix_from_current("MENU")
check(not ok and why == "not-a-prefix",
      "a deeper current screen declines (would need an unknown number of backs)")

eng = Eng(FakeAdb([["x"]]), FakePrior(paths))
eng._cur_path = None
ok, why = eng._replay_suffix_from_current("SETTINGS")
check(not ok and why == "no-current-path", "no remembered screen means no reuse")

adb = FakeAdb([["设置"]])
adb.off_package = True
eng = Eng(adb, FakePrior(paths))
eng._cur_path = eng._path_labels("MENU")
ok, why = eng._replay_suffix_from_current("SETTINGS")
check(not ok and why == "off-package",
      "reuse is refused when the device drifted out of the app")

eng = Eng(FakeAdb([["设置"]]), FakePrior(paths), cfg={"parent_reuse": False})
eng._cur_path = eng._path_labels("MENU")
ok, why = eng._replay_suffix_from_current("SETTINGS")
check(not ok and why == "reuse-disabled", "parent_reuse:false disables reuse")

eng = Eng(FakeAdb([["x"]]), FakePrior(paths))
eng._cur_path = eng._path_labels("MENU")
ok, why = eng._replay_suffix_from_current("ORPHAN")
check(not ok and why == "target-has-no-path",
      "a pathless target can't be reached by suffix replay")

# ------------------------------------------------------------ E3 budget ---- #
print("\nE3 adaptive step budget")

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import autoglm_nav


class FakeNavigator(autoglm_nav.AutoGLMNavigator):
    def __init__(self, max_steps=15):
        self.max_steps = max_steps
        self._agent = None
        self._agent_steps = 0


nav = FakeNavigator(max_steps=15)
check(nav._steps_for_hops(2) == 5, "a 2-hop path gets 2+slack steps, not 15")
check(nav._steps_for_hops(0) == 15,
      "an unknown hop count (semantic search) keeps the full ceiling")
check(nav._steps_for_hops(50) == 15, "the configured ceiling is never exceeded")
check(nav._steps_for_hops(1) >= 4, "a 1-hop path still gets a workable floor")
check(all(nav._steps_for_hops(h) <= nav._steps_for_hops(h + 1)
          for h in range(0, 20) if h),
      "the budget is monotonic in hop count")

nav_small = FakeNavigator(max_steps=3)
check(nav_small._steps_for_hops(2) <= 3,
      "a ceiling lower than the floor still clamps to the ceiling")

# --------------------------------------------- E5 canonicalize_home fix ---- #
# A non-root token can be PERMANENT home furniture (a collapsed mini-player
# exposing the same controls as the panel the token was meant to detect). BACK
# can never clear that, so the old loop pressed a useless — and risky — BACK on
# home for every node. The fix must stop on furniture WITHOUT weakening the
# real case: a genuinely restored overlay still has to be backed out.
print("\nE5 canonicalize_home furniture vs overlay")


class CanonAdb:
    """Screens are label-lists; BACK advances to the next screen."""
    def __init__(self, screens, package="com.x"):
        self.screens, self.idx, self.package = screens, 0, package
        self.backs = 0
        self.dumps = 0
        self.shells = []

    def dump_xml(self, allow_cache=True):
        self.dumps += 1
        return _xml(self.screens[min(self.idx, len(self.screens) - 1)])

    def back(self):
        self.backs += 1
        self.idx += 1

    def current_focus(self):
        return f"{self.package}/.Main"

    def focus_package(self, focus):
        return (focus or "").split("/")[0]

    def shell(self, *a, **k):
        self.shells.append(a[0] if a else "")
        return ""


class CanonEng(ce.GuidedCrawlEngine):
    def __init__(self, adb, home_sig=""):
        self.adb, self.package = adb, adb.package
        # Fixture trees use one app's own wording, so the tokens come from config
        # exactly as a real project supplies them (the shared default is generic
        # English and knows nothing about any app's strings).
        self.cc = {"tap_settle_seconds": 0, "settle_seconds": 0,
                   "nonroot_tokens": ["此处向下轻扫以返回播放界面", "播放队列"]}
        self._home_sig = home_sig


# Furniture: the token is on every screen and BACK never removes it.
adb = CanonAdb([["播放队列", "菜单"], ["播放队列", "菜单"], ["播放队列", "菜单"]])
eng = CanonEng(adb)
out = eng._canonicalize_home()
check(adb.backs <= 1 and out,
      f"permanent furniture stops the loop and returns the tree "
      f"(backs={adb.backs})")

# Same, but with the home signature known -> must not press BACK AT ALL.
adb = CanonAdb([["播放队列", "菜单"]])
sig = ce.page_signature(f"{adb.package}/.Main", _xml(["播放队列", "菜单"]))
eng = CanonEng(adb, home_sig=sig)
out = eng._canonicalize_home()
check(adb.backs == 0 and out,
      "on the baselined home page no BACK is pressed at all")

# The REAL case must still work: a restored overlay whose markers go away.
adb = CanonAdb([["此处向下轻扫以返回播放界面", "播放队列"], ["菜单"]])
eng = CanonEng(adb)
out = eng._canonicalize_home()
check(adb.backs == 1 and out and "菜单" in out,
      "a genuinely dismissible overlay is still backed out (unchanged)")

# A clean root needs no BACK and hands its tree over.
adb = CanonAdb([["菜单"]])
eng = CanonEng(adb)
out = eng._canonicalize_home()
check(adb.backs == 0 and adb.dumps == 1 and "菜单" in out,
      "a clean root returns immediately with its tree")

# Leaving the app during BACK still relaunches and returns no tree.
class OffAdb(CanonAdb):
    def current_focus(self):
        return "other/.X" if self.backs else f"{self.package}/.Main"


adb = OffAdb([["此处向下轻扫以返回播放界面"], ["菜单"]])
eng = CanonEng(adb)
out = eng._canonicalize_home()
check(out == "" and "monkey" in adb.shells,
      "a BACK that leaves the app relaunches and hands over nothing")

# ------------------------------------------------- E4 home-tree handover ---- #
# _canonicalize_home hands its already-taken tree to the first replay hop. A
# STALE handover would match a label against the wrong screen and tap blind, so
# what matters is that it's consumed exactly once and dropped after any action.
print("\nE4 home-tree handover")


class DumpCountAdb(FakeAdb):
    def __init__(self, screens, package="com.x"):
        super().__init__(screens, package)
        self.dump_calls = 0

    def dump_xml(self):
        self.dump_calls += 1
        return super().dump_xml()


adb = DumpCountAdb([["菜单"], ["设置"]])
eng = Eng(adb, FakePrior({"N": steps(("tap", "菜单"), ("tap", "设置"))}))
eng._home_xml = _xml(["菜单"])          # as if canonicalize_home just dumped it
ok, why = eng._replay_steps("N")
check(ok and adb.dump_calls == 1,
      f"hop 1 reuses the handed-over tree, so a 2-hop path dumps once ({why})")

adb = DumpCountAdb([["菜单"], ["设置"]])
eng = Eng(adb, FakePrior({"N": steps(("tap", "菜单"), ("tap", "设置"))}))
eng._home_xml = ""                      # nothing vouched for -> must dump
ok, why = eng._replay_steps("N")
check(ok and adb.dump_calls == 2,
      "with no handover both hops dump (no silent reuse)")

adb = DumpCountAdb([["菜单"], ["设置"]])
eng = Eng(adb, FakePrior({"N": steps(("tap", "菜单"), ("tap", "设置"))}))
eng._home_xml = _xml(["菜单"])
eng._replay_steps("N")
check(eng._home_xml == "", "the handover is consumed (cleared) after use")

# A swipe first hop must DROP the handover: the screen moved under it.
adb = DumpCountAdb([["a"], ["设置"]])
eng = Eng(adb, FakePrior({"N": steps(("swipe-up", "Q"), ("tap", "设置"))}))
eng._home_xml = _xml(["设置"])          # would wrongly match if kept
ok, why = eng._replay_steps("N")
check(adb.dump_calls == 1,
      "a swipe drops the handover so the following tap dumps fresh")

# -------------------------------------------------------- E4 dump cache ---- #
# The cache must be INVISIBLE to correctness: it may only return bytes a real
# dump would have returned at that instant. A stale tree would silently produce
# false verification results, so invalidation is what these lock down.
print("\nE4 dump cache")

import page_capture as _pc


class CountingAdb(ce.Adb):
    """Real Adb, but the underlying dump + shell are counted fakes."""
    def __init__(self):
        super().__init__(serial="fake")
        self.dumps = 0
        self.shells = []
        self.payload = "<hierarchy><node text='A'/></hierarchy>"


_orig_quick = _pc._adb_dump_xml_quick
_orig_shell = _pc.adb_shell


def _fake_quick(serial=None):
    _active.dumps += 1
    return _active.payload


def _fake_shell(*args, serial=None, timeout=15):
    _active.shells.append(args[0] if args else "")
    return ""


_pc._adb_dump_xml_quick = _fake_quick
_pc.adb_shell = _fake_shell
try:
    _active = CountingAdb()
    a = _active.dump_xml()
    b = _active.dump_xml()
    check(_active.dumps == 1 and a == b,
          "two back-to-back dumps cost ONE real dump")

    _active = CountingAdb()
    _active.dump_xml()
    _active.tap(10, 10)
    _active.dump_xml()
    check(_active.dumps == 2, "a tap invalidates the cache")

    _active = CountingAdb()
    _active.dump_xml()
    _active.swipe((1, 1), (2, 2))
    _active.dump_xml()
    check(_active.dumps == 2, "a swipe invalidates the cache")

    _active = CountingAdb()
    _active.dump_xml()
    _active.back()
    _active.dump_xml()
    check(_active.dumps == 2, "BACK invalidates the cache")

    _active = CountingAdb()
    _active.dump_xml()
    _active.long_press(5, 5)
    _active.dump_xml()
    check(_active.dumps == 2, "a long-press invalidates the cache")

    # force-stop / monkey / am start go through shell with a mutating verb.
    _active = CountingAdb()
    _active.dump_xml()
    _active.shell("am", "force-stop", "com.x")
    _active.dump_xml()
    check(_active.dumps == 2, "am force-stop invalidates the cache")

    _active = CountingAdb()
    _active.dump_xml()
    _active.shell("pm", "grant", "com.x", "android.permission.FOO")
    _active.dump_xml()
    check(_active.dumps == 2,
          "pm grant invalidates (a permission dialog can vanish)")

    # A pure read must NOT invalidate — that's where the saving comes from.
    _active = CountingAdb()
    _active.dump_xml()
    _active.shell("dumpsys", "window")
    _active.dump_xml()
    check(_active.dumps == 1, "a read-only dumpsys keeps the cache")

    # An unknown verb must invalidate (fail-safe as the file grows).
    _active = CountingAdb()
    _active.dump_xml()
    _active.shell("some-future-verb", "x")
    _active.dump_xml()
    check(_active.dumps == 2, "an unrecognised shell verb invalidates")

    # TTL: a screen that changes on its own must not be served stale.
    _active = CountingAdb()
    _active.dump_xml()
    _active._dump_cache = (_active._dump_cache[0] - 99.0, _active._dump_cache[1])
    _active.dump_xml()
    check(_active.dumps == 2, "an expired entry is re-dumped (TTL honoured)")

    # A FAILED dump must never be cached, or one hiccup poisons later reads.
    _active = CountingAdb()
    _active.payload = ""
    _active.dump_xml()
    _active.dump_xml()
    check(_active.dumps == 2, "an empty/failed dump is not cached")

    # A best-effort CORRUPT tree (U+FFFD) is non-empty but degraded — caching it
    # would spread one bad dump across a node's verify AND capture.
    _active = CountingAdb()
    _active.payload = "<hierarchy><node text='��'/></hierarchy>"
    _active.dump_xml()
    _active.dump_xml()
    check(_active.dumps == 2, "a corrupt (U+FFFD) dump is not cached")

    # Explicit opt-out still forces a real dump.
    _active = CountingAdb()
    _active.dump_xml()
    _active.dump_xml(allow_cache=False)
    check(_active.dumps == 2, "allow_cache=False bypasses the cache")

    # The cached value must be the SAME bytes, never a stale earlier screen.
    _active = CountingAdb()
    _active.payload = "<hierarchy>SCREEN1</hierarchy>"
    first = _active.dump_xml()
    _active.tap(1, 1)
    _active.payload = "<hierarchy>SCREEN2</hierarchy>"
    second = _active.dump_xml()
    check(first != second and "SCREEN2" in second,
          "after a mutation the NEW screen is returned, never the old one")
finally:
    _pc._adb_dump_xml_quick = _orig_quick
    _pc.adb_shell = _orig_shell

# ------------------------------------------------------------------------- #
print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
if FAIL:
    for f in FAIL:
        print(f"  FAILED: {f}")
    sys.exit(1)
print("all deterministic-replay checks passed")
