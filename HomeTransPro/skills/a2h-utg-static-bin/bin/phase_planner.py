#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
phase_planner.py — partition a crawl work-list into intervention phases.

The static prior tags each target node with a `required_state` set (see
static_prior.required_state): the preconditions a node needs before it can be
reached, expressed as app-agnostic state-axis labels (content / login / pay /
network / permission / server-config / system-role / env:* / orphan).

This module buckets those nodes into an *ordered* sequence of phases by
escalating intervention cost, so the engine can:

  1. crawl everything reachable on a fresh install first (zero setup),
  2. then satisfy cheap automatable preconditions (adb push media, pm grant),
  3. then — ONCE — ask a human for the irreducible manual state (login),
  4. and bypass what can't be satisfied on a bare emulator (env-locked) or has
     no static route at all (orphan), reporting rather than failing them.

Crucially the phase order minimises human touches: all human-gated nodes share
a single phase, so the human is asked at most once per axis, not once per node.

The module is pure data — no device, no app-specific tables. Any app whose
static pass emits the same guard kinds partitions the same way; onboarding a new
archetype = static side emits the right guard.kind, nothing here changes.
"""

from __future__ import annotations

from typing import Iterable


# Phase level = how the required state is satisfied. Ordered by escalating cost.
LEVEL_AUTO     = "AUTO"       # no setup — fresh install
LEVEL_AUTO_ADB = "AUTO_ADB"  # host can satisfy without a human (push, grant, scan)
LEVEL_HUMAN    = "HUMAN"      # irreducible manual state (login/role/server) — once
LEVEL_BYPASS   = "BYPASS"     # cannot satisfy on this device / no route — report

# The canonical phase sequence. Each phase names the axes it clears. A node is
# assigned to the LAST phase among the axes it requires (its most expensive
# precondition gates when it can be crawled).
PHASES: list[dict] = [
    {"name": "P0_fresh",      "level": LEVEL_AUTO,
     "axes": set(),
     "desc": "reachable on a fresh install — no state change"},
    {"name": "P0b_content_empty", "level": LEVEL_AUTO,
     "axes": {"empty-state"},
     "desc": "empty-library render state — must be visited BEFORE sample "
             "media is pushed, or the state no longer exists on the device"},
    {"name": "P1_permission", "level": LEVEL_AUTO_ADB,
     "axes": {"permission"},
     "desc": "runtime permissions (pm grant / auto-dismiss)"},
    {"name": "P1_content",    "level": LEVEL_AUTO_ADB,
     "axes": {"content", "network"},
     "desc": "populate content (adb push sample media + media scan) / connectivity"},
    {"name": "P2_human",      "level": LEVEL_HUMAN,
     "axes": {"login", "server-config", "system-role"},
     "desc": "one-time human setup (login / server / default-app role)"},
    {"name": "BYPASS_paywall", "level": LEVEL_BYPASS,
     "axes": {"pay"},
     "desc": "paywalled — never entered, recorded as blocked"},
    {"name": "BYPASS_env",    "level": LEVEL_BYPASS,
     "axes": {"env:build", "env:device", "env:hardware", "env:time"},
     "desc": "env-locked (flavor/OEM/hardware/expired time window) — "
             "cannot satisfy on this device"},
    {"name": "BYPASS_orphan", "level": LEVEL_BYPASS,
     "axes": {"orphan"},
     "desc": "no static route from home — needs semantic search (C4), not a state"},
]

# Precedence when a node requires several axes: the highest-cost axis wins, so we
# scan phases from most- to least-expensive and take the first that matches.
# 'orphan' and env-locked dominate everything (you can satisfy content and still
# not reach the node), so they sit at the top of this precedence order.
#
# "empty-state" sits BELOW "content" here even though its phase runs EARLIER:
# precedence picks which single phase a node with several axes ends up in
# (most expensive wins), which is orthogonal to phase EXECUTION order (PHASES
# list order, above). A node can't realistically need both — an #empty
# variant's own edge is filtered out of the `content` axis in
# static_prior.required_state specifically so this never has to arbitrate
# between them — but empty-state is listed last (weakest) for safety: if some
# future node ever legitimately needs both content and empty-state, the
# ordinary content-gated behaviour (which actually pushes media) should win
# rather than the no-op empty-check phase silently absorbing it.
_PRECEDENCE = [
    "BYPASS_orphan", "BYPASS_env", "BYPASS_paywall",
    "P2_human", "P1_content", "P1_permission", "P0_fresh", "P0b_content_empty",
]
_BY_NAME = {p["name"]: p for p in PHASES}


def classify(required_state: Iterable[str]) -> str:
    """Return the phase name a node with these preconditions belongs to."""
    axes = set(required_state or ())
    if not axes:
        return "P0_fresh"
    for name in _PRECEDENCE:
        if axes & _BY_NAME[name]["axes"]:
            return name
    # An axis with no known phase (future guard kind) — treat as human-gated so
    # it surfaces for review rather than being silently crawled as P0.
    return "P2_human"


def plan(targets: list[dict], device_state: dict | None = None) -> list[dict]:
    """Group a target work-list into ordered phases.

    `targets` are the dicts from static_prior.targets_shallow_first() (each
    carries an `id` and a `required_state` list). Returns the PHASES sequence
    (execution order) with an added `nodes` list per phase; empty phases are
    dropped. Node order within a phase is preserved from the input (which is
    already shallow-first), so parents are still crawled before children.

    `device_state` (optional) is the observed runtime state from
    StateResolver.probe_initial_state() — {"content", "login", "blocking"}.
    When supplied it makes the plan STATE-AWARE instead of assuming a fresh
    install:

      * content == "populated": the device already has content, so the #empty
        render variants no longer exist on it. Capturing them on a fresh-install
        assumption (P0b running early, before any push) would pair a populated
        screen onto an #empty node or fail. Instead defer the empty-state phase
        to the END (after the populated crawl) and flag it `clear_first` so the
        resolver MANUFACTURES the empty state (in-app clear / pm clear —
        reversible) right before crawling it. This is the reverse of the
        fresh-install order and is exactly the "crawl populated now, clear to
        get empty later" flow.
      * login == "in": the one-time human login is already satisfied; drop the
        `login` axis from the human phase so the crawler doesn't ask for it (and
        crawls those nodes as reachable). Other human axes (server/role) stay.
      * content == "empty"/"unknown", login == "out"/"unknown": no change — the
        canonical fresh-install order (which the module has always used) is
        already correct, and we never reorder on an unverifiable guess.
    """
    ds = device_state or {}
    content = ds.get("content")
    login = ds.get("login")

    grouped: dict[str, list[dict]] = {p["name"]: [] for p in PHASES}
    # login already satisfied → treat login-gated nodes as fresh-reachable so
    # they aren't parked in the human phase (which would prompt for a login we
    # already have). Re-map only the `login` axis; keep server/role human-gated.
    for t in targets:
        name = classify(t.get("required_state", []))
        if name == "P2_human" and login == "in":
            axes = set(t.get("required_state", []))
            if axes & {"login"} and not (axes & {"server-config", "system-role"}):
                name = "P0_fresh"
        grouped[name].append(t)

    # Build the execution sequence. Default = PHASES order. When the device
    # started populated, move the empty-state phase to the very end and flag it.
    sequence = list(PHASES)
    reorder_empty = (content == "populated"
                     and grouped.get("P0b_content_empty"))
    if reorder_empty:
        sequence = [p for p in PHASES if p["name"] != "P0b_content_empty"]
        sequence.append(_BY_NAME["P0b_content_empty"])

    out = []
    for p in sequence:
        nodes = grouped[p["name"]]
        if not nodes:
            continue
        entry = {**{k: p[k] for k in ("name", "level", "desc")},
                 "axes": sorted(p["axes"]),
                 "nodes": nodes}
        if p["name"] == "P0b_content_empty" and reorder_empty:
            entry["clear_first"] = True
            entry["desc"] = ("empty-library render state — device STARTED "
                             "populated, so captured LAST after clearing "
                             "content (reversible) to manufacture the empty state")
        out.append(entry)
    return out


def summarize(phased: list[dict]) -> str:
    """One-line-per-phase human summary (for logs / reports)."""
    lines = []
    total = sum(len(p["nodes"]) for p in phased)
    lines.append(f"phase plan: {total} nodes across {len(phased)} phase(s)")
    for p in phased:
        lines.append(f"  [{p['level']:8}] {p['name']:15} {len(p['nodes']):3} nodes"
                     f"  — {p['desc']}")
    return "\n".join(lines)


if __name__ == "__main__":  # quick self-check against a static UTG
    import argparse
    from static_prior import StaticPrior
    ap = argparse.ArgumentParser()
    ap.add_argument("--static-utg", required=True)
    ap.add_argument("--click-paths", default=None)
    args = ap.parse_args()
    prior = StaticPrior.load(args.static_utg, args.click_paths)
    phased = plan(prior.targets_shallow_first())
    print(summarize(phased))
