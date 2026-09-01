#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
static_prior.py — load a static UTG (from android-utg-static) as the crawl prior.

The static UTG is a node-link MultiDiGraph whose nodes are *code symbols*
(activities, compose routes, overlays, modes, data-state variants) and whose
edges are *navigations* carrying mechanism / trigger / guard / args / confidence.
The dynamic crawler consumes this to:

  * know WHICH pages to drive to (targets_shallow_first),
  * know HOW to drive there (breadcrumb — a '>'-joined on-screen label path),
  * know the filesystem-safe folder name for each node (slug),
  * look up whether an observed (src,dst) transition was predicted statically
    (has_edge / edge_meta), so the engine can flip static-only -> confirmed
    or record a dynamic-only edge.

Design notes
------------
* Node ids by kind (as emitted by android-utg-static):
    activity                : bare class, e.g. "MainActivity"
    compose-route           : bare route short name, e.g. "SONG"
    compose-route-variant   : "compose-route:SONG#empty"
    dialog/sheet/menu       : "overlay:AddToPlaylistDialog"
    mode                    : "mode:MULTI_SELECT@SONG"
* On-screen labels come from the STATIC side (edge.args.label, resolved from
  `contentDescription = stringResource(...)`). We NEVER hardcode a per-app
  route->label table here; if a label is missing we fall back to the target
  node's own label (humanised). This keeps the skill app-agnostic.
* Breadcrumbs are computed from the graph via shortest path from the launcher
  root. A precomputed click_paths.json (from static's click_paths.py) is used
  as an override when present, but is optional.
"""

from __future__ import annotations

import json
import hashlib
import re
from pathlib import Path
from typing import Optional

import networkx as nx
from networkx.readwrite import json_graph


# guard kinds that mean "do not fabricate reachability" — the engine will still
# try, but we weight these edges so shortest-path prefers an unguarded route.
_GUARDED_COST = 50.0
_NORMAL_COST = 1.0

OVERLAY_KINDS = {"dialog", "sheet", "menu"}
MODE_KINDS = {"mode"}
PAGE_KINDS = {"activity", "fragment", "voyager-screen", "compose-route"}
VARIANT_KIND = "compose-route-variant"

# --------------------------------------------------------------------------- #
# State axes — a crawl-plan-relevant precondition a node needs before it can be
# reached. Derived from the static edge guard.kind (app-agnostic: any app that
# emits these guard kinds partitions the same way) plus a node's own data-state
# variant suffix. phase_planner buckets these axes into intervention phases and
# state_resolver knows how to satisfy each. Keep this the single source of the
# guard.kind -> axis mapping.
# --------------------------------------------------------------------------- #
_GUARD_AXIS = {
    "data-state":    "content",        # library/content populated (adb push + scan)
    "condition":     "content",        # generic runtime condition ~ content
    "login":         "login",          # account required (human, once)
    "oauth":         "login",
    "server-config": "server-config",  # user must point app at a server (human)
    "pay":           "pay",            # paywall — never entered, recorded
    "network":       "network",        # needs connectivity / remote data
    "permission":    "permission",     # runtime permission (auto: pm grant)
    "system-role":   "system-role",    # default-app / special role (human)
    "hardware":      "env:hardware",   # bluetooth/telephony — env-locked
    "build-flavor":  "env:build",      # flavor not built — env-locked
    "device-env":    "env:device",     # OEM/device-specific — env-locked
    # A seasonal entry point whose wall-clock window has closed. Env-locked in
    # the same sense as a missing build flavor: the control does not render on
    # this device today, so navigation cannot reach what is behind it. Bypassed
    # rather than attempted — measured cost of attempting it was a full AutoGLM
    # budget per node across an annual-report host and its 6 swipe pages.
    "time-window":   "env:time",
}
# Node-id variant suffixes that themselves imply a content precondition.
_CONTENT_VARIANT_SUFFIXES = ("#populated", "#after_scan")
# An `#empty` variant needs the OPPOSITE of "content": it must be visited
# BEFORE sample media is pushed, or the state it renders no longer exists on
# the device by the time the crawler gets to it. Distinct axis name from
# "content" (NOT called "content-empty" — that string is already used
# elsewhere, in crawl_engine.py's per-node `env_state`, to mean "device has
# no content so this content-gated node was skipped": the opposite claim.
# Reusing the same string for an opposite meaning would be a landmine) so
# phase_planner can schedule it into an earlier phase than the ordinary
# content-gated nodes, instead of lumping it into the same P1_content phase
# that just pushed the very media that makes this state unobservable.
# Generic by construction: keyed off the variant suffix compose_overlay.py
# already emits for ANY project's empty-state composables, not app-specific.
_EMPTY_VARIANT_SUFFIXES = ("#empty", "#before_scan")
_EMPTY_STATE_AXIS = "empty-state"


_SOURCE_CALLSITE = re.compile(
    r"^(?P<head>.*@)(?P<dirs>(?:[^@\s]*/)+)(?P<file>[^/@\s]+\.[A-Za-z0-9]+)(?P<line>:\d+)?$"
)


def _compress_source_path(s: str) -> "tuple[str, bool]":
    """Reduce a call-site suffix `…@dir/dir/File.kt:47` to `…@File.kt:47`.

    Returns (compressed, lossy). The directory chain is dropped because it is
    boilerplate that crowds out the file name and line number under the 80-char
    folder-name budget. `lossy` is True when anything was dropped, and the caller
    MUST then append the full-id digest even if the result fits: two files with
    the same basename in different directories are distinct nodes whose
    compressed forms are identical, so without the digest the folder — and hence
    the capture — would be shared. Ids with no `@`, or whose suffix is not a
    path-with-extension (e.g. `mode:MULTI@route/with:colon`), pass through
    untouched.
    """
    m = _SOURCE_CALLSITE.match(s)
    if not m:
        return s, False
    return f"{m.group('head')}{m.group('file')}{m.group('line') or ''}", True


def slug(node_id: str) -> str:
    """Filesystem-safe folder name for a static node id (':' is illegal on
    Windows). Deterministic and reversible enough for humans to eyeball.

    MUST be injective: the returned name is the capture FOLDER, so two node ids
    mapping to one slug means the second node silently overwrites the first's
    screenshot and view tree. The plain truncation below is not injective for
    call-site-qualified ids (`overlay:Name@path/to/File.kt:LINE`), whose
    distinguishing part — the line number — sits at the END of a long path and is
    exactly what gets cut. Those ids collide per file: several instances declared
    in one source file would share a folder. A short digest of the full id is
    appended whenever truncation actually discards anything, which restores
    injectivity while keeping the readable prefix.

    Plain truncation is injective once the digest is appended, but it is not
    READABLE: for a call-site id the first 71 characters are almost entirely
    boilerplate source path (`app_src_main_java_com_<org>_<app>_ui_...`), so the
    cut lands in the middle of a directory token and discards the filename and
    line number — the only human-meaningful part. Every overlay declared under
    one package then looks like `overlay_X_at_app_src_main_java_..._ui_main_fol`
    plus a hash, which reads as a corrupted name. So the source path is
    COMPRESSED to its basename before any truncation: the directories carry no
    information the file name does not, and the digest still keys off the full
    id, so dropping them costs nothing in injectivity."""
    s = node_id
    if s.startswith("activity:"):
        # Drop package prefix; keep only the class name for readability.
        # Strip "activity:" first — without it, a bare class like "MainActivity"
        # (no dots) would leave the colon in the folder name, which is illegal on Windows.
        cls = s[len("activity:"):].split(".")[-1]
        return f"activity_{cls}"
    s = s.replace("compose-route:", "route_")
    s = s.replace("overlay:", "overlay_")
    s = s.replace("mode:", "mode_")
    s, lossy = _compress_source_path(s)
    s = (s.replace("#", "_").replace("@", "_at_").replace(":", "_")
          .replace(".", "_").replace("/", "_").replace("\\", "_")
          .replace(" ", "_"))
    # `lossy` forces the digest even when the compressed name fits: the dropped
    # directories were part of the node's identity (see _compress_source_path).
    if len(s) <= 80 and not lossy:
        return s
    digest = hashlib.md5(node_id.encode("utf-8")).hexdigest()[:8]
    if len(s) + 9 <= 80:
        return f"{s}_{digest}"
    return f"{s[:71]}_{digest}"


def _humanise(node_id: str) -> str:
    """Last-resort on-screen label when the static edge carries no args.label:
    strip prefixes and turn a CONST_ROUTE into 'Const Route'."""
    base = node_id.split(":")[-1].split("#")[0].split("@")[0]
    base = base.replace("Activity", "").replace("Dialog", "").replace("Screen", "")
    if base.isupper() or "_" in base:
        return base.replace("_", " ").title()
    return base


_CODE_NAME_TAIL = re.compile(r"(Dialog|Screen|Activity|Sheet|Menu|Fragment|MP)$")


def _is_code_name(s: str) -> bool:
    """True when s looks like a code symbol rather than on-screen text.
    For Chinese apps, purely-ASCII single words (no spaces) are code names
    since the UI shows Chinese labels."""
    if not s:
        return True
    if any("一" <= c <= "鿿" for c in s):
        return False
    if _CODE_NAME_TAIL.search(s):
        return True
    if s.isupper() or "_" in s:
        return True
    if re.match(r"^[A-Za-z][A-Za-z0-9]*$", s) and " " not in s:
        return True
    # Multi-word all-ASCII TitleCase like "Album Content", "Mini Player",
    # "Search All Songs", "Google Play Pro" — the shape `_humanise`/`_split_camel`
    # produce from a code node id (AlbumContentScreen -> "Album Content") when no
    # real edge label exists. A genuine ASCII on-screen label in a CJK app is
    # rare and usually not every-word-capitalised, so treat this shape as a code
    # name: the crawler then drives it via semantic nav (find the entry) instead
    # of a literal tap on text the UI never shows. Generic shape test.
    words = s.split()
    if len(words) >= 2 and all(re.match(r"^[A-Z][A-Za-z0-9]*$", w) for w in words):
        return True
    return False


_MOJIBAKE_RE = re.compile(r"[À-ÿ]{2,}")


def _demojibake(s: str) -> str:
    """Repair Chinese labels whose GBK bytes were decoded as latin-1 upstream
    (e.g. '×¨¼­ÊÓ¾õÉè¼Æ' -> '专辑视觉设计'). Only strings that *look* corrupted
    (2+ consecutive latin-1-supplement chars, no CJK) are touched; the fix is
    accepted only if it actually yields CJK, so legit ASCII/Chinese passes
    through untouched."""
    if not s or any("一" <= c <= "鿿" for c in s):
        return s
    if not _MOJIBAKE_RE.search(s):
        return s
    try:
        fixed = s.encode("latin-1").decode("gbk")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return s
    if any("一" <= c <= "鿿" for c in fixed):
        return fixed
    return s


def _load_strings_xml(path: str | Path) -> dict:
    """Parse a strings.xml into {name: value}."""
    p = Path(path)
    if not p.exists():
        return {}
    t = p.read_text(encoding="utf-8", errors="replace")
    return dict(re.findall(r'<string name="([^"]+)"[^>]*>(.*?)</string>', t, re.S))


class StaticPrior:
    def __init__(self, g: nx.MultiDiGraph, click_paths: Optional[dict] = None,
                 strings: Optional[dict] = None):
        self.g = g
        self.click_paths = click_paths or {}
        self._strings = strings or {}
        self._root = self._detect_root()
        self._cjk_app = self._detect_cjk_app()

    def _detect_cjk_app(self) -> bool:
        """True if this app's on-screen vocabulary is CJK-dominant. Governs the
        `_is_code_name` heuristic: for a CJK app a bare ASCII single word (Song,
        Album) is a code symbol (the UI shows Chinese), so it is routed via
        semantic nav; for an English app that same word (Temperature, Wind) is a
        real on-screen label and must stay a literal tap. Decided from the data,
        not hardcoded — sample node labels + edge args.label and check the CJK
        ratio. Generic: no per-app assumption either way."""
        samples = []
        for _n, d in self.g.nodes(data=True):
            lab = d.get("label")
            if lab:
                samples.append(str(lab))
            ta = (d.get("expected") or {}).get("title_any") or []
            samples.extend(str(t) for t in ta)
        for _u, _v, d in self.g.edges(data=True):
            lab = (d.get("args") or {}).get("label")
            if lab:
                samples.append(str(lab))
        if not samples:
            return False
        cjk = sum(1 for s in samples if any("一" <= c <= "鿿" for c in s))
        return cjk >= max(1, len(samples) * 0.2)

    def _is_code_name_app(self, s: str) -> bool:
        """Language-aware `_is_code_name`: on an English (non-CJK) app, a bare
        ASCII single word like 'Temperature' is a genuine on-screen label, NOT a
        code symbol, so it must not be routed through semantic nav. Only apply
        the strict 'single ASCII word == code' rule for CJK-dominant apps (where
        the visible UI text is Chinese and a stray ASCII word is a route id).
        Otherwise fall back to the language-neutral shape test (internal
        camelCase / snake_case / ALL_CAPS / *Screen suffix)."""
        if not s:
            return True
        if any("一" <= c <= "鿿" for c in s):
            return False
        if _CODE_NAME_TAIL.search(s):
            return True
        if s.isupper() or "_" in s:
            return True
        # internal capital (camelCase) → code, any app
        if re.match(r"^[A-Za-z]\w*$", s) and any(c.isupper() for c in s[1:]):
            return True
        # bare single ASCII word (no internal caps): code ONLY on a CJK app
        if re.match(r"^[A-Za-z][A-Za-z0-9]*$", s) and " " not in s:
            return self._cjk_app
        # multi-word all-Title-Case: humanised code id shape
        words = s.split()
        if len(words) >= 2 and all(re.match(r"^[A-Z][A-Za-z0-9]*$", w) for w in words):
            return self._cjk_app
        return False

    # ------------------------------------------------------------------ #
    # Loading
    # ------------------------------------------------------------------ #
    @classmethod
    def load(cls, static_utg: str | Path,
             click_paths: Optional[str | Path] = None,
             strings_xml: Optional[str | Path] = None) -> "StaticPrior":
        data = json.loads(Path(static_utg).read_text(encoding="utf-8"))
        g = json_graph.node_link_graph(
            data, directed=True, multigraph=True, edges="links",
        )
        cp = None
        if click_paths and Path(click_paths).exists():
            try:
                cp = json.loads(Path(click_paths).read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                cp = None
        strings = {}
        if strings_xml:
            p = Path(strings_xml)
            if p.is_dir():
                # LOWEST priority FIRST — each update() overwrites the previous, so
                # the last existing file wins. The base `values/` must therefore come
                # first: it is the fallback, not the answer. Listing it last (as an
                # earlier version did) made English clobber every localized value, so
                # a device running a Chinese UI was verified against English keywords
                # that appear nowhere on screen — every such node fails to verify for
                # a reason invisible in the graph. Matches the static skill's
                # _STRING_LOCALES ordering.
                for rel in ("values/strings.xml", "values-zh/strings.xml",
                            "values-zh-rCN/strings.xml"):
                    cand = p / rel
                    if cand.exists():
                        strings.update(_load_strings_xml(cand))
            elif p.exists():
                strings = _load_strings_xml(p)
        return cls(g, cp, strings)

    def _detect_root(self) -> Optional[str]:
        # A launcher Activity that hosts many compose-routes is now emitted as
        # kind "host-activity" (container, not page) — it is STILL the graph root
        # for path-finding, so accept both kinds everywhere here.
        _ACT = ("activity", "host-activity")
        # 0) assemble.py's UI-less-shell fold removes the launcher Activity
        #    node entirely and stamps entry:true + a host_activity attribute
        #    on the content node that absorbed it (see android-utg-static's
        #    Data model note on host_activity). None of the checks below can
        #    find that Activity — it no longer exists as a node — so they'd
        #    silently mis-pick an unrelated activity (e.g. the highest
        #    out-degree one) as root. Prefer the explicit entry marker first.
        # A fold records host_activity on the content node whether or not the
        # shell was the launcher, and an app has many exported non-launcher
        # shells (config / complication / share-target Activities, sometimes in
        # another Gradle module). So a bare host_activity is NOT evidence of the
        # root: check the launcher flag the fold copied into it, and only fall
        # back to an unflagged marker when nothing claims to be the launcher.
        # Measured on Tasks: `wear/`'s NextTaskConfigActivity folded onto
        # compose-route:settings, whose bare marker then beat the real launcher
        # and left 7 of 174 nodes reachable (167 reported BYPASS).
        def _claims_launcher(d) -> bool:
            ha = d.get("host_activity")
            if isinstance(ha, dict):
                if ha.get("is_launcher"):
                    return True
                h = ha.get("launch_hint")
                if isinstance(h, dict) and h.get("is_launcher"):
                    return True
            if d.get("is_launcher"):
                return True
            h = d.get("launch_hint")
            return bool(isinstance(h, dict) and h.get("is_launcher"))

        marked = [(n, d) for n, d in self.g.nodes(data=True)
                  if d.get("entry") or d.get("host_activity")]
        for n, d in marked:
            if _claims_launcher(d):
                return n
        # No marked node claims the launcher. Prefer a real launcher Activity
        # still present in the graph over an unflagged marker — the marker only
        # wins when the launcher genuinely was folded away (the case tier 0
        # exists for). Ties inside `marked` keep insertion order, as before.
        for n, d in self.g.nodes(data=True):
            if d.get("kind") in _ACT and _claims_launcher(d):
                return n
        if marked:
            return marked[0][0]
        # 1) an activity flagged is_launcher (manifest.py stamps this from the
        #    Manifest's <category .../LAUNCHER> element). Fall back to the old
        #    string-sniff for a launch_hint that predates that field — it can
        #    never actually match THIS project's own launch_hint shape
        #    (manifest.py deliberately excludes MAIN from `actions`, and never
        #    emitted a literal "LAUNCHER" substring before is_launcher
        #    existed), but costs nothing to keep for a hand-built launch_hint.
        for n, d in self.g.nodes(data=True):
            if d.get("kind") not in _ACT:
                continue
            hint = d.get("launch_hint") or {}
            if isinstance(hint, dict) and "is_launcher" in hint:
                if hint["is_launcher"]:
                    return n
            elif any(h in str(hint).upper() for h in ("LAUNCHER", "MAIN")):
                return n
        # 2) a node whose id's own tail segment is MainActivity — ids are
        #    namespaced ("activity:MainActivity"), not bare/dotted class
        #    names, so match on the tail after the LAST ":" then last "."
        #    rather than a dotted-suffix check this id format never satisfies.
        for n in self.g.nodes:
            short = str(n).split(":")[-1].rsplit(".", 1)[-1]
            if short == "MainActivity":
                return n
        # 3) the activity with the most out-edges (usually the shell host)
        acts = [(n, self.g.out_degree(n)) for n, d in self.g.nodes(data=True)
                if d.get("kind") in _ACT]
        if acts:
            return max(acts, key=lambda kv: kv[1])[0]
        return next(iter(self.g.nodes), None)

    @property
    def root(self) -> Optional[str]:
        return self._root

    # ------------------------------------------------------------------ #
    # Labels & breadcrumbs
    # ------------------------------------------------------------------ #
    def _edge_label(self, u: str, v: str) -> str:
        """On-screen label to tap to go u->v: prefer the static edge's
        args.label, else the target node's own label, else a humanised id."""
        best = ""
        if self.g.has_edge(u, v):
            for _k, d in self.g[u][v].items():
                lab = (d.get("args") or {}).get("label")
                if lab:
                    best = lab
                    break
        if best:
            return _demojibake(best)
        tgt = self.g.nodes.get(v, {})
        lab = tgt.get("label")
        if lab and not lab.isupper() and "_" not in lab:
            return _demojibake(lab)
        return _humanise(v)

    def _edge_cost(self, u: str, v: str) -> float:
        c = _NORMAL_COST
        if self.g.has_edge(u, v):
            for _k, d in self.g[u][v].items():
                if d.get("guard"):
                    c = min(c, _GUARDED_COST) if c != _NORMAL_COST else _GUARDED_COST
        return c

    def _shortest_path(self, target: str) -> list[str]:
        if not self._root or target == self._root:
            return [self._root] if self._root else []
        try:
            return nx.dijkstra_path(
                self.g, self._root, target,
                weight=lambda u, v, _d: self._edge_cost(u, v),
            )
        except (nx.NetworkXNoPath, nx.NodeNotFound):
            return []

    def steps(self, node_id: str) -> list[dict]:
        """The structured click_paths.json step list for `node_id`, or [].

        Each step is {action, label, target_id, target_kind, guard} as stamped
        by android-utg-static's click_paths.py. This is the SAME data
        operation_text() renders into a natural-language prompt for AutoGLM —
        exposed raw so the engine can instead REPLAY it deterministically
        (dump view tree -> match label -> tap), with AutoGLM as the fallback
        when a label has no on-screen anchor. Labels are demojibake'd here so
        every consumer gets the same repaired text.

        Returns [] when there is no precomputed path (orphan nodes reached via
        the graph-shortest-path fallback), which callers must read as "no
        deterministic replay available", not "zero hops".
        """
        cp = self.click_paths.get("paths", {}) if self.click_paths else {}
        entry = cp.get(node_id) if isinstance(cp, dict) else None
        raw = (entry or {}).get("steps") or []
        out = []
        for step in raw:
            s = dict(step)
            if s.get("label"):
                s["label"] = _demojibake(s["label"])
            out.append(s)
        return out

    # ── Detour around BYPASS'd intermediate nodes ────────────────────────────
    # `required_state()` asks an EXISTENTIAL question ("does ANY route avoid this
    # precondition?"), which is what decides a node's phase. click_paths.json
    # answers a different one: it picks ONE route to demonstrate, and is free to
    # route through a guarded hop. When those disagree the node is scheduled as
    # reachable and then handed an instruction that cannot execute.
    #
    # Measured on one app: a settings sub-page had three inbound arms — one
    # unguarded, plus two behind `env:build` (a paid/flavor-gated parent, hence
    # BYPASS_env). required_state() correctly returned {} via the free arm, so the
    # node sat in P0_fresh; click_paths had picked a gated arm, so the emitted
    # instruction told the agent to tap an entry that does not exist on this
    # build. Four nodes in that run were guaranteed to fail this way (the page
    # itself, a sibling settings page, and two dialogs hanging off them).
    #
    # The fix is NOT to move them to BYPASS: that would permanently abandon four
    # pages this device can actually reach — the exact over-reporting the
    # required_state docstring warns about. Instead, re-solve the path with the
    # BYPASS'd nodes made impassable and render the instruction from THAT.

    def _bypass_node_ids(self) -> set[str]:
        """Nodes whose own preconditions put them in a BYPASS_* phase.

        Cached: this is a pure function of the static graph, which never mutates
        during a run, and it costs a shortest-path solve per node."""
        cached = getattr(self, "_bypass_ids", None)
        if cached is not None:
            return cached
        import phase_planner
        out = set()
        for nid in self.g.nodes:
            try:
                if phase_planner.classify(self.required_state(nid)).startswith("BYPASS"):
                    out.add(nid)
            except Exception:
                continue
        self._bypass_ids = out
        return out

    def _detour_steps(self, node_id: str) -> Optional[list[dict]]:
        """A replacement step list that avoids every BYPASS'd intermediate node,
        or None when no detour is needed or none exists.

        Returns None (leave the original path alone) when:
          * the target IS itself BYPASS'd — the whole point is that it cannot be
            reached; detouring around its own precondition would be a lie;
          * the precomputed path crosses no BYPASS'd node — nothing to fix;
          * no BYPASS-free route exists — the original path is at least a real
            route, and reporting the honest failure beats inventing one.

        Synthesized steps carry no `nl_hint`: a hint describes ONE specific
        control on one specific screen, so carrying it onto a different arm would
        attach a description of the Pro entry to a tap on the free one. Losing
        the hint degrades phrasing on the detour hops; keeping it would make the
        instruction actively wrong."""
        bypass = self._bypass_node_ids()
        if not bypass or node_id in bypass:
            return None
        original = self.steps(node_id)
        if not original:
            return None
        crossed = [s.get("target_id") for s in original
                   if s.get("target_id") in bypass and s.get("target_id") != node_id]
        if not crossed:
            return None

        # Re-solve with BYPASS'd nodes removed. Overlays/modes/variants path-find
        # to their host/base route, mirroring required_state()'s own target
        # resolution, then the terminal hop is re-attached below.
        kind = self.g.nodes.get(node_id, {}).get("kind", "")
        target, tail_host = node_id, None
        if kind in OVERLAY_KINDS | MODE_KINDS:
            host, _lab = self._overlay_host(node_id)
            if host:
                target, tail_host = host, host
        elif kind == VARIANT_KIND:
            base = node_id.replace("compose-route:", "").split("#")[0]
            if base in self.g:
                target = base

        keep = [n for n in self.g.nodes if n not in bypass or n == target]
        sub = self.g.subgraph(keep)
        if self._root not in sub or target not in sub:
            return None
        try:
            path = nx.dijkstra_path(sub, self._root, target,
                                    weight=lambda u, v, _d: self._edge_cost(u, v))
        except (nx.NetworkXNoPath, nx.NodeNotFound):
            return None
        if len(path) <= 1:
            return None

        steps: list[dict] = [{"action": "launch", "label": None,
                              "target_id": self._root,
                              "target_kind": self.g.nodes.get(self._root, {}).get("kind", ""),
                              "guard": None}]
        for u, v in zip(path, path[1:]):
            steps.append(self._synth_step(u, v))
        # Overlay/mode: the solve stopped at the host page, so re-attach the hop
        # that actually opens the overlay.
        if tail_host is not None and self.g.has_edge(tail_host, node_id):
            steps.append(self._synth_step(tail_host, node_id))
        return steps

    def _synth_step(self, u: str, v: str) -> dict:
        """One step dict for the edge u->v, shaped like click_paths.json's own.

        Reads the SAME edge args the precomputed steps were built from (label /
        action / gesture), so the rendering below behaves identically — this only
        changes WHICH edges are described, never how."""
        args, guard = {}, None
        if self.g.has_edge(u, v):
            # Prefer the cheapest (unguarded) parallel arm, matching _edge_cost.
            best = None
            for _k, d in self.g[u][v].items():
                if best is None or (best.get("guard") and not d.get("guard")):
                    best = d
            args = (best or {}).get("args") or {}
            guard = (best or {}).get("guard")
        tgt = self.g.nodes.get(v, {})
        return {
            "action": args.get("action") or args.get("gesture") or "tap",
            "label": _demojibake(args.get("label") or ""),
            "label_source": args.get("label_source"),
            "label_ambiguous": args.get("label_ambiguous"),
            "target_id": v,
            "target_kind": tgt.get("kind", ""),
            "guard": guard,
        }

    def breadcrumb(self, node_id: str) -> str:
        """'>'-joined on-screen path from home to node_id (empty string == home
        itself / launcher). Uses click_paths.json override when available."""
        # click_paths.json override
        cp = self.click_paths.get("paths", {}) if self.click_paths else {}
        if isinstance(cp, dict) and node_id in cp:
            steps = cp[node_id].get("labels") or []
            return " > ".join(_demojibake(s) for s in steps if s)

        kind = self.g.nodes.get(node_id, {}).get("kind", "")
        # overlays / modes: reach via a host page + the trigger label
        if kind in OVERLAY_KINDS | MODE_KINDS:
            host, label = self._overlay_host(node_id)
            if host is not None:
                base = self.breadcrumb(host)
                tail = _demojibake(label) if label else self._edge_label(host, node_id)
                return (base + " > " + tail).strip(" >") if tail else base
        # data-state variant: same breadcrumb as its base route
        if kind == VARIANT_KIND:
            base_route = node_id.replace("compose-route:", "").split("#")[0]
            if base_route in self.g:
                return self.breadcrumb(base_route)

        path = self._shortest_path(node_id)
        if len(path) <= 1:
            return ""  # root / launcher entry
        labels = [self._edge_label(u, v) for u, v in zip(path, path[1:])]
        return " > ".join(l for l in labels if l)

    # Action phrase per static edge args.action (android-utg-static's
    # click_paths.py stamps this — "tap" default, or a pager-swipe direction,
    # or "default" when the target is a pager's own default page and needs
    # no gesture at all). Kept as a plain dict, not a method, since it has no
    # per-instance state and every caller wants the same mapping.
    _ACTION_VERB = {
        "tap": "点击",
        # Non-tap touch gestures. The static side has always stamped these
        # (click_paths.py's own verb table carries 双击/长按, resolved from
        # label_resolve.enclosing_gesture), but they were missing HERE, so
        # `.get(action)` returned None and the phrasing fell through to the tap
        # fallback. A control bound to onDoubleClick / onLongClick usually has an
        # EMPTY onClick, so the degraded instruction is not merely less precise —
        # tapping it does nothing at all, and the node can never be reached.
        "double_tap": "双击",
        "long_press": "长按",
        "swipe-left": "向左滑动",
        "swipe-right": "向右滑动",
        "swipe-up": "向上滑动",
        "swipe-down": "向下滑动",
    }
    # Gesture words that already express an _ACTION_VERB's direction/kind. A
    # hint containing any of its action's words needs no augmentation; one that
    # doesn't gets the verb spliced in. Keys mirror _ACTION_VERB exactly (a
    # missing key = no augmentation, i.e. old behaviour), values are the ways a
    # hint might already have said it. Generic gesture vocabulary — no app text.
    _GESTURE_SYNONYMS = {
        "double_tap":  ("双击", "连点两次", "点击两次"),
        "long_press":  ("长按", "按住"),
        "swipe-left":  ("向左", "左滑", "往左"),
        "swipe-right": ("向右", "右滑", "往右"),
        "swipe-up":    ("向上", "上滑", "往上"),
        "swipe-down":  ("向下", "下滑", "往下"),
    }

    def _merge_gesture_into_hint(self, hint: str, action: str) -> str:
        """Splice a directional/non-tap gesture verb into an `nl_hint` that
        omitted it.

        `nl_hint` is TIER 1 and used verbatim — but "verbatim" used to mean the
        whole gesture branch below was skipped, so a hint that said only
        "滑动到<某页>" silently DISCARDED the `swipe-left` the static side had
        already resolved correctly from source. The agent then swiped whichever
        way it guessed.

        Why the loss stayed invisible: sibling pages of one pager are the common
        case for directional swipes, so a wrong direction lands on a REAL page —
        just the wrong one — which then fails identity verify as
        `duplicate-signature` rather than as a navigation error. Measured on one
        app, three sibling pager pages (swipe-left / swipe-right / swipe-up) all
        lost their direction this way.

        Only augments when the hint does not already express the gesture, so a
        hint that spells the direction out is left byte-identical. `tap` and
        unknown actions are never touched (nothing to add).
        """
        verb = self._ACTION_VERB.get(action)
        words = self._GESTURE_SYNONYMS.get(action)
        if not verb or not words or not hint:
            return hint
        if any(w in hint for w in words):
            return hint          # hint already says it — leave alone
        # Prefer splicing at the hint's own gesture word so the sentence reads
        # naturally ("在<某页>中向左滑动到<某子页>"), else prepend.
        for stem in ("滑动", "滑到", "点击", "按"):
            if stem in hint:
                return hint.replace(stem, verb, 1)
        return f"{verb}：{hint}"

    # Arrival phrase per target node kind — what visibly HAPPENS once this
    # step lands, not what was clicked. dialog/sheet/menu are transient
    # overlays ("弹出"/"打开"); sheet-screen/pager-page/activity/compose-route
    # are full pages ("到达"). Generic UTG kind vocabulary (android-utg-
    # static's own kind enum), not any app's wording.
    _ARRIVAL_VERB = {
        "dialog": "弹出", "sheet": "弹出", "menu": "打开",
    }
    _DEFAULT_ARRIVAL_VERB = "到达"
    _PAGE_NOUN = {
        "dialog": "对话框", "sheet": "弹窗", "menu": "菜单",
    }
    _DEFAULT_PAGE_NOUN = "页面"

    def operation_text(self, node_id: str, app_name: str) -> str:
        """Full natural-language operation sequence to reach `node_id`, for
        feeding AutoGLM directly (replacing the old bare '>'-joined label
        breadcrumb, which AutoGLM cannot execute when a hop is a SWIPE rather
        than a tap, or gives no arrival confirmation for AutoGLM to check its
        own progress against).

        Reads click_paths.json's `steps` (android-utg-static's structured
        field: [{action, label, target_id, target_kind}, ...]) when present;
        falls back to the plain breadcrumb() text (as a single "点击" chain,
        the old behaviour) for a node without a `steps` entry — e.g. an
        orphan node reached only via the graph-shortest-path fallback rather
        than the precomputed click_paths.json.

        Example (this app, verified): for a pager-page node reached via
        MainActivity -> sheet-screen:PlayerScreen -> pager:PlayQueueUI:
          "打开Salt Player，点击「Player」，到达「Player」页面，向上滑动到达「PlayQueueUI」页。"
        """
        cp = self.click_paths.get("paths", {}) if self.click_paths else {}
        entry = cp.get(node_id) if isinstance(cp, dict) else None
        steps = entry.get("steps") if entry else None
        # The demonstrated path may cross a node that is itself BYPASS'd (a
        # paywalled / env-locked arm), which makes the instruction unexecutable
        # even though this node has a perfectly good free route. Prefer a
        # BYPASS-free re-solve when one exists. See _detour_steps.
        detour = self._detour_steps(node_id)
        if detour:
            steps = detour

        parts = [f"打开{app_name}"]
        if steps:
            for step in steps:
                action = step.get("action") or "tap"
                # The root "launch" step (android-utg-static seeds it so the
                # path is a complete operable sequence from app start) is
                # ALREADY expressed by the leading "打开{app_name}" — it is not
                # a tap. Emit nothing for it, else it renders as a phantom hop
                # ("点击「该选项」，到达「该选项」页面") because launch has no
                # _ACTION_VERB entry and falls through to the tap fallback.
                if action == "launch":
                    continue
                # This hop is not a touch gesture at all — a NavHost
                # startDestination, a render-branch recomposition (a route's own
                # #empty/#populated data state), a lifecycle fragment commit.
                # click_paths.py stamps `non_gesture` because the fact is only
                # knowable there (a step carries neither `mechanism` nor
                # `trigger`), and `action` is still "tap" since there is no
                # gesture arg to say otherwise. Emitting a tap phrase for one is
                # actively harmful: for an UNLABELLED such edge it rendered as
                # 点击「」 — a tap on the empty string, which no agent can
                # perform, wasting the node's whole step budget. These states are
                # established by the phase machinery (P0b_content_empty /
                # P1_content push-or-clear content), not by touching the screen,
                # so contribute no instruction. Absent field == old behaviour.
                if step.get("non_gesture"):
                    continue
                # TIER 1 (best): a natural-language hint the static side's
                # nl_hints pass produced for this step (an LLM described the
                # actual on-screen control from its source). When present it is
                # already a complete, executable instruction — emit it verbatim
                # and skip all the code-name/label heuristics below. Generic:
                # just reads the optional `nl_hint` field, absent == old
                # behaviour.
                nl_hint = (step.get("nl_hint") or "").strip()
                if nl_hint:
                    parts.append(self._merge_gesture_into_hint(nl_hint, action))
                    continue
                raw_label = _demojibake(step.get("label") or "")
                # NO "该选项" placeholder: a hop with no real label must NOT
                # invent a fake page name. `label` stays empty; the arrival /
                # click phrasing below omits the name half rather than emit an
                # information-free "到达「该选项」页面". Generic, no per-app text.
                label = raw_label
                target_kind = step.get("target_kind") or ""
                verb = self._ACTION_VERB.get(action)
                arrival_verb = self._ARRIVAL_VERB.get(target_kind, self._DEFAULT_ARRIVAL_VERB)
                noun = self._PAGE_NOUN.get(target_kind, self._DEFAULT_PAGE_NOUN)
                # A code-name label (English route/class like "Song", "Sky",
                # "Folder Path") is NOT on-screen text AutoGLM can tap literally
                # — the UI shows a localized string or an icon. For a TAP hop,
                # phrase it as a semantic "find the entry related to X" so
                # AutoGLM locates the control by intent, keeping the surrounding
                # CJK hops as literal taps (hybrid nav). This is why a breadcrumb
                # with a code segment in the MIDDLE no longer has to fall back to
                # whole-path semantic search. Generic: keys off _is_code_name,
                # no per-app vocabulary.
                # Prefer the static side's own AUTHORITATIVE marker over the
                # shape heuristic. click_paths.py knows which tier produced this
                # text and stamps `label_source:"code-name"` when it came from a
                # composable/widget identifier or a humanised node id — text that
                # renders NOWHERE. The heuristic below cannot see that: a
                # humanised code name ("Mini Player", "Search All Song Icon")
                # looks exactly like a real two-word English label, so it was
                # treated as literal tap text and the agent hunted a phrase that
                # does not exist (measured: 11 dead-end navigations, plus the one
                # edge into the player sheet, which also cost its 4 pager
                # children). Falls back to the heuristic when the field is absent,
                # so an older click_paths.json behaves exactly as before.
                lsrc = step.get("label_source")
                # "target-title": real screen text, but it renders on the
                # DESTINATION page, not on the source page where the tap has to
                # happen (click_paths.edge_label falls back to the target node's
                # own label when an edge carries no trigger label of its own —
                # e.g. a dialog opened by a switch's onChange). Taking it
                # literally produced 点击「⚠️警告」: an instruction to tap the
                # title of the very dialog being opened, which appears nowhere on
                # the source screen, so the hop could only fail. Route it through
                # the same semantic phrasing as a code name ("find the entry that
                # leads to «X»") — that branch already describes the destination
                # by name, which is exactly what this text is.
                if lsrc in ("code-name", "target-title"):
                    is_code = bool(raw_label)
                elif lsrc:
                    is_code = False
                else:
                    is_code = bool(raw_label) and self._is_code_name_app(raw_label)
                # This label is REAL screen text but does not uniquely name a
                # control on the source page — another edge out of that same page
                # renders the same text (click_paths.py stamps this; see its
                # ambiguous_labels). Distinct from a code name: there the text
                # renders nowhere, here it renders in two places, so telling the
                # agent to "tap 「菜单」" makes it tap whichever it finds first,
                # which is the wrong control for at least one of the two nodes.
                # Absent field == old behaviour.
                is_ambiguous = bool(step.get("label_ambiguous"))
                # The ARRIVAL half of a phrase should name the DESTINATION page,
                # not the tap label that led there (they differ: tapping a gear
                # "button settings" arrives at a page titled "Settings"). Prefer
                # the target's own identity title (assemble.py's expected.title_any,
                # now populated for View pages too); fall back to the tap label,
                # then a neutral placeholder. Generic — reads _expected_title, no
                # per-app wording.
                dest_title = self._expected_title(step.get("target_id") or "")
                # The destination's real name: its own title first, else the tap
                # label. May be EMPTY (a content/embedded page with no toolbar
                # title and an auto-load edge that carries no label) — in which
                # case the arrival half is omitted entirely rather than filled
                # with a meaningless placeholder.
                arrival_name = dest_title or label
                if action == "default":
                    # This hop needs no gesture — the target is already on
                    # screen the instant the PREVIOUS step lands (e.g. a
                    # pager's own default page, or a fragment auto-loaded by its
                    # host's onCreate/onCreateView). If we have no real page name
                    # for it, emit NOTHING (an "到达「该选项」页面" note carries no
                    # information and misleads AutoGLM); the previous step's
                    # arrival already implies it. Only report arrival when the
                    # destination has a genuine name.
                    if arrival_name:
                        parts.append(f"{arrival_verb}「{arrival_name}」{noun}")
                elif action.startswith("swipe-"):
                    # A swipe is an OBJECTLESS gesture on the current screen —
                    # "向上滑动「PlayQueueUI」" reads as if PlayQueueUI were
                    # the thing being dragged, when it's actually the RESULT
                    # of swiping on whatever's already on screen. `label` is
                    # the arrival target, not something to swipe "on", so it
                    # only appears in the arrival half of the phrase.
                    parts.append(f"{verb}，{arrival_verb}「{label}」{noun}")
                elif action == "tap" and is_code:
                    # Code-name tap target with NO nl_hint. Rather than send the
                    # bare English symbol, describe the DESTINATION by its own
                    # identity token (expected.title_any — the page's own title,
                    # backfilled for variant/parameterized routes too), so
                    # AutoGLM finds the control by "the entry that leads to the
                    # <页面名> page" instead of an invisible code name. Falls
                    # back to the old code-name phrasing only when the target has
                    # no identity token either. Generic: reads _expected_title,
                    # no per-app vocabulary.
                    dest_title = self._expected_title(step.get("target_id") or "")
                    if dest_title:
                        parts.append(
                            f"找到并进入通往「{dest_title}」{noun}的入口，{arrival_verb}该{noun}")
                    else:
                        parts.append(
                            f"找到并进入与「{label}」相关的入口，{arrival_verb}对应{noun}")
                elif is_ambiguous and verb and dest_title and dest_title != label:
                    # The label renders on screen but names more than one control
                    # on this page, so a bare "点击「X」" is under-specified — the
                    # agent taps whichever it finds first. Keep the gesture and the
                    # literal text (both are real and still the best positional
                    # hint available) but name the DESTINATION in the same breath,
                    # so a wrong pick is self-evident rather than silent. Requires a
                    # destination title distinct from the label; without one there
                    # is nothing to disambiguate WITH, so fall through to the plain
                    # phrasing below rather than emit a tautology.
                    parts.append(
                        f"{verb}「{label}」（该页面上有多个同名控件，"
                        f"请选择通往「{dest_title}」的那一个），"
                        f"{arrival_verb}「{dest_title}」{noun}")
                elif verb:
                    # Click on the tap LABEL, but report arrival at the
                    # DESTINATION's own title when known (they differ), so the
                    # phrase reads "点击「button settings」，到达「Settings」页面"
                    # rather than echoing the label as the page name.
                    #
                    # An EMPTY label must never become 点击「」 — an instruction
                    # to tap the empty string, which no agent can execute and
                    # which burns the node's whole step budget. The `default`
                    # branch above already documents this rule ("no fake page
                    # name"); it belongs on every branch, so a producer that
                    # fails to mark an unlabelled hop cannot resurrect the
                    # phantom tap. With no label we can still state the goal
                    # when the destination has a real name; with neither, the
                    # step contributes nothing and is skipped.
                    arr = arrival_name or label
                    if label:
                        parts.append(f"{verb}「{label}」，{arrival_verb}「{arr}」{noun}")
                    elif arr:
                        parts.append(f"{arrival_verb}「{arr}」{noun}")
                else:
                    # Unknown action (a future mechanism click_paths.py
                    # doesn't stamp yet) — fall back to a tap-shaped phrase
                    # rather than silently dropping the step. Same empty-label
                    # rule as above: name the destination if we can, else emit
                    # nothing rather than a tap on "".
                    if label:
                        parts.append(f"点击「{label}」，{arrival_verb}「{label}」{noun}")
                    elif arrival_name:
                        parts.append(f"{arrival_verb}「{arrival_name}」{noun}")
            return "，".join(parts) + "。"

        # Fallback: no precomputed steps for this node (orphan / graph-
        # shortest-path-only) — reuse the plain breadcrumb as a tap chain,
        # preserving the old behaviour exactly for callers relying on it.
        bc = self.breadcrumb(node_id)
        if not bc:
            return f"{parts[0]}，回到应用首页。"
        labels = [s.strip() for s in bc.split(">") if s.strip()]
        parts.extend(f"点击「{lab}」" for lab in labels)
        return "，".join(parts) + "。"

    def best_inbound_label(self, node_id: str,
                           reached_ids: Optional[set] = None) -> str | None:
        """Return the best on-screen label to feed a semantic nav for node_id.

        PRIORITY: the label on the edge we would ACTUALLY traverse — the last
        hop of the cheapest root->node path — because that names the control on
        the route the crawler is trying to follow. Only if that edge has no
        usable label do we fall back to scanning ALL predecessors for any CJK
        label.

        The all-predecessor scan alone is wrong: a node reached via SONG (edge
        label None) also has an unrelated FOLDER->node edge labelled 「文件夹」;
        the old code returned 「文件夹」 and drove AutoGLM to search for the
        Folders entry, which does not lead here. Keying off the real path edge
        first fixes that mis-selection while keeping the scan as a last resort.

        ANCHOR LOCALITY (`reached_ids`). An inbound edge label names a control
        that renders on that edge's SOURCE page and nowhere else. So an anchor
        whose source page we have never actually seen does not exist anywhere the
        crawler can currently look, and handing it to a GLOBAL semantic search
        sends the model hunting a phrase that is only on a screen it never
        visited. Measured: `compose-route:SKY`'s anchor 「安全防护」 is a perfectly
        good label from DevScreen — but nothing on `compose-route:DEV` was ever
        seen, so 4 full-budget sessions went looking for it in menus and settings.

        "Have we seen that page" is NOT the same as "is that page a reached
        node", and using the latter was wrong: a menu overlay routinely fails its
        own identity verification (so `reached` is False) while the crawler
        demonstrably passed THROUGH it — its labels rendered, that is how the
        pages behind it were reached. Testing node-reached withdrew the anchors of
        11 nodes that had reached fine (「关于」, 「设置」, 「专辑」 … all live on
        one such menu). The evidence that a page's labels render is therefore:
        the page is itself reached, OR some OTHER child of it was reached — you
        cannot arrive at a child without the parent's control having been on
        screen. `MainMenuUI` passes on the second clause; `DEV` passes on
        neither.

        This is a GRAPH property evaluated at nav time — not a runtime text
        observation — so it carries none of the circularity of "this string was
        never seen on the device", which is ALSO exactly what a correct label for
        a not-yet-reached page looks like (see SKILL.md). It is order-dependent
        in one benign way: the first node behind an unproven parent gets no
        anchor and so falls to a weaker tier, which means a smaller search budget
        — never a veto, so reach can not drop. Omitting `reached_ids` preserves
        the previous behaviour exactly."""
        if node_id not in self.g:
            return None
        # 1) label on the cheapest-path parent edge (the hop we'd really take)
        path = self._shortest_path(node_id)
        if len(path) >= 2:
            parent = path[-2]
            # Anchor locality: this label renders on `parent` only, so decline it
            # unless we have evidence that page's controls were on screen.
            parent_visible = self._page_was_seen(parent, reached_ids)
            if self.g.has_edge(parent, node_id) and parent_visible:
                for _k, d in self.g[parent][node_id].items():
                    lab = (d.get("args") or {}).get("label")
                    if lab:
                        lab = _demojibake(lab)
                        if any('一' <= c <= '鿿' for c in lab):
                            return lab
            # A real route exists but its final hop has no CJK label — return
            # None so the caller falls back to the humanised node name. Do NOT
            # substitute some OTHER predecessor's label: that would name a
            # control on a different route that does not lead here (the
            # 「文件夹」-for-SEARCH_ALL_SONGS mis-selection). A weak-but-honest
            # code name beats a confident-but-wrong CJK label.
            return None
        # 2) no static route at all (orphan): any inbound edge, CJK preferred —
        # a weakly-related label is better than nothing when there's no path.
        labels = []
        for pred in self.g.predecessors(node_id):
            # Same locality rule as the path branch.
            if not self._page_was_seen(pred, reached_ids):
                continue
            for _k, d in self.g[pred][node_id].items():
                lab = (d.get("args") or {}).get("label")
                if lab:
                    lab = _demojibake(lab)
                    labels.append(lab)
        if not labels:
            return None
        cjk = [l for l in labels if any('一' <= c <= '鿿' for c in l)]
        return cjk[0] if cjk else labels[0]

    def _page_was_seen(self, page_id: str,
                       reached_ids: Optional[set]) -> bool:
        """Do we have evidence that `page_id`'s own controls were on screen?

        Two sufficient signals, in order of strength:
          1. the page is itself a reached node;
          2. some OTHER child of it was reached — you cannot arrive at a child
             without that child's control having rendered on this page, so its
             labels demonstrably exist even if the page's own identity check
             failed (the common case for a menu/overlay host).

        Clause 2 is what keeps this from being over-strict. Testing only clause 1
        withdrew the anchors of 11 nodes that had reached perfectly well, because
        their shared menu overlay never verified as a node itself.

        `reached_ids=None` means the caller opted out of the check entirely, so
        every page counts as seen (backward compatible)."""
        if reached_ids is None:
            return True
        if page_id in reached_ids:
            return True
        if page_id not in self.g:
            return False
        return any(succ in reached_ids for succ in self.g.successors(page_id))

    def reachable_parent(self, node_id: str, reached_ids: set[str]) -> tuple[str | None, str]:
        """Find a parent node that was already reached, for two-step nav.
        Returns (parent_id, edge_label_to_target) or (None, '')."""
        if node_id not in self.g:
            return None, ""
        for pred in self.g.predecessors(node_id):
            if pred in reached_ids:
                label = self._edge_label(pred, node_id)
                return pred, label
        return None, ""

    def pager_host(self, node_id: str) -> tuple[Optional[str], int]:
        """For a pager-page node, return (host node id, pager_index) from its
        inbound edge, or (None, -1). The host is the screen that owns the
        ViewPager; pager_index is the child's position (0 = the page shown on
        arrival, >0 = reached by horizontal swipes). Generic: reads the
        `pager_index` arg android-utg-static stamps on pager edges."""
        for u, _v, d in self.g.in_edges(node_id, data=True):
            args = d.get("args") or {}
            if args.get("pager_index") is not None:
                try:
                    return u, int(args["pager_index"])
                except (TypeError, ValueError):
                    return u, -1
        return None, -1

    def inbound_edges(self, node_id: str) -> list[dict]:
        """Every static in-edge of node_id, as plain dicts: {source, mechanism,
        trigger, label, guard}. Unlike breadcrumb()/click_paths (which pick ONE
        shortest-path in-edge per node), this returns ALL of them — a node
        commonly has several distinct call sites feeding into it (a shared
        confirm dialog opened from a dozen different screens), and only one of
        those call sites is ever chosen as the default breadcrumb. The crawler
        uses this to retry the OTHER call sites after the default breadcrumb
        fails, instead of giving up on the node entirely. Pure graph read, no
        path selection — order is whatever networkx's in_edges() yields."""
        out: list[dict] = []
        if node_id not in self.g:
            return out
        for u, _v, d in self.g.in_edges(node_id, data=True):
            args = d.get("args") or {}
            out.append({
                "source": u,
                "mechanism": d.get("mechanism", ""),
                "trigger": d.get("trigger", ""),
                "label": args.get("label", ""),
                "guard": d.get("guard"),
                "status": d.get("status", "static-only"),
            })
        return out

    def _overlay_host(self, node_id: str) -> tuple[Optional[str], str]:
        """First open-overlay / enter-mode in-edge: (host page id, trigger label)."""
        for u, _v, d in self.g.in_edges(node_id, data=True):
            if d.get("mechanism") in ("open-overlay", "enter-mode"):
                return u, (d.get("args") or {}).get("label", "")
        # fall back to any in-edge
        for u, _v, d in self.g.in_edges(node_id, data=True):
            return u, (d.get("args") or {}).get("label", "")
        return None, ""

    def _terminal_edge_args(self, node_id: str) -> dict:
        """args of the edge we'd traverse to LAND on node_id — the last hop of the
        cheapest root->node path, else any in-edge. This is the trigger control the
        crawler must actually operate, so its icon_only/low_signal flags decide
        whether a literal-text tap can work."""
        path = self._shortest_path(node_id)
        if len(path) >= 2 and self.g.has_edge(path[-2], node_id):
            for _k, d in self.g[path[-2]][node_id].items():
                return d.get("args") or {}
        for _u, _v, d in self.g.in_edges(node_id, data=True):
            return d.get("args") or {}
        return {}

    def icon_semantic_description(self, node_id: str) -> str | None:
        """A semantic navigation description for a node whose terminal trigger is
        an ICON control (drawable src, no on-screen text) or a placeholder label
        (value ≈ resource key) — AutoGLM must find it VISUALLY, not by literal
        text. Returns None when the trigger is a normal text control (let the
        literal breadcrumb handle it). App-agnostic: uses the drawable-derived
        `icon` hint the static side stamped, never a per-app table."""
        args = self._terminal_edge_args(node_id)
        if not (args.get("icon_only") or args.get("low_signal")):
            return None
        icon = (args.get("icon") or "").strip()
        kind = self.g.nodes.get(node_id, {}).get("kind", "")
        # what visibly happens on arrival (overlay opens vs page enters)
        opens = "打开面板/弹层" if kind in OVERLAY_KINDS | MODE_KINDS else "进入对应页面"
        if icon:
            return f"在界面顶部工具栏找到并点击「{icon}」图标（该按钮只有图标、没有文字），{opens}"
        return f"在界面顶部工具栏找到并点击对应的图标按钮（无文字标签），{opens}"

    def click_depth(self, node_id: str) -> int:
        cp = self.click_paths.get("paths", {}) if self.click_paths else {}
        if isinstance(cp, dict) and node_id in cp:
            return int(cp[node_id].get("clicks", len(cp[node_id].get("labels", []))))
        bc = self.breadcrumb(node_id)
        return 0 if not bc else bc.count(">") + 1

    def breadcrumb_needs_semantic(self, node_id: str) -> bool:
        """True when the breadcrumb is ENTIRELY code-name segments — there is no
        CJK anchor anywhere, so a literal/hybrid operation_text has nothing real
        for AutoGLM to tap and whole-path semantic search is the only option.

        A breadcrumb with SOME code segments but at least one real CJK label is
        NOT sent to semantic nav wholesale (that was the old behaviour, which
        threw away a perfectly good CJK prefix for 38/109 routable nodes).
        Instead operation_text() renders each code-name hop as a per-step
        semantic "find the entry related to X" phrase while keeping the CJK hops
        as literal taps — see operation_text()'s is_code branch. So the engine
        only needs whole-path semantic when NOTHING in the path is real text."""
        bc = self.breadcrumb(node_id)
        if not bc:
            return False
        segments = [s.strip() for s in bc.split(">") if s.strip()]
        if not segments:
            return False
        if all(self._is_code_name_app(s) for s in segments):
            return True
        # ICON-only / placeholder terminal trigger with NO independent title
        # anchor: the last hop is a control AutoGLM can't tap by literal text
        # (an icon button, or a label that is just the resource key), and the
        # destination has no own title to confirm arrival — a literal breadcrumb
        # would send AutoGLM hunting for text that isn't on screen (the
        # icon-only title-less bottom sheet case). Route it through semantic nav.
        # If the destination DOES have a title anchor (a gear icon that reaches a
        # page titled "Settings"), the literal path still verifies, so keep it.
        term = self._terminal_edge_args(node_id)
        if (term.get("icon_only") or term.get("low_signal")) \
                and not self._expected_title(node_id):
            return True
        return False

    def expected_keyword(self, node_id: str) -> str:
        """A label we expect to see on the arrived page (for strict verify).

        IMPORTANT: the keyword must be INDEPENDENT of the breadcrumb that drives
        navigation; otherwise verification is circular (it checks whether
        AutoGLM faithfully followed the instruction, not whether the instruction
        was correct).  Priority order:

        1. In-edge label_key → strings.xml (completely independent)
        2. Node's own `expected.title_any` invariant — the page's OWN compile-time
           title, emitted by assemble.py from the destination screen (NOT from any
           navigation label). Independent of the breadcrumb by construction, so it
           is a valid non-circular keyword. This is the primary reason a node with
           no in-edge label_key (the common case) can still verify above
           `structural`. Prefer the first CJK entry.
        3. Node's own label if it's Chinese (semi-independent)
        4. Empty → forces structural verification (no circular fallback)
        """
        # 1. Resolve from in-edge label_key via strings.xml
        for _u, _v, ed in self.g.in_edges(node_id, data=True):
            lk = (ed.get("args") or {}).get("label_key")
            if lk and lk in self._strings:
                val = self._strings[lk]
                if val and len(val) <= 30:
                    return _demojibake(val)
        # 2. Node's own `expected.title_any` invariant (the destination page's own
        #    title — independent of the breadcrumb that navigates to it)
        inv = self._expected_title(node_id)
        if inv:
            return inv
        # 3. Node's own label if it contains CJK characters
        d = self.g.nodes.get(node_id, {})
        lab = d.get("label") or ""
        if lab and any("一" <= c <= "鿿" for c in lab):
            return _demojibake(lab)
        # 4. No independent source → return empty (forces structural, avoids
        #    the old circular pattern of using the breadcrumb tail)
        return ""

    def _expected_title(self, node_id: str) -> str:
        """The node's own compile-time title invariant, if any: the first CJK
        entry of `expected.title_any` (else the first entry), capped at 30 chars.
        Empty string when the node carries no title invariant. Generic — reads
        the `expected` block assemble.py emits for every node, no app binding."""
        exp = self.g.nodes.get(node_id, {}).get("expected") or {}
        cands = exp.get("title_any") or exp.get("must_contain_any") or []
        if not cands:
            return ""
        cjk = [c for c in cands if c and any("一" <= ch <= "鿿" for ch in c)]
        pick = (cjk or cands)[0]
        pick = _demojibake(pick or "")
        return pick if pick and len(pick) <= 30 else ""

    def root_titles(self) -> list[str]:
        """Identity tokens of every 0-click page — what "we are at home" LOOKS
        like, taken from the static graph instead of a hardcoded token list.

        Why this exists: `_canonicalize_home` used to decide it was at a
        canonical root by the ABSENCE of app-specific player-panel tokens. An
        absence test cannot tell home from any other screen that merely lacks
        those tokens, so an open navigation drawer, a deep folder tree and the
        LAUNCHER all passed as "clean root" — measured on Salt Player as the
        three largest failure clusters (27 / 21 / 16 of 105 failed arrivals).
        A POSITIVE test answers the question that was actually being asked.

        Several tokens, not one: a launcher page is often a tab host whose
        0-click page depends on which tab the app restored (this app reopens on
        艺术家 or 歌曲). Any of them is a legitimate home.

        Membership is deliberately NOT `click_depth(nid) == 0`: that helper falls
        back to "empty breadcrumb ⇒ depth 0", which is also true of every ORPHAN
        node, so it admitted pages like 登录 / 注册 that are not homes at all. A
        home is the declared root, or a page whose only inbound edge is an
        auto-load (`action: "default"`) FROM a home — i.e. the tab the launcher
        restores. That is a structural property of the graph, not a guess.
        """
        roots = set()
        declared = getattr(self, "root", None)
        if declared and declared in self.g:
            roots.add(declared)
        if not roots:
            return []
        # One hop of auto-loaded tab: root --default--> initial tab page.
        for r in list(roots):
            for _u, v, ed in self.g.out_edges(r, data=True):
                if (ed.get("args") or {}).get("action") == "default":
                    roots.add(v)
        out, seen = [], set()
        for nid in roots:
            t = self._expected_title(nid)
            if t and t not in seen:
                seen.add(t)
                out.append(t)
        return out

    def keyword_source(self, node_id: str) -> str:
        """Return the provenance of expected_keyword: 'label_key',
        'expected_title', 'node_label', or 'none'. Used by the report to
        distinguish independent vs circular."""
        for _u, _v, ed in self.g.in_edges(node_id, data=True):
            lk = (ed.get("args") or {}).get("label_key")
            if lk and lk in self._strings:
                val = self._strings[lk]
                if val and len(val) <= 30:
                    return "label_key"
        if self._expected_title(node_id):
            return "expected_title"
        d = self.g.nodes.get(node_id, {})
        lab = d.get("label") or ""
        if lab and any("一" <= c <= "鿿" for c in lab):
            return "node_label"
        return "none"

    # ------------------------------------------------------------------ #
    # Required state (preconditions) — drives phased crawling
    # ------------------------------------------------------------------ #
    @staticmethod
    def _axis_of(guard) -> Optional[str]:
        """Map a static edge guard ({text, kind}) to a crawl state-axis.

        A `device-env` guard on the COMPLEMENT arm of a when/if chain is NOT a
        device lock. android-utg-static stamps every arm of a device-branched
        conditional with kind "device-env" and marks the `else` arm with
        `device_env.complement_of_arms` — the branch taken when none of the
        specific gates hold, i.e. the most broadly available of the set (see
        click_paths._requires_specific_surface, which already exempts it when
        choosing a path). A pure kind->axis lookup erases that distinction: the
        car-head-unit arm and the phone default arm are indistinguishable, so
        whichever parallel edge is traversed the axis comes back `env:device`
        and phase_planner's highest-cost-wins precedence bypasses the whole
        subtree as env-locked. Measured on SuvineMusicX: 9 nodes behind
        PlayerScreen's 4-arm layout `when` (PanelUI / PlayerCover / LyricsScreen
        / PlayQueueUI and the DLNA / SaltBridge / LyricsSettings / LargeImage
        pages under them) were never attempted, though their real precondition
        is only a non-empty playback queue. Keys off the field static stamps,
        no app-specific knowledge."""
        if not isinstance(guard, dict):
            return None
        kind = guard.get("kind")
        if kind == "device-env" and (guard.get("device_env") or {}).get(
                "complement_of_arms"):
            return None
        return _GUARD_AXIS.get(kind)

    def required_state(self, node_id: str) -> set[str]:
        """The set of preconditions this node needs before it is reachable,
        as state-axis labels (see _GUARD_AXIS). Empty set == P0 (reachable on a
        fresh install, no intervention). '{orphan}' == the static graph has no
        route from the launcher root (needs semantic search, not a state change).

        Computed from (a) the node's own data-state variant suffix and (b) the
        guards on the CHEAPEST root->node path — so if an unguarded route exists
        the node is treated as P0 (matches _edge_cost's guard weighting).

        (b) deliberately re-solves over the graph rather than reading the
        precomputed click_paths.json steps, because the two answer DIFFERENT
        questions. click_paths picks ONE route to demonstrate, and is free to
        route through a guarded hop. required_state asks whether ANY route
        avoids a precondition — an existential over all routes, which is exactly
        what _edge_cost's _GUARDED_COST(50) vs _NORMAL_COST(1) weighting
        expresses. Reading a single path drops that quantifier and over-reports
        preconditions: measured on SuvineMusicX, it moved 7 nodes whose static
        path happens to cross a `build-flavor` arm (UPDATE_SOFTWARE,
        CUSTOM_STATUS_BAR_LYRICS, GetUpdatePackageDialog...) into BYPASS_env,
        though the same pages were REACHED on the test device via another arm.
        Over-reporting here is not a mis-scheduling, it is a permanent bypass."""
        axes: set[str] = set()
        is_empty_variant = any(node_id.endswith(suf) for suf in _EMPTY_VARIANT_SUFFIXES)
        # (a) the node's own data-state variant
        if is_empty_variant:
            axes.add(_EMPTY_STATE_AXIS)
        elif any(node_id.endswith(suf) for suf in _CONTENT_VARIANT_SUFFIXES):
            axes.add("content")
        # (a2) the node's OWN DECLARED axes, as stamped by the static side.
        # Both (a) above and (b) below infer a precondition from graph SHAPE — a
        # route-key suffix, or a guard on an inbound edge. Neither can see a
        # precondition that is a property of the PAGE: a View/Fragment list that
        # registers an `AdapterView` empty view is declaring "I render nothing
        # without content", and that fact appears on no edge and in no route key.
        # `assemble.py` and `state_guard.py` write exactly that onto the node, so
        # it is read here rather than re-derived. Without this the field was
        # written, carried through utg.json, and then silently ignored by the one
        # function that decides phases — on a 151-node View app all 16 declared
        # content-gated pages sat in P0_fresh, so the crawler screenshotted empty
        # shells and the plan claimed content coverage it never had.
        # Union, never override: a declared axis ADDS to what the shape implies.
        declared = self.g.nodes.get(node_id, {}).get("required_state") or ()
        if isinstance(declared, (list, tuple, set)):
            axes.update(str(x) for x in declared if x)

        # (b) resolve the node we actually path-find to (overlays/modes reach via
        # a host page; variants share their base route's path)
        kind = self.g.nodes.get(node_id, {}).get("kind", "")
        target = node_id
        if kind in OVERLAY_KINDS | MODE_KINDS:
            host, _label = self._overlay_host(node_id)
            target = host or node_id
        elif kind == VARIANT_KIND:
            base = node_id.replace("compose-route:", "").split("#")[0]
            target = base if base in self.g else node_id

        if target == self._root:
            return axes  # root itself — P0 (plus any own-variant axis)

        path = self._shortest_path(target)
        if len(path) <= 1:
            axes.add("orphan")   # no route from home
            return axes
        for u, v in zip(path, path[1:]):
            if not self.g.has_edge(u, v):
                continue
            # The guard on the cheapest parallel edge we'd actually traverse.
            # Ranking by _axis_of rather than by guard PRESENCE matters when
            # every parallel arm is guarded: a device-branched `when` emits one
            # arm per layout, all kind "device-env", so a presence-only key
            # scores them equal and min() returns whichever happens to be first
            # in insertion order. The complement (`else`) arm carries no axis
            # (see _axis_of) and is the broadest of the set, so it must win the
            # tie — otherwise the axis, and the phase, depend on graph build
            # order. Unguarded still beats everything.
            best = min(self.g[u][v].values(),
                       key=lambda d: _NORMAL_COST if not self._axis_of(d.get("guard"))
                       else _GUARDED_COST)
            ax = self._axis_of(best.get("guard"))
            if ax:
                # An #empty variant's own data-variant edge (base -> base#empty)
                # carries a "condition"/content guard too — that's the SAME
                # precondition (a) already flagged as _EMPTY_STATE_AXIS, not
                # an additional ordinary "content" requirement. Without this
                # guard, every #empty node would end up needing BOTH axes and
                # phase_planner's highest-cost-wins precedence would silently
                # pick "content" back over _EMPTY_STATE_AXIS, undoing (a).
                if is_empty_variant and ax == "content" and v == node_id:
                    continue
                axes.add(ax)
        return axes

    # ------------------------------------------------------------------ #
    # Target enumeration
    # ------------------------------------------------------------------ #
    def targets_shallow_first(self, *, cover_overlays: bool = True,
                              skip_empty_variants: bool = False,
                              cover_embedded: bool = False,
                              only: Optional[set] = None) -> list[dict]:
        """Ordered work list. Each item:
          {id, kind, slug, breadcrumb, keyword, status, reachable, env_note}
        Shallow (fewest clicks) first so parents are captured before children."""
        items = []
        for nid, d in self.g.nodes(data=True):
            kind = d.get("kind", "")
            if kind in OVERLAY_KINDS | MODE_KINDS and not cover_overlays:
                continue
            # Embedded child fragments (assemble.py role:"embedded",
            # denominator:false) render as a sub-region of their host's screen —
            # there is no independent page to navigate to, so driving AutoGLM to
            # "reach" one wastes a navigation and can only re-capture the host.
            # Skip by default; `cover_embedded=True` restores them if a caller
            # explicitly wants per-region captures. Keys off the folded fields,
            # no per-app class list.
            if not cover_embedded and (
                    d.get("role") == "embedded" or d.get("embedded_in")):
                continue
            # A dialog/sheet/menu composable that is itself content-less
            # scaffolding (assemble.py's shared-primitive fold, `role:
            # "primitive"` — a wrapper other dialogs use to build themselves,
            # e.g. a project's own BottomSheetDialog(content: @Composable...)
            # helper) is never independently tappable — nothing "opens" it as
            # its own destination, so driving AutoGLM at it can only ever
            # fail. Always skipped, no opt-back-in flag: unlike an embedded
            # region (which a caller might genuinely want a capture of),
            # there is no page here to capture.
            if d.get("role") == "primitive":
                continue
            if kind == VARIANT_KIND and skip_empty_variants and nid.endswith("#empty"):
                continue
            short = nid.split(":")[-1]
            if only and short not in only and nid not in only:
                continue
            items.append({
                "id": nid,
                "kind": kind,
                "slug": slug(nid),
                "breadcrumb": self.breadcrumb(nid),
                "keyword": self.expected_keyword(nid),
                "keyword_source": self.keyword_source(nid),
                "status": d.get("status", "static-only"),
                "reachable": d.get("status") != "unreachable",
                "required_state": sorted(self.required_state(nid)),
                # crawler-consumed enrichment from android-utg-static:
                "requires_instance": bool(d.get("requires_instance")),
                "instance_collection": d.get("instance_collection", ""),
                "expected": d.get("expected") or {},
                # data-state variant identity (compose_overlay.py stamps these
                # on every #empty/#populated node) — crawl_engine's populated-
                # variant inference shortcut needs both to find the base route.
                "variant_of": d.get("variant_of", ""),
                "variant": d.get("variant", ""),
            })
        items.sort(key=lambda it: (0 if it["reachable"] else 1,
                                   self.click_depth(it["id"]), it["id"]))
        return items

    # ------------------------------------------------------------------ #
    # Edge lookups (for reconciliation)
    # ------------------------------------------------------------------ #
    def has_edge(self, src: str, dst: str) -> bool:
        return self.g.has_edge(src, dst)

    def edge_meta(self, src: str, dst: str) -> Optional[dict]:
        if not self.g.has_edge(src, dst):
            return None
        # return the highest-confidence parallel edge
        best = max(self.g[src][dst].values(),
                   key=lambda d: d.get("confidence", 0.0))
        return dict(best)

    def node_ids(self) -> list[str]:
        return list(self.g.nodes)
