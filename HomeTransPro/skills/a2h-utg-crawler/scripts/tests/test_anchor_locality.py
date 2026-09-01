"""Regression: a semantic-nav anchor must exist somewhere the crawler can see.

An inbound edge label names a control that renders on that edge's SOURCE page
and nowhere else. Handing such a label to a GLOBAL semantic search when its
source page was never reached sends the model hunting a phrase that is only on
a screen it has not visited. Measured on SuvineMusicX: `compose-route:SKY`'s
anchor 安全防护 is a perfectly good label from DevScreen, but `compose-route:DEV`
was never reached, so 4 full-ceiling sessions were spent looking for it in menus
and settings. Total waste that run: 19 sessions across 6 such phrases.

NOT tested here, deliberately, because it must never be implemented: rejecting an
anchor because "this text was never observed on the device". That is circular —
a correct label for a page we have not reached yet looks exactly the same
(measured: 88 of 112 unreached nodes had an identity token, only 32 of those had
appeared on screen). Locality is a GRAPH property known at nav time; observation
is not. See SKILL.md.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import networkx as nx  # noqa: E402
from static_prior import StaticPrior  # noqa: E402

_fails = []


def check(cond, msg):
    if cond:
        print(f"  [PASS] {msg}")
    else:
        print(f"  [FAIL] {msg}")
        _fails.append(msg)


def build_prior():
    """home -> mid -> deep, plus an unrelated branch. Labels are CJK so the
    existing CJK preference in best_inbound_label applies."""
    g = nx.MultiDiGraph()
    for n in ("home", "mid", "deep", "orphan"):
        g.add_node(n, kind="compose-route", label=n, expected={})
    g.add_edge("home", "mid", args={"label": "中间页"})
    g.add_edge("mid", "deep", args={"label": "深层入口"})
    g.add_edge("mid", "orphan", args={"label": "孤儿入口"})
    p = StaticPrior.__new__(StaticPrior)
    p.g = g
    p.cp = None
    p._strings = {}
    p._cjk_app = True
    p._root = "home"          # `root` is a read-only property over _root
    return p


p = build_prior()

# ---- 1. locality gate on the shortest-path branch --------------------------- #
check(p.best_inbound_label("deep") == "深层入口",
      "with no reached_ids, the path-parent label is returned (old behaviour)")
check(p.best_inbound_label("deep", reached_ids={"home", "mid"}) == "深层入口",
      "when the label's source page IS reached, the anchor is used")
check(p.best_inbound_label("deep", reached_ids={"home"}) is None,
      "when the label's source page is NOT reached, the anchor is declined")
check(p.best_inbound_label("deep", reached_ids=set()) is None,
      "an empty reached set declines every anchor")

# Clause 2 — the one that keeps this from being over-strict. A menu overlay
# routinely fails its OWN identity check while the crawler demonstrably passed
# through it: that is how the pages behind it were reached. Testing only
# "parent is reached" withdrew the anchors of 11 nodes that had reached fine.
check(p.best_inbound_label("deep", reached_ids={"home", "orphan"}) == "深层入口",
      "an UNREACHED parent still counts as seen when another of its children "
      "was reached (its controls must have rendered to get there)")
check(p._page_was_seen("mid", {"orphan"}) is True,
      "_page_was_seen accepts sibling evidence")
check(p._page_was_seen("mid", {"home"}) is False,
      "_page_was_seen rejects a page with neither itself nor any child reached")
check(p._page_was_seen("mid", None) is True,
      "_page_was_seen with reached_ids=None is an opt-out, not a rejection")
check(p._page_was_seen("no_such_node", {"home"}) is False,
      "an unknown page id is not silently treated as seen")

# ---- 2. backward compatibility --------------------------------------------- #
for nid in ("mid", "deep", "orphan"):
    check(p.best_inbound_label(nid) == p.best_inbound_label(nid, reached_ids=None),
          f"omitting reached_ids is identical to passing None ({nid})")

# ---- 3. anchor-tier step budgets ------------------------------------------- #
from autoglm_nav import AutoGLMNavigator  # noqa: E402

nav = AutoGLMNavigator.__new__(AutoGLMNavigator)
nav.max_steps = 15
a = nav._steps_for_anchor("anchor")
i = nav._steps_for_anchor("identity")
d = nav._steps_for_anchor("derived")
check(a is None, "the strongest tier keeps the configured ceiling (None)")
check(i is not None and d is not None, "weaker tiers declare a real budget")
check(i > d, f"identity budget ({i}) is larger than derived ({d})")
check(d < nav.max_steps, f"derived budget ({d}) is below the ceiling (15)")
check(nav._steps_for_anchor("nonsense") is None,
      "an unknown tier falls back to the ceiling rather than a tiny budget")

# the clamp-order trap that _steps_for_hops already hit once
nav.max_steps = 2
check(nav._steps_for_anchor("identity") == 2,
      "a project that configured a ceiling of 2 is not RAISED to the tier default")
check(nav._steps_for_anchor("derived") == 2,
      "the configured ceiling is an absolute upper bound for every tier")

# The budget must be WIRED to the call, not merely computable — spy on _run.
# Without this, reverting the `self._run(prompt, self._steps_for_anchor(...))`
# wiring leaves every assert above green while the ceiling is spent in full.
nav.max_steps = 15
nav.app_name = "TestApp"
spent = []
nav._run = lambda prompt, max_steps=None: (spent.append(max_steps), True)[1]
nav.navigate_to_semantic("找个东西", anchor_tier="derived")
nav.navigate_to_semantic("找个东西", anchor_tier="identity")
nav.navigate_to_semantic("找个东西")
check(spent == [4, 6, None],
      f"navigate_to_semantic passes each tier's budget to _run (got {spent})")

# ---- 4. repeat suppression is per NODE, not per phrase --------------------- #
# Drives the REAL _semantic_navigate. A local re-implementation of the same
# bookkeeping would pass no matter what the engine does, and so would lock
# nothing — the whole point of this file.
from crawl_engine import GuidedCrawlEngine  # noqa: E402

shared = "为保证软件的正常运行"          # one phrase, two owners (measured shape)

eng = GuidedCrawlEngine.__new__(GuidedCrawlEngine)
eng._failed_semantic = {}
eng.prior = build_prior()
eng.utg = type("U", (), {"g": nx.MultiDiGraph()})()   # nothing reached
attempts = []


class _Nav:
    app_name = "TestApp"

    def navigate_to_semantic(self, desc, anchor_tier="anchor"):
        attempts.append((desc, anchor_tier))
        return False             # every attempt fails, so suppression can engage


eng._nav = _Nav()          # `nav` is a lazy property over _nav
# Both nodes carry the same identity token, mimicking the two overlays that
# shared one permission blurb. No inbound label and nothing reached, so the
# identity tier is what gets used.
for nid in ("overlay:A", "overlay:B"):
    eng.prior.g.add_node(nid, kind="dialog", label=nid, expected={})

eng._semantic_navigate("overlay:A", shared)
check(len(attempts) == 1, "node A gets its first attempt")
eng._semantic_navigate("overlay:A", shared)
check(len(attempts) == 1,
      f"node A does not retry the same phrase (attempts={len(attempts)})")
eng._semantic_navigate("overlay:B", shared)
check(len(attempts) == 2,
      "node B still gets an attempt at a phrase that failed for node A "
      "(a global blacklist here would be a self-inflicted reach loss)")
eng._semantic_navigate("overlay:A", "别的短语")
check(len(attempts) == 3, "node A can still try a DIFFERENT phrase")
check(all(t == "identity" for _d, t in attempts),
      f"an identity-only anchor is declared as such, so it gets the smaller "
      f"budget (got {[t for _d, t in attempts]})")

print()
if _fails:
    print(f"{len(_fails)} FAILED")
    sys.exit(1)
print("all anchor-locality checks passed")
