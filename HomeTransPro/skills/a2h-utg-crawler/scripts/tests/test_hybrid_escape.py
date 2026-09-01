#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_hybrid_escape.py — an embedded runtime runs under the app's OWN package, so
every "am I still in the app" guard passed while the crawl was somewhere it could
not navigate, name, or leave.

Every such test in crawl_engine.py is `focus_package(focus) == self.package`, and
a uni-app/DCloud mini-program host activity IS in the app's package
(`com.example.app/io.dcloud.…DCUniMPTopActivity0`). Consequences, all measured on
one app:

  * `detect_anomaly` stayed quiet — no "external", no recovery;
  * BACK inside the runtime walks the RUNTIME's history, landing on another of
    its pages, still "in the app";
  * `restart_to_home` used `monkey -c LAUNCHER`, which resumes the most recent
    TASK — and the runtime, started `FROM_RECENTS`, owns its own task, so the
    relaunch brought the mini-program back to the front. The crawl entered on its
    second tap and never came back, for the remaining 15 nodes;
  * `semantic_page_name` names a page after the label that led there, so those
    screens were titled after native controls that were never touched.

The component CLASS is what separates the stacks; the package cannot. The class
list is not guessed here — android-utg-static writes `hybrid_scope.json` next to
the static UTG when it detects the runtime.

Pinned below:
  1. with no hybrid_scope.json, behaviour is byte-for-byte what it was (this is
     the regression guard for every purely native app);
  2. a declared host class is recognised even though the package matches;
  3. the escape uses an EXPLICIT component start, never the launcher intent;
  4. `restart_to_home` prefers the explicit component too;
  5. `_launch_activity` works on a simple-name node id via `fqn` (it returned
     False for every such node before, so the whole am-start tier was dead);
  6. a WebView-rendered page is named by its own route, not by the tapped label;
  7. a capture whose foreground contradicts the claimed node is `suspect`, and an
     `<activity-alias>` name is NOT a contradiction.

Exit 0 = pass.
"""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import crawl_engine as ce

PASS, FAIL = [], []


def check(cond, label):
    (PASS if cond else FAIL).append(label)
    print(f"  [{'PASS' if cond else 'FAIL'}] {label}")


PKG = "com.example.app"
HOST = "io.example.runtime.embed.HostActivity"
NATIVE_FOCUS = f"mCurrentFocus=Window{{a1 u0 {PKG}/{PKG}.MainActivity}}"
HYBRID_FOCUS = f"mCurrentFocus=Window{{b2 u0 {PKG}/{HOST}0}}"


class FakeAdb:
    def __init__(self, focus):
        self.focus = focus
        self.cmds = []
        self.backs = 0

    def current_focus(self):
        return self.focus

    def focus_package(self, focus):
        return ce.Adb.focus_package(ce.Adb.__new__(ce.Adb), focus)

    def dump_xml(self, allow_cache=True):
        return "<hierarchy/>"

    def back(self):
        self.backs += 1

    def wait_idle(self):
        pass

    def shell(self, *args, **kw):
        self.cmds.append(tuple(str(a) for a in args))
        if args and args[0] == "am" and "start" in args:
            self.focus = NATIVE_FOCUS
        if args and args[0] == "monkey":
            self.focus = HYBRID_FOCUS      # the launcher intent resumes the
        return ""                          # runtime's task — the real failure


class FakeUTG:
    def __init__(self, nodes=None):
        self.g = type("G", (), {"nodes": nodes or {}})()

    def root_id(self):
        return "activity:Main"


class Eng(ce.GuidedCrawlEngine):
    def __init__(self, adb, prior_cfg, nodes=None):
        self.adb = adb
        self.package = PKG
        self.cc = {"tap_settle_seconds": 0.0, "settle_seconds": 0.0,
                   "hybrid_back_max": 3}
        self.prior_cfg = prior_cfg
        self.utg = FakeUTG(nodes or {
            "activity:Main": {"kind": "activity", "label": "MainActivity",
                              "fqn": f"{PKG}.MainActivity"}})
        self._hybrid_hosts = self._load_hybrid_hosts()
        self._cur_path = None
        self._home_xml = ""

    def _canonicalize_home(self, max_steps=4):
        return ""


def scope_dir():
    d = tempfile.mkdtemp()
    Path(d, "utg.json").write_text("{}", encoding="utf-8")
    Path(d, "hybrid_scope.json").write_text(json.dumps({"hosts": [{
        "runtime": "Embedded", "host_activities": [HOST],
        "enumerable": False, "reason": "bundle released at runtime",
    }]}), encoding="utf-8")
    return d


# ---- 1. no declaration -> unchanged behaviour ---------------------------- #
print("\n[no hybrid_scope.json]")
bare = tempfile.mkdtemp()
Path(bare, "utg.json").write_text("{}", encoding="utf-8")
eng0 = Eng(FakeAdb(HYBRID_FOCUS),
           {"static_utg": str(Path(bare, "utg.json"))})
check(eng0._hybrid_hosts == (),
      "no declaration means no hosts (a purely native app is unaffected)")
check(eng0.in_hybrid_stack(HYBRID_FOCUS) is False,
      "and nothing is ever classified as hybrid without a declaration")

# ---- 2. declared host is recognised despite the matching package -------- #
print("\n[declared host]")
d = scope_dir()
adb = FakeAdb(HYBRID_FOCUS)
eng = Eng(adb, {"static_utg": str(Path(d, "utg.json"))})
check(eng._hybrid_hosts == (HOST,),
      f"the host class list is read from the static pass ({eng._hybrid_hosts})")
check(adb.focus_package(HYBRID_FOCUS) == PKG,
      "the package guard DOES pass on this focus — that is the whole problem")
check(eng.in_hybrid_stack(HYBRID_FOCUS) is True,
      "the class-based test catches it anyway")
check(eng.in_hybrid_stack(NATIVE_FOCUS) is False,
      "a native page in the same package is not hybrid")
check(eng.in_hybrid_stack(f"mCurrentFocus=Window{{c3 u0 {PKG}/{HOST}7}}") is True,
      "numbered multi-instance hosts match by prefix (…Activity0/7/…)")

# ---- 3. the escape uses an explicit component, not the launcher intent --- #
print("\n[escape]")
adb2 = FakeAdb(HYBRID_FOCUS)
eng2 = Eng(adb2, {"static_utg": str(Path(d, "utg.json"))})
ok = eng2._escape_hybrid()
check(ok is True, "the escape reports success once the foreground is native")
check(any(c[0] == "am" and "start" in c for c in adb2.cmds),
      f"an explicit `am start -n` was issued ({adb2.cmds})")
check(any("--activity-clear-task" in c for c in adb2.cmds),
      "with --activity-clear-task, so the outcome is the same every call")
check(not any(c[0] == "monkey" for c in adb2.cmds),
      "and NOT the launcher intent, which would resume the runtime's task")

# ---- 4. restart_to_home prefers the explicit component ------------------ #
print("\n[restart_to_home]")
adb3 = FakeAdb(HYBRID_FOCUS)
eng3 = Eng(adb3, {"static_utg": str(Path(d, "utg.json"))})
eng3.restart_to_home()
check(any(c[0] == "am" and "start" in c for c in adb3.cmds)
      and not any(c[0] == "monkey" for c in adb3.cmds),
      f"the component start replaces the monkey relaunch ({adb3.cmds})")

adb4 = FakeAdb(NATIVE_FOCUS)
eng4 = Eng(adb4, {}, nodes={"activity:Main": {"kind": "activity",
                                              "label": "MainActivity"}})
eng4.restart_to_home()
check(any(c[0] == "monkey" for c in adb4.cmds),
      "with no fqn on the root node it still falls back to monkey "
      f"(unchanged behaviour) ({adb4.cmds})")

# ---- 5. _launch_activity on a simple-name node id ----------------------- #
print("\n[_launch_activity]")
adb5 = FakeAdb(NATIVE_FOCUS)
eng5 = Eng(adb5, {})
check(eng5._launch_activity("activity:Main") is True,
      "a simple-name node id resolves through `fqn` (it returned False for "
      "every such node before, so the am-start tier never ran)")
check(any(c[0] == "am" and f"{PKG}/{PKG}.MainActivity" in c
          for c in adb5.cmds),
      f"and the component is fully qualified ({adb5.cmds})")

eng6 = Eng(FakeAdb(NATIVE_FOCUS), {},
           nodes={"activity:Main": {"kind": "activity", "label": "Main"}})
check(eng6._launch_activity("activity:Main") is False,
      "no fqn and no dot in the id: still refused, as before")

# ---- 6. a WebView page is named by its own route ------------------------ #
print("\n[page identity]")
WEB_XML = (
    '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">'
    '<node class="android.webkit.WebView" text="pages/moments/release-page[2]"'
    ' bounds="[0,0][1080,2337]"/></node></hierarchy>')
check(ce.webview_route(WEB_XML) == "pages/moments/release-page[2]",
      "the route the WebView reports for itself is readable")
check(ce.semantic_page_name(HYBRID_FOCUS, WEB_XML, "Report")
      == "pages/moments/release-page[2]",
      "and it OUTRANKS the tapped label, which named an unrelated control")
NATIVE_XML = ('<hierarchy><node class="android.widget.TextView" text="Settings"'
              ' bounds="[0,0][500,80]"/></hierarchy>')
check(ce.semantic_page_name(NATIVE_FOCUS, NATIVE_XML, "Settings") == "Settings",
      "a native page still uses the label (no regression)")
check(ce.webview_route(NATIVE_XML) == "",
      "and a page with no web view reports no route")

# ---- 7. capture integrity ---------------------------------------------- #
print("\n[capture integrity]")
nodes = {
    "activity:Album": {"kind": "activity", "label": "AlbumActivity",
                       "fqn": f"{PKG}.ui.AlbumActivity"},
    "activity:Splash": {"kind": "activity", "label": "SplashActivity",
                        "fqn": f"{PKG}.ui.SplashActivity",
                        "aliases": [f"{PKG}.MainActivityAlias"]},
    "fragment:Home": {"kind": "fragment", "label": "HomeFragment"},
    "hybrid:Embedded": {"kind": "hybrid", "label": "Embedded (hybrid stack)"},
}
eng7 = Eng(FakeAdb(NATIVE_FOCUS), {"static_utg": str(Path(d, "utg.json"))},
           nodes=nodes)


def meta_for(focus):
    return {"activity_info": {"current_focus": focus}}


check(eng7._capture_mismatch(meta_for(HYBRID_FOCUS), "activity:Album") != "",
      "a hybrid foreground contradicts a native node -> suspect")
check(eng7._capture_mismatch(meta_for(HYBRID_FOCUS), "fragment:Home") != "",
      "…and also contradicts a FRAGMENT node (a hybrid host hosts no fragment)")
check(eng7._capture_mismatch(meta_for(HYBRID_FOCUS), "hybrid:Embedded") == "",
      "but a hybrid node legitimately IS the hybrid host")
check(eng7._capture_mismatch(
      meta_for(f"mCurrentFocus=Window{{x u0 {PKG}/{PKG}.ui.AlbumActivity}}"),
      "activity:Album") == "",
      "the matching activity is consistent")
check(eng7._capture_mismatch(
      meta_for(f"mCurrentFocus=Window{{x u0 {PKG}/{PKG}.ui.OtherActivity}}"),
      "activity:Album") != "",
      "a different activity is a contradiction")
check(eng7._capture_mismatch(
      meta_for(f"mCurrentFocus=Window{{x u0 {PKG}/{PKG}.MainActivityAlias}}"),
      "activity:Splash") == "",
      "an <activity-alias> name is the SAME page, not a contradiction "
      "(treating it as one mints a duplicate node)")
check(eng7._capture_mismatch({}, "activity:Album") == "",
      "with no recorded focus, nothing is claimed either way")

print()
print(f"{len(PASS)} passed, {len(FAIL)} failed")
if FAIL:
    for f in FAIL:
        print(f"  FAILED: {f}")
    sys.exit(1)
