#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""`crawl.nonroot_tokens` is config-driven, and apply() will not accept a token
the app never renders.

These tokens are the APP's OWN on-screen strings, in whatever language its
resources use, so a hard-coded table can only ever be generic English and fails
silently on a localized app — the crawl still runs, just with every node starting
one screen deep inside a restored overlay. Hence: engine reads config, and the
per-app list is produced by nonroot_tokens.py under an evidence gate.

The gate: a token must occur verbatim in the static UTG's identity text or edge
labels. A model cannot invent a string the app does not render.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))

from crawl_engine import _DEFAULT_NONROOT_TOKENS  # noqa: E402

# ── the shared default must stay app-agnostic ────────────────────────────────
# Any CJK (or other app-specific) wording here means someone extended the shared
# table with one app's strings instead of using the config key.
for tok in _DEFAULT_NONROOT_TOKENS:
    assert tok.isascii(), (
        f"shared default carries app-specific wording {tok!r} — an app's own "
        f"strings belong in crawl.nonroot_tokens, not in this table")

# ── apply() gate: invented strings are rejected, real ones accepted ──────────
utg = {
    "nodes": [
        {"id": "overlay:Panel", "kind": "sheet",
         "expected": {"title_any": ["扫一扫返回上层", "音频信息"]}},
        {"id": "compose-route:HOME", "kind": "compose-route",
         "expected": {"title_any": ["首页"]}},
    ],
    "links": [{"source": "compose-route:HOME", "target": "overlay:Panel",
               "args": {"label": "展开"}}],
}

with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    ws = td / "ws"
    ws.mkdir()
    utg_path = td / "utg.json"
    utg_path.write_text(json.dumps(utg, ensure_ascii=False), encoding="utf-8")
    cfg_path = td / "config.json"
    cfg_path.write_text(json.dumps({
        "app": {"app_name": "T"},
        "output": {"workspace": str(ws)},
        "prior": {"static_utg": str(utg_path)},
        "crawl": {},
    }, ensure_ascii=False), encoding="utf-8")

    answers = {"rows": [
        # real identity text -> accepted
        {"node": "overlay:Panel", "transient": True, "tokens": ["音频信息"]},
        # never rendered by the app -> rejected by the gate
        {"node": "overlay:Ghost", "transient": True, "tokens": ["模型编造的字符串"]},
        # transient=false -> ignored even though the token IS real
        {"node": "compose-route:HOME", "transient": False, "tokens": ["首页"]},
    ]}
    (ws / "nonroot_tokens_answers.json").write_text(
        json.dumps(answers, ensure_ascii=False), encoding="utf-8")

    r = subprocess.run(
        [sys.executable, str(HERE / "nonroot_tokens.py"), "apply", str(cfg_path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert r.returncode == 0, r.stderr

    got = json.loads(cfg_path.read_text(encoding="utf-8"))["crawl"]["nonroot_tokens"]
    assert got == ["音频信息"], got
    assert "模型编造的字符串" in (r.stderr or ""), r.stderr

    # ── extract writes a worklist listing only transient-CAPABLE kinds ───────
    # A compose-route is a destination, not an overlay: backing out of a real page
    # would walk the crawl out of the app, so its title must never be offered.
    r2 = subprocess.run(
        [sys.executable, str(HERE / "nonroot_tokens.py"), "extract", str(cfg_path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace")
    assert r2.returncode == 0, r2.stderr
    wl = json.loads((ws / "nonroot_tokens_worklist.json").read_text(encoding="utf-8"))
    nodes = {row["node"] for row in wl["rows"]}
    assert nodes == {"overlay:Panel"}, nodes

print("ok")
