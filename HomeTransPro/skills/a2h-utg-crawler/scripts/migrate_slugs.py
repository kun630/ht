#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Re-slug an existing crawl workspace after a change to static_prior.slug().

  python migrate_slugs.py <workspace>            # dry run, prints the plan
  python migrate_slugs.py <workspace> --apply    # rename folders + rewrite refs

WHY THIS EXISTS
---------------
slug() names each node's capture folder, and utg.json / crawl_state.json store
that name as a plain string (`slug`, `screenshot`, `view_tree`, attempt paths).
When slug() changes shape, a resumed crawl recomputes the new name, finds no
folder, and re-captures -- silently orphaning every capture taken under the old
name. This walks a workspace, maps old -> new for the nodes whose slug moved,
renames the folders (top level and `_attempts/`), and rewrites the stored
references so a resume picks up where it left off.

App-agnostic: reads node ids from the workspace's own utg.json. Idempotent --
running it twice is a no-op, because the second pass finds no stale slugs.
"""
from __future__ import annotations

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from static_prior import slug  # noqa: E402

REF_FILES = ("utg.json", "crawl_state.json")


def plan(workspace: str) -> dict:
    """old_slug -> new_slug for every node whose stored slug no longer matches."""
    graph = json.loads(
        open(os.path.join(workspace, "utg.json"), encoding="utf-8").read())
    nodes = graph["nodes"] if isinstance(graph.get("nodes"), list) else []
    mapping = {}
    for n in nodes:
        old, nid = n.get("slug"), n.get("id")
        if not old or not nid:
            continue
        new = slug(nid)
        if new != old:
            mapping[old] = new
    return mapping


def main(argv: list) -> int:
    if not argv:
        print(__doc__)
        return 2
    workspace = argv[0]
    apply_ = "--apply" in argv[1:]
    mapping = plan(workspace)
    if not mapping:
        print("nothing to migrate: every stored slug already matches slug()")
        return 0

    # Collision guard: a new name must not already exist as an unrelated folder.
    # Without this, a rename could merge two nodes' captures into one folder.
    for parent in (workspace, os.path.join(workspace, "_attempts")):
        if not os.path.isdir(parent):
            continue
        for old, new in mapping.items():
            src, dst = os.path.join(parent, old), os.path.join(parent, new)
            if os.path.isdir(src) and os.path.exists(dst):
                print(f"ABORT: {dst} already exists; refusing to merge captures")
                return 1

    renames = []
    for parent in (workspace, os.path.join(workspace, "_attempts")):
        if not os.path.isdir(parent):
            continue
        for old, new in mapping.items():
            src = os.path.join(parent, old)
            if os.path.isdir(src):
                renames.append((src, os.path.join(parent, new)))

    print(f"{len(mapping)} node(s) re-slugged, {len(renames)} folder(s) to rename")
    for old, new in sorted(mapping.items()):
        print(f"  {old}\n    -> {new}")

    if not apply_:
        # ASCII only in printed output: this runs under a GBK console on Windows,
        # where a non-ASCII character in a print() either mojibakes or raises.
        print("\ndry run - pass --apply to rename folders and rewrite references")
        return 0

    for src, dst in renames:
        os.rename(src, dst)
    print(f"renamed {len(renames)} folder(s)")

    # Rewrite stored references textually. Each old slug ends in an 8-hex digest
    # of the full node id, so it is unique within the file and cannot collide
    # with unrelated text.
    for fname in REF_FILES:
        path = os.path.join(workspace, fname)
        if not os.path.exists(path):
            continue
        text = open(path, encoding="utf-8").read()
        hits = sum(text.count(old) for old in mapping)
        for old, new in mapping.items():
            text = text.replace(old, new)
        open(path, "w", encoding="utf-8").write(text)
        print(f"rewrote {hits} reference(s) in {fname}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
