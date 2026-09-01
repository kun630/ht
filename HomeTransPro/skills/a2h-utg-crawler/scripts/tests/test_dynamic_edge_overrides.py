#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UTG.add_dynamic_edge() defaults must be OVERRIDABLE by the caller.

  python tests/test_dynamic_edge_overrides.py

Pure-function tests, no device/adb. Exit 0 = pass.

WHY THIS EXISTS
---------------
`add_dynamic_edge` spelled its attributes as literal kwargs to `g.add_edge`
while also forwarding `**extra`:

    self.g.add_edge(src, dst, key=key, ..., status="dynamic-only", **extra)

Python raises before the call when both supply the same name:

    TypeError: add_edge() got multiple values for keyword argument 'status'

The caller that needs the override is `_bounded_explore`: when `detect_anomaly`
reports `sensitive`, it records the tap as an edge to `__sensitive__` with
`status="blocked"`. That edge IS blocked rather than dynamic-only — the crawler
refused to walk a login/payment flow — so the override is the correct intent and
the signature could not express it.

Same failure shape as `node_attrs` (see test_node_attrs_writable.py): the
exception lands on the code path whose only job is to record a refusal honestly.
Measured on a login-walled app: guided crawl raised at node 10/50 the first time
a sensitive flow was detected, losing both the `blocked` edge and the run.

`status` is only the name that happened to collide first — the test pins the
general property (every default overridable) so the next added default does not
reintroduce it.
"""

from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from utg_graph import UTG  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def _edge(utg, src, dst, key):
    return utg.g.edges[src, dst, key]


def main() -> int:
    print("defaults apply when caller overrides nothing")
    utg = UTG()
    k = utg.add_dynamic_edge("activity:HOME", "dyn:001",
                             action="tap", label="row0")
    d = _edge(utg, "activity:HOME", "dyn:001", k)
    check(d.get("status") == "dynamic-only", "status defaults to dynamic-only")
    check(d.get("provenance") == "dynamic", "provenance defaults to dynamic")
    check(d.get("mechanism") == "dynamic-tap", "mechanism follows action")
    check(d.get("args") == {"label": "row0"}, "label lands in args")
    check(d.get("confidence") == 1.0, "confidence defaults to 1.0")

    print()
    print("status override — the sensitive-flow edge (the original crash)")
    utg2 = UTG()
    utg2.ensure_sentinel("__sensitive__")
    try:
        k2 = utg2.add_dynamic_edge("activity:LoginCode", "__sensitive__",
                                   action="tap", label="登录",
                                   status="blocked")
        raised = None
    except TypeError as exc:                 # the original bug surfaced here
        k2, raised = None, exc
    check(raised is None,
          f"status='blocked' does not raise TypeError (got {raised!r})")
    if k2 is not None:
        d2 = _edge(utg2, "activity:LoginCode", "__sensitive__", k2)
        check(d2.get("status") == "blocked",
              "caller's status wins over the default")
        check(d2.get("provenance") == "dynamic",
              "untouched defaults still applied alongside the override")

    print()
    print("every default is overridable, not just status")
    for field, value in (("mechanism", "dynamic-longpress"),
                         ("provenance", "dynamic-triage"),
                         ("trigger", "onClick@Foo.java:1"),
                         ("guard", {"kind": "login"}),
                         ("confidence", 0.5),
                         ("args", {"label": "x", "note": "n"})):
        u = UTG()
        try:
            key = u.add_dynamic_edge("a", "b", action="tap", label="l",
                                     **{field: value})
            got = _edge(u, "a", "b", key).get(field)
            ok, err = got == value, None
        except TypeError as exc:
            ok, err = False, exc
        check(ok, f"{field} overridable"
                  + (f" (raised {type(err).__name__})" if err else ""))

    print()
    print("key is unaffected by overrides")
    u2 = UTG()
    ka = u2.add_dynamic_edge("a", "b", action="tap", label="same")
    u3 = UTG()
    kb = u3.add_dynamic_edge("a", "b", action="tap", label="same",
                             status="blocked")
    check(ka == kb, "edge key derives from action+label only")

    print()
    if FAILS:
        print(f"{len(FAILS)} FAILED")
        return 1
    print("all pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
