#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Self-contained unit tests for slug() injectivity.

  python tests/test_slug_injective.py

App-agnostic: synthetic node ids only.

WHAT REGRESSED AND WHY THIS EXISTS
----------------------------------
slug() names the CAPTURE FOLDER for a node, so it must be injective: two node ids
mapping to one slug means the second node silently overwrites the first's
screenshot and view tree, and both nodes then "have" a capture of one page.

The plain 80-char truncation was not injective for call-site-qualified ids
(`overlay:Name@path/to/File.kt:LINE`). Their distinguishing part is the LINE
NUMBER, which sits at the end of a long source path — exactly what truncation
discards. Two instances declared in the same file therefore collided. Exit 0 = pass.
"""
from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPTS = os.path.dirname(HERE)
sys.path.insert(0, SCRIPTS)

from static_prior import slug  # noqa: E402

FAILS = []


def check(cond, msg):
    print(f"  [{'PASS' if cond else 'FAIL'}] {msg}")
    if not cond:
        FAILS.append(msg)


def main() -> int:
    print("slug() injectivity")

    long_path = "app/src/main/java/com/example/deeply/nested/pkg/feature/SomeScreen.kt"
    a = f"overlay:SharedDialog@{long_path}:100"
    b = f"overlay:SharedDialog@{long_path}:200"
    check(slug(a) != slug(b),
          "two instances in the SAME long-path file get different slugs")
    check(len(slug(a)) <= 80,
          "the slug stays within the 80-char folder-name budget")

    # A whole family in one file must stay pairwise distinct.
    fam = [slug(f"overlay:SharedDialog@{long_path}:{n}") for n in range(50, 60)]
    check(len(set(fam)) == len(fam),
          "ten instances in one file yield ten distinct slugs")

    # READABILITY: the part that identifies the node (file name + line) must
    # survive. The regression was a cut at char 71 that landed inside the
    # boilerplate directory chain, so every overlay under one package rendered as
    # `..._ui_main_folder_` + hash and looked like a corrupted name.
    check("FolderMenuDialog_kt_47" in slug("overlay:YesNoDialog@app/src/main/java/"
                                           "com/example/app/ui/main/folder/"
                                           "FolderMenuDialog.kt:47"),
          "the file name and line number survive a deep source path")
    check("app_src_main_java" not in slug(a),
          "the boilerplate directory chain is dropped, not the identifying tail")

    # Same basename in two directories = two distinct nodes. Dropping the
    # directories makes the readable part identical, so the digest must still
    # separate them even though the compressed name fits in 80 chars.
    c = "overlay:D@app/src/main/java/com/example/ui/a/Screen.kt:10"
    d = "overlay:D@app/src/main/java/com/example/ui/b/Screen.kt:10"
    check(slug(c) != slug(d),
          "same file name in different directories still gets different slugs")

    # Short ids must be untouched (readability, and backwards compatibility with
    # capture folders from earlier runs).
    check(slug("compose-route:SETTINGS") == "route_SETTINGS",
          "a short route id keeps its plain readable slug")
    check(slug("overlay:SomeDialog") == "overlay_SomeDialog",
          "a short overlay id keeps its plain readable slug")
    check(slug("activity:com.example.app.MainActivity") == "activity_MainActivity",
          "an activity id still reduces to its class name")
    check(slug("compose-route:LIST#populated") == "route_LIST_populated",
          "a data-state variant keeps its readable suffix")

    # No filesystem-illegal characters survive, on any id shape.
    for nid in (a, b, "compose-route:X#empty", "mode:MULTI@route/with:colon"):
        s = slug(nid)
        check(not any(c in s for c in ':*?"<>|'),
              f"slug of {nid[:34]!r} contains no illegal path characters")

    # Determinism: same input, same slug across calls.
    check(slug(a) == slug(a), "slug is deterministic")

    print()
    if FAILS:
        print(f"FAILED {len(FAILS)} check(s)")
        return 1
    print("all slug injectivity checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
