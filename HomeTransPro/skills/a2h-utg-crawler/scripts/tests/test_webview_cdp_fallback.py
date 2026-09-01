#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_webview_cdp_fallback.py — a WebView-rendered page exports no clickable node,
so it became a leaf on its first visit and everything behind it was unreachable.

`get_clickable_elements` accepts a node only when the accessibility tree marks it
`clickable="true"`. A hybrid framework compiles `@click` onto plain `<div>`s, and
the WebView surfaces those as `android.view.View` with `clickable="false"`.
Measured on one app's embedded mini-program: 258 nodes in the dump, `true` on
ZERO of them; and on another route the WebView exported no subtree at all — 5
nodes, the deepest one carrying the route as its text. Either way there is
nothing to tap, so no depth limit or budget could have helped.

CDP is the WebView's own answer, and this test pins the two things that make it
safe rather than merely capable:

  * the DOMINANCE gate — a native page that embeds a small web view (a banner, a
    consent snippet) keeps its native tree as the truth and never consults CDP;
  * the DEGRADATION — with no devtools socket, the answer is NO candidates plus a
    reason, and ZERO taps. A blind coordinate fallback would put the crawl on a
    screen nobody asked for, which then gets recorded under the label of whatever
    the crawler thought it tapped. That is exactly the failure this change set
    exists to remove, so it must not come back in through here.

Also pinned: CSS rects map into the WebView's on-screen frame (device pixels via
devicePixelRatio, offset by the frame origin), and a rect outside the frame is
dropped rather than tapped over native chrome.

Exit 0 = pass.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import crawl_engine as ce
import webview_cdp as wc

PASS, FAIL = [], []


def check(cond, label):
    (PASS if cond else FAIL).append(label)
    print(f"  [{'PASS' if cond else 'FAIL'}] {label}")


PKG = "com.example.app"

# A WebView-RENDERED page: the web view covers the screen and the tree below it
# is either absent or entirely non-clickable.
WEB_PAGE = (
    '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">'
    '<node class="android.webkit.WebView" text="pages/index/index[1]"'
    ' bounds="[0,63][1080,2337]">'
    + "".join(f'<node class="android.view.View" text="cell{i}"'
              f' bounds="[0,{100 + i * 80}][1080,{170 + i * 80}]"'
              f' clickable="false" enabled="true"/>' for i in range(12))
    + '</node></node></hierarchy>')

# A NATIVE page that merely contains a small web view (an ad slot).
NATIVE_WITH_BANNER = (
    '<hierarchy><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">'
    '<node class="android.widget.Button" text="Continue" bounds="[40,300][1040,420]"'
    ' clickable="true" enabled="true"/>'
    '<node class="android.webkit.WebView" text="ad" bounds="[0,2100][1080,2300]"/>'
    '</node></hierarchy>')


class NoDevtoolsAdb:
    """A device whose WebView has debugging OFF: no devtools socket exists."""

    def __init__(self):
        self.taps = 0
        self.forwards = 0

    def shell(self, *args, **kw):
        if args[:1] == ("cat",):
            # /proc/net/unix with no webview_devtools_remote entry
            return ("Num RefCount Protocol Flags Type St Inode Path\n"
                    "0000 00000002 00000000 00010000 0001 01 12345 /dev/socket/x\n")
        if args[:1] == ("ps",):
            return f"USER PID PPID NAME\nu0_a1 4321 1 {PKG}\n"
        return ""

    def raw(self, *args, **kw):
        self.forwards += 1
        return ""

    def tap(self, *a):
        self.taps += 1


# ---- 1. the dominance gate --------------------------------------------- #
print("\n[dominance gate]")
check(wc.webview_frame(WEB_PAGE) == (0, 63, 1080, 2337),
      f"a full-screen web view is the page's frame ({wc.webview_frame(WEB_PAGE)})")
check(wc.webview_frame(NATIVE_WITH_BANNER) is None,
      "a small embedded web view does NOT make the page WebView-rendered")
check(wc.webview_frame("<hierarchy/>") is None,
      "no web view, no frame")

adb = NoDevtoolsAdb()
els, reason = wc.candidates(adb, PKG, NATIVE_WITH_BANNER)
check((els, reason) == ([], ""),
      "a native page never consults CDP at all (no reason, no attempt)")
check(adb.forwards == 0, "and no port is forwarded for it")

# ---- 2. the degradation ------------------------------------------------ #
print("\n[no devtools socket]")
adb2 = NoDevtoolsAdb()
els2, reason2 = wc.candidates(adb2, PKG, WEB_PAGE)
check(els2 == [], "no candidates are invented")
check(reason2 == "webview_not_debuggable",
      f"the reason is reported, not swallowed ({reason2!r})")
check(adb2.taps == 0,
      "and NOTHING is tapped — no coordinate-grid fallback, ever")

print("\n[through enumerate_actions]")
actions, web_reason = ce.enumerate_actions(
    WEB_PAGE, {"max_candidates_per_page": 8, "max_candidates_hub": 40},
    {}, NoDevtoolsAdb(), PKG)
check([a for a in actions if a["type"] == "tap"] == [],
      "the engine gets no tap candidates for the page")
check(web_reason == "webview_not_debuggable",
      "and the reason reaches the caller, which stamps it on the node so the "
      "page is not counted as an explored leaf")

# The native page must be unaffected by the whole code path.
n_actions, n_reason = ce.enumerate_actions(
    NATIVE_WITH_BANNER, {"max_candidates_per_page": 8}, {},
    NoDevtoolsAdb(), PKG)
check(len([a for a in n_actions if a["type"] == "tap"]) == 1 and n_reason == "",
      f"the native page keeps its own candidate and reports no reason "
      f"({len(n_actions)} action(s), reason={n_reason!r})")

# ---- 3. CSS -> device pixel mapping ------------------------------------ #
print("\n[rect mapping]")
frame = (0, 63, 1080, 2337)
data = {"dpr": 2.0, "u": "http://x/", "els": [
    {"t": "Discover", "g": "div", "i": 0, "x": 10, "y": 20, "w": 100, "h": 40},
    {"t": "Me", "g": "button", "i": 1, "x": 10, "y": 80, "w": 100, "h": 40},
    # scrolled far below the frame: must be dropped, not tapped over chrome
    {"t": "offscreen", "g": "div", "i": 0, "x": 10, "y": 5000, "w": 100, "h": 40},
]}
mapped = wc._to_elements(data, frame)
check(len(mapped) == 2,
      f"a rect outside the frame is dropped, not clipped into it ({len(mapped)})")
check(mapped[0]["text"] == "Me",
      "elements the DOM itself calls interactive are ordered first "
      f"(got {[m['text'] for m in mapped]})")
by_text = {m["text"]: m for m in mapped}
check(by_text["Discover"]["bounds"] == "[20,103][220,183]",
      f"CSS px are scaled by dpr and offset by the frame origin "
      f"({by_text['Discover']['bounds']})")
check(by_text["Discover"]["center"] == [120, 143],
      f"and the tap centre follows ({by_text['Discover']['center']})")
check(all(m.get("web") for m in mapped),
      "web-derived candidates are marked as such")

print()
print(f"{len(PASS)} passed, {len(FAIL)} failed")
if FAIL:
    for f in FAIL:
        print(f"  FAILED: {f}")
    sys.exit(1)
