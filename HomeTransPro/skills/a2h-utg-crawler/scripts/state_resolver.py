#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
state_resolver.py — satisfy a phase's preconditions before its nodes are crawled.

phase_planner groups nodes into phases by the *kind* of precondition they need;
this module knows *how* to bring the device into each phase's state. The engine
calls `resolver.enter(phase)` once at the start of each phase, so a state
transition (push media, grant a permission, or ask a human to log in) happens
at most ONCE per phase — never per node.

Registry (axis -> strategy):

  | axis           | strategy                                    | human? |
  |----------------|---------------------------------------------|--------|
  | content        | adb push sample media + trigger MediaStore  | no     |
  |                | scan + tap an in-app "rescan library"       |        |
  |                | control if one is found (many apps keep    |        |
  |                | their own index separate from MediaStore)   |        |
  | permission     | pm grant  (falls back to runtime auto-deny) | no     |
  | network        | (assumed on; verify connectivity)           | no     |
  | login / oauth  | ONE escalation — human logs in manually     | YES ×1 |
  | server-config  | ONE escalation — human points app at server | YES ×1 |
  | system-role    | ONE escalation — human sets default-app role| YES ×1 |
  | pay            | never satisfied — nodes recorded as blocked | skip   |
  | env:build/     | cannot change on this device — bypass+report| n/a    |
  |   device/hw    |                                             |        |

SECURITY RED LINE (do not weaken): the crawler NEVER logs in, registers, pays,
authorizes, binds an account, or types personal data itself. Every account /
server / role transition is delegated to a human via a single escalation; the
agent only *verifies* the state afterwards and resumes. Paywalls are never
entered.
"""

from __future__ import annotations

import re
import time
from pathlib import Path
from typing import Callable, Optional


# Default push destination when a project's config gives no phase.media_dest.
# Deliberately generic (not "/sdcard/Music" or any other content-type-specific
# path) — the actual content type this resolver pushes is entirely config-
# driven, see phase.sample_content_dir / phase.content_uri in _populate_content.
_DEFAULT_MEDIA_DEST = "/sdcard/UTGSampleContent"

# Generic English-only fallback vocabulary for "make the app re-index its
# library" controls. Many content apps (music/photo/video players, file
# managers) keep an internal index separate from MediaStore — pushing files
# and broadcasting MEDIA_SCANNER_SCAN_FILE populates MediaStore but the app's
# own UI stays empty until the user taps a rescan control inside the app.
# This default carries NO app-specific or content-domain-specific wording
# (not even a word like "music") — a project's own rescan-control text, in
# whatever language/domain vocabulary that app uses, must be supplied via
# phase.in_app_rescan_labels in THAT project's config.json. An app with no
# such control (most apps) simply finds no match here, which is correct.
_DEFAULT_RESCAN_LABELS = [
    "rescan", "re-scan", "scan", "scan library", "refresh library",
    "rebuild library", "sync library", "update library",
]
_MAX_RESCAN_HOPS = 3  # bound how many nested "scan" buttons we'll chase


class StateResolver:
    def __init__(self, adb, package: str, phase_cfg: dict,
                 escalate_fn: Optional[Callable[[dict], dict]] = None,
                 restart_home_fn: Optional[Callable[[], None]] = None,
                 content_changed_fn: Optional[Callable[[], None]] = None,
                 log: Callable[[str], None] = print,
                 prior=None,
                 navigate_fn: Optional[Callable[[str], bool]] = None,
                 ensure_playback_fn: Optional[Callable[[], bool]] = None,
                 content_already_populated: bool = False):
        self.adb = adb
        self.package = package
        self.cfg = phase_cfg or {}
        # A1: set True on resume when a prior run already pushed sample media.
        # Re-pushing would overwrite/duplicate files and — worse — destroy any
        # empty-state page not yet captured, so the push/scan is skipped and we
        # only re-verify + (re)establish a playback session.
        self._content_already_populated = bool(content_already_populated)
        self._escalate = escalate_fn          # engine-bound escalate(payload)->decision
        self._restart_home = restart_home_fn  # return to a known state after a change
        # Called whenever this resolver REMOVES content, so the engine can drop
        # its memoised "device has content" answer. That answer caches only True
        # (sound while content is append-only), and a stale True after an
        # empty-state wipe silently disables the whole `#empty` variant path.
        self._content_changed = content_changed_fn
        self.log = log
        self._entered: set[str] = set()       # phases already resolved (idempotent)
        # Optional: the static prior graph + an AutoGLM breadcrumb-navigate
        # callable. Lets the in-app rescan hunt reach a control that isn't on
        # the home screen (e.g. a "scan library" button that only lives on a
        # library-tab page reached via the drawer) the same way the crawler
        # reaches every other static node — no app-specific path needed.
        self._prior = prior
        self._navigate = navigate_fn
        # Optional: engine-bound "open a content list and tap its first item"
        # callable — reuses the engine's existing generic collection-item
        # picker (the same one requires_instance nodes already use), so no
        # new per-app logic lives here. Only called after content exists;
        # its failure is advisory (a media/queue app may already autoplay,
        # or may have no such control at all).
        self._ensure_playback = ensure_playback_fn

    # ------------------------------------------------------------------ #
    def enter(self, phase: dict) -> bool:
        """Bring the device into `phase`'s required state. Returns True if the
        phase's nodes should be crawled, False if the whole phase is a bypass
        (nodes are still captured/reported by the engine, just not entered)."""
        name = phase.get("name", "?")
        level = phase.get("level", "AUTO")
        axes = set(phase.get("axes", []))
        if name in self._entered:
            return level != "BYPASS"
        self._entered.add(name)

        if level == "AUTO":
            # State-aware empty-state capture: when the device STARTED populated
            # (probe_initial_state found content), the empty-library render no
            # longer exists on the device, so this phase was reordered to run
            # LAST and flagged `clear_first`. Actively MANUFACTURE the empty
            # state now (reversible: a rescan/repush restores content) before
            # crawling the #empty variants. On a device that started empty this
            # flag is absent and the phase runs in its normal early slot as a
            # no-op passthrough. Generic — no app names.
            if "empty-state" in axes and phase.get("clear_first"):
                self._ensure_empty_state()
            return True  # fresh install — nothing else to do

        if level == "BYPASS":
            self.log(f"  [phase {name}] bypass ({', '.join(sorted(axes)) or 'n/a'}) "
                     f"— nodes recorded, not entered")
            return False

        ok = True
        if "permission" in axes:
            ok = self._grant_permissions() and ok
        if "content" in axes:
            ok = self._populate_content() and ok
        if "network" in axes:
            self._check_network()  # advisory only
        if level == "HUMAN":
            ok = self._human_setup(phase) and ok
        if self._restart_home:
            self._restart_home()
        return ok

    # ------------------------------------------------------------------ #
    # AUTO_ADB resolvers (no human)
    # ------------------------------------------------------------------ #
    def _grant_permissions(self) -> bool:
        """Grant the runtime permissions a content/media app usually needs.
        Non-fatal: a permission the OS/app doesn't declare just fails silently."""
        perms = self.cfg.get("grant_permissions") or [
            "android.permission.READ_EXTERNAL_STORAGE",
            "android.permission.WRITE_EXTERNAL_STORAGE",
            "android.permission.READ_MEDIA_AUDIO",
            "android.permission.READ_MEDIA_IMAGES",
            "android.permission.POST_NOTIFICATIONS",
        ]
        granted = 0
        for p in perms:
            try:
                out = self.adb.shell("pm", "grant", self.package, p, timeout=10)
                if not out or "Exception" not in out:
                    granted += 1
            except Exception:
                pass
        self.log(f"  [resolver] pm grant: attempted {len(perms)}, ok≈{granted}")
        return True

    def _populate_content(self) -> bool:
        """Push sample content onto the device, trigger a MediaStore scan (if
        the app relies on one), and — if the app exposes its own rescan
        control — drive that too. What KIND of content this pushes (audio,
        images, documents, ...) is entirely config-driven per project, not
        assumed here:

          phase.sample_content_dir — directory of real sample files for THIS
            app's content type, prepared ahead of the run (by the agent
            inspecting the app's static content-axis nodes, or by the user).
          phase.content_uri — the ContentProvider URI to verify indexing
            against (e.g. content://media/external/audio/media for a music
            app, content://media/external/images/media for a photo app).
            Omit entirely for an app with no MediaStore-backed content —
            indexing verification is then skipped, not defaulted to audio.

        If sample_content_dir is unset/empty, this is a no-op apart from the
        in-app rescan hunt and playback-session check — content-gated nodes
        are then correctly left content-empty rather than silently treated
        as populated."""
        src = self.cfg.get("sample_content_dir")
        dest = self.cfg.get("media_dest", _DEFAULT_MEDIA_DEST)
        content_uri = self.cfg.get("content_uri")
        # A1: on resume, sample media is already on the device from the first
        # run. Re-pushing is not just wasteful — it overwrites files and would
        # wipe out any empty-state page that hadn't been captured before the
        # crash. Skip the push/scan entirely and only (re)establish a playback
        # session + re-run the in-app rescan hunt so post-content nodes still
        # verify correctly.
        if self._content_already_populated:
            self.log("  [resolver] content already populated (resume) — "
                     "skipping media push/scan; refreshing playback session only")
            if self._restart_home:
                self._restart_home()
            self._ensure_playback_session()
            return True
        pushed = 0
        if src and Path(src).exists():
            files = [f for f in Path(src).iterdir() if f.is_file()]
            self.adb.shell("mkdir", "-p", dest, timeout=10)
            for f in files:
                try:
                    self._adb_push(str(f), f"{dest}/{f.name}")
                    pushed += 1
                except Exception as exc:
                    self.log(f"  [resolver] push failed {f.name}: {exc}")
        else:
            self.log(f"  [resolver] no phase.sample_content_dir configured "
                     f"({src!r}) — content-gated nodes will be left "
                     f"content-empty unless the device already has content")
        if content_uri:
            # Trigger a scan regardless of whether we just pushed anything
            # (the device may already hold matching content from a prior run).
            self._trigger_media_scan(dest, content_uri)
            self.log(f"  [resolver] content: pushed {pushed} file(s), scan triggered")
        elif pushed:
            self.log(f"  [resolver] content: pushed {pushed} file(s) "
                     f"(no phase.content_uri configured — skipping index "
                     f"verification; app may still need its own rescan)")
        # Start the in-app rescan hunt from a known screen (home) so the
        # label search isn't at the mercy of whatever page happened to be
        # open when this phase began.
        if self._restart_home:
            self._restart_home()
        self._trigger_in_app_rescan()
        self._ensure_playback_session()
        return True

    def _ensure_playback_session(self) -> None:
        """Best-effort: get SOMETHING playing, for nodes whose trigger only
        appears while a media session is active (a player's own controls —
        sleep timer, sound effects, queue — commonly render conditionally on
        `currentSong != null` rather than being a plain always-visible
        button). Detection is Android's own system API
        (`dumpsys media_session`), not any app-specific string; the "make it
        play" action reuses the engine's existing generic list-item picker
        via `ensure_playback_fn`, the same mechanism requires_instance nodes
        already rely on. A miss here is silent and non-fatal — many apps
        have no such gate at all, and content-based nodes don't need this
        step to have already succeeded via _populate_content()."""
        if self._ensure_playback is None:
            return
        if self._has_active_media_session():
            return
        try:
            started = self._ensure_playback()
        except Exception as exc:
            self.log(f"  [resolver] ensure_playback failed: {exc}")
            return
        if started:
            self.log("  [resolver] playback session started")
        else:
            self.log("  [resolver] no playback session and no way to start one "
                     "— nodes gated on 'now playing' state may still miss")

    # PlaybackState.STATE_PLAYING / STATE_BUFFERING numeric codes (AOSP
    # media/java/android/media/session/PlaybackState.java) — dumpsys prints
    # PlaybackState's toString(), which renders the state as this int, not a
    # word, e.g. "state=PlaybackState {state=3, position=...}".
    _STATE_PLAYING, _STATE_BUFFERING = 3, 6

    def _has_active_media_session(self) -> bool:
        try:
            out = self.adb.shell("dumpsys", "media_session", timeout=10) or ""
        except Exception:
            return False
        # Scan session records (each starts with an indented session name
        # line) and require BOTH our package and a live playback state in
        # the SAME record — a record's own `package=` line, not just the
        # package string appearing anywhere in the dump, so an unrelated
        # session doesn't get credited to us.
        for block in re.split(r"\n(?=\s*Sessions Stack|\s{4}\S)", out):
            if f"package={self.package}" not in block:
                continue
            m = re.search(r"state=PlaybackState\s*\{state=(\d+)", block)
            if m and int(m.group(1)) in (self._STATE_PLAYING, self._STATE_BUFFERING):
                return True
        return False

    def _adb_push(self, local: str, remote: str) -> None:
        # adb push is not a shell command — go through the raw adb binary.
        import page_capture as pc
        pc.adb("push", local, remote, serial=getattr(self.adb, "serial", None),
               timeout=60)

    def _trigger_media_scan(self, dest: str, content_uri: str) -> None:
        # Best-effort: per-file SCAN_FILE broadcast works across most API levels.
        try:
            listing = self.adb.shell("ls", dest, timeout=10) or ""
        except Exception:
            listing = ""
        names = [ln.strip() for ln in listing.splitlines() if ln.strip()]
        for name in names[:50]:
            try:
                self.adb.shell(
                    "am", "broadcast", "-a",
                    "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
                    "-d", f"file://{dest}/{name}", timeout=10)
            except Exception:
                break
        # Verify media scanner indexed the files (adaptive wait)
        indexed = self._verify_content_indexed(content_uri, max_wait=15.0)
        if indexed > 0:
            self.log(f"  [resolver] media scan verified: {indexed} row(s) indexed at {content_uri}")
        else:
            self.log(f"  [resolver] WARNING: media scan found 0 rows at {content_uri} "
                     f"after 15s — content-dependent nodes may show empty state")

    def _verify_content_indexed(self, content_uri: str, max_wait: float = 15.0) -> int:
        """Poll `content_uri` until rows > 0 or timeout. `content_uri` is the
        project's own phase.content_uri (e.g. content://media/external/audio/
        media for a music app, content://media/external/images/media for a
        photo app) — never a hardcoded default, since which ContentProvider
        matters is entirely app-specific."""
        interval = 3.0
        elapsed = 0.0
        while elapsed < max_wait:
            time.sleep(interval)
            elapsed += interval
            try:
                out = self.adb.shell(
                    "content", "query", "--uri", content_uri,
                    "--projection", "_id", timeout=10) or ""
                # Each row prints "Row: N ..." — count lines starting with "Row:"
                rows = sum(1 for ln in out.splitlines() if ln.strip().startswith("Row:"))
                if rows > 0:
                    return rows
            except Exception:
                pass
        return 0

    # ------------------------------------------------------------------ #
    # State-aware planning: probe the REAL device/app state before planning
    # ------------------------------------------------------------------ #
    def probe_initial_state(self, login_terms: Optional[list[str]] = None,
                            login_min_hits: int = 2) -> dict:
        """Launch the app to home and OBSERVE its real starting state, so the
        planner can order phases against reality instead of assuming a fresh
        install. Read-only (no state change). Returns app-agnostic axes:

          {"content": "populated"|"empty"|"unknown",
           "login":   "in"|"out"|"unknown",
           "blocking": <reason str>|None}

        content — row count at phase.content_uri (>0 populated, 0 empty, no uri
            configured → unknown; a non-MediaStore app leaves it unknown, which
            the planner treats as 'do not reorder', i.e. keep the safe default).
        login  — whether the home view-tree trips the login-wall vocabulary
            (passed in from the crawler's anomaly.login_wall_terms — no wording
            baked in here). 'in' means no wall seen (already past login or the
            app has none); 'out' means a wall is on screen.
        blocking — a permission/consent overlay on the landing screen, if any.

        Why it matters: if content is already 'populated', the #empty render
        state no longer exists on the device, so capturing it must be DEFERRED
        to after the populated crawl and MANUFACTURED by clearing — the reverse
        of the fresh-install order. If 'login' is already 'in', the one-time
        human login phase can be skipped."""
        if self._restart_home:
            self._restart_home()
        state = {"content": "unknown", "login": "unknown", "blocking": None}

        # --- content axis (structural row count, reuses the populate path) ---
        content_uri = self.cfg.get("content_uri")
        if content_uri:
            try:
                out = self.adb.shell("content", "query", "--uri", content_uri,
                                     "--projection", "_id", timeout=10) or ""
                rows = sum(1 for ln in out.splitlines()
                           if ln.strip().startswith("Row:"))
                state["content"] = "populated" if rows > 0 else "empty"
                self.log(f"  [probe] content_uri rows={rows} -> {state['content']}")
            except Exception as exc:
                self.log(f"  [probe] content query failed ({exc}) -> unknown")

        # --- login + blocking axes (home view-tree inspection) ---
        try:
            xml = (self.adb.dump_xml() or "")
            blob = xml.lower()
            terms = [t.lower() for t in (login_terms or [])]
            hits = [t for t in terms if t in blob]
            if terms:
                state["login"] = "out" if len(hits) >= login_min_hits else "in"
                self.log(f"  [probe] login-wall term hits={len(hits)} "
                         f"(need {login_min_hits}) -> login={state['login']}")
            # a permission/consent package/keyword visible on the landing screen
            focus = (self.adb.current_focus() or "").lower()
            if any(k in focus or k in blob for k in
                   ("permission", "grant", "allow", "consent", "隐私")):
                state["blocking"] = "permission-or-consent-overlay"
                self.log(f"  [probe] blocking overlay detected: {state['blocking']}")
        except Exception as exc:
            self.log(f"  [probe] home inspection failed ({exc})")
        return state

    def _ensure_empty_state(self) -> None:
        """Manufacture the empty-library state on a device that started
        populated, so the #empty render variants can be captured LAST. Reversible
        by design (content is re-derivable via rescan/repush).

        Two-tier, in-app first (least destructive, no data loss beyond content):
          1. Look for an app-owned 'clear/remove-all library' control via the
             same generic label-scoring used for the rescan hunt, using
             phase.empty_state_labels (project-supplied, in the app's own
             wording — never guessed here). Tap it if found.
          2. Fall back to `pm clear` (wipes app data+prefs; MediaStore is
             untouched, so for a MediaStore-backed app also skip re-scan and let
             the app come up before it re-indexes) + re-grant permissions +
             relaunch. `pm clear` is destructive but reversible (a later rescan
             restores content) and is the canonical way to reach a true empty
             state; gated to run only in this deferred phase.

        All-structural: the only app-specific inputs are config labels."""
        labels = self.cfg.get("empty_state_labels") or []
        deny = tuple(l.lower() for l in (self.cfg.get("in_app_rescan_labels") or []))
        # tier 1 — in-app clear control (only if the project configured labels)
        if labels:
            try:
                xml = self.adb.dump_xml() or ""
                hit = self._find_rescan_control(xml, labels, deny)
                if hit and hit.get("center"):
                    x, y = hit["center"]
                    self.log(f"  [empty-state] tapping in-app clear control "
                             f"{hit.get('text') or hit.get('content-desc')!r}")
                    self.adb.shell("input", "tap", str(x), str(y), timeout=10)
                    time.sleep(self.cfg.get("scan_settle_seconds", 3.0))
                    if self._content_changed:
                        self._content_changed()
                    if self._restart_home:
                        self._restart_home()
                    return
            except Exception as exc:
                self.log(f"  [empty-state] in-app clear failed ({exc}); "
                         f"falling back to pm clear")
        # tier 2 — pm clear (destructive-but-reversible; canonical empty state)
        self.log("  [empty-state] pm clear (wipe app data — reversible via "
                 "rescan) to reach a true empty-library state")
        try:
            self.adb.shell("pm", "clear", self.package, timeout=20)
        except Exception as exc:
            self.log(f"  [empty-state] pm clear failed: {exc}")
        # The device is now genuinely empty — tell the engine before anything
        # asks it again, or a cached True keeps every #empty variant unreachable.
        if self._content_changed:
            self._content_changed()
        # re-grant the perms a fresh data dir lost, then relaunch to home
        self._grant_permissions()
        if self._restart_home:
            self._restart_home()

    def _find_rescan_control(self, xml: str, labels: list[str], deny: tuple[str, ...]):
        """Score every clickable on `xml` against the rescan-label vocabulary
        and return the best match, or None. An exact label match beats a
        substring hit, and a short blob (a button) beats a long one (a
        descriptive sentence that happens to contain the same substring,
        e.g. "不扫描 60 秒以下音频" also contains "扫描"). Blobs longer than a
        button's worth of text (e.g. a post-scan results report listing every
        indexed file) are excluded outright, not merely down-ranked — with
        only one clickable on screen there is nothing to rank against, so a
        pure relative score can still pick a paragraph over nothing."""
        import page_capture as pc
        MAX_BUTTON_LEN = 40
        best, best_score = None, None
        for elem in pc.get_clickable_elements(xml):
            blob = f"{elem.get('text', '')} {elem.get('content-desc', '')}".strip()
            if not blob or not elem.get("center") or len(blob) > MAX_BUTTON_LEN:
                continue
            low = blob.lower()
            if any(d in low for d in deny):
                continue
            exact = any(l.lower() == low for l in labels)
            hit = exact or any(l.lower() in low for l in labels)
            if not hit:
                continue
            score = (0 if exact else 1, len(blob))
            if best_score is None or score < best_score:
                best, best_score = elem, score
        return best

    def _find_rescan_node_breadcrumb(self, labels: list[str], deny: tuple[str, ...]):
        """Search the static prior graph for a node reached via an inbound
        edge whose label matches the rescan vocabulary, and return its
        breadcrumb. This is how the hunt finds a control that isn't on the
        home screen (e.g. a scan button that only lives on a library-tab
        page behind the drawer) without any app-specific navigation — it
        reuses the exact same breadcrumb mechanism the crawler already uses
        to reach every other static node."""
        if self._prior is None:
            return None
        try:
            edges = list(self._prior.g.edges(data=True))
        except Exception:
            return None
        for _u, v, data in edges:
            lab = (data.get("args") or {}).get("label") or ""
            if not lab:
                continue
            low = lab.lower()
            if any(d in low for d in deny):
                continue
            if any(l.lower() in low for l in labels):
                try:
                    bc = self._prior.breadcrumb(v)
                except Exception:
                    continue
                if bc:
                    return bc
        return None

    def _trigger_in_app_rescan(self) -> None:
        """Tap the app's own "rescan library" control, if one is visible,
        chasing up to _MAX_RESCAN_HOPS nested prompts (e.g. SONG's "扫描音乐"
        opens a MEDIA_SOURCE page whose "开始扫描" actually starts the scan).

        Generic by construction: it matches against a small app-agnostic
        label vocabulary (config-overridable via
        phase.in_app_rescan_labels), not any specific app's strings. Apps
        that already reflect MediaStore directly simply find no match and
        this is a no-op.

        Two-tier search: (1) the current (home) screen, for apps whose scan
        control sits on the landing page; (2) if that's empty and a static
        prior + navigate callable were supplied, drive to the first static
        node whose inbound label matches the vocabulary (e.g. SONG's "扫描
        音乐" entry) via the ordinary breadcrumb navigator, then repeat the
        on-screen search there."""
        labels = self.cfg.get("in_app_rescan_labels", _DEFAULT_RESCAN_LABELS)
        if not labels:
            return
        # Never let this control chase anything resembling the app's own
        # safety red lines (login/pay/authorize) — same denylist spirit as
        # the crawler's anomaly detector, kept local since this resolver has
        # no anomaly_cfg reference.
        deny = ("登录", "注册", "支付", "授权", "login", "sign in", "register",
                "pay", "payment", "authorize")
        hops = 0
        tapped_any = False
        settle = float(self.cfg.get("scan_settle_seconds", 3.0))
        navigated = False
        while hops < _MAX_RESCAN_HOPS:
            try:
                xml = self.adb.dump_xml()
            except Exception:
                break
            if not xml:
                break
            target = self._find_rescan_control(xml, labels, deny)
            if not target and not navigated and self._navigate is not None:
                bc = self._find_rescan_node_breadcrumb(labels, deny)
                navigated = True  # only try this once per resolve
                if bc:
                    self.log(f"  [resolver] in-app rescan: no control on "
                             f"home, navigating to {bc!r}")
                    try:
                        if self._navigate(bc):
                            xml = self.adb.dump_xml()
                            target = self._find_rescan_control(xml, labels, deny)
                    except Exception as exc:
                        self.log(f"  [resolver] rescan navigate failed: {exc}")
            if not target:
                break
            cx, cy = target["center"]
            self.log(f"  [resolver] in-app rescan: tapping "
                     f"{target.get('text') or target.get('content-desc')!r}")
            try:
                self.adb.tap(cx, cy)
            except Exception as exc:
                self.log(f"  [resolver] rescan tap failed: {exc}")
                break
            tapped_any = True
            hops += 1
            time.sleep(settle)
            try:
                self.adb.wait_idle()
            except Exception:
                pass
        if tapped_any:
            content_uri = self.cfg.get("content_uri")
            if content_uri:
                indexed = self._verify_content_indexed(content_uri, max_wait=10.0)
                self.log(f"  [resolver] in-app rescan: {hops} tap(s), "
                         f"{indexed} row(s) indexed after")
            else:
                self.log(f"  [resolver] in-app rescan: {hops} tap(s) "
                         f"(no phase.content_uri configured — skipping "
                         f"index verification)")
        else:
            self.log("  [resolver] no in-app rescan control found "
                     "— relying on MediaStore scan alone")

    def _check_network(self) -> None:
        try:
            out = self.adb.shell("dumpsys", "connectivity", timeout=10) or ""
            if "NetworkAgentInfo" not in out and "Active default network" not in out:
                self.log("  [resolver] network: no active network detected (advisory)")
        except Exception:
            pass

    # ------------------------------------------------------------------ #
    # HUMAN resolver — one escalation for the whole phase (never auto-login)
    # ------------------------------------------------------------------ #
    def _human_setup(self, phase: dict) -> bool:
        axes = sorted(set(phase.get("axes", [])))
        node_ids = [n.get("id") for n in phase.get("nodes", [])][:20]
        if not self.cfg.get("allow_human_phase", True):
            self.log(f"  [resolver] human phase disabled (allow_human_phase=false) "
                     f"— {axes} bypassed, nodes recorded")
            return False
        if not self._escalate:
            self.log(f"  [resolver] HUMAN phase {phase.get('name')} needs {axes} "
                     f"but no escalation channel — bypassing (recorded)")
            return False
        payload = {
            "reason": "human_setup",
            "axes": axes,
            "focus": f"phase {phase.get('name')}",
            "message": (
                "One-time manual setup required before crawling these nodes. "
                "The crawler will NOT do this itself (login/pay/authorize are "
                "never automated). Please complete on the device now, then "
                "respond. Required state: " + ", ".join(axes)
            ),
            "affected_nodes": node_ids,
            "instructions": self._human_instructions(axes),
            "respond_with": {"action": "done | skip"},
        }
        decision = self._escalate(payload)
        action = (decision or {}).get("action", "skip")
        if action == "done":
            self.log(f"  [resolver] human confirmed setup for {axes}")
            return True
        self.log(f"  [resolver] human skipped {axes} — nodes recorded, not entered")
        return False

    @staticmethod
    def _human_instructions(axes: list[str]) -> str:
        tips = {
            "login": "Log in / register in the app manually.",
            "server-config": "Open settings and point the app at your server "
                             "(base URL / host).",
            "system-role": "Grant the app its default-app role in system "
                           "settings (e.g. default SMS / assistant).",
        }
        return " ".join(tips.get(a, f"Satisfy: {a}") for a in axes)
