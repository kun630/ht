#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_home_reset.py — the starting screen of a replay must be a KNOWN screen,
and a failure to read it must not be reported as a missing label.

Three defects this locks, all measured on Salt Player (SuvineMusicX) where they
silently produced 63/90 replay aborts:

  1. A corrupt dump (non-empty, U+FFFD in place of CJK text) parsed fine and
     then failed the label search, so a CAPTURE failure was logged as
     `label-not-found:菜单` — the wrong diagnosis entirely, and one that blames
     the static graph for a device problem.
  2. _canonicalize_home pressed BACK on the home screen because the collapsed
     mini-player exposes a "play queue" control that matches _NONROOT_TOKENS.
     Home has nothing to pop, so BACK left the app.
  3. mCurrentFocus lags that transition: a single read right after the BACK
     still names the app's Activity, so the off-package check missed it and the
     LAUNCHER's tree was returned as a canonical home. The next replay then
     looked for the first hop's label in the launcher.

No device: the Adb surface is a fake whose BACK behaviour is scripted.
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
HOME = f"mCurrentFocus=Window{{a1 u0 {PKG}/{PKG}.MainActivity}}"
LAUNCHER = "mCurrentFocus=Window{b2 u0 com.android.launcher/.Launcher}"

# The home tree carries a mini-player: permanent furniture that happens to
# expose a token _NONROOT_TOKENS uses to detect a RESTORED player panel.
HOME_XML = ('<hierarchy><node text="歌曲" bounds="[0,0][100,50]" enabled="true"/>'
            '<node content-desc="菜单" bounds="[60,120][90,150]" enabled="true"/>'
            '<node content-desc="播放队列" bounds="[900,1700][960,1760]"'
            ' enabled="true"/></hierarchy>')
LAUNCHER_XML = ('<hierarchy><node text="Play Store" bounds="[0,0][100,50]"'
                ' enabled="true"/></hierarchy>')


class FakeAdb:
    """Scripted device. `back_exits` decides whether BACK leaves the app, and
    `focus_lag` reproduces mCurrentFocus reporting the OLD value once after."""

    def __init__(self, back_exits: bool, focus_lag: int = 1):
        self.back_exits = back_exits
        self.focus_lag = focus_lag
        self.on_launcher = False
        self._pending_lag = 0
        self.backs = 0
        self.relaunches = 0
        self.corrupt = False

    # --- surface used by _canonicalize_home / restart_to_home --- #
    def current_focus(self):
        if self._pending_lag > 0:
            self._pending_lag -= 1
            return HOME          # stale read: still names the app
        return LAUNCHER if self.on_launcher else HOME

    def focus_package(self, focus):
        return ce.Adb.focus_package(ce.Adb.__new__(ce.Adb), focus)

    def dump_xml(self, allow_cache: bool = True):
        xml = LAUNCHER_XML if self.on_launcher else HOME_XML
        return xml.replace("菜单", "��") if self.corrupt else xml

    def back(self):
        self.backs += 1
        if self.back_exits:
            self.on_launcher = True
            self._pending_lag = self.focus_lag

    def shell(self, *args, **kw):
        if args and args[0] == "monkey":
            self.on_launcher = False
            self.relaunches += 1
            self._pending_lag = 0
        return ""

    def tap(self, *a):
        pass


class Eng(ce.CrawlEngine):
    """_canonicalize_home / _focus_settled only, no config plumbing."""

    def __init__(self, adb):
        self.adb = adb
        self.package = PKG
        # This fixture's trees are written in one app's own wording, so the
        # tokens must be supplied the way a real project does — via config.
        # The shared default is generic English and deliberately knows nothing
        # about any particular app's strings.
        self.cc = {"tap_settle_seconds": 0.0, "settle_seconds": 0.0,
                   "nonroot_tokens": ["此处向下轻扫以返回播放界面", "播放队列",
                                      "列表循环播放模式", "媒体路由",
                                      "睡眠定时", "音频效果"]}
        self._backproof_sigs = set()
        self._home_sig = ""


# --------------------------------------------- 1. corrupt-dump reporting ---- #
print("\n[dump_is_corrupt]")
check(ce.Adb.dump_is_corrupt("<hierarchy>��</hierarchy>"),
      "a non-empty tree containing U+FFFD is corrupt")
check(not ce.Adb.dump_is_corrupt(HOME_XML),
      "a clean CJK tree is NOT corrupt")
check(not ce.Adb.dump_is_corrupt(""),
      "an empty dump is not 'corrupt' (it is dump-failed — a distinct reason)")

# A corrupt tree still PARSES and still has the right shape, so the only thing
# that fails is the text match. Without the guard that reads as label-not-found.
_garbled = HOME_XML.replace("菜单", "��")
check(ce.find_label_center(_garbled, ["菜单"]) is None,
      "a corrupt tree loses the CJK label (so it MUST NOT be reported as "
      "label-not-found: nothing is wrong with the label)")
check(ce.find_label_center(HOME_XML, ["菜单"]) is not None,
      "the same label IS found in the clean tree — proving the difference is "
      "the dump, not the graph")

# ------------------------------------- 2/3. home BACK + focus-lag defects --- #
print("\n[_focus_settled]")
_lag = FakeAdb(back_exits=True, focus_lag=1)
_lag.back()                       # leaves the app, first focus read is stale
check(Eng(_lag)._focus_settled() is False,
      "a BACK that left the app is detected DESPITE one stale focus read")

_stay = FakeAdb(back_exits=False)
check(Eng(_stay)._focus_settled() is True,
      "a BACK that stayed in the app settles in-app")

print("\n[_canonicalize_home]")
adb = FakeAdb(back_exits=True, focus_lag=1)
eng = Eng(adb)

xml1 = eng._canonicalize_home()
check(adb.backs == 1, "first call pays exactly one BACK (nothing learned yet)")
check(adb.relaunches == 1, "the exit is recovered by a relaunch")
check("Play Store" not in xml1,
      "the LAUNCHER tree is never returned as a canonical home")
check(len(eng._backproof_sigs) == 1,
      "the BACK-proof screen is remembered after paying for it once")

# Baseline the home signature the way run() does, AFTER the first restart.
eng._home_sig = ce.page_signature(adb.current_focus(), adb.dump_xml())

before = adb.backs
xml2 = eng._canonicalize_home()
check(adb.backs == before,
      "no further BACK on a screen already known to be BACK-proof")
check(ce.find_label_center(xml2, ["菜单"]) is not None,
      "the returned tree is the real home: the first hop's label is findable")

# The learning must not depend on _home_sig existing — that is the whole point,
# since run() baselines it only after the first restart_to_home().
fresh = FakeAdb(back_exits=True, focus_lag=1)
e2 = Eng(fresh)
e2._canonicalize_home()
sig_learned = len(e2._backproof_sigs)
e2._canonicalize_home()
check(sig_learned == 1 and fresh.backs == 1,
      "learning works with _home_sig still empty (the first-node case)")

# A GENUINELY restored overlay must still be backed out — the fix must not
# turn _canonicalize_home into a no-op.
print("\n[real overlay still dismissed]")


class OverlayAdb(FakeAdb):
    """BACK dismisses a panel and stays in the app: the token set changes."""

    def __init__(self):
        super().__init__(back_exits=False)
        self.panel = True

    def dump_xml(self, allow_cache: bool = True):
        if self.panel:
            return ('<hierarchy><node text="播放队列" bounds="[0,0][10,10]"'
                    ' enabled="true"/><node text="睡眠定时"'
                    ' bounds="[0,20][10,30]" enabled="true"/></hierarchy>')
        return HOME_XML

    def back(self):
        self.backs += 1
        self.panel = False


ov = OverlayAdb()
oe = Eng(ov)
res = oe._canonicalize_home()
check(ce.find_label_center(res, ["菜单"]) is not None,
      "a real restored panel is still dismissed and home is reached")
check(not oe._backproof_sigs,
      "a dismissible panel is NOT recorded as BACK-proof")

# Cold engine: after the panel is gone we are on home, whose mini-player token
# is STILL present, so the loop presses a second (useless) BACK before its
# structural test can call the surface undismissable. In production that second
# BACK does not happen, because home's signature was learned by the very first
# restart_to_home() — which is the sequence asserted next. Locking the cold
# count here documents that the structural test alone costs one extra BACK.
check(ov.backs == 2,
      "cold engine needs one extra BACK to rule out the mini-player token")

warm = OverlayAdb()
we = Eng(warm)
we._backproof_sigs.add(ce.page_signature(HOME, HOME_XML))
res_w = we._canonicalize_home()
check(warm.backs == 1 and ce.find_label_center(res_w, ["菜单"]) is not None,
      "warm engine (home already known BACK-proof) dismisses the panel in "
      "exactly one BACK and stops — no exit-to-launcher risk")

# ------------------------------------------- 4. the shared root cause ------- #
# _canonicalize_home's ONLY test was "no player-panel token present" — an
# ABSENCE test keyed on hardcoded app strings. Three different screens pass it
# while being unusable as a start: an open drawer, a deep folder tree, and the
# launcher (measured: 27 / 21 / 16 of 105 failed arrivals). _ensure_start_screen
# replaces it with the one positive test that generalises: the label the replay
# is about to tap must be on screen.
print("\n[_ensure_start_screen: the drawer/folder/launcher cluster]")

DRAWER_XML = ('<hierarchy><node text="歌曲" bounds="[0,60][100,90]" enabled="true"/>'
              '<node text="专辑" bounds="[0,100][100,130]" enabled="true"/>'
              '<node text="文件夹" bounds="[0,140][100,170]" enabled="true"/>'
              '<node text="退出" bounds="[0,180][100,210]" enabled="true"/>'
              '</hierarchy>')
FOLDER_XML = ('<hierarchy><node text="文件夹" bounds="[0,0][100,30]" enabled="true"/>'
              '<node text="内部存储" bounds="[0,40][100,70]" enabled="true"/>'
              '</hierarchy>')


class ScriptedAdb(FakeAdb):
    """Starts on `first`, and a force-stop relaunch moves it to `then`."""

    def __init__(self, first, then):
        super().__init__(back_exits=False)
        self.trees = [first, then]

    def dump_xml(self, allow_cache: bool = True):
        return self.trees[0]

    def shell(self, *args, **kw):
        if args and args[0] in ("monkey", "am"):
            self.trees = self.trees[1:] or self.trees
            self.relaunches += 1
        return ""


class PriorStub:
    def __init__(self, steps):
        self._steps = steps

    def steps(self, nid):
        return self._steps


class SEng(Eng):
    def __init__(self, adb, steps):
        super().__init__(adb)
        self.prior = PriorStub(steps)
        self._home_xml = ""

    def restart_to_home(self):
        self.adb.shell("am", "force-stop", self.package)
        self._home_xml = ""
        return True


STEPS = [{"action": "launch"}, {"action": "tap", "label": "菜单"}]

for label, bad in (("an open navigation drawer", DRAWER_XML),
                   ("a deep folder tree", FOLDER_XML),
                   ("the launcher", LAUNCHER_XML)):
    a = ScriptedAdb(bad, bad)          # relaunch does NOT help: still wrong
    ok, why = SEng(a, STEPS)._ensure_start_screen("n")
    check(not ok and why.startswith("home-reset-failed"),
          f"{label} is REJECTED as a start screen (old absence test passed it)")

    a2 = ScriptedAdb(bad, HOME_XML)    # relaunch recovers
    ok2, why2 = SEng(a2, STEPS)._ensure_start_screen("n")
    check(ok2 and why2.startswith("start-ok"),
          f"{label} is recovered by one restart, then accepted")

# A restored last tab is NOT home by title, but IS a valid start: the fix must
# key on the first hop's label, never on the root node's own title.
TAB_XML = ('<hierarchy><node text="艺术家" bounds="[0,0][100,30]" enabled="true"/>'
           '<node content-desc="菜单" bounds="[60,120][90,150]" enabled="true"/>'
           '</hierarchy>')
ok, why = SEng(ScriptedAdb(TAB_XML, TAB_XML), STEPS)._ensure_start_screen("n")
check(ok, "a restored non-root tab is ACCEPTED (its first hop is reachable) — "
          "a root-title test would have wrongly rejected it")

# A corrupt tree must not be read as "wrong screen" forever, nor accepted.
_c = HOME_XML.replace("菜单", "��")
ok, why = SEng(ScriptedAdb(_c, HOME_XML), STEPS)._ensure_start_screen("n")
check(ok, "an unreadable start screen is retried, not judged")

# No anchor to check => not a failure; the ordinary flow must still run.
ok, why = SEng(ScriptedAdb(DRAWER_XML, DRAWER_XML),
               [{"action": "launch"}])._ensure_start_screen("n")
check(ok and why == "no-first-hop-label",
      "a path with no tappable hop is not failed by this check")

# ------------------------------------------------------------------------- #
print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
if FAIL:
    for f in FAIL:
        print(f"  FAILED: {f}")
    sys.exit(1)
print("all home-reset checks passed")
