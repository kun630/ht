#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
UTG graph layer for android-utg-crawler.

Wraps a networkx.MultiDiGraph as the single source of truth for the
UI Transition Graph (UTG):

  * nodes  = pages (signature, activity, screenshot, view_tree, depth, ...)
  * edges  = actions (tap / long-press / scroll / back), one MultiDiGraph
             edge per action; multiple entries between the same page pair
             are preserved via distinct edge keys.
  * blocked edges point to sentinel nodes (__external__, __sensitive__, ...)
    so dangerous / skipped entries are recorded without being explored.

Persistence uses node-link JSON (round-trippable). The signature -> node_id
index is derived from the graph, never stored separately, so it cannot drift.

Replay breadcrumbs are computed on demand with shortest_path: walking the edge
'text' labels from the root to a target page yields a natural-language path
that is fed to AutoGLM as its navigation prompt.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Iterable, Optional

import re

import networkx as nx
from networkx.readwrite import json_graph


SENTINELS = {"__external__", "__sensitive__", "__permission__", "__unknown__"}

_CODE_NAME_TAIL = re.compile(r"(Dialog|Screen|Activity|Sheet|Menu|Fragment|MP)$")


def _is_code_label(s: str) -> bool:
    """True when a label is a code-level symbol (class/composable/route name)
    rather than a real on-screen string — CJK-free AND matching a code-name
    shape (Xxx suffix, ALL_CAPS, snake_case, or CamelCase). Mirrors the
    static side's _is_code_name so a widget-sentinel label ("MiniPlayer",
    "Mini Player") is recognised as replaceable by real runtime text. Generic
    string-shape test, no app-specific vocabulary."""
    if not s:
        return True
    if any("一" <= c <= "鿿" for c in s):
        return False  # contains CJK -> a real label, keep it
    core = s.replace(" ", "")
    if _CODE_NAME_TAIL.search(core):
        return True
    if core.isupper() or "_" in s:
        return True
    if re.match(r"^[A-Za-z][A-Za-z0-9]*$", core) and any(c.isupper() for c in core[1:]):
        return True
    return False

# Static UTG (android-utg-static) serializes edges under "links"; older crawler
# state files used "edges". Detect on read, always write "links" so the export
# copy is byte-compatible with the static format and the HTML renderer.
def _edges_key(data: dict) -> str:
    return "links" if "links" in data else "edges"


class UTG:
    def __init__(self, graph: Optional[nx.MultiDiGraph] = None):
        self.g: nx.MultiDiGraph = graph if graph is not None else nx.MultiDiGraph()
        self._page_counter = self._max_page_index()

    # ------------------------------------------------------------------ #
    # Construction helpers
    # ------------------------------------------------------------------ #
    def _max_page_index(self) -> int:
        mx = 0
        for n in self.g.nodes:
            if isinstance(n, str) and n.startswith("p") and n[1:].isdigit():
                mx = max(mx, int(n[1:]))
        return mx

    def next_page_id(self) -> str:
        self._page_counter += 1
        return f"p{self._page_counter:04d}"

    def has_signature(self, signature: str) -> Optional[str]:
        """Return existing node_id for a page signature, or None."""
        for node_id, data in self.g.nodes(data=True):
            if data.get("signature") == signature:
                return node_id
        return None

    def add_page(self, node_id: str, signature: str, **attrs) -> str:
        self.g.add_node(node_id, signature=signature, kind="page", **attrs)
        return node_id

    def node_attrs(self, node_id: str) -> dict:
        """Writable attribute dict for `node_id`, creating the node if absent.

        `g.nodes` is a read-only NodeView: it answers `.get()` but has no
        `setdefault`, so `g.nodes.setdefault(nid, {})` raises AttributeError —
        and it raises at the exact moments a node may legitimately be missing
        (stamping `enumerable:false` on a hybrid page, `explore_truncated` after
        a lost position), killing the run instead of recording the fact. Going
        through `add_node` keeps the node in the graph and returns the real
        attribute dict, so callers can `.update(...)` or assign a key.
        """
        if node_id not in self.g:
            self.g.add_node(node_id)
        return self.g.nodes[node_id]

    def ensure_sentinel(self, name: str) -> str:
        if name not in self.g:
            self.g.add_node(name, kind="sentinel", signature=name)
        return name

    def add_edge(
        self,
        src: str,
        dst: str,
        action: str,
        text: str = "",
        *,
        resource_id: str = "",
        bounds: str = "",
        center: Optional[tuple] = None,
        scroll_index: int = 0,
        cost: float = 1.0,
        **extra,
    ) -> str:
        """Add a transition edge. Returns the edge key used."""
        key = f"{action}:{text or resource_id or bounds or 'unlabeled'}"
        self.g.add_edge(
            src,
            dst,
            key=key,
            action=action,
            text=text,
            resource_id=resource_id,
            bounds=bounds,
            center=list(center) if center else None,
            scroll_index=int(scroll_index),
            cost=float(cost),
            **extra,
        )
        return key

    def add_blocked(self, src: str, reason: str, text: str = "", **extra) -> str:
        """Record a skipped/dangerous entry pointing at a sentinel node."""
        sentinel = {
            "external": "__external__",
            "sensitive": "__sensitive__",
            "permission": "__permission__",
        }.get(reason, "__unknown__")
        self.ensure_sentinel(sentinel)
        return self.add_edge(
            src, sentinel, action="tap", text=text,
            blocked=reason, cost=999.0, **extra,
        )

    # ------------------------------------------------------------------ #
    # Queries
    # ------------------------------------------------------------------ #
    def page_nodes(self) -> list[str]:
        return [n for n, d in self.g.nodes(data=True) if d.get("kind") == "page"]

    def breadcrumb_to(self, target: str, root: Optional[str] = None) -> list[dict]:
        """
        Shortest action sequence from root to target, as a list of step dicts.
        Blocked edges (cost 999) are effectively avoided by dijkstra weight.
        Returns [] if target is the root or unreachable.
        """
        if root is None:
            root = self.root_id()
        if root is None or target == root:
            return []
        try:
            path = nx.dijkstra_path(self.g, root, target, weight="cost")
        except (nx.NetworkXNoPath, nx.NodeNotFound):
            return []
        steps: list[dict] = []
        for u, v in zip(path, path[1:]):
            # pick the cheapest non-blocked parallel edge
            best = min(
                self.g[u][v].items(),
                key=lambda kv: kv[1].get("cost", 1.0),
            )[1]
            steps.append({
                "action": best.get("action", "tap"),
                "text": best.get("text", ""),
                "resource_id": best.get("resource_id", ""),
                "center": best.get("center"),
                "scroll_index": best.get("scroll_index", 0),
            })
        return steps

    def breadcrumb_text(self, target: str, root: Optional[str] = None) -> str:
        """Natural-language path for AutoGLM, e.g. '我的 > 设置 > 关于'."""
        steps = self.breadcrumb_to(target, root)
        labels = [s["text"] for s in steps if s.get("text")]
        return " > ".join(labels)

    def root_id(self) -> Optional[str]:
        """Root = the page node with depth 0 (first captured)."""
        for n, d in self.g.nodes(data=True):
            if d.get("kind") == "page" and int(d.get("depth", -1)) == 0:
                return n
        pages = self.page_nodes()
        return pages[0] if pages else None

    def stats(self) -> dict:
        pages = self.page_nodes()
        blocked = [
            (u, d.get("blocked"))
            for u, v, d in self.g.edges(data=True)
            if d.get("blocked")
        ]
        return {
            "pages": len(pages),
            "edges": self.g.number_of_edges(),
            "blocked": len(blocked),
            "max_depth": max((int(self.g.nodes[n].get("depth", 0)) for n in pages), default=0),
        }

    # ------------------------------------------------------------------ #
    # Persistence
    # ------------------------------------------------------------------ #
    def save(self, path: str | Path) -> None:
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        data = json_graph.node_link_data(self.g, edges="links")
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, path)

    @classmethod
    def load(cls, path: str | Path) -> "UTG":
        path = Path(path)
        if not path.exists():
            return cls()
        data = json.loads(path.read_text(encoding="utf-8"))
        g = json_graph.node_link_graph(
            data, directed=True, multigraph=True, edges=_edges_key(data),
        )
        return cls(g)

    # ------------------------------------------------------------------ #
    # In-memory serialization (for embedding in a single atomic state file)
    # ------------------------------------------------------------------ #
    def to_data(self) -> dict:
        """Return node-link dict (not written to disk)."""
        return json_graph.node_link_data(self.g, edges="links")

    @classmethod
    def from_data(cls, data: Optional[dict]) -> "UTG":
        if not data:
            return cls()
        g = json_graph.node_link_graph(
            data, directed=True, multigraph=True, edges=_edges_key(data),
        )
        return cls(g)

    # ================================================================== #
    # Guided (static-prior-driven) reconciliation mode
    #
    # Here node ids are STATIC symbols (e.g. "ABOUT", "compose-route:SONG")
    # rather than "p0001". We drive to each static node, attach the captured
    # screenshot / view tree / runtime signature onto it, and flip edge
    # statuses (static-only -> confirmed) or add dynamic-only edges/nodes.
    # ================================================================== #
    def init_reconcile_fields(self) -> None:
        """Ensure every prior node/edge carries the fields the crawl updates.
        Idempotent — safe to call on a fresh prior or a resumed state."""
        self._dyn_counter = self._max_dyn_index()
        for _n, d in self.g.nodes(data=True):
            d.setdefault("status", "static-only")
            d.setdefault("reached", False)
            d.setdefault("verify", "")   # how arrival was confirmed:
            #   focus-class / keyword (high-confidence) | structural (left home
            #   but page identity UNCONFIRMED, review) | "" (not reached)
            d.setdefault("phase", "")        # crawl phase this node belongs to
            d.setdefault("env_state", "")    # bypass reason: env-locked/orphan/
            #                                  paywall/human-skipped ("" = n/a)
            d.setdefault("screenshot", "")
            d.setdefault("view_tree", "")
            d.setdefault("view_signature", "")
            d.setdefault("landed_focus", "")
        for _u, _v, d in self.g.edges(data=True):
            d.setdefault("status", "static-only")

    def bridge_signature(self, signature: str) -> Optional[str]:
        """Return the static node id that has CLAIMED this runtime signature,
        i.e. a node recorded as reached on this page. None == unclaimed.

        Only a REACHED node claims a page. attach_capture stores
        `view_signature` on failures too (the rejection mode and the attempt
        folder are the useful record of a miss), so an unfiltered scan lets a
        FAILED attempt squat on a signature and reject the next node via
        _strict_verify's duplicate-signature branch — "you landed where node X
        already is" when X was never there either. Measured on the SuvineMusicX
        08007 run: mode:MULTI_CHOICE@SONG, compose-route:FOLDER_PATH and
        overlay:SoundEffectDialog were each rejected against a signature whose
        only other holders were themselves unreached, and their captures show the
        correct page (多选 mode's own '已选中 0 项' toolbar). Reached-only keeps
        the real dedup — two nodes cannot both own one page — while a failed
        attempt no longer poisons its siblings."""
        if not signature:
            return None
        for nid, d in self.g.nodes(data=True):
            if d.get("view_signature") == signature and d.get("reached"):
                return nid
        return None

    def attach_capture(self, node_id: str, *, signature: str, focus: str,
                       screenshot: str, view_tree: str, reached: bool,
                       verify: str = "", data_state: str = "") -> None:
        """Pair a captured page (screenshot + view tree + runtime signature)
        onto a static node. `verify` records how arrival was confirmed
        (focus-class / keyword / structural). `data_state` (empty/populated),
        when supplied, records the structural data-state of the captured screen
        so a later `#populated` variant can tell whether a base route's stored
        capture already reflects the populated state (B1).

        `verify` stays empty on a FAILURE — a rejection mode is not a
        confirmation and must never read as one. But the mode is still the most
        useful thing known about a failed node (`structural`/`hint-only` = left
        home, identity unproven; `invariant-mismatch`/`duplicate-signature` =
        hard reject; `off-package` = left the app), so it is recorded separately
        as `verify_fail`. Without it a failed node carries no machine-readable
        reason at all, and the report's candidate/mismatch buckets — which key
        off `verify` — read 0 even when every failure kept an attempt capture."""
        if node_id not in self.g:
            return
        d = self.g.nodes[node_id]
        d["view_signature"] = signature
        d["landed_focus"] = focus
        d["screenshot"] = screenshot
        d["view_tree"] = view_tree
        d["reached"] = bool(reached)
        d["verify"] = verify if reached else ""
        d["verify_fail"] = "" if reached else verify
        d["status"] = "confirmed" if reached else d.get("status", "static-only")
        if data_state:
            d["data_state"] = data_state

    def mark_unreachable(self, node_id: str) -> None:
        if node_id in self.g:
            self.g.nodes[node_id]["status"] = "unreachable"
            self.g.nodes[node_id]["reached"] = False

    def confirm_edge(self, src: str, dst: str, observed_label: str = "") -> bool:
        """Flip an existing static edge src->dst to 'confirmed'. Returns True
        if such a static edge existed."""
        if not self.g.has_edge(src, dst):
            return False
        obs = (observed_label or "").strip()
        obs_is_real = bool(obs) and not _is_code_label(obs)
        for _k, d in self.g[src][dst].items():
            d["status"] = "confirmed"
            args = d.setdefault("args", {})
            cur = args.get("label")
            # Backfill the on-screen label from what the device actually
            # showed when this edge was traversed, in two cases:
            #   1. no static label at all, or
            #   2. the static label was a widget/code-name placeholder
            #      (args.label_key == "widget:", or the label itself has a
            #      code-name shape) — replace it with the real runtime text.
            # Never overwrite a genuine static on-screen label with runtime
            # text (the static CJK label is already correct and stable).
            if obs_is_real:
                placeholder = (args.get("label_key") == "widget:"
                               or cur is None or _is_code_label(str(cur)))
                if placeholder:
                    args["label"] = obs
                    if args.get("label_key") == "widget:":
                        # mark it resolved so downstream no longer treats it
                        # as a code-symbol placeholder
                        args["label_key"] = ""
                        args["label_source"] = "runtime-backfill"
        return True

    def add_dynamic_edge(self, src: str, dst: str, *, action: str = "tap",
                         label: str = "", **extra) -> str:
        """Record a transition the static analysis missed (status dynamic-only).

        Every attribute below is a DEFAULT that `extra` may override. Spelling
        them as literal kwargs to `add_edge` instead raised
        `TypeError: add_edge() got multiple values for keyword argument
        'status'` the moment a caller needed a different one — and the caller
        that needs it is `_bounded_explore` recording a tap that led into a
        sensitive flow (`status="blocked"`, target `__sensitive__`). That edge
        is blocked, not dynamic-only, so the override is the correct intent and
        the signature simply could not express it. Same failure shape as
        `node_attrs`: the crash landed on the path whose whole job is to record
        a refusal honestly, so a login-walled app lost the edge AND the run.
        """
        key = f"dyn:{action}:{label or 'unlabeled'}"
        attrs = {
            "mechanism": f"dynamic-{action}",
            "trigger": "",
            "guard": None,
            "args": {"label": label},
            "provenance": "dynamic",
            "status": "dynamic-only",
            "confidence": 1.0,
        }
        attrs.update(extra)
        self.g.add_edge(src, dst, key=key, **attrs)
        return key

    def _max_dyn_index(self) -> int:
        """Highest dyn:NNN index PRESENT IN THE GRAPH.

        The counter must be derived from the graph, never carried on the
        instance: `from_data()` builds a fresh UTG on every resume and the
        persisted state has no counter field, so an instance-local counter
        restarts at 0 each run. `g.add_node("dyn:001", ...)` does not raise on
        collision — networkx OVERWRITES the existing node's attributes — so a
        resumed run silently rebound an earlier page's node (label, signature,
        screenshot) to a different page while its in-edges kept pointing at it.
        A wrong page bound to a node that reads as success is exactly what the
        strict verify exists to prevent."""
        best = 0
        for nid in self.g.nodes:
            m = re.fullmatch(r"dyn:(\d+)", str(nid))
            if m:
                best = max(best, int(m.group(1)))
        return best

    def add_dynamic_node(self, signature: str, *, title: str, focus: str,
                         screenshot: str, view_tree: str) -> str:
        """Create a node for a runtime page with no static counterpart."""
        self._dyn_counter = max(getattr(self, "_dyn_counter", 0),
                                self._max_dyn_index()) + 1
        node_id = f"dyn:{self._dyn_counter:03d}"
        self.g.add_node(
            node_id, kind="dynamic", label=title or node_id,
            provenance="dynamic", status="dynamic-only", reached=True,
            view_signature=signature, landed_focus=focus,
            screenshot=screenshot, view_tree=view_tree,
            declared_at=None, launch_hint=None,
        )
        return node_id

    def reconcile_stats(self) -> dict:
        nodes = list(self.g.nodes(data=True))
        edges = list(self.g.edges(data=True))
        def count(items, field, val):
            return sum(1 for *_r, d in items if d.get(field) == val)
        # `reached` counts ONLY confirmed identity (focus-class/keyword/invariant).
        # structural / invariant-mismatch / duplicate landings are NOT reached
        # (they are candidates or rejections) — see crawl_engine._strict_verify.
        _CONFIRMED = ("focus-class", "keyword", "invariant")
        reached = sum(1 for _n, d in nodes if d.get("reached"))
        reached_hi = sum(1 for _n, d in nodes if d.get("reached")
                         and d.get("verify") in _CONFIRMED)

        def fail_mode(d: dict) -> str:
            """Rejection mode of a FAILED node. `attach_capture` clears `verify`
            on failure (a rejection is not a confirmation) and records the mode
            in `verify_fail`, so every bucket below must read that field — they
            used to read `verify` and therefore counted 0 even on a run where
            every failure kept an attempt capture. `verify` is still consulted
            as a fallback so state files written before `verify_fail` existed
            keep reporting whatever they did record."""
            return d.get("verify_fail") or d.get("verify") or ""
        # Candidate captures: we left home / saw a page but could NOT confirm it
        # is this node. Kept for human review, never counted as reached.
        # `hint-only` belongs here too: its sole signal was inbound trigger text,
        # which renders on the page we came FROM, so identity is just as
        # unproven as with `structural`.
        candidate = sum(1 for _n, d in nodes if not d.get("reached")
                        and fail_mode(d) in ("structural", "hint-only"))
        invariant_mismatch = sum(1 for _n, d in nodes if not d.get("reached")
                                 and fail_mode(d) == "invariant-mismatch")
        reached_structural = candidate  # back-compat alias (now not-reached)
        reached_kw_independent = sum(
            1 for _n, d in nodes if d.get("reached")
            and d.get("verify") == "keyword"
            and d.get("verify_source") == "label_key")
        dup_sig = sum(1 for _n, d in nodes
                      if fail_mode(d) == "duplicate-signature"
                      or d.get("verify") == "duplicate-signature")
        # Reaches whose ONLY evidence is an agent's review of a stored attempt
        # capture (attempt_triage). Deliberately NOT in _CONFIRMED: no device
        # signal proved identity, a model read the screenshot/view-tree. Counted
        # as reached (the page WAS captured) but reported on its own line so it
        # can never be mistaken for a device-verified arrival.
        agent_review = sum(1 for _n, d in nodes if d.get("reached")
                           and d.get("verify") == "agent-review")
        # Residual signature COLLISIONS among nodes counted as reached: one
        # physical screen claimed by two or more nodes, which means at least one
        # of them is paired with a capture of a different page. That inflates the
        # reach count and is worse than an honest miss, because it reads as
        # success. Reconciliation folds the cases it can prove; anything left
        # here needs human review, so it belongs in the summary rather than only
        # in the report tail where it was easy to miss.
        sig_owners: dict = {}
        for n, d in nodes:
            if not d.get("reached"):
                continue
            sig = d.get("view_signature") or ""
            if sig:
                sig_owners.setdefault(sig, []).append(n)
        node_attrs = {n: d for n, d in nodes}

        def _expected_share(owners: list) -> bool:
            """True when this group shares a signature BY CONSTRUCTION, so it is
            not a defect. A data-state variant renders the very same screen as
            the route it varies (a list's `#populated` state IS that route's
            screen once content exists), so a base + its own variant legitimately
            hash alike. Structural test via the `variant_of` back-pointer the
            static side stamps — no id-string parsing, no app vocabulary."""
            bases = set()
            for n in owners:
                d = node_attrs.get(n) or {}
                bases.add(d.get("variant_of") or n)
            return len(bases) == 1
        sig_collisions = sum(1 for owners in sig_owners.values()
                             if len(owners) > 1 and not _expected_share(owners))
        # per-phase coverage (static nodes only) and env-locked / bypass tally
        by_phase: dict = {}
        by_env: dict = {}
        for _n, d in nodes:
            if d.get("kind") == "dynamic":
                continue
            ph = d.get("phase") or "unphased"
            slot = by_phase.setdefault(ph, {"total": 0, "reached": 0})
            slot["total"] += 1
            if d.get("reached"):
                slot["reached"] += 1
            env = d.get("env_state")
            if env:
                by_env[env] = by_env.get(env, 0) + 1
        # Failure modes of every not-reached node. This is the routing key for
        # attempt_triage: `structural`/`hint-only` are the most likely false
        # negatives (a page WAS captured, identity just unproven), while
        # `off-package` left the app and is never worth re-reviewing.
        by_fail: dict = {}
        for _n, d in nodes:
            if d.get("reached"):
                continue
            fm = fail_mode(d)
            if fm:
                by_fail[fm] = by_fail.get(fm, 0) + 1
        return {
            "nodes": len(nodes),
            "reached": reached,
            "reached_high_conf": reached_hi,
            "reached_structural": reached_structural,
            "candidate_captures": candidate,
            "invariant_mismatch": invariant_mismatch,
            "reached_kw_independent": reached_kw_independent,
            "agent_review": agent_review,
            "duplicate_signature": dup_sig,
            "signature_collisions": sig_collisions,
            "by_fail_mode": by_fail,
            "by_phase": by_phase,
            "by_env_state": by_env,
            "unreachable": count(nodes, "status", "unreachable"),
            "dynamic_nodes": sum(1 for _n, d in nodes if d.get("kind") == "dynamic"),
            "edges": len(edges),
            "confirmed_edges": count(edges, "status", "confirmed"),
            "static_only_edges": count(edges, "status", "static-only"),
            "dynamic_only_edges": count(edges, "status", "dynamic-only"),
            "blocked_edges": count(edges, "status", "blocked"),
        }
