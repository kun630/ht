---
name: a2h-batch-ui-align
description: Batch-convert multiple Android Activity UI snapshots to HarmonyOS ArkUI (ArkTS) pages. Use when the user wants to migrate Android UI pages to HarmonyOS in bulk, port multiple Activity screens to ArkTS, or run an Android-to-HarmonyOS UI conversion across a folder of page snapshots (page_NNNN_ActivityName). Includes Lottie animation handling — reads the Lottie section of the resource_mapping.md produced by a2h-resource-convert, binds each Lottie JSON to the host Activity/Fragment, and passes only the relevant entries to each per-page sub-agent so the generated ArkTS page implements the animation with @ohos/lottie (loaded from rawfile/lottie/) mirroring the Android hosting logic. Triggers on phrases like "把安卓页面迁移到鸿蒙", "Android UI 转鸿蒙", "批量转 ArkTS", "a2h-batch-ui-align", or any request that supplies an Android project path + Harmony project path + a directory of page snapshots.
---

# a2h-batch-ui-align — Android → HarmonyOS UI Batch Conversion

Batch-convert a set of Android page snapshots  into HarmonyOS ArkTS pages following MVVM architecture. State management follows the target project's paradigm — **V2 for new 0→1 conversions, V1 when the existing Harmony project already uses V1** (detected per project; see Step 5).

## Step 0 — Environment Variables Check (run first)

The final build (Step 6, via `a2h-fix-build-errors`) resolves the DevEco location along the standard chain — **OS environment variable first, then `~/.hometrans/config.json`, then ask the user** (read env vars with `echo "$VAR"` on macOS/Linux; `$env:VAR` in PowerShell on Windows):

| Variable | config.json fallback | Needed for | Valid when |
|---|---|---|---|
| `DEVECO_HOME` *(or `DEVECO_SDK_HOME`)* | `env.DEVECO_HOME` / `env.DEVECO_SDK_HOME` | Step 6 unified build | resolves to a valid DevEco install |
| `AUTOGLM_API_KEY` | `autoglm.api_key` | Step 3 guided crawl (optional) | non-empty string; if absent, Step 3 uses bfs mode. **If user provides the key in their prompt, use that value directly and skip env var / config.json lookup.** |

If neither the env var nor `~/.hometrans/config.json` yields a valid DevEco install, **ask the user** for the DevEco Studio install path before proceeding (suggest running `ht init` to persist it as a machine environment variable).

## Step 1 — Parse User Request

Extract these from the user's message (natural language, no fixed format):

| Variable | Meaning | Typical Phrases |
|---|---|---|
| `android_project_dir` | Android source project root | "Android project path", "安卓项目", "source project" |
| `harmony_project_dir` | HarmonyOS target project root | "target Harmony project", "鸿蒙项目", "output project" |
| `ui_info_root` | **Parent directory containing all `page_NNNN_*` or `manual_NNNN_*` subdirectories.** Default: `${harmony_project_dir}/.hometrans/ui_info` (created if needed). Only when the user names a directory does it act as a pre-existing input | "page screenshots and view tree", "page snapshots", "page folder" |
| `apk_path` | Full path of the Android APK corresponding to `android_project_dir`. Passed through to `a2h-resource-convert` in Step 2, which decodes it to extract the complete merged resource set (including library resources). **Required** — that skill takes the APK as its conversion source | "APK path", "apk文件", "安卓apk" |
| `pages` (optional) | User-explicitly listed page subset | When user lists `1. .../page_0001_X` ... take these |

**Detect all HarmonyOS modules** (once here, pass to all steps):

Read `${harmony_project_dir}` to discover the module structure. Collect all modules with `src/main/ets` or `src/main/resources`:

```bash
# Typical multi-module structure:
ALL_MODULES = [
  "entry",
  "features/LoyaltyCardManagement",
  "common/AppPreferences",
  "products/phone"
]
```

Store `ALL_MODULES` and pass to Step 2 (resources), Step 5 (conversion — sub-agents determine target module based on page functionality), Step 6 (checks).

**`references_dir` and MVVM document directories always use skill-bundled relative paths** — **do not** accept user-provided overrides:

- mappings: `./references/mappings/`
- mvvm (V1): `./references/mvvm/`
- mvvm (V2): `./references/mvvm-v2/`

**Paradigm detection is project-level, so detect it ONCE here in the parent and pass the verdict to every sub-agent** — do not let each sub-agent re-detect it. The verdict cannot legitimately differ between pages of the same project, so per-agent re-detection is pure duplicated work (N pages → N identical scans). Run the detection rule in `./references/mvvm-v2/_范式选择说明.md` (also summarised in Phase 2.0 of `conversion-procedure.md`) against `${harmony_project_dir}` and include `PARADIGM = V1 | V2` in each sub-agent prompt (see the input list in the dispatch step). New 0→1 conversions default to V2; a project already on V1 stays on V1.

**Doc loading is lazy, by design.** Each doc set is ~10k lines of official API reference. A sub-agent reads `./references/mvvm-v2/_装饰器速查.md` (selection table + minimal syntax + error checklist for *all* V2 decorators) and opens an individual full doc only when it hits something the cheat-sheet doesn't cover. Sub-agent prompts must not instruct agents to read a whole doc directory. This is a change to *how much is loaded up front*, not to which rules apply — every decorator and mapping remains available on demand.

If a **required** path (`android_project_dir`, `harmony_project_dir`, `apk_path`) cannot be extracted from the user's message, **ask the user** — do not guess. `ui_info_root` and `pages` are optional and have the defaults described above; do not ask for them.

## Step 2 — Resource Conversion

Launch a general-purpose sub-agent to run `a2h-resource-convert` skill with the following inputs:
1. `android_project_dir` = `android_project_dir`
2. `harmony_project_dir` = `harmony_project_dir`
3. `resource_mapping_path` = `${harmony_project_dir}/.hometrans/resource_mapping.md`
4. `apk_path` = `apk_path`

This skill:
- Decodes the APK to extract the complete merged resource set (including library resources)
- Batch-converts Android resources (strings, colors, drawables, images, Lottie animations, code-defined vector icons, etc.) to HarmonyOS resource format
- Automatically resolves `${app_module}` (the Android application module) and `${ui_module}` (the HarmonyOS target module, determined from `build-profile.json5` — typically `entry` for single-module projects or multi-segment like `products/phone` for layered architectures)
- Writes converted resources to `${harmony_project_dir}/${ui_module}/src/main/resources/`
- Generates the mapping document at `resource_mapping_path`

**Resource-fidelity gate before Step 5.** When that skill's report contains a **Vector Fidelity Issues** section with `error`-severity rows, fix the resources before starting per-page conversion. A drawable whose `clip-path` was dropped, or whose stroke-only path was given a solid `fill`, still has the correct file name — so every page that references it will pass Phase 5's reference checks and compile cleanly while rendering wrong. Fixing it after the pages are written means re-verifying every page that consumed it. If resources were converted in an earlier session (so no fresh report exists), you can run that skill's checker directly — it is static and needs no device:

```
node <a2h-resource-convert-skill>/scripts/svg_fidelity_check.ts \
    --android-res <decoded_output_path>/res \
    --harmony-media ${harmony_project_dir}/${ui_module}/src/main/resources/base/media
```

Resolve `${app_module}` and `${ui_module}` from the sub-agent's report for use in later steps.

## Step 3 — Page Discovery (UTG-based)

1. Check if `ui_info_root` already contains `page_*` or `manual_*` subdirectories. If yes, validate existing snapshots as described in Step 4, inform the user "N page snapshots already exist, skipping discovery", and skip to Step 4.

2. Otherwise, run UTG-based page discovery:

   **Step 3.1 — Static UTG Skeleton** (always runs):
   
   Launch a general-purpose sub-agent to run `a2h-utg-static-bin` skill:
   - Input: `android_project_dir`
   - Output workspace: `${harmony_project_dir}/.hometrans/utg_static/`
   - Produces: `utg.json`, `click_paths.json`, `utg.html` (interactive visualization)
   
   This builds a UI Transition Graph skeleton from source code alone (no device needed).

   **Step 3.2 — Dynamic Page Capture** (mode auto-selected):
   
   **If `AUTOGLM_API_KEY` is available** (from Step 0):
   
   Launch a general-purpose sub-agent to run `a2h-utg-crawler` skill in **guided** mode:
   - Inputs:
     - `android_project_dir` = `android_project_dir`
     - `apk_path` = `apk_path`
     - `static_utg` = `${harmony_project_dir}/.hometrans/utg_static/utg.json`
     - `click_paths` = `${harmony_project_dir}/.hometrans/utg_static/click_paths.json`
     - `output_workspace` = `ui_info_root` (default `.hometrans/ui_info`)
     - `autoglm_api_key` = `AUTOGLM_API_KEY`
   - The skill connects to Android device via ADB, uses AutoGLM navigation to traverse pages, captures `screenshot.png` + `view.xml` + `meta.json` for each page
   
   **Otherwise (no `AUTOGLM_API_KEY`)**, run autonomous BFS directly via script:
   
   ```bash
   node ./scripts/android_parse_fast.ts \
     --package <extracted_from_apk_or_android_project> \
     --output <ui_info_root> \
     [--device <device_serial>] \
     [--max-pages 500] \
     [--max-scrolls 10]
   ```
   
   This script performs pure BFS traversal without external dependencies, capturing each page's screenshot, view tree, and clickable elements.
   
   **Step 3.3 — Generate pages.json with Topological Order**:
   
   ```bash
   python ./scripts/generate_pages_json.py \
     ${harmony_project_dir}/.hometrans/utg_static/utg.json \
     ${ui_info_root} \
     ${ui_info_root}/pages.json
   ```
   
   This reads UTG edges to determine page dependencies, performs topological sort (breaking cycles by keeping edges with higher out-degree), and extracts `ui_sequence` from each page's `meta.json` breadcrumb. The generated `pages.json` ensures predecessor pages are migrated before pages that reference them.

3. Confirm `ui_info_root` now contains valid page directories (`page_NNNN_*/` or `activity_*/` with `meta.json` + `view.xml` + `screenshot.png`) and `pages.json`, then proceed to Step 4.

## Step 4 — Discover Pages

If the user did not explicitly list pages: use Glob to discover both `page_*_*` and `manual_*_*` under `ui_info_root`, merge and sort them by numeric prefix.

If the user explicitly listed pages (e.g. "1. .../page_0001_MainActivity ... 19. .../page_0019_MainActivity"): use the user's list.

### Step 4.1 — Validate exact reference inputs

For every discovered snapshot directory:

1. Read `<snapshot>/meta.json` first.
2. Resolve the paths declared by `screenshot`, `screenshots`, `view_xml`, and `view_xmls` relative to `ui_info_root` (or use the path as-is when absolute).
3. **Read each resolved file by its exact path.** Glob is only for discovering snapshot directories; an empty Glob result MUST NOT be used to conclude that a path declared by `meta.json` is missing.
4. If a path declared by `meta.json` cannot be read, mark that page `failed` with the exact missing path and stop conversion for that page. Never tell a per-page sub-agent that a screenshot/view tree is absent unless this exact-path read failed.
5. Keep the successfully resolved paths in memory:
   ```text
   reference_screenshots[page_id] = [<absolute screenshot paths>]
   reference_view_trees[page_id] = [<absolute view.xml paths>]
   ```

Build a lightweight in-memory index keyed by Activity name. The first numerically sorted snapshot for each Activity is its `BASE_UI_INFO`; the page currently being converted is its `CURRENT_UI_INFO`. This does not change serial processing or `batch_progress.json`.

### Step 4.2 — Group structurally isomorphic states

Several captures of the same Activity are often the *same widget tree with different data* — two `ListPreference` dialogs that differ only in option count, or the same screen before and after a locale switch. Converting those as separate passes makes the second one re-derive a structure the first already resolved, at full cost, for no new structural information.

Detect it mechanically, per Activity, before conversion:

1. For each page, extract the **set of distinct `resource-id` values** from its merged view tree.
2. Two pages are **isomorphic** when those sets are equal, or differ only in ids that repeat per list item (i.e. the delta is item count, not structure).
3. Group isomorphic pages into one **state group**, ordered by page number. The lowest-numbered page is the group's primary state.

Convert each state group as **one unit of work**, with every member state's `REFERENCE_SCREENSHOTS` and `REFERENCE_VIEW_TREES` in hand together and each path labelled with the state it belongs to. Each member still gets its own `batch_progress.json` entry (same `output`, its own `summary`).

Grouping changes *how the work is batched*, not how much gets verified: the group must still satisfy Phase 5 **for every state in it**, stating per state which visible values were reproduced. This is usually *more* reliable than converting the states separately, because reproducing several states from one rule set is exactly what Phase 4.2's value-scope requirement and Phase 4.3's mock rule are trying to enforce — holding both captures at once makes it impossible to satisfy one state by silently contradicting the other.

Do **not** group when the id sets differ by genuine structure (a state that adds a panel, a toolbar, or a list where the other has none), even if the screenshots look similar.

**Emit a predicted write set per group** (needed by the Step 5 scheduler). For each group, from its Activity/Fragment role in the Android source, predict which Harmony files it will write:

| Group | Predicted writes | Class |
|---|---|---|
| the Activity's main screen | entry page + its components + shared VM/Model | host-chain |
| a panel/sheet wired to a button on that screen | its own component **+ the entry page** (to wire the trigger) | host-chain |
| a dialog reached from another panel, exposed as a reusable API | its own component + its own model | self-contained |

Then intersect the sets pairwise and mark each group `host-chain` or `self-contained`. Record it in `batch_progress.json` alongside `groups`, so a resumed run schedules the same way without recomputing. The prediction only needs to be right about *whether the set intersects another group's*, not about the exact filenames.

### Resume from progress (checkpoint)

The batch persists progress to `${harmony_project_dir}/.hometrans/batch_progress.json` so an interrupted run can continue instead of restarting from scratch. Schema:

```json
{
  "harmony_project_dir": "<abs path>",
  "updated_at": "<ISO timestamp>",
  "pages": {
    "page_0001_MainActivity": { "status": "done",    "output": "pages/MainPage.ets", "summary": "..." },
    "page_0002_LoginActivity": { "status": "failed",  "error": "..." },
    "page_0003_SettingsActivity": { "status": "pending" }
  }
}
```

- `status` is one of `pending` | `done` | `failed`.
- If `batch_progress.json` exists **and** its `harmony_project_dir` matches the current one, read it back and merge into the discovered page set: pages marked `done` are skipped in Step 5; `pending`/`failed` pages are (re)processed.
- If it does not exist, or `harmony_project_dir` differs (different target project), start fresh — initialize every discovered page to `pending` and write the file.
- Before skipping a `done` page, sanity-check that its recorded `output` file still exists under `harmony_project_dir`. If the output is missing, treat the page as `pending` (re-convert).

After discovery, create a task for each page via TaskCreate to track progress, initializing already-`done` pages as completed. Report to the user how many pages are being resumed vs. freshly processed (e.g. "Resuming: 7 done, 12 remaining").

### Step 4.3 — Build the Lottie-per-page Index (silent if no Lottie)

Before dispatching sub-agents, search for the **Lottie Animation Resources** section in `${harmony_project_dir}/.hometrans/resource_mapping.md` (produced by `a2h-resource-convert` in Step 2). **Use Grep to search for "Lottie Animation Resources" first** — do not Read the entire file as it can be very large.

- If the section is absent (Grep returns no match), **skip this step entirely** — do not attach any Lottie context to sub-agent prompts.
- If present, use Grep with context lines (e.g., `--context 50`) to extract the Lottie table content, then parse each row and build an in-memory index keyed by *Suggested HarmonyOS Page*:

  ```
  lottie_by_page = {
    "PlayerPage": [
      {
        source: "assets/AndroidWave.json",
        target: "rawfile/lottie/androidwave.json",
        load_path: "lottie/androidwave.json",
        host_android: "DynamicActivity",
        host_layout: "res/layout/dynamic_activity.xml",
        notes: "XML lottie_fileName reference"
      },
      ...
    ],
    "Unknown": [ ... ]   // Lotties whose host binding is Unknown or ambiguous
  }
  ```

- Match each entry's *Suggested HarmonyOS Page* to the page name a per-page sub-agent will produce (`${activity_name}` stripped of `Activity`/`Fragment` + `Page`, matching the naming rule already used by `a2h-resource-convert`). The match is case-insensitive.
- **`Unknown` and multi-host entries do NOT get auto-injected into any page.** They are collected for the final report (see Step 7).

Retain this index in memory for the whole batch; do not rewrite `resource_mapping.md`.

### Step 4.4 — Pre-resolve the shared facts once, in the parent

Every sub-agent otherwise re-derives the same project-level facts from the same sources — N groups, N identical investigations. Resolve them **once here** and state them as settled in every prompt. This is the same reasoning that already applies to `PARADIGM` in Step 1, extended to the rest of the batch-invariant facts.

Measured effect: a group that failed after 26 min / 40 tool calls with **zero files written** (it burned the run deriving a control's font size from screenshot pixels) succeeded in 24 min on the retry, once the parent supplied the presentation mechanism, the value-selection rule, the measured bounds, and the font size as pre-resolved facts.

Resolve and pass:

| Fact | Where the parent gets it | Why it must not be per-agent |
|---|---|---|
| **Immersive mode + which layers already exist** | grep the Android sources for the edge-to-edge keywords; read the `UIAbility` | Project-level; the answer cannot differ per page. Pass the `file:line` hit or an explicit zero-hit result |
| **Lottie present at all** | Step 4.3's index (or `rawfile/` being animation-free) | One filesystem check. When absent, say nothing about Lottie so no agent spends context on it |
| **Resource-fidelity state** | Step 2's report / the checker's output | One run. Also state which mapping-doc sections are absent, so agents don't hunt for tiers that were never produced |
| **Density + app content bounds** | `scripts/measure_pack.ts` (below) | Identical for every page from the same capture device |
| **Measured bounds for the group's regions** | `scripts/measure_pack.ts` (below) | The parent already measures these in Step 4.4; handing over a table beats N agents re-parsing XML |
| **Ink boxes + edge colours** | `scripts/measure_pack.ts` (below) | One measured run beats N agents each scripting their own pixel probes |
| **Per-region foreground/background colours** | `measure_pack.ts` printed summary — the `文本取色` block | Every `Text` needs a colour, and M3's `onSurface` / `onSurfaceVariant` / `primary` / `tertiary` differ by a few dozen grey levels — indistinguishable by eye from a screenshot. It ships in the summary now, so paste it through; an agent that doesn't see it will spend a round re-probing |
| **The page's host-chain source file list** | the Activity/Composable's own imports | Reading them is unavoidable, but *discovering which ones* need not be serial. Name the files in the prompt so the agent issues one batched read instead of learning each path from the previous file's imports |
| **Conventions established by earlier groups** | the files already on disk | Decorator paradigm, naming, `fontFamily`, resource style, and any project-wide bans (e.g. zero `.position()` so far) |
| **Presentation mechanism** for a panel/dialog group | the Android fragment transaction / dialog host call site | One source read the parent does anyway to classify the group's write set in Step 4.2 |

**Run the measurement pack once per page instead of letting each agent re-derive it:**

```
node ./scripts/measure_pack.ts --ui-info <ui_info_root>/<page_id>
```

**MANDATORY: Before dispatching each sub-agent, verify `measure_pack.json` exists and run it if missing:**

```javascript
// Pseudo-code for parent agent's dispatch loop
for (const pageGroup of stateGroups) {
  for (const pageId of pageGroup.members) {
    const measurePackPath = path.join(ui_info_root, pageId, 'measure_pack.json');
    
    // Force generation if missing
    if (!fs.existsSync(measurePackPath)) {
      await runCommand(`node ./scripts/measure_pack.ts --ui-info ${ui_info_root}/${pageId}`);
    }
    
    // Read and format the summary
    const measurePackJson = JSON.parse(fs.readFileSync(measurePackPath, 'utf8'));
    const summary = generateMeasurePackSummary(measurePackJson);
    
    // Inject into sub-agent prompt
    subAgentPrompt += `\n\n## MEASUREMENT_PACK (Pre-resolved by Parent)\n\n${summary}\n`;
    subAgentPrompt += `\nIf you need additional probes, use:\n`;
    subAgentPrompt += `node ./scripts/measure_pack.ts --probe <screenshot.png> --rect x1,y1,x2,y2 --mode colors|runs|ascii|filter\n`;
  }
}
```

**Why this is mandatory, not optional:** Without it, sub-agents spent 11+ turns (~5 min) deriving density/ink/colors that are identical for every page. Measured case: one agent burned 26 min with zero files written, deriving a font size from pixels. When the parent pre-resolved it, the same page succeeded in 24 min.

**And tell every sub-agent that `--probe` exists.** The default output answers "where is this region and how big is its ink"; it cannot answer "what colour is this text", "what are the vertex coordinates of this checkmark", or "how big is that rounded pill on a non-uniform background". Those questions come up on essentially every page, and without a bundled primitive the agent writes its own PNG decoder in `/tmp` to answer them — measured on one single-page run: **the same inflate + un-filter boilerplate re-authored 7 times**, each costing its own tool round trip, all of it duplicating the decoder already sitting in `measure_pack.ts`. Pass this verbatim:

```
node ./scripts/measure_pack.ts --probe <screenshot.png> --rect x1,y1,x2,y2 \
     --mode colors|runs|ascii|filter [--color RRGGBB] [--tol 14] [--density <d>]
```

| mode | answers | use when |
|---|---|---|
| `colors` | darkest pixel + frequency histogram | an **arbitrary** rectangle's colour. Every *named region* already carries `inkColor`/`bgColor` in the default output, so reach for this mode only when the thing you need coloured is not a view-tree node (an icon's interior, one facet of a multi-tone glyph, a gradient midpoint) |
| `runs` | per-row dark pixel intervals | recovering the geometry of a line icon — a polyline's vertices are only readable from run endpoints; an ink bbox gives the outer rectangle and nothing else |
| `ascii` | region rendered as character art | seeing the shape before deciding what to measure |
| `filter` | bbox of pixels matching `--color` | the region's `ink` came back `unreliable` (`bgSpread` > 0 on a gradient/image backdrop), where "differs from background" cannot separate artwork from backdrop |

`--density` makes it print vp alongside px, so the dp arithmetic lands in the transcript rather than being redone by hand.

It parses `view.xml` via the exact paths in `meta.json`, back-solves the device density from square-node side lengths (emitting **several independent pieces of evidence**, not a bare number), normalizes every region to content-relative ratios, and — with a dependency-free PNG decoder (built-in `zlib`) — measures ink bounding boxes and edge colours. Writes `measure_pack.json` next to the snapshot; paste the summary into the prompt as `MEASUREMENT_PACK`.

Why it exists: on a measured single-page run the sub-agent spent **11 turns (~5 min) on PIL probes** deriving density, ink boxes and colours — values that are identical for every page off the same capture device and are pure arithmetic. Tool execution was 0.5% of that run's wall clock while post-result model latency was 71.3%, so the win is the eliminated *turns*, not faster measuring.

**Two honesty properties to preserve when reading its output:**
- It **only measures**. It does not decide immersive-vs-not, anchor direction, or icon tier — those need the Android source (Phase 4.2 / 4.3). Every value carries a `source` field.
- Each ink box carries `bgSpread`, and is flagged `unreliable` when the region's background is non-uniform (gradient / image / blur). On such a background "differs from background" cannot separate artwork from backdrop, **and the contamination can hit one axis while the other looks right** — measured case: a SeekBar's ink came out `x 75..1002` matching a colour-filtered probe exactly, while its height read the full declared 42px instead of the actual 26px track. So a flagged box is not usable for asserting drawn size on *either* axis; filter by the artwork's own colour instead. On a full-bleed gradient page most regions get flagged — that is the truth, not noise.

**Pre-resolving is not answer-giving, and must not become it.** Pass *facts with citations*, never conclusions about how to write the code. The sub-agent still derives structure, does its own back-substitution, and — per the sub-agent contract below — **must override any parent fact that its own source evidence contradicts**, reporting the citation. (Observed: a parent supplied a font size from platform-standard defaults; the sub-agent found a theme-level override in the app's `styles.xml`, and its arithmetic matched the reference measurement while the parent's did not. The parent then verified and adopted the correction.) A pre-resolved fact that turns out wrong should cost one agent a correction, not silently propagate.

## Step 5 — Per-Page Conversion

 consult `batch_progress.json`. If the page's `status` is `done` and its recorded `output` file still exists under `harmony_project_dir`, **skip it**  and go to the next page. 

The unit of work is the **state group** from Step 4.2 — a group of one page (the common case) or of several isomorphic pages. Skip a whole group only when *every* member is `done` with its `output` present; otherwise convert the group, treating the already-done members as context. For a multi-state group, items 1-4 below apply **once per member state**, each labelled with its page id, and Phase 5 evidence is required per state.

**For each page to convert**:

**MUST MUST load and read `./references/conversion-procedure.md` and follow the conversion procedure**, using the following inputs when needed:

1. The page's `ui_info` absolute path (`{ui_info_root}/page_NNNN_ActivityName`)
2. `BASE_UI_INFO` = first snapshot directory for this Activity; `CURRENT_UI_INFO` = current page's snapshot directory
3. `REFERENCE_SCREENSHOTS` = the exact-path-validated screenshot files for the current page (and the base page when different)
4. `REFERENCE_VIEW_TREES` = the exact-path-validated view-tree files for the current page (and the base page when different)
5. `android_project_dir`, `harmony_project_dir`
6. Absolute paths for mappings, mvvm (V1: `./references/mvvm/`) and mvvm-v2 (V2: `./references/mvvm-v2/`) directories (skill-bundled)
6a. **`PARADIGM` = the `V1 | V2` verdict already detected by the parent.** State it as decided, so the sub-agent skips Phase 2.0 and goes straight to loading `./references/mvvm-v2/_装饰器速查.md`. Also state that the doc directories are for **on-demand lookup** and must not be read wholesale — including the ~1,400-row atomic component mapping, which is searched per control/attribute rather than read end-to-end.
6b. **`ALL_MODULES` = the module list detected in Step 1** (e.g., `["entry", "features/LoyaltyCardManagement", "common/AppPreferences"]`). The sub-agent uses this to determine the target module based on page functionality: settings pages → `features/AppSettings`, main pages → `entry`, shared utilities → `common/*`. When uncertain, default to `entry`.
7. Resource Mappings: `${harmony_project_dir}/.hometrans/resource_mapping.md`
8. **Lottie entries for this page (only if `lottie_by_page[suggested_page_name]` is non-empty)**. Attach the matching rows verbatim as a JSON block labelled `LOTTIE_ENTRIES_FOR_THIS_PAGE`, one object per animation. When there are no entries for this page, do NOT include the block and do NOT mention Lottie in the prompt — the sub-agent should not spend context on it. Uses these entries per `./references/conversion-procedure.md` Phase 4.5 to wire `@ohos/lottie` into the generated ArkTS page.

The prompt MUST state that all paths in `REFERENCE_SCREENSHOTS` and `REFERENCE_VIEW_TREES` were verified by exact-path reads. It MUST NOT override them with a natural-language claim such as "there is no screenshot".

### Sub-agent contract — include all four in every per-page prompt

**1. Write each file to disk the moment it is complete. Never batch writes to the end.**
This is not a style preference; it is measured. In a batch where transport errors killed 4 of 5 sub-agents mid-run, the agents that wrote incrementally kept all their code and only their final report was lost (cheap for the parent to reconstruct), while the agents that held finished code to write at the end lost ~25-30 minutes of correct analysis each and had to restart from zero. A sub-agent transcript may be unresumable, so unwritten work is unrecoverable. Order the writes so the least-dependent files (model, viewmodel) land first.

**2. Never write scratch, probe, or temp files anywhere under `${harmony_project_dir}/${ui_module}/src/main/resources/`.**
The resource compiler scans that directory expecting only qualifier subdirectories; any stray file fails the whole build with `Error 11211101: Failed to scan resources: invalid path ..., not a directory`. The failure surfaces at the batch build gate, long after the page that caused it was recorded `done`, so it is expensive to attribute. Scratch belongs in the system temp dir. `${ui_module}` is typically `entry` but can be multi-segment like `products/phone`.

**3. Issue independent tool calls together in one message. Do not spend one turn per call.**

Batch these (each set has no internal dependencies): all the Android sources for the page's host chain (that run read `Player.kt`, `Thumbnail.kt`, `Dimensions.kt`, `PlayerSlider.kt`, `IconButton.kt`, `CoilBitmapLoader.kt` in six separate turns); all candidate `res/drawable` XMLs; all icon-SVG content checks; `meta.json` + `view.xml` + screenshot; the per-control lookups against the atomic and interaction mapping tables.

**The criterion is dependency, not similarity.** If a call's input comes from another call's result — a path you only learn from a Glob, a file named inside a mapping row — it must wait. Batching those produces a guessed path and a wasted round trip. On that measured run, correct batching would have taken ~96 turns to ~50.

**4. A sub-agent that finds source-level evidence contradicting a parent-supplied fact MUST follow the evidence and report the override with its citation.**
Parent-supplied facts are conveniences, not authority — the parent derives them from the same sources and can be wrong. State this explicitly in the prompt so the sub-agent does not defer. (Observed: a parent specified a control's font size from platform-standard defaults; the sub-agent found a theme-level `textViewStyle` override in the app's own `styles.xml` that superseded it, and its arithmetic matched the reference measurement exactly while the parent's did not.) The parent then re-verifies the citation before accepting — see the mechanical re-verification list below.



After each page's conversion :
1. **Update `batch_progress.json` immediately** (before moving to the next page) — set the page's `status` to `done` only when the Phase 5 evidence required by `conversion-procedure.md` is present **in the location that phase's output contract assigns to it**. Per that contract:

   - **A-tier — must be written out in full in the report** (5 items): **窗口模式证据 (all four sub-items), 过渡实现证据, 装饰重复检查, 可见资源闭环, 位置锚点证据**. A one-line conclusion does not satisfy these; their failure mode is *two individually-correct rules combining into an error*, which is only self-catchable when the reasoning chain is spelled out.
   - **B-tier — report carries `结论 + file:line`, the derivation lives in an `// EVIDENCE(<item>)` comment** in the `.ets`: actual screenshot/view-tree paths, normalized major-region layout evidence, shape/background mapping, and the remaining items.

   Verify B-tier mechanically rather than by reading prose — the report is an index, the comments are the evidence:

   ```
   grep -rn "EVIDENCE(" ${harmony_project_dir}/${ui_module}/src/main/ets     # 全部证据位置
   grep -rn "EVIDENCE(" ${ets} | grep -oP "EVIDENCE\(\K[^)]+" | sort -u   # 覆盖了哪些检查项
   ```

   Every B-tier item the report names must resolve to a matching `EVIDENCE()` tag whose name matches the Phase 5 heading **verbatim**, and the cited `file:line` must actually contain it. Otherwise set `failed` with the missing evidence.

   **Why the tiers are named here explicitly.** A Phase 5 item is only actually enforced when it appears in *this* enumeration or has a rule in `scripts/arkts_static_check.ts`. Moving a derivation out of the report and into a comment is only safe because this gate now checks the comment; had the enumeration kept saying "the report contains …", the gate would have gone **silently weaker** the moment the output contract changed — the exact failure this section warns about.

   An item in neither place is, in practice, optional — the sub-agent can write one line about it and pass. Two observed instances: window-mode evidence was historically absent from this list and survived only because GATE `window-layer-missing` backs it; 过渡实现证据 had neither, and pages shipped with every transition marked `已降级` while still being recorded `done`. Both are why the A-tier list above is enumerated rather than left to "see Phase 5".

   **Maintenance rule (mechanical, do this whenever any of the three lists changes):** cross-check the Phase 5 item headings against (a) this enumeration and (b) the rule names in `arkts_static_check.ts`. Any item in neither is unprotected — either add it here or add a rule. Do not rely on the sub-agent's diligence to cover the gap. Include `output` + one-line `summary` for `done`, or `error` for `failed`, and refresh `updated_at`.
2. Append a brief summary to a cumulative report and mark the corresponding task as completed.

**`done` requires BOTH the report's evidence AND parent-side mechanical re-verification.** The evidence list above describes what the sub-agent *claims*; these checks are cheap, independent of the sub-agent's narrative, and catch both a dead sub-agent and an honest-but-wrong one:

| Check | How |
|---|---|
| GATE is zero | run `scripts/arkts_static_check.ts` yourself |
| Claimed output files exist and are complete | file exists, non-trivial length, braces balanced, no truncated tail |
| Cited `file:line` really contains the claimed fact | read that exact line — do not accept the citation on faith |
| Arithmetic back-substitution actually closes | recompute it; a claimed identity that does not evaluate is a failed page |
| Resource keys exist in every qualifier group the page needs | script the lookup across `base/` and each locale dir |
| Forbidden patterns absent | `.position(`/`.offset(`, `$r(\``, V1 decorators in a V2 project |
| **V1 only: no `@Track` class exposes a getter to the UI** | `grep -n "get [a-zA-Z]*(" ` every `@Observed` class that contains `@Track`. A getter cannot be `@Track`ed, so reading it in `build()` throws `BusinessError 140110` on the **first frame** — while the field-side completeness check passes, the build succeeds, and GATE is clean. Backstop: GATE rule `track-class-getter-in-ui` |

When a sub-agent dies after writing code but before reporting, do not re-run it blindly: verify what is on disk against this list, and reconstruct only the missing evidence. Record in `batch_progress.json` which parts of the evidence were parent-reconstructed rather than sub-agent-attested, so a later reader can tell the two apart.

### Scheduling — serialize on the actual conflict surface, not on everything

The constraint is **write conflicts on shared files**, so serialize exactly the groups that share files and let the rest run concurrently. "Serialize everything" is the safe over-approximation, and on a real batch it is expensive: measured on one 8-page batch, a fully self-contained dialog group ran 53 min while the host chain ran 86 min; serialized that is 139 min of wall clock, scheduled it is 86 min 

**Classify each state group by its predicted write set** (before dispatch, from the group's target paths):

- **Host-chain group** — writes the entry page, or a shared ViewModel/Model that other groups also write (e.g. it wires a button on the host page, or extends the shared weather model). These **must run serially relative to each other**, in page order.
- **Self-contained group** — writes only its own components/models and touches no file another group writes. Typical: a dialog, a standalone overlay, a reusable widget with a clean API. These may run **concurrently** with the host chain and with each other.

**The classification is mechanically decidable, so compute it rather than guessing:** intersect each group's predicted write set with every other group's. Empty intersection ⇒ self-contained. 

The conflict surface is narrow — the entry page plus shared VM/Model. A group whose output is a dialog or an independent panel usually intersects nothing.

**Rules when running concurrently:**
1. **The first host-chain group goes first, alone.** It creates the entry page and the shared VM/Model that later groups extend, and it establishes the conventions (decorator paradigm, naming, resource style) that every later prompt cites. Do not start anything concurrently with it.
2. After it completes, dispatch the remaining host-chain groups **serially** and the self-contained groups **concurrently alongside them**.
3. **A self-contained group's prompt must state that it may not edit the entry page or shared VM/Model.** If it discovers it genuinely needs to, it must report that instead of writing — the parent then does the wiring after the concurrent group completes, or reclassifies the group as host-chain on a later run. This is what keeps the static classification true at runtime.
4. **`batch_progress.json` writes must be serialized by the parent.** Never let a sub-agent write it. Read-modify-write it yourself, one group at a time, after each group returns.
5. If any group's actual write set turns out to violate its classification, treat the batch's parallel assumption as broken: finish serially and record it, so the next run classifies correctly.

When in doubt, serialize — a wrong parallel call costs a corrupted file and a re-run, which is worse than the time saved.

## Step 6 — Unified Build Fix

### Step 6.0 — Static check first (cheap, runs before the build)

Before invoking the build, run the bundled lexical checker across all HarmonyOS modules. It is static, needs no device and no SDK, and finishes in under a second:

```
node ./scripts/arkts_static_check.ts \
    --ets <harmony_project_dir>/entry/src/main/ets \
    --ets <harmony_project_dir>/features/*/src/main/ets \
    --ets <harmony_project_dir>/common/*/src/main/ets \
    --ets <harmony_project_dir>/products/*/src/main/ets \
    --resources <harmony_project_dir>/entry/src/main/resources \
    --resources <harmony_project_dir>/features/*/src/main/resources \
    --resources <harmony_project_dir>/common/*/src/main/resources \
    --resources <harmony_project_dir>/products/*/src/main/resources \
    --android <android_project_dir> \
    --ui-info <ui_info_root>
```

The checker automatically expands glob patterns (`*/`) to check all module directories. Pass all potential module locations; non-existent paths are silently skipped.

Pass `--ui-info` whenever `ui_info_root` is not the default `${harmony_project_dir}/.hometrans/ui_info` — without it the `size-mismatch-vs-measure` gate finds no `measure_pack.json` and is skipped silently. That gate is the mechanical backstop for "测归测、写归写": the agent runs `measure_pack.ts`, writes the correct conversion in its trace, and then codes a Material memory value anyway (measured 48vp → `.width(24)`). Nothing else in the pipeline catches it — the build succeeds and cross-page consistency passes because every page is wrong the same way.

Pass `--android` — without it the immersive cross-check is skipped silently. It greps the Android sources for `enableEdgeToEdge` / `setDecorFitsSystemWindows` and, when the Harmony project declares neither the window layer nor the component layer, emits a `[CANDIDATES]` entry listing the call sites to reconcile. This is the one defect class that cannot be found on the Harmony side alone: an edge-to-edge page pads for insets itself, so its screenshot is **identical in shape** to a system-bar-avoiding page, and every page then gets it equally wrong so cross-page consistency passes with full marks.

It prints two sections with **different** meanings, and exits `1` only when the first is non-empty:

Three `[GATE]` rules read the *content* of referenced SVGs rather than the code, so pass `--resources` — without it they are skipped silently. They all target one failure mode: **"the resource exists" is not "the resource renders correctly."** A page that confirms icons with `ls media/` and never opens a file passes every existence check and still renders black, white, or grey boxes. See the icon-source tiering in `./references/conversion-procedure.md` Phase 4.3.

One `[GATE]` rule catches a defect that survives the entire pipeline otherwise: `entry-route-not-converted`. Registering a page in `main_pages.json` only makes it *routable*; what determines the launch screen is `loadContent()` in the `UIAbility`. When those disagree, every page converts correctly, the build succeeds, reference checks pass — and launching the app shows the DevEco scaffold's Hello World, with the converted work never displayed at all. The rule fires only when the project already contains converted pages, so a not-yet-converted project is not nagged.

Two of its GATE rules exist purely to turn a **compile error** into a sub-second lexical hit, so running the checker before the first build (not after it fails) is now worth real wall clock: `state-name-shadows-attribute` — a state field named `size`/`width`/`margin`/… collides with the `CustomComponent` base method, and the compiler's `10505001` text talks about type assignability while never hinting "rename it"; and `builder-invokes-callback-param` — a `@Builder` taking a `() => void` param and invoking it bare, which is `10905204`. 

- **`[GATE]`** — zero-ambiguity defects. **Fix every one before building.** Doing this first is a real saving: an unterminated JSDoc block (a `*/` sequence inside a comment, e.g. from writing an evidence path like `foo_*/view.xml`) makes the compiler emit *hundreds* of errors whose line/column coordinates point into comment prose, so diagnosing it from build output means reverse-engineering phantom errors. The checker names it directly. Also gated: `$r()` template strings, `width('100%')` + horizontal margin on one element, V1/V2 paradigm mixing, `@ObservedV2`/`@Trace` used without its partner, missing window layer while pages declare `expandSafeArea`, and literal quote leakage in `element/string.json`.
- **`[CANDIDATES]`** — **not defects**, just a narrowed worklist. Whether each is correct depends on Android-side intent (anchor direction, stack order, whether that page is immersive) which lexical analysis cannot determine. Feed these into the matching Phase 5 evidence items (位置锚点证据 / 交互可达性证据 / 窗口模式证据) and annotate each with its source. **Do not "fix" a candidate just because it was listed** — a full-size container is usually legitimate.

**What it cannot do.** This checker only covers defects decidable from tokens. It cannot judge whether a value's scope was mistranslated, whether mock data reproduces the reference screenshot, or whether a claimed piece of evidence actually supports its conclusion. Those remain human Phase 5 items, and a clean `[GATE]` is **not** evidence that a page is correct.

### Step 6.1 — Build

After every 3-5 page conversions are complete, call the `a2h-fix-build-errors` skill  (passing `harmony_project_dir`) to make the entire project compile. 

## Step 7 — Final Report

Write the cumulative report accumulated in Step 5 to `${harmony_project_dir}/.hometrans/batch_report.md`. It has three sections:

1. **Per-page results** — one row per state group: page ids, `status`, `output` files, the one-line `summary`, and for `failed` pages the recorded `error`. Mark any page whose evidence was **parent-reconstructed** rather than sub-agent-attested (Step 5 records this in `batch_progress.json`).
2. **Build status** — the outcome of Step 6.0's static check and Step 6.1's build, including any `[CANDIDATES]` entries that were reviewed but deliberately not "fixed", with the reason.
3. **Manual Follow-up TODOs** — the items this skill cannot decide on its own. Every one needs a human, so list each with enough context to act on:

   - **Unassigned Lottie animations** — every entry Step 4.3 collected under `lottie_by_page["Unknown"]`, plus any entry whose *Suggested HarmonyOS Page* matched more than one page (multi-host). These were deliberately **not** auto-injected into any page, so without this list they are silently dropped. Per entry, give `source`, `target`, `load_path`, `host_android`, `host_layout`, and `notes` verbatim from the index, and state what is needed: which Harmony page should host it, and the trigger that starts/stops it.
   - **Degraded items (`已降级`)** — icons that could not be sourced (Phase 4.3 L3) and transitions that were declared but not implemented (Phase 5 过渡实现证据). Both are allowed to ship degraded but not to ship unmentioned.
   - **Unfixed `error`-severity resource-fidelity rows** — anything the Step 2 gate flagged that was accepted rather than repaired.

   When Step 4.3 found no Lottie section at all and nothing was degraded, write "无" for this section rather than omitting it — an absent section reads as "forgot to check".

## Key Constraints

- Must Use The Right Resource, Find it in `harmony_project_dir`, if not exists, find it in `android_project_dir` and transfer it in time; do not invent it youself.
- If the user's `harmony_project_dir` lacks entry/resources subdirectories or the target project doesn't exist, stop and ask — do not generate code.
- If input paths are Windows paths (with backslashes), pass them as-is to sub-agents; internal Read/Glob support them.
- Screenshot/view-tree existence is determined by exact paths resolved from `meta.json`, never by Glob alone.
- This skill performs static reference-based alignment only. Step 6 remains a compile/build gate; it does not perform runtime deployment or screenshot comparison.
- The static backstop for all of these is the **常见误译速查** table at the end of Phase 5 — work through it before declaring a page done. For actual runtime acceptance (deploy, screenshot diff, pixel comparison), use a runtime-capable skill — in this repo, `a2h-incremental-ui-align` — after this batch completes.
- `batch_progress.json` is the single source of truth for resume. .
- The Step 6 build fix runs regardless of resume state — resuming skips per-page conversion, not the final unified build.
- **Lottie handling is silent when the resource report has no Lottie section.** Only attach Lottie entries to a sub-agent's prompt when Step 4.3's index has matching rows for that page's suggested HarmonyOS name. Never auto-inject a Lottie whose Suggested HarmonyOS Page is `Unknown` or ambiguous — those are collected for the Step 7 Manual Follow-up TODOs.