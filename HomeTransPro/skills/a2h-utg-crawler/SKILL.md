---
name: a2h-utg-crawler
description: "Drive an Android app to build a UI Transition Graph (UTG): capture every distinct page's screenshot + view tree and how pages link. In guided mode, consume a static UTG from a2h-utg-static-bin, verify its nodes and edges, and add dynamic-only discoveries; BFS mode crawls without a prior. Use for Android page traversal, migration evidence capture, static/dynamic UTG reconciliation, and app maps."
---

# Android UTG Crawler

You orchestrate a crawler that maps an Android app into a **UI Transition Graph (UTG)**. The crawler runs as a background process and drives the device; your job is configuration, anomaly decisions, and producing the final report.

## macOS requirements

- Python 3.9+ with `networkx` and `Pillow`
- Android Platform Tools (`adb`) on `PATH`
- The project-provided `phone_agent` runtime for guided AutoGLM navigation
- `AUTOGLM_API_KEY` in the environment, or a real key in `config.json`, for guided mode

```bash
python3 -m pip install networkx Pillow
adb devices
```

## Quick Start

**Config shape** (`config.json`) — **illustrative, not runnable.** The engine
also requires `crawl` and `anomaly` (see §Configuration); starting without them
aborts with a list of the missing fields. Copy a full config from the
Configuration section and edit it rather than extending this snippet.
```json
{
  "app": {"package": "com.example.app", "app_name": "ExampleApp"},
  "device": {"type": "adb", "serial": "optional"},
  "autoglm": {"api_key": "YOUR_KEY", "model_name": "GLM-4-Plus", "base_url": "..."},
  "mode": "guided",
  "prior": {
    "static_utg": "/path/to/utg.json",
    "click_paths": "/path/to/click_paths.json"
  },
  "output": {"workspace": "./output"}
}
```

**For guided mode** (recommended):
```bash
# 1. Pre-flight
adb devices
# App installed, device unlocked

# 2. Configure content (inspect static UTG's content-axis nodes first)
# Edit config.json:
#   phase.sample_content_dir → directory of real sample files (audio/image/video/…)
#   phase.content_uri → ContentProvider URI (e.g., content://media/external/audio/media)
#   phase.in_app_rescan_labels → app's own wording for "rescan/refresh library"
#   crawl.player_chrome_labels → app's non-English chrome wording

# 3. Smoke test (optional but recommended)
PYTHONIOENCODING=utf-8 python3 scripts/crawl_engine.py --config config.json \
    --mode guided --only SETTINGS,ALBUM,ABOUT

# 4. Full run (background)
PYTHONIOENCODING=utf-8 python3 scripts/crawl_engine.py --config config.json --mode guided

# 5. Watch for escalations (while running)
# Respond to {workspace}/escalation.json when it appears (see §5)

# 6. Report + HTML
PYTHONIOENCODING=utf-8 python3 scripts/build_utg_report.py --workspace {workspace}
# Produces: utg.graphml, utg.mermaid, utg.html, pages.json
```

**For bfs mode** (blind crawl from home):
```json
{
  "mode": "bfs",
  "crawl": {"max_pages": 50, "max_depth": -1, "max_candidates_per_page": 10}
}
```
Then run `crawl_engine.py` without `--mode` (defaults to config).

**Verify**: Check `{workspace}/utg.json` has `pages > 1` and `edges > 0`. Open `utg.html` to see captured screenshots.

## Modes

| mode | prior | what it does |
|------|-------|--------------|
| **`guided`** (default, recommended) | static UTG from **a2h-utg-static-bin** | Drives to **each static node**, pairs screenshot+view-tree onto that node, runs bounded exploration to **verify/augment edges**. Flips `static-only` → `confirmed` / `unreachable`, adds `dynamic-only` discoveries. |
| `bfs` | none | Blind autonomous BFS from home page (legacy). |

### Arrival Verification (guided mode)

**Strict verify** (accuracy over reach-rate). A node is `reached` only with **positive page-identity evidence**:

| verify | meaning | promoted? |
|--------|---------|-----------|
| `focus-class` | focus class matches | ✓ |
| `keyword` | on-screen label/breadcrumb anchor present | ✓ |
| `invariant` | static `expected` identity block matches | ✓ |
| `agent-review` | `attempt_triage.py` promoted with evidence gate | ✓ (not high-confidence) |
| `structural` | left home but proved nothing about which page | ✗ (→ `_attempts/<slug>/`) |
| `invariant-mismatch` | contains `must_not_contain` token / missing required tokens | ✗ (wrong page) |
| `duplicate-signature` | screen already belongs to another node | ✗ |

Only confirmed captures are promoted into canonical `route_X/` folders. Failed attempts stay in `_attempts/<slug>/` with `verify_fail` recorded (routing key for `attempt_triage.py`).

**Signature collisions**: reported in run stats. One screen = one page; collisions mean at least one node paired with wrong capture. Reconciliation auto-folds provable cases (dyn node → static node with same signature).

### Retry Strategies

| condition | retry mechanism | tracked in |
|-----------|-----------------|------------|
| Node fails with no predicted precondition | One retry after `P1_content` (media pushed + playback session started) | `retried` |
| Failed node's attempt shows false negative | `attempt_triage.py` → one re-drive with nav_hint | `triage_retried` |
| Node needs app state static/phase cannot push | `prep_sequences` in config → one attempt | `prep_retried` |

**Terminal states**: `content-retry-exhausted`, `triage-retry-exhausted`, `env-locked`, `orphan`. With `phase.escalate_on_exhausted: true`, each gets one human-assisted attempt at end-of-run.

## Architecture

```
main agent (you)            decisions + report
   │  starts / watches escalation.json
   ▼
crawl_engine.py  ── BFS: tap candidate → dump XML → dedup by signature
   │                → new page? capture (screenshot+view tree) → enqueue children
   │                → anomaly? auto-dismiss or escalate to you
   │             ── Guided: for each static node: restart → AutoGLM navigate(breadcrumb)
   │                → STRICT verify → capture → pair → bounded_explore
   ├── page_capture.py      screenshot + view tree + scroll states
   ├── autoglm_nav.py       AutoGLM navigation + anomaly dismiss
   ├── static_prior.py      loads static utg.json; breadcrumbs from edge args.label
   └── utg_graph.py         reconciliation graph: attach_capture, confirm_edge,
                            add_dynamic_edge, mark_unreachable
```

### Hybrid / WebView pages

An app can host a second UI stack with no native page classes — a uni-app/DCloud
mini-program, React Native, Flutter, Cordova. Two things about it break the
normal loop, and both are handled explicitly:

- **It exports no tappable node.** A hybrid framework compiles `@click` onto
  plain `<div>`s, so the WebView surfaces them as `android.view.View` with
  `clickable="false"` (measured: 258 nodes, `clickable="true"` on zero). With no
  candidates the page becomes a leaf on its first visit and everything behind it
  is unreachable. `webview_cdp.py` asks the WebView itself over Chrome DevTools
  Protocol (`@webview_devtools_remote_<pid>`, present on a debuggable build) and
  maps the real DOM rects into device pixels. **When there is no devtools socket
  it returns nothing plus a reason and taps nothing** — a blind coordinate
  fallback would put the crawl on a screen nobody asked for, filed under the
  label of whatever it thought it tapped. The node is stamped
  `enumerable:false` + `enumerable_reason` so a hybrid page is never counted as
  an explored leaf.
- **It is in the app's OWN package, in its own task.** Every "am I still in the
  app" guard here is `focus_package(focus) == package`, so entering the runtime
  passes all of them, `detect_anomaly` stays quiet, BACK walks the *runtime's*
  history, and `monkey -c LAUNCHER` resumes the runtime's task instead of the
  app's home. The discriminator is the component CLASS, read from
  **`hybrid_scope.json`** — written by a2h-utg-static-bin beside the static UTG
  (override with `prior.hybrid_scope`). With that list, `_renavigate` escapes the
  stack first and `restart_to_home` uses an explicit `am start -n <fqn>
  --activity-clear-task`. **No file ⇒ empty list ⇒ behaviour identical to
  before**, so a purely native app is unaffected.

A WebView-rendered page is named by the route it reports for itself
(`pages/index/index[1]`), which outranks the tapped label — inside a runtime that
owns its navigation the label is actively wrong.

**Key design decisions**:
- **Navigation = full AutoGLM** (free back probe runs first per `back_probe_before_autoglm`)
- **Dedup by page signature** = `activity | structural-hash` (ignores dynamic text)
- **Safety absolute**: never login, pay, authorize, or enter personal info → `blocked` edges

## Configuration

### Core Fields

```json
{
  "app": {
    "package": "com.example.app",          // required
    "app_name": "AppName"                  // required
  },
  "device": {
    "type": "adb",                          // required
    "serial": "device_serial"               // optional (auto-detects if one device)
  },
  "autoglm": {
    "api_key": "YOUR_KEY",                  // required for navigation
    "model_name": "GLM-4-Plus",
    "base_url": "https://..."
  },
  "mode": "guided",                         // or "bfs"
  "output": {
    "workspace": "./output"                 // required
  },
  "crawl": {
    "max_pages": 100,                       // -1 = unlimited
    "max_depth": -1,                        // -1 = unlimited
    "max_candidates_per_page": 10,
    "max_candidates_hub": 40,               // cap for a HUB page (default 40)
    "hub_clickable_threshold": 0,           // 0 = 2x max_candidates_per_page
    "webview_cdp": true,                    // read a WebView page's real DOM over CDP
    "back_probe_before_autoglm": true,      // efficiency saver
    "nonroot_tokens": ["queue", "timer"]    // generic English; generate per-project with nonroot_tokens.py
  }
}
```

### Guided Mode Configuration

```json
{
  "prior": {
    "static_utg": "/path/to/utg.json",                     // required
    "click_paths": "/path/to/click_paths.json",            // optional (improves breadcrumbs)
    "explore_budget_per_node": 5,                          // floor (taps per node)
    "explore_budget_max": 15,                              // CEILING — the real coverage lever
    "explore_budget_overlay_max": 30,                      // higher ceiling for overlay parents
    "longpress_rows_max": 3,                               // context-menu discovery
    "cover_overlays": true,                                // visit dialog/sheet/menu nodes
    "skip_empty_variants": false,                          // capture #empty variants?
    "capture_unreachable": false,                          // capture terminal-failure attempts?
    "prep_sequences": [
      {"when_env_state": "no-item-in-collection",
       "operation": "点击右上角的新建按钮，输入任意名称并确认"}
    ]
  },
  "phase": {
    "sample_content_dir": "/path/to/samples",              // real sample files (audio/image/video/...)
    "content_uri": "content://media/external/audio/media", // ContentProvider URI
    "in_app_rescan_labels": ["扫描", "刷新媒体库"],         // app's own wording
    "escalate_on_exhausted": false                          // human-assisted final retry?
  },
  "crawl": {
    "player_chrome_labels": ["菜单", "搜索"]                // app's non-English chrome
  }
}
```

### Explore budget

Per node: `budget = clamp(candidates on the page, floor, ceiling)`, where the
page's own candidate count is compared against the node's outstanding
`static-only` out-edges and the **larger** drives the budget:

```
outstanding = max(unconfirmed static out-edges with a screen label, distinct candidates on the page)
budget      = max(explore_budget_per_node, min(outstanding, explore_budget_max))
```

`explore_budget_max` (raised to `explore_budget_overlay_max` when the node's
pending edges point at dialogs/sheets/menus) is therefore the **only** thing
capping a hub, and each unit is one tap plus one renavigation — the dominant
cost of a run. Raise it for coverage, lower it for speed. Every visit prints
`explore <node>: budget N (candidates=…, static_pending=…, ceiling=…)` and names
how many candidates fell beyond the ceiling, so a page that was cut short never
reads as a page that had nothing on it.

The ceiling used to be `min(static_pending, explore_budget_max)`, which made it a
function of the static prior — so the discover round, whose whole purpose is to
find what static did **not** predict, was budgeted by how much static **had**
predicted. A node whose static out-edges carry no on-screen label (edges emitted
from a code trigger rather than a screen string) yields `static_pending == 0` and
got the bare floor no matter how much was on screen.

Candidates come from the capture's **scroll-merged** clickable list, not from the
first screenful: `page_capture` scrolls each scrollable container and stamps
every element with the `scroll_index` it was seen at, and the engine replays
exactly that gesture (same container, same anchors, same duration) and then
**re-finds the element in a fresh dump** before tapping. If it cannot be
re-found, the candidate is skipped and nothing is tapped — a scroll that
over- or undershoots costs one candidate, never a page filed under a control
that was never touched. Depth is bounded by `crawl.max_scrolls`.

**Before running guided mode**: inspect the static UTG's `required_state` nodes (grep `"content"` or `"empty-state"` in `utg.json`) to determine content type, then set `phase.*` fields accordingly. Skipping this is safe but conservative (content-gated nodes → unreachable, not mis-marked reached).

`static_prior.required_state()` combines three sources: the node's route-key suffix, the guards on its cheapest inbound path, and — since a page's own precondition appears in neither — the `required_state` **declared on the node** by `assemble.py` / `state_guard.py`. That third source is what carries View/Fragment apps, whose content gate is the framework's empty-state contract rather than a route name or an edge guard; without it a View app reports zero preconditions and every list page is crawled as if populated. Declared axes are **unioned** with the shape-derived ones, never substituted (`tests/test_declared_required_state.py`).

### Optional Enhancements

**Per-project transient tokens** (app's own overlay-restore detection):
```bash
python scripts/nonroot_tokens.py extract <config.json>  # → worklist
# Agent sets each row's `transient`, saves as nonroot_tokens_answers.json
python scripts/nonroot_tokens.py apply <config.json>    # → writes crawl.nonroot_tokens
```
Gate: token occurs verbatim in static UTG's identity/label text. Wrong answer costs at most one BACK.

**Attempt triage** (rescue false negatives from failed attempts):
```bash
python scripts/attempt_triage.py extract <ws> [--project <src>]
# Agent fills items (verdict: reached/retry/unreachable, evidence, nav_hint), saves as answers.json
python scripts/attempt_triage.py apply <ws>              # → queues retries
PYTHONIOENCODING=utf-8 python3 scripts/crawl_engine.py --config config.json --mode guided  # NO --reset
# P3_triage phase drains the retry queue
```
**Three verdicts**:
- `reached`: promote stored capture (gate: `evidence_text` occurs verbatim in stored `view.xml`)
- `retry`: queue ONE re-drive with `nav_hint` (gate: evidence `file:line` + nav_hint/preconditions)
- `unreachable`: terminal (gate: `file:line` proving dead code)

Model may propose HOW to get somewhere, never WHETHER it arrived.

## Running

### Start
```bash
PYTHONIOENCODING=utf-8 python3 scripts/crawl_engine.py --config config.json [--mode guided] [--only NODE1,NODE2]
```
Flags:
- `--mode guided` — override config mode
- `--only NODE1,NODE2` — smoke test (guided only)
- `--max-pages N`, `--max-depth N` — override config limits
- `--reset` — discard prior state, start fresh

Without `--reset`, **resumes** from `crawl_state.json` (atomic commit after every candidate). Safe to kill/resume; at most one candidate re-done.

**One engine per workspace.** The engine takes `{workspace}/engine.lock` at
startup and refuses to start if a live process already holds it (a lock from a
dead pid is reclaimed automatically). Two engines on one workspace drive the same
device and overwrite each other's `crawl_state.json`, producing `route_*/`
folders whose screenshot belongs to a different page — rule 9's failure, and it
reads as resolved rather than broken. To run in parallel, give each engine its
own `output.workspace`.

When checking whether a run is still alive, query the OS (`Get-CimInstance
Win32_Process` on Windows, `ps` on POSIX) — and do **not** pipe the engine
through `tee`: the shell reports the *pipeline's* exit status, so the job can
look finished while python is still driving the device.

### Resume
Same command, no `--reset`. Device should be on/near the app; engine re-navigates before each tap. After `slug()` changes in `static_prior.py`, re-slug first:
```bash
python scripts/migrate_slugs.py <workspace>          # dry run
python scripts/migrate_slugs.py <workspace> --apply  # rename folders, rewrite refs
```

### Progress
Engine prints per-candidate progress + commits `crawl_state.json` atomically. Watch `{workspace}/escalation.json` for decisions needed.

## Escalations (Your Main Live Job)

When engine hits an anomaly it cannot auto-clear, it writes `{workspace}/escalation.json` and **blocks**, polling for your decision.

### Read escalation.json
Fields: `reason`, `parent_id`, `candidate`, `focus`, `xml_excerpt`. Optionally: `node`, `kind`, `env_state`, `breadcrumb`, `operation_path`, `message`, `axes`, `affected_nodes`, `instructions`.

### Decision Matrix

| reason | when | action |
|--------|------|--------|
| `external` | Left the app | `dismiss` (close popup, continue) or `skip_branch` (abandon candidate) |
| `permission` | Permission prompt | `dismiss` (auto-deny, continue) or `skip_branch` |
| `text_input` | Unbounded input (login/search) | `skip_branch` (never enter credentials) or `treat_as_page` (legitimate input page) |
| `human_setup` | One-time login/server/role before phase | **→ AskUserQuestion** (see below) |
| `human_fallback` | Terminal-failure node's human-assisted retry | **→ AskUserQuestion** (see below) |

Valid actions:
- `dismiss` — popup/ad/interstitial → AutoGLM closes, continue
- `skip_branch` — dead-end or sensitive flow → abandon, mark blocked
- `treat_as_page` — legitimate new page → capture normally
- `abort` — stop whole crawl, save state
- `done` — (human_setup / human_fallback only) user set it up, re-verify
- `skip` — (human_setup / human_fallback only) leave as terminal failure

**Default bias**: popups/ads → `dismiss`; anything resembling login/pay/auth → `skip_branch` (never enter).

### Human-Involved Escalations — ALWAYS Use AskUserQuestion

When `reason` is **`human_setup`** or **`human_fallback`**, you MUST relay to the user with **AskUserQuestion** tool — do not auto-answer.

**Flow** (engine is blocked, polling):
1. Read `escalation.json`
2. Call **AskUserQuestion**:
   - For `human_fallback`: "Node `<node>` couldn't be reached automatically. If you can navigate the app to it on device (path: `<operation_path or breadcrumb>`) — **without logging in/paying** — do it now. Options: **Done** (I've set it up, verify it) / **Skip** (leave as terminal failure)."
   - For `human_setup`: Present `instructions` and affected nodes; same Done/Skip options.
3. Wait for user's reply
4. Write `{workspace}/escalation_response.json`:
   - Done → `{"action": "done"}`
   - Skip → `{"action": "skip"}`

**Batched at end-of-run**: one escalation per unreached terminal-failure node (with `phase.escalate_on_exhausted: true`).

### Response File
Write `{workspace}/escalation_response.json`:
```json
{"action": "dismiss"}
```
Engine deletes response and continues. **Never ask user to log in/pay/authorize** — that's their choice, crawler never does it.

## Output & Report

### Directory Layout
```
{workspace}/
├── crawl_state.json              # atomic resume state
├── utg.json                      # export (for report tool)
├── escalation.json               # present only while waiting
├── route_XXXX/                   # one folder per distinct page
│   ├── screenshot.png
│   ├── view.xml
│   ├── meta.json                 # activity_info + clickable_elements
│   └── view_scroll_*.xml / screenshot_scroll_*.png
├── _attempts/<slug>/             # failed guided visits (for attempt_triage.py)
│   ├── screenshot.png
│   ├── view.xml
│   └── meta.json
├── pages.json                    # pages in topological order + click paths
├── utg.graphml / utg.mermaid / utg.html   # after build_utg_report.py
```

### Build Report
```bash
PYTHONIOENCODING=utf-8 python3 scripts/build_utg_report.py --workspace {workspace}
```
Produces:
- `utg.graphml` — open in Gephi/yEd for large graphs
- `utg.mermaid` — paste into markdown/mermaid.live
- `utg.html` — interactive graph with screenshot thumbnails (click node → screenshot; click edge → precondition + operation + status)
- `pages.json` — pages in topological order with `{"page_dir": "<ws>/route_X", "ui_sequence": "根页面 → 菜单 → 设置"}`

**Completion verification**:
1. `utg.json` has `pages > 1` and `edges > 0`
2. `frontier.json` empty (if stopped early, can resume)
3. Check `signature_collisions` in run stats (should be 0 after reconciliation)

### Report Summary
State:
- **Coverage**: reached/total nodes, confirmed/static-only/dynamic-only/blocked edges
- **Dynamic discoveries**: each `dyn:NNN` page static missed, `dynamic-only` edges
- **Failed nodes**: by terminal state (content-retry-exhausted / env-locked / orphan)
- **Signature collisions**: any remaining after reconciliation (needs human review)
- Where outputs live (`utg.html`, `pages.json`)

## Rules & Cautions

1. **Never** instruct AutoGLM to login, register, pay, authorize, bind accounts, or enter personal data — prompts already forbid this
2. **AutoGLM navigation is dominant cost** — keep `back_probe_before_autoglm: true` (default); lower `max_candidates_per_page` or `max_depth` for cheaper/faster
3. **Page-signature dedup tolerates dynamic text** — content-heavy apps (feeds, detail pages) may produce near-identical pages; lower `max_pages` or prune templates later
4. **Crawl modifies device navigation state only** (taps, back, scroll) — does not clear app data or change system settings; permission prompts always denied
5. **Resume-safe** — state committed atomically after every candidate; safe to kill/resume
6. **Guided mode = reconciliation** — static UTG is truth skeleton; crawl fills `screenshot`/`view_signature`/`reached` and flips edge `status`
7. **Strict verify trades reach-rate for accuracy** — wrong screenshot paired to node is worse than honest lower number
8. **Evidence gates protect fabrication** — model proposes HOW (nav_hint, prep_sequences), never WHETHER (strict verify still gates)
9. **A capture that contradicts its page is `suspect`** — when the recorded foreground activity is not the node the folder is filed under (or is a hybrid host while the node is native), meta.json gets `suspect: true` + `suspect_reason`, no edge is confirmed, and `pages.json` carries the flag. A folder named after one page but showing another is worse than a missing page: it reads as resolved
10. **One `resource-id` is not one control** — every row of a RecyclerView /
    ListView / launcher grid shares the item layout's id, so identity is
    `(resource-id, text, content-desc, class)`, falling back to `bounds` only
    when none of those exist (`elem_identity`, used by BOTH enumeration and the
    already-tapped set). A coarser tap-loop key collapsed a whole grid into one
    candidate — for free, before the budget was charged and with nothing
    logged — so the page reported as fully explored
    (`tests/test_explore_candidate_identity.py`)
11. **Position is evidence too** — if `_renavigate` cannot get back to the page, exploration of that node STOPS (`explore_truncated: "renavigate_failed"` on the node). Pages found from a confirmed position are kept; nothing is minted, confirmed, or tapped afterwards

## Navigation & Operation Phrasing (For Reference)

**Gesture resolution** (`steps[].action` from static):
- `tap` (default), `swipe-left/right/up/down`, `double_tap`, `long_press`, `default` (no gesture)
- `non_gesture: true` — not a touch transition (startDestination, render-branch) → no instruction emitted

**Label tiers** (`steps[].label_source`):
- `screen-text` — real on-screen text (use verbatim)
- `code-name` — composable/route identifier (renders nowhere → describe destination instead)
- `label_ambiguous: true` — real text naming multiple controls (keep gesture + text, name destination)

**Navigation anchors** (inbound edge labels) vs **verification tokens** (`expected.title_any`):
- Anchor: tappable BEFORE arriving (lives on source page)
- Token: renders ON arrived page
- Dialog body text / permission blurb = good token, useless anchor
- Anchor whose source never seen → cannot be found → reduced search budget

**Icon-only controls**: rewritten with position + note (`点击「X」图标（右上角，只有图标没有文字）`) from live view tree.

**NL hints** (from `nl_hints_answers.json`): TIER 1, used verbatim. Gesture merged back if hint doesn't express it.
