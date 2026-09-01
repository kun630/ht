#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
build_utg_report.py — export the UTG into shareable formats.

Reads utg.json (node-link) back into a networkx graph and emits:
  * utg.graphml   — for Gephi / yEd interactive exploration
  * utg.mermaid   — quick text preview (paste into mermaid.live or markdown)
  * utg.html      — interactive graph via pyvis (skipped if pyvis missing),
                    nodes hover-show the page screenshot.

All exports derive from the single graph source of truth.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if sys.platform == "win32":
    for _s in (sys.stdout, sys.stderr):
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")

import networkx as nx

from utg_graph import UTG


def _safe(label: str) -> str:
    return (label or "").replace('"', "'").replace("\n", " ")[:40]


def _node_id(n: str) -> str:
    """Mermaid node ids must be alphanumeric-ish."""
    import re
    return "n_" + re.sub(r"[^0-9A-Za-z]", "_", str(n))


def _edge_op(d: dict) -> str:
    """On-screen operation label for an edge (guided: args.label; bfs: text)."""
    lab = (d.get("args") or {}).get("label") or d.get("text") or ""
    return _safe(lab)


def export_mermaid(utg: UTG, out: Path) -> None:
    lines = ["graph TD"]
    for n, d in utg.g.nodes(data=True):
        if d.get("kind") == "sentinel":
            continue
        title = _safe(d.get("title") or d.get("label") or n)
        lines.append(f'  {_node_id(n)}["{title}<br/>{n}"]')
    for u, v, d in utg.g.edges(data=True):
        status = d.get("status", "")
        op = _edge_op(d)
        if status == "blocked" or d.get("blocked"):
            lines.append(f'  {_node_id(u)} -. "{op}🚫" .-> {_node_id(v)}')
        elif status == "dynamic-only":
            lines.append(f'  {_node_id(u)} ==>|"{op}"| {_node_id(v)}')   # thick = dynamic
        elif status == "static-only":
            lines.append(f'  {_node_id(u)} -.->|"{op}?"| {_node_id(v)}')  # dashed = unverified
        else:
            lines.append(f'  {_node_id(u)} -->|"{op}"| {_node_id(v)}')
    out.write_text("\n".join(lines), encoding="utf-8")
    print(f"  mermaid -> {out}")


def export_graphml(utg: UTG, out: Path) -> None:
    # GraphML cannot hold None / list attrs; coerce to strings.
    g = nx.MultiDiGraph()
    for n, d in utg.g.nodes(data=True):
        g.add_node(n, **{k: ("" if v is None else str(v)) for k, v in d.items()})
    for u, v, k, d in utg.g.edges(keys=True, data=True):
        g.add_edge(u, v, key=k, **{kk: ("" if vv is None else str(vv)) for kk, vv in d.items()})
    nx.write_graphml(g, out)
    print(f"  graphml -> {out}")


def export_html(workspace: Path) -> bool:
    """Render the interactive HTML via the self-contained D3 renderer
    (utg_html.py) — node screenshots + edge semantics + status coloring.
    No third-party Python deps (unlike the old pyvis path)."""
    import subprocess
    html_script = Path(__file__).resolve().parent / "utg_html.py"
    r = subprocess.run([sys.executable, str(html_script), str(workspace)],
                       capture_output=True, text=True, encoding="utf-8")
    if r.returncode != 0:
        print(f"  [warn] utg_html.py failed: {r.stderr.strip()[:300]}")
        return False
    print(f"  {r.stdout.strip()}")
    return True


def print_coverage(utg: UTG) -> None:
    s = utg.reconcile_stats()
    reachable = s["nodes"] - s["unreachable"] - s.get("dynamic_nodes", 0)
    print("\n=== Coverage ===")
    print(f"  pages(static)      : {s['nodes'] - s.get('dynamic_nodes',0)}")
    print(f"  reached (confirmed) : {s['reached']}  "
          f"({s['reached']}/{max(reachable,1)} of reachable)")
    print(f"    high-confidence  : {s.get('reached_high_conf', s['reached'])}  "
          f"(focus-class / on-screen label / invariant matched)")
    kw_ind = s.get('reached_kw_independent', 0)
    if kw_ind:
        print(f"      keyword(label_key): {kw_ind}  "
              f"(independently verified via strings.xml)")
    agr = s.get('agent_review', 0)
    if agr:
        print(f"    agent-review     : {agr}  "
              f"(attempt capture accepted by attempt_triage — NO device signal "
              f"proved identity; excluded from high-confidence)")
    cand = s.get('candidate_captures', s.get('reached_structural', 0))
    print(f"  candidate captures : {cand}  "
          f"(left home but identity UNCONFIRMED — NOT reached, review _attempts/)")
    mism = s.get('invariant_mismatch', 0)
    if mism:
        print(f"  invariant-mismatch : {mism}  "
              f"(landed on a page that violates the node's expected identity)")
    dup = s.get('duplicate_signature', 0)
    if dup:
        print(f"  duplicate-sig      : {dup}  "
              f"(landed on page already claimed by another node)")
    print(f"  unreachable        : {s['unreachable']}")
    print(f"  dynamic-only pages : {s.get('dynamic_nodes',0)}  (static analysis missed)")
    print(f"  edges: confirmed={s['confirmed_edges']} "
          f"static-only={s['static_only_edges']} "
          f"dynamic-only={s['dynamic_only_edges']} blocked={s['blocked_edges']}")
    by_phase = s.get("by_phase") or {}
    if by_phase:
        print("  --- per-phase coverage ---")
        for ph in sorted(by_phase, key=lambda k: (k.startswith("BYPASS"), k)):
            v = by_phase[ph]
            print(f"    {ph:16} {v['reached']:3}/{v['total']:<3} reached")
    by_env = s.get("by_env_state") or {}
    if by_env:
        parts = ", ".join(f"{k}={v}" for k, v in sorted(by_env.items()))
        print(f"  bypassed (not failures): {parts}")
    # app archetype (written by the crawl; report-facing expectation)
    arch_path = getattr(utg, "_workspace", None)
    try:
        import json as _json
        if arch_path and (arch_path / "archetype.json").exists():
            a = _json.loads((arch_path / "archetype.json").read_text(encoding="utf-8"))
            print("  --- archetype ---")
            print(f"    {a.get('archetype')}  (ceiling: {a.get('expected_ceiling')})")
            print(f"    human touches: {', '.join(a.get('human_touches') or []) or 'none'}")
    except Exception:
        pass
    dyn = [n for n, d in utg.g.nodes(data=True) if d.get("kind") == "dynamic"]
    if dyn:
        print("  dynamic-only pages (review these — static missed them):")
        for n in dyn:
            print(f"    - {n}: {utg.g.nodes[n].get('label','')}")


def audit_duplicate_signatures(utg: UTG) -> list:
    """Report groups of REACHED nodes that were paired with the SAME captured
    screen (identical view_signature).

    This is the standing regression net for false confirms. One physical screen
    can only be one page, so two reached nodes sharing a signature means at least
    one of them is wrong — its screenshot, its view tree, and its contribution to
    the reach count all belong to a different page. That class of error is
    invisible in the coverage numbers (a false confirm inflates them) and was
    previously only findable by hand-comparing captures.

    Legitimate exceptions, both excluded:
      - Data-state variants (`#empty` / `#populated`) and their base route are the
        same physical page in different states, and are MEANT to share a capture.
      - Containment families: an embedded fragment/child region is a sub-area of
        its host's screen, so the host's capture is deliberately paired onto it.

    Returns a list of (signature, [node_id, ...]) for genuine collisions.
    Report-only — it never mutates the graph. Generic: keys off signature equality
    and the graph's own variant/containment marks, no app-specific strings."""
    by_sig: dict = {}
    for nid, d in utg.g.nodes(data=True):
        if not d.get("reached"):
            continue
        sig = d.get("view_signature") or ""
        if not sig:
            continue
        by_sig.setdefault(sig, []).append(nid)

    # Nodes deliberately sharing a host capture: anything the crawler marked as an
    # embedded/contained child, plus its host.
    inherited = set()
    for _u, v, ed in utg.g.edges(data=True):
        if ed.get("relation") == "containment" or ed.get("role") == "embedded":
            inherited.add(v)

    def family(nid: str) -> str:
        return nid.split("#", 1)[0]

    out = []
    for sig, nids in sorted(by_sig.items()):
        if len(nids) < 2:
            continue
        # Collapse variant families; a family sharing one capture is expected.
        fams = {family(n) for n in nids}
        if len(fams) < 2:
            continue
        # Drop nodes that inherited the capture from a host by design.
        real = [n for n in nids if n not in inherited]
        if len({family(n) for n in real}) < 2:
            continue
        out.append((sig, sorted(real)))
    return out


def print_signature_audit(utg: UTG) -> None:
    dups = audit_duplicate_signatures(utg)
    if not dups:
        print("\n=== Signature audit ===")
        print("  OK — no two reached nodes share a captured screen.")
        return
    total = sum(len(g) for _s, g in dups)
    print("\n=== Signature audit ===")
    print(f"  SUSPECT_DUPLICATE: {len(dups)} screen(s) claimed by {total} reached "
          f"nodes. One screen can only be one page, so at least one node per group "
          f"is confirmed against the wrong capture — review before trusting the "
          f"reach count.")
    for sig, nids in dups:
        print(f"    sig {sig}")
        for n in nids:
            d = utg.g.nodes[n]
            print(f"      - {n}  [verify={d.get('verify','')}] "
                  f"{d.get('screenshot','')}")


def main() -> int:
    ap = argparse.ArgumentParser(description="Export UTG to graphml / mermaid / html")
    ap.add_argument("--workspace", required=True, help="Workspace dir containing utg.json")
    args = ap.parse_args()

    ws = Path(args.workspace).resolve()
    utg_path = ws / "utg.json"
    state_path = ws / "crawl_state.json"
    # Prefer crawl_state.json — it is the authoritative graph, committed
    # atomically after every node AND rewritten by attempt_triage's apply().
    # utg.json is only an export copy, so it goes stale whenever anything edits
    # the graph after the crawl printed `Done.` (triage promotions being the
    # normal case). Reading the export first made those edits invisible: the
    # coverage block silently under-reported and `agent-review` printed 0, with
    # no error to hint that the wrong file had been read. Same precedence as
    # attempt_triage.py's _load_graph, deliberately.
    if state_path.exists():
        import json
        data = json.loads(state_path.read_text(encoding="utf-8"))
        utg = UTG.from_data(data.get("graph"))
    elif utg_path.exists():
        # archived run: the export is all that was kept
        utg = UTG.load(utg_path)
    else:
        print(f"[ERR] neither utg.json nor crawl_state.json found in {ws}"); return 1
    print(f"Loaded UTG: {utg.reconcile_stats()}")
    utg._workspace = ws  # let print_coverage find archetype.json
    export_mermaid(utg, ws / "utg.mermaid")
    export_graphml(utg, ws / "utg.graphml")
    export_html(ws)
    print_coverage(utg)
    print_signature_audit(utg)
    print("Done.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
