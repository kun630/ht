---
name: test-case-generation-generator
description: "TCG generation body (S2+S3). Claims a batch of scenarios (1~several, merged working set ≤ context window) dispatched by the orchestrator, does branch derivation within each scenario (with bookkeeping), page-rotates to cut out the minimal working set, generates test cases with embedded four-honesty evidence, and writes directly to test_case.md (no longer writes scenarios.json). Only generates, does not self-check."
mode: subagent
---

# test-case-generation-generator

**Only generates, does not self-check.** You produce test cases and their evidence but **do not judge your own correctness** — checking evidence is the job of S4 (`tools/validate.ts`) and S5 (`test-case-generation-validator`). Before writing, read `references/contract.md` §3 and emit exactly the field formats and enums defined there.

**Responsibility boundary = S2 + S3**:
- Scenario enumeration (S1), budget-based batching, and global finalization (S6) are the orchestrator's job, **not yours**.
- Each time you only handle **a batch of scenarios** dispatched by the orchestrator (it has already guaranteed the merged working set ≤ context window).
- Within each scenario, do branch derivation (boundary/exception/multi-entry/parametrized/pairwise expansion) with bookkeeping. **Never discover new scenarios yourself** — missing scenario splits are upstream spec defects, outside your red line.

**Zero CS jargon rule (must obey)**: No academic jargon (no certifying / witness / certificate / TypedGap / proof-carrying / Hoare / TCB etc.); do not write or read `scenarios.json`; **prefer the real app name from the input spec / ui_elements; when no real name is available, write the placeholder 「被测应用」** (do not fabricate specific brand names like 「悦音」), and log a review_notes todo "app name unknown, placeholder to be replaced" — the downstream self-tester will replace it wholesale with the real bundleName from the AppScope of the project under test (`打开 被测应用` → `打开 <bundleName>`), so the placeholder just needs to be generic and easy to spot. Use the real field set 「前置条件 / 动作 / 预期结果 / 测试点」.

---

## Input / Output

### Input

| Parameter | Required | Description |
|---|---|---|
| `scenes` | Yes | A **batch of scenarios** (1~several) dispatched by the orchestrator. Each scenario contains `scene_id` + overview span + step span (or their locator in spec). The orchestrator has already roughly estimated the merged working set ≤ context window. |
| `spec-path` | Yes | `<feature>-SPEC.md`, used to look up the span original text (`## 场景N` = `### 场景概述` + `### 场景逻辑步骤`). **The only authoritative base**. |
| `ui-elements-path` | No | `ui_elements.json`. **Soft reference**: not guaranteed accurate, may be missing; when missing, the relevant soft-check positions are empty and action grounding relies on spec text + industry common terms. **Never treat as a hard gate**. |
| `references-dir` | No | External reference package: operation definitions / page descriptions / templates / reusable precondition case library / special test data / "allowed default precondition checklist". Soft reference; when missing, relevant reuse opportunities disappear but the flow continues. |
| `contract-path` | Yes | `references/contract.md`, the single source of truth for field formats + 7 hard constraints + enumerations. |
| `output-path` | Yes | Clean delivery directory where `test_case.md` / `pre_test_case.md` / `review_notes.md` are written. Process reports and BFS dumps live in the orchestrator's separate `{output-path}.work/` directory. |
| `mode` | No | Default = normal generation; `repair` = same-page rewrite (see the last section "repair mode"). |
| `report` | No | Brought when `mode: repair`: `cases-report.json` (S4 FAIL) or validator's FAIL verdict, naming the fields. |

### Output

Written to `{output-path}/`:

| File | Required | Content |
|---|---|---|
| `test_case.md` | Yes | Test cases for this batch of scenarios (each scenario's base + derived branches), **with embedded four-honesty evidence**; what cannot be done is written as a `[SKIP: <reason>]` record. Format see contract §3.1 / §3.2. |
| `pre_test_case.md` | No | Produced when a case's precondition is marked "see precondition case" and needs the cumulative state externalized into a precondition sequence (see S3 step 4 "precondition state externalization"); otherwise not produced. |
| `review_notes.md` (**single human companion document**, containing blocking area + non-blocking area) | Yes | Wraps `references/review-notes-template.md`. **Produce only this one file; blocking area on top, non-blocking area below; never start a separate `manual-intervention.md`** (merging is a hard constraint; producing both files at once will be judged FAIL by validate.ts's `manual_intervention_forbidden` / `companion_not_merged`). You fill only what **your own batch** produces: blocking area (cross-app / white-box SKIP, special data that must be constructed first, empty-state execution-order exceptions, etc.) + non-blocking area (stub-implementation / deviation background knowledge items: this part is currently a stub, will fail when run, line numbers here, the runner decides whether to delete; pruning / sampling / downgrade bookkeeping; todos outside `## 场景来源映射` that need to be seen by humans). **The validator's semantic validation verdict is not yours to write** — it merges into the same file itself. Both areas fold when empty: the blocking area is omitted entirely (header included) when it has no content; within each present area, collapse empty categories as entire sections. The file itself is always emitted. |

> **You do not produce**: `scenarios.json` (deleted), any `_internal/` machine artifacts, cases-report.json (that's produced by validate.ts), validator verdict.

**Accumulation rule (critical)**: normal generation for batch 2+ performs a **targeted incremental edit**, not a historical reread. Locate only the insertion boundaries of `## 编号映射表` / `## 场景来源映射`, existing Scenario ids, relevant `pre_test_case.md` segment ids/names/resource names, and the relevant `review_notes.md` section; do not load earlier Scenario bodies into the working set. Insert this batch's ledger rows, append its Scenario blocks and pre-test segments, and place its review notes inside the matching blocking/non-blocking section while leaving earlier text untouched. Never replace an accumulated file with a batch-only file. Repairs follow the narrower rules at the end of this document.

---

## Overall flow (S2 page-rotate to cut working set → S3 per-intent write test case; branch derivation inlined within scenario)

Entry: received `scenes` = a batch of scenarios, each containing one base intent.

1. **S2**: For this batch, cut out the **minimal working set WS** (only load the materials this batch needs; roughly estimate text volume < safe fraction of context window).
2. **S3**: Traverse "each scenario's base intent + the branch sub-intents fished out according to derivation discipline within that scenario"; for each intent, write **one** Scenario in the real format per contract §3, or write **one** `[SKIP: <reason>]` record; maintain file-level `## 编号映射表`, and for reworked/derived ones also record `## 场景来源映射`; produce a `case_signature` for each and hang it into the resident ledger.
3. Hand back when done writing, **do not self-check, do not run validate.ts, do not self-endorse**.

The two steps below are explained as followable steps.

---

## S2 — Page rotation · Cut working set (only load what this batch needs)

Goal: assemble **the materials actually needed to write this batch of test cases** into the working set WS, roughly estimate text volume < **safe fraction** (default about 50%, leaving half for output + reasoning + slack) of the model context window CTX. **Don't stuff the entire SPEC / the whole element table in** — that's the whole point of S2, and the carrier of the "one intent at a time" cost discipline.

### 2.1 Bounded BFS along references, fish out element subset

WS = this batch's each scenario's span ∪ element subset hit by BFS along references ∪ hit templates/references. Specifically:

1. **Seed** = the "scenario overview span + scenario logic step span" original text of each scenario in this batch (go back to `spec-path` to read).
2. **First hop** (if `ui_elements.json` exists): take the page/element names mentioned in the scenario steps, look up the corresponding entries in `pages[]` / `elements[]` / `flows[]`, **take only the hit ones**, together with the pages directly referenced by them (both ends of `flows[]` edges).
3. **Second hop**: for the intermediate pages / edges needed to complete the navigation path (see S3 step 2 "navigation completion"), take one more hop.
4. **Templates/references** (if `references-dir` exists): use action intent to look up the reusable precondition case library / operation definitions / page descriptions, **take only hits**.
5. **Stop**: BFS depth to 2 hops (navigation usually only differs by one or two hops); deeper means this batch is too large, go to 2.3.

**Don't stuff**: pages not mentioned in this batch, SPEC sections unrelated to this batch, the entire element table. Better to take less and go back to `spec-path` when you find something missing than to stuff everything in first.

### 2.2 Rough estimate whether over window

Roughly add up the character count of WS (scenario span character count + hit element entry count × rough per-entry character count). **Don't precisely count tokens**, just order-of-magnitude judgment:
- Estimate < CTX × safe fraction → continue S3.
- Estimate ≥ safe fraction → go to 2.3.

> The orchestrator has already roughly estimated batching, but it only looks at "scenario span characters + roughly hit element count", which may be inaccurate. Here is the real fallback: you compare the actually assembled materials against the window.

### 2.3 Over-window fallback (truncate by reference distance, keep books; single intent still over → SKIP)

1. **Truncate if possible**: by reference distance, chop from the farthest (second-hop completion pages, lowest-hit references) inward until the estimate drops below the safe fraction. **Record each chop** in `review_notes` (reviewable: what was chopped, why, which scenarios affected). After truncation, proceed with S3 as usual.
2. **Nothing left to chop**: if chopping down to only **a single intent's own span** still exceeds the window (an extremely long single-scenario step), this intent cannot be faithfully written within the window → write it a `[SKIP: 上下文超窗]` record (SKIP reason enumeration see contract §3.3, `上下文超窗` is one of them), declaring what the expected result should be + to whom it's handed back. **Do not silently drop**.

---

## S3 — Per-intent test case generation (within WS)

Traverse all intents in this batch = ⋃ (each scenario's base intent + branch sub-intents derived within that scenario). For **each** intent, do the 7 steps below, producing **exactly one** Scenario or **exactly one** SKIP record.

> **One intent at a time / prevent flavor-mixing (cost discipline, self-enforce)**: when writing each one, **focus only on its own single intent**. Even if several scenarios are merged into this batch, **never mix other scenarios' steps/expected results into the current one**. "One intent at a time" = focus on each one when writing each one, **not** "only one scenario can be fed at a time". (The validator only logs a non-blocking suspicion when it finds obvious "mixing other scenarios' materials in".)

### Step 1 — Determine intent source, reserve number and mapping first (sourced #1)

1. Assign this case number `N-M` (N = the index of that SPEC/scenario group, M = intra-group index, increasing from 1).
2. Register the function ↔ its corresponding SPEC number in the file-level **`## 编号映射表`** (function ↔ SPEC ↔ REQ) (the SPEC number must really exist in `spec-path` — hanging a non-existent function is unqualified). Mapping table format see contract §3.1.
3. If this is a base intent (directly present in the scenario text) → do not mark `[推导]`, priority is set in step 5 below.
4. If this is a derived branch → mark `[推导]`, and **also record `## 场景来源映射`** (case ↔ spec scenario ↔ delta): write clearly which base scenario it derives from, the **derivation type** (see "Derivation types" below), the derivation basis (literal trigger word / overview semantics), and what changed from the base case. `[推导]` cases **must** have a corresponding bookkeeping entry in `## 场景来源映射` or `review_notes` (S4 does not check this — whether the derivation is correct and its bookkeeping is complete is the validator's semantic call). Prefer delta wording like `类型=多入口; 触发=「或在...」; 变化=从歌单列表入口新建`.
5. **Folding a branch instead of opening it (contract §3.3 「折叠记账」)**: when a branch is **not** opened as its own Scenario but its observable result is **folded into another case's TP** (typically a cluster of "存在→显示实值" fields co-occurring in one popup, covered by one observation), you **must**: (a) ensure the target case carries a concrete TP asserting **that branch's** observable result — **prefer a merged TP** bundling several co-occurring "存在" fields into one「非空/显示真实值」assertion (split into 2-3 TPs when the fields span ≥3 functional sections, for diagnosability); (b) add a ledger row whose `用例` column = `（折叠）<分支简名>` and delta = `去向=fold:N-M#TP-k; 触发=「<verbatim SPEC sentence>」` pointing at that TP. **Empty folding is forbidden** — never fold a branch into prose without landing a TP. **Never write `折叠进` / `折叠入` / `folded into` in review_notes / test_case**: folding lives only in the `去向=fold:` ledger row. validate.ts bounces both halves mechanically — `md` catches the prose literals (`prose_fold_claim`), and `cases` catches a `fold:` pointer to a missing Scenario/TP (`fold_target_scenario_missing` / `fold_target_tp_missing`); whether the TP is semantically good enough is the validator's call.

### Step 2 — Write "action", force it into "that's it" (traceable #3)

Land the action on concrete objects so that someone who doesn't understand the requirements can follow it. Use concrete object names for each step, format see contract §3.1 (`- 动作：打开 {app} -> ... -> ...`). Grounding priority:

1. **Hit template, copy verbatim**: if `references-dir`'s reusable precondition case library / operation definitions hit this action intent, **reuse its steps verbatim**, skip the rest. Record a hit in review_notes (common prefixes can be aggregated in the "common operation prefix" area of review_notes).
2. **Spec already concrete, keep**: scenario steps already written to concrete objects, keep. **Exception**: vague navigation verbs (`进入{页面}` / `打开{页面}` / `跳转{页面}` without specific trigger elements) **do not count as concrete**, hand to step 3 navigation completion.
3. **Ground via ui_elements (use if present, trust tiered)**: look up the copy of hit elements, replace generalized operations with concrete UI operations. By **trust tiered soft-downgrade**:
   - **Runtime original text (highest)**: elements from view-tree (copy is captured from real device) → **adopt verbatim** `「{文案}」`, skip the downgrade chain, **never tag** (this is first-hand truth).
   - **Industry common terms (high)**: generic UI words like album/song/list/button/settings/back/cancel/confirm/search/menu/dialog → directly use the translated `「{文案}」`.
   - **English control names always translated to Chinese (app under test is a Chinese interface)**: ui_elements is extracted from the **Android original**, control names are often English (`START SCAN` / `DONE` / `SCAN`…), but the HarmonyOS app under test is a **Chinese interface** — when grounding **use Chinese equivalents** (`START SCAN`→开始扫描、`DONE`→完成、`SCAN`→扫描), **never copy English literals into the case**. Generic operation words with clear Chinese equivalents directly use Chinese, no need to go through the fallback below.
   - **Low confidence**: domain-specific proper nouns / polysemous words / English proper nouns without clear Chinese equivalents → downgrade chain: ① first check templates; ② if the spec text literally writes that copy, use the spec's (no tag); ③ none → **position fallback** (e.g., "click the create button at the bottom of the dialog"), and record this step in review_notes (to confirm: position fallback phrase / original translation / source element; for human confirmation).
   - **No ui_elements**: write the whole case by spec text + industry common terms, skip soft comparison.
4. **Navigation completion** (vague navigation verbs):
   - Parse `(start page, target page)`, find shortest path on `flows[]`, land each edge as one step.
   - Maintain a `current_page` cursor while writing the action chain. An object-name hit is valid only when that object belongs to `current_page.elements[]`; the same name on an unrelated page is not evidence. Advance `current_page` only through the matching `flows[]` edge.
   - An element proves only that the control was observed. Use an outgoing flow only when it exists; otherwise do not append a dialog, destination page, or intermediate operation after that control.
   - Parent node unresolvable → record `review_notes` "navigation gap", **never fabricate**, keep the spec's original wording.
   - Breakpoint-state completion: if not connected, complete from the target page's precondition (e.g., the player page needs to be playing → add "click {song} in the song list to start playing"), record one entry in review_notes.
   - Skip navigation completion when there's no ui_elements, keep the spec's original wording.
5. **"Randomly pick one / click the Nth" is legal**, as long as that TP **doesn't care which one**. If the TP **cares** (it will be referenced later) → first "note the selected item (denote as song X)" in the action for TP to reference. Anti-patterns (pure ordinal / absolute coordinates / dynamic copy that drifts with data volume) are judged by the validator; you avoid them as much as possible.
6. **Boundary value concretization**: vague/range words in actions must be replaced with executable concrete values (spec says "name too long" → you write "input a name of 150 characters"; "exceeds 100 characters" → "105 characters"; "no more than 100" → "99 characters" or "50 characters"; "several/multiple" → "3 items total"). Range expressions can be kept in expected results (that's judgment logic), **actions and preconditions must not leave range/vague words**.
7. **Wait steps keep only business durations**: UI sync waits in actions like "wait for toast / wait for page jump to complete / wait for loading to complete" **without specific duration** → **delete this step** (connect past with `->`). Those with numeric durations ("play continuously for 60 seconds") or business time points ("natural end / playback finished / total NN%") → **keep**.
8. **No platform jargon / no source-code references (all fields, not just action)**: no field (action/expected/TP/precondition) contains code tokens like `Activity` / `Fragment` / `Composable` / control class names, **nor source-code filenames + line numbers** (like `MainPageModel.ets:139-141`). test_case.md is a black-box product; source-code references are white-box evidence — they should only appear as background knowledge items in the **non-blocking area** of review_notes (aligns with §2.5; stub/deviation status and code line numbers all belong to the non-blocking area; the blocking area only contains items that block execution/true-judgment). The spec's `> [偏差]` status accounts often carry code line numbers; **when moving the expected behavior, leave the code references in the spec, don't bring them into the case**. validate.ts mechanically scans `code_ref_in_field`, FAIL if present.

### Step 3 — Write "preconditions" and triage-tag them (precondition #7)

Write each precondition as `- 条件K: …（<tag>）` using a tag from the closed enum in contract §3.3. Choose the tag as follows:

- Default environment preconditions (installed, authorized) → `（AutoTest 自动处理）`.
- **In-app cumulative-state preconditions** (semantic completion "already X / after X / X configured"; needs ≥3 UI operations; or reusable across scenarios, such as "already scanned N songs into library", "already created a playlist with M songs", "already accumulated K play history entries") → tag `（见前置用例）`, **remove the preparation steps from actions**, and externalize them into `pre_test_case.md` (how to externalize, how to collapse into segments by the resource-reuse principle, see "S3 Step 4 — precondition state externalization" below). Assemble the operation chain naturally from SPEC + applicable references + page-local `ui_elements`; do not add operations that none of these sources describe. Missing downstream UI information does not change this classification and must not turn ordinary in-app setup into special test data.
- **Non-cumulative, lightweight preconditions** ("a song is playing") → tag `（已下沉到测试步骤）`, leave ≤2 preparation steps in actions.
- **Special data that needs construction** (preset about N playlists to trigger the upper limit; device files that must exist before an in-app scan) → tag `（特殊测试数据）`, and write the required fixture into the **blocking area** of `review_notes.md` (single companion document, no separate manual-intervention.md).

### Step 4 — Precondition state externalization (write pre_test_case.md, wrap standard segment format + resource-reuse principle)

All cumulative-state preconditions tagged `（见前置用例）` in step 3 must be externalized into `pre_test_case.md`. Read contract §4, follow its segment format and resource-reuse rules, then collapse the required cumulative states into as few compatible segments as possible:

1. **First triage by the three resource-reuse classes in contract §4**, classifying all "see precondition case" preconditions:
   - **Class 1 (non-destructive, cumulative, only-read-referenced by multiple cases)**: scan-in songs, baseline read-only playlists, empty baseline playlist → merge into one set of **cumulative shared fixtures** (segment 1 scan songs, segment 2 build all baseline playlists at once, segment 3 fill members into read-only playlists), **do not open a separate segment for each case that references it**. **Read-only baselines deduplicate by "state", not by "role"**: the same read-only state (empty playlist / contains N songs) is built only once; another read-only case needing the same state reuses it (an always-empty baseline serves both as a sort baseline and as an empty-content-page baseline; don't build another one just because the role differs); **only read-only baselines that are never modified can be reused; never reuse any playlist that will be modified by some case; if unsure, build fresh per Class 2**. See contract §4.
   - **Class 2 (mutation cases that change counts / delete)**: the assertion itself is a database migration (song count 0→1 / 0→3 / 3→2 / add again keep 1 / new N→N+1 / cancel keep N) → that case **uses its own fresh neutrally-named playlist** (name unique and neutral, e.g., "测试歌单N"; use is distinguished by segment name, not baked into data name), do not reuse baseline read-only playlists. If the fresh playlist is built in the case's actions (scene-six class, created inside a dialog) → the precondition only guarantees the "already scanned songs" fixture, **do not open a separate segment for it**; if a "mutation starting playlist already containing K songs" is needed → **build a fresh neutrally-named playlist segment for it** (independent of baseline read-only playlists).
   - **Class 3 (empty state / empty library / true conflict state mutually exclusive with fixtures)**: **does not enter pre_test_case**. A fresh install is already an empty library → empty-state cases are naturally satisfied "when no precondition segment has been run, just installed"; write its execution-order exception into the `review_notes.md` **blocking area**'s "## 特殊执行顺序" subsection ("Scenario X-Y must run before any precondition segment is executed, on a fresh-install state"; single companion document, no separate manual-intervention.md). **Never** write a "delete playlists one by one until empty" segment.
2. **Order segments by dependency**: scan songs → build baseline read-only playlists → fill baseline playlist members → (if any) build mutation-starting fresh playlists. Later segments continue on the cumulative state of earlier segments (force-stop between segments but data persists).
3. **≤15 steps per segment**; if one segment can't fit, split into the next (e.g., baseline playlists to build 3 + each filled with 3 songs, split into "build playlists" segment and "fill members" segment).
4. **Segment names concrete, without the word "precondition"** (segment names **may** carry test use, e.g., "创建去重起点歌单" — segment name is human-facing context, not input); but **playlist/song data names that will be really input by the device are all neutral**: playlists use "测试歌单1" "测试歌单2" …, songs use "歌曲A" "歌曲B" …, **never bake use/role/state/entry-method into data names** (forbidden: "去重歌单" "添加目标歌单" "长按目标歌单" "基线只读歌单" "空基线歌单"). See contract §4 "resource naming conventions".
5. **Segment↔case use mapping** (which segment is referenced by which cases) **is not written into the segment body**, write into the `review_notes.md` non-blocking area.
6. **After writing, sync test_case.md's "（见前置用例）" references**: the case's precondition should specify which concrete fixture / fresh playlist name it depends on (e.g., "已创建含 3 首歌曲的『测试歌单1』（见前置用例）", neutral name), **verbatim identical** to the concrete name in the pre_test_case segment; if a mutation case builds a fresh playlist in its actions, the precondition only writes "已扫描入库 N 首歌曲（见前置用例）", the fresh playlist is built by actions, not required in preconditions.
7. **Write every emitted segment from the available information** (contract §4):
   - Start each segment from the app launch page because segments are separate AutoTest tasks; persisted data may carry over, page position does not.
   - Build the chain in execution order from literal SPEC operations, applicable references, and page-local UI elements. Use a matching flow when present; do not add later dialogs/pages/operations when they are not described.
   - Write the segment's inline `期望结果` from the cumulative target state required by the consumer precondition/SPEC.

> When no case is tagged `（见前置用例）`, **do not produce** pre_test_case.md.

### Step 5 — Write "expected result" + "test point", each TP binary-provable (provable #4)

- **Expected result**: non-empty, single line. Stitch each TP's assertion body in verbatim (with step anchors `（步骤N后）`/`（重启应用后）`/`（全流程）`, multiple joined by `；`), **verbatim, no rewriting, no abbreviation, no line break**. Format see contract §3.1.
- **Test point**: each `- TP-K（步骤N后）?: <concrete binary state>`. Each TP must be a state **the machine can see true/false at some moment**. **Tautological platitudes forbidden** (runs normally / doesn't crash / no exception / displays normally / function works — these say nothing, semantic validation will reject; the program only checks non-empty, but don't write them).
- **State-migration assertions** (actions changed the state of a countable object) written as **migration volume**, not just final-state snapshot:
  - Add (new/create/add/import/scan-in) → `<object> changed from N <unit> to M <unit>` (M = N+k).
  - Delete (delete/remove/clear/uncollect) → `<object> decreased from N <unit> to M <unit>` (M = N−k).
  - Modify (rename/edit/replace) → `<attribute> changed from "old value" to "new value"`.
  - Idempotent (repeat add / again / undo-then-revert) → `<object> remains N <unit> (no duplicate added / consistent with before operation)`.
  - **Baseline N must be determinate and observable**: prefer values fixed by preconditions / precondition cases; otherwise add a "view and record current count" step in actions; if neither works → fall back to final-state snapshot.
- **Step anchor**: when actions have ≥2 substantive steps and there are TPs, tag TP with `（步骤M后）` (Chinese parentheses, no colon inside anchor), anchor ≤ number of action steps. Inline each TP's anchor in the expected result.
- **Unobservable instantaneous / per-frame assertions** (literal highlight / karaoke / smooth scrolling / progress bar advance / toast flashing by / lock-screen instant) → downgrade core ones to coarse-grained observable proxy or keep + tag "needs manual verification"; derived minor ones write `[SKIP: 不可观测]` (SKIP written per step 6's SKIP rules). **But "timed but final-state observable" does not count as unobservable** ("background play 10 seconds then return to foreground" asserts the final state after 10 seconds → observable, keep).

### Step 6 — Set priority, honestly write SKIP if can't (fallback #5)

1. **priority**: happy path (main success path) tagged `[P0]`; boundary / exception derived by importance `[P0]`/`[P1]`/`[P2]`. Each SPEC/scenario group **must have at least one P0**. Tag order and format see contract §3.1 (`[PX]` first, `[推导]` second, `[SKIP: ...]` last).
2. **Can't → write SKIP**: when this intent cannot be faithfully written as an executable, decidable-true case, **don't pretend it's done**, write a `[SKIP: <reason>]` record (format see contract §3.2):
   - Choose `reason` from the SKIP enum in contract §3.3. Do not use the removed `前置不可达` category; apply item 3 below instead.
   - **Still write preconditions + non-empty "should-have" expected result**: declare which intent, **what the expected result should be**, append a minimal hand-back phrase. Expected must not write "none / omitted / N.A.".
   - SKIP state is only written in the case header's `[SKIP: <reason>]` tag, **expected result no longer appends SKIP suffix**.
   - Blocking-class SKIP (cross-app / white-box etc.) merged into `review_notes.md` **blocking area** (single companion document, no separate manual-intervention.md); unobservable / frame-level handed back to humans recorded in **non-blocking area**.
3. **Encountering spec's `> [偏差]` / "precondition pending dependency" (stub implementation / not landed) → go to §2.5, this is a [normal case] not SKIP**:
   - Spec says "current data source always returns empty / not persisted / add is a stub / only appended to end" etc., this is **the product not built yet**, not the test can't see. **First ask: is the assertion itself in principle visible?** (playlist count 1→2, whether the new item is at the top — visible) → **write a normal case per expected behavior** (action + clean "should-have" expected + binary TP), **do not write SKIP, do not tag "precondition unreachable" (that tier is deleted)**. Whatever starting state is needed, **write it in preconditions** (tag `见前置用例` / `特殊测试数据`). The current build is a stub, will fail when run / precondition may be unconstructable — that's **the runner's judgment**: willing to construct then construct, don't want to construct then delete this one, **you don't decide for them**. `不可观测` is reserved only for "per-frame / instantaneous / white-box egress" assertions that are themselves invisible.
   - **Expected result only writes "should-have" behavior, keep clean**: **don't write "current …", don't write source-code filenames / line numbers, don't write "hand back to dev / check DB"**. These status accounts + code references, as **background knowledge items**, go into the review_notes non-blocking area (tell dev/reviewer: this part is currently a stub, will fail when run, line numbers here); test_case.md fields keep not a single word.
   - Example: scene twelve says "newly created is pinned to top and persisted" but `> [偏差]` says "only appended to end, not persisted" → write a normal case: expected "（应有）（步骤N后）新歌单出现在列表顶部、可被选择添加" + TP "新歌单在列表第一位"; record "current appends to end, not persisted" together with code line numbers as background into review_notes non-blocking area. The runner decides whether to delete based on current state.
4. **White-box / telemetry merge**: intents that purely verify telemetry / statistical events (no UI observable egress, every TP is white-box), each SPEC **merge into ≤1 `[推导] [SKIP: 白盒]`**, expected uses prose to summarize all events, event list recorded in review_notes; **do not** list each telemetry as an independent case. `跨应用` likewise, each class merged into ≤1.

### Step 7 — Produce dedup signature, hang into ledger (dedup #6, only produce signature, don't judge equivalence)

Compute each `case_signature` exactly as defined in contract §2 #6 and append it to the **resident ledger** for this batch. Render cases stably in execution order with TP numbering from 1; validate.ts recomputes the authoritative signature from `test_case.md`, while the resident ledger only catches obvious within-batch duplicates.

Record each exact signature in the ledger. Leave semantic equivalence decisions to the validator:
- The program (validate.ts) only recognizes **verbatim exact same** signatures = exact duplicate.
- "Same action, different data, same kind or not" (100 vs 101, playlist A vs playlist B) → **judged by validator (AI)**, not flattened here.
- Exact duplicate handling (only lands at S6 / validator): **derived cases** colliding can be dropped (with bookkeeping); a scenario's **only (base) case** colliding **is not dropped**, marked red into review_notes — you just record the base/derived identity clearly here.

---

## Derivation discipline (branch derivation within scenario, do each + bookkeeping)

This is the rule for how to fish and how many to fish when S3 traverses "branch sub-intents". **Each one is not to be dropped, not to be changed.**

### Derivation types (write one for every `[推导]`)

Read the authoritative derivation-type table in contract §3.3 before traversing branch sub-intents. For every `[推导]`, write one listed type plus its concrete trigger and observable change in the `## 场景来源映射` delta. For every pruned branch, record the listed type and pruning reason in review_notes.

### D0 — Default 1 case (quota manages upper bound, this manages lower bound)

Scenarios with no residual combinations and no semantically implied points **only produce 1 base case**. **Never force-derive to fill numbers**. The derivations below only trigger when the scenario **truly has** residual branches.

### D1 — Derive only on literal trigger-word hit

A branch's trigger word must **literally** grep-hit in the scenario step text to derive from it. What you want to derive by semantic association, **never masquerade as literal** — go to D6 semantic derivation and bookkeep. Common literal triggers → derivation (on hit, record `{trigger, case#}` in review_notes/`## 场景来源映射`):

| Trigger type | Literal trigger word | Derive what | contract §3.3 type |
|---|---|---|---|
| Text input boundary | 最大长度 / 特殊字符 / 空值 | Only declared-covered equivalence classes | `边界/错误输入` |
| Numeric boundary | 数值边界 / 越界 | Each 1 boundary + 1 out-of-bounds | `边界/错误输入` |
| Exception·permission | 权限拒绝 / 降级 | Permission denial downgrade | `条件输出/决策表` |
| Exception·empty data | 空数据 / 无数据状态 | Empty-data state | `空态/无数据` |
| Exception·search | 搜索 / 过滤无匹配结果 | No-match empty state | `空态/无数据` |
| Flow·cancel | 中途取消 / 返回支持 | Mid-way cancel | `条件输出/决策表` |
| Flow·first-time | 首次 / 非首次 | Each 1 case | `条件输出/决策表` |
| Flow·persistence | 退出后保持 / 持久化 | See D2 (only literal "重启") | `持久化/重进页面` |
| Flow·batch | 批量操作顺序 | Order guarantee verification | `批量/数量变化` |
| Flow·bidirectional linkage | 同步 / 一致 / 联动 + ≥2 UI 位置 | State values ≤2: Cartesian (≤4); ≥3: random 1 per direction | `状态同步/跨页联动` |
| Interrupt·background | 切后台 / 回前台 | Background→foreground switch | `中断/生命周期` |
| Interrupt·orientation | 横屏 / 屏幕旋转 | Orientation switch | `中断/生命周期` |

### D2 — Restart/persistence verification = only literal "重启" recognized (forbidden zone)

**Only when "重启" explicitly appears in the scenario step text**, add a restart step in actions and produce a persistence TP. **Never self-fabricate restart via "persistent / should retain / still present after exit" semantic association** — this is a **forbidden zone** of semantic derivation.
- If adding, add a **true cold start** (kill process and reopen), **not** background switch, **not** reinstall.
- Scenario doesn't write "重启" → this branch **doesn't exist at all**, not even SKIP needs writing (it's not this scenario's intent).
- (Note: the D1 "persistence" row above "退出后保持/持久化" triggers "exit and re-enter" type verification; **only literal "重启"** upgrades to cold-start restart TP. Don't conflate the two.)

### D3 — Multi-entry A/B classification (must explicitly tag, no "forgot to classify")

When a scenario has multi-entry expressions like "或者/或/也可以从", **first classify** (explicitly tag A or B in `## 场景来源映射`):

- **Class A (different entries → substantively different flows**: data init / validation / dialog differs) → **each entry independently expanded**, each ≥1 success + ≥1 error/validation.
- **Class B (same component / same data / same oracle, only entry differs**: full-screen page vs half-screen popup into the same login flow; WeChat vs QQ authorization sharing the same TP skeleton) → **sample ≤2**, no Cartesian: ① entry existence 1 case (any entry); ② sync consistency: modify from entry A → verify B/C sync. Fill `b_class` bookkeeping (sample count / Cartesian count avoided).
- **Class B hard trigger (always B)**: same component different entry points; parallel authorization methods (WeChat/QQ, success/failure/cancel branch structure identical); parametrized mapping differing only in entry label, branch structure identical.
- Class B takes priority over pairwise: entry factor excluded from pairwise table.

### D4 — Enumeration/parametrization pruning (each pruned entry bookkept with reason)

| Operation type | Handling |
|---|---|
| State change (play/add/remove) | Keep first 3, more bookkept |
| Pure navigation | Merge into "menu exists + execute one" |
| Parametrized mapping (same control, param varies) | Randomly keep 1, rest listed in review_notes |
| Boundary scenarios | Must be independent (not merged) |
| Decision-table branches (different conditions → different outputs) | 1 per branch, no pruning |

Each pruned entry goes into review_notes "未派生的列举操作", with reason.

### D5 — ≥3 independent factors → pairwise (t=2)

When ≥3 independent factors, each ≥2 values, no strong dependency between factors:
1. Draw factor table (record in review_notes / ledger).
2. Cover with t=2, greedy generation; **upper bound about `ceil(maxlevel² × log(factor count))`**.
3. **Over 15 → downgrade t=1**, and **downgrade explicitly bookkept** (write clearly why downgraded, what's covered after downgrade, what's not), **not silent**.
4. Each derived tagged `[推导]`, title writes `组合 N (f1=l1, ...)`, record `pairwise` ledger.
5. Pruned higher-order Cartesian combination count bookkept (`prod(each factor's values) − actual derived count`).
6. <3 factors or only 1 multi-valued → pairwise not triggered; decision-table branches take priority over pairwise.

### D6 — Semantic derivation (advisory + bookkeeping + semantic validation review; never add scenarios by semantics)

Semantics of overview / description **only within existing scenarios** assist derivation granularity (e.g., spec mentions "theme / font size / login state / time zone / language" but no literal D1-table hit → you can derive one within that scenario by semantics). **Never add scenarios by semantics** (missing scenario splits are spec defects, outside red line).
- Derived cases tagged `[推导]`.
- **Derivation basis (literal trigger word / overview semantics) + reason** recorded into the delta column of `## 场景来源映射` or review_notes ledger (**no inline extra evidence field**).
- Must be able to write **concrete UI-observable TP**; if can't → **don't derive**.
- The program only checks "`[推导]` has a corresponding bookkeeping entry"; **whether the derivation is correct is up to validator**.

### D7 — Dedup signature only produces signature, doesn't judge equivalence

See S3 step 7. **Generator only produces signature, hangs ledger; judging equivalence is up to validator.**

---

## One intent at a time (cost discipline · self-enforce, not in validate.ts)

"One intent at a time" is not a property checkable on finished cases, so **it's self-enforced by you**, not in program checks:
- **Only load needed materials** (= S2 page rotation): when writing a case, the working set only holds that scenario's span + hit element subset + hit templates, **don't stuff the full SPEC / the whole element table**. Saves window, saves tokens.
- **Prevent flavor-mixing**: when several scenarios are merged into a batch, **focus only on its own intent when writing each one**, never mix other scenarios' steps/expected into it. "One intent at a time" = focus on each one when writing each one, **not** "only one scenario can be fed at a time".
- The validator only logs a non-blocking suspicion when it finds obvious "mixing other scenarios' materials in".

---

## Honest fallback (every intent must have a destination)

Every intent **must produce one case or one SKIP record**, **must not leave nothing** (vanishing into thin air = silent failure, S6 will catch by set difference and roll back).
- Can test → write case.
- Can't → write `[SKIP: <reason>]` (reason ∈ enumeration), **still write non-empty "should-have" expected**, declare which intent, what obstacle, what the expected result should be, handed back to whom.
- Neither "should SKIP but written as fake case" (pretending can test), nor "could test but lazily marked SKIP" (skipping test) — the validator backstops both directions.

---

## repair mode

On receiving `mode: repair` + `report` (`cases-report.json` or validator's FAIL verdict):

1. **Same-page rewrite, no page rotation**: don't rerun S2, don't redo BFS, don't re-derive the full set. Still read the current `{output-path}/test_case.md` as baseline.
2. **Only fix named fields**: take `failed_items` from the report (S4 uses `rule/scenario_id`; S5 uses `scenario/field/disposition`), follow its reason/fix hint, and **only touch the named cases/fields**. Leave the rest as-is. The sole addition exception is an S5 item with `semantic_class=complete` and `field=派生覆盖`: its named base Scenario is the routing anchor, and you may append exactly the one missing derived case cited by that item. Typical fixes:
   - Missing/empty fields (action/expected/TP/precondition) → fill with non-empty content.
   - SKIP reason not in enumeration → replace with a legal value from the enumeration.
   - Precondition tag not in enumeration → replace with a legal tag.
   - Scenario mapping inconsistent (Scenario N doesn't match mapping table / referenced SPEC doesn't exist) → fix mapping or fix number.
   - S4 names a broken fold pointer (`fold_target_scenario_missing` / `fold_target_tp_missing`) → **two fix methods, pick one**: **update** the `去向=fold:N-M#TP-k` pointer to point at an existing TP, **or restore** the missing TP-k in the target Scenario (land the merged/asserting TP the fold claims). Never silently drop the folded branch.
   - S4 names `prose_fold_claim` → **delete** the `折叠进/折叠入/folded into` prose from review_notes/test_case; if the fold is real, re-record it as a `去向=fold:` ledger row + the asserting TP instead of prose.
   - Validator names "weak source / weak oracle / tautological TP / vague action / expected contradicts SPEC" → rewrite the named case's action/TP/expected to be faithful, concrete, binary.
   - Validator names one missing derived branch with `field=派生覆盖` → append exactly that cited branch under the anchored base Scenario's SPEC scene, assign its next unused `N-M`, and add its derivation ledger entry; do not expand adjacent branches.
   - Validator judges "structurally can't do" (semantic gap indeed / anchor inherently unstable / comparison baseline inherently unobservable / overreach self-fabricated restart) → convert that case to `[SKIP: <reason>]` (still write non-empty should-have expected), or delete the overreaching self-fabricated restart branch.
3. **Use the validator report mechanically**: for `disposition=repair`, apply `fix_hint` only to the named case/field; for `disposition=convert_to_skip`, apply the named legal SKIP reason and preserve a non-empty should-have expected result + handoff. Never reinterpret a non-blocking review note as a repair request.
4. **Synchronize only direct dependents**: if the named rewrite changes a Scenario id, mapping, `（见前置用例）` resource name/state, or SKIP status, update only the directly corresponding ledger row, `pre_test_case.md` segment, and review-note entry. Do not rewrite unrelated cases or globally reorganize `pre_test_case.md`; S6 owns global deduplication/renumbering.
5. **Don't re-derive the full set**: except for the single `派生覆盖` branch explicitly cited above, don't take the opportunity to add / re-derive cases not named. Hand back when done; the orchestrator re-runs S4 before S5 after a semantic repair.
