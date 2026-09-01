#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
nonroot_tokens.py — build the per-app `crawl.nonroot_tokens` list.

  nonroot_tokens.py extract <config.json>   # -> nonroot_tokens_worklist.json
      agent fills each candidate's `transient` verdict,
      saves as nonroot_tokens_answers.json
  nonroot_tokens.py apply   <config.json>   # -> writes crawl.nonroot_tokens

WHAT THESE TOKENS ARE FOR
`restart_to_home()` force-stops and relaunches the app, but a single-Activity
Compose app often RESTORES a transient surface it was showing before (an expanded
player panel, a play-queue sheet, a nav drawer). Navigation then starts from the
wrong place. `_canonicalize_home()` presses BACK out of such a surface until it
reaches a stable root, and it needs to recognise one: hence a list of on-screen
strings that only appear on a transient surface.

WHY THIS IS A SCRIPT + A MODEL, NOT A HARD-CODED TABLE
The tokens are the APP's OWN on-screen strings, in whatever language its resources
use. A shared table can only ever be generic English, so it silently fails on
every localized app — and "silently" is the problem: the crawl still runs, just
with every node starting one screen deep in a leftover overlay.

Deciding WHICH surfaces are transient needs reading the app's own vocabulary, so
it is a model judgement. It therefore runs OUTSIDE the engine, in the same
three-stage shape as `nl_hints.py` and `attempt_triage.py`, so `crawl_engine` stays
deterministic and resumable: extract gathers evidence, an agent answers, apply
merges under a gate.

THE GATE
A token is only accepted if it occurs VERBATIM in the static UTG's own identity
text (an overlay node's `expected.title_any`, or an edge label). A model cannot
invent a string that the app never renders. This is deliberately the same shape as
`nl_hints.py`'s `file:line` gate.

WHY THE GATE CAN BE THIS CHEAP
A wrong token here is nearly harmless, which is why it does not need the strict
treatment `attempt_triage`'s `reached` verdict gets:
  * a MISSING token means one un-dismissed overlay — and `_canonicalize_home`'s
    structural test ("BACK did not change the visible token set") still stops the
    loop rather than looping forever;
  * a SPURIOUS token costs at most one BACK on a screen that did not need it.
Neither can bind a wrong screenshot to a node, so no evidence-level gate is
warranted. Compare `attempt_triage`: there, a bad verdict fabricates a `reached`,
which is why that one re-reads the stored view tree.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

WORKLIST = "nonroot_tokens_worklist.json"
ANSWERS = "nonroot_tokens_answers.json"

# Node kinds that can BE a transient surface. A compose-route is a destination,
# not an overlay, so its title is never a non-root marker: backing out of a real
# page would walk the crawl out of the app.
_TRANSIENT_KINDS = {"dialog", "sheet", "menu", "sheet-screen", "pager-page", "mode"}


def _load_cfg(cfg_path: str) -> dict:
    with open(cfg_path, encoding="utf-8") as fh:
        return json.load(fh)


def _static_strings(utg: dict) -> tuple[set[str], list[dict]]:
    """(every string the app is known to render, candidate rows).

    The first is the gate's vocabulary: identity titles plus edge labels, i.e.
    text the static pass proved is real on-screen text. The second is what the
    agent reviews — one row per transient-capable node, carrying its own titles.
    """
    rendered: set[str] = set()
    rows: list[dict] = []
    for n in utg.get("nodes", []):
        exp = n.get("expected") or {}
        titles = [t for t in (exp.get("title_any") or []) if str(t).strip()]
        hints = [t for t in (exp.get("hint_any") or []) if str(t).strip()]
        rendered.update(titles)
        rendered.update(hints)
        if n.get("kind") in _TRANSIENT_KINDS and (titles or hints):
            rows.append({
                "node": n.get("id"),
                "kind": n.get("kind"),
                "label": n.get("label") or "",
                "candidate_tokens": titles or hints,
            })
    for l in utg.get("links", []):
        lab = ((l.get("args") or {}).get("label") or "").strip()
        if lab:
            rendered.add(lab)
    return rendered, rows


def extract(cfg_path: str) -> None:
    cfg = _load_cfg(cfg_path)
    ws = Path(cfg["output"]["workspace"])
    ws.mkdir(parents=True, exist_ok=True)
    static_utg = (cfg.get("prior") or {}).get("static_utg")
    if not static_utg or not os.path.exists(static_utg):
        sys.exit(f"prior.static_utg not found: {static_utg}")
    with open(static_utg, encoding="utf-8") as fh:
        utg = json.load(fh)

    rendered, rows = _static_strings(utg)
    # Dedup candidates across nodes: one string can be several nodes' identity.
    seen: set[str] = set()
    for r in rows:
        r["candidate_tokens"] = [t for t in r["candidate_tokens"]
                                 if not (t in seen or seen.add(t))]
    rows = [r for r in rows if r["candidate_tokens"]]

    out = {
        "app": (cfg.get("app") or {}).get("app_name", ""),
        "instructions": (
            "For each row decide whether the node is a TRANSIENT SURFACE that the "
            "app can RESTORE after a relaunch, leaving the user one screen deep "
            "instead of at home — an expanded player panel, a play-queue sheet, a "
            "nav drawer, a persistent bottom sheet. Set `transient` to true/false. "
            "A token must be text that appears ONLY on that surface: a string also "
            "visible on home (e.g. on a collapsed mini-player) is useless, since "
            "BACK can never clear it. Confirmation dialogs, one-shot prompts and "
            "menus that a relaunch does NOT restore are false. When only some of a "
            "row's tokens qualify, list just those in `tokens`; omit `tokens` to "
            "accept all of the row's candidates."
        ),
        "gate": ("apply() accepts a token only if it occurs verbatim in the static "
                 "UTG's identity text or edge labels."),
        "rows": rows,
    }
    dst = ws / WORKLIST
    dst.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"nonroot_tokens extract: {len(rows)} candidate surface(s) -> {dst}")
    print(f"Fill each row's `transient`, save as {ANSWERS}, then run: "
          f"nonroot_tokens.py apply {cfg_path}")


def apply(cfg_path: str) -> None:
    cfg = _load_cfg(cfg_path)
    ws = Path(cfg["output"]["workspace"])
    ans_path = ws / ANSWERS
    if not ans_path.exists():
        sys.exit(f"no answers file: {ans_path}")
    static_utg = (cfg.get("prior") or {}).get("static_utg")
    with open(static_utg, encoding="utf-8") as fh:
        rendered, _rows = _static_strings(json.load(fh))

    answers = json.loads(ans_path.read_text(encoding="utf-8"))
    rows = answers.get("rows") if isinstance(answers, dict) else answers
    accepted: list[str] = []
    rejected: list[tuple[str, str]] = []
    for r in rows or []:
        if not r.get("transient"):
            continue
        toks = r.get("tokens") or r.get("candidate_tokens") or []
        for t in toks:
            t = str(t).strip()
            if not t:
                continue
            if t in accepted:
                continue
            # THE GATE: the app must actually render this string.
            if t not in rendered:
                rejected.append((t, "not found in static UTG identity text"))
                continue
            accepted.append(t)

    for t, why in rejected:
        print(f"  rejected {t!r}: {why}", file=sys.stderr)
    if not accepted:
        print("nothing accepted — crawl.nonroot_tokens left unchanged")
        return

    cfg.setdefault("crawl", {})["nonroot_tokens"] = accepted
    Path(cfg_path).write_text(
        json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"nonroot_tokens apply: wrote {len(accepted)} token(s) to "
          f"crawl.nonroot_tokens in {cfg_path}")
    for t in accepted:
        print(f"    {t}")
    if rejected:
        print(f"  ({len(rejected)} rejected — see above)")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("extract")
    e.add_argument("config")
    a = sub.add_parser("apply")
    a.add_argument("config")
    args = ap.parse_args()
    (extract if args.cmd == "extract" else apply)(args.config)


if __name__ == "__main__":
    main()
