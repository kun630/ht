#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
archetype_detector.py — infer an app's archetype from its precondition profile.

Different app archetypes have fundamentally different reachable ceilings on a
bare emulator and different human-touch expectations. Rather than treat every
unreached node as a crawler failure, we classify the app from the distribution
of `required_state` axes across its static nodes, and report a realistic
expectation.

This is purely descriptive (report-facing). It changes no crawl behaviour and
hardcodes nothing app-specific: the same axis distribution yields the same
archetype for any app.
"""

from __future__ import annotations

from collections import Counter


# Ordered rules: (name, predicate(profile) -> bool, ceiling, note).
# The profile passed to each predicate is a dict of axis -> fraction-of-nodes.
def _mk_rules():
    def frac(p, ax):
        return p.get(ax, 0.0)

    return [
        ("system-role",
         lambda p: frac(p, "system-role") > 0.05,
         "low-medium",
         "needs a system default-app role (launcher / IME / SMS); most function "
         "is gated behind a role the crawler won't self-assign"),
        ("self-hosted",
         lambda p: frac(p, "server-config") > 0.05,
         "medium (after 1 human server setup)",
         "a client for a user-provided server; content pages need a configured "
         "backend (one human step), the rest is P0"),
        ("account-gated",
         lambda p: frac(p, "login") >= 0.30,
         "low on a bare emulator",
         "most content sits behind an account; the crawler never logs in, so "
         "expect only the pre-login surface unless a human logs in once"),
        ("hardware-gated",
         lambda p: frac(p, "env:hardware") >= 0.15,
         "low-medium",
         "many screens need real hardware (bluetooth/telephony/sensors) absent "
         "on an emulator"),
        ("remote-no-auth",
         lambda p: frac(p, "network") > 0.15 and frac(p, "login") < 0.10,
         "medium-high",
         "remote content without an account; reachable given connectivity"),
        ("local-first",
         lambda p: frac(p, "content") > 0.0 and frac(p, "login") < 0.10,
         "high",
         "a local content app (media/notes/files); nearly everything is "
         "reachable after pushing sample content — no account needed"),
    ]


_HUMAN_AXES = ("login", "server-config", "system-role")


def detect(targets: list[dict]) -> dict:
    """Classify the app from its node `required_state` distribution.

    `targets` are static_prior.targets_shallow_first() dicts. Returns
    {archetype, rationale, expected_ceiling, human_touches, axis_fractions}.
    """
    total = len(targets) or 1
    axis_counts: Counter = Counter()
    for t in targets:
        for ax in set(t.get("required_state", [])):
            axis_counts[ax] += 1
    profile = {ax: c / total for ax, c in axis_counts.items()}

    archetype, ceiling, note = ("generic", "medium",
                                "no dominant precondition profile")
    for name, pred, cap, desc in _mk_rules():
        if pred(profile):
            archetype, ceiling, note = name, cap, desc
            break

    human_touches = sorted(ax for ax in _HUMAN_AXES if axis_counts.get(ax))
    return {
        "archetype": archetype,
        "expected_ceiling": ceiling,
        "rationale": note,
        "human_touches": human_touches,          # ≤1 escalation each
        "orphan_fraction": round(profile.get("orphan", 0.0), 3),
        "axis_fractions": {k: round(v, 3) for k, v in sorted(profile.items())},
    }


def summarize(info: dict) -> str:
    lines = [
        f"archetype       : {info['archetype']}",
        f"expected ceiling: {info['expected_ceiling']}  ({info['rationale']})",
        f"human touches   : {', '.join(info['human_touches']) or 'none'} "
        f"(≤1 escalation each)",
    ]
    if info.get("orphan_fraction"):
        lines.append(f"orphan fraction : {info['orphan_fraction']:.0%} "
                     f"(no static route — needs semantic search, not a state)")
    return "\n".join(lines)


if __name__ == "__main__":
    import argparse
    from static_prior import StaticPrior
    ap = argparse.ArgumentParser()
    ap.add_argument("--static-utg", required=True)
    ap.add_argument("--click-paths", default=None)
    args = ap.parse_args()
    prior = StaticPrior.load(args.static_utg, args.click_paths)
    print(summarize(detect(prior.targets_shallow_first())))
