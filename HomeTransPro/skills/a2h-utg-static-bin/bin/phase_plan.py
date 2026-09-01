#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""phase_plan.py — partition the assembled static UTG into intervention phases.

    python scripts/phase_plan.py <workspace> [--crawler-scripts <dir>]

Reads  `<ws>/utg.json` (+ `<ws>/click_paths.json` when present)
Writes `<ws>/phase_plan_nodes.json`  — one flat record per node, `level`/`phase` stamped
       `<ws>/phase_plan.txt`         — the human one-line-per-phase summary

WHY THIS LIVES HERE, AND WHY IT IS NOT A NEW ALGORITHM. The classification is
`android-utg-crawler`'s `phase_planner.plan()`, imported as-is. Every axis it
keys off (`required_state`) is computed by `static_prior.required_state()` from
the STATIC graph alone, so the plan is fully derivable without a device — which
is what makes it usable as a static deliverable. Re-implementing the phase table
here would fork it: the crawler would schedule against one partition while
downstream consumers read another. So this script owns the FILE FORMAT and
nothing else.

`device_state` is deliberately NOT passed. `plan()` accepts it to reorder the
empty-state phase when a device already has content (see its docstring), and
there is no device here — passing a guess would silently produce a plan whose
order does not match either a fresh install or the eventual real device. The
fresh-install order is the honest static answer; the crawler re-plans WITH the
observed state when it runs.

Consumed by `convert_static_utg_to_ui_elements.ts` (BYPASS nodes → `gaps[]`,
BYPASS pages excluded from `pages[]`). Also a standalone report: it answers "how
much of this app can a fresh install even reach" before any crawl is attempted.
"""

from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _spawn                                        # noqa: E402


def _default_crawler_scripts() -> str:
    """Locate the crawler modules in source and binary distributions."""
    here = os.path.dirname(os.path.abspath(__file__))
    # The binary distribution places the two imported modules beside this
    # source file so phase_plan remains self-contained.
    if all(os.path.isfile(os.path.join(here, name))
           for name in ("static_prior.py", "phase_planner.py")):
        return here
    for skill_name in ("a2h-utg-crawler", "android-utg-crawler"):
        candidate = os.path.normpath(
            os.path.join(here, "..", "..", skill_name, "scripts"))
        if os.path.isdir(candidate):
            return candidate
    return os.path.normpath(
        os.path.join(here, "..", "..", "a2h-utg-crawler", "scripts"))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("workspace")
    ap.add_argument("--crawler-scripts", default=None,
                    help="path to skills/android-utg-crawler/scripts "
                         "(default: sibling skill next to this one)")
    a = ap.parse_args()

    ws = a.workspace
    utg = os.path.join(ws, "utg.json")
    if not os.path.exists(utg):
        sys.exit(f"phase_plan: no {utg} — run assemble.py first")
    cp = os.path.join(ws, "click_paths.json")

    # The plan is the crawler's, not ours. Import rather than reimplement — a
    # second copy of the phase table is a fork waiting to diverge.
    # Compiled form has both modules (and networkx) bundled in, so there is no
    # sibling-skill directory to find on disk and no `--crawler-scripts` to
    # honour; the runtime path search below applies to the source tree only.
    if _spawn.COMPILED:
        from static_prior import StaticPrior   # noqa: E402
        import phase_planner                   # noqa: E402
    else:
        cdir = a.crawler_scripts or _default_crawler_scripts()
        if not os.path.isdir(cdir):
            sys.exit(f"phase_plan: crawler scripts dir not found: {cdir}\n"
                     f"  pass --crawler-scripts <dir> (needs static_prior.py + "
                     f"phase_planner.py from skills/android-utg-crawler)")
        sys.path.insert(0, cdir)
        try:
            from static_prior import StaticPrior   # noqa: E402
            import phase_planner                   # noqa: E402
        except ImportError as e:
            sys.exit(f"phase_plan: cannot import from {cdir}: {e}\n"
                     f"  (static_prior needs networkx: pip install networkx)")

    prior = StaticPrior.load(utg, cp if os.path.exists(cp) else None)
    targets = prior.targets_shallow_first()
    # No device_state — see the module docstring. Fresh-install order is the
    # only order a static pass can honestly claim.
    phased = phase_planner.plan(targets)

    summary = phase_planner.summarize(phased)
    print(summary)

    # Flatten to one record per node, carrying the phase/level down onto it so a
    # consumer needs no join. `seq` is the crawl order the plan implies (phases
    # in execution order, shallow-first within each) — the only place that
    # ordering is recorded, since the grouped form loses it once flattened.
    out_nodes, seq = [], 0
    for p in phased:
        for t in p["nodes"]:
            seq += 1
            out_nodes.append({
                "seq": seq,
                "phase": p["name"],
                "level": p["level"],
                "id": t["id"],
                "kind": t.get("kind", ""),
                "depth": prior.click_depth(t["id"]),
                "required_state": t.get("required_state", []),
                "keyword": t.get("keyword", ""),
                "keyword_source": t.get("keyword_source", ""),
                "requires_instance": t.get("requires_instance", False),
                "instance_collection": t.get("instance_collection", ""),
                "status": t.get("status", "static-only"),
                "breadcrumb": t.get("breadcrumb", ""),
            })

    doc = {
        "phases": [{"name": p["name"], "level": p["level"],
                    "desc": p["desc"], "count": len(p["nodes"])}
                   for p in phased],
        "nodes": out_nodes,
    }
    dst = os.path.join(ws, "phase_plan_nodes.json")
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    with open(os.path.join(ws, "phase_plan.txt"), "w", encoding="utf-8") as f:
        f.write(summary + "\n")

    bypass = sum(1 for n in out_nodes if n["level"] == "BYPASS")
    print(f"phase_plan: {len(out_nodes)} node(s) -> {dst} "
          f"({bypass} BYPASS)", file=sys.stderr)
    if not out_nodes:
        print("SANITY: 0 nodes planned — utg.json has no crawlable page nodes",
              file=sys.stderr)


if __name__ == "__main__":
    main()
