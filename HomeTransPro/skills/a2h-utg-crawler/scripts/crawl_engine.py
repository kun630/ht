#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
crawl_engine.py — autonomous BFS crawler that builds a UTG.

Pipeline per the agreed design:
  * BFS by depth, grouped by parent page (one navigation per parent).
  * Navigation: full AutoGLM (decision 2). An optional free press-back probe
    runs first; AutoGLM is used when the probe fails to return to the parent.
  * After each candidate tap: light XML dump + page-signature dedup. New pages
    get a full capture (screenshot + scroll states); duplicates only record a
    UTG edge.
  * Anomaly hard-rules (external / permission / sensitive / text_input) are
    auto-dismissed when possible, else escalated to the main agent via files.
  * UTG is a networkx MultiDiGraph (utg_graph.UTG); state persists to
    utg.json + frontier.json for resume.

Runs as a long background process; the main agent watches escalation.json.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Optional

if sys.platform == "win32":
    # Use reconfigure (not TextIOWrapper replacement) to avoid double-wrapping
    # the same underlying buffer when page_capture is imported below.
    for _s in (sys.stdout, sys.stderr):
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")

import build_pages_json
import page_capture as pc
import webview_cdp
from utg_graph import UTG

SKILL_DIR = Path(__file__).resolve().parent.parent


def _expand_component(component: str) -> str:
    """Normalize an 'ActivityRecord{...}' component like 'pkg/.ui.Foo' (the
    shorthand relative class Android uses in that dump) to the fully-qualified
    'pkg/pkg.ui.Foo' form that mCurrentFocus uses. Without this, the same
    activity produces two different strings depending on which dumpsys command
    happened to answer, so page_signature()/focus_package() would treat one
    physical page as two different ones."""
    if "/" not in component:
        return component
    pkg, cls = component.split("/", 1)
    if cls.startswith("."):
        cls = pkg + cls
    return f"{pkg}/{cls}"


# ====================================================================== #
# ADB helpers (thin wrappers over page_capture's, with serial bound)
# ====================================================================== #
class Adb:
    def __init__(self, serial: Optional[str] = None):
        self.serial = serial
        self._dump_cache: Optional[tuple[float, str]] = None

    def shell(self, *args, timeout=15) -> str:
        # E4: any shell verb that isn't a known pure read may change what's on
        # screen (input tap/swipe/keyevent, am start/force-stop, monkey, pm
        # grant...), so drop the cached view tree. Defaulting to "invalidate"
        # for unknown verbs keeps the cache safe as this file grows.
        if args and str(args[0]) not in self._READONLY_SHELL:
            self._invalidate_dump()
        return pc.adb_shell(*args, serial=self.serial, timeout=timeout)

    def raw(self, *args, timeout=15) -> str:
        """An adb subcommand that is NOT `shell` (forward, forward --remove).

        Separate from `shell` because the view-tree cache invalidation there is
        keyed on shell verbs, and because a port forward changes nothing on
        screen — invalidating the cache for it would throw away a dump this
        very call is about to be used with.
        """
        return pc.adb(*args, serial=self.serial, timeout=timeout)

    def wait_idle(self):
        pc.adb_wait_idle(self.serial)

    def current_focus(self) -> str:
        out = self.shell("dumpsys", "window")
        # `dumpsys window` repeats "WINDOW MANAGER DISPLAY CONTENTS" once per
        # section it appears in — and on a device with an ANR in its history,
        # the FIRST occurrence is inside "WINDOW MANAGER LAST ANR", a frozen
        # snapshot from whenever that ANR happened (possibly hours/days ago),
        # not the live focus. Taking the first "mCurrentFocus" match there
        # permanently reads a stale launcher/whatever-was-focused-at-ANR-time
        # focus no matter how long we wait — the real live section (with the
        # actual current focus) comes LAST. Scan for the LAST match instead.
        line = ""
        for candidate in out.splitlines():
            if "mCurrentFocus" in candidate:
                line = candidate.strip()
        if line:
            # mCurrentFocus can legitimately read "null" for a brief window
            # during an animation/IME transition even though an activity is
            # fully resumed and on screen (a real Android quirk, not a sign
            # the app crashed or left focus). Fall back to the resumed-
            # activity component so callers don't misread this as off-package.
            if "null" in line.lower():
                resumed = self._resumed_component()
                if resumed:
                    return f"mCurrentFocus=Window{{0 0 {resumed}}}"
            return line
        return ""

    def _resumed_component(self) -> str:
        out = self.shell("dumpsys", "activity", "activities")
        for line in out.splitlines():
            if "mResumedActivity" in line or re.match(r"\s*ResumedActivity", line):
                m = re.search(r"ActivityRecord\{\S+\s+\S+\s+([^\s}]+)", line)
                if m:
                    return _expand_component(m.group(1))
        return ""

    # E4: short-lived view-tree cache.
    #
    # `uiautomator dump` costs 2.3-3.2s on a typical emulator — measured as the
    # single largest per-node cost (~25s of a 31.8s node), far above AutoGLM
    # navigation once E1 replay is on. Several dumps per node are taken with NO
    # intervening device action: e.g. _canonicalize_home checks the tree, then
    # the first replay hop dumps again to find its label; a verify dump is
    # followed by another read of the same screen. Those are literally the same
    # bytes fetched twice.
    #
    # Correctness rule: the cache is invalidated by ANY device mutation (tap /
    # swipe / long-press / back / text input / non-readonly shell), and expires
    # on a short TTL so a screen that changes on its own (Compose enter
    # animation, async list load) is never served stale. The TTL is measured
    # from when the dump COMPLETED, so two back-to-back dumps hit the cache
    # while a dump taken before a 1.5s settle does not.
    #
    # This is a pure read-cache: it can only ever return bytes that a real dump
    # would have returned at that moment, so no verification outcome changes.
    _DUMP_TTL_S = 1.2

    # Shell verbs that only READ device state and therefore must not invalidate.
    # Deliberately minimal: `pm grant` changes permissions (a permission dialog
    # can vanish), `content insert` writes media, `wm size` is read-only but
    # `wm` as a verb is not — so none of those are listed. Anything not here is
    # assumed to mutate, which is the fail-safe direction.
    _READONLY_SHELL = {"dumpsys", "cat", "getprop", "ls"}

    def _invalidate_dump(self) -> None:
        self._dump_cache = None

    @staticmethod
    def dump_is_corrupt(xml: str, for_label: str = "") -> bool:
        """True when a dump came back non-empty but DEGRADED.

        _adb_dump_raw returns its `last_corrupt` best-effort tree (non-empty,
        containing U+FFFD) when every retry read garbled bytes. That tree sails
        past a plain `if not xml` check, so callers that then look for a label
        in it report `label-not-found` for a screen they never actually read —
        measured on this app: `label-not-found:菜单` on nodes whose log line was
        preceded by a corrupt-dump WARN, while a clean dump of that same screen
        finds 菜单 at (73,136). Misclassifying a capture failure as a missing
        anchor sends the whole node down the wrong diagnosis (and hides a
        flaky-dump problem behind an apparent static-label problem), so callers
        that care about the DIFFERENCE must ask this, not just truthiness.
        CJK labels are the ones that break: U+FFFD replaces the multi-byte
        characters first, so the tree still parses and still has the right
        shape — only the text is gone.

        `for_label` makes the verdict RELATIVE to what the caller needs, which is
        the only question that matters. A bare "contains U+FFFD anywhere" test
        over-fires badly: some app strings are simply not encodable by uiautomator
        and come back mangled on EVERY dump — a fixed property of that screen, not
        a transient read, so the retry in _adb_dump_raw can never clear it.
        Measured on the SuvineMusicX 08007 run, the About page's ICP registration
        line (`沪<?>ICP<?>备<?>2023002820<?>号`) is one decorative TextView out of
        13 texts with every other CJK label intact, yet it aborted deterministic
        replay on 7 nodes (DEV, SKY, UPDATE_SOFTWARE, DEVELOPER_REPORT...) and
        forced each onto the far more expensive AutoGLM path — while the label
        each hop actually needed sat there readable.

        Note it is NOT enough to scope by a node attribute (`clickable`, or even
        find_label_center's own `enabled`): the ICP line is `clickable="false"`
        but `enabled="true"`, so an attribute rule either still over-fires or
        starts missing genuinely-mangled tap targets. What makes mangling harmful
        is that it ate the text the caller is looking for — and mangled text can
        never spuriously MATCH a clean label, only hide one. So: if the label was
        found, the mangling is irrelevant no matter where it sits; if it was not
        found and the tree carries mangling, that is a plausible cause and the
        caller must not report `label-not-found`. With no label supplied, fall
        back to the conservative any-mangling answer.
        """
        if not xml or "�" not in xml:
            return False
        if for_label and find_label_center(xml, [for_label]):
            return False
        return True

    def dump_xml(self, allow_cache: bool = True) -> str:
        now = time.time()
        cached = getattr(self, "_dump_cache", None)
        if allow_cache and cached and (now - cached[0]) < self._DUMP_TTL_S:
            return cached[1]
        xml = pc._adb_dump_xml_quick(serial=self.serial)
        # Only cache a GOOD dump. Two kinds must never be cached:
        #  - empty (all dump attempts failed) — caching it turns one transient
        #    failure into several;
        #  - a best-effort CORRUPT tree (_adb_dump_raw returns `last_corrupt`,
        #    which is non-empty, when every retry came back with U+FFFD). That
        #    is already a degraded read; serving it again from cache would
        #    spread one bad dump across the verify + capture of the same node.
        # No label is known at cache time, so this stays the conservative
        # any-mangling test (dump_is_corrupt with no for_label). Declining to
        # cache a cosmetically-mangled tree costs one extra dump; serving a
        # genuinely degraded one from cache would spread it across a node's
        # verify AND capture. Usability is decided per-hop by the callers that
        # DO know their label.
        if xml and not Adb.dump_is_corrupt(xml):
            self._dump_cache = (time.time(), xml)
        else:
            self._dump_cache = None
        return xml

    def tap(self, x: int, y: int):
        self.shell("input", "tap", str(x), str(y))

    def long_press(self, x: int, y: int, ms: int = 800):
        self.shell("input", "swipe", str(x), str(y), str(x), str(y), str(ms))

    def swipe(self, start: tuple[int, int], end: tuple[int, int], ms: int = 450):
        self.shell("input", "swipe", str(start[0]), str(start[1]),
                   str(end[0]), str(end[1]), str(ms))

    def type_text(self, text: str):
        # adb input text is reliable for ASCII probe strings; configs should
        # keep crawl input text ASCII and non-sensitive.
        safe = (text or "").replace(" ", "%s")
        self.shell("input", "text", safe)

    def back(self):
        self.shell("input", "keyevent", "KEYCODE_BACK")

    def input_active(self) -> bool:
        out = self.shell("dumpsys", "input_method", timeout=10)
        return any(re.search(p, out) for p in
                   (r"mInputShown=true", r"mIsInputShown=true",
                    r"isInputViewShown=true"))

    def focus_package(self, focus: str) -> str:
        m = re.search(r"\b([a-zA-Z][\w.]+)/", focus or "")
        return m.group(1) if m else ""


# ====================================================================== #
# Page signature: activity + content-aware hash.
#
# Compose-based, single-Activity apps use one Activity for all screens and
# expose near-identical view trees (ComposeView/View/TextView with empty
# resource-ids). A pure structural hash (class+rid) collapses distinct
# screens into one signature. We now include stable text tokens
# — content-desc strings and short text labels from leaf nodes — so that
# "专辑" list, "歌单" list, and "设置" page all get distinct signatures.
#
# Dynamic tokens excluded to keep dedup stable across visits:
#   - Timestamps, play-position numbers (pure digit strings)
#   - Song titles / artist names (vary with library content)
#   - The currently-playing track text (changes on next song)
#
# We keep: menu/tab/button labels, section headings, icon descriptions.
# Heuristic: if a text token appears in content-desc OR is short (≤20
# chars) AND non-numeric, it is a stable UI label worth hashing.
# ====================================================================== #
_DYNAMIC_RE = re.compile(r"^\d[\d:./\s]*$")   # pure numbers / timestamps
# A label token containing ANY digit is treated as a live/volatile value, not a
# page-identity anchor: temperatures ("15°"), measurements ("5 km/h",
# "1015 hpa"), counts ("3 songs"), percentages ("0%"), timestamps ("04:00"),
# and "Feels like 16°"-style content all carry digits and change per visit or
# per data-fetch, whereas real page identifiers — titles, tab labels, section
# headings, icon descriptions ("Settings", "Wind", "专辑", "Select language") —
# essentially never contain a digit. Excluding digit-bearing tokens keeps the
# signature stable across re-visits of one page while preserving the label
# tokens that distinguish genuinely different pages. Generic Android fact, no
# app-specific strings. (Broader than _DYNAMIC_RE, which only caught tokens that
# were ENTIRELY numeric; "Feels like 16°" slips through that but not this.)
_VOLATILE_RE = re.compile(r"\d")

def _is_collection_class(cls: str) -> bool:
    """True if a node's class is a scrollable list/grid container (see
    _COLLECTION_HINT). Shared by page_signature and data_state_marker so the
    "what counts as a collection" rule lives in one place."""
    c = (cls or "").lower()
    return any(h in c for h in _COLLECTION_HINT)

# How many leading in-collection text nodes feed the signature. Small on purpose:
# enough to carry a dialog/sheet heading (which sits at the top of its scrollable
# root), few enough that a list's volatile per-visit rows further down still don't
# split one page across several signatures.
_LEAD_TOKENS_IN_COLLECTION = 3


def page_signature(focus: str, xml_content: str) -> str:
    m = re.search(r"([\w.]+)/([\w.$]+)", focus or "")
    activity = f"{m.group(1)}/{m.group(2)}" if m else "unknown"
    struct_keys: set = set()
    label_tokens: set = set()
    try:
        root = ET.fromstring(xml_content) if xml_content.strip() else None
    except ET.ParseError:
        root = None

    # Walk recursively, tracking whether we are INSIDE a scrollable collection.
    # A list/grid's item children vary per visit (different songs, timestamps,
    # "Now" cards, live values) — hashing them splits ONE physical page into
    # several signatures, so bridge_signature() fails to re-recognise a revisit
    # and the explorer mints phantom dynamic-only nodes for it. Page-identifying
    # chrome (toolbars, tab bars, headers, action buttons) always lives OUTSIDE
    # the collection, so excluding collection *descendants* collapses re-visits
    # of one page to one signature while keeping genuinely distinct pages
    # distinct. The collection container node itself still contributes (its
    # presence/id is stable); only its item subtree is skipped. Generic: uses
    # the same _COLLECTION_HINT class set as data_state_marker, no app strings.
    # Leading text found INSIDE a collection, in document order. See the
    # _LEAD_TOKENS_IN_COLLECTION comment below for why this exists.
    lead_tokens: list = []

    def _walk(node, in_collection: bool) -> None:
        cls = node.get("class", "")
        rid = node.get("resource-id", "")
        cd  = node.get("content-desc", "").strip()
        txt = node.get("text", "").strip()
        if not in_collection:
            struct_keys.add((cls, rid, bool(cd)))
            for token in (cd, txt):
                if token and len(token) <= 20 and not _VOLATILE_RE.search(token):
                    label_tokens.add(token)
        elif len(lead_tokens) < _LEAD_TOKENS_IN_COLLECTION:
            # The exclusion above assumes page-identifying chrome lives OUTSIDE
            # any collection — true of a View-based toolbar, but NOT of a Compose
            # dialog/sheet, whose root is itself commonly a scrollable column. For
            # those, EVERY text node is "inside a collection", so the signature saw
            # no labels at all and every such overlay hashed identically — a whole
            # family of distinct dialogs collapsing onto one signature, which then
            # reads as "this node landed on a page another node already claimed".
            #
            # Taking only the FIRST few tokens keeps the original intent: a list's
            # volatile per-visit rows are further down, while a dialog's heading is
            # at the top. So re-visits of one page still collapse to one signature,
            # but two different dialogs no longer do.
            if txt and len(txt) <= 20 and not _VOLATILE_RE.search(txt):
                lead_tokens.append(txt)
        child_in_collection = in_collection or _is_collection_class(cls)
        for child in node:
            _walk(child, child_in_collection)

    if root is not None:
        _walk(root, False)
    struct_part = "|".join(sorted(f"{c}~{r}~{d}" for c, r, d in struct_keys))
    label_part  = "|".join(sorted(label_tokens))
    # Order-preserving (a heading's POSITION is part of what identifies it) and
    # kept in a separate field so it can never collide with label_part.
    lead_part = "|".join(lead_tokens)
    combined = f"{struct_part}###{label_part}###{lead_part}"
    digest = hashlib.md5(combined.encode("utf-8")).hexdigest()[:12]
    return f"{activity}|{digest}"


# Scrollable-collection container classes common to View + Compose apps. Used
# by data_state_marker to tell an empty list from a populated one structurally
# (no app strings): a collection with >0 item children => populated.
_COLLECTION_HINT = ("recyclerview", "listview", "gridview", "lazycolumn",
                    "lazyverticalgrid", "lazyrow", "scrollview", "viewpager")


def data_state_marker(xml_content: str) -> str:
    """Return "populated" or "empty" for a view tree, structurally (no text /
    app strings). A screen is "populated" if it contains a scrollable
    collection container that itself has at least one child node — the generic
    signature of a list/grid with items. Otherwise "empty". This lets the
    engine distinguish the two data-state variants (`#empty` / `#populated`) of
    one physical route, which page_signature alone cannot (both hash to the
    same structure). Best-effort: an unparseable tree returns "empty"."""
    try:
        root = ET.fromstring(xml_content) if xml_content.strip() else None
    except ET.ParseError:
        root = None
    if root is None:
        return "empty"
    for node in root.iter("node"):
        cls = (node.get("class", "") or "").lower()
        if any(h in cls for h in _COLLECTION_HINT):
            # A collection node with any child <node> => it has items.
            if len(list(node)) > 0:
                return "populated"
    return "empty"


def variant_can_infer_from_base(variant: str, base_reached: bool,
                                live_populated: bool) -> bool:
    """B5: pure decision for whether a `#empty`/`#populated` data-state variant
    node can have its capture inferred from its already-visited base route,
    rather than requiring its own (impossible — data-variant edges have no
    on-screen tap anchor at all) navigation attempt.

    The rule: the base must already be reached, AND the device's CURRENT live
    content state must match what this variant represents. Deliberately NOT
    conditioned on what data_state was recorded when the base was originally
    captured — a base first visited while the device happened to be empty, and
    later found (by a fresh content probe) to still be empty, is exactly as
    good evidence for the `#empty` variant as a base that was captured in that
    state to begin with. Requiring an exact historical match instead of a
    live-state check made the `#empty`/`#populated` variant unreachable
    whenever the base's very first visit didn't happen to occur in that
    specific state — which on a real device is common (P0_fresh runs before
    any content is pushed, P1_content runs after, and a base route only gets
    ONE canonical visit in the guided crawl).

    Extracted as a standalone pure function (no adb, no self) so it is
    directly unit-testable without a live device or a full CrawlEngine."""
    wants_populated = (variant == "populated")
    return bool(base_reached) and (live_populated == wants_populated)


# Framework resource-ids / classes that a modal overlay (dialog / bottom sheet /
# popup menu) puts in the view tree — the standard AndroidX/Material container
# ids and window classes, NOT any app's own ids. Presence of one is structural
# proof that SOME modal layer is on screen: a bottom sheet
# (`design_bottom_sheet` + its `coordinator`/`touch_outside` scrim), an AlertDialog
# (`parentPanel`/`buttonPanel`/`alertTitle`), or a popup/context menu
# (`PopupWindow`, `popup`, `MenuPopup`, `content` inside a `ListMenuItemView`).
_MODAL_MARKERS = (
    "design_bottom_sheet", "touch_outside",           # Material bottom sheet
    "parentpanel", "buttonpanel", "alerttitle",        # AlertDialog
    "popupwindow", "menupopupwindow", "listmenuitemview",  # popup / context menu
)


def modal_overlay_present(xml_content: str, screen_size: tuple[int, int] | None = None) -> bool:
    """True when the view tree contains a framework modal container (dialog /
    bottom sheet / popup menu). Purely structural — matches standard AndroidX /
    Material resource-ids and window classes, never an app string. Used to give
    a title-less overlay node (a bottom sheet with no heading text) positive
    STRUCTURAL evidence of arrival that a plain 'left home' signal can't.

    Second, marker-free signal (checked when `screen_size` is supplied): a
    Compose `Dialog()` opens its OWN floating window (a separate PopupWindow-
    backed surface, smaller than the display), and `uiautomator dump` only
    captures the topmost window — so the whole XML's own bounding extent comes
    out smaller than the device's real screen size. A pure-Compose app (no
    Material/AndroidX dialog widgets at all) never emits any `_MODAL_MARKERS`
    string, which made every dialog/sheet/menu node on such an app fail this
    check even when genuinely on screen (measured on SuvineMusicX: ScanningDialog,
    AddToPlaylistDialog, NewPlaylistDialog all rendered as a sub-screen-bounds
    window with matching title text, yet were rejected `overlay-dismissed` for
    lack of a framework marker that this UI stack simply never produces). A
    full-screen dialog/sheet (bounds == device screen) gives no such signal and
    still relies on the marker check above — this only helps size-inset overlays."""
    blob = (xml_content or "").lower()
    if any(m in blob for m in _MODAL_MARKERS):
        return True
    if screen_size:
        try:
            root = ET.fromstring(xml_content) if (xml_content or "").strip() else None
        except ET.ParseError:
            root = None
        if root is not None:
            max_x = max_y = 0
            for node in root.iter("node"):
                nums = re.findall(r"\d+", node.get("bounds", ""))
                if len(nums) == 4:
                    _x1, _y1, x2, y2 = map(int, nums)
                    max_x, max_y = max(max_x, x2), max(max_y, y2)
            dw, dh = screen_size
            if max_x and max_y and dw and dh:
                # Require a real inset on BOTH axes (not just one) so a page
                # that's merely shorter than the display for unrelated reasons
                # (e.g. no bottom nav bar drawn) doesn't false-positive.
                if max_x < dw * 0.98 and max_y < dh * 0.98:
                    return True
    return False


def _check_invariant(expected: dict, xml: str) -> str:
    """Judge a captured page against a static node's `expected` identity block.

    Returns one of:
      "mismatch" — a `must_not_contain` token IS present (decisive: wrong page),
                   OR STRONG title/must_contain constraints exist and NONE match.
      "match"    — a STRONG title_any / must_contain_any token IS present:
                   decisive proof of the RIGHT page.
      "weak"     — no strong token exists, but a WEAK hint_any token is present.
                   Suggestive, NOT confirmation — the caller must keep looking for
                   stronger evidence and must NOT record a reach on this alone.
      "unknown"  — no usable signal: block empty, or only weak hint_any tokens
                   exist and none are present (inconclusive → caller falls
                   through to keyword/focus-class/home-signature evidence).

    STRONG vs WEAK: `title_any`/`must_contain_any` are tokens that actually
    render ON the arrived page (its own title/heading) — a real page identity, so
    their absence when present is decisive proof of a wrong page. `hint_any`
    holds inbound TRIGGER labels (the tap text that led here); those usually but
    NOT always echo on the destination (a gear "button settings" arrives at
    "Settings"; an icon-only "button searchable" arrives on a sheet showing that
    phrase nowhere). A trigger label is therefore a positive hint, never a veto:
    its absence must NOT reject a correct arrival on an icon-only/title-less page.

    Why a present hint is ALSO not a confirmation: a trigger label is by
    definition text that renders on the page you came FROM. If navigation never
    left that page (or landed on any sibling that happens to show the same row
    label), the hint still matches — on the WRONG page. Treating that as
    "match" is how a title-less route whose only tokens were two inbound tap
    labels got recorded reached against a completely different screen. Since
    `hint_any` is populated precisely when the node has NO title of its own,
    this failure mode is silent: there is no strong token to contradict it.
    Hence "weak" — a hint can support other evidence, never stand alone.

    Why both directions: a positive-only check can't catch AutoGLM landing on a
    look-alike page, and a negative-only check can't confirm the right one. The
    static side emits whichever it can resolve; we use what's there."""
    if not expected or not xml:
        return "unknown"
    blob = xml
    # Decisive negative: a token that must NOT appear on this page is present.
    for tok in expected.get("must_not_contain", []) or []:
        if tok and tok in blob:
            return "mismatch"
    strong = (list(expected.get("title_any", []) or [])
              + list(expected.get("must_contain_any", []) or []))
    strong = [t for t in strong if t]
    if strong:
        if any(tok in blob for tok in strong):
            return "match"
        # We had STRONG (on-page title) expectations and NONE matched -> wrong page.
        return "mismatch"
    # No strong identity token — only weak trigger hints, if any. A present hint
    # is SUGGESTIVE ("weak"), never confirmation: it renders on the page we came
    # FROM, so it also matches when navigation never left. An absent hint stays
    # inconclusive (NOT a wrong-page veto). Either way the caller falls through
    # to stronger evidence instead of recording a reach here.
    hints = [t for t in (expected.get("hint_any", []) or []) if t]
    if hints and any(tok in blob for tok in hints):
        return "weak"
    return "unknown"


# Generic chrome vocabulary for _pick_collection_item's exclusion filter —
# English only by default since it's app-agnostic; override per-app via
# config.json's crawl.player_chrome_labels for apps whose UI language or
# control wording isn't covered (e.g. a specific app's own CJK strings).
_DEFAULT_CHROME_LABELS = [
    "menu", "more", "back", "search", "settings", "scan", "sort",
    "play", "pause", "next", "previous", "media router", "queue",
]

# Tokens marking a TRANSIENT surface (an expanded panel, a queue/list overlay, a
# drawer) that a single-Activity app may restore after relaunch, leaving the next
# navigation to start from the wrong place. Default is generic English chrome
# vocabulary: an app's OWN wording belongs in `crawl.nonroot_tokens`, generated
# per project by `nonroot_tokens.py` (see SKILL.md). Never extend this list with
# one app's strings — that is exactly what the config key is for.
#
# Safe to get wrong in either direction, which is why a config default suffices:
# a missing token means one un-dismissed overlay (the structural test below still
# stops the loop), and a spurious token costs at most one BACK, because
# `_canonicalize_home` treats "BACK did not change the visible token set" as
# proof the surface is not dismissible.
_DEFAULT_NONROOT_TOKENS = [
    "play queue", "queue", "now playing", "sleep timer", "navigation drawer",
]

_CODE_NAME_RE = re.compile(r"(Dialog|Screen|Activity|Sheet|Menu|Fragment|MP)$")

def _is_code_name(kw: str) -> bool:
    """True when a keyword is a code-level symbol (class/route name) rather than
    a real on-screen label — i.e. the static pass found no UI text and fell back
    to _humanise(node_id). Such keywords can never match the runtime view tree,
    so verification must use a structural signal instead of string matching."""
    if not kw:
        return True
    if any("一" <= c <= "鿿" for c in kw):
        return False  # contains CJK -> a real Chinese label
    if _CODE_NAME_RE.search(kw):
        return True
    if kw.isupper() or "_" in kw:
        return True
    # CamelCase ascii identifier (e.g. AnnualReportMP, DevScreen)
    if re.match(r"^[A-Za-z][A-Za-z0-9]*$", kw) and any(c.isupper() for c in kw[1:]):
        return True
    # Multi-word all-ASCII TitleCase (e.g. "Album Content", "Mini Player") — the
    # humanised/de-camel'd shape of a code node id with no real edge label. A
    # real ASCII on-screen label in a CJK app rarely capitalises every word, so
    # treat as a code name (can't match the runtime view tree literally).
    words = kw.split()
    if len(words) >= 2 and all(re.match(r"^[A-Z][A-Za-z0-9]*$", w) for w in words):
        return True
    return False


def page_title(focus: str, candidates: list) -> str:
    m = re.search(r"/([\w.$]+)", focus or "")
    act = m.group(1).split(".")[-1] if m else "page"
    return act


def _salient_texts(xml_content: str) -> tuple[list[str], list[str]]:
    """Return (top_texts, all_texts): short, non-dynamic text/content-desc
    labels from the page. top_texts are those in the upper ~18% of the screen
    (likely toolbar titles / headers); all_texts is every salient label in
    top-to-bottom order. Used to name a page when the tapped label is generic.
    """
    try:
        root = ET.fromstring(xml_content) if xml_content.strip() else None
    except ET.ParseError:
        root = None
    if root is None:
        return [], []
    max_y = 0
    items: list[tuple[int, str]] = []   # (y_top, text)
    for node in root.iter("node"):
        b = re.findall(r"\d+", node.get("bounds", ""))
        if len(b) != 4:
            continue
        _x1, y1, _x2, y2 = map(int, b)
        max_y = max(max_y, y2)
        txt = (node.get("text", "").strip() or node.get("content-desc", "").strip())
        if txt and len(txt) <= 16 and not _DYNAMIC_RE.match(txt):
            items.append((y1, txt))
    if not items:
        return [], []
    items.sort(key=lambda it: it[0])
    top_cut = max_y * 0.18 if max_y else 0
    top_texts = [t for (y, t) in items if y <= top_cut]
    all_texts = [t for (_y, t) in items]
    return top_texts, all_texts


# A WebView-rendered page (hybrid stack: uni-app/DCloud mini-program, Cordova,
# any embedded web UI) publishes its own route in the WebView node's `text`
# attribute — `pages/index/index[1]`, `pages/moments/release-page[2]`. That is
# the page's real identity, and it is the ONLY identity such a screen has: its
# Activity is one shared host for the whole runtime, and its accessibility tree
# carries no title chrome. Framework class name + the attribute the framework
# itself sets; nothing app-specific.
_WEBVIEW_CLASS = "android.webkit.WebView"
_WEB_ROUTE_RE = re.compile(
    r'class="android\.webkit\.WebView"[^>]*?\btext="([^"]+)"'
    r'|\btext="([^"]+)"[^>]*?class="android\.webkit\.WebView"')


def webview_route(xml_content: str) -> str:
    """The route/URL a WebView-rendered page reports for itself, or "".

    Only consulted when the page IS WebView-dominated, so a native page that
    happens to embed a small web view keeps its native identity.
    """
    if not xml_content or _WEBVIEW_CLASS not in xml_content:
        return ""
    try:
        root = ET.fromstring(xml_content)
    except ET.ParseError:
        return ""
    best = ""
    for node in root.iter("node"):
        if node.get("class") != _WEBVIEW_CLASS:
            continue
        txt = (node.get("text") or "").strip()
        if txt and len(txt) > len(best):
            best = txt
    return best[:60]


def semantic_page_name(focus: str, xml_content: str, entry_label: str = "") -> str:
    """Human-meaningful page name derived after capture.

    Priority:
      0) the route a WebView-rendered page reports for itself — it OUTRANKS the
         tapped label, because inside a hybrid runtime the label is actively
         wrong: the runtime owns its own navigation, so the screen on display is
         very often not the one the tapped native control names. Measured on one
         app: 7 mini-program routes, every one titled after an unrelated native
         control ("create album" for a flight-booking list, "report" for a
         moments composer). A wrong name reads as resolved, which is worse than
         no name;
      1) the tapped label that led here, if it is human-meaningful
         (not a bare class like 'android.view.View', not a number/timestamp);
      2) a header/title text from the top of the page;
      3) the first salient text anywhere on the page;
      4) the activity short name as a last resort.
    """
    route = webview_route(xml_content)
    if route:
        return route[:30]
    el = (entry_label or "").strip()
    is_generic = (
        not el
        or el.lower() in {"unlabeled"}
        or el.lower().startswith("android.")
        or "." in el and el.split(".")[0] in {"android", "androidx"}
        or bool(_DYNAMIC_RE.match(el))
    )
    top_texts, all_texts = _salient_texts(xml_content)
    m = re.search(r"/([\w.$]+)", focus or "")
    act = m.group(1).split(".")[-1] if m else "page"
    if not is_generic:
        name = el
    elif top_texts:
        name = top_texts[0]
    elif all_texts:
        name = all_texts[0]
    else:
        name = act
    return name[:30]


def is_generic_label(label: str) -> bool:
    el = (label or "").strip()
    low = el.lower()
    return (
        not el
        or low in {"unlabeled", "android.view.view", "view"}
        or low.startswith("android.")
        or "." in el and el.split(".")[0] in {"android", "androidx"}
        or bool(_DYNAMIC_RE.match(el))
    )


# ====================================================================== #
# Anomaly detection (hard rules) + handling
# ====================================================================== #
def xml_text_blob(xml_content: str) -> str:
    parts = []
    try:
        root = ET.fromstring(xml_content) if xml_content.strip() else None
    except ET.ParseError:
        root = None
    if root is not None:
        for node in root.iter("node"):
            for k in ("text", "content-desc"):
                v = node.get(k, "")
                if v:
                    parts.append(v)
    return " ".join(parts).lower()


def detect_anomaly(adb: Adb, focus: str, xml_content: str, package: str,
                   anomaly_cfg: dict, candidate_label: str = "") -> Optional[str]:
    """Return anomaly reason ('external'|'permission'|'sensitive'|'text_input') or None."""
    fpkg = adb.focus_package(focus)
    # external app / browser / dialer
    if fpkg and package and fpkg != package and "PopupWindow" not in (focus or ""):
        if fpkg in anomaly_cfg.get("permission_dialog_packages", []):
            return "permission"
        return "external"
    # candidate label itself is a sensitive entry (high precision)
    label = (candidate_label or "").lower()
    for term in anomaly_cfg.get("sensitive_terms", []):
        if term.lower() in label:
            return "sensitive"
    # landing-page ACTIVITY name is a sensitive flow (e.g. UserLoginActivity,
    # PaymentActivity). Matches even when the candidate label was innocuous —
    # this is the common "tap a feature on a logged-out app -> login wall" case.
    focus_low = (focus or "").lower()
    for kw in anomaly_cfg.get("sensitive_activity_keywords", []):
        if kw.lower() in focus_low:
            return "sensitive"
    # login-wall heuristic: landing page text is dominated by login/auth terms
    blob = xml_text_blob(xml_content)
    if blob:
        hits = [t for t in anomaly_cfg.get("login_wall_terms", []) if t.lower() in blob]
        if len(hits) >= anomaly_cfg.get("login_wall_min_hits", 2):
            return "sensitive"
    # text input flow opened
    if adb.input_active():
        return "text_input"
    return None


def find_label_center(xml_content: str, labels: list[str]) -> Optional[tuple]:
    """Find a clickable element whose text/content-desc matches any label."""
    try:
        root = ET.fromstring(xml_content) if xml_content.strip() else None
    except ET.ParseError:
        return None
    if root is None:
        return None
    low = [l.lower() for l in labels]
    for node in root.iter("node"):
        if node.get("enabled") != "true":
            continue
        blob = f"{node.get('text','')} {node.get('content-desc','')} {node.get('resource-id','')}".lower()
        if any(l in blob for l in low):
            c = pc.parse_bounds_center(node.get("bounds", ""))
            if c:
                return c
    return None


def try_auto_dismiss(adb: Adb, reason: str, xml_content: str,
                     package: str, anomaly_cfg: dict) -> bool:
    """Attempt to clear an anomaly without escalation. Returns True if back in app."""
    if reason == "permission":
        c = find_label_center(xml_content, anomaly_cfg.get("permission_deny_labels", []))
        if c:
            adb.tap(*c)
        else:
            adb.back()
    elif reason == "text_input":
        adb.back()
    elif reason == "external":
        # try in-app close buttons first, then back
        c = find_label_center(xml_content, anomaly_cfg.get("auto_dismiss_labels", []))
        if c:
            adb.tap(*c)
        else:
            adb.back()
    else:
        return False
    time.sleep(1.0)
    return adb.focus_package(adb.current_focus()) == package


# ====================================================================== #
# Escalation: write request, poll for the main agent's decision file.
# ====================================================================== #
def escalate(workspace: Path, payload: dict, poll_seconds: int) -> dict:
    req = workspace / "escalation.json"
    resp = workspace / "escalation_response.json"
    if resp.exists():
        resp.unlink()
    req.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n[ESCALATION] waiting for main agent decision: {payload.get('reason')}")
    print(f"  context: {payload.get('focus','')}")
    while True:
        if resp.exists():
            try:
                decision = json.loads(resp.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                time.sleep(poll_seconds)
                continue
            resp.unlink()
            req.unlink(missing_ok=True)
            print(f"[ESCALATION] decision = {decision.get('action')}")
            return decision
        time.sleep(poll_seconds)


# ====================================================================== #
# Candidate enumeration (reuse page_capture's clickable extractor)
# ====================================================================== #
def elem_identity(elem: dict) -> tuple:
    """THE identity of a clickable element within one page.

    One definition, shared by every stage that has to answer "is this the same
    control I already have?" — enumeration (`enumerate_candidates`) and the
    already-tapped set inside `_bounded_explore`. They used to DISAGREE:
    enumeration keyed on (resource-id, text, content-desc, class) while
    `_bounded_explore._elem_key` keyed on **resource-id alone**. Any list built
    from one item layout — RecyclerView, ListView, a launcher grid — gives every
    row the same resource-id, so enumeration correctly saw N distinct rows and
    the tap loop then collapsed all N into one. Worse, the collapse happened
    before the budget was charged and printed nothing, so a page whose entire
    feature grid was never touched reported as fully explored. Measured on one
    app: a 20-item launcher grid (every item `.../cl_root`, distinct labels,
    each opening its own page) yielded exactly ONE tap and two edges.

    text / content-desc belong to the identity because on a list row they are
    the only thing that differs; `bounds` is the identity only when there is no
    semantic key at all. `long-clickable` is deliberately NOT part of it —
    `get_clickable_elements` emits a tap row and a long-press row for the same
    node, and long-press discovery is a separate bounded pass with its own
    `longpress_rows_max`; folding those rows into the tap stream would spend the
    tap budget on work that pass already does.
    """
    rid = elem.get("resource-id") or ""
    txt = elem.get("text") or ""
    cd = elem.get("content-desc") or ""
    cls = elem.get("class") or ""
    if rid or txt or cd:
        return (rid, txt, cd, cls)
    return (cls, elem.get("bounds") or "")


def dedup_elems(elems, limit: int = 0) -> list[dict]:
    """Distinct clickable elements, in document order, by `elem_identity`.

    Shared by enumeration and by the scroll-merged candidate list a capture
    already recorded, so both are reduced by the SAME rule.
    """
    seen = set()
    out = []
    for elem in elems:
        if not elem.get("center"):
            continue
        key = elem_identity(elem)
        if key in seen:
            continue
        seen.add(key)
        out.append(elem)
        if limit > 0 and len(out) >= limit:
            break
    return out


def enumerate_candidates(xml_content: str, limit: int) -> list[dict]:
    return dedup_elems(pc.get_clickable_elements(xml_content), limit)


def candidate_label(elem: dict) -> str:
    return (elem.get("text") or elem.get("content-desc")
            or elem.get("resource-id") or elem.get("class") or "unlabeled")


def action_label(action: dict) -> str:
    if "label" in action and action["label"]:
        return action["label"]
    elem = action.get("elem") or {}
    return candidate_label(elem)


def normalize_action_item(item: dict) -> dict:
    """Accept legacy frontier items ({elem}) and new action items."""
    if "action" in item:
        action = dict(item["action"])
        if "label" not in action:
            action["label"] = action_label(action)
        return action
    elem = item.get("elem", {})
    typ = "long_press" if elem.get("long-clickable", False) else "tap"
    return {"type": typ, "label": candidate_label(elem), "elem": elem}


def _screen_size_from_xml(xml_content: str) -> tuple[int, int]:
    max_x = max_y = 0
    try:
        root = ET.fromstring(xml_content) if xml_content.strip() else None
    except ET.ParseError:
        root = None
    if root is not None:
        for node in root.iter("node"):
            nums = re.findall(r"\d+", node.get("bounds", ""))
            if len(nums) == 4:
                _x1, _y1, x2, y2 = map(int, nums)
                max_x = max(max_x, x2)
                max_y = max(max_y, y2)
    return max(max_x, 1080), max(max_y, 1920)


# ── Icon-only control rewriting ──────────────────────────────────────────────
# A control that renders as an ICON carries its label only in `content-desc`;
# `text` is empty, so the label exists in the accessibility tree and NOWHERE on
# screen. `operation_text()` emits 点击「X」 for it, and a multimodal agent is then
# hunting a string that is not drawn anywhere — it can only guess.
#
# Whether a control is text or icon is a RUNTIME property (the same Compose
# source can collapse to an icon on a narrow screen), which is why this lives
# here and not in the static side: measured on one app, only 1 of 215 static
# edges carried `icon_only`, while the device view tree showed several toolbar
# controls (both Button and ImageView, content-desc only) as pure icons. The
# view tree is the ground truth.
#
# Generic: keys off `text==""` + non-empty `content-desc` + `clickable`, and
# derives position from `bounds` geometry. No app vocabulary, no per-app table.

# 3x3 positional vocabulary. Index = (row, col) of the control's centre.
_POSITION_WORDS = (
    ("左上角",   "顶部中间", "右上角"),
    ("左侧中部", "屏幕中间", "右侧中部"),
    ("左下角",   "底部中间", "右下角"),
)


def _position_phrase(bounds: str, screen: tuple[int, int]) -> str:
    """Human positional description for a control, from its bounds centre.

    Pure geometry over the 3x3 grid — the same phrase vocabulary works for any
    app on any screen size, since it is normalised by the screen dimensions.
    Returns "" when bounds are unparseable (caller then omits the position)."""
    nums = re.findall(r"\d+", bounds or "")
    if len(nums) != 4:
        return ""
    x1, y1, x2, y2 = map(int, nums)
    w, h = screen
    if w <= 0 or h <= 0:
        return ""
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    col = 0 if cx < w / 3.0 else (1 if cx < 2 * w / 3.0 else 2)
    row = 0 if cy < h / 3.0 else (1 if cy < 2 * h / 3.0 else 2)
    return _POSITION_WORDS[row][col]


def icon_only_controls(xml_content: str) -> dict[str, str]:
    """Map {content-desc: position phrase} for every pure-icon clickable control
    on the current screen.

    "Pure icon" = clickable, non-empty `content-desc`, and empty `text`. A
    control with BOTH text and content-desc is excluded: its label really is on
    screen, so the literal tap instruction is already correct and rewriting it
    would add noise.

    A desc appearing MORE THAN ONCE on this screen maps to "" (no position). One
    label naming several controls makes the position meaningless — measured, one
    app had one desc naming a per-row context button repeated down a whole list, so
    any single coordinate would be wrong for all but one of them. "It is an icon"
    survives; "where" does not."""
    out: dict[str, str] = {}
    seen_twice: set[str] = set()
    try:
        root = ET.fromstring(xml_content) if (xml_content or "").strip() else None
    except ET.ParseError:
        root = None
    if root is None:
        return out
    screen = _screen_size_from_xml(xml_content)
    for node in root.iter("node"):
        if node.get("clickable") != "true":
            continue
        if (node.get("text") or "").strip():
            continue          # label is on screen — literal tap is fine
        desc = (node.get("content-desc") or "").strip()
        if not desc:
            continue
        if desc in out:
            seen_twice.add(desc)
            continue
        out[desc] = _position_phrase(node.get("bounds", ""), screen)
    for desc in seen_twice:
        out[desc] = ""        # ambiguous on this screen — claim no position
    return out


def iconify_operation(op_text: str, icon_descs, positions=None) -> str:
    """Rewrite 点击「X」 into an icon-aware phrase for every X the device has been
    OBSERVED to render as a pure icon.

    点击「X」  ->  点击「X」图标（右上角，只有图标没有文字）

    TWO INPUTS, because the two facts have different scope, and merging them is a
    bug that shipped once already:

    * `icon_descs` — descs observed as icon-only on ANY captured screen. "Is it an
      icon" IS reusable across screens: an operation sequence is multi-hop, so the
      control a middle hop taps sits on a screen we are not standing on yet (a
      control inside a menu overlay, while every navigation starts at home — a
      current-screen-only check would never rewrite it).
    * `positions` — {desc: position} for the CURRENT screen only. Position is NOT
      reusable: one desc names DIFFERENT controls on different screens. Measured
      on one app, a single toolbar desc sat at cx=74 (top-left, home), cx=598
      (top-middle, another screen) and cx=1017 (right edge, per-row buttons).
      Merging them into one dict let file-iteration order decide, and home's real
      top-left control was described as 顶部中间 — a WRONG position, which actively
      aims the agent at the wrong place. Worse than no position.

    So a desc absent from `positions` still gets the icon note, minus the position
    — the same "it is an icon is knowable, where is not" rule applied elsewhere.

    Only labels proven icon-only are touched, so a text control's instruction is
    left byte-identical. Idempotent: a phrase already carrying the 图标（…）
    suffix is skipped, so re-running over a rewritten instruction is a no-op."""
    if not op_text or not icon_descs:
        return op_text
    positions = positions or {}
    out = op_text
    for desc in icon_descs:
        pos = positions.get(desc, "")
        # Only the bracketed literal form is rewritten. A bare mention of the
        # word inside an nl_hint sentence is left alone: the hint was written by
        # a model that already looked at the control, so it may well describe
        # the icon better than this template can.
        needle = f"「{desc}」"
        if needle not in out:
            continue
        idx = out.find(needle) + len(needle)
        if out[idx:idx + 2] == "图标":
            continue                      # already rewritten — idempotent
        where = f"{pos}，" if pos else ""
        out = out.replace(
            needle, f"{needle}图标（{where}只有图标没有文字）", 1)
    return out


def _safe_input_field(elem: dict, cfg: dict, anomaly_cfg: dict) -> bool:
    blob = " ".join(str(elem.get(k, "")) for k in
                    ("text", "content-desc", "resource-id", "class")).lower()
    sensitive = [t.lower() for t in anomaly_cfg.get("sensitive_terms", [])]
    sensitive += ["password", "passwd", "phone", "mobile", "otp", "code", "captcha"]
    if any(t and t in blob for t in sensitive):
        return False
    allow = cfg.get("input_allow_terms", ["search", "filter", "find", "query", "搜索", "查找"])
    return any(str(t).lower() in blob for t in allow)


def enumerate_input_actions(xml_content: str, cfg: dict, anomaly_cfg: dict) -> list[dict]:
    actions = []
    try:
        root = ET.fromstring(xml_content) if xml_content.strip() else None
    except ET.ParseError:
        root = None
    if root is None:
        return actions
    for node in root.iter("node"):
        cls = node.get("class", "")
        editable = node.get("editable") == "true"
        is_input = editable or "edittext" in cls.lower()
        if not is_input or node.get("enabled") == "false":
            continue
        center = pc.parse_bounds_center(node.get("bounds", ""))
        if not center:
            continue
        elem = {
            "class": cls,
            "text": node.get("text", ""),
            "resource-id": node.get("resource-id", ""),
            "content-desc": node.get("content-desc", ""),
            "bounds": node.get("bounds", ""),
            "center": list(center),
            "long-clickable": False,
        }
        if not _safe_input_field(elem, cfg, anomaly_cfg):
            continue
        label = elem.get("content-desc") or elem.get("text") or elem.get("resource-id") or "input"
        actions.append({
            "type": "input",
            "label": f"input:{label}",
            "elem": elem,
            "params": {"text": cfg.get("input_text", "test")},
        })
    return actions


def enumerate_swipe_actions(xml_content: str, cfg: dict) -> list[dict]:
    if not cfg.get("enable_swipe_candidates", True):
        return []
    width, height = _screen_size_from_xml(xml_content)
    y = int(height * float(cfg.get("swipe_y_ratio", 0.5)))
    left = (int(width * 0.18), y)
    right = (int(width * 0.82), y)
    dirs = cfg.get("swipe_directions", ["left", "right"])
    out = []
    if "left" in dirs:
        out.append({
            "type": "swipe",
            "label": "swipe:left",
            "params": {"start": list(right), "end": list(left)},
        })
    if "right" in dirs:
        out.append({
            "type": "swipe",
            "label": "swipe:right",
            "params": {"start": list(left), "end": list(right)},
        })
    return out[: int(cfg.get("max_swipe_candidates_per_page", 2))]


def enumerate_actions(xml_content: str, crawl_cfg: dict, anomaly_cfg: dict,
                      adb=None, package: str = "", elems=None) -> tuple:
    """(actions, webview_reason).

    `webview_reason` is non-empty only for a WebView-RENDERED page that could
    not be opened up — the caller must record that on the node instead of
    letting the page read as a leaf that simply had nothing on it.
    """
    # One flat cap per page is wrong for the page that matters most. A HUB — the
    # single screen that is the entry to everything else — legitimately carries
    # several times a leaf's candidate count, and the cap truncates it in
    # DOCUMENT ORDER, so whole feature areas below the cut are never enumerated
    # at all. Measured on one app: the home screen exposed 43 clickable elements
    # (two embedded-runtime cards plus a 20-item launcher grid, each item a
    # distinct page) against a configured cap of 8; 35 entries, including one of
    # the two runtime cards, were never candidates on any visit.
    #
    # A hub is identified by COUNT, not by name or position: a page whose
    # clickable count is far above what a leaf shows is a hub whatever the app.
    # `_bounded_explore` already scales its tap BUDGET to the node's outstanding
    # static work, but that happens after this function has already thrown the
    # candidates away, so widening the budget alone could not reach them.
    base = int(crawl_cfg.get("max_candidates_per_page", 40))
    hub_at = int(crawl_cfg.get("hub_clickable_threshold", 0) or max(base, 1) * 2)
    hub_cap = int(crawl_cfg.get("max_candidates_hub", 40))
    # `elems`, when given, is the scroll-merged clickable list a capture ALREADY
    # recorded (page_capture scrolls each scrollable container and stamps every
    # element with the `scroll_index` it was seen at; `_execute_action` replays
    # exactly that many swipes before tapping, so those coordinates are live).
    # Enumerating from `xml_content` alone throws that away and sees only the
    # first screenful — everything below the fold is never a candidate on any
    # visit, which for a scrolling hub is most of the page. Re-deduped here with
    # the same identity, because a capture keys on bounds too and an element
    # that MOVED between scroll states would otherwise appear twice.
    every = (dedup_elems(elems, 0) if elems
             else enumerate_candidates(xml_content, 0))   # 0 = no cap
    limit = hub_cap if len(every) >= hub_at else base
    kept = every[:limit] if limit > 0 else every
    # Truncation is never silent: a dropped entry is a page this visit could not
    # reach, and a run that does not say so reads as "everything was tried".
    if len(kept) < len(every):
        print(f"    enumerate: kept {len(kept)} of {len(every)} clickable "
              f"candidates (cap={limit}"
              f"{', hub' if limit == hub_cap and hub_cap != base else ''})")
    actions = []
    for elem in kept:
        typ = "long_press" if elem.get("long-clickable", False) else "tap"
        actions.append({"type": typ, "label": candidate_label(elem), "elem": elem})
    # A WebView-rendered page exports no `clickable="true"` node, because a
    # hybrid framework compiles its click bindings onto plain divs. Ask the
    # WebView itself over CDP rather than guessing at coordinates — and when
    # CDP is unavailable, come back with NOTHING plus the reason. See
    # webview_cdp for why a blind fallback is not offered.
    web_reason = ""
    if adb is not None and not kept and crawl_cfg.get("webview_cdp", True):
        web_els, web_reason = webview_cdp.candidates(adb, package, xml_content)
        for elem in web_els[:int(crawl_cfg.get("max_candidates_hub", 40))]:
            actions.append({"type": "tap", "label": candidate_label(elem),
                            "elem": elem})
        if web_reason:
            print(f"    webview page not enumerable: {web_reason}")
    actions.extend(enumerate_input_actions(xml_content, crawl_cfg, anomaly_cfg))
    actions.extend(enumerate_swipe_actions(xml_content, crawl_cfg))
    return actions, web_reason


# ====================================================================== #
# Crawl engine
# ====================================================================== #
class CrawlEngine:
    def __init__(self, config: dict):
        self.cfg = config
        self.cc = config["crawl"]
        self.anomaly_cfg = config["anomaly"]
        self.package = config["app"]["package"]
        self.workspace = Path(config["output"]["workspace"]).resolve()
        self.workspace.mkdir(parents=True, exist_ok=True)
        self._acquire_workspace_lock()
        self.adb = Adb(config.get("device", {}).get("serial"))
        # Single atomic state file = source of truth for resume.
        self.state_path = self.workspace / "crawl_state.json"
        self.utg_path = self.workspace / "utg.json"   # export copy for the report
        self._nav = None  # lazy AutoGLM
        # Page signatures whose BACK was observed to leave the app: those
        # screens are roots by behaviour, so _canonicalize_home must not press
        # BACK on them again. Learned at runtime, no per-app token tuning.
        self._backproof_sigs: set[str] = set()
        # Signature of the page as it stood when the last action landed. Differs
        # from the node's own signature only when the action was recorded below
        # the fold and the page had to be scrolled to reach it; see
        # `_scroll_and_relocate`.
        self._pretap_sig: str = ""
        # Declared hybrid-runtime host classes. Set here so every method in
        # this class works in BFS mode too; the guided subclass loads the real
        # list from the static pass's hybrid_scope.json.
        self._hybrid_hosts: tuple = ()
        # frontier item: {parent_id, depth, elem}
        self.frontier: list[dict] = []
        self.utg = UTG()
        self._load_state()

    # ----- one engine per workspace ----- #
    @staticmethod
    def _pid_alive(pid: int) -> bool:
        """True if `pid` is a live process. Never raises."""
        if pid <= 0:
            return False
        try:
            if os.name == "nt":
                # No signal 0 on Windows. tasklist is always present and its
                # filter output names the PID only on a hit.
                import subprocess
                out = subprocess.run(
                    ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
                    capture_output=True, text=True, timeout=10,
                ).stdout
                return str(pid) in out
            os.kill(pid, 0)          # POSIX: signal 0 = existence probe
            return True
        except Exception:
            # Liveness is a best-effort probe: any failure here must not stop a
            # legitimate run, so an unknown state counts as "not alive" and the
            # lock is reclaimed.
            return False

    def _acquire_workspace_lock(self) -> None:
        """Refuse to start if another live engine owns this workspace.

        Two engines on one workspace corrupt it in a way that reads as success:
        they drive the same device (interrupting each other's navigation
        mid-sequence) and both atomically commit `crawl_state.json`, so each
        overwrites the other's `visited` set. The visible damage is a
        `route_*/` folder named after one page holding a screenshot of
        whichever page the OTHER engine had navigated to — the exact failure
        rule 9 of SKILL.md calls worse than a missing page, because it reads as
        resolved.

        Measured: two engines shared one workspace for 15 minutes before the
        overlap was noticed; every number that run produced had to be discarded
        and the workspace abandoned. Nothing errored at any point.

        A stale lock (engine killed, file left behind) is reclaimed rather than
        fatal — otherwise `Stop-Process` would strand the workspace and force a
        `--reset`, throwing away exactly the completed nodes a resume exists to
        keep.
        """
        lock = self.workspace / "engine.lock"
        try:
            prev = json.loads(lock.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            prev = None
        if prev:
            pid = int(prev.get("pid") or 0)
            if pid != os.getpid() and self._pid_alive(pid):
                raise SystemExit(
                    f"workspace is already owned by a running engine "
                    f"(pid {pid}, started {prev.get('started', '?')}).\n"
                    f"  workspace: {self.workspace}\n"
                    f"  lock:      {lock}\n"
                    f"Stop that process, or point output.workspace at a "
                    f"different directory. Do NOT run two engines against one "
                    f"workspace: they share the device and overwrite each "
                    f"other's state, which yields folders whose screenshot "
                    f"belongs to another page."
                )
            if pid:
                print(f"[lock] reclaiming stale lock from dead pid {pid}")
        lock.write_text(json.dumps({
            "pid": os.getpid(),
            "started": time.strftime("%Y-%m-%d %H:%M:%S"),
            "workspace": str(self.workspace),
        }, indent=2), encoding="utf-8")
        self._lock_path = lock

    def release_workspace_lock(self) -> None:
        """Drop our lock if we still hold it. Safe to call more than once."""
        lock = getattr(self, "_lock_path", None)
        if not lock:
            return
        try:
            prev = json.loads(Path(lock).read_text(encoding="utf-8"))
            if int(prev.get("pid") or 0) == os.getpid():
                Path(lock).unlink()
        except (OSError, ValueError):
            pass
        self._lock_path = None

    # ----- atomic state: graph + frontier + counter in ONE file ----- #
    def _load_state(self) -> None:
        """Load resume state. Prefers crawl_state.json; migrates legacy files."""
        if self.state_path.exists():
            try:
                data = json.loads(self.state_path.read_text(encoding="utf-8"))
                self.utg = UTG.from_data(data.get("graph"))
                self.frontier = data.get("frontier", [])
                print(f"resumed from crawl_state.json: {self.utg.stats()}, "
                      f"frontier={len(self.frontier)}")
                return
            except (json.JSONDecodeError, KeyError) as exc:
                print(f"[warn] crawl_state.json unreadable ({exc}); trying legacy files")
        # legacy migration: utg.json + frontier.json from an older run
        if self.utg_path.exists():
            self.utg = UTG.load(self.utg_path)
            fp = self.workspace / "frontier.json"
            if fp.exists():
                try:
                    self.frontier = json.loads(fp.read_text(encoding="utf-8"))
                except json.JSONDecodeError:
                    self.frontier = []
            if self.utg.page_nodes():
                print(f"migrated legacy state: {self.utg.stats()}, frontier={len(self.frontier)}")

    def save_state(self) -> None:
        """Atomically persist graph + frontier together (temp file + os.replace)."""
        data = {
            "version": 1,
            "graph": self.utg.to_data(),
            "frontier": self.frontier,
        }
        tmp = self.state_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.state_path)

    # ----- AutoGLM lazy init ----- #
    @property
    def nav(self):
        if self._nav is None:
            from autoglm_nav import AutoGLMNavigator
            self._nav = AutoGLMNavigator(self.cfg)
        return self._nav

    def _icon_descs(self, fresh_xml: str = "") -> set[str]:
        """Descs observed as pure-icon controls on ANY screen captured so far.

        Deliberately NOT positions — see `iconify_operation`. "Is this control an
        icon" is a property of the CONTROL and is reusable across screens, which
        is what makes a multi-hop instruction rewritable at all: the control a
        middle hop taps sits on a screen we are not standing on when navigation
        starts (a control inside a menu overlay, while every navigation begins at
        home).

        Position is the opposite — it belongs to one screen, so it is resolved
        separately, per call, from the live dump only.

        Cached after the first build: captures only accumulate during a run, and a
        later screen cannot un-make an earlier observation."""
        descs = getattr(self, "_icon_desc_set", None)
        if descs is None:
            descs = set()
            for p in sorted(self.workspace.glob("*/view.xml")):
                try:
                    xml = p.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                descs.update(icon_only_controls(xml))
            self._icon_desc_set = descs
        if fresh_xml:
            descs.update(icon_only_controls(fresh_xml))
        return descs

    def nav_operation(self, op_text: str, hops: int = 0,
                      fresh_xml: str = "") -> bool:
        """`nav.navigate_operation`, with icon-only labels rewritten first.

        Single funnel for every operation-sequence navigation in the engine, so
        the rewrite cannot be forgotten at one of the call sites. A no-op when
        nothing in the instruction names an observed icon control.

        Positions come from the CURRENT screen only. Dumping costs one adb call
        and buys the one thing a cross-screen lexicon cannot give: the right
        coordinate for THIS screen's instance of a shared desc. A desc that is
        not on screen right now still gets its icon note, just without a
        position — honest, unlike a position borrowed from another screen."""
        if not op_text:
            return bool(self.nav.navigate_operation(op_text, hops))
        live = fresh_xml
        if not live:
            try:
                live = self.adb.dump_xml()
            except Exception:
                live = ""
        positions = icon_only_controls(live) if live else {}
        rewritten = iconify_operation(
            op_text, self._icon_descs(live), positions)
        if rewritten != op_text:
            print(f"  iconified: {rewritten}")
        return bool(self.nav.navigate_operation(rewritten, hops))

    def _run_prep_sequence(self, nid: str, env_state: str) -> bool:
        """Run a configured PREP OPERATION for a soft precondition, once.

        Some nodes need app state the static side cannot see and the phase
        machinery cannot push: a playlist-detail page needs a playlist to EXIST,
        and no amount of `adb push` creates one — only operating the app does.
        Modelling that as a phase axis would be wrong too; it is not a device
        state, it is a few taps inside the app.

        So it is expressed as an operation sequence in config
        (`prior.prep_sequences`), handed to the same navigator that executes
        every other instruction:

            "prep_sequences": [
              {"when_env_state": "no-item-in-collection",
               "operation": "点击右上角的新建按钮，输入任意名称并确认"}
            ]

        Declarative and per-project on purpose — "how do I create an item in
        this app" is app knowledge, and it belongs in that app's config, not in
        shared engine code. An absent key means unchanged behaviour.

        SAFETY: this can only turn a false negative into a confirmed reach. The
        caller re-runs the unchanged `_strict_verify` / item pick afterwards, so
        a prep that did nothing (or the wrong thing) still fails honestly. The
        model may propose HOW to reach a state, never WHETHER we arrived.

        Returns True only when a prep actually ran, so the caller knows to
        re-examine the screen. One attempt per node, ever (`_prep_retried`)."""
        if nid in self._prep_retried:
            return False
        preps = (self.cfg.get("prior", {}) or {}).get("prep_sequences") or []
        op = ""
        for p in preps:
            if (p or {}).get("when_env_state") == env_state:
                op = ((p or {}).get("operation") or "").strip()
                break
        if not op:
            return False
        self._prep_retried.add(nid)
        print(f"  prep sequence for {env_state}: {op}")
        try:
            self.nav_operation(op)
        except Exception as e:                       # a prep must never abort a run
            print(f"  prep sequence failed: {e}")
            return False
        time.sleep(self.cc.get("settle_seconds", 1.5))
        self.adb.wait_idle()
        self.save_state()
        return True

    def _delete_page_folder(self, node_id: str) -> None:
        d = self.workspace / node_id
        if d.exists():
            shutil.rmtree(d, ignore_errors=True)

    def _promote_capture(self, attempt_rel: str, folder: str) -> None:
        """Move a CONFIRMED attempt capture into the canonical node folder.
        Only reached pages get promoted, so `route_X/` always holds a verified
        screenshot of X (never a wrong-page landing)."""
        src = self.workspace / attempt_rel
        dst = self.workspace / folder
        if not src.exists():
            return
        if dst.exists():
            shutil.rmtree(dst, ignore_errors=True)
        dst.parent.mkdir(parents=True, exist_ok=True)
        try:
            src.rename(dst)
        except OSError:
            # cross-dir rename can fail on some FS; fall back to copy+remove
            shutil.copytree(src, dst, dirs_exist_ok=True)
            shutil.rmtree(src, ignore_errors=True)

    def _unique_page_title(self, base: str, parent_id: str,
                           label: str, action_type: str) -> str:
        base = (base or "page").strip()
        existing = {
            data.get("title", "")
            for _nid, data in self.utg.g.nodes(data=True)
            if data.get("kind") == "page"
        }
        if base not in existing:
            return base[:30]
        parent_title = self.utg.g.nodes.get(parent_id, {}).get("title", "")
        if action_type == "swipe":
            candidate = f"{parent_title} {label}".strip()
        elif parent_title and parent_title not in base:
            candidate = f"{parent_title} > {base}"
        else:
            candidate = f"{base} > {label}"
        if candidate in existing:
            candidate = f"{candidate} ({len(existing) + 1})"
        return candidate[:40]

    def _edge_action(self, action_type: str) -> str:
        return {
            "long_press": "long-press",
            "swipe": "swipe",
            "input": "input",
        }.get(action_type, "tap")

    # Scroll geometry, IDENTICAL to the one page_capture used when it recorded
    # the scrolled states — same container, same anchor ratios, same duration.
    # It has to be: an element stamped `scroll_index: k` is only where its
    # recorded `bounds` say it is if k replays of the SAME gesture land on the
    # same offset. The previous replay was a hard-coded 540,1500 -> 540,700 at
    # 300ms against a capture gesture derived from the scrollable container's
    # own bounds — different column, different distance — so replaying k of them
    # reached a DIFFERENT offset and the recorded center pointed at whatever row
    # had scrolled into that spot. That is the blind-coordinate failure this
    # codebase refuses everywhere else: not a missing page, a page filed under
    # the label of a control nobody touched.
    def _scroll_swipe_geometry(self, xml: str):
        """(cx, y_from, y_to) for one scroll step on `xml`'s main scrollable
        container, or None when the page has no scrollable container."""
        containers = pc.find_scrollable_containers(xml or "")
        if not containers:
            return None
        x1, y1, x2, y2 = containers[0]["bounds"]
        height = y2 - y1
        return ((x1 + x2) // 2, y1 + int(height * 0.7), y1 + int(height * 0.3))

    def _scroll_and_relocate(self, elem: dict, steps: int, page_xml: str):
        """Bring an element recorded at scroll level `steps` back on screen.

        Returns the center it ACTUALLY occupies now, or None when it could not
        be put back on screen — in which case the caller must tap NOTHING. The
        element is re-found by `elem_identity` in a fresh dump rather than
        trusted at its recorded bounds, so a scroll that under- or overshoots
        costs a skipped candidate instead of a mislabelled page.

        Also records the pre-tap page signature (`_pretap_sig`): after scrolling,
        the page's structural signature is legitimately different from the
        node's, so a tap that does nothing would otherwise look like a
        transition to an unknown page and mint a phantom node.
        """
        geom = self._scroll_swipe_geometry(page_xml or self.adb.dump_xml())
        if geom is None:
            return None
        cx, y_from, y_to = geom
        for _ in range(steps):
            self.adb.shell("input", "swipe", str(cx), str(y_from),
                           str(cx), str(y_to), str(pc.SCROLL_DURATION_MS))
            self.adb.wait_idle()
        dump = self.adb.dump_xml(allow_cache=False)
        self._pretap_sig = page_signature(self.adb.current_focus(), dump)
        want = elem_identity(elem)
        for cand in pc.get_clickable_elements(dump):
            if cand.get("center") and elem_identity(cand) == want:
                return cand["center"]
        return None

    def _execute_action(self, action: dict,
                        page_xml: str = "") -> tuple[Optional[list[int]], dict]:
        action_type = action.get("type", "tap")
        elem = action.get("elem") or {}
        params = action.get("params") or {}
        center = elem.get("center")
        self._pretap_sig = ""

        steps = int(elem.get("scroll_index", 0) or 0)
        if steps:
            center = self._scroll_and_relocate(elem, steps, page_xml)
            if center is None:
                print(f"    skip (could not restore scroll position): "
                      f"{candidate_label(elem)}")
                return None, elem

        if action_type == "swipe":
            start = tuple(params.get("start", []))
            end = tuple(params.get("end", []))
            if len(start) != 2 or len(end) != 2:
                return None, elem
            self.adb.swipe(start, end)
            return None, elem

        if not center:
            return None, elem

        if action_type == "long_press":
            self.adb.long_press(center[0], center[1])
        elif action_type == "double_tap":
            # A Compose `onDoubleClick` trigger (see label_resolve.enclosing_
            # gesture) fires only on two taps within the platform's double-tap
            # timing window — a single `adb input tap` is a plain onClick and
            # would never reach it. `adb shell input tap` runs synchronously
            # per invocation, so two back-to-back taps with a short sleep
            # between them is the standard way to synthesize a double-tap over
            # adb (there is no dedicated `input doubletap` command).
            self.adb.tap(center[0], center[1])
            time.sleep(0.12)
            self.adb.tap(center[0], center[1])
        elif action_type == "input":
            self.adb.tap(center[0], center[1])
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            self.adb.type_text(str(params.get("text", "test")))
        else:
            self.adb.tap(center[0], center[1])
        return center, elem

    # ----- capture a page into its own folder ----- #
    def capture_page(self, node_id: str) -> Optional[tuple[str, str, list[dict]]]:
        """Capture screenshot + view tree. Returns None if the dump failed
        (heavy page OOM-killed uiautomator, etc.) so callers can handle it
        instead of crashing on a missing meta.json."""
        folder = self.workspace / node_id
        pc.capture_android(folder, serial=self.adb.serial,
                           max_scrolls=self.cc.get("max_scrolls", 6))
        meta_path = folder / "meta.json"
        if not meta_path.exists():
            print(f"  [warn] capture failed for {node_id} (no meta.json; dump likely failed)")
            return None
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        focus = meta.get("activity_info", {}).get("current_focus", "")
        xml = (folder / "view.xml").read_text(encoding="utf-8", errors="replace")
        candidates = meta.get("clickable_elements", [])
        return focus, xml, candidates

    # ----- annotate a page's meta.json with its name + click path ----- #
    def _annotate_meta(self, node_id: str) -> None:
        """Write page_name and click_path (root→here breadcrumb) into the
        page's meta.json. Called AFTER the node + its incoming edge are added
        to the UTG, so the breadcrumb is resolvable. Idempotent / best-effort:
        a missing meta.json (capture failure) is silently skipped."""
        meta_path = self.workspace / node_id / "meta.json"
        if not meta_path.exists():
            return
        node = self.utg.g.nodes.get(node_id, {})
        steps = self.utg.breadcrumb_to(node_id)
        click_path = [
            {"action": s.get("action", "tap"), "label": s.get("text", "")}
            for s in steps
        ]
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return
        meta["page_name"] = node.get("title", node_id)
        meta["node_id"] = node_id
        meta["depth"] = int(node.get("depth", 0))
        meta["click_path"] = click_path
        meta["click_path_text"] = " > ".join(
            s["label"] for s in click_path if s.get("label")
        )
        meta_path.write_text(
            json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8",
        )

    # ----- force-stop + relaunch the app to a CANONICAL home state ----- #
    @property
    def _nonroot_tokens(self) -> tuple[str, ...]:
        """Tokens that mark a transient surface (an expanded panel, a queue/list
        overlay, a drawer) left over from a previous visit. A single-Activity
        Compose app often restores these after relaunch, so the next navigation
        starts from the wrong place (the bug: nodes landing on a restored player
        panel instead of home). We back out of them until we reach a stable root.

        Config-driven (`crawl.nonroot_tokens`) because these are the APP's OWN
        on-screen strings, in whatever language its resources use — the shared
        default is generic English and cannot cover them. Generate the per-project
        list with `nonroot_tokens.py extract` + `apply` (see SKILL.md); hard-coding
        one app's wording here would silently fail on every other app."""
        toks = self.cc.get("nonroot_tokens")
        if toks is None:
            toks = _DEFAULT_NONROOT_TOKENS
        return tuple(str(t) for t in toks if str(t).strip())

    def _load_hybrid_hosts(self) -> tuple:
        """Activity class prefixes that mean "we are inside a hybrid runtime".

        Read from `hybrid_scope.json`, which android-utg-static writes beside the
        static UTG when it detects an embedded non-native UI stack. Empty tuple
        when there is no such file, so a purely native app behaves exactly as
        before.

        Why a list of classes and not the package name: every "am I still in the
        app" test in this file compares `focus_package(focus) == self.package`,
        and a mini-program host activity runs UNDER THE APP'S OWN PACKAGE. So
        entering it passes every guard, `detect_anomaly` stays quiet, and BACK
        navigates the runtime's own history instead of returning — on one app the
        crawl entered the mini-program on its second tap and never came back,
        for the remaining 15 nodes. The component CLASS is what distinguishes
        the stacks; the package cannot.
        """
        path = self.prior_cfg.get("hybrid_scope")
        if not path:
            prior = self.prior_cfg.get("static_utg")
            if not prior:
                return ()
            path = os.path.join(os.path.dirname(str(prior)),
                                "hybrid_scope.json")
        if not os.path.exists(path):
            return ()
        try:
            data = json.loads(Path(path).read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError) as exc:
            print(f"[warn] hybrid_scope.json unreadable ({exc})")
            return ()
        hosts = []
        for entry in data.get("hosts", []):
            hosts.extend(entry.get("host_activities") or [])
        if hosts:
            print(f"hybrid stack declared: {len(hosts)} host class(es) — "
                  f"{', '.join(sorted(hosts)[:3])}")
        return tuple(sorted(set(hosts)))

    def in_hybrid_stack(self, focus: str) -> bool:
        """True when the focused component belongs to a declared hybrid runtime."""
        if not self._hybrid_hosts:
            return False
        m = re.search(r"[\w.]+/([\w.$]+)", focus or "")
        if not m:
            return False
        cls = m.group(1)
        if cls.startswith("."):
            cls = self.package + cls
        return any(cls.startswith(h) for h in self._hybrid_hosts)

    def _root_component(self) -> str:
        """`package/FullyQualifiedActivity` for the graph's root, or "".

        Used instead of `monkey -c LAUNCHER` wherever a deterministic return to
        the app's own first screen is needed. The monkey intent resumes the most
        recent TASK, which is the wrong screen precisely when it matters: a
        hybrid runtime started with `FROM_RECENTS` owns its own task, so the
        relaunch brings the mini-program back to the front instead of the app.
        """
        rid = self.utg.root_id()
        if not rid or not rid.startswith("activity:"):
            return ""
        fqn = self.utg.g.nodes.get(rid, {}).get("fqn")
        if not fqn:
            return ""
        return f"{self.package}/{fqn}"

    def _escape_hybrid(self) -> bool:
        """Leave a hybrid runtime and return to the app's own stack.

        BACK first (a mini-program page may simply pop), then an EXPLICIT
        component start with `--activity-clear-task`. Returns True when the
        foreground is no longer a declared hybrid host.
        """
        for _ in range(int(self.cc.get("hybrid_back_max", 3))):
            focus = self.adb.current_focus()
            if not self.in_hybrid_stack(focus):
                return True
            self.adb.back()
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            self.adb.wait_idle()
        component = self._root_component()
        if component:
            try:
                self.adb.shell("am", "start", "-n", component,
                               "--activity-clear-task", timeout=15)
            except Exception:
                pass
            time.sleep(self.cc.get("settle_seconds", 2.0))
            self.adb.wait_idle()
        escaped = not self.in_hybrid_stack(self.adb.current_focus())
        print(f"    hybrid escape: {'ok' if escaped else 'FAILED'}")
        return escaped

    def restart_to_home(self) -> bool:
        """Hard reset to a CANONICAL app home: force-stop + relaunch, then close
        any restored player panel / queue / drawer so navigation starts clean."""
        # E2: any restart invalidates the remembered "screen we are on" used for
        # prefix reuse. Clear it HERE (rather than at each call site) so every
        # path that restarts — anomaly recovery, sensitive-page escape, the
        # explore loop — can never leave a stale path behind for reuse.
        self._cur_path = None
        # E4: likewise drop any stashed home tree before we start tearing the
        # app down; it is re-stashed below only if the new root can vouch for it.
        self._home_xml = ""
        self.adb.shell("am", "force-stop", self.package, timeout=15)
        time.sleep(1.0)
        # An EXPLICIT component start when the root activity's fully-qualified
        # name is known, because `monkey -c LAUNCHER` resumes the most recent
        # TASK rather than starting the app's first screen. With a hybrid
        # runtime launched `FROM_RECENTS` (its own task), that relaunch brings
        # the mini-program back to the front and every "restart to home" lands
        # inside the stack it was trying to leave. `--activity-clear-task` makes
        # the outcome the same on every call. Falls back to monkey when the
        # static pass did not resolve a root component, so behaviour is
        # unchanged for any graph without one.
        component = self._root_component()
        started = False
        if component:
            try:
                self.adb.shell("am", "start", "-n", component,
                               "--activity-clear-task", timeout=20)
                started = True
            except Exception:
                started = False
        if not started:
            self.adb.shell("monkey", "-p", self.package,
                           "-c", "android.intent.category.LAUNCHER", "1",
                           timeout=20)
        time.sleep(self.cc.get("settle_seconds", 2.0))
        in_app = False
        for _ in range(3):
            focus = self.adb.current_focus()
            if self.adb.focus_package(focus) == self.package:
                in_app = True
                break
            time.sleep(1.0)
        # E4: stash the clean-root view tree (when _canonicalize_home could
        # vouch for it) so the next replay's FIRST hop reuses it instead of
        # re-dumping the same screen. Cleared on every restart entry above, so
        # it can never outlive the screen it describes.
        self._home_xml = self._canonicalize_home() if in_app else ""
        return self.adb.focus_package(self.adb.current_focus()) == self.package

    def _canonicalize_home(self, max_steps: int = 4) -> str:
        """Back out of any transient overlay/panel that a relaunch may restore,
        so the starting screen is a real navigable root, not a leftover surface.
        Stops as soon as no non-root token is visible or we'd leave the app.

        E4: returns the view tree of the clean root WHEN it is still valid —
        i.e. only on the early-exit path, where the dump we just took showed no
        non-root token and NO device action followed it. The caller (the first
        replay hop) can then match its label against this tree instead of
        paying for another 2.3s dump of the very same screen. Every other exit
        (a BACK was pressed, a relaunch happened, the loop ran out) returns ""
        because the tree we hold is stale by then. Measured: dumps are ~22.5s of
        a ~23s node, so removing one is worth more than any caching.
        """
        prev_tokens = None
        for _ in range(max_steps):
            xml = self.adb.dump_xml()
            present = [tok for tok in self._nonroot_tokens if tok in xml]
            if not present:
                return xml  # already on a clean root — tree still describes it

            # Zero-cost first check: if this screen IS the baselined home page,
            # any token on it is furniture by definition, so never press BACK
            # here (a BACK on home can pop an exit-confirm dialog or leave the
            # app entirely). _home_sig is baselined once in run(); before that
            # it is unset and we fall through to the behavioural test below.
            sig = page_signature(self.adb.current_focus(), xml)
            home_sig = getattr(self, "_home_sig", "")
            if home_sig and sig == home_sig:
                return xml
            # Same protection BEFORE _home_sig exists. It is baselined in run()
            # only AFTER the first restart_to_home(), so on that first call the
            # check above cannot fire and the BACK below runs unconditionally —
            # measured on this app it exits to the LAUNCHER (the mini-player's
            # "play queue" control matches a nonroot token on the home screen,
            # and home has nothing to pop). We learn instead of guessing: any
            # screen whose BACK left the app is remembered as BACK-proof and is
            # treated as a root from then on, so the useless-and-risky BACK
            # costs one node once, not every node.
            if sig in getattr(self, "_backproof_sigs", ()):
                return xml

            # A non-root token can also belong to PERMANENT home furniture, not
            # to a restored overlay: a collapsed mini-player exposes the same
            # "play queue" / "sleep timer" controls as the expanded panel it was
            # meant to detect. Then BACK can never clear it — measured on this
            # app, every node pressed one useless BACK on the home screen (5.6s
            # incl. the relaunch it triggered, ~24% of a 23s node) while the
            # navigation target was already on screen the whole time. Worse, a
            # BACK on home is not harmless: it can pop an exit-confirm dialog or
            # leave the app.
            # Structural test, no per-app token tuning: if a BACK did not change
            # WHICH tokens are visible, the surface is not dismissible — stop and
            # treat this as the root. Any genuinely restored panel does change
            # the set (its own markers disappear), so real overlays still get
            # backed out exactly as before.
            if prev_tokens is not None and present == prev_tokens:
                return xml
            prev_tokens = present

            self.adb.back()
            time.sleep(self.cc.get("tap_settle_seconds", 0.8))
            # mCurrentFocus lags the actual transition: right after a BACK that
            # left the app it still names the app's own Activity, so a single
            # read here reports "still in app" while the launcher is on screen —
            # and the launcher's tree (no non-root tokens) then gets returned as
            # a canonical home. Poll until the focus stops changing.
            if not self._focus_settled():
                # BACK left the app — remember this screen as BACK-proof so we
                # never pay for it again, relaunch, and stop (don't loop out).
                if not hasattr(self, "_backproof_sigs"):
                    self._backproof_sigs = set()
                self._backproof_sigs.add(sig)
                self.adb.shell("monkey", "-p", self.package,
                               "-c", "android.intent.category.LAUNCHER", "1", timeout=20)
                time.sleep(self.cc.get("settle_seconds", 1.5))
                return ""
        return ""

    def _ensure_start_screen(self, nid: str) -> tuple[bool, str]:
        """Guarantee the device is on a screen where `nid`'s path can BEGIN, by
        the only test that generalises: its FIRST HOP's label is present.

        `_canonicalize_home` answers "is a player panel absent?" — an absence
        test, keyed on hardcoded app tokens. It cannot distinguish home from any
        other screen that merely lacks those tokens, which is why an open
        navigation drawer, a deep folder tree and the LAUNCHER all passed as a
        clean root (measured on Salt Player: 27 / 21 / 16 of 105 failed
        arrivals — the three largest clusters, one defect).

        The obvious positive fix — "the root node's own title is on screen" —
        does NOT work: an app that restores its last tab legitimately reopens on
        a non-root page (this one reopens on 艺术家 while the declared root is
        歌曲), so that test rejects a perfectly usable start. What the replay
        actually requires is weaker and exactly checkable: the label it is about
        to tap. Deriving it from this node's own static path keeps it generic —
        no app strings, no per-app home definition, and it works for any app
        whose graph has labelled paths.

        Returns (ok, reason). On failure the caller must NOT start replaying from
        an unknown screen; `home-reset-failed` says so distinctly rather than
        letting the miss resurface as `label-not-found` (which reads as a static
        label problem) further down.
        """
        want = ""
        for step in self.prior.steps(nid) or []:
            if (step.get("action") or "tap") in ("launch", "default"):
                continue
            want = (step.get("label") or "").strip()
            break
        if not want:
            # Nothing to anchor on (all-`default` path, or an orphan with no
            # precomputed steps). Not a failure: the ordinary flow handles it.
            return True, "no-first-hop-label"
        for attempt in range(2):
            xml = getattr(self, "_home_xml", "") or self.adb.dump_xml()
            if xml and not Adb.dump_is_corrupt(xml) \
                    and find_label_center(xml, [want]):
                return True, f"start-ok:{want}"
            # Wrong screen (or an unreadable one). A force-stop relaunch is the
            # only reset that escapes an arbitrarily deep in-app stack, e.g. a
            # filesystem tree whose depth is unknown.
            if attempt == 0:
                self.restart_to_home()
        return False, f"home-reset-failed:{want}"

    def _focus_settled(self, tries: int = 3) -> bool:
        """True when focus has settled ON this app's package.

        Returns as soon as two consecutive reads agree on an in-app focus, so
        the common case costs one extra cheap dumpsys rather than a fixed sleep.
        """
        prev = None
        for _ in range(tries):
            focus = self.adb.current_focus()
            in_app = self.adb.focus_package(focus) == self.package
            if not in_app:
                return False
            if prev == focus:
                return True
            prev = focus
            time.sleep(0.4)
        return True

    # ----- back out of a sensitive page; hard-restart if BACK can't escape ----- #
    def _recover_from_sensitive(self) -> None:
        """After blocking a login/payment page, return to a clean state. BACK
        often can't exit a login wall, so verify and hard-restart if needed."""
        self.adb.back()
        time.sleep(self.cc.get("tap_settle_seconds", 1.2))
        focus = self.adb.current_focus()
        focus_low = (focus or "").lower()
        stuck = (self.adb.focus_package(focus) != self.package or
                 any(kw.lower() in focus_low
                     for kw in self.anomaly_cfg.get("sensitive_activity_keywords", [])))
        if stuck:
            print("  still on a BACK-proof sensitive page; hard-restarting to home")
            self.restart_to_home()

    # ----- navigate to a parent page: back-probe -> AutoGLM -> restart ----- #
    def navigate_to_parent(self, parent_id: str, parent_sig: str) -> bool:
        is_root = (parent_id == self.utg.root_id())

        # 1) free back-probe (if enabled)
        if self.cc.get("back_probe_before_autoglm", True):
            self.adb.back()
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            focus = self.adb.current_focus()
            if self.adb.focus_package(focus) == self.package:
                sig = page_signature(focus, self.adb.dump_xml())
                if sig == parent_sig:
                    return True

        # 2) AutoGLM via breadcrumb
        breadcrumb = self.utg.breadcrumb_text(parent_id)
        if self.nav.navigate_to(breadcrumb):
            focus = self.adb.current_focus()
            sig = page_signature(focus, self.adb.dump_xml())
            if sig == parent_sig or (is_root and self.adb.focus_package(focus) == self.package):
                return True

        # 3) hard restart fallback — recovers from BACK-proof pages (login walls,
        # etc.) where the device is wedged off the app or off the parent.
        if self.restart_to_home():
            if is_root:
                # the home page IS the parent: verify signature, accept if it
                # matches (home is usually stable across restarts)
                focus = self.adb.current_focus()
                sig = page_signature(focus, self.adb.dump_xml())
                if sig == parent_sig:
                    return True
                # signature drifted (dynamic home content) but we're on home and
                # the parent is root — accept so the crawl continues
                return self.adb.focus_package(focus) == self.package
            # non-root parent: from a clean home, replay via AutoGLM breadcrumb
            if breadcrumb and self.nav.navigate_to(breadcrumb):
                focus = self.adb.current_focus()
                sig = page_signature(focus, self.adb.dump_xml())
                return sig == parent_sig
        return False

    # ----- record root page ----- #
    def ensure_root(self) -> str:
        root = self.utg.root_id()
        if root:
            return root
        focus = self.adb.current_focus()
        if self.adb.focus_package(focus) != self.package:
            # launch app home via AutoGLM
            self.nav.navigate_to("")
            focus = self.adb.current_focus()
        node_id = self.utg.next_page_id()
        captured = self.capture_page(node_id)
        if captured is None:
            raise RuntimeError(
                "Failed to capture the root page (uiautomator dump kept failing). "
                "The app UI may not be ready, or the page is too heavy even for "
                "compressed dump. Ensure the app is on a stable screen and retry."
            )
        focus2, xml, cands = captured
        sig = page_signature(focus2, xml)
        root_actions, _ = enumerate_actions(xml, self.cc, self.anomaly_cfg,
                                            self.adb, self.package)
        self.utg.add_page(node_id, sig, activity=focus2,
                          title=semantic_page_name(focus2, xml, "首页"),
                          screenshot=f"{node_id}/screenshot.png",
                          view_tree=f"{node_id}/view.xml", depth=0,
                          candidate_count=len(root_actions))
        self._annotate_meta(node_id)
        for action in root_actions:
            self.frontier.append({"parent_id": node_id, "depth": 1, "action": action})
        self.save_state()  # atomic: root page + its frontier together
        print(f"root captured: {node_id} ({len(root_actions)} candidates)")
        return node_id

    # ----- handle one candidate click on the current (already-navigated) parent ----- #
    # NOTE: this method only mutates self.utg / self.frontier in memory. The run
    # loop calls save_state() once per candidate so the graph and the frontier
    # are always persisted together (atomic resume point). Re-running a candidate
    # after a crash is safe: duplicate edges collapse by edge key, and a re-found
    # page is detected via has_signature.
    def process_candidate(self, item: dict) -> None:
        parent_id, depth = item["parent_id"], item["depth"]
        action = normalize_action_item(item)
        action_type = action.get("type", "tap")
        label = action_label(action)
        center, elem = self._execute_action(
            action, page_xml=self.adb.dump_xml())
        if action_type != "swipe" and center is None:
            return
        time.sleep(self.cc.get("tap_settle_seconds", 1.2))
        self.adb.wait_idle()

        focus = self.adb.current_focus()
        xml = self.adb.dump_xml()

        # anomaly?
        reason = detect_anomaly(self.adb, focus, xml, self.package, self.anomaly_cfg, label)
        if reason == "text_input" and action_type == "input":
            reason = None
        if reason == "sensitive":
            self.utg.add_blocked(parent_id, "sensitive", text=label)
            print(f"  blocked(sensitive): {label}")
            self._recover_from_sensitive()
            return
        if reason in ("external", "permission", "text_input"):
            if not try_auto_dismiss(self.adb, reason, xml, self.package, self.anomaly_cfg):
                # persist before blocking on the main agent so a crash mid-wait resumes cleanly
                self.save_state()
                decision = escalate(self.workspace, {
                    "reason": reason, "parent_id": parent_id, "candidate": label,
                    "focus": focus, "screenshot": None,
                    "xml_excerpt": xml_text_blob(xml)[:500],
                    "options": ["dismiss", "skip_branch", "treat_as_page", "abort"],
                }, self.cc.get("escalation_poll_seconds", 5))
                act = decision.get("action")
                if act == "abort":
                    raise KeyboardInterrupt("aborted by main agent")
                if act == "dismiss":
                    self.nav.dismiss_anomaly()
                elif act == "skip_branch":
                    self.utg.add_blocked(parent_id, reason, text=label)
                    return
                elif act == "treat_as_page":
                    reason = None  # fall through to normal capture
            if reason is not None:
                self.utg.add_blocked(parent_id, reason, text=label)
                print(f"  blocked({reason}): {label}")
                return

        # new page or duplicate?
        sig = page_signature(focus, xml)
        existing = self.utg.has_signature(sig)
        if existing:
            self.utg.add_edge(parent_id, existing, self._edge_action(action_type),
                              text=label, resource_id=elem.get("resource-id", ""),
                              bounds=elem.get("bounds", ""), center=center,
                              scroll_index=elem.get("scroll_index", 0))
            print(f"  duplicate -> {existing}: {label}")
            return

        # reject pages that don't belong to the target app
        cur_pkg = self.adb.focus_package(focus)
        if cur_pkg and cur_pkg != self.package:
            self.utg.add_blocked(parent_id, "external", text=label)
            print(f"  blocked(external, wrong pkg={cur_pkg}): {label}")
            self.adb.back()
            time.sleep(1.0)
            return

        # genuinely new: full capture
        node_id = self.utg.next_page_id()
        captured = self.capture_page(node_id)
        if captured is None:
            # dump failed for this page; record the entry as a failed edge so it
            # is visible for human review, but don't crash or descend.
            self.utg.add_blocked(parent_id, "capture_failed", text=label)
            print(f"  capture failed -> recorded as blocked: {label}")
            return
        focus2, xml2, cands = captured
        # Re-check for a sensitive landing page using the SETTLED capture. The
        # first detect_anomaly ran on the snapshot taken right after the tap,
        # but pages like a login wall can appear asynchronously a moment later;
        # by capture time the transition has completed, so this catches the
        # "innocuous label -> delayed login wall" case that the early check misses.
        late_reason = detect_anomaly(self.adb, focus2, xml2, self.package,
                                     self.anomaly_cfg, label)
        if late_reason == "text_input" and action_type == "input":
            late_reason = None
        if late_reason == "sensitive":
            self.utg.add_blocked(parent_id, "sensitive", text=label)
            print(f"  blocked(sensitive, post-capture): {label}")
            self._delete_page_folder(node_id)
            self._recover_from_sensitive()
            return
        # reject non-target-app pages that slipped past the early anomaly check
        settled_pkg = self.adb.focus_package(focus2)
        if settled_pkg and settled_pkg != self.package:
            self.utg.add_blocked(parent_id, "external", text=label)
            print(f"  blocked(external, post-capture pkg={settled_pkg}): {label}")
            self._delete_page_folder(node_id)
            self.adb.back()
            time.sleep(1.0)
            return
        sig2 = page_signature(focus2, xml2)
        dup2 = self.utg.has_signature(sig2)
        if dup2:
            self.utg.add_edge(parent_id, dup2, self._edge_action(action_type),
                              text=label, center=center)
            self._delete_page_folder(node_id)
            print(f"  duplicate(after capture) -> {dup2}: {label}")
            return
        title = semantic_page_name(focus2, xml2, label)
        title = self._unique_page_title(title, parent_id, label, action_type)
        # `cands` is the capture's scroll-merged clickable list; without it the
        # BFS frontier for this page holds only its first screenful and every
        # row below the fold is unreachable for the rest of the crawl.
        child_actions, _ = enumerate_actions(xml2, self.cc, self.anomaly_cfg,
                                            self.adb, self.package, elems=cands)
        self.utg.add_page(node_id, sig2, activity=focus2,
                          title=title,
                          screenshot=f"{node_id}/screenshot.png",
                          view_tree=f"{node_id}/view.xml", depth=depth,
                          candidate_count=len(child_actions))
        self.utg.add_edge(parent_id, node_id, self._edge_action(action_type),
                          text=label, resource_id=elem.get("resource-id", ""),
                          bounds=elem.get("bounds", ""), center=center,
                          scroll_index=elem.get("scroll_index", 0))
        self._annotate_meta(node_id)
        print(f"  new page {node_id} (depth {depth}, {len(child_actions)} candidates): {label}")
        # enqueue children if within depth budget
        max_depth = self.cc.get("max_depth", -1)
        if max_depth < 0 or depth < max_depth:
            for child in child_actions:
                self.frontier.append({"parent_id": node_id, "depth": depth + 1, "action": child})

    # ----- collect all frontier items that share the same parent ----- #
    def _drain_parent_batch(self, parent_id: str) -> list[dict]:
        """Remove and return all consecutive frontier items with the given parent.
        Non-consecutive items with the same parent are left in place — they will
        form their own batch when the frontier reaches them.  This preserves the
        BFS ordering (depth-first within a parent group) while still batching all
        candidates of one parent into a single navigation round-trip."""
        batch = []
        i = 0
        while i < len(self.frontier):
            if self.frontier[i]["parent_id"] == parent_id:
                batch.append(self.frontier.pop(i))
            else:
                # stop at the first item from a different parent so we don't
                # skip over items that must be processed in order
                break
        return batch

    # ----- purge any non-target-app nodes that crept into the state ----- #
    def _purge_external_nodes(self) -> None:
        bad = [nid for nid, data in self.utg.g.nodes(data=True)
               if nid not in ("__unknown__", "__external__")
               and data.get("kind") == "page"
               and self.package not in data.get("activity", "")]
        if not bad:
            return
        import shutil
        for nid in bad:
            self.utg.g.remove_node(nid)
            d = self.workspace / nid
            if d.exists():
                shutil.rmtree(d)
        self.frontier = [f for f in self.frontier if f["parent_id"] not in set(bad)]
        self.save_state()
        print(f"[purge] removed {len(bad)} external nodes: {bad}")

    # ----- main BFS loop (batched by parent) ----- #
    def run(self):
        if not pc.adb("get-state", serial=self.adb.serial):
            print("[ERR] no adb device"); return
        self._purge_external_nodes()
        self.ensure_root()
        max_pages = self.cc.get("max_pages", 300)
        unreachable: set[str] = set()   # parents we couldn't navigate to this run
        processed = 0

        # Batch strategy: navigate to a parent page ONCE, then process ALL of its
        # queued candidates before moving on.  Each individual candidate is still
        # committed atomically (save_state after each), so crash-resume is safe —
        # already-processed candidates are recognised as duplicates on re-run.
        while self.frontier:
            if len(self.utg.page_nodes()) >= max_pages:
                print(f"reached max_pages={max_pages}; stopping."); break

            parent_id = self.frontier[0]["parent_id"]

            if parent_id not in self.utg.g.nodes or parent_id in unreachable:
                self.frontier.pop(0); self.save_state(); continue

            parent_sig = self.utg.g.nodes[parent_id].get("signature", "")
            if not self.navigate_to_parent(parent_id, parent_sig):
                print(f"  [warn] cannot reach {parent_id}; skipping its candidates")
                unreachable.add(parent_id)
                # drain all items for this parent so we don't re-attempt navigation
                self._drain_parent_batch(parent_id)
                self.save_state(); continue

            # pull every queued candidate for this parent in one shot
            batch = self._drain_parent_batch(parent_id)
            parent_activity = self.utg.g.nodes[parent_id].get("activity", "")
            parent_pkg = self.adb.focus_package(parent_activity)
            if parent_pkg and parent_pkg != self.package:
                print(f"  [skip] parent {parent_id} belongs to {parent_pkg}, not target app")
                self.save_state()
                continue
            parent_title = self.utg.g.nodes[parent_id].get("title", "")
            print(f"--- parent {parent_id} ({parent_title}): "
                  f"{len(batch)} candidates  (frontier {len(self.frontier)} remaining) ---")

            for item in batch:
                if len(self.utg.page_nodes()) >= max_pages:
                    # put remaining items back so they survive a resume
                    self.frontier[0:0] = batch[batch.index(item):]
                    self.save_state()
                    print(f"reached max_pages={max_pages}; stopping."); return

                action = normalize_action_item(item)
                label = action_label(action)
                print(f"  [{processed + 1}] {action.get('type', 'tap')} {label}  "
                      f"(frontier {len(self.frontier)})")
                try:
                    self.process_candidate(item)
                except KeyboardInterrupt:
                    # re-insert unprocessed remainder so resume can continue
                    idx = batch.index(item)
                    self.frontier[0:0] = batch[idx:]
                    self.save_state()
                    raise
                except Exception as exc:
                    print(f"  [error] {type(exc).__name__}: {exc}")

                self.save_state()
                processed += 1

                # after a new page was discovered the device is on that new page;
                # navigate back to the parent before tapping the next candidate.
                # Skip if this was the last item in the batch.
                if item is not batch[-1]:
                    cur_focus = self.adb.current_focus()
                    cur_sig = page_signature(cur_focus, self.adb.dump_xml())
                    if cur_sig != parent_sig:
                        if not self.navigate_to_parent(parent_id, parent_sig):
                            print(f"  [warn] lost parent {parent_id} mid-batch; "
                                  f"re-queueing {len(batch) - batch.index(item) - 1} items")
                            unreachable.add(parent_id)
                            # re-insert the not-yet-processed tail
                            idx = batch.index(item) + 1
                            self.frontier[0:0] = batch[idx:]
                            self.save_state(); break

        self.save_state()
        self.utg.save(self.utg_path)  # export copy for the report tool
        print(f"\nDone. {self.utg.stats()}")
        print(f"State: {self.state_path}")
        build_pages_json.write(self.workspace)


# ====================================================================== #
# Guided crawl engine: static-UTG-prior-driven reconciliation.
#
# Instead of a blind BFS from root, we drive to EACH node of a static UTG
# (produced by android-utg-static), capture its screenshot + view tree, pair
# them onto that static node, and run a bounded local exploration to verify
# static edges (static-only -> confirmed) or record dynamic-only edges/nodes.
# Reuses CrawlEngine's device plumbing (adb, AutoGLM nav, capture_page,
# restart_to_home, _execute_action, anomaly handling, atomic save_state).
# ====================================================================== #
class GuidedCrawlEngine(CrawlEngine):
    def __init__(self, config: dict, only: Optional[set] = None):
        self._only = only
        self._visited: set[str] = set()
        self._home_sig: str = ""  # cached home-page signature (structural verify)
        self._single_activity: bool = False  # Compose-single-host app? (set in run)
        # Targets that failed on their first pass with NO predicted precondition
        # (required_state == []) — the static side had no reason to expect
        # trouble, yet the device disagreed. Rather than guess why (screen
        # content varies too much across apps for a general "looks empty"
        # check to be reliable), we just give them one honest second try after
        # P1_content has pushed sample media / triggered a rescan. Cheap
        # (bounded to however many nodes actually fell in this bucket) and
        # produces zero false "reached" — the second attempt still goes
        # through the same strict verify as the first.
        self._retry_queue: list[dict] = []
        self._retried: set[str] = set()  # avoid infinite loop: retry at most once
        # attempt_triage re-drives (P3_triage). A SEPARATE one-shot ledger from
        # `_retried` on purpose: most triage candidates have ALREADY spent their
        # P1_content retry (that is largely why they are still failing), so
        # reusing `_retried` would make every one of them ineligible and the
        # phase a no-op. Persisted like `_retried`, so the
        # one-re-drive-per-node-ever guarantee survives a restart.
        self._triage_retried: set[str] = set()
        # Prep-sequence ledger — a THIRD ledger, for the same reason
        # `_triage_retried` is separate from `_retried`: a node needing a prep
        # sequence has usually already spent both other retries (an empty
        # collection is exactly the kind of thing that survives a content push),
        # so reusing either would make the prep pass a silent no-op. One prep
        # attempt per node, ever; persisted so that survives a restart.
        self._prep_retried: set[str] = set()
        # A1: resume-safe phase barrier. These are persisted in crawl_state.json
        # so a run that dies mid-P1_content resumes without (a) re-pushing sample
        # media — which would destroy any not-yet-captured empty-state page — or
        # (b) losing the in-memory retry queue. `_phases_done` records which
        # phases fully completed; `_content_populated` gates the one-time media
        # push; `_retried` is persisted so the one-retry-per-node guarantee
        # survives a restart.
        self._phases_done: set[str] = set()
        self._content_populated: bool = False
        # E2: the click-path label sequence of the screen we are currently
        # standing on (set only after a VERIFIED arrival), so the next target
        # can replay just its diverging suffix instead of force-stop restarting.
        # Deliberately NOT persisted to crawl_state.json: on resume the device
        # is in an unknown state, and a stale path would replay from the wrong
        # screen. A fresh process always starts with no reuse base.
        self._cur_path: Optional[list[str]] = None
        # Semantic phrases already tried and failed, PER NODE ({nid: {phrase}}).
        # Node-scoped on purpose: phrases are shared between nodes (one
        # permission blurb is the identity of two distinct overlays), so a
        # global blacklist would rob the second node of its only attempt.
        # In-process only — not persisted, so a resume re-attempts once, which
        # is the same trade `_cur_path` above makes.
        self._failed_semantic: dict[str, set[str]] = {}
        # E4: view tree of the clean home screen, handed from _canonicalize_home
        # to the next replay's first hop so the same screen isn't dumped twice
        # (a dump is ~2.3s and measured as ~22.5s of a ~23s node). Only ever set
        # when no device action followed the dump; consumed once.
        self._home_xml: str = ""
        super().__init__(config)  # sets adb / nav / workspace / utg; runs _load_state
        from static_prior import StaticPrior, slug as _slug, _humanise
        self._slug = _slug
        self._humanise = _humanise
        self.prior_cfg = config.get("prior", {})
        self._hybrid_hosts = self._load_hybrid_hosts()
        self.phase_cfg = config.get("phase", {})
        static_utg = self.prior_cfg.get("static_utg")
        if not static_utg or not Path(static_utg).exists():
            raise RuntimeError(
                f"prior.static_utg not found: {static_utg!r}. Guided mode needs "
                "the static UTG from android-utg-static."
            )
        self.prior = StaticPrior.load(
            static_utg, self.prior_cfg.get("click_paths"),
            strings_xml=self.prior_cfg.get("strings_xml"))
        # Seed the reconciliation graph from the static prior on a fresh run.
        if self.utg.g.number_of_nodes() == 0:
            self.utg = UTG.load(static_utg)
        self.utg.init_reconcile_fields()

    # ----- state: graph + visited set (reuse the atomic single-file scheme) ----- #
    def _load_state(self) -> None:
        if self.state_path.exists():
            try:
                data = json.loads(self.state_path.read_text(encoding="utf-8"))
                self.utg = UTG.from_data(data.get("graph"))
                self._visited = set(data.get("visited", []))
                # A1: restore the phase barrier so resume neither re-pushes
                # media (destroying empty state) nor re-asks the one retry.
                self._phases_done = set(data.get("phases_done", []))
                self._content_populated = bool(data.get("content_populated", False))
                self._retried = set(data.get("retried", []))
                self._triage_retried = set(data.get("triage_retried", []))
                self._prep_retried = set(data.get("prep_retried", []))
                print(f"resumed guided state: {len(self._visited)} nodes visited, "
                      f"{self.utg.g.number_of_nodes()} nodes in graph"
                      f"{' (content already populated)' if self._content_populated else ''}")
                return
            except (json.JSONDecodeError, KeyError) as exc:
                print(f"[warn] crawl_state.json unreadable ({exc}); starting fresh")
        self._visited = set()

    def save_state(self) -> None:
        data = {"version": 2, "mode": "guided",
                "graph": self.utg.to_data(),
                "visited": sorted(self._visited),
                # A1: phase barrier — see __init__. Persisted every commit so a
                # mid-phase death resumes without re-pushing media or re-asking
                # the one-shot retry.
                "phases_done": sorted(self._phases_done),
                "content_populated": self._content_populated,
                "retried": sorted(self._retried),
                "triage_retried": sorted(self._triage_retried),
                "prep_retried": sorted(self._prep_retried)}
        tmp = self.state_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.state_path)

    # ----- arrival verification (strict: device-side positive evidence) ----- #
    def _embedded_children(self, host_id: str) -> list[str]:
        """Direct fragment-embed / containment children of host_id, per the
        static prior. These are same-screen sub-regions, not navigable pages.
        Generic: reads the edge's relation/mechanism marks, no app strings."""
        kids = []
        if host_id not in self.prior.g:
            return kids
        for _u, v, d in self.prior.g.out_edges(host_id, data=True):
            rel = (d.get("args") or {}).get("relation")
            if d.get("mechanism") == "fragment-embed" or rel == "containment":
                kids.append(v)
        return kids

    def _inherit_embedded_children(self, host_id: str, sig: str, focus: str,
                                   folder: str, vmode: str, xml: str) -> None:
        """Reaching a host confirms its embedded (containment) children: they
        render inside the host's screen and have no arrival gesture of their own.
        Pair the host's capture onto each child, mark it reached (inherited), and
        confirm the containment edge. Recurses so a chain (host -> child ->
        grandchild) all inherit. A child's OWN out-edges are then confirmed
        against the HOST as source too (fix B, see _confirm_from_reached_hosts).
        Structural — no app strings."""
        for child in self._embedded_children(host_id):
            cd = self.utg.g.nodes.get(child, {})
            if cd.get("reached"):
                continue
            self.utg.attach_capture(
                child, signature=sig, focus=focus,
                screenshot=f"{folder}/screenshot.png",
                view_tree=f"{folder}/view.xml", reached=True,
                verify=f"embedded-in-host:{host_id}")
            self.utg.confirm_edge(host_id, child, "")
            self._visited.add(child)
            print(f"    inherited [embedded] {host_id} -> {child} (same screen)")
            # A child's out-edges whose target is ALSO present on this same
            # screen (or reachable by a control now visible) should be confirmed
            # from the host context — see _confirm_from_reached_hosts, invoked at
            # end-of-run so all host captures exist first.
            self._inherit_embedded_children(child, sig, focus, folder, vmode, xml)

    def _strict_verify(self, node_id: str, kind: str, focus: str,
                       xml: str, keyword: str, anchor: str = "",
                       keyword_source: str = "") -> tuple[bool, str]:
        """Return (reached, mode). Only *positive device-side evidence* counts as
        reached: mode ∈ {focus-class, keyword, invariant} are high-confidence
        (the device proved page identity). Everything else is NOT reached:
        `invariant-mismatch` / `duplicate-signature` / `off-package` are hard
        rejections; `structural` means we only proved we left home (identity
        UNCONFIRMED — a *candidate* the caller keeps for review, not a reach);
        `hint-only` means the ONLY signal was inbound trigger text (see below);
        `none` means no evidence at all.

        `keyword_source` is the provenance StaticPrior.keyword_source() reported
        for `keyword` — 'label_key' | 'expected_title' | 'node_label' | 'none'.
        It matters because 'label_key' resolves an INBOUND EDGE label: the text
        the user tapped to get here, which by definition renders on the page we
        came FROM. Confirming a reach on it is the same defect as confirming on
        `expected.hint_any` (see _check_invariant): if navigation never left, or
        landed on any sibling showing that same row label, the keyword still
        matches — on the wrong page. So a 'label_key' keyword is downgraded to
        the same weak tier as a hint and cannot confirm alone.

        RATIONALE: an earlier version treated "left home" (`sig != home`) as
        reached. That let AutoGLM land on the wrong page (e.g. the audio-effect
        sheet while targeting 更新软件) and still be recorded reached, poisoning
        both the reach-rate number and the page↔node pairing. Leaving home is
        necessary but NOT sufficient; identity needs a page-specific signal."""
        if self.adb.focus_package(focus) != self.package:
            return False, "off-package"
        # Page-identity invariant (from the static node's `expected` block, if
        # the static pass emitted one): a must-not-contain hit is decisive proof
        # we're on the WRONG page; a must-contain / title hit is decisive proof
        # we're on the RIGHT one. Checked before keyword so a mismatch can veto.
        inv = self.utg.g.nodes.get(node_id, {}).get("expected") or {}
        # Tracks whether we saw weak-but-present evidence (a trigger label echoed
        # on screen). Not enough to confirm; recorded so the final verdict can say
        # `hint-only` instead of the vaguer `structural`, which tells a reviewer
        # the capture matched a TAP LABEL rather than nothing at all.
        weak_hit = False
        if inv:
            verdict = _check_invariant(inv, xml)
            if verdict == "mismatch":
                return False, "invariant-mismatch"
            if verdict == "weak":
                weak_hit = True
            if verdict == "match":
                # Overlay guard: a dialog/sheet/menu node's invariant title (e.g.
                # "Wind") ALSO appears on the PARENT screen that triggers it (the
                # settings row labelled "Wind"). If AutoGLM opened the dialog then
                # dismissed it before capture (it likes to tap Cancel after a
                # "tap X" instruction), the invariant still matches — on the
                # parent page, not the dialog — falsely reporting reached and
                # pairing the parent's screenshot onto the overlay node. Require a
                # real modal container in the tree to confirm an overlay: a title
                # match with NO modal present means the overlay is NOT on screen.
                # Generic framework markers, no app strings.
                if (kind in ("dialog", "sheet", "menu")
                        and not modal_overlay_present(xml, self._screen_size())):
                    return False, "overlay-dismissed"
                # Exclusivity: the token matched, but is it DISCRIMINATING? If a
                # rival node's identity token sits earlier in the tree, this
                # screen's header belongs to that node and our token only matched
                # a row in its body. Confirming here is how two different routes
                # ended up sharing one screenshot (and one view_signature).
                if self._ambiguous_title_match(node_id, xml):
                    return False, "invariant-ambiguous"
                return True, "invariant"
        if kind in ("activity", "host-activity"):
            # node_id is "activity:ClassName" or "activity:pkg.ClassName" —
            # strip the kind prefix first, THEN take the last dot segment.
            # (A prior version did node_id.split(".")[-1] directly, which is a
            # no-op on bare "activity:ClassName" ids with no dot, so cls was
            # the whole "activity:ClassName" string and could never match
            # `focus` — every activity-kind node silently fell through to
            # keyword/structural instead of the intended focus-class check.)
            cls = node_id.split("activity:", 1)[-1].split(".")[-1]
            if cls.lower() in (focus or "").lower():
                return True, "focus-class"
            if not self._single_activity:
                return False, "focus-class"
        # Signature dedup: if the page we landed on is already paired with a
        # different node, this navigation went to the wrong place.
        sig = page_signature(focus, xml)
        prior_owner = self.utg.bridge_signature(sig)
        if prior_owner and prior_owner != node_id:
            # B1: data-state variants (`#empty` / `#populated`) of one physical
            # route hash to the SAME page_signature, so the second one attempted
            # would normally lose to duplicate-signature. If THIS node is a
            # variant and the live screen's structural data-state matches this
            # variant's expected state, it's a legitimate distinct capture of the
            # same route in a different data state — accept it. Structural only
            # (empty list vs populated list), no app strings.
            node_variant = self.utg.g.nodes.get(node_id, {}).get("variant", "")
            if node_variant in ("empty", "populated"):
                if data_state_marker(xml) == node_variant:
                    return True, f"data-state:{node_variant}"
            # Root/home collision: a launcher Activity and its auto-loaded initial
            # fragment ARE the same physical screen, so they legitimately share a
            # page_signature (more so now that volatile content is excluded from
            # it). Whichever is verified first binds the signature; the other must
            # NOT be rejected as landing on the "wrong" page. If THIS node is a
            # root/0-click home node and the live page is the baselined home
            # signature, accept it — the shared signature is proof of arrival, not
            # a misnavigation. Both endpoints being home-family is the guard, so a
            # genuine duplicate (two unrelated nodes) still rejects. No app strings.
            if (self._home_sig and sig == self._home_sig
                    and self._is_root_node(node_id)):
                return True, "home-signature"
            return False, "duplicate-signature"
        # routes / overlays / modes (and single-Activity 'activity' fall-through):
        # a real on-screen label — the node's keyword OR the breadcrumb-tail
        # anchor — must actually appear in the view tree.
        if keyword and not _is_code_name(keyword) and keyword in xml:
            # A keyword resolved from an INBOUND EDGE label_key is trigger text,
            # not page identity — same weak tier as expected.hint_any. Record the
            # hit and keep looking rather than confirming on it.
            if keyword_source == "label_key":
                weak_hit = True
            else:
                return True, "keyword"
        # The breadcrumb-tail anchor is ALWAYS trigger text (it is literally the
        # last tap in the navigation instruction), so confirming on it is circular
        # by construction — it proves the navigator followed the instruction, not
        # that the instruction led to the right page. Weak tier only.
        if anchor and not _is_code_name(anchor) and anchor in xml:
            weak_hit = True
        # Data-state variant, no signature collision: the B1 branch above only
        # runs when some OTHER node already owns this page, but the two variants
        # of a route collide only if both were captured in the same session state
        # — after an empty-state wipe the base's signature differs from the
        # variant's, so dedup never fires and B1 is never consulted. What makes a
        # variant's identity is the DATA STATE of the page, not a title (these
        # pages are the base route rendered empty, so they share its heading and
        # their static `expected` holds nothing but inbound tap labels — no
        # title_any can ever exist for them). Confirm on the pairing that defines
        # the node: we are inside the app, the live tree's structural data-state
        # matches what this variant represents, and the base route it varies is
        # itself reached (so the page family is right, not an unrelated screen
        # that happens to be equally empty). Structural only — data_state_marker
        # reads collection-container children, no app strings. Without this the 7
        # `#empty` variants on the SuvineMusicX 08007 run could only ever land on
        # `hint-only`: their captures were CORRECT and still counted unreached.
        node_variant = self.utg.g.nodes.get(node_id, {}).get("variant", "")
        if node_variant in ("empty", "populated"):
            base_id = self.utg.g.nodes.get(node_id, {}).get("variant_of") or ""
            base = self.utg.g.nodes.get(base_id) if base_id else None
            if (base and base.get("reached")
                    and data_state_marker(xml) == node_variant):
                return True, f"data-state:{node_variant}"

        # Root / 0-click home page: the launcher's initial page is often
        # title-less and auto-loaded (no toolbar heading, so expected is null;
        # no inbound tap label, so no keyword; single-Activity, so focus-class
        # can't disambiguate) — leaving it with no anchor at all. But the static
        # prior KNOWS which node is the root / reached at 0 clicks, and the home
        # signature was baselined on the canonical launch screen. If this node IS
        # that root AND the live page matches _home_sig, that equality is itself
        # positive proof we are on the home page. Root identity comes from the
        # prior graph (self._is_root_node), not any app string.
        if self._home_sig and sig == self._home_sig and self._is_root_node(node_id):
            return True, "home-signature"
        # Overlay structural evidence: a dialog/sheet/menu node is often
        # title-less and icon-only (no invariant, no keyword, single-Activity so
        # no focus-class) — the search bottom sheet is the canonical case. But a
        # modal container in the view tree (design_bottom_sheet / AlertDialog
        # panels / popup window) is positive structural proof that THIS overlay
        # kind of page is on screen, AND the signature differs from home (so we
        # didn't just fail to open it). Together that is enough to confirm a
        # title-less overlay at medium confidence, rather than parking a correct
        # capture in _attempts/ forever. Generic framework markers, no app strings.
        if (kind in ("dialog", "sheet", "menu")
                and self._home_sig and sig != self._home_sig
                and modal_overlay_present(xml, self._screen_size())):
            return True, "overlay-structural"
        # No positive identity signal. If we at least left home, keep it as a
        # `structural` CANDIDATE (not reached) so a human can review the capture;
        # otherwise it's `none`. `hint-only` is the same non-reach as `structural`
        # but names WHY it is uncertain: some trigger label was on screen, which is
        # exactly the evidence that used to (wrongly) confirm these nodes. Nodes
        # landing here are the ones worth a human look — most are title-less pages
        # whose static `expected` holds nothing but inbound tap labels.
        if weak_hit:
            return False, "hint-only"
        if self._home_sig and sig != self._home_sig:
            return False, "structural"
        return False, "none"

    def _title_token_owners(self) -> dict:
        """Reverse index {strong identity token -> {node_id, ...}} over EVERY
        node's `expected.title_any` / `expected.must_contain_any`.

        Purpose: decide whether a token that matched is actually DISCRIMINATING.
        A strong token is only proof of identity if it identifies ONE page. When
        two nodes claim the same token, a match tells you nothing about which of
        them you are on — and the loser is recorded reached against the winner's
        screen.

        Two distinct ways this bites, both observed:
          - Two different pages legitimately share a token (a settings row and
            the sub-page it opens are both titled with the same string; a
            promotional/upsell screen lists the names of the very features whose
            detail pages are separate nodes). A substring test over the whole
            view tree cannot tell the row from the page.
          - A shared/parameterized modal is modelled as ONE node whose token set
            is the union of every call site's wording, so any one of them matches
            anywhere.

        Built lazily once per run and cached — the static node set doesn't change
        mid-crawl. Generic: reads only the `expected` blocks the static pass
        emits, never any app-specific string."""
        idx = getattr(self, "_ttoken_idx", None)
        if idx is not None:
            return idx
        idx = {}
        for nid, d in self.utg.g.nodes(data=True):
            exp = d.get("expected") or {}
            toks = (list(exp.get("title_any") or [])
                    + list(exp.get("must_contain_any") or []))
            for t in toks:
                if t:
                    idx.setdefault(t, set()).add(nid)
        self._ttoken_idx = idx
        return idx

    def _ambiguous_title_match(self, node_id: str, xml: str) -> bool:
        """True when this node's strong-token match is NOT discriminating, judged
        by DOCUMENT ORDER: some other node's identity token appears EARLIER in the
        view tree than this node's own.

        Why order and not mere presence: a page legitimately displays the titles
        of pages it links to (a settings list shows a row per sub-page; a hub
        screen shows a card per section). Flagging on presence alone would reject
        every such hub — the tokens really are all there. But a page's OWN title
        renders in its header, ahead of its body content, so the node whose token
        comes FIRST is the one the screen belongs to; a node whose token shows up
        only further down is looking at a row, not at its own heading.

        That yields the invariant we actually want — one screen confirms at most
        one node — and it fires exactly on the observed failure: a hub screen
        listing feature names while separate nodes exist for those features'
        detail pages, where each detail node's token matched the hub's row text.

        Data-state variants (`#empty`/`#populated`) and their base route describe
        the SAME physical page, so they are not rivals; collapsing them by family
        keeps the existing variant flow intact.

        Note this cannot separate two nodes whose tokens are BOTH absent from the
        header — e.g. a shared modal modelled as one node with a union of every
        call site's wording. That needs the node to be split per call site
        (a static-side fix); this check is about not confirming the wrong one of
        two nodes that do have distinct headings."""
        def _family(nid: str) -> str:
            # Strip a variant suffix so a base route and its #empty/#populated
            # children collapse to one family key.
            return nid.split("#", 1)[0]

        me = _family(node_id)
        idx = self._title_token_owners()
        mine, rivals = [], []
        for tok, owners in idx.items():
            if not tok:
                continue
            fams = {_family(o) for o in owners}
            if me in fams:
                mine.append(tok)
            if fams - {me}:
                rivals.append(tok)
        if not mine or not rivals:
            return False
        best_mine = min((xml.find(t) for t in mine if xml.find(t) >= 0),
                        default=-1)
        if best_mine < 0:
            return False
        best_rival = min((xml.find(t) for t in rivals if xml.find(t) >= 0),
                         default=-1)
        return best_rival >= 0 and best_rival < best_mine

    def _is_root_node(self, node_id: str) -> bool:
        """True if node_id is the app's root / 0-click home per the static prior:
        either the prior's declared root, or a node reached in 0 clicks (the
        launcher's auto-loaded initial fragment, whose inbound edge the static
        pass stamped args.action:"default"). Pure graph/prior lookup, no app
        strings; used only to let a home-signature match confirm a title-less
        launcher page that has no other identity anchor."""
        prior = getattr(self, "prior", None)
        if prior is None:
            return False
        try:
            if getattr(prior, "root", None) == node_id:
                return True
        except Exception:
            pass
        # 0-click home: click_paths marks it with clicks==0 (launch + default hop).
        try:
            if hasattr(prior, "click_depth") and prior.click_depth(node_id) == 0:
                return True
        except Exception:
            pass
        return False

    # ----- re-navigate to a static node between exploration taps ----- #
    def _renavigate(self, node_sig: str, breadcrumb: str) -> bool:
        # A hybrid runtime is its own navigation stack in its own task, so the
        # single BACK below walks the RUNTIME's history and lands on another of
        # its pages — still "in the package", still passing every guard. Escape
        # it explicitly first; otherwise the probe below reports a mismatch and
        # the relaunch path is entered from inside the stack.
        if self._hybrid_hosts and self.in_hybrid_stack(self.adb.current_focus()):
            self._escape_hybrid()
        if self.cc.get("back_probe_before_autoglm", True):
            self.adb.back()
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            if page_signature(self.adb.current_focus(), self.adb.dump_xml()) == node_sig:
                return True
        self.restart_to_home()
        if breadcrumb:
            self.nav.navigate_to(breadcrumb)
        return page_signature(self.adb.current_focus(), self.adb.dump_xml()) == node_sig

    def _safe_slug(self, s: str) -> str:
        return re.sub(r"[^\w]", "_", s)[:80]

    # ----- annotate a captured folder's meta.json with node + breadcrumb ----- #
    def _annotate_guided_meta(self, folder_name: str, node_id: str,
                              breadcrumb: str, reached: bool) -> None:
        meta_path = self.workspace / folder_name / "meta.json"
        if not meta_path.exists():
            return
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return
        meta["node_id"] = node_id
        meta["page_name"] = self.utg.g.nodes.get(node_id, {}).get("label", node_id)
        meta["breadcrumb"] = breadcrumb
        meta["reached"] = bool(reached)
        # Integrity gate. A capture is a claim: "this folder shows node X". The
        # screenshot and the tree are sampled from the device, and nothing used
        # to check them against the claim — so a run that drifted produced
        # folders named after pages they do not contain, which is worse than a
        # missing page because it reads as resolved. Measured on one app: 6
        # captures of a hybrid runtime, each filed under the native control the
        # crawler believed it had tapped. The check is cheap and uses only what
        # the capture already recorded about itself.
        suspect = self._capture_mismatch(meta, node_id)
        if suspect:
            meta["suspect"] = True
            meta["suspect_reason"] = suspect
            print(f"    ! SUSPECT capture for {node_id}: {suspect}")
        else:
            meta.pop("suspect", None)
            meta.pop("suspect_reason", None)
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2),
                             encoding="utf-8")

    def _capture_mismatch(self, meta: dict, node_id: str) -> str:
        """Why this capture contradicts `node_id`, or "" when it is consistent.

        Deliberately narrow — it only reports what the recorded focus makes
        certain, so it can never veto a legitimate capture:

          * the foreground belongs to a declared HYBRID runtime while the claimed
            node is not a hybrid node. A fragment or dialog node does not name
            its host activity, so no name comparison is possible for those, but
            a hybrid host is never the host of a native node;
          * for an `activity:` node — the only kind whose own name IS the
            component — the focused class is a different activity, counting
            `<activity-alias>` names as the same page (the runtime reports the
            alias, and treating it as a different page mints a duplicate).
        """
        info = meta.get("activity_info") or {}
        focus = info.get("current_focus") or info.get("resumed_activity") or ""
        if not focus:
            return ""
        node = self.utg.g.nodes.get(node_id, {})
        if self.in_hybrid_stack(focus) and node.get("kind") != "hybrid":
            return f"foreground is a hybrid-stack host, not {node_id}"
        if not node_id.startswith("activity:"):
            return ""
        m = re.search(r"[\w.]+/([\w.$]+)", focus)
        if not m:
            return ""
        cls = m.group(1)
        short = cls.rsplit(".", 1)[-1]
        expected = {node.get("label") or node_id.split(":", 1)[-1]}
        fqn = node.get("fqn")
        if fqn:
            expected.add(fqn.rsplit(".", 1)[-1])
        for alias in node.get("aliases") or ():
            expected.add(str(alias).rsplit(".", 1)[-1])
        if short in expected:
            return ""
        return f"foreground activity is {short}, expected one of " \
               f"{sorted(expected)}"

    # ----- bounded local exploration to confirm / augment edges ----- #
    def _pending_static_edges(self, node_id: str) -> dict[str, str]:
        """{on-screen label -> target node id} for this node's outgoing
        static-only edges that haven't been confirmed yet — i.e. what a real
        user would tap next that we already suspect leads somewhere, per the
        static prior. Used both to prioritise exploration AND to know exactly
        which static node a matching tap is expected to land on (so it can be
        verified even though that target has never been visited itself yet).
        Purely derived from whatever android-utg-static already put in the
        graph, so this is the same for every app the crawler runs against."""
        pending: dict[str, str] = {}
        if node_id not in self.utg.g:
            return pending
        for _u, v, data in self.utg.g.out_edges(node_id, data=True):
            if data.get("status") != "static-only":
                continue
            lab = (data.get("args") or {}).get("label") or ""
            if lab and not _is_code_name(lab):
                pending[lab] = v
        return pending

    def _pending_static_labels(self, node_id: str) -> set[str]:
        """Back-compat label-only view of `_pending_static_edges`."""
        return set(self._pending_static_edges(node_id))

    @staticmethod
    def _elem_key(elem: dict) -> tuple:
        """Dedup identity for an element already tapped in this explore call.

        Delegates to the module-level `elem_identity` so the tap loop can never
        again be COARSER than enumeration: a key that dropped text and
        content-desc merged every row of a list into a single candidate (see
        `elem_identity` for the measurement). Identity only has to be stable
        within one `_bounded_explore` call — which enumerates once, up front —
        so it is safe for it to be as specific as enumeration's own key.
        """
        return elem_identity(elem)

    def _land_on_pending_target(self, node_id: str, dst_nid: str, label: str,
                                focus: str, xml: str) -> bool:
        """A tap whose label matched a `static-only` out-edge landed somewhere;
        verify (via the SAME strict check `_visit_node` uses for a normal
        visit) whether it is actually the edge's predicted target `dst_nid`.
        On success: confirm the edge, pair this capture onto `dst_nid` as if
        it had been visited directly (so the main loop skips it later), and
        return True. This lets a hub page's exploration close static edges to
        children that have never been visited themselves yet — the previous
        code could only recognise a target via `bridge_signature`, which is
        empty until a node has its own official visit, so it always missed
        this case and fell through to inventing a duplicate dynamic node."""
        if dst_nid not in self.utg.g:
            return False
        kind = self.utg.g.nodes[dst_nid].get("kind", "")
        keyword = self.prior.expected_keyword(dst_nid) if dst_nid in self.prior.g else ""
        ksrc = self.prior.keyword_source(dst_nid) if dst_nid in self.prior.g else ""
        reached, vmode = self._strict_verify(dst_nid, kind, focus, xml, keyword,
                                            label, ksrc)
        if not reached:
            return False
        folder = self._slug(dst_nid)
        dfolder = "_dyn_tmp_explore_" + self._safe_slug(dst_nid)[:40]
        cap = self.capture_page(dfolder)
        if cap is None:
            return False
        f2, x2, _ = cap
        sig2 = page_signature(f2, x2)
        self._promote_capture(dfolder, folder)
        self.utg.attach_capture(
            dst_nid, signature=sig2, focus=f2,
            screenshot=f"{folder}/screenshot.png",
            view_tree=f"{folder}/view.xml", reached=True, verify=vmode)
        self.utg.confirm_edge(node_id, dst_nid, label)
        self._annotate_guided_meta(folder, dst_nid,
                                   f"{self.prior.breadcrumb(node_id)} > {label}", True)
        self._visited.add(dst_nid)
        print(f"    confirmed via explore [{vmode}]: {node_id} -> {dst_nid} ({label})")
        # Containment inheritance also applies when a node is reached via
        # exploration (not just the main guided visit) — e.g. MainSettingsFragment
        # is confirmed here by tapping it from home, and its embedded child
        # SettingsFragment must inherit the same-screen reach. Same fix B path.
        self._inherit_embedded_children(dst_nid, sig2, f2, folder, vmode, x2)
        return True

    # ----- B4: retry a failed node via its OTHER static in-edges ----- #
    def _try_alternate_inbound_edges(self, node_id: str, kind: str,
                                     keyword: str, target: dict) -> tuple[bool, str]:
        """After the default breadcrumb (click_paths' single shortest-path
        in-edge) fails to verify node_id, try every OTHER static in-edge whose
        SOURCE is already reached. A node commonly has many call sites feeding
        into it — a shared confirm dialog opened from a dozen different
        screens — and click_paths only ever picked one of them as the default
        breadcrumb. If any other call site's source is already confirmed
        reachable, walk there (cheap, already known-good) and fire that
        specific edge's own trigger (tap its label, or long-press for
        enter-mode edges) rather than accepting defeat because the ONE
        breadcrumb that was tried happened to be the hardest one.

        Returns (reached, vmode) — vmode is whatever _strict_verify reported,
        or "" if no alternate edge was even attempted (e.g. none of the other
        sources are reached yet, or there simply are no other in-edges).
        Bounded by the same explore_budget_max the node's own exploration
        would use, so a heavily-shared node can't blow the crawl's time
        budget trying every source unconditionally."""
        edges = self.prior.inbound_edges(node_id)
        if len(edges) <= 1:
            return False, ""
        max_tries = int(self.prior_cfg.get("explore_budget_max", 20))
        tried = 0
        for e in edges:
            if tried >= max_tries:
                break
            src = e["source"]
            label = e.get("label") or ""
            if src == node_id or src not in self.utg.g:
                continue
            src_data = self.utg.g.nodes.get(src, {})
            if not src_data.get("reached"):
                continue  # only walk to sources we already know are reachable
            if not label or _is_code_name(label):
                continue  # no real on-screen anchor to act on
            tried += 1
            src_bc = self.prior.breadcrumb(src) if src in self.prior.g else ""
            if not self._renavigate(src_data.get("view_signature", ""), src_bc):
                self.restart_to_home()
                if src_bc:
                    self.nav.navigate_to(src_bc)
            xml = self.adb.dump_xml()
            center = find_label_center(xml, [label])
            if center is None:
                continue
            mechanism = e.get("mechanism", "")
            if mechanism == "enter-mode":
                self.adb.long_press(*center)
            else:
                self.adb.tap(*center)
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            self.adb.wait_idle()
            focus = self.adb.current_focus()
            xml2 = self.adb.dump_xml()
            reached, vmode = self._strict_verify(node_id, kind, focus, xml2, keyword,
                                                label, target.get("keyword_source", ""))
            if not reached:
                continue
            attempt_rel = f"_attempts/{self._slug(node_id)}"
            captured = self.capture_page(attempt_rel)
            if captured is None:
                continue
            focus3, xml3, _ = captured
            if not reached:
                reached, vmode = self._strict_verify(node_id, kind, focus3, xml3, keyword,
                                                    label, target.get("keyword_source", ""))
            if not reached:
                continue
            sig3 = page_signature(focus3, xml3)
            folder = self._slug(node_id)
            self._promote_capture(attempt_rel, folder)
            ds = data_state_marker(xml3)
            self.utg.attach_capture(
                node_id, signature=sig3, focus=focus3,
                screenshot=f"{folder}/screenshot.png",
                view_tree=f"{folder}/view.xml", reached=True, verify=vmode,
                data_state=ds)
            self.utg.confirm_edge(src, node_id, label)
            self.utg.g.nodes[node_id].pop("last_attempt", None)
            self._annotate_guided_meta(folder, node_id, f"{src_bc} > {label}", True)
            print(f"    confirmed via alternate in-edge [{vmode}]: "
                  f"{src} -> {node_id} ({label})")
            return True, vmode
        return False, ""

    def _bounded_explore(self, node_id: str, node_sig: str,
                         xml: str, breadcrumb: str, budget: int,
                         candidates: Optional[list] = None) -> None:
        pending_edges = self._pending_static_edges(node_id)
        static_pending = len(pending_edges)

        # Enumerate BEFORE sizing the budget. The budget has to be sized against
        # the work that is actually ON the page, and until the page is
        # enumerated the only thing known about it is what static predicted.
        all_actions, web_reason = enumerate_actions(
            xml, self.cc, self.anomaly_cfg, self.adb, self.package,
            elems=candidates)
        if web_reason:
            # Stamped on the NODE, not just logged: a hybrid page with no
            # candidates is indistinguishable from a leaf in the graph, and a
            # coverage number computed over it would count an unknown number of
            # unreached screens as one reached page.
            self.utg.node_attrs(node_id).update(
                enumerable=False, enumerable_reason=web_reason)

        # ---- budget ---- #
        # Scale the tap budget to how much work this node has outstanding, so a
        # hub gets more taps than a leaf. The driver is `max(static_pending,
        # on-screen candidates)`, and the CEILING comes from config alone.
        #
        # It used to be `min(static_pending, ceiling)`, which made the ceiling
        # itself a function of the static prior — so the DISCOVER round, whose
        # entire purpose is to find what static did not predict, was budgeted by
        # how much static had predicted. The degenerate case is not rare: a node
        # whose static out-edges carry no usable label (edges emitted from a
        # code trigger rather than a screen string) yields static_pending == 0,
        # so the ceiling collapsed to 0 and the node got the bare floor no matter
        # how much was on screen. Measured on one app: a home screen with 24
        # distinct clickable entries, 5 static out-edges all label-less -> budget
        # 5, of which the discover round reached 2.
        #
        # A page can now cost up to the configured ceiling in AutoGLM
        # renavigations, which is what the ceiling is for; lower
        # `explore_budget_max` to trade coverage back for run time.
        max_budget = int(self.prior_cfg.get("explore_budget_max", 20))

        # B2: overlay parents get a higher ceiling. Trigger-state overlays
        # (dialog/sheet/menu) are reached by a specific gesture on a specific
        # element, so a hub whose pending edges point at several overlays needs
        # more taps than the plain ceiling to actually hit them. Generic: the
        # target kind comes straight from the static prior, no app strings.
        overlay_pending = sum(
            1 for dst in pending_edges.values()
            if self.utg.g.nodes.get(dst, {}).get("kind") in ("dialog", "sheet", "menu"))
        if overlay_pending:
            max_budget = max(max_budget, int(
                self.prior_cfg.get("explore_budget_overlay_max", 30)))

        # Counted over ELEMENTS, not over `all_actions`: the two synthetic
        # pager-swipe probes appended to every page are not outstanding work and
        # must not inflate a leaf's budget.
        n_elems = sum(1 for a in all_actions if a.get("type") != "swipe")
        outstanding = max(static_pending, n_elems)
        budget = max(budget, min(outstanding, max_budget))
        # Said out loud, because the difference between "this page had nothing on
        # it" and "this page was cut off at the ceiling" is invisible in the graph.
        print(f"    explore {node_id}: budget {budget} "
              f"(candidates={n_elems}, static_pending={static_pending}, "
              f"ceiling={max_budget})"
              + (f" — {outstanding - budget} candidate(s) beyond the ceiling"
                 if outstanding > budget else ""))

        def _matching_targets(label: str) -> list[str]:
            return [dst for lab, dst in pending_edges.items()
                    if lab in label or label in lab]

        # Split into two rounds instead of one flat priority sort: verifying a
        # tap against its PREDICTED static target (round 1) is a different
        # operation from discovering an unpredicted page (round 2), and round
        # 1 must exhaust its candidates first — a real user exploring a hub
        # page (SETTINGS) would work through the labelled rows before poking
        # at anything else. Both rounds draw from the same `budget` pool.
        verify_actions, discover_actions = [], []
        for action in all_actions:
            label = action_label(action)
            (verify_actions if _matching_targets(label) else discover_actions).append(action)

        clicked: set = set()  # elem identities already tapped this call
        remaining = budget
        lost = False    # position on this page could not be re-established

        def _back_home() -> bool:
            """Re-establish position on this node; False once it is hopeless.

            `_renavigate` has always RETURNED whether it got back, and every
            call site here discarded it. That is the single most expensive bug in
            this file: once a tap lands somewhere BACK cannot undo — a
            hybrid-runtime screen in its own task, an OEM surface, a flow that
            re-enters at a different point — the loop kept tapping the recorded
            coordinates of a page that is no longer on screen, and attributed
            whatever appeared to the label it MEANT to tap. The result is not a
            missing page, it is a capture that looks resolved and is not:
            measured on one app, 6 consecutive dynamic pages recorded under the
            native labels of controls that were never touched.

            The rule is the one the verify round already applies to targets,
            extended to POSITION: without confirmation, emit nothing. Stopping
            here loses the remaining candidates for this visit; continuing loses
            the trustworthiness of everything after it.
            """
            nonlocal lost
            if self._renavigate(node_sig, breadcrumb):
                return True
            lost = True
            self.utg.node_attrs(node_id)["explore_truncated"] = \
                "renavigate_failed"
            print(f"    ! lost position on {node_id}; stopping exploration "
                  f"here — {remaining} candidate(s) not tried")
            return False

        def _run(action: dict) -> Optional[tuple[str, str, str, str]]:
            """Execute one candidate; returns (label, focus, xml, pre_sig) or
            None if the tap was a no-op / failed to produce a settled capture.

            `pre_sig` is the signature of the page AS IT STOOD when the tap
            landed. For a candidate recorded below the fold that is the SCROLLED
            page, whose structural signature is legitimately not `node_sig` — so
            a tap that changes nothing would otherwise read as a transition to an
            unknown page and mint a phantom node for a screen we were already on.
            """
            nonlocal remaining
            elem = action.get("elem") or {}
            ekey = self._elem_key(elem)
            if ekey in clicked:
                return None
            clicked.add(ekey)
            label = action_label(action)
            center, _ = self._execute_action(action, page_xml=xml)
            if action.get("type") != "swipe" and center is None:
                # A failed scroll-restore leaves the device scrolled somewhere,
                # so position has to be re-established before the next
                # candidate; a plain no-op (already tapped, no center) has not
                # moved anything and must not pay for a renavigate.
                if int(elem.get("scroll_index", 0) or 0):
                    _back_home()
                return None
            remaining -= 1
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            self.adb.wait_idle()
            focus = self.adb.current_focus()
            x = self.adb.dump_xml()
            return label, focus, x, (self._pretap_sig or node_sig)

        # ---- round 1: verify taps whose label matches a static-only edge ---- #
        for action in verify_actions:
            if remaining <= 0 or lost:
                break
            result = _run(action)
            if result is None:
                continue
            label, focus, x, pre_sig = result

            reason = detect_anomaly(self.adb, focus, x, self.package,
                                    self.anomaly_cfg, label)
            if reason == "sensitive":
                self.utg.add_dynamic_edge(node_id, "__sensitive__",
                                          action="tap", label=label, status="blocked")
                self.utg.ensure_sentinel("__sensitive__")
                self._recover_from_sensitive()
                if not _back_home():
                    break
                continue

            sig = page_signature(focus, x)
            if sig in (node_sig, pre_sig):
                if not _back_home():
                    break
                continue  # no transition (toggle / no-op / scrolled in place)

            dst = self.utg.bridge_signature(sig)
            if dst:
                if not self.utg.confirm_edge(node_id, dst, label):
                    self.utg.add_dynamic_edge(node_id, dst, action="tap", label=label)
                if not _back_home():
                    break
                continue

            landed = False
            for dst_nid in _matching_targets(label):
                if self._land_on_pending_target(node_id, dst_nid, label, focus, x):
                    landed = True
                    break
            # A verify-round tap that didn't land on its predicted target is
            # NOT evidence of a new page — we had a specific expectation and
            # it wasn't met (wrong element, edge doesn't actually hold from
            # here, etc). Leave the static edge as-is and move on without
            # fabricating a dynamic node from an inconclusive attempt.
            if not _back_home():
                break

        # ---- round 2: discover pages the static pass never predicted ---- #
        for action in discover_actions:
            if remaining <= 0 or lost:
                break
            result = _run(action)
            if result is None:
                continue
            label, focus, x, pre_sig = result

            reason = detect_anomaly(self.adb, focus, x, self.package,
                                    self.anomaly_cfg, label)
            if reason == "sensitive":
                self.utg.add_dynamic_edge(node_id, "__sensitive__",
                                          action="tap", label=label, status="blocked")
                self.utg.ensure_sentinel("__sensitive__")
                self._recover_from_sensitive()
                if not _back_home():
                    break
                continue

            sig = page_signature(focus, x)
            if sig in (node_sig, pre_sig):
                # No transition. If the tap happened below the fold the device
                # is still scrolled, so position must be restored before the
                # next candidate replays its own scroll count from the top.
                if sig != node_sig and not _back_home():
                    break
                continue  # no transition (toggle / no-op / scrolled in place)

            dst = self.utg.bridge_signature(sig)
            if dst:
                if not self.utg.confirm_edge(node_id, dst, label):
                    self.utg.add_dynamic_edge(node_id, dst, action="tap", label=label)
                if not _back_home():
                    break
                continue

            # a page we have not paired with any static node yet: capture it.
            # The signature must be HASHED into the folder name, not truncated
            # to it: a signature begins with the component, so every distinct
            # page of one Activity truncates to the SAME 40 characters and each
            # capture overwrote the previous one in place. Measured on one app:
            # 6 different embedded-runtime pages, one folder.
            dfolder = ("_dyn_tmp_" + self._safe_slug(sig)[:40] + "_"
                       + hashlib.sha1(sig.encode("utf-8")).hexdigest()[:8])
            cap = self.capture_page(dfolder)
            if cap is None:
                if not _back_home():
                    break
                continue
            f2, x2, _ = cap
            sig2 = page_signature(f2, x2)
            dst2 = self.utg.bridge_signature(sig2)
            if dst2:
                self._delete_page_folder(dfolder)
                if not self.utg.confirm_edge(node_id, dst2, label):
                    self.utg.add_dynamic_edge(node_id, dst2, action="tap", label=label)
            else:
                title = semantic_page_name(f2, x2, label)
                did = self.utg.add_dynamic_node(
                    sig2, title=title, focus=f2,
                    screenshot="", view_tree="")
                # Rename temp folder to sequential slug (dyn_001, dyn_002, …)
                named_folder = self._slug(did)
                old_path = self.workspace / dfolder
                new_path = self.workspace / named_folder
                if old_path.exists():
                    if new_path.exists():
                        # Leftover from a prior run with the same dyn counter
                        # (e.g. a --reset that only cleared crawl_state.json,
                        # not on-disk folders) — os.rename refuses to replace
                        # an existing directory on Windows, so clear it first.
                        shutil.rmtree(new_path, ignore_errors=True)
                    old_path.rename(new_path)
                self.utg.g.nodes[did]["screenshot"] = f"{named_folder}/screenshot.png"
                self.utg.g.nodes[did]["view_tree"] = f"{named_folder}/view.xml"
                self.utg.add_dynamic_edge(node_id, did, action="tap", label=label)
                print(f"    + dynamic-only page {did}: {label}")
            if not _back_home():
                break

        # ---- round 3 (B2): long-press pass for context-menu overlays ---- #
        # Many context menus (a song/playlist/folder row's menu) open ONLY on
        # long-press, which the tap-based rounds above can never trigger. If
        # this parent still has unconfirmed overlay-target edges and budget is
        # left, long-press a few content rows and see if an overlay appears.
        # Generic + deterministic: rows come from _pick_collection_item (the
        # same item picker requires_instance nodes use), gesture is long_press,
        # no app strings, no AutoGLM.
        if remaining > 0 and overlay_pending and not lost \
                and self._renavigate(node_sig, breadcrumb):
            lp_budget = min(remaining, int(self.prior_cfg.get("longpress_rows_max", 3)))
            for _i in range(lp_budget):
                item = self._pick_collection_item(self.adb.dump_xml())
                if not item or not item.get("center"):
                    break
                cx, cy = item["center"]
                self.adb.long_press(cx, cy)
                remaining -= 1
                time.sleep(self.cc.get("tap_settle_seconds", 1.2))
                self.adb.wait_idle()
                focus = self.adb.current_focus()
                x = self.adb.dump_xml()
                sig = page_signature(focus, x)
                if sig == node_sig:
                    continue  # long-press did nothing here
                dst = self.utg.bridge_signature(sig)
                if dst:
                    if not self.utg.confirm_edge(node_id, dst, "long-press"):
                        self.utg.add_dynamic_edge(node_id, dst,
                                                  action="long_press", label="long-press")
                    print(f"    long-press -> confirmed overlay: {dst}")
                if not _back_home():
                    break

    # ----- visit one static node: navigate -> verify -> capture -> explore ----- #
    def _launch_activity(self, nid: str) -> bool:
        """Directly start an activity node via `am start` — far more reliable
        than driving AutoGLM through a breadcrumb, and works even for orphan
        activities with no static path from home. Returns True only if the
        current focus lands on that activity's class; on any failure returns
        False so the caller can fall back to AutoGLM navigation."""
        # The node id carries the SIMPLE class name (`activity:MainActivity`) —
        # that is the id contract manifest.py writes and every other consumer
        # uses — so requiring a dot here made this method return False for
        # every node of every app whose ids follow it, and the whole
        # am-start-based navigation tier was dead. The fully-qualified name is
        # already on the node as `fqn`; use it, and keep the old behaviour for a
        # graph that has none.
        cls = self.utg.g.nodes.get(nid, {}).get("fqn") \
            or nid.split("activity:", 1)[-1]
        if "." not in cls:
            return False  # bare class without package — can't form a component
        # If the static pass tagged this activity non-exported, `am start` from
        # the shell uid throws SecurityException — skip the futile call and let
        # AutoGLM navigation handle it. (No-op when the flag is absent.)
        if self.utg.g.nodes.get(nid, {}).get("exported") is False:
            return False
        component = f"{self.package}/{cls}"
        try:
            self.adb.shell("am", "start", "-n", component, timeout=15)
        except Exception:
            return False
        self.adb.wait_idle()
        time.sleep(self.cc.get("settle_seconds", 1.5))
        focus = self.adb.current_focus()
        short = cls.split(".")[-1].lower()
        return (self.adb.focus_package(focus) == self.package
                and short in (focus or "").lower())

    def _semantic_navigate(self, nid: str, keyword: str | None) -> bool:
        """Improved semantic fallback: try parent-anchored two-step nav first,
        then fall back to global semantic search with best inbound label.

        When the terminal trigger is an ICON control / placeholder label (an
        icon-only bottom sheet with no on-screen text), the static side stamped a
        drawable-derived icon description; prefer it over the placeholder edge
        label, which names text that isn't on screen. App-agnostic (uses the
        `icon` hint the layout carried, no per-app table)."""
        # Icon/placeholder-driven trigger: describe the icon control visually
        # instead of tapping a text label that doesn't render.
        icon_desc = self.prior.icon_semantic_description(nid)
        # Try parent-anchored: navigate to a reached parent, then find target label
        reached_ids = {n for n, d in self.utg.g.nodes(data=True) if d.get("reached")}
        parent_id, edge_label = self.prior.reachable_parent(nid, reached_ids)
        if parent_id and (edge_label or icon_desc):
            parent_op = self.prior.operation_text(parent_id, self.nav.app_name)
            if parent_op:
                # The final hop's text must be something that RENDERS. An edge
                # label can be a composable/widget code name (the static side's
                # last-resort tier: `MiniPlayer`, `SearchAllSongIcon`); handing
                # that to a semantic navigator sends it hunting a phrase that
                # exists nowhere in the UI. Prefer, in order: the icon
                # description, a real screen-text label, then the DESTINATION's
                # own identity title (`expected.title_any`) — describing where we
                # want to end up is executable even when the control's name is
                # not. Generic: keys off the shared code-name shape test, no app
                # vocabulary.
                tail = icon_desc
                if not tail and edge_label:
                    if self.prior._is_code_name_app(edge_label):
                        tail = self.prior._expected_title(nid) or keyword or ""
                        if tail:
                            print(f"  two-step nav: label '{edge_label}' is a "
                                  f"code name -> targeting page '{tail}'")
                    else:
                        tail = edge_label
                if not tail:
                    tail = self.prior._expected_title(nid) or keyword or ""
                if tail:
                    print(f"  two-step nav: parent={parent_id} -> "
                          f"{'icon' if icon_desc else 'target'}='{tail}'")
                    if self.nav_operation(parent_op):
                        # `tail` is an ANCHOR (a control on the parent page);
                        # the destination's own title is the VERIFICATION token.
                        # Passing both keeps the agent from treating a button
                        # label as the name of the page to find — measured:
                        # '隐藏' aimed at instead of '隐藏文件夹', '开始扫描'
                        # instead of '权限授权说明'. When `tail` already IS the
                        # expected title (the icon/identity fallbacks below),
                        # navigate_to_semantic collapses to its old wording.
                        return bool(self.nav.navigate_to_semantic(
                            tail, arrival=self.prior._expected_title(nid)))

        # Global semantic: icon description first, else best inbound label
        # (CJK preferred) over humanised code name.
        #
        # Two corrections here, both learned from measured waste:
        #  * ANCHOR LOCALITY — `best_inbound_label` now gets `reached_ids`, so a
        #    label whose source page was never reached is declined rather than
        #    handed to a global search. That label names a control on a screen we
        #    have not visited, so no amount of searching menus can find it.
        #  * TIER + BUDGET — the two-step path above gates a code-name label
        #    (2412) but this global fallback did not, and it passed no step
        #    budget at all, so a hopeless phrase burned the full ceiling. Each
        #    tier now declares itself and gets a proportional budget.
        tier = "anchor"
        desc = icon_desc
        if not desc:
            desc = self.prior.best_inbound_label(nid, reached_ids=reached_ids)
        if not desc:
            # Only the destination's own identity text is left: a VERIFICATION
            # token, not something tappable en route. Usable as a description of
            # where we want to end up, but weak — hence the smaller budget.
            desc = keyword
            tier = "identity"
        if not desc:
            desc = self._humanise(nid)
            tier = "derived"
        elif tier != "identity" and self.prior._is_code_name_app(desc):
            # Same gate the two-step path applies: humanised code names read
            # exactly like real two-word UI text, so only the producer's tier
            # information (or this shape test) can tell them apart. Prefer the
            # destination's own title when there is one; keep the original
            # phrase when there is not, so the worst case equals the old
            # behaviour rather than becoming an empty search.
            fallback = self.prior._expected_title(nid) or keyword
            if fallback:
                desc = fallback
                tier = "identity"
            else:
                tier = "derived"
        # Per-NODE repeat suppression. Never key this on the phrase alone: a
        # phrase is routinely shared by several nodes (measured: one permission
        # blurb is the identity of two distinct overlays), so a global blacklist
        # would deny the second node an attempt it might have won — a
        # self-inflicted reach-rate loss.
        seen = self._failed_semantic.setdefault(nid, set())
        if desc in seen:
            print(f"  semantic nav: skip '{desc}' (already failed for this node)")
            return False
        seen.add(desc)
        print(f"  semantic nav: '{desc}' [anchor={tier}]")
        return bool(self.nav.navigate_to_semantic(desc, anchor_tier=tier))

    def _device_has_content(self) -> bool:
        """Quick check: does the device have any indexed content at the
        project's own phase.content_uri (e.g. content://media/external/
        audio/media for a music app, content://media/external/images/media
        for a photo app)? Cached after first True result to avoid repeated
        queries.

        If content_uri isn't configured for this project, there is no
        reliable app-agnostic way to probe "has content" (a notes app, file
        manager, etc. may not use a queryable ContentProvider at all) — this
        assumes content IS present rather than defaulting every such app to
        content-empty forever, which would wrongly mark every content-gated
        node unreachable on an app that was never actually gated on
        MediaStore-style content in the first place.

        The True-cache is only sound while content can only be ADDED. The
        empty-state phase deliberately removes it (`pm clear`), so it invalidates
        the cache via _invalidate_content_cache() — otherwise every later caller
        reads a stale True. That stale read is what made all 7 `#empty` variants
        on the SuvineMusicX 08007 run unreachable: the device was genuinely empty
        after the wipe, but variant_can_infer_from_base() was told
        live_populated=True and so refused to infer any of them from its base."""
        if getattr(self, "_content_verified", False):
            return True
        content_uri = getattr(self, "phase_cfg", {}).get("content_uri")
        if not content_uri:
            return True
        try:
            out = self.adb.shell(
                "content", "query", "--uri", content_uri,
                "--projection", "_id", timeout=10) or ""
            has = any(ln.strip().startswith("Row:") for ln in out.splitlines())
            if has:
                self._content_verified = True
            return has
        except Exception:
            return False

    def _invalidate_content_cache(self) -> None:
        """Drop the memoised "device has content" result.

        MUST be called by anything that REMOVES content (the empty-state phase's
        `pm clear`). _device_has_content caches only its True result, which is
        sound while content is append-only but stale the moment content is wiped
        — and a stale True silently disables the whole `#empty` variant path."""
        self._content_verified = False

    def _pick_collection_item(self, xml: str) -> Optional[dict]:
        """Choose a real list item to open a per-item detail page. Returns a tap
        action on the first content row — a clickable node in the middle band of
        the screen (below the toolbar, above the player/nav bar) that isn't a
        generic chrome control. Deterministic (no AutoGLM): the detail page only
        exists per-item, so we open an actual item rather than a tab label.

        The chrome-control exclusion list is config-driven
        (crawl.player_chrome_labels), defaulting to a generic English
        vocabulary — any app-specific wording (a different language's "menu"/
        "more"/"previous track") belongs in that app's config, not here."""
        try:
            root = ET.fromstring(xml) if xml.strip() else None
        except ET.ParseError:
            root = None
        if root is None:
            return None
        chrome = {l.lower() for l in self.cc.get("player_chrome_labels", _DEFAULT_CHROME_LABELS)}
        cands = []
        for node in root.iter("node"):
            if node.get("clickable") != "true":
                continue
            b = re.findall(r"\d+", node.get("bounds", ""))
            if len(b) != 4:
                continue
            x1, y1, x2, y2 = map(int, b)
            cy = (y1 + y2) // 2
            # middle band only: skip top toolbar (~<220) and bottom bar (~>1900)
            if cy < 240 or cy > 1900:
                continue
            txt = (node.get("text", "").strip() or node.get("content-desc", "").strip())
            low = txt.lower()
            if low in chrome:
                continue
            cands.append({"type": "tap", "elem": {"center": [(x1 + x2) // 2, cy],
                          "bounds": node.get("bounds", ""),
                          "resource-id": node.get("resource-id", ""),
                          "scroll_index": 0}, "text": txt})
        cands.sort(key=lambda c: c["elem"]["center"][1])
        return cands[0] if cands else None

    def _ensure_playback_from_first_collection_item(self) -> bool:
        """Best-effort: reach ANY content-list page the static prior already
        knows about (via the same `instance_collection` metadata
        requires_instance nodes use) and tap its first row, to get a media
        session going for nodes gated on "now playing" state. Passed to
        StateResolver as `ensure_playback_fn` — reuses _pick_collection_item
        (already generic/app-agnostic) instead of adding new logic. No-op
        (returns False) if the static prior has no such page or it has no
        content-collection nodes to reason about."""
        collections = {
            d.get("instance_collection")
            for _n, d in self.prior.g.nodes(data=True)
            if d.get("requires_instance") and d.get("instance_collection")
        }
        if not collections:
            return False
        candidates = [
            nid for nid, d in self.prior.g.nodes(data=True)
            if d.get("kind") == "compose-route"
            and nid.split(":", 1)[-1].lower() in collections
        ]
        if not candidates:
            return False
        self.restart_to_home()
        for nid in candidates:
            op = self.prior.operation_text(nid, self.nav.app_name)
            if op:
                ok = self.nav_operation(op)
            else:
                ok = self._semantic_navigate(nid, None)
            if not ok:
                continue
            xml = self.adb.dump_xml()
            item = self._pick_collection_item(xml)
            if not item:
                continue
            self._execute_action(item)
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            self.adb.wait_idle()
            return True
        return False

    def _visit_instance_node(self, target: dict, phase_name: str = "") -> None:
        """Reach a parameterized detail page by opening a real collection item.
        Navigate to the source list (e.g. ARTIST for ARTIST_CONTENT), tap the
        first content row, then verify + capture as a route-instance. Records a
        dynamic-only edge list→instance so the transition is preserved."""
        nid, folder = target["id"], target["slug"]
        coll = target.get("instance_collection", "")
        # parent list route id, e.g. compose-route:ARTIST for ARTIST_CONTENT
        base = nid.replace("compose-route:", "").split("#")[0]
        parent_key = base.replace("_CONTENT", "").replace("_DETAIL", "") \
                         .replace("_PATH", "").replace("_INFO", "")
        parent_id = f"compose-route:{parent_key}"
        parent_op = self.prior.operation_text(parent_id, self.nav.app_name) if parent_id in self.prior.g else ""
        parent_bc = self.prior.breadcrumb(parent_id) if parent_id in self.prior.g else parent_id
        self.restart_to_home()
        if parent_op:
            self.nav_operation(parent_op)
        else:
            self._semantic_navigate(parent_id, coll)
        xml = self.adb.dump_xml()
        item = self._pick_collection_item(xml)
        if not item and self._run_prep_sequence(nid, "no-item-in-collection"):
            # The prep created an item (e.g. "make a playlist first"). Re-pick on
            # the refreshed screen; verification below is untouched, so this can
            # only turn a false negative into a confirmed reach.
            xml = self.adb.dump_xml(allow_cache=False)
            item = self._pick_collection_item(xml)
        if not item:
            self.utg.mark_unreachable(nid)
            self.utg.g.nodes[nid]["env_state"] = "no-item-in-collection"
            print(f"  no collection item to open -> {nid} (parent={parent_id})")
            return
        item_label = item.get("text", "")
        self._execute_action(item)
        time.sleep(self.cc.get("tap_settle_seconds", 1.2))
        self.adb.wait_idle()
        focus2 = self.adb.current_focus()
        cap = self.capture_page(f"_attempts/{folder}")
        if cap is None:
            self.utg.mark_unreachable(nid)
            print(f"  capture failed -> unreachable: {nid}")
            return
        focus2, xml2, _ = cap
        sig = page_signature(focus2, xml2)
        reached, vmode = self._strict_verify(nid, target["kind"], focus2, xml2,
                                             target.get("keyword", ""), "",
                                             target.get("keyword_source", ""))
        # For detail instances the label match is often absent; require that we
        # (a) left the parent list signature and (b) don't violate the invariant.
        parent_sig = None
        if reached:
            self._promote_capture(f"_attempts/{folder}", folder)
            self.utg.attach_capture(nid, signature=sig, focus=focus2,
                                    screenshot=f"{folder}/screenshot.png",
                                    view_tree=f"{folder}/view.xml",
                                    reached=True, verify=vmode)
            self.utg.g.nodes[nid]["instance_of"] = item_label
            if parent_id in self.utg.g:
                if not self.utg.confirm_edge(parent_id, nid, item_label or coll):
                    self.utg.add_dynamic_edge(parent_id, nid, action="tap",
                                              label=item_label or coll)
            self._annotate_guided_meta(folder, nid, f"{parent_bc} > [{coll} item]", True)
            print(f"  reached [{vmode}] instance via '{item_label}': {nid}")
        else:
            self.utg.attach_capture(nid, signature=sig, focus=focus2,
                                    screenshot="", view_tree="",
                                    reached=False, verify=vmode)
            self.utg.g.nodes[nid]["status"] = "unreachable"
            self.utg.g.nodes[nid]["last_attempt"] = f"_attempts/{folder}"
            print(f"  NOT reached [{vmode}] instance (attempt kept): {nid}")

    def _visit_pager_page(self, target: dict, host_id: str, pidx: int,
                          phase_name: str = "") -> None:
        """B3: reach a ViewPager child by driving to its host, then swiping
        left `pidx` times (index 0 = the page shown on arrival). Verify+capture
        as usual and confirm the host->child pager edge. Generic: the host and
        index come from the static `pager_index` edge arg; the gesture is a
        horizontal swipe whose count == the index. If the host itself can't be
        reached (e.g. AnnualReport needs listening history), the child inherits
        that failure honestly."""
        nid, folder, keyword = target["id"], target["slug"], target["keyword"]
        # Drive to the host. Prefer its operation-path, else semantic nav, else
        # a direct activity launch when the host is an activity.
        self.restart_to_home()
        host_op = self.prior.operation_text(host_id, self.nav.app_name) \
            if host_id in self.prior.g else ""
        reached_host = False
        if host_id.startswith("activity:") and self._launch_activity(host_id):
            reached_host = True
        elif host_op:
            reached_host = bool(self.nav_operation(host_op))
        else:
            reached_host = bool(self.nav.navigate_to(self.prior.breadcrumb(host_id)))
        if not reached_host:
            self.utg.mark_unreachable(nid)
            self.utg.g.nodes[nid]["env_state"] = "pager-host-unreached"
            print(f"  pager host {host_id} unreached -> {nid}")
            return
        # Swipe left `pidx` times to bring the target page into view. A pager
        # page is a horizontal sibling, so swipe right-to-left on the mid-screen
        # band. Screen size from the device; deterministic, no app strings.
        w, h = self._screen_size()
        for _ in range(pidx):
            self.adb.swipe((int(w * 0.85), int(h * 0.5)), (int(w * 0.15), int(h * 0.5)))
            time.sleep(self.cc.get("tap_settle_seconds", 1.2))
            self.adb.wait_idle()
        focus2 = self.adb.current_focus()
        cap = self.capture_page(f"_attempts/{folder}")
        if cap is None:
            self.utg.mark_unreachable(nid)
            print(f"  capture failed -> unreachable: {nid}")
            return
        focus2, xml2, _ = cap
        sig = page_signature(focus2, xml2)
        reached, vmode = self._strict_verify(nid, target["kind"], focus2, xml2,
                                             keyword, "",
                                             target.get("keyword_source", ""))
        if reached:
            self._promote_capture(f"_attempts/{folder}", folder)
            self.utg.attach_capture(nid, signature=sig, focus=focus2,
                                    screenshot=f"{folder}/screenshot.png",
                                    view_tree=f"{folder}/view.xml",
                                    reached=True, verify=vmode)
            if host_id in self.utg.g:
                if not self.utg.confirm_edge(host_id, nid, f"swipe#{pidx}"):
                    self.utg.add_dynamic_edge(host_id, nid, action="swipe",
                                              label=f"pager#{pidx}")
            print(f"  reached [{vmode}] pager page (swipe x{pidx}): {nid}")
        else:
            self.utg.attach_capture(nid, signature=sig, focus=focus2,
                                    screenshot="", view_tree="",
                                    reached=False, verify=vmode)
            self.utg.g.nodes[nid]["status"] = "unreachable"
            self.utg.g.nodes[nid]["last_attempt"] = f"_attempts/{folder}"
            print(f"  NOT reached [{vmode}] pager page (attempt kept): {nid}")

    def _screen_size(self) -> tuple[int, int]:
        """Device screen (w, h) in px, cached. Falls back to a common default."""
        if getattr(self, "_scr_size", None):
            return self._scr_size
        w, h = 1080, 1920
        try:
            out = self.adb.shell("wm", "size", timeout=10) or ""
            m = re.search(r"(\d+)x(\d+)", out)
            if m:
                w, h = int(m.group(1)), int(m.group(2))
        except Exception:
            pass
        self._scr_size = (w, h)
        return self._scr_size

    # ------------------------------------------------------------------ #
    # E1: deterministic replay of the static click path (AutoGLM-free).
    #
    # The static prior already knows the exact on-screen label of every hop
    # (click_paths.json `steps`, resolved by android-utg-static's
    # label_resolve.py from `contentDescription/text = stringResource(...)`).
    # Handing that to AutoGLM as a natural-language prompt makes the model
    # re-discover, by screenshot, a control we can already name — one
    # `agent.run()` costs up to `max_steps` screenshot+inference round-trips
    # (measured 20-60 s/node), which dominates the whole crawl.
    #
    # Replay instead executes the SAME step list mechanically: dump the view
    # tree, match the step's label against text/content-desc/resource-id
    # (find_label_center — the matcher this file already uses for anomaly
    # dismissal), tap the element's center, settle, repeat. ~1-2 s/hop, no
    # model call.
    #
    # This is the same trade already made for `kind == "activity"` nodes
    # (_launch_activity, "C1 — reliable, path-independent"): prefer a
    # deterministic mechanism, keep AutoGLM for what genuinely needs vision.
    # Any hop whose label has no on-screen anchor (icon-only control with no
    # contentDescription, a code-name label, a dynamic list row) aborts the
    # replay and the caller falls back to the existing AutoGLM path, so this
    # can only ever save time — never reduce reach.
    #
    # Verification is untouched: replay only decides HOW we got there;
    # _strict_verify still decides whether we actually arrived. A replay that
    # taps the wrong thing fails verification exactly as an AutoGLM miss does.
    # ------------------------------------------------------------------ #
    _SWIPE_FRACTION = 0.35  # of screen w/h, centred — a page-sized swipe

    def _replay_swipe(self, action: str) -> bool:
        """Execute a pager swipe hop. Returns False for an unknown direction."""
        w, h = self._screen_size()
        cx, cy = w // 2, h // 2
        dx, dy = int(w * self._SWIPE_FRACTION), int(h * self._SWIPE_FRACTION)
        # Swipe direction names the CONTENT movement (swipe-up = drag finger up
        # to reveal what's below), matching click_paths.py's action vocabulary.
        vectors = {
            "swipe-left":  ((cx + dx, cy), (cx - dx, cy)),
            "swipe-right": ((cx - dx, cy), (cx + dx, cy)),
            "swipe-up":    ((cx, cy + dy), (cx, cy - dy)),
            "swipe-down":  ((cx, cy - dy), (cx, cy + dy)),
        }
        vec = vectors.get(action)
        if not vec:
            return False
        self.adb.swipe(*vec)
        return True

    # ------------------------------------------------------------------ #
    # E2: path-prefix ordering + parent reuse.
    #
    # The work-list is shallow-first, which is correct for dependency order but
    # ignores that the static graph is essentially a tree: SETTINGS has ~13
    # child routes, and visiting them in arbitrary order means force-stopping
    # the app and re-walking "home > 菜单 > 设置" once per child. Sorting by the
    # LABEL PATH groups siblings together, after which a sibling is reachable
    # from the previous node's screen by replaying only the diverging suffix.
    #
    # Ordering is a stable sort on the label tuple, so it only ever permutes
    # nodes WITHIN a phase (phases stay in planner order) and never reorders
    # a parent after its own child — a prefix always sorts before the paths it
    # extends. Nodes with no static path keep their original relative order at
    # the end (they can't participate in prefix reuse anyway).
    # ------------------------------------------------------------------ #
    def _path_labels(self, nid: str) -> list[str]:
        """The tap/swipe label sequence for `nid`, [] when it has no static path."""
        out = []
        for step in self.prior.steps(nid):
            action = step.get("action") or "tap"
            if action in ("launch", "default"):
                continue
            out.append(f"{action}:{step.get('label') or ''}")
        return out

    def _order_by_path_prefix(self, nodes: list[dict]) -> list[dict]:
        """Group siblings by shared click-path prefix (stable, phase-local)."""
        if not self.prior_cfg.get("prefix_ordering", True):
            return nodes
        decorated = []
        for i, t in enumerate(nodes):
            labels = self._path_labels(t["id"])
            # Pathless nodes sort last but keep their input order among
            # themselves; they fall back to AutoGLM/semantic nav regardless.
            decorated.append(((0 if labels else 1), labels, i, t))
        decorated.sort(key=lambda d: (d[0], d[1], d[2]))
        return [d[3] for d in decorated]

    def _replay_suffix_from_current(self, nid: str) -> tuple[bool, str]:
        """Reach `nid` from the CURRENT screen by replaying only the hops that
        differ from the path we last successfully walked.

        Returns (ok, reason); ok=False means "no reuse possible" and the caller
        must fall back to the ordinary restart+full-replay path. Never taps
        anything on a miss — it either replays the exact diverging suffix or
        declines, so a declined reuse costs nothing but a comparison.
        """
        if not self.prior_cfg.get("parent_reuse", True):
            return False, "reuse-disabled"
        cur = getattr(self, "_cur_path", None)
        if not cur:
            return False, "no-current-path"
        want = self._path_labels(nid)
        if not want:
            return False, "target-has-no-path"
        # Reuse only when the current screen's path is a strict PREFIX of the
        # target's: then the remaining hops are exactly the suffix. Any other
        # relation (divergence, or current deeper than target) needs a restart,
        # because we'd have to walk BACK an unknown number of screens first.
        if len(cur) >= len(want) or want[: len(cur)] != cur:
            return False, "not-a-prefix"
        # Confirm we're still in the app before trusting the remembered path.
        if self.adb.focus_package(self.adb.current_focus()) != self.package:
            return False, "off-package"
        settle = float(self.cc.get("tap_settle_seconds", 0.8))
        for hop in want[len(cur):]:
            action, _, label = hop.partition(":")
            if action.startswith("swipe"):
                if not self._replay_swipe(action):
                    return False, f"unknown-action:{action}"
                time.sleep(settle)
                continue
            if action not in ("tap", "double_tap") or not label:
                return False, f"unsupported-hop:{hop}"
            xml = self.adb.dump_xml()
            if not xml:
                return False, "dump-failed"
            # Relative to THIS hop's label: mangling elsewhere in the tree (a
            # decorative string the device cannot encode) is irrelevant if the
            # anchor we need is readable.
            if Adb.dump_is_corrupt(xml, for_label=label):
                return False, f"dump-corrupt:{label}"
            center = find_label_center(xml, [label])
            if not center:
                return False, f"label-not-found:{label}"
            self.adb.tap(*center)
            if action == "double_tap":
                self.adb.tap(*center)
            time.sleep(settle)
            if self.adb.focus_package(self.adb.current_focus()) != self.package:
                return False, "left-app-mid-path"
        return True, f"reused:{len(cur)}of{len(want)}hop"

    def _replay_steps(self, nid: str) -> tuple[bool, str]:
        """Drive to `nid` by mechanically replaying its static click path.

        Returns (ok, reason). `ok` is True only when EVERY hop executed; the
        caller must still verify arrival. `reason` explains the abort so the
        log shows why a node fell back to AutoGLM (label-not-found is the
        interesting one — it means the static label has no on-screen anchor).
        Assumes the app is already at home (caller restarts).
        """
        steps = self.prior.steps(nid)
        if not steps:
            return False, "no-static-steps"

        settle = float(self.cc.get("tap_settle_seconds", 0.8))
        hops = 0
        # E4: the caller just restarted to home, and _canonicalize_home already
        # dumped that exact screen. Consume it for the FIRST hop instead of
        # paying ~2.3s to dump an identical tree. Taken (and cleared) once — the
        # first tap invalidates it, so later hops always dump fresh.
        pending_xml = getattr(self, "_home_xml", "") or ""
        self._home_xml = ""
        for step in steps:
            action = step.get("action") or "tap"
            # `launch` is the synthetic root hop (app already started by the
            # caller's restart_to_home) and `default` is a page that is
            # already on screen the moment its parent is reached — neither is
            # a gesture. Same semantics click_paths.py/operation_text() give
            # them; skipping both keeps replay and prompt paths in agreement.
            if action in ("launch", "default"):
                continue
            if action.startswith("swipe"):
                if not self._replay_swipe(action):
                    return False, f"unknown-action:{action}"
                # A swipe changes the screen, so any tree we were holding for a
                # later hop is now stale — drop it rather than matching against it.
                pending_xml = ""
                time.sleep(settle)
                hops += 1
                continue
            if action not in ("tap", "double_tap"):
                return False, f"unsupported-action:{action}"

            label = (step.get("label") or "").strip()
            if not label:
                return False, "hop-without-label"
            # E4: use the tree handed over by _canonicalize_home for this hop if
            # we still have it; it describes the screen we're standing on and no
            # action has happened since. Consumed exactly once.
            xml, pending_xml = (pending_xml or self.adb.dump_xml()), ""
            if not xml:
                return False, "dump-failed"
            # A corrupt tree parses fine but has its CJK text replaced by
            # U+FFFD, so a label search on it fails for a reason that has
            # nothing to do with the label. Report it as what it is — but only
            # when THIS label is the text that went missing.
            if Adb.dump_is_corrupt(xml, for_label=label):
                return False, f"dump-corrupt:{label}"
            center = find_label_center(xml, [label])
            if not center:
                return False, f"label-not-found:{label}"
            self.adb.tap(*center)
            if action == "double_tap":
                # Second tap of the pair must land inside the system double-tap
                # timeout, so no settle between them — only after.
                self.adb.tap(*center)
            time.sleep(settle)
            hops += 1
            # Leaving the app mid-path means we tapped something wrong (or an
            # external handler took over) — abort now rather than tapping
            # blindly into another app's UI.
            if self.adb.focus_package(self.adb.current_focus()) != self.package:
                return False, "left-app-mid-path"
        if hops == 0:
            # Nothing to execute (target IS home, or an all-`default` path).
            # Treat as success only if the path was genuinely gesture-free.
            return True, "no-gesture-needed"
        return True, f"replayed:{hops}hop"

    def _visit_node(self, target: dict, phase_name: str = "",
                    retry: bool = False) -> None:
        nid, kind = target["id"], target["kind"]
        bc, folder, keyword = target["breadcrumb"], target["slug"], target["keyword"]
        if phase_name and nid in self.utg.g:
            # `phase` records the phase the PLANNER assigned — i.e. the
            # precondition this node needs, which is what the report groups and
            # counts by. A retry drain re-visits nodes from EARLIER phases while
            # a later phase's state is in effect, so stamping its own phase here
            # overwrote that assignment: on the SuvineMusicX 08007 run all 32
            # retried nodes were re-labelled P1_content, though the planner had
            # put them in P0_fresh — the report then read as though 32 P0 pages
            # needed content. Keep the planned phase and record the retry
            # context separately.
            if retry:
                # Falsiness, not setdefault: utg_graph seeds every node with
                # `phase: ""`, so the key always EXISTS and setdefault would
                # leave a retried-but-never-planned node blank — i.e. in the
                # report's `unphased` bucket.
                if not self.utg.g.nodes[nid].get("phase"):
                    self.utg.g.nodes[nid]["phase"] = phase_name
                self.utg.g.nodes[nid]["retried_in_phase"] = phase_name
            else:
                self.utg.g.nodes[nid]["phase"] = phase_name

        # Phase 6: overlay content guard — skip overlays whose host needs content
        # but the device has no indexed media (avoids burning AutoGLM steps)
        if kind in ("dialog", "sheet", "menu"):
            host_states = set(target.get("required_state", []))
            if "content" in host_states:
                if not self._device_has_content():
                    self.utg.mark_unreachable(nid)
                    self.utg.g.nodes[nid]["env_state"] = "content-empty"
                    print(f"  skip(content-empty): {nid}")
                    return

        # Parameterized detail page (album/artist/folder detail): it exists only
        # per-item, so you cannot land on it by tapping a tab label — the static
        # side flags `requires_instance` + the source collection. On an empty
        # library there's no item to open, so mark content-empty and skip; with
        # content, drive to the collection page and tap a real item.
        if target.get("requires_instance"):
            if not self._device_has_content():
                self.utg.mark_unreachable(nid)
                self.utg.g.nodes[nid]["env_state"] = "content-empty"
                print(f"  skip(content-empty, needs item): {nid}")
                return
            self._visit_instance_node(target, phase_name)
            return

        # B3: ViewPager child page (kind=="pager-page") reached by horizontal
        # swipes from its host, not by an independent route. If the static
        # prior gives a pager host + index, drive to the host and swipe left
        # `index` times, then verify+capture. index 0 is the page shown on
        # arrival (no swipe). Generic: index/host come from the static
        # `pager_index` edge arg, swipe count from that index — no app strings.
        if kind == "pager-page":
            host_id, pidx = self.prior.pager_host(nid)
            if host_id and pidx >= 0:
                self._visit_pager_page(target, host_id, pidx, phase_name)
                return
            # No pager metadata — fall through to ordinary nav (no regression).

        # B5: a `#empty`/`#populated` data-state variant is NOT a navigable
        # page of its own — compose_overlay.py's trigger for it is the literal
        # string "render-branch", not a tap. It shares its BASE route's
        # breadcrumb by design (static_prior.breadcrumb: "data-state variant:
        # same breadcrumb as its base route") and lands on the exact same
        # physical screen the base route already did. click_paths.py already
        # knows this — its rendered step for a data-variant edge carries
        # label=None (see click_paths.edge_label) — so there is no on-screen
        # anchor to tap for this edge at all; asking AutoGLM to "tap [None]"
        # to reach it can only ever fail (an invariant-mismatch on the base
        # route's own screen). The correct check is not "did the base's
        # OWN capture happen to occur in this exact data state" (that made
        # the #empty variant unreachable whenever the base was first visited
        # while already populated, and vice versa) — it's "is the base
        # reachable AND does the device's CURRENT live content state match
        # what this variant needs, right now". If so, the base's already-
        # confirmed capture (or a fresh capture on the base's own screen, for
        # the state that's live right now) IS this variant's answer.
        if kind == "compose-route-variant" and target.get("variant") in ("empty", "populated"):
            variant = target["variant"]
            base_id = target.get("variant_of") or ""
            base = self.utg.g.nodes.get(base_id) if base_id else None
            live_populated = self._device_has_content()
            if base and variant_can_infer_from_base(
                    variant, base.get("reached", False), live_populated):
                # The base's stored capture already reflects the CURRENT live
                # state (we just checked that state matches what this variant
                # wants), regardless of what data_state was recorded when the
                # base was originally captured — a base visited once in one
                # state and now found (by content probe) to still be in that
                # same state is exactly as good evidence as if we'd just
                # re-captured it.
                self.utg.attach_capture(
                    nid, signature=base.get("view_signature", ""),
                    focus=base.get("landed_focus", ""),
                    screenshot=base.get("screenshot", ""),
                    view_tree=base.get("view_tree", ""),
                    reached=True, verify="inferred-from-base-state",
                    data_state=variant)
                self.utg.g.nodes[nid]["variant_inferred_from"] = base_id
                print(f"  reached [inferred-from-base-state]: {nid}  "
                      f"(same physical page as {base_id}, live state={variant})")
                return
            # Base not yet reached, or the device's live content state doesn't
            # match what this variant needs right now (e.g. asking for #empty
            # while the device already has sample media pushed) — fall through
            # to the ordinary navigate+verify path below, which will at least
            # land on the base's own screen and re-check via the same
            # data-state comparison inside _strict_verify's B1 branch.

        # E2: before paying for a force-stop restart, see whether the screen we
        # are ALREADY on is a prefix of this node's path (the common case once
        # targets are prefix-ordered: 13 settings children all sitting below
        # "菜单 > 设置"). If so, replay just the diverging suffix. On any
        # decline we fall through to the unchanged restart path.
        reused_ok, reuse_why = self._replay_suffix_from_current(nid)
        if reused_ok:
            print(f"  reused parent screen ({reuse_why}): {nid}")
            reached_nav = True
        else:
            self._cur_path = None  # the remembered screen is no longer valid
            self.restart_to_home()
        # Prefer direct activity launch (C1) — reliable, path-independent.
        if reused_ok:
            pass
        elif kind == "activity" and self._launch_activity(nid):
            reached_nav = True
            print(f"  launched activity directly: {nid}")
        else:
            use_semantic = (not bc) or self.prior.breadcrumb_needs_semantic(nid)
            # P3_triage: an agent reviewed this node's stored attempt capture and
            # supplied the route the static breadcrumb got wrong. Try that FIRST
            # and only for this node's one re-drive — the static path already
            # failed once, so replaying it again is the one thing known not to
            # work. Everything after this point is unchanged: the hint only
            # chooses how to NAVIGATE; arrival still goes through the same
            # capture + _strict_verify + _promote_capture, so a wrong hint costs
            # one navigation and cannot manufacture a reach.
            reached_nav = False
            hint = self._triage_hints.get(nid, {}).get("nav_hint", "") \
                if getattr(self, "_triage_hints", None) else ""
            if hint:
                print(f"  [triage] navigating by agent hint: {hint[:80]}")
                reached_nav = bool(self.nav_operation(
                    hint, hops=len(self._path_labels(nid))))
                if not reached_nav:
                    print("  [triage] hint navigation failed; "
                          "falling through to the standard path")
                    self.restart_to_home()
            # E1: try the AutoGLM-free deterministic replay FIRST. It executes
            # the same static step list the AutoGLM prompt is built from, but by
            # matching each hop's label in the view tree instead of asking a
            # model to find it visually (~1-2 s/hop vs up to max_steps
            # screenshot+inference round-trips). On ANY abort we fall straight
            # through to the unchanged AutoGLM path below, so reach can't drop.
            if (not reached_nav
                    and self.prior_cfg.get("deterministic_replay", True)
                    and not use_semantic):
                # The restart above lands SOMEWHERE; verify it is a screen this
                # path can start from before replaying into it. Without this the
                # first tap goes into a drawer / folder tree / the launcher and
                # the abort is misreported as a missing static label.
                start_ok, start_why = self._ensure_start_screen(nid)
                if not start_ok:
                    print(f"  cannot establish start screen ({start_why})"
                          f" -> AutoGLM: {nid}")
                ok, why = self._replay_steps(nid) if start_ok \
                    else (False, start_why)
                if ok:
                    reached_nav = True
                    print(f"  replayed deterministically ({why}): {nid}")
                else:
                    print(f"  replay abort ({why}) -> AutoGLM: {nid}")
                    # A partial replay leaves the app somewhere mid-path; the
                    # AutoGLM fallback assumes it starts from home.
                    self.restart_to_home()
            if reached_nav:
                pass
            elif bc and not use_semantic:
                op = self.prior.operation_text(nid, self.nav.app_name)
                # E3: give AutoGLM a step budget sized to this path's real hop
                # count, so a short path that cannot succeed fails fast instead
                # of burning the full ceiling (the dominant cost on failures).
                reached_nav = bool(self.nav_operation(
                    op, hops=len(self._path_labels(nid)))) if op \
                    else bool(self.nav.navigate_to(bc))
            elif kind in ("compose-route", "compose-route-variant",
                          "dialog", "sheet", "menu"):
                # Phase 5: improved semantic fallback
                reached_nav = self._semantic_navigate(nid, keyword)
            else:
                reached_nav = True
            retries = int(self.prior_cfg.get("navigate_retries", 1))
            attempt = 0
            while not reached_nav and attempt < retries:
                attempt += 1
                self.restart_to_home()
                if bc and not use_semantic:
                    op = self.prior.operation_text(nid, self.nav.app_name)
                    reached_nav = bool(self.nav_operation(
                        op, hops=len(self._path_labels(nid)))) if op \
                        else bool(self.nav.navigate_to(bc))
                else:
                    reached_nav = self._semantic_navigate(nid, keyword)

        # AutoGLM's own finish() touches no device state, but the screen it
        # judged "arrived" from can still be mid-transition (Compose enter
        # animation, IME dismissal) the instant control returns to us. Every
        # OTHER post-action verification in this file settles before reading
        # focus/xml (see tap/swipe call sites); this one didn't, and a
        # dump_xml() taken during a transition both corrupts (U+FFFD) and can
        # momentarily read the launcher as focused. Settle here too.
        time.sleep(self.cc.get("settle_seconds", 1.5))
        focus = self.adb.current_focus()
        xml = self.adb.dump_xml()

        # Off-package bounded retry: navigation sometimes wanders OUT of the app
        # (e.g. AutoGLM hunting for a control that doesn't exist eventually backs
        # out to the launcher — the icon-only title-less sheet failure mode). A
        # launcher screenshot can never verify as a node, so rather than let it
        # land in _attempts/ as an off-package rejection, give the node ONE clean
        # re-nav from home. App-agnostic: keys purely off focus package leaving
        # self.package, no per-app screens.
        if self.adb.focus_package(focus) != self.package \
                and not getattr(self, "_offpkg_retried", set()).__contains__(nid):
            self._offpkg_retried = getattr(self, "_offpkg_retried", set())
            self._offpkg_retried.add(nid)
            print(f"  off-package after nav ({self.adb.focus_package(focus)}) "
                  f"-> one clean retry: {nid}")
            self.restart_to_home()
            if bc and not use_semantic:
                op = self.prior.operation_text(nid, self.nav.app_name)
                if op:
                    self.nav_operation(op)
                else:
                    self.nav.navigate_to(bc)
            else:
                self._semantic_navigate(nid, keyword)
            focus = self.adb.current_focus()
            xml = self.adb.dump_xml()

        # sensitive landing (login/pay wall) -> block, never enter
        entry = bc.split(">")[-1].strip() if bc else ""
        if detect_anomaly(self.adb, focus, xml, self.package,
                          self.anomaly_cfg, entry) == "sensitive":
            self.utg.g.nodes[nid]["status"] = "blocked"
            self.utg.g.nodes[nid]["reached"] = False
            print(f"  blocked(sensitive): {nid}")
            self._recover_from_sensitive()
            return

        reached, vmode = self._strict_verify(nid, kind, focus, xml, keyword, entry,
                                            target.get("keyword_source", ""))

        # Capture into a throwaway ATTEMPT folder first. We only promote it to
        # the canonical node folder (`route_X/`) once verification CONFIRMS the
        # page identity — a failed/uncertain landing must not masquerade as the
        # node's screenshot (that was the old bug: route_ARTIST_CONTENT held the
        # ARTIST tab, route_UPDATE_SOFTWARE held the audio-effect sheet).
        attempt_rel = f"_attempts/{folder}"
        captured = self.capture_page(attempt_rel)
        if captured is None:
            self.utg.mark_unreachable(nid)
            print(f"  capture failed -> unreachable: {nid}")
            return
        focus2, xml2, cands2 = captured
        sig = page_signature(focus2, xml2)
        # re-verify on the settled capture (delayed transitions)
        if not reached:
            reached, vmode = self._strict_verify(nid, kind, focus2, xml2, keyword,
                                                entry, target.get("keyword_source", ""))

        if reached:
            # Promote the confirmed capture into the canonical node folder.
            self._promote_capture(attempt_rel, folder)
            # B1: record the structural data-state of the captured screen so a
            # later `#populated` variant can tell whether this (base) route's
            # stored capture already reflects the populated state.
            ds = data_state_marker(xml2)
            self.utg.attach_capture(
                nid, signature=sig, focus=focus2,
                screenshot=f"{folder}/screenshot.png",
                view_tree=f"{folder}/view.xml", reached=True, verify=vmode,
                data_state=ds)
            self.utg.g.nodes[nid]["verify_source"] = target.get("keyword_source", "")
            self.utg.g.nodes[nid].pop("last_attempt", None)
            if self.utg.g.nodes[nid].get("env_state") == "pending-content-retry":
                self.utg.g.nodes[nid]["env_state"] = ""  # the retry resolved it
            self._annotate_guided_meta(folder, nid, bc, True)
            print(f"  reached [{vmode}]: {nid}  sig={sig}")
            # Containment inheritance (fix B): a fragment-embed child is a
            # same-screen sub-region of THIS host, not a separately-navigable
            # page — it has no arrival gesture of its own, so it never gets its
            # own guided visit and would otherwise stay unreached forever with
            # all its out-edges unverified. Reaching the host IS reaching the
            # embedded child. Pair the host's capture onto each embedded child
            # and confirm the containment edge. Generic: keys off the static
            # `relation:"containment"` / `role:"embedded"` marks, no app strings.
            self._inherit_embedded_children(nid, sig, focus2, folder, vmode, xml2)
        else:
            # Keep the evidence under _attempts, but DON'T bind it as the node's
            # official screenshot. Record where the attempt landed for review.
            self.utg.attach_capture(
                nid, signature=sig, focus=focus2,
                screenshot="", view_tree="", reached=False, verify=vmode)
            self.utg.g.nodes[nid]["status"] = (
                "blocked" if vmode in ("off-package",) else "unreachable")
            self.utg.g.nodes[nid]["last_attempt"] = f"{attempt_rel}"
            self.utg.g.nodes[nid]["last_attempt_sig"] = sig
            self._annotate_guided_meta(attempt_rel, nid, bc, False)
            print(f"  NOT reached [{vmode}] (attempt kept @ {attempt_rel}): "
                  f"{nid}  sig={sig}")
            # B4: the DEFAULT breadcrumb (click_paths' single shortest-path
            # in-edge) failed, but the static graph often has OTHER in-edges
            # into this same node — a shared confirm dialog opened from a
            # dozen different screens is one static node with a dozen call
            # sites, and click_paths only ever picked one of them. Before
            # giving up, try the other in-edges whose SOURCE is already
            # reached: walk there (cheap — already known reachable) and fire
            # that specific edge's own trigger. Any one of them landing is
            # just as valid a "reached" as the default breadcrumb would have
            # been. Bounded by the same explore budget the node would have
            # gotten anyway, so a node with many in-edges doesn't blow the
            # crawl's time budget.
            if vmode not in ("off-package",):
                alt_reached, alt_vmode = self._try_alternate_inbound_edges(
                    nid, kind, keyword, target)
                if alt_reached:
                    reached, vmode = True, alt_vmode
            if not reached:
                # This node failed with NO static-predicted precondition — the
                # static pass had no guard/required_state that would explain a
                # miss, so P1_content (media push + rescan) hasn't run for it yet
                # and might change the outcome. Queue ONE retry after that phase,
                # rather than writing any per-app "does this look empty" guess.
                if (not target.get("required_state")
                        and nid not in self._retried
                        and vmode not in ("off-package",)):
                    self.utg.g.nodes[nid]["env_state"] = "pending-content-retry"
                    self._retry_queue.append(target)
                elif nid in self._retried:
                    # already given its one retry after P1_content and still
                    # failed — an honest terminal state, not "still pending".
                    self.utg.g.nodes[nid]["env_state"] = "content-retry-exhausted"

        # E2: remember which screen we are standing on, so the NEXT target can
        # replay only its diverging suffix instead of restarting. Only a VERIFIED
        # arrival is trustworthy as a reuse base — an unverified landing would
        # make every subsequent sibling replay from the wrong screen. Recorded
        # before _bounded_explore, then cleared after it, because exploration
        # taps around and leaves the device somewhere unknown.
        self._cur_path = self._path_labels(nid) if reached else None

        budget = int(self.prior_cfg.get("explore_budget_per_node", 8))
        if reached and budget > 0:
            self._bounded_explore(nid, sig, xml2, bc, budget,
                                  candidates=cands2)
            # Exploration moved the device off this node — the remembered path
            # no longer describes the current screen.
            self._cur_path = None

    # ----- main guided loop ----- #
    def run(self):
        if not pc.adb("get-state", serial=self.adb.serial):
            print("[ERR] no adb device"); return
        self.utg.init_reconcile_fields()
        # Baseline the home-page signature once — used by _strict_verify to
        # confirm arrival at nodes whose keyword is a code-name (no UI label).
        self.restart_to_home()
        self._home_sig = page_signature(self.adb.current_focus(), self.adb.dump_xml())
        print(f"home signature: {self._home_sig}")
        # Detect a Compose-single-host app (one Activity hosting many routes):
        # there, focus-class can never confirm internal 'activity' nodes, so
        # _strict_verify falls those through to label / structural evidence.
        n_act = sum(1 for _n, d in self.prior.g.nodes(data=True)
                    if d.get("kind") == "activity")
        n_route = sum(1 for _n, d in self.prior.g.nodes(data=True)
                      if d.get("kind") == "compose-route")
        self._single_activity = n_route >= 3 and n_route >= n_act
        print(f"single-activity(compose-host): {self._single_activity} "
              f"(activities={n_act}, routes={n_route})")
        targets = self.prior.targets_shallow_first(
            cover_overlays=self.prior_cfg.get("cover_overlays", True),
            skip_empty_variants=self.prior_cfg.get("skip_empty_variants", False),
            only=self._only)
        total = len(targets)

        # ---- phase the work-list (P2): crawl fresh-install nodes first, then
        # auto-satisfiable state (media/permission), then ONE human phase, and
        # bypass env-locked / orphan nodes (recorded, not entered). This keeps
        # human touches to ≤1 per axis and stops wasting AutoGLM on the
        # structurally-unreachable. Falls back to a single flat phase if the
        # planner is unavailable. ----
        import phase_planner
        from state_resolver import StateResolver
        poll = int(self.cc.get("escalation_poll_seconds", 5))
        resolver = StateResolver(
            self.adb, self.package, self.phase_cfg,
            escalate_fn=lambda payload: escalate(self.workspace, payload, poll),
            restart_home_fn=self.restart_to_home,
            content_changed_fn=self._invalidate_content_cache, log=print,
            prior=self.prior, navigate_fn=self.nav.navigate_to,
            ensure_playback_fn=self._ensure_playback_from_first_collection_item,
            content_already_populated=self._content_populated)

        # State-aware planning (P3): probe the REAL device/app state ONCE before
        # planning, so phases are ordered against reality, not a fresh-install
        # assumption. A device that already has content must capture the #empty
        # variants LAST (after clearing to manufacture them), not first; a device
        # already logged in skips the human login phase. On resume the media is
        # already ours (content_populated) — probing would just re-confirm
        # 'populated', which is the right answer anyway, so we still probe. The
        # login vocabulary comes from anomaly config (no wording in the planner).
        device_state = None
        try:
            device_state = resolver.probe_initial_state(
                login_terms=self.anomaly_cfg.get("login_wall_terms", []),
                login_min_hits=int(self.anomaly_cfg.get("login_wall_min_hits", 2)))
            print(f"initial device state: {device_state}")
            (self.workspace / "device_state.json").write_text(
                json.dumps(device_state, ensure_ascii=False, indent=2),
                encoding="utf-8")
        except Exception as exc:
            print(f"  [warn] initial-state probe skipped: {exc}")
        phased = phase_planner.plan(targets, device_state)
        print(phase_planner.summarize(phased))
        # Archetype (report-facing): sets a realistic reachability expectation.
        try:
            import archetype_detector
            arch = archetype_detector.detect(targets)
            print(archetype_detector.summarize(arch))
            (self.workspace / "archetype.json").write_text(
                json.dumps(arch, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception as exc:
            print(f"  [warn] archetype detection skipped: {exc}")

        # A1: id -> target map so the post-P1 retry batch can be rebuilt from
        # persisted env_state on resume (the in-memory queue is empty then).
        target_by_id = {t["id"]: t for t in targets}

        print(f"guided crawl: {total} static targets "
              f"({len(self._visited)} already done)")
        done = 0
        for phase in phased:
            pname, plevel = phase["name"], phase["level"]
            print(f"\n===== PHASE {pname} [{plevel}] "
                  f"{len(phase['nodes'])} nodes — {phase['desc']} =====")
            crawl_this = resolver.enter(phase)
            # A1: once P1_content's resolver has run, sample media is on the
            # device for good — persist that so a later resume skips the push
            # (re-pushing would destroy any empty-state page not yet captured).
            if pname == "P1_content" and crawl_this and not self._content_populated:
                self._content_populated = True
                self.save_state()
            # E2: order this phase's nodes so siblings sharing a click-path
            # prefix are adjacent, which is what lets _replay_suffix_from_current
            # skip the force-stop restart between them. Phase-local and stable,
            # so planner order and parent-before-child are both preserved.
            for t in self._order_by_path_prefix(phase["nodes"]):
                nid = t["id"]
                done += 1
                if nid in self.utg.g:
                    self.utg.g.nodes[nid]["phase"] = pname
                if nid in self._visited:
                    continue
                if not crawl_this:
                    # bypass phase: record why, do NOT spend navigation budget
                    reason = self._bypass_reason(t)
                    if nid in self.utg.g:
                        self.utg.g.nodes[nid]["env_state"] = reason
                        if not self.utg.g.nodes[nid].get("reached"):
                            self.utg.g.nodes[nid]["status"] = (
                                "unreachable" if reason == "orphan"
                                else self.utg.g.nodes[nid].get("status", "static-only"))
                    print(f"  [{done}/{total}] bypass({reason}): {nid}")
                    self._visited.add(nid); self.save_state(); continue
                print(f"[{done}/{total}] === {nid} ({t['kind']})  "
                      f"bc={t['breadcrumb']!r}  state={t.get('required_state', [])}")
                try:
                    self._visit_node(t, phase_name=pname)
                except KeyboardInterrupt:
                    self.save_state()
                    raise
                except Exception as exc:
                    print(f"  [error] {type(exc).__name__}: {exc}")
                self._visited.add(nid)
                self.save_state()

            # P1_content just pushed sample media / triggered a rescan — give
            # the nodes queued in _visit_node (failed with no predicted
            # precondition) exactly one retry now that content may exist.
            # Same _visit_node, same strict verify — this can only turn a
            # false negative into a confirmed reach, never fabricate one.
            if pname == "P1_content":
                # A1: rebuild the retry batch from PERSISTED state, not just the
                # in-memory queue. On a fresh run the two agree; on a resume that
                # died mid-P1 the in-memory queue is empty but nodes still carry
                # env_state=="pending-content-retry" — recover them so the one
                # honest retry always runs (this was the mid-P1-death bug).
                queued_ids = {t["id"] for t in self._retry_queue}
                for n, d in self.utg.g.nodes(data=True):
                    if (d.get("env_state") == "pending-content-retry"
                            and n not in queued_ids and n not in self._retried
                            and n in target_by_id):
                        self._retry_queue.append(target_by_id[n])
                        queued_ids.add(n)
                retry_batch = self._retry_queue
                self._retry_queue = []
                if retry_batch:
                    print(f"\n----- retrying {len(retry_batch)} node(s) after "
                          f"P1_content (no precondition was predicted, but the "
                          f"first attempt failed) -----")
                    for t in retry_batch:
                        nid = t["id"]
                        self._retried.add(nid)
                        print(f"  [retry] === {nid} ({t['kind']})")
                        try:
                            self._visit_node(t, phase_name=pname, retry=True)
                        except KeyboardInterrupt:
                            self.save_state()
                            raise
                        except Exception as exc:
                            print(f"  [error] {type(exc).__name__}: {exc}")
                        self.save_state()

            self._phases_done.add(pname)
            self.save_state()

        # A4: P1_content is dropped from `phased` entirely when no static node
        # requires the 'content' axis (phase_planner.plan() skips empty phases) —
        # the `if pname == "P1_content":` retry-drain above then never runs for
        # ANY node, even ones with no required_state at all. Drain the leftover
        # queue here so a content-less app still gets its one honest retry
        # instead of ending the run parked at the non-terminal
        # 'pending-content-retry' env_state. Same fallback as the P1_content
        # in-loop rebuild: recover from persisted env_state too, for resume.
        queued_ids = {t["id"] for t in self._retry_queue}
        for n, d in self.utg.g.nodes(data=True):
            if (d.get("env_state") == "pending-content-retry"
                    and n not in queued_ids and n not in self._retried
                    and n in target_by_id):
                self._retry_queue.append(target_by_id[n])
                queued_ids.add(n)
        retry_batch = self._retry_queue
        self._retry_queue = []
        if retry_batch:
            print(f"\n----- retrying {len(retry_batch)} node(s) with no "
                  f"content-gated phase in this run's plan (fallback drain) -----")
            for t in retry_batch:
                nid = t["id"]
                self._retried.add(nid)
                print(f"  [retry] === {nid} ({t['kind']})")
                try:
                    self._visit_node(t, phase_name="P1_content", retry=True)
                except KeyboardInterrupt:
                    self.save_state()
                    raise
                except Exception as exc:
                    print(f"  [error] {type(exc).__name__}: {exc}")
                self.save_state()

        # P3_triage: re-drive nodes an agent reviewed via attempt_triage and
        # judged reachable-with-a-better-route. Runs BEFORE the human pass so a
        # node the model can rescue never reaches a human, and AFTER every
        # automatic phase so the cheap machinery has already had its turn.
        self._triage_redrive_pass(target_by_id)

        # A2: after every phase has run, optionally give terminal-failure nodes
        # one human-assisted attempt (opt-in via phase.escalate_on_exhausted).
        self._human_fallback_pass(target_by_id, resolver)

        # A3: fold dynamic-only pages that are actually a static node's page.
        # A page discovered during exploration (e.g. an icon-only sheet tapped
        # before its own guided turn) is captured as a dyn:NNN node and CLAIMS
        # its signature; when the static node is later visited it then loses to
        # duplicate-signature and stays unreached — the same page split across a
        # dyn node and an unreached static node. Fold them back together.
        self._fold_dynamic_into_static()

        # B (fix): confirm an embedded child's OUT-edges. The child (e.g.
        # SettingsFragment) renders inside its host's screen, so its out-edge to
        # a target that was independently reached (e.g. the Wind selection
        # dialog, navigated via 'button settings > Wind') WAS exercised — the
        # breadcrumb necessarily passed through the host that embeds the child.
        # The engine's confirm_edge at the target's visit keyed off the runtime
        # 'current node' (the host), never the embedded child, so the child->
        # target static edge stayed unconfirmed. Flip it now: for each reached
        # embedded child, confirm each out-edge whose TARGET is reached.
        self._confirm_embedded_out_edges()

        self.save_state()
        self.utg.save(self.utg_path)
        print(f"\nDone. {self.utg.reconcile_stats()}")
        print(f"State: {self.state_path}")
        build_pages_json.write(self.workspace)

    # ----- A3: fold dynamic-only pages back onto their static node ----- #
    def _confirm_embedded_out_edges(self) -> None:
        """Confirm out-edges of reached embedded (containment) child nodes whose
        target is also reached.

        An embedded child is a same-screen sub-region of its host (SettingsFragment
        inside MainSettingsFragment). Its out-edge (SettingsFragment ->
        pref-dialog:Wind) is really 'on the host screen, tap Wind -> the dialog'.
        The dialog WAS reached by navigating through the host (breadcrumb 'button
        settings > Wind'), so the transition was exercised — but the engine's
        confirm_edge fired with the runtime current-node (the host / the
        breadcrumb source), never the embedded child, so the edge stayed
        static-only. Since both endpoints are confirmed reached AND the source is
        an embedded child (its screen == the host screen the target was reached
        from), flip the edge to confirmed. Bounded: only reached->reached edges
        out of an embedded child, never a blanket 'both reached => confirm'.
        Structural, no app strings."""
        # embedded children = targets of a fragment-embed / containment edge
        embedded = set()
        for _u, v, d in self.utg.g.edges(data=True):
            rel = (d.get("args") or {}).get("relation")
            if d.get("mechanism") == "fragment-embed" or rel == "containment":
                embedded.add(v)
        confirmed = 0
        for child in embedded:
            if not self.utg.g.nodes.get(child, {}).get("reached"):
                continue
            for _u, tgt, d in list(self.utg.g.out_edges(child, data=True)):
                if d.get("status") == "confirmed":
                    continue
                if not self.utg.g.nodes.get(tgt, {}).get("reached"):
                    continue
                if self.utg.confirm_edge(child, tgt, ""):
                    confirmed += 1
        if confirmed:
            print(f"  confirmed {confirmed} embedded-child out-edge(s) "
                  f"(reached via host screen)")

    def _fold_dynamic_into_static(self) -> None:
        """Reconcile dyn:NNN nodes that are actually a known static node's page.

        Cause: during a hub's bounded exploration a tap can open a page BEFORE
        that page's own guided visit (e.g. tapping the search icon on home opens
        the search sheet). With no on-page identity text, the explorer captures
        it as a fresh dyn:NNN node and binds its signature. When the static node
        (fragment:SearchMenuFragment) is later visited, it navigates to the very
        same page and now loses to duplicate-signature — leaving ONE physical
        page split across a reached dyn node and an unreached static node.

        Fix (generic, structural — no app strings): for each dyn node, if its
        runtime signature equals an UNREACHED static node's own last-attempt
        signature, they are the same page. Promote the static node using the dyn
        node's capture, redirect the dyn node's in/out edges onto the static id
        (dropping self-loops, de-duping parallels), and delete the dyn node. Only
        folds when the signatures MATCH, so genuinely-new dynamic pages are kept.

        This is the built-in equivalent of the manual post-run merge and runs on
        every guided crawl, so the reconciled graph needs no external script."""
        dyn_nodes = [(nid, d) for nid, d in list(self.utg.g.nodes(data=True))
                     if d.get("kind") == "dynamic" and d.get("view_signature")]
        if not dyn_nodes:
            return
        # Map each unreached static node -> the signature its attempt landed on.
        # A static node that failed with duplicate-signature stored the colliding
        # signature in last_attempt_sig; that is exactly the dyn node's signature.
        unreached_sig: dict[str, str] = {}
        # A REACHED static node's own bound signature is the second collision
        # case, and the one the unreached map cannot see. Minting a dyn node
        # checks `bridge_signature` first, but that only knows static nodes that
        # have ALREADY bound a signature — so when exploration reaches a page
        # before its own guided visit, the check finds nothing, a dyn node is
        # created, and the static node later binds the SAME signature. Both then
        # claim one physical screen: the dynamic-only page list reports a
        # duplicate as a "page static missed", and the node counts double-count
        # it. Here the static node already owns a verified capture, so the dyn
        # node contributes only its edges.
        reached_sig: dict[str, str] = {}
        for nid, d in self.utg.g.nodes(data=True):
            if d.get("kind") == "dynamic":
                continue
            if d.get("reached"):
                sig = d.get("view_signature") or ""
                if sig:
                    reached_sig.setdefault(sig, nid)
                continue
            sig = d.get("last_attempt_sig") or ""
            if sig:
                unreached_sig.setdefault(sig, nid)

        folds = 0
        for dyn_id, dd in dyn_nodes:
            sig = dd.get("view_signature")
            static_id = unreached_sig.get(sig)
            if not static_id:
                # Same screen as an ALREADY-REACHED static node: merge edges
                # only. Never overwrite that node's capture — it was confirmed by
                # a strict verify, whereas the dyn node's identity was never
                # checked against anything.
                merge_id = reached_sig.get(sig)
                if merge_id and merge_id != dyn_id:
                    self._merge_dyn_edges_into(dyn_id, merge_id)
                    folds += 1
                    print(f"  merged {dyn_id} -> {merge_id} "
                          f"(duplicate of a reached node, signature {sig})")
                continue
            if static_id == dyn_id:
                continue
            # A signature match is not identity. `last_attempt_sig` is the
            # signature of whatever screen the failed attempt LANDED on, and for
            # a UI-less launch shell (startActivity + finish, no setContentView)
            # that is always the page it forwards to — so the shell's attempt
            # records the forwarded page's signature and any dyn node showing
            # that page matches it. Measured here: activity:LaunchActivity, one
            # of 13 shells assemble.py had already flagged as having "nothing to
            # screenshot", was folded onto a MainActivity capture and counted as
            # reached, giving a page whose folder shows a different page (rule 9)
            # and a reach count one too high.
            #
            # Reuse the capture-integrity rule rather than a second one: for an
            # `activity:` node the signature names the component, so a focus
            # naming a different activity disproves the pairing. Non-activity
            # nodes are unaffected (they never name their host), which is why
            # this cannot veto a legitimate fold.
            mismatch = self._capture_mismatch(
                {"activity_info": {"current_focus": dd.get("landed_focus", "")}},
                static_id)
            if mismatch:
                print(f"  refused fold {dyn_id} -> {static_id}: {mismatch}")
                continue
            # Promote the static node with the dyn node's verified capture.
            self.utg.attach_capture(
                static_id, signature=sig,
                focus=dd.get("landed_focus", ""),
                screenshot=dd.get("screenshot", ""),
                view_tree=dd.get("view_tree", ""),
                reached=True, verify="folded-dynamic")
            sn = self.utg.g.nodes[static_id]
            sn["env_state"] = ""
            sn.pop("last_attempt", None)
            self._merge_dyn_edges_into(dyn_id, static_id)
            folds += 1
            print(f"  folded {dyn_id} -> {static_id} (same signature {sig})")
        if folds:
            print(f"[reconcile] folded {folds} dynamic node(s) into static nodes")

    def _merge_dyn_edges_into(self, dyn_id: str, static_id: str) -> None:
        """Re-point a dyn node's in/out edges onto `static_id`, then drop it.

        What was OBSERVED is preserved (the edges keep their own data, so a
        dynamic-only transition stays recorded); only the duplicate node
        disappears. Self-loops are dropped rather than created."""
        for u, _v, k, ed in list(self.utg.g.in_edges(dyn_id, keys=True, data=True)):
            if u != static_id:
                self.utg.g.add_edge(u, static_id, key=k, **ed)
            self.utg.g.remove_edge(u, dyn_id, key=k)
        for _u, v, k, ed in list(self.utg.g.out_edges(dyn_id, keys=True, data=True)):
            if v != static_id:
                self.utg.g.add_edge(static_id, v, key=k, **ed)
            self.utg.g.remove_edge(dyn_id, v, key=k)
        self.utg.g.remove_node(dyn_id)

    # ----- P3_triage: re-drive nodes an agent reviewed via attempt_triage ----- #
    def _triage_redrive_pass(self, target_by_id: dict) -> None:
        """Consume `attempt_triage_redrive.json`: nodes whose stored attempt
        capture an agent read and judged reachable-by-a-different-route.

        The model supplies only the ROUTE (`nav_hint`) and any unmet
        `preconditions`. Arrival still goes through the unchanged
        `_visit_node` -> capture -> `_strict_verify` -> `_promote_capture`
        chain, so a wrong hint costs exactly one navigation and cannot
        manufacture a reach. That asymmetry is the whole safety argument for
        letting a model into this loop at all: it may propose HOW to get
        somewhere, never WHETHER it arrived.

        Exactly one re-drive per node, ever — tracked in `_triage_retried`,
        which is persisted, so a resume never hands a node a second one. A
        node that still fails ends at the terminal `triage-retry-exhausted`
        rather than at a state that reads as 'still pending'."""
        p = self.workspace / "attempt_triage_redrive.json"
        if not p.exists():
            return
        try:
            items = (json.loads(p.read_text(encoding="utf-8")) or {}).get("items") or []
        except json.JSONDecodeError as exc:
            print(f"[warn] attempt_triage_redrive.json unreadable ({exc}); skipping")
            return
        # A node already reached (by any earlier phase, or promoted by
        # attempt_triage's own `reached` verdict) needs no re-drive.
        pending = [
            it for it in items
            if it.get("id") in target_by_id
            and it["id"] not in self._triage_retried
            and not self.utg.g.nodes.get(it["id"], {}).get("reached")]
        if not pending:
            return
        print(f"\n===== P3_TRIAGE RE-DRIVE: {len(pending)} agent-reviewed "
              f"node(s) (one attempt each) =====")
        # Consulted by _visit_node's navigation branch: present => prefer the
        # hint over the static breadcrumb that already failed once.
        self._triage_hints = {it["id"]: it for it in pending}
        try:
            for it in pending:
                nid = it["id"]
                self._triage_retried.add(nid)
                pre = it.get("preconditions") or []
                print(f"  [triage] === {nid}")
                if pre:
                    # Preconditions are stated for the record and for a human
                    # reading the log. Anything the crawler can satisfy on its
                    # own (media push, permission grant) has ALREADY run in its
                    # own phase, so re-implementing it per-hint would duplicate
                    # that machinery and diverge from it.
                    print(f"  [triage] stated preconditions: {pre}")
                    if nid in self.utg.g:
                        self.utg.g.nodes[nid]["triage_preconditions"] = pre
                try:
                    self._visit_node(target_by_id[nid], phase_name="P3_triage",
                                     retry=True)
                except KeyboardInterrupt:
                    self.save_state()
                    raise
                except Exception as exc:
                    print(f"  [error] {type(exc).__name__}: {exc}")
                if nid in self.utg.g and not self.utg.g.nodes[nid].get("reached"):
                    self.utg.g.nodes[nid]["env_state"] = "triage-retry-exhausted"
                self.save_state()
        finally:
            # Never let hints leak into a later phase's navigation.
            self._triage_hints = {}

    # ----- A2: end-of-run human-assisted retry for terminal failures ----- #
    def _human_fallback_pass(self, target_by_id: dict, resolver) -> None:
        """Opt-in (phase.escalate_on_exhausted). After all automatic phases,
        give each honest terminal-failure node ONE human-assisted attempt:
        surface the node + its static operation-path in a single escalation,
        let the human bring the device to that state / screen, then re-run the
        exact same strict verify. On skip, the node keeps today's terminal
        env_state. This never automates login/pay/authorize itself — the human
        performs any such step; the crawler only verifies afterwards.

        Batched at end-of-run (one escalation per node, only for the nodes that
        actually failed) so it honours the "≤1 human touch" design spirit and
        never interrupts the automatic sweep. Generic: the set of terminal
        states it offers is env_state-based, not app-specific."""
        if not self.phase_cfg.get("escalate_on_exhausted", False):
            return
        if not self.phase_cfg.get("allow_human_phase", True):
            return
        # Terminal states worth a human attempt. content-empty is excluded:
        # the app genuinely has no content of that kind and the human can't
        # conjure it here; paywall is excluded by the safety red line.
        WORTH = {"content-retry-exhausted", "env-locked", "orphan"}
        candidates = [
            nid for nid, d in self.utg.g.nodes(data=True)
            if not d.get("reached") and d.get("env_state") in WORTH
            and nid in target_by_id]
        if not candidates:
            return
        poll = int(self.cc.get("escalation_poll_seconds", 5))
        print(f"\n===== HUMAN-FALLBACK PASS (opt-in): {len(candidates)} "
              f"terminal-failure node(s) =====")
        for nid in candidates:
            t = target_by_id[nid]
            d = self.utg.g.nodes[nid]
            op = ""
            try:
                op = self.prior.operation_text(nid, self.nav.app_name) or ""
            except Exception:
                pass
            payload = {
                "reason": "human_fallback",
                "node": nid,
                "kind": t.get("kind", ""),
                "env_state": d.get("env_state", ""),
                "breadcrumb": t.get("breadcrumb", ""),
                "operation_path": op,
                "focus": f"node {nid} ({d.get('env_state')})",
                "message": (
                    "This node could not be reached automatically. If you can "
                    "bring the app to this screen/state manually (the crawler "
                    "will NOT log in / pay / authorize for you), do so on the "
                    "device now, then respond 'done' to let it verify — or "
                    "'skip' to leave it as a recorded terminal failure."),
                "respond_with": {"action": "done | skip"},
            }
            decision = escalate(self.workspace, payload, poll) or {}
            if decision.get("action") != "done":
                print(f"  [human-fallback] skipped: {nid}")
                continue
            # Human says they've set it up — re-verify on the CURRENT screen
            # with the same strict check. No navigation: the human placed us
            # where the node should be.
            focus = self.adb.current_focus()
            xml = self.adb.dump_xml()
            entry = (t.get("breadcrumb", "") or "").split(">")[-1].strip()
            reached, vmode = self._strict_verify(
                nid, t.get("kind", ""), focus, xml, t.get("keyword"), entry,
                t.get("keyword_source", ""))
            if reached:
                cap = self.capture_page(t["slug"])
                sig = page_signature(focus, xml)
                if cap is not None:
                    focus2, xml2, _ = cap
                    sig = page_signature(focus2, xml2)
                self.utg.attach_capture(
                    nid, signature=sig, focus=focus,
                    screenshot=f"{t['slug']}/screenshot.png",
                    view_tree=f"{t['slug']}/view.xml",
                    reached=True, verify=f"human-fallback:{vmode}")
                self.utg.g.nodes[nid]["env_state"] = ""
                print(f"  [human-fallback] reached [{vmode}]: {nid}")
            else:
                print(f"  [human-fallback] still not verified [{vmode}]: {nid}")
            self.save_state()

    @staticmethod
    def _bypass_reason(target: dict) -> str:
        """Why a bypassed node wasn't entered (for env_state / the report)."""
        axes = set(target.get("required_state", []))
        if "orphan" in axes:
            return "orphan"
        if axes & {"env:build", "env:device", "env:hardware"}:
            return "env-locked"
        if "pay" in axes:
            return "paywall"
        return "human-skipped"


# Required config, as (dotted path -> what it is for). Checked BEFORE the
# engine is built so a bad config fails in one shot naming every missing field,
# instead of one bare `KeyError` per run-edit-rerun cycle.
_REQUIRED_CONFIG = (
    ("app.package",        "app under test, e.g. com.example.app"),
    ("app.app_name",       "display name AutoGLM uses to find/launch the app"),
    ("device.type",        '"adb"'),
    ("autoglm.api_key",    "bigmodel API key for the phone agent"),
    ("autoglm.model_name", 'phone-agent model, e.g. "autoglm-phone"'),
    ("autoglm.base_url",   "API base URL"),
    ("output.workspace",   "directory for route_*/ captures and crawl_state.json"),
    ("crawl",              "crawl limits section (max_pages, max_depth, ...)"),
    ("anomaly",            "auto_dismiss_labels / sensitive_terms / "
                           "sensitive_activity_keywords / login_wall_terms"),
)

# Required only in guided mode: without a prior there is nothing to drive to.
_REQUIRED_GUIDED = (
    ("prior.static_utg", "utg.json from a2h-utg-static-bin"),
)


def _validate_config(cfg: dict, mode_override: Optional[str]) -> None:
    """Fail fast, once, naming every missing field and what it is for.

    The SKILL's "Minimal config" example omits several sections the engine
    dereferences unconditionally, so following it produces
    `KeyError: 'anomaly'` from deep inside `__init__` — a message that names one
    field, explains nothing, and reappears for the next missing one after each
    edit. Collecting them up front turns N debugging cycles into one readable
    error.

    Only presence is checked, not shape: a wrong VALUE surfaces immediately at
    the point of use with useful context, whereas a missing SECTION aborts
    before anything is reported.
    """
    mode = mode_override or cfg.get("mode", "bfs")
    required = list(_REQUIRED_CONFIG)
    if mode == "guided":
        required += list(_REQUIRED_GUIDED)

    missing = []
    for path, purpose in required:
        node = cfg
        for part in path.split("."):
            if not isinstance(node, dict) or part not in node:
                missing.append((path, purpose))
                break
            node = node[part]
        else:
            if node in ("", None):
                missing.append((path, purpose + "  (present but empty)"))

    if missing:
        lines = [f"config is missing {len(missing)} required field(s) "
                 f"(mode={mode}):", ""]
        lines += [f"  {path:<22} {purpose}" for path, purpose in missing]
        lines += ["",
                  "See a2h-utg-crawler/SKILL.md > Configuration. Note the "
                  "'Minimal config' snippet there is illustrative, not "
                  "runnable — copy a full config and edit it."]
        raise SystemExit("\n".join(lines))


def main() -> int:
    ap = argparse.ArgumentParser(description="UTG crawler (AutoGLM navigation)")
    ap.add_argument("--config", default=str(SKILL_DIR / "config.json"))
    ap.add_argument("--mode", choices=["guided", "bfs"], default=None,
                    help="Override config.mode. guided = static-prior-driven.")
    ap.add_argument("--only", default="",
                    help="guided: comma-separated node short names (smoke test).")
    ap.add_argument("--max-pages", type=int, default=None)
    ap.add_argument("--max-depth", type=int, default=None)
    ap.add_argument("--reset", action="store_true",
                    help="Discard existing crawl_state.json and start fresh.")
    args = ap.parse_args()

    cfg = json.loads(Path(args.config).read_text(encoding="utf-8"))
    _validate_config(cfg, args.mode)
    if args.max_pages is not None:
        cfg["crawl"]["max_pages"] = args.max_pages
    if args.max_depth is not None:
        cfg["crawl"]["max_depth"] = args.max_depth
    mode = args.mode or cfg.get("mode", "bfs")

    ws = Path(cfg["output"]["workspace"]).resolve()
    if args.reset:
        for f in ("crawl_state.json", "utg.json", "frontier.json",
                  "escalation.json", "escalation_response.json"):
            (ws / f).unlink(missing_ok=True)

    if mode == "guided":
        only = {x.strip() for x in args.only.split(",") if x.strip()} or None
        engine: CrawlEngine = GuidedCrawlEngine(cfg, only=only)
    else:
        engine = CrawlEngine(cfg)
    try:
        engine.run()
    except KeyboardInterrupt:
        engine.save_state()
        engine.utg.save(engine.utg_path)
        print("\nInterrupted; state saved to crawl_state.json for resume.")
        return 130
    finally:
        # Released on every exit path, so a normal finish or a Ctrl-C does not
        # leave a lock the next run has to reclaim. A hard kill still can —
        # that case is handled by the stale-lock check in _acquire_workspace_lock.
        engine.release_workspace_lock()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
