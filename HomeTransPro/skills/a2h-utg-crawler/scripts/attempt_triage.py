#!/usr/bin/env python3
"""Triage the attempt captures a guided crawl left behind for FAILED nodes.

A guided visit captures into `_attempts/<slug>/` and only promotes that capture
into the canonical node folder once `_strict_verify` confirms page identity
(crawl_engine._promote_capture). So every failure leaves a screenshot + view
tree + meta.json on disk that NOTHING downstream ever looks at again.

That evidence answers three different questions, and only the first two are
worth spending a model on:

  1. Did navigation actually SUCCEED and only local verification fail? The
     stored capture may plainly BE the target page while `expected` failed to
     match it — a synthesized label that renders nowhere, an inherited token
     that is not unique, or no `expected` at all. This is a false negative and
     the capture should be accepted.
  2. Did we land somewhere else, but the page EXISTS and is reachable given a
     better route or an unmet precondition? Then it is worth one re-drive.
  3. Is the page genuinely not there (dead code)? Then say so, with evidence,
     so it stops consuming crawl budget every run.

The model step is deliberately OUTSIDE this script, exactly like
android-utg-static's `nl_hints.py`: `extract` gathers evidence and states the
problem, an agent answers into a separate file, `apply` merges under a gate.
`crawl_engine` stays deterministic and resumable — an LLM judgement embedded in
it would make the same `crawl_state.json` replay differently every run.

  python attempt_triage.py extract <ws> [--project DIR] [--all]
  #   agent fills each item, saves as attempt_triage_answers.json
  python attempt_triage.py apply   <ws>

`apply` handles the two verdicts that need no device (`reached`, `unreachable`)
and writes the `retry` verdicts to `attempt_triage_redrive.json`, which the
crawler's P3_triage phase consumes. Each node gets AT MOST ONE re-drive, tracked
by `triage_retried` in crawl_state.json.

WHY THE GATES ARE ASYMMETRIC. `reached` is the only verdict that writes a
screenshot into a node folder, so it is the only one that can produce the failure
mode _promote_capture exists to prevent: a wrong page bound to a node, which
reads as success rather than as a miss. Its gate is therefore mechanical, not
declarative — the quoted evidence text must literally occur in the stored
view.xml, which this script opens and checks. `retry` needs no such gate: it
re-drives through the ORIGINAL _strict_verify, so a bad hint costs one navigation
and cannot fabricate a reach.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

# Failure modes worth reviewing. `off-package` is excluded on purpose: the device
# left the app entirely, so the stored capture is some other app's screen and no
# amount of reading it will identify our node. crawl_engine already excludes
# off-package from its own B4/P1 retries for the same reason.
_REVIEWABLE = ("structural", "hint-only", "invariant-mismatch",
               "duplicate-signature", "overlay-dismissed", "none", "")
_SKIP_MODES = ("off-package",)

# env_states that describe a deliberate, already-understood non-visit rather than
# a navigation failure. Reviewing these wastes a model call: nothing in a stored
# capture can pay a paywall or install Xposed.
_SKIP_ENV = ("paywall", "human-skipped", "env-locked")

_VERDICTS = ("reached", "retry", "unreachable")
_GESTURES = ("tap", "long_press", "double_tap",
             "swipe-up", "swipe-down", "swipe-left", "swipe-right", "default")

_EVIDENCE_RE = re.compile(r"[^\s:]+\.(?:kt|java|xml)\s*:\s*\d+")


# --------------------------------------------------------------------------- #
# shared helpers
# --------------------------------------------------------------------------- #
def _load_graph(ws: Path) -> tuple[dict, Path]:
    """Read the crawl's graph. Prefer crawl_state.json (authoritative, holds the
    resume bookkeeping) and fall back to utg.json (a finished run's export)."""
    state = ws / "crawl_state.json"
    if state.exists():
        data = json.loads(state.read_text(encoding="utf-8"))
        return data.get("graph") or {}, state
    utg = ws / "utg.json"
    if utg.exists():
        return json.loads(utg.read_text(encoding="utf-8")), utg
    sys.exit(f"[attempt_triage] no crawl_state.json or utg.json in {ws}")


def _nodes(graph: dict) -> list[dict]:
    return list(graph.get("nodes") or [])


def _fail_mode(n: dict) -> str:
    """Rejection mode of a failed node. `attach_capture` clears `verify` on
    failure and records the mode in `verify_fail`; older state files have
    neither, which reads as '' and still gets reviewed."""
    return n.get("verify_fail") or n.get("verify") or ""


def _screen_texts(xml: str) -> list[str]:
    """Every human-visible string in a uiautomator dump, in tree order."""
    out = []
    for attr in ("text", "content-desc"):
        for m in re.finditer(rf'{attr}="([^"]*)"', xml):
            v = m.group(1).strip()
            if v:
                out.append(v)
    return out


def _read_attempt(ws: Path, rel: str) -> tuple[str, dict, list[str]]:
    """Load one attempt folder: (view.xml text, meta.json, on-screen texts)."""
    d = ws / rel
    xml = ""
    meta: dict = {}
    xp, mp = d / "view.xml", d / "meta.json"
    if xp.exists():
        xml = xp.read_text(encoding="utf-8", errors="replace")
    if mp.exists():
        try:
            meta = json.loads(mp.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            meta = {}
    return xml, meta, _screen_texts(xml)


# --------------------------------------------------------------------------- #
# extract
# --------------------------------------------------------------------------- #
def _source_window(project: Path | None, declared_at: str,
                   span: int = 28) -> str:
    """Read a window around `file:line` so the model can judge from SOURCE, not
    just from the screenshot. This is the whole point of involving a model here:
    re-running the same token match over the same view tree would reproduce
    _strict_verify's verdict exactly. Source is the independent signal."""
    if not project or not declared_at or ":" not in declared_at:
        return ""
    path, _, line_s = declared_at.rpartition(":")
    try:
        line = int(line_s)
    except ValueError:
        return ""
    f = project / path
    if not f.exists():
        return ""
    try:
        lines = f.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    lo, hi = max(0, line - 4), min(len(lines), line + span)
    return "\n".join(lines[lo:hi])


def _inbound(graph: dict, nid: str) -> list[dict]:
    out = []
    for e in graph.get("links") or []:
        if e.get("target") != nid:
            continue
        out.append({
            "source": e.get("source"),
            "mechanism": e.get("mechanism"),
            "trigger": e.get("trigger"),
            "guard": e.get("guard"),
            "label": (e.get("args") or {}).get("label"),
            "gesture": (e.get("args") or {}).get("gesture"),
            "status": e.get("status"),
        })
    return out


def cmd_extract(ws: Path, project: Path | None, review_all: bool) -> None:
    graph, src = _load_graph(ws)
    nodes = _nodes(graph)
    reached_sigs = {n.get("view_signature") for n in nodes
                    if n.get("reached") and n.get("view_signature")}

    # Signature groups among FAILED nodes. One signature is one physical screen,
    # so N nodes sharing one means at most 1 of them can be right — the single
    # strongest "landed on the wrong page" signal available, and one a model
    # cannot see from a lone screenshot. Surfaced per item.
    sig_group: dict[str, list[str]] = {}
    for n in nodes:
        if n.get("reached") or not n.get("last_attempt"):
            continue
        sig = n.get("last_attempt_sig") or n.get("view_signature") or ""
        if sig:
            sig_group.setdefault(sig, []).append(n.get("id"))

    items, skipped = [], {}
    for n in nodes:
        nid = n.get("id") or ""
        if n.get("reached") or not n.get("last_attempt"):
            continue
        mode, env = _fail_mode(n), n.get("env_state") or ""
        if not review_all:
            if mode in _SKIP_MODES:
                skipped[mode] = skipped.get(mode, 0) + 1
                continue
            if env in _SKIP_ENV:
                skipped[env] = skipped.get(env, 0) + 1
                continue
            if mode not in _REVIEWABLE:
                skipped[mode or "unknown"] = skipped.get(mode or "unknown", 0) + 1
                continue

        rel = n.get("last_attempt")
        xml, meta, texts = _read_attempt(ws, rel)
        exp = n.get("expected") or {}
        sig = n.get("last_attempt_sig") or n.get("view_signature") or ""
        rivals = [x for x in sig_group.get(sig, []) if x != nid]

        items.append({
            "id": nid,
            "kind": n.get("kind"),
            "label": n.get("label"),
            "declared_at": n.get("declared_at"),
            # --- why it failed ---
            "fail_mode": mode,
            "env_state": env,
            "status": n.get("status"),
            # --- the stored evidence (paths are workspace-relative) ---
            "attempt_dir": rel,
            "screenshot": f"{rel}/screenshot.png",
            "view_tree": f"{rel}/view.xml",
            "landed_focus": n.get("landed_focus"),
            "breadcrumb": meta.get("breadcrumb"),
            "screen_texts": texts[:60],
            "clickable_texts": [
                c.get("text") or c.get("content-desc") or ""
                for c in (meta.get("clickable_elements") or [])
                if (c.get("text") or c.get("content-desc"))
            ][:40],
            # --- what identity was expected, and how trustworthy it was ---
            "expected": exp,
            "expected_is_weak": {
                "no_expected": not exp,
                "no_strong_tokens": not (exp.get("title_any") or []),
                "label_synthetic": bool(n.get("label_synthetic")),
                "inherited_from": n.get("expected_from") or "",
            },
            # --- landing collisions: at most one of these nodes can be right ---
            "landed_signature": sig,
            "same_signature_nodes": rivals,
            "signature_claimed_by_reached_node": sig in reached_sigs,
            # --- gating context the static side already knew ---
            "requires_instance": n.get("requires_instance"),
            "instance_collection": n.get("instance_collection"),
            "required_state": n.get("required_state") or [],
            "inbound_edges": _inbound(graph, nid),
            "source_window": _source_window(project, n.get("declared_at") or ""),
            # ---------------- fill these ----------------
            "verdict": "",          # reached | retry | unreachable
            "evidence": "",         # REQUIRED. see per-verdict rules below
            "evidence_text": "",    # REQUIRED for `reached`: exact on-screen text
            "nav_hint": "",         # for `retry`: how to actually get there
            "preconditions": [],    # for `retry`: what to satisfy first
            "action_override": "",  # for `retry`: corrected gesture
            "note": "",
        })

    # Most-likely-false-negative first: a page WAS captured and identity was
    # merely unproven, versus a hard rejection where we know we were elsewhere.
    order = {"structural": 0, "hint-only": 1, "none": 2, "": 2,
             "overlay-dismissed": 3, "invariant-mismatch": 4,
             "duplicate-signature": 5}
    items.sort(key=lambda it: (order.get(it["fail_mode"], 9), it["id"]))

    out = {
        "source": src.name,
        "instructions": {
            "reached": (
                "The stored capture IS this node's page; local verification was "
                "wrong (unsatisfiable/absent `expected`). REQUIRES "
                "`evidence_text` = text that occurs VERBATIM in the stored "
                "view.xml and identifies THIS page (not a token that would also "
                "appear on its parent or a sibling). apply() re-opens the "
                "view.xml and rejects the verdict if the text is not there."),
            "retry": (
                "Wrong page, but this page exists and is reachable. Give "
                "`nav_hint` (one imperative sentence in the app's own UI "
                "language, naming controls as the UI renders them) and/or "
                "`preconditions`. Re-drive goes through the ORIGINAL strict "
                "verify, so a wrong hint costs one navigation and cannot "
                "fabricate a reach. ONE re-drive per node, ever."),
            "unreachable": (
                "The page does not exist in the built app (commented-out call "
                "site, empty composable body, no call site at all). `evidence` "
                "must cite the file:line proving it."),
            "evidence": (
                "Every verdict needs `evidence` as \"file.ext:NN\". An "
                "untraceable answer is indistinguishable from a guess, and a "
                "confident guess is worse than no answer because it silently "
                "redirects or terminates a node."),
            "leave_blank": "Unsure? Leave `verdict` empty — it is skipped.",
        },
        "counts": {"reviewable": len(items), "skipped": skipped},
        "items": items,
    }
    p = ws / "attempt_triage_worklist.json"
    p.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"attempt_triage extract: {len(items)} reviewable attempt(s) -> {p.name}")
    if skipped:
        print("  skipped (not worth a review): "
              + ", ".join(f"{k}={v}" for k, v in sorted(skipped.items())))
    by = {}
    for it in items:
        by[it["fail_mode"] or "none"] = by.get(it["fail_mode"] or "none", 0) + 1
    print("  by fail_mode: " + ", ".join(f"{k}={v}" for k, v in sorted(by.items())))
    print(f"Fill each item's verdict, save as attempt_triage_answers.json, "
          f"then run: attempt_triage.py apply {ws}")


# --------------------------------------------------------------------------- #
# apply
# --------------------------------------------------------------------------- #
def _write_graph(target: Path, graph: dict) -> None:
    """Write the graph back into whichever file it came from, preserving the
    surrounding crawl_state envelope (visited/phases_done/retried) so a resume
    still works."""
    if target.name == "crawl_state.json":
        data = json.loads(target.read_text(encoding="utf-8"))
        data["graph"] = graph
        body = json.dumps(data, ensure_ascii=False, indent=2)
    else:
        body = json.dumps(graph, ensure_ascii=False, indent=2)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(body, encoding="utf-8")
    tmp.replace(target)

    # Refresh the utg.json export too, so a consumer that reads the export
    # cannot see a graph older than the one we just wrote. The report now
    # prefers crawl_state.json, so this is belt-and-braces rather than the
    # fix — but leaving a stale export on disk next to a newer state file is
    # how the original bug read as "triage did nothing".
    if target.name == "crawl_state.json":
        export = target.parent / "utg.json"
        if export.exists():
            etmp = export.with_suffix(export.suffix + ".tmp")
            etmp.write_text(json.dumps(graph, ensure_ascii=False, indent=2),
                            encoding="utf-8")
            etmp.replace(export)


def cmd_apply(ws: Path) -> None:
    ap = ws / "attempt_triage_answers.json"
    if not ap.exists():
        sys.exit(f"[attempt_triage] {ap.name} not found — run extract, fill it in")
    answers = json.loads(ap.read_text(encoding="utf-8"))
    graph, target = _load_graph(ws)
    by_id = {n.get("id"): n for n in _nodes(graph)}

    promoted, marked, redrive, rejected = [], [], [], []
    already: list[str] = []   # promoted by a previous apply — no-op, not a failure

    for it in answers.get("items") or []:
        nid, verdict = it.get("id"), (it.get("verdict") or "").strip()
        if not verdict:
            continue
        if verdict not in _VERDICTS:
            rejected.append((nid, f"unknown verdict {verdict!r}"))
            continue
        n = by_id.get(nid)
        if n is None:
            rejected.append((nid, "node not in graph"))
            continue
        ev = (it.get("evidence") or "").strip()
        if not _EVIDENCE_RE.search(ev):
            rejected.append((nid, "evidence missing or not file.ext:NN"))
            continue

        if verdict == "reached":
            # Already promoted by an earlier apply of this same answers file?
            # Re-running apply is a normal thing to do (idempotent by design),
            # but the promotion RENAMED _attempts/<slug>/ into the canonical
            # folder, so the evidence gate below would now find no view.xml and
            # report "stored view.xml unreadable" — which reads like a corrupt
            # file when the truth is "this already succeeded". Short-circuit as
            # a no-op instead of failing a gate that has nothing left to check.
            if (n.get("reached") and n.get("verify") == "agent-review"
                    and (n.get("triage") or {}).get("verdict") == "reached"):
                already.append(nid)
                continue
            # Reached by the ENGINE, with a device signal behind it. An
            # agent-review promotion must never overwrite that: the device
            # verify is the stronger evidence, and re-pointing the node at a
            # stored attempt would downgrade it. Say so explicitly rather than
            # silently skipping.
            if n.get("reached") and n.get("verify") not in ("", "agent-review"):
                rejected.append(
                    (nid, f"already reached with device verify "
                          f"{n.get('verify')!r} — not overwriting"))
                continue
            # The one verdict that binds a screenshot to a node. Gate it on the
            # stored view tree itself rather than on the model's assertion.
            txt = (it.get("evidence_text") or "").strip()
            if not txt:
                rejected.append((nid, "reached needs evidence_text"))
                continue
            xml, _meta, _t = _read_attempt(ws, n.get("last_attempt") or "")
            if not xml:
                rejected.append((nid, "stored view.xml unreadable "
                                      "(no attempt capture on disk for this node)"))
                continue
            if txt not in xml:
                rejected.append(
                    (nid, f"evidence_text {txt!r} absent from stored view.xml"))
                continue
            sig = n.get("last_attempt_sig") or n.get("view_signature") or ""
            clash = next((m.get("id") for m in _nodes(graph)
                          if m is not n and m.get("reached")
                          and m.get("view_signature") == sig and sig), None)
            if clash:
                rejected.append(
                    (nid, f"signature already claimed by reached node {clash}"))
                continue

            folder = n.get("slug") or nid.replace(":", "_")
            src_dir, dst_dir = ws / (n.get("last_attempt") or ""), ws / folder
            if src_dir.is_dir():
                if dst_dir.exists():
                    import shutil
                    shutil.rmtree(dst_dir, ignore_errors=True)
                dst_dir.parent.mkdir(parents=True, exist_ok=True)
                src_dir.rename(dst_dir)
            n["reached"] = True
            n["status"] = "confirmed"
            # NOT in utg_graph's _CONFIRMED tuple: no device signal proved this
            # identity, a model read the capture. Reported on its own line so it
            # can never be mistaken for a device-verified arrival.
            n["verify"] = "agent-review"
            n["verify_fail"] = ""
            n["screenshot"] = f"{folder}/screenshot.png"
            n["view_tree"] = f"{folder}/view.xml"
            n["view_signature"] = sig
            n["triage"] = {"verdict": "reached", "evidence": ev,
                           "evidence_text": txt, "note": it.get("note") or ""}
            n.pop("last_attempt", None)
            promoted.append(nid)

        elif verdict == "unreachable":
            n["status"] = "unreachable"
            n["reached"] = False
            n["env_state"] = "triage-dead-code"
            n["triage"] = {"verdict": "unreachable", "evidence": ev,
                           "note": it.get("note") or ""}
            marked.append(nid)

        else:  # retry
            act = (it.get("action_override") or "").strip()
            if act and act not in _GESTURES:
                rejected.append((nid, f"unknown gesture {act!r}"))
                continue
            hint = (it.get("nav_hint") or "").strip()
            pre = it.get("preconditions") or []
            if not hint and not pre:
                rejected.append((nid, "retry needs nav_hint and/or preconditions"))
                continue
            redrive.append({"id": nid, "nav_hint": hint, "preconditions": pre,
                            "action_override": act, "evidence": ev,
                            "note": it.get("note") or ""})
            n["triage"] = {"verdict": "retry", "evidence": ev,
                           "nav_hint": hint, "note": it.get("note") or ""}

    _write_graph(target, graph)
    rp = ws / "attempt_triage_redrive.json"
    rp.write_text(json.dumps({"items": redrive}, ensure_ascii=False, indent=1),
                  encoding="utf-8")

    print(f"attempt_triage apply -> {target.name}")
    print(f"  promoted (agent-review) : {len(promoted)}"
          + (f"  {promoted}" if promoted else ""))
    print(f"  marked unreachable      : {len(marked)}"
          + (f"  {marked}" if marked else ""))
    print(f"  queued for re-drive     : {len(redrive)} -> {rp.name}")
    if already:
        print(f"  already promoted (no-op): {len(already)}  {already}")
    for nid, why in rejected:
        print(f"  REJECTED {nid}: {why}")
    if redrive:
        # The queue is drained by the ENGINE, in a later run — the crawl that
        # produced these attempts has necessarily already exited, so nothing
        # happens until someone starts the engine again. Print the exact command
        # rather than "re-run the crawler": that phrasing left it ambiguous
        # whether the re-drive was automatic, and the queue then sat unconsumed.
        print(f"\n  {len(redrive)} node(s) queued — NOT yet re-driven. The "
              f"P3_triage phase runs inside the engine, so run it now:")
        print("    PYTHONIOENCODING=utf-8 python scripts/crawl_engine.py "
              "--config config.json --mode guided")
        print("  (no --reset: that would discard the queue and every reach so "
              "far. One attempt per node, ever; a node that still fails ends "
              "at triage-retry-exhausted.)")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("extract", help="gather failed-node evidence for review")
    e.add_argument("workspace")
    e.add_argument("--project", default="",
                   help="Android project root, to include source windows")
    e.add_argument("--all", action="store_true",
                   help="also include off-package / paywall / env-locked nodes")
    a = sub.add_parser("apply", help="merge answers under the evidence gates")
    a.add_argument("workspace")
    ns = ap.parse_args()
    ws = Path(ns.workspace)
    if not ws.is_dir():
        sys.exit(f"[attempt_triage] workspace not found: {ws}")
    if ns.cmd == "extract":
        cmd_extract(ws, Path(ns.project) if ns.project else None, ns.all)
    else:
        cmd_apply(ws)


if __name__ == "__main__":
    main()
