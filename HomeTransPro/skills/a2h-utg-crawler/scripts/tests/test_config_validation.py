#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Config validation must fail once, naming every missing field.

  python tests/test_config_validation.py

Pure-function tests, no device/adb. Exit 0 = pass.

WHY THIS EXISTS
---------------
The SKILL's "Minimal config" example omits sections the engine dereferences
unconditionally (`config["anomaly"]`, `config["crawl"]`). Following it produced:

    KeyError: 'anomaly'

...raised from deep inside `CrawlEngine.__init__`, after the workspace had been
created. That message names one field, says nothing about what belongs in it,
and reappears for the NEXT missing section after each edit — one run-edit-rerun
cycle per missing field.

Validation runs before the engine is constructed, so it also protects the
`cfg["crawl"]["max_pages"]` writes in `main()`, which would raise the same way.

Four properties:

  1. a complete config passes
  2. missing sections are reported TOGETHER, not one per run
  3. the message names each field AND what it is for (the part `KeyError` lacks)
  4. `prior.static_utg` is required only in guided mode — bfs has no prior, so
     demanding it would reject a legitimate bfs config
"""

from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

import crawl_engine as ce  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def _full():
    return {
        "app": {"package": "com.x", "app_name": "X"},
        "device": {"type": "adb"},
        "autoglm": {"api_key": "k", "model_name": "autoglm-phone",
                    "base_url": "https://example.invalid"},
        "mode": "guided",
        "prior": {"static_utg": "utg.json"},
        "output": {"workspace": "./o"},
        "crawl": {"max_pages": 10},
        "anomaly": {"auto_dismiss_labels": []},
    }


def _err(cfg, mode=None):
    try:
        ce._validate_config(cfg, mode)
        return None
    except SystemExit as exc:
        return str(exc)


def main() -> int:
    print("complete config")
    check(_err(_full(), "guided") is None, "full guided config passes")
    bfs = _full()
    bfs.pop("prior")
    bfs["mode"] = "bfs"
    check(_err(bfs, "bfs") is None,
          "bfs config without a prior passes (prior is guided-only)")

    print()
    print("the original failure: missing anomaly")
    cfg = _full()
    cfg.pop("anomaly")
    msg = _err(cfg, "guided")
    check(msg is not None, "missing anomaly is rejected")
    check("anomaly" in (msg or ""), "message names the field")
    check("sensitive_terms" in (msg or ""),
          "message says what belongs in it (KeyError could not)")

    print()
    print("all missing fields reported together")
    cfg2 = _full()
    for k in ("anomaly", "crawl", "output"):
        cfg2.pop(k)
    msg2 = _err(cfg2, "guided") or ""
    check(all(k in msg2 for k in ("anomaly", "crawl", "output")),
          "one error lists all three, not one per run")
    check("3 required field" in msg2, "count is stated")

    print()
    print("nested paths and empties")
    cfg3 = _full()
    cfg3["app"].pop("package")
    check("app.package" in (_err(cfg3, "guided") or ""),
          "nested miss reported by dotted path")
    cfg4 = _full()
    cfg4["autoglm"]["api_key"] = ""
    m4 = _err(cfg4, "guided") or ""
    check("autoglm.api_key" in m4 and "empty" in m4,
          "present-but-empty is reported as empty, not silently accepted")

    print()
    print("guided-only requirement")
    cfg5 = _full()
    cfg5.pop("prior")
    check("prior.static_utg" in (_err(cfg5, "guided") or ""),
          "guided without a prior is rejected")
    cfg6 = _full()
    cfg6.pop("prior")
    cfg6["mode"] = "bfs"
    check(_err(cfg6, None) is None,
          "mode read from config when no override is passed")

    print()
    if FAILS:
        print(f"{len(FAILS)} FAILED")
        return 1
    print("all pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
