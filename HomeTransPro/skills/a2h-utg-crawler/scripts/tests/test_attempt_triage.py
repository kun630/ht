#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained tests for attempt_triage's gates and for the verify_fail field.

  python tests/test_attempt_triage.py

App-agnostic: every token below is a synthetic placeholder ("TOKEN_TITLE",
"NODE_A"), not any real app's wording or node ids.

WHY THIS EXISTS
---------------
Two distinct regressions are locked here.

1. `attach_capture` used to write `verify = mode if reached else ""`, discarding
   the REJECTION mode of every failed node. The report's candidate/mismatch
   buckets key off that field, so they read 0 even on a run where all 48
   failures kept an attempt capture on disk — the operator saw "0 candidates"
   and had no reason to look in `_attempts/`. `verify_fail` carries the mode
   without ever letting a rejection read as a confirmation.

2. `attempt_triage`'s `reached` verdict is the ONLY path that binds a stored
   screenshot into a node folder, which is exactly the failure mode
   `_promote_capture` was introduced to prevent (a wrong page bound to a node
   reads as success, which is worse than an honest miss). So its gate must be
   MECHANICAL, not declarative: the quoted `evidence_text` has to occur verbatim
   in the stored view.xml, which apply() re-opens and checks. A model asserting
   "yes this is the page" is not sufficient on its own.

The CEILING half matters as much as the floor: over-acceptance is the recurring
failure mode in this toolchain, and a model asked "did navigation succeed?"
leans toward yes. Every rejection case below is a ceiling test.

Exit 0 = pass.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from utg_graph import UTG  # noqa: E402

TRIAGE = os.path.join(SCRIPTS, "attempt_triage.py")
FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def xml_with(*texts):
    nodes = "".join(f'<node text="{t}" class="android.view.View" />' for t in texts)
    return f'<?xml version="1.0"?><hierarchy>{nodes}</hierarchy>'


# --------------------------------------------------------------------------- #
def test_verify_fail_field():
    print("attach_capture: rejection mode survives as verify_fail")
    u = UTG()
    for n in ("NODE_A", "NODE_B"):
        u.g.add_node(n, kind="compose-route")
    u.attach_capture("NODE_A", signature="s1", focus="f", screenshot="x",
                     view_tree="y", reached=False, verify="structural")
    u.attach_capture("NODE_B", signature="s2", focus="f", screenshot="x",
                     view_tree="y", reached=True, verify="focus-class")
    a, b = u.g.nodes["NODE_A"], u.g.nodes["NODE_B"]
    check(a["verify"] == "",
          "a FAILED node's `verify` stays empty (a rejection is not a confirmation)")
    check(a["verify_fail"] == "structural",
          "a FAILED node's rejection mode is preserved in `verify_fail`")
    check(b["verify"] == "focus-class" and b["verify_fail"] == "",
          "a REACHED node keeps `verify` and has empty `verify_fail`")

    s = u.reconcile_stats()
    check(s["candidate_captures"] == 1,
          "candidate_captures counts the failed node (was 0 before verify_fail)")
    check(s["by_fail_mode"] == {"structural": 1},
          "by_fail_mode reports the rejection mode for routing triage")

    # agent-review is reached but deliberately NOT high-confidence: no device
    # signal proved identity. If it ever enters _CONFIRMED, an agent's judgement
    # becomes indistinguishable from a focus-class match in the headline number.
    u.g.add_node("NODE_C", kind="compose-route")
    u.attach_capture("NODE_C", signature="s3", focus="f", screenshot="x",
                     view_tree="y", reached=True, verify="agent-review")
    s = u.reconcile_stats()
    check(s["agent_review"] == 1, "agent_review is counted on its own line")
    check(s["reached_high_conf"] == 1,
          "agent-review is EXCLUDED from high-confidence (only NODE_B counts)")


# --------------------------------------------------------------------------- #
def _mk_ws(tmp: str) -> str:
    """A minimal workspace: one failed node with a stored attempt capture."""
    ws = os.path.join(tmp, "ws")
    att = os.path.join(ws, "_attempts", "route_A")
    os.makedirs(att)
    with open(os.path.join(att, "view.xml"), "w", encoding="utf-8") as f:
        f.write(xml_with("TOKEN_TITLE", "TOKEN_ROW"))
    with open(os.path.join(att, "meta.json"), "w", encoding="utf-8") as f:
        json.dump({"reached": False, "breadcrumb": "TOKEN_TAP"}, f)
    open(os.path.join(att, "screenshot.png"), "wb").close()

    graph = {
        "directed": True, "multigraph": True, "graph": {},
        "nodes": [{
            "id": "compose-route:A", "kind": "compose-route", "label": "A",
            "slug": "route_A", "reached": False, "status": "unreachable",
            "verify": "", "verify_fail": "structural", "env_state": "",
            "declared_at": "src/A.kt:10",
            "last_attempt": "_attempts/route_A",
            "last_attempt_sig": "pkg/Act|deadbeef",
            "expected": {"title_any": ["TOKEN_WRONG"]},
        }],
        "links": [],
    }
    with open(os.path.join(ws, "crawl_state.json"), "w", encoding="utf-8") as f:
        json.dump({"version": 2, "mode": "guided", "graph": graph,
                   "visited": ["compose-route:A"], "phases_done": ["P0"],
                   "content_populated": True, "retried": ["compose-route:A"]}, f)
    return ws


def _run(ws: str, *args) -> str:
    r = subprocess.run([sys.executable, TRIAGE, *args, ws],
                       capture_output=True, text=True, encoding="utf-8",
                       env={**os.environ, "PYTHONUTF8": "1",
                            "PYTHONIOENCODING": "utf-8"})
    return (r.stdout or "") + (r.stderr or "")


def _answer(ws: str, **fields) -> str:
    wl = json.load(open(os.path.join(ws, "attempt_triage_worklist.json"),
                        encoding="utf-8"))
    wl["items"][0].update(fields)
    with open(os.path.join(ws, "attempt_triage_answers.json"), "w",
              encoding="utf-8") as f:
        json.dump(wl, f, ensure_ascii=False)
    return _run(ws, "apply")


def _node(ws: str) -> dict:
    d = json.load(open(os.path.join(ws, "crawl_state.json"), encoding="utf-8"))
    return d["graph"]["nodes"][0]


def test_extract():
    print("\nattempt_triage extract: gathers the stored evidence")
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        out = _run(ws, "extract")
        check("1 reviewable" in out, "the failed node with an attempt is listed")
        wl = json.load(open(os.path.join(ws, "attempt_triage_worklist.json"),
                            encoding="utf-8"))
        it = wl["items"][0]
        check("TOKEN_TITLE" in (it.get("screen_texts") or []),
              "on-screen texts are extracted from the stored view.xml")
        check(it["fail_mode"] == "structural",
              "the rejection mode is surfaced (routing key for review order)")
        check(it["expected"]["title_any"] == ["TOKEN_WRONG"],
              "the expected block that failed is shown, so a bad token is visible")


def test_reached_gate():
    print("\nattempt_triage apply: the `reached` gate is mechanical")
    # ACCEPT: quoted text really is in the stored view tree.
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="reached", evidence="src/A.kt:10",
                      evidence_text="TOKEN_TITLE")
        n = _node(ws)
        check("promoted (agent-review) : 1" in out, "a well-evidenced reach is accepted")
        check(n["reached"] is True and n["status"] == "confirmed",
              "the node flips to reached/confirmed")
        check(n["verify"] == "agent-review",
              "verify records agent-review, never a device mode")
        check(n["screenshot"] == "route_A/screenshot.png",
              "the capture is promoted into the canonical node folder")
        check(os.path.isdir(os.path.join(ws, "route_A")),
              "the promoted folder exists on disk")
        check("last_attempt" not in n, "last_attempt is cleared once promoted")

    # REJECT: the model's quoted text is NOT in the view tree. This is the
    # ceiling — it is the only thing standing between a confident wrong answer
    # and a wrong screenshot bound to a node.
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="reached", evidence="src/A.kt:10",
                      evidence_text="TOKEN_NOT_ON_SCREEN")
        check("REJECTED" in out and "absent from stored view.xml" in out,
              "a reach whose evidence_text is absent from the view tree is REJECTED")
        check(_node(ws)["reached"] is False,
              "the rejected node is left untouched (still not reached)")

    # REJECT: no evidence_text at all.
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="reached", evidence="src/A.kt:10")
        check("needs evidence_text" in out,
              "a reach with no evidence_text is REJECTED")


def test_other_gates():
    print("\nattempt_triage apply: evidence / verdict / gesture gates")
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="unreachable", evidence="")
        check("evidence missing or not file.ext:NN" in out,
              "any verdict without file:line evidence is REJECTED")

    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="TELEPORT", evidence="src/A.kt:10")
        check("unknown verdict" in out, "an unknown verdict is REJECTED")

    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="retry", evidence="src/A.kt:10",
                      nav_hint="TOKEN_HINT", action_override="quadruple_tap")
        check("unknown gesture" in out, "an unknown gesture override is REJECTED")

    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="retry", evidence="src/A.kt:10")
        check("needs nav_hint and/or preconditions" in out,
              "a retry with neither hint nor preconditions is REJECTED "
              "(it would just replay the path that already failed)")

    # A retry writes to its own file and does NOT touch reach state — the
    # re-drive still goes through the original strict verify.
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="retry", evidence="src/A.kt:10",
                      nav_hint="TOKEN_HINT", action_override="long_press")
        rd = json.load(open(os.path.join(ws, "attempt_triage_redrive.json"),
                            encoding="utf-8"))
        check(len(rd["items"]) == 1 and rd["items"][0]["nav_hint"] == "TOKEN_HINT",
              "an accepted retry is queued in attempt_triage_redrive.json")
        check(_node(ws)["reached"] is False,
              "a retry never marks the node reached (the device still decides)")

    # unreachable: terminal, with the citation kept for review.
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        _answer(ws, verdict="unreachable", evidence="src/A.kt:10",
                note="TOKEN_NOTE")
        n = _node(ws)
        check(n["status"] == "unreachable" and n["env_state"] == "triage-dead-code",
              "an evidenced unreachable verdict is recorded as terminal dead code")
        check(n["triage"]["evidence"] == "src/A.kt:10",
              "the citation is stored on the node for later review")


def test_envelope_preserved():
    print("\nattempt_triage apply: resume bookkeeping is not clobbered")
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        _answer(ws, verdict="reached", evidence="src/A.kt:10",
                evidence_text="TOKEN_ROW")
        d = json.load(open(os.path.join(ws, "crawl_state.json"), encoding="utf-8"))
        check(d.get("visited") == ["compose-route:A"]
              and d.get("phases_done") == ["P0"]
              and d.get("content_populated") is True
              and d.get("retried") == ["compose-route:A"],
              "visited/phases_done/content_populated/retried all survive the "
              "write-back (a clobbered envelope would break every resume)")


def test_blank_verdict_is_noop():
    print("\nattempt_triage apply: an unfilled item changes nothing")
    with tempfile.TemporaryDirectory() as tmp:
        ws = _mk_ws(tmp)
        _run(ws, "extract")
        out = _answer(ws, verdict="")
        before = "promoted (agent-review) : 0"
        check(before in out, "a blank verdict is skipped, not guessed at")
        check(_node(ws)["reached"] is False, "the node is left exactly as it was")


def main() -> int:
    if not os.path.exists(TRIAGE):
        print(f"missing {TRIAGE}")
        return 1
    test_verify_fail_field()
    test_extract()
    test_reached_gate()
    test_other_gates()
    test_envelope_preserved()
    test_blank_verdict_is_noop()
    print()
    if FAILS:
        print(f"FAILED {len(FAILS)} check(s)")
        for m in FAILS:
            print(f"  - {m}")
        return 1
    print("all attempt_triage checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
