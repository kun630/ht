"""Regression: dyn:NNN ids must never collide across a resume.

The counter used to live on the UTG instance (`self._dyn_counter`), but
`UTG.from_data()` builds a fresh object on every resume and the persisted state
carries no counter field — so numbering restarted at 001 each run.
`g.add_node("dyn:001", ...)` does not raise in networkx; it OVERWRITES the
existing node's attributes, so a resumed run silently rebound an earlier page's
node (label / signature / screenshot) to a DIFFERENT page while its in-edges kept
pointing at it. That is a wrong page bound to a node that reads as success.

These asserts lock the fix: the counter is derived from the ids present in the
graph, so a new mint always lands past whatever already exists.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from utg_graph import UTG  # noqa: E402

_fails = []


def check(cond, msg):
    if cond:
        print(f"  [PASS] {msg}")
    else:
        print(f"  [FAIL] {msg}")
        _fails.append(msg)


def mint(u, title, sig):
    return u.add_dynamic_node(sig, title=title, focus="f",
                              screenshot="", view_tree="")


# ---- 1. fresh graph numbers from 001 ---------------------------------- #
u = UTG()
u.init_reconcile_fields()
check(mint(u, "a", "s|1") == "dyn:001", "a fresh graph mints dyn:001")
check(mint(u, "b", "s|2") == "dyn:002", "the next mint is dyn:002")

# ---- 2. THE BUG: a resume must not reuse an existing id --------------- #
data = u.to_data() if hasattr(u, "to_data") else u.to_node_link()
u2 = UTG.from_data(data)
u2.init_reconcile_fields()
check(u2._dyn_counter == 2,
      "after resume the counter is derived from the graph (2), not reset to 0")
nid = mint(u2, "c", "s|3")
check(nid == "dyn:003",
      f"the first mint after a resume is dyn:003, not a collision (got {nid})")

# ---- 3. the earlier nodes keep their own identity -------------------- #
labels = {n: d.get("label") for n, d in u2.g.nodes(data=True)
          if str(n).startswith("dyn:")}
check(labels.get("dyn:001") == "a",
      "dyn:001 still describes its original page after the resume")
check(labels.get("dyn:002") == "b",
      "dyn:002 still describes its original page after the resume")
check(len(labels) == 3, f"three distinct dyn nodes exist (got {len(labels)})")
check(u2.g.nodes["dyn:001"]["view_signature"] == "s|1",
      "dyn:001's runtime signature was not overwritten")

# ---- 4. repeated resumes keep advancing ------------------------------ #
cur = u2
for expected in ("dyn:004", "dyn:005", "dyn:006"):
    d = cur.to_data() if hasattr(cur, "to_data") else cur.to_node_link()
    cur = UTG.from_data(d)
    cur.init_reconcile_fields()
    got = mint(cur, expected, "s|" + expected)
    check(got == expected,
          f"resume #{expected[-1]} mints {expected} (got {got})")

# ---- 5. a gap in the id sequence does not cause reuse ---------------- #
u3 = UTG.from_data(cur.to_data() if hasattr(cur, "to_data") else cur.to_node_link())
u3.init_reconcile_fields()
u3.g.remove_node("dyn:002")          # a fold removed a duplicate mid-sequence
got = mint(u3, "after-fold", "s|gap")
check(got == "dyn:007",
      f"after a fold removed dyn:002, the next mint is still past the max "
      f"(dyn:007), not the freed dyn:002 (got {got})")

print()
if _fails:
    print(f"{len(_fails)} FAILED")
    sys.exit(1)
print("all dyn-counter resume checks passed")
