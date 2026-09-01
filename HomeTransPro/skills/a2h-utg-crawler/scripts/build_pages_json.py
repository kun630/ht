#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_pages_json.py — emit `pages.json`: captured pages in UTG topological
order, each with the click path the crawler used to reach it.

    {"pages": [{"page_dir": "<ws>/route_HOME",     "ui_sequence": "根页面"},
               {"page_dir": "<ws>/route_SETTINGS", "ui_sequence": "根页面 → 菜单 → 设置"}]}

Downstream page generation walks it in order, so a parent page always exists by
the time its children come up. Read-only w.r.t. the crawl; idempotent.

`ui_sequence` is read back from each page's meta.json `breadcrumb` — the string
the crawler handed to AutoGLM — so it states a route demonstrated on a device
rather than a re-derived one. A `dyn:NNN` page from bounded exploration has no
such record and falls back to a labelled graph path.
"""

from __future__ import annotations

import argparse
import heapq
import json
import sys
from collections import deque
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

if sys.platform == "win32":
    for _s in (sys.stdout, sys.stderr):
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")

from utg_graph import UTG

_NON_PAGE_KINDS = {"sentinel", "host-activity"}   # containers / blocked sinks
_DEAD_STATUS = {"unreachable", "blocked"}
_CONTAINS = {"compose-navigate", "fragment-embed", "nav-graph-start",
             "nav-component-action", "fragment-transaction"}
ROOT_LABEL = "根页面"
ARROW = " → "


def _load(ws: Path):
    """crawl_state.json first — it is authoritative and attempt_triage rewrites
    it; utg.json is only an export copy (same precedence as build_utg_report)."""
    if (ws / "crawl_state.json").exists():
        data = json.loads((ws / "crawl_state.json").read_text(encoding="utf-8"))
        return UTG.from_data(data.get("graph")).g
    if (ws / "utg.json").exists():
        return UTG.load(ws / "utg.json").g
    raise SystemExit(f"[ERR] no crawl_state.json / utg.json in {ws}")


def _dir_of(d: dict) -> str:
    shot = (d.get("screenshot") or "").replace("\\", "/")
    return shot.rsplit("/", 1)[0] if "/" in shot else (d.get("slug") or "")


def _walkable(g, u, v) -> bool:
    if g.nodes.get(v, {}).get("kind") == "sentinel":
        return False
    return any(not e.get("blocked") and e.get("status") not in _DEAD_STATUS
               for e in g[u][v].values())


def _label(g, u, v) -> str:
    for e in g[u][v].values():
        lab = (e.get("args") or {}).get("label") or e.get("text")
        if lab:
            return str(lab)
    d = g.nodes.get(v, {})
    titles = (d.get("expected") or {}).get("title_any") or []
    return (titles[0] if titles else "") or d.get("label") or str(v)


def _root_node(g):
    """Mirrors static_prior._detect_root; re-implemented because StaticPrior's
    constructor expects the STATIC graph and does unrelated work."""
    for n, d in g.nodes(data=True):
        if d.get("entry") or d.get("host_activity"):
            return n
    for n, d in g.nodes(data=True):
        if (d.get("launch_hint") or {}) and isinstance(d.get("launch_hint"), dict) \
                and d["launch_hint"].get("is_launcher"):
            return n
    for n in g.nodes:
        if str(n).split(":")[-1].rsplit(".", 1)[-1] == "MainActivity":
            return n
    cands = [(n, g.out_degree(n)) for n, d in g.nodes(data=True)
             if d.get("kind") not in _NON_PAGE_KINDS]
    return max(cands, key=lambda kv: kv[1])[0] if cands else None


def _reps(g, ws: Path) -> dict:
    """node -> the node owning its capture folder, for every node captured on
    disk. Embedded regions and #populated variants share a host's folder; each
    folder must yield ONE page or a generator builds that screen twice. Owner =
    the node whose slug names the folder, else lowest id (deterministic)."""
    by_dir: dict = {}
    for n, d in g.nodes(data=True):
        if d.get("kind") in _NON_PAGE_KINDS or not d.get("reached"):
            continue
        cd = _dir_of(d)
        if cd and (ws / cd).is_dir():
            by_dir.setdefault(cd, []).append(n)
    reps = {}
    for cd, nodes in by_dir.items():
        owner = next((n for n in sorted(nodes) if g.nodes[n].get("slug") == cd),
                     sorted(nodes)[0])
        reps.update({n: owner for n in nodes})
    return reps


def _root_page(g, reps: dict, rn):
    """(root_page, edge_owner). A launcher `host-activity` is a container, not a
    page — a single-Activity Compose app's home screen is a route inside it — so
    descend one containment hop. `edge_owner` then attributes the CONTAINER's
    out-edges to that route: the home controls hang off the Activity node while
    the walk below only goes forward, and without it the main menu (plus every
    page behind it) stops being a child of home.

    NOT done when the root is merely unreached: on three workspaces that root was
    a route the crawl never captured, whose nearest captured neighbours were real
    sub-pages — promoting one would assert the app opens on a settings page."""
    if rn is None:
        return None, {}
    if rn in reps:
        return reps[rn], {}
    if g.nodes.get(rn, {}).get("kind") not in _NON_PAGE_KINDS:
        return None, {}
    c = [(-g.out_degree(v), str(v), reps[v]) for _u, v, e in g.out_edges(rn, data=True)
         if e.get("mechanism") in _CONTAINS and v in reps]
    return (min(c)[2], {rn: min(c)[2]}) if c else (None, {})


def _page_graph(g, reps: dict, edge_owner: dict) -> dict:
    """page -> pages reachable without passing through another page. Uncaptured
    nodes are walked THROUGH, so an unlabelled containment hop still yields the
    real page edge. Edge insertion order (the extractors' source order) is kept."""
    owner = {**reps, **edge_owner}
    out: dict = {p: [] for p in set(reps.values())}
    for p in out:
        stack = deque(n for n in owner if owner[n] == p)
        walked, seen = set(stack), set()
        while stack:
            u = stack.popleft()
            for v in g.successors(u):
                if not _walkable(g, u, v):
                    continue
                own = owner.get(v)
                if own is None:
                    if v not in walked:
                        walked.add(v)
                        stack.append(v)
                elif own != p and own not in seen:
                    seen.add(own)
                    out[p].append(own)
    return out


def _dist(g, rn) -> dict:
    if not rn or rn not in g:
        return {}
    dist, q = {rn: 0}, deque([rn])
    while q:
        u = q.popleft()
        for v in g.successors(u):
            if v not in dist and _walkable(g, u, v):
                dist[v] = dist[u] + 1
                q.append(v)
    return dist


def _order(pg: dict, root, dist: dict) -> list:
    """BFS-layered topological order. A UTG is cyclic (every dialog has a way
    back), so only depth-increasing edges count as dependencies and a back edge
    is dropped rather than making the order unsatisfiable.

    Seeding has three fallbacks, each a real workspace that came out wrong
    without it — do NOT simplify to "start at the root":
      1. the root page;
      2. every page with no inbound PAGE edge — a page whose only way in crosses
         an uncaptured page has a parent in the graph but none among the pages,
         and its whole subtree hangs off it, so it must seed rather than be
         appended at the end;
      3. the best remaining page, repeatedly — for a fully cyclic page graph.
         Measured: no root page AND all 39 pages had an inbound edge, so seeding
         produced nothing and all 39 fell to a sorted tail-append."""
    indeg = {p: 0 for p in pg}
    for u, vs in pg.items():
        for v in vs:
            if v != u:
                indeg[v] += 1

    depth, order, q = {}, [], deque()
    for s in ([root] if root in pg else []) + \
             sorted(p for p in pg if indeg[p] == 0 and p != root):
        if s not in depth:
            depth[s] = 0
            q.append(s)
    while True:
        while q:
            u = q.popleft()
            order.append(u)
            for v in pg[u]:
                if v not in depth:
                    depth[v] = depth[u] + 1
                    q.append(v)
        rest = [p for p in pg if p not in depth]
        if not rest:
            break
        s = min(rest, key=lambda p: (indeg[p], dist.get(p, 1 << 30), p))
        depth[s] = 0
        q.append(s)

    rank = {p: i for i, p in enumerate(order)}
    fwd = {p: [v for v in pg[p] if depth[v] > depth[p]] for p in order}
    ind = {p: 0 for p in order}
    for u in order:
        for v in fwd[u]:
            ind[v] += 1
    heap = [(depth[p], rank[p], p) for p in order if ind[p] == 0]
    heapq.heapify(heap)
    out = []
    while heap:
        _d, _r, u = heapq.heappop(heap)
        out.append(u)
        for v in fwd[u]:
            ind[v] -= 1
            if not ind[v]:
                heapq.heappush(heap, (depth[v], rank[v], v))
    return out + sorted(p for p in pg if p not in set(out))   # never drop a page


def _suspect_of(ws: Path, cap: str) -> str:
    """The capture's own `suspect_reason`, or "" when it is consistent.

    Written by the crawler when a capture's foreground activity contradicts the
    node it is filed under. Read here rather than re-derived, so pages.json and
    the capture folder can never disagree about it.
    """
    mp = ws / cap / "meta.json"
    if not mp.exists():
        return ""
    try:
        meta = json.loads(mp.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return ""
    if not meta.get("suspect"):
        return ""
    return str(meta.get("suspect_reason") or "unspecified")


def _hops_meta(ws: Path, cap: str):
    """The crawler's own click path, from meta.json. None (not []) when nothing
    was recorded, so the caller can tell "no record" from "root, zero hops"."""
    mp = ws / cap / "meta.json"
    if not mp.exists():
        return None
    try:
        meta = json.loads(mp.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    for k in ("breadcrumb", "click_path_text"):
        if k in meta:
            return [t.strip() for t in str(meta[k] or "").split(">") if t.strip()]
    return None


def _hops_graph(g, reps: dict, rn, page) -> list:
    """Fallback: shortest route rn→page over the FULL graph, labelled per hop.
    Full graph, not the page graph — the way in may cross an uncaptured page, and
    that hop is still a real tap. Alias hops (one capture, e.g. containment) are
    skipped since they are not taps."""
    if not rn or rn not in g:
        return []
    targets = {n for n, r in reps.items() if r == page}
    if rn in targets:
        return []
    prev, q, hit = {rn: None}, deque([rn]), None
    while q and hit is None:
        u = q.popleft()
        for v in g.successors(u):
            if v in prev or not _walkable(g, u, v):
                continue
            prev[v] = u
            if v in targets:
                hit = v
                break
            q.append(v)
    if hit is None:
        return []
    chain, cur = [], hit
    while prev[cur] is not None:
        chain.append((prev[cur], cur))
        cur = prev[cur]
    return [_label(g, u, v) for u, v in reversed(chain)
            if reps.get(u) is None or reps.get(u) != reps.get(v)]


def build(ws: Path, root_label: str = ROOT_LABEL) -> dict:
    g = _load(ws)
    reps = _reps(g, ws)
    if not reps:
        raise SystemExit(f"[ERR] no captured pages under {ws}")
    rn = _root_node(g)
    root, edge_owner = _root_page(g, reps, rn)
    pg = _page_graph(g, reps, edge_owner)
    stats = {"meta": 0, "graph": 0, "suspect": 0}
    pages = []
    for p in _order(pg, root, _dist(g, rn)):
        cap = _dir_of(g.nodes[p])
        # A capture the crawl itself flagged as contradicting its claimed target
        # is carried through MARKED, never silently. Dropping it would hide that
        # the page was attempted; listing it unmarked is how a folder named after
        # one page but showing another gets consumed downstream as if it were
        # resolved.
        suspect = _suspect_of(ws, cap)
        if suspect:
            stats["suspect"] += 1
        hops = _hops_meta(ws, cap)
        if hops is None:
            hops, stats["graph"] = _hops_graph(g, reps, rn, p), stats["graph"] + 1
        else:
            stats["meta"] += 1
        entry = {"page_dir": (ws / cap).as_posix(),
                 "ui_sequence": ARROW.join([root_label] + hops),
                 "node_id": p}
        if suspect:
            entry["suspect"] = True
            entry["suspect_reason"] = suspect
        pages.append(entry)
    return {"pages": pages, "stats": stats, "root": root, "page_graph": pg}


def write(ws: Path, out: Path | None = None, root_label: str = ROOT_LABEL) -> bool:
    """Write pages.json. Best-effort: it is a derived file, so a crawl that
    reached real pages must not read as failed because this tripped."""
    try:
        res = build(Path(ws), root_label)
        pages = []
        for p in res["pages"]:
            entry = {"page_dir": p["page_dir"],
                     "ui_sequence": p["ui_sequence"]}
            if p.get("suspect"):
                entry["suspect"] = True
                entry["suspect_reason"] = p["suspect_reason"]
            pages.append(entry)
        dest = Path(out) if out else Path(ws) / "pages.json"
        dest.write_text(json.dumps({"pages": pages}, ensure_ascii=False, indent=2)
                        + "\n", encoding="utf-8")
        s = res["stats"]
        print(f"Pages: {dest}  ({len(pages)} pages, topological; "
              f"ui_sequence: meta={s['meta']} graph-fallback={s['graph']})")
        if s.get("suspect"):
            print(f"  [warn] {s['suspect']} capture(s) flagged `suspect`: the "
                  f"foreground contradicted the page they are filed under — "
                  f"treat their content as unverified")
        if not res["root"]:
            print("  [warn] home has no capture — ordering seeded from pages "
                  "with no captured parent")
        return True
    except SystemExit as e:
        print(f"[warn] pages.json skipped: {e}")
    except Exception as e:      # noqa: BLE001
        print(f"[warn] pages.json failed: {type(e).__name__}: {e}")
    return False


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--out", default=None)
    ap.add_argument("--root-label", default=ROOT_LABEL)
    a = ap.parse_args()
    return 0 if write(Path(a.workspace).resolve(), a.out, a.root_label) else 1


if __name__ == "__main__":
    raise SystemExit(main())
