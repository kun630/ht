#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained test for build_pages_json.py.  `python tests/test_pages_json_order.py`

Synthetic workspaces on purpose: every property here is about a graph SHAPE (a
back edge, an unlabelled containment hop, two nodes sharing one folder, a
container root), and a real crawl would pin that app's page names instead.
Exit 0 = pass.
"""

import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import build_pages_json as B  # noqa: E402

FAILED = []


def check(cond, msg):
    print(("  ok   " if cond else "  FAIL ") + msg)
    if not cond:
        FAILED.append(msg)


def _n(nid, slug, *, reached=True, kind="compose-route", **kw):
    d = {"id": nid, "kind": kind, "reached": reached, "slug": slug,
         "label": nid.split(":")[-1]}
    if slug:
        d["screenshot"] = f"{slug}/screenshot.png"
    d.update(kw)
    return d


def _e(u, v, label="", **kw):
    d = {"source": u, "target": v, "key": 0, "status": "confirmed",
         "args": {"label": label} if label else {}}
    d.update(kw)
    return d


def _ws(nodes, links, metas):
    """metas: {slug: breadcrumb or None}. None = no meta.json (dyn page)."""
    tmp = os.path.join(tempfile.mkdtemp(), "ws")
    os.makedirs(tmp)
    Path(tmp, "crawl_state.json").write_text(json.dumps(
        {"version": 1, "mode": "guided",
         "graph": {"directed": True, "multigraph": True, "graph": {},
                   "nodes": nodes, "links": links}}), encoding="utf-8")
    for slug, bc in metas.items():
        os.makedirs(os.path.join(tmp, slug), exist_ok=True)
        open(os.path.join(tmp, slug, "screenshot.png"), "wb").close()
        if bc is not None:
            Path(tmp, slug, "meta.json").write_text(
                json.dumps({"breadcrumb": bc}, ensure_ascii=False), encoding="utf-8")
    return Path(tmp)


def _run(ws):
    res = B.build(ws, "首页")
    ids = [p["node_id"] for p in res["pages"]]
    print(f"  order: {ids}")
    return res, ids, {p["node_id"]: p["ui_sequence"] for p in res["pages"]}


def t_core():
    """HOME→LIST→DETAIL→DIALOG (+back edge), LIST→EMBED (unlabelled, shares
    LIST's folder)→CHILD, a dyn page with no meta, and an unreached node."""
    res, ids, seq = _run(_ws(
        [_n("compose-route:HOME", "route_HOME", entry=True),
         _n("compose-route:LIST", "route_LIST"),
         _n("compose-route:DETAIL", "route_DETAIL"),
         _n("overlay:DIALOG", "overlay_DIALOG", kind="dialog"),
         _n("compose-route:EMBED", "route_EMBED", role="embedded",
            screenshot="route_LIST/screenshot.png"),
         _n("compose-route:CHILD", "route_CHILD"),
         _n("dyn:001", "dyn_001", kind="dynamic"),
         _n("compose-route:GHOST", "route_GHOST", reached=False),
         {"id": "__sensitive__", "kind": "sentinel"}],
        [_e("compose-route:HOME", "compose-route:LIST", "列表"),
         _e("compose-route:LIST", "compose-route:DETAIL", "详情"),
         _e("compose-route:DETAIL", "overlay:DIALOG", "更多"),
         _e("overlay:DIALOG", "compose-route:DETAIL", "返回"),      # back edge
         _e("compose-route:LIST", "compose-route:EMBED"),           # unlabelled
         _e("compose-route:EMBED", "compose-route:CHILD", "子页"),
         _e("compose-route:DETAIL", "dyn:001", "意外", status="dynamic-only"),
         _e("compose-route:HOME", "compose-route:GHOST", "x", status="unreachable"),
         _e("compose-route:HOME", "__sensitive__", "登录", blocked=True)],
        {"route_HOME": "", "route_LIST": "列表", "route_DETAIL": "列表 > 详情",
         "overlay_DIALOG": "列表 > 详情 > 更多", "route_CHILD": "列表 > 子页",
         "dyn_001": None}))
    i = {n: k for k, n in enumerate(ids)}

    # page set: reached + captured only; one page per capture folder
    check("__sensitive__" not in ids and "compose-route:GHOST" not in ids,
          "sentinel and unreached node are not pages")
    check("compose-route:EMBED" not in ids and len(ids) == 6,
          f"node sharing a host's folder is folded away: {ids}")
    check(len({p["page_dir"] for p in res["pages"]}) == 6, "no shared page_dir")

    # topological: the contract a generator relies on
    for a, b in [("compose-route:HOME", "compose-route:LIST"),
                 ("compose-route:LIST", "compose-route:DETAIL"),
                 ("compose-route:DETAIL", "overlay:DIALOG"),
                 ("compose-route:DETAIL", "dyn:001"),
                 ("compose-route:LIST", "compose-route:CHILD")]:  # via EMBED hop
        check(i[a] < i[b], f"{a.split(':')[-1]} before {b.split(':')[-1]}")
    check(i["compose-route:HOME"] == 0, "root first")

    # ui_sequence: recorded verbatim, graph fallback only when unrecorded
    check(seq["compose-route:HOME"] == "首页", "root label only")
    check(seq["overlay:DIALOG"] == "首页 → 列表 → 详情 → 更多",
          f"crawler's breadcrumb used verbatim: {seq['overlay:DIALOG']!r}")
    check(seq["dyn:001"] == "首页 → 列表 → 详情 → 意外",
          f"graph fallback for a dyn page: {seq['dyn:001']!r}")
    # Compared key-by-key rather than whole-dict: `stats` is an open record and
    # a new counter (e.g. `suspect`) must not read as a regression here.
    check(res["stats"]["meta"] == 5 and res["stats"]["graph"] == 1,
          f"one fallback: {res['stats']}")
    check(res["stats"].get("suspect") == 0,
          f"no capture contradicts its page in this fixture: {res['stats']}")


def t_uncaptured_home():
    """HOME and MENU have no capture (interrupted crawl / failed verify) while
    the pages behind them do. Regression: root-only seeding orphaned all 21 pages
    of a real workspace, and a page-graph-only path derivation yielded nothing."""
    res, ids, seq = _run(_ws(
        [_n("compose-route:HOME", "", reached=False, entry=True),
         _n("overlay:MENU", "", reached=False, kind="dialog"),
         _n("compose-route:LIST", "route_LIST"),
         _n("compose-route:DETAIL", "route_DETAIL")],
        [_e("compose-route:HOME", "overlay:MENU", "菜单"),
         _e("overlay:MENU", "compose-route:LIST", "列表", status="static-only"),
         _e("compose-route:LIST", "compose-route:DETAIL", "详情")],
        {"route_LIST": None, "route_DETAIL": None}))
    check(res["root"] is None, "root node has no capture -> no root page")
    check(ids == ["compose-route:LIST", "compose-route:DETAIL"],
          f"still parent-first: {ids}")
    check(seq["compose-route:DETAIL"] == "首页 → 菜单 → 列表 → 详情",
          f"path crosses the uncaptured overlay: {seq['compose-route:DETAIL']!r}")


def t_container_root():
    """Single-Activity Compose: entry is a host-activity container, home is a
    route inside it, and home's controls hang off the CONTAINER. Regression: the
    root page was None (ABOUT came out first on a real workspace), and without
    attributing the container's out-edges, MENU stopped being home's child."""
    res, ids, seq = _run(_ws(
        [_n("activity:Main", "activity_Main", kind="host-activity", entry=True),
         _n("compose-route:HOME", "route_HOME"),
         _n("overlay:MENU", "overlay_MENU", kind="dialog"),
         _n("compose-route:DEEP", "route_DEEP")],
        [_e("activity:Main", "compose-route:HOME", mechanism="compose-navigate"),
         _e("activity:Main", "overlay:MENU", "菜单", mechanism="open-overlay"),
         _e("overlay:MENU", "compose-route:DEEP", "深层"),
         _e("compose-route:DEEP", "overlay:MENU", "返回")],           # cycle
        {"activity_Main": None, "route_HOME": None, "overlay_MENU": None,
         "route_DEEP": None}))
    check(res["root"] == "compose-route:HOME", f"descended to the route: {res['root']}")
    check("activity:Main" not in ids, "container is not emitted as a page")
    check(ids == ["compose-route:HOME", "overlay:MENU", "compose-route:DEEP"],
          f"container's out-edges are home's children: {ids}")
    check(seq["compose-route:DEEP"] == "首页 → 菜单 → 深层",
          f"path uses the container's control: {seq['compose-route:DEEP']!r}")


def t_all_cyclic():
    """Every page has an inbound edge and there is no root page. Regression: no
    seed existed, so all 39 pages of a real workspace fell to a sorted
    tail-append that ignored the graph entirely."""
    res, ids, _seq = _run(_ws(
        [_n("compose-route:MISSING", "", reached=False, entry=True),
         _n("compose-route:A", "route_A"), _n("compose-route:B", "route_B")],
        [_e("compose-route:MISSING", "compose-route:A", "a"),
         _e("compose-route:A", "compose-route:B", "b"),
         _e("compose-route:B", "compose-route:A", "back")],
        {"route_A": None, "route_B": None}))
    check(len(ids) == 2, f"both pages emitted: {ids}")
    check(ids == ["compose-route:A", "compose-route:B"],
          f"seeded nearest-to-root, not alphabetically: {ids}")


def main():
    for name, fn in [("core", t_core), ("uncaptured home", t_uncaptured_home),
                     ("container root", t_container_root),
                     ("fully cyclic", t_all_cyclic)]:
        print(f"\n-- {name} --")
        fn()
    print("\n" + ("FAILED: " + "; ".join(FAILED) if FAILED else "all checks passed"))
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
