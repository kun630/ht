#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""One engine per workspace: engine.lock must reject a live second engine.

  python tests/test_workspace_lock.py

Pure-function tests, no device/adb. Exit 0 = pass.

WHY THIS EXISTS
---------------
Two engines sharing one workspace corrupt it in a way that reads as success.
They drive the same device — interrupting each other's navigation mid-sequence —
and both atomically commit `crawl_state.json`, so each overwrites the other's
`visited` set. The visible artifact is a `route_*/` folder named after one page
holding a screenshot of whichever page the OTHER engine had navigated to: the
failure SKILL.md rule 9 calls worse than a missing page, because it reads as
resolved.

Measured: two engines shared a workspace for 15 minutes before the overlap was
noticed. Nothing errored, the run reported plausible progress, and every number
it produced had to be discarded. The trigger was a background command ending in
`| tee`, which reports the PIPELINE's exit while python keeps running — so the
first engine looked finished when it was not. No amount of care at the call site
fixes that reliably; the workspace itself has to refuse.

Four properties:

  1. a free workspace is acquired, and the lock records OUR pid
  2. a lock held by a LIVE pid is fatal (SystemExit), not a warning
  3. a lock left by a DEAD pid is reclaimed — otherwise any hard kill strands
     the workspace and forces `--reset`, discarding the completed nodes a
     resume exists to keep
  4. release removes only our own lock, and is idempotent
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

import crawl_engine as ce  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


class Lockable(ce.CrawlEngine):
    """Only the lock machinery — no device, no config, no state loading."""

    def __init__(self, workspace: Path):
        self.workspace = Path(workspace).resolve()
        self.workspace.mkdir(parents=True, exist_ok=True)


def _dead_pid() -> int:
    """A pid that is almost certainly not running."""
    for cand in (999999, 999998, 424242):
        if not ce.CrawlEngine._pid_alive(cand):
            return cand
    return 999999


def main() -> int:
    print("liveness probe")
    check(ce.CrawlEngine._pid_alive(os.getpid()),
          "our own pid reads as alive")
    check(not ce.CrawlEngine._pid_alive(_dead_pid()),
          "an unused pid reads as not alive")
    check(not ce.CrawlEngine._pid_alive(0), "pid 0 is not alive")
    check(not ce.CrawlEngine._pid_alive(-1), "negative pid is not alive")

    with tempfile.TemporaryDirectory() as td:
        ws = Path(td) / "ws"

        print()
        print("acquire on a free workspace")
        e1 = Lockable(ws)
        e1._acquire_workspace_lock()
        lock = ws / "engine.lock"
        check(lock.exists(), "engine.lock created")
        rec = json.loads(lock.read_text(encoding="utf-8"))
        check(rec.get("pid") == os.getpid(), "lock records our pid")
        check(bool(rec.get("started")), "lock records a start time")

        print()
        print("second engine, lock held by a LIVE pid -> fatal")
        e2 = Lockable(ws)
        # Same pid would be treated as re-entry, so simulate a different live
        # process by rewriting the record with a pid we know is alive.
        live_other = os.getppid() if ce.CrawlEngine._pid_alive(os.getppid()) \
            else os.getpid()
        lock.write_text(json.dumps({"pid": live_other, "started": "x"}),
                        encoding="utf-8")
        if live_other == os.getpid():
            print("      (no live sibling pid available; skipping)")
        else:
            try:
                e2._acquire_workspace_lock()
                raised = None
            except SystemExit as exc:
                raised = exc
            check(raised is not None,
                  "SystemExit raised when a live engine owns the workspace")
            check("already owned" in str(raised),
                  "message names the conflict")
            check(str(live_other) in str(raised),
                  "message names the occupying pid so it can be stopped")
            still = json.loads(lock.read_text(encoding="utf-8"))
            check(still.get("pid") == live_other,
                  "the refused engine did NOT steal the lock")

        print()
        print("lock left by a DEAD pid -> reclaimed")
        dead = _dead_pid()
        lock.write_text(json.dumps({"pid": dead, "started": "y"}),
                        encoding="utf-8")
        e3 = Lockable(ws)
        try:
            e3._acquire_workspace_lock()
            raised3 = None
        except SystemExit as exc:
            raised3 = exc
        check(raised3 is None,
              f"stale lock is not fatal (got {raised3!r})")
        check(json.loads(lock.read_text(encoding="utf-8")).get("pid")
              == os.getpid(),
              "stale lock is taken over by us")

        print()
        print("corrupt lock file -> reclaimed, not fatal")
        lock.write_text("{not json", encoding="utf-8")
        e4 = Lockable(ws)
        try:
            e4._acquire_workspace_lock()
            raised4 = None
        except SystemExit as exc:
            raised4 = exc
        check(raised4 is None, "unparsable lock does not stop a run")

        print()
        print("release")
        e4.release_workspace_lock()
        check(not lock.exists(), "our lock is removed on release")
        e4.release_workspace_lock()
        check(True, "second release is a no-op (no raise)")

        print()
        print("release does not remove someone else's lock")
        e5 = Lockable(ws)
        e5._acquire_workspace_lock()
        other = _dead_pid()
        lock.write_text(json.dumps({"pid": other, "started": "z"}),
                        encoding="utf-8")
        e5.release_workspace_lock()
        check(lock.exists(), "a lock owned by another pid is left in place")

    print()
    if FAILS:
        print(f"{len(FAILS)} FAILED")
        return 1
    print("all pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
