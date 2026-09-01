---
name: a2h-spec-design-pipeline
description: "Per-spec Android→HarmonyOS migration orchestrator driven by a specs.json list. For each listed spec it first calls a2h-spec-design to generate that spec's SPEC_DESIGN_N.md into a caller-specified design output directory, then calls a2h-arkts-convert-pipeline to convert that spec's business logic/behavior into the HarmonyOS project (logic coding → build → code-review → self-test) — it generates and verifies logic/behavior code (ViewModels, services, repositories, data/DB/Preferences access, navigation), NOT ArkUI page layouts — then calls a2h-module-semantic-docs to incrementally refresh the changed modules' semantic docs, then commits the spec's residual changes as 'spec N'. Use when the user supplies a specs.json (a list of behavioral specs to migrate, each pointing to a spec.md), an Android source project directory, a target HarmonyOS project directory, and a design-file output directory, and wants the design→convert→docs→commit flow run for every spec. For UI-page migration from captured Activity snapshots use a2h-ui-spec-pipeline instead. Triggers on phrases like 'specs.json 迁移', '逐 spec 迁移安卓到鸿蒙', 'spec pipeline', 'a2h-spec-design-pipeline', 'a2h-spec-pipeline', '批量生成设计并转换', or any request that pairs a spec list file with android + harmony project paths for the design-then-convert flow."
argument-hint: <specs.json> <android_project_dir> <harmony_project_dir> <design_output_dir> [--skip-test true|false] [--engine gitnexus|codegraph|homegraph] [--engine-mode auto|off|required]
---

# a2h-spec-design-pipeline — specs.json 驱动的逐 spec「设计 → 转换」流水线

This skill is a thin **orchestrator**. It owns no conversion logic of its own; it iterates a `specs.json` list and, for **each** spec, chains existing skills in order:

1. **`a2h-spec-design`** — generate that spec's `SPEC_DESIGN_N.md` design document from the spec file + its UI operation sequence + the HarmonyOS project's semantic docs (`project_design.md` / `database_design.md` / `preferences_design.md`). The engine (Homegraph, GitNexus, or CodeGraph) is selected at run time via `--engine` and `--engine-mode`.
2. **`a2h-arkts-convert-pipeline`** — convert the spec's **business logic / behavior** into the HarmonyOS project (Logic Coding → build → code-review loop → self-test loop), passing the spec file plus the Stage-A design file as `--spec-design-file` (the binding module/scope/data constraint). It generates and verifies **logic code**, not ArkUI page layouts — see **Scope** below.
3. **`a2h-module-semantic-docs`** — refresh `project_design.md` / `module_design.md` for the modules this spec's code changed (incrementally — only user-code-driven updates). The engine is selected via `--engine` / `--engine-mode`.
4. **git commit** — commit the spec's residual working-tree changes (design file + refreshed semantic docs, plus any code the pipeline left uncommitted) as `spec N`.

Each skill is invoked as it documents its own inputs — this skill only supplies the right paths per spec and enforces ordering.

**Execution model — every stage runs in an isolated sub-agent (this is what keeps the loop from stalling).** Stages A / B / B2 are **not** run by invoking the sub-skill with the Skill tool in this orchestrator's own context. Instead, each stage is dispatched to a fresh **sub-agent** via the `Agent` tool; that sub-agent invokes the sub-skill inside its **own** context, carries out its steps, and returns only a short **structured JSON result** to this orchestrator. The sub-skill's full SKILL.md text therefore expands inside the sub-agent — it never lands in this orchestrator's conversation, so the orchestrator's context stays small and the "injected SKILL.md misread as a new user turn" failure (the single most common cause of the loop pausing after a few specs) cannot happen here. A second benefit: `a2h-spec-design` (Stage A) and `a2h-module-semantic-docs` (Stage B2) both declare `disable-model-invocation: true`, which on some harnesses blocks the **orchestrator** from Skill-invoking them directly — dispatching them **inside a sub-agent** sidesteps that block (the sub-agent, not the orchestrator loop, issues the Skill call). Only the lightweight bookkeeping — reading the structured result, updating the state file, and the Stage C `git commit` — runs in the orchestrator itself. See **Execution model** and **State persistence** below.

**Scope — spec logic, not UI rendering.** `a2h-arkts-convert-pipeline` (Stage B) is a **logic-conversion** engine: its stages are Logic Coding (business logic → ArkTS) → build → code-review loop → self-test loop. It generates and verifies each spec's **business-logic / behavior code** (ViewModels, services, repositories, data entities, DB/Preferences access, navigation wiring); it does **not** synthesize ArkUI page layouts. Accordingly this pipeline migrates **behavioral specs**, using each spec's `ui_sequence` and its Stage-A design purely as navigation/ownership/data context for the logic — not as a UI-rendering instruction. For UI-page migration from captured Activity snapshots, use `a2h-ui-spec-pipeline` / `a2h-batch-ui-align` instead.

**All user interaction is confined to the Initialization phase.** Every check, prerequisite, and decision is resolved before the spec loop begins; once conversion starts the loop runs autonomously to completion, logging per-spec failures instead of pausing. See **Initialization** below.

> **Note on commits.** `a2h-arkts-convert-pipeline` runs sub-agents (logic-arkts-coder, build-fixer, code-reviewer, review-fixer, self-tester, self-test-fixer) that **create their own git commits** in `HMOS` as they go. So by the time Stage B returns, the spec's code is already committed in pieces. Stage C therefore commits only the **residual** working-tree delta (the Stage-A design file, the Stage-B2 semantic docs, and any leftover changes) as one `spec N` marker commit — it does **not** squash the pipeline's internal commits. A spec is thus a *range* of commits ending in `spec N`, not a single squashed commit.

## Inputs

Parse the arguments from the user's message (natural language is fine — no fixed order): three required paths, the design-output directory, plus the optional `--skip-test` and `--engine` flags.

| Variable | Meaning | How obtained |
|---|---|---|
| `SPECS_JSON` | Path to the `specs.json` list of specs to migrate (required) | user argument |
| `ANDROID` | Android source project root (required) | user argument only — **not** carried in `specs.json` |
| `HMOS` | Target HarmonyOS project root (required) | user argument only — **not** carried in `specs.json` |
| `DESIGN_DIR` | **Output directory for the generated `SPEC_DESIGN_N.md` design files** — the pipeline passes an explicit `--output-file <DESIGN_DIR>/SPEC_DESIGN_<N>.md` to `a2h-spec-design` per spec in Stage A. Accepted as an explicit argument (e.g. `design_output_dir`, `--design-dir <dir>`, "设计文档输出目录"). | user argument; when the user does not supply one, default to `<HMOS>/spec_design/` |
| `SKIP_TEST` | Whether to **skip** the per-spec on-device self-test loop — forwarded to `a2h-arkts-convert-pipeline` Arg 9 for every spec. `true` = skip testing (design + logic convert + docs + commit only); `false` = also run each spec's Stage 4 self-test loop. Accepted as `--skip-test true\|false` (or "跳过测试"/"做测试"). | user argument; **default `true`** when not supplied. Only `false` runs the tests. |
| `ENGINE` | Which code-analysis **engine** drives the design + semantic-docs stages: `gitnexus`, `codegraph`, or `homegraph`. Both stages pass `--engine <ENGINE> --engine-mode <ENGINE_MODE>` to the merged skills (`a2h-spec-design` and `a2h-module-semantic-docs`). Accepted as `--engine gitnexus\|codegraph\|homegraph` (or "引擎"/"分析工具"). | user argument; **default `homegraph`** when not supplied. |
| `ENGINE_MODE` | How strictly engine evidence is required by the merged skills: `auto` (best-effort, fall back to local analysis on failure), `off` (disable engine evidence), or `required` (abort when the engine cannot produce usable evidence). | user argument; **default `auto`** when not supplied. The run-wide value is fixed before the loop starts and passed unchanged to every spec's Stage A and Stage B2. |

If any required input is missing or a path does not exist, **ask the user** — do not guess. `DESIGN_DIR` is created on demand in Initialization (I3) if it does not exist yet. `SKIP_TEST` defaults to `true` (skip testing) when the user does not pass `--skip-test`. `ENGINE` defaults to `homegraph` and `ENGINE_MODE` defaults to `auto` when not supplied. All such checks live in the **Initialization** phase.

### `specs.json` format

A JSON object with a top-level `specs` array. Each element describes **one spec** to migrate. The Android/HarmonyOS project roots are **not** part of `specs.json` — they are supplied separately as the `ANDROID` / `HMOS` skill arguments and apply to every spec. See `references/specs.example.json`.

```json
{
  "specs": [
    {
      "path": "D:/specs/spec_0001_MainActivity.md",
      "ui_sequence": "根页面"
    },
    {
      "path": "D:/specs/spec_0002_SettingsActivity.md",
      "ui_sequence": "根页面 → 菜单 → 设置"
    }
  ]
}
```

Per-spec fields:

| Field | Required | Meaning |
|---|---|---|
| `path` | **yes** | Absolute path to the spec's markdown file (the atomic-scenario requirement spec). It is the `input_file` to `a2h-spec-design` (Stage A) **and** the `spec-file-path` to `a2h-arkts-convert-pipeline` (Stage B). The design output is **not** named after this file — the pipeline forces `SPEC_DESIGN_<N>.md` (N = the spec's 1-based index) via `--output-file`, so spec-file names/stems may repeat freely. |
| `ui_sequence` | no | The UI click path that reaches this spec's page from the app root, as a ` → `-joined chain of clicked element labels (e.g. `根页面 → 菜单 → 专辑 → 专辑列表设置`). Passed **verbatim** to `a2h-spec-design` as the `"<ui_operation_sequence>"` argument (it becomes the design's `### UI 操作序列`). The root spec's page is just `根页面`. When absent, pass an empty string. |

The Android/HarmonyOS project roots apply uniformly from the `ANDROID` / `HMOS` skill arguments — there are no per-spec project overrides.

Order in the `specs` array is the migration order. **Preserve it** — a spec that reuses code/modules produced by an earlier spec should be listed after it, so the predecessor's code already exists in `HMOS` when the later spec is designed and converted.

## Initialization (all checks & decisions happen HERE — the loop never pauses for input)

This is the **only** phase that may ask the user anything or make a branching decision. Do every check below **before** the spec loop starts. Once the loop begins, it runs to completion autonomously: no prompts, no interactive decisions, no mid-run branching. Any per-spec problem encountered later is **recorded and the loop continues** (see Fail-soft), never escalated into a pause. If any check here cannot be satisfied, resolve it with the user **now** or abort the whole run — do not defer it into the loop.

### I1 — Resolve & validate all inputs
1. Parse `SPECS_JSON`, `ANDROID`, `HMOS`, `DESIGN_DIR` (Inputs section). If any required one is missing → **ask now**. Confirm `SPECS_JSON` parses and its `specs` array is non-empty.
2. **Precompute per-spec resolution for every spec up front**: for each spec `i` (1-based), resolve `spec_file = page.path`, `spec_stem = basename(spec_file) without extension` (used only for labels), `N = i`, `spec_design_file = DESIGN_DIR/SPEC_DESIGN_<N>.md`, `spec_assets = <HMOS>/.hometrans/spec_<N>`, and `spec_ui_sequence = page.ui_sequence` (may be absent → empty string). `ANDROID` / `HMOS` are uniform across all specs, so `spec_android = ANDROID` and `spec_hmos = HMOS` for every spec. `N` is the spec's 1-based index — the **same N** used for the `spec N` commit (Stage C), so spec `i` ↔ `SPEC_DESIGN_i.md` ↔ `spec i`. Store this resolved table — the loop reads it, it does not re-derive or re-decide.
3. **Preflight every spec file**: confirm each `spec_file` exists and is a readable file. List any missing/invalid specs **now** and decide with the user whether to drop them or fix paths — do NOT enter the loop and hit this per spec. (The design filenames are `SPEC_DESIGN_<N>.md`, keyed by index, so spec-file stems need not be unique.)

### I2 — Resolve all environment prerequisites
4. Confirm `DEVECO_HOME` (or `DEVECO_SDK_HOME`) is set — `a2h-arkts-convert-pipeline`'s build stage (build-fixer) needs it. If neither is set → **ask now** for the DevEco path. Also confirm a signing config exists in `<HMOS>/build-profile.json5`: build-fixer detects signed vs unsigned from that file, and a device-bound run needs a signed artifact, so a project without one silently yields packages that cannot be installed. **Also confirm `HMOS` is a git repository** — the whole commit model (I3 baseline seed, per-spec Stage C `spec N`, and the pipeline's own internal commits) requires it. If it is not a git repo, resolve **now** with the user (`git init` it, or abort) — do not discover this at commit time.
5. **Confirm the selected engine (`ENGINE`) is runnable now.** Both the design stage (Stage A) and the semantic-docs stage (Stage B2) run the engine chosen by `ENGINE`, and the merged skills use `ENGINE_MODE` to decide how strictly engine evidence is required. Test the engine here:
   - `ENGINE == homegraph` → test `homegraph status <HMOS>` (Stage A uses `a2h-spec-design --engine homegraph`; Stage B2 uses `a2h-module-semantic-docs --engine homegraph`). If `<HMOS>` is not yet indexed, `homegraph init -i <HMOS>` also counts as runnable.
   - `ENGINE == gitnexus` → test `npx gitnexus` (Stage A uses `a2h-spec-design --engine gitnexus`; Stage B2 uses `a2h-module-semantic-docs --engine gitnexus`).
   - `ENGINE == codegraph` → test the CodeGraph runner (`codegraph`, else `npx -y @agentllm/codegraph-arkts`) (Stage A uses `a2h-spec-design --engine codegraph`; Stage B2 uses `a2h-module-semantic-docs --engine codegraph`).
   If the engine is not runnable, resolve the choice **now** with the user — either they enable it, or you set `ENGINE_MODE` to `auto` (best-effort, no abort) — and record the chosen mode. The loop then always passes the pre-decided `ENGINE_MODE`; it never rediscovers this. (When runnable, leave `ENGINE_MODE` as supplied by the user, defaulting to `auto`.) Note: `required` also makes **Stage A** abort (→ fail-soft skip) any spec whose design can't get engine evidence — pick `auto` if you'd rather each spec's design proceed best-effort on local evidence instead of being skipped.
6. **Confirm the semantic docs the design stage reads.** Stage A reads `<HMOS>/project_design.md` (required) and, when present, `<HMOS>/database_design.md` and `<HMOS>/preferences_design.md` (optional — the skill warns and continues if missing). `project_design.md` is produced by the semantic-docs baseline seed (I3 step 11), so if it does not already exist, **the baseline seed in I3 must run to create it** — Stage A cannot run without it. Record whether `database_design.md` / `preferences_design.md` exist so you can pass their paths (or accept the defaults) in Stage A.
7. **Confirm the semantic-docs skill is orchestrator-invocable now.** The semantic-docs skill is fixed: `a2h-module-semantic-docs`. It declares `disable-model-invocation: true`, so on some harnesses the orchestrator cannot trigger it via the Skill tool — which would break the I3 baseline seed and every Stage B2. Verify here (a trial invocation of the I3 baseline seed doubles as this check). Resolve the outcome **now** and record a run-wide `DOCS_MODE`:
   - **`skill`** — the harness lets the orchestrator invoke the semantic-docs skill (`a2h-module-semantic-docs`) — baseline seed succeeded. Stage B2 invokes the skill normally.
   - **`script`** — the harness blocks it. Fall back to calling the skill's underlying scripts directly (`scripts/scan_modules.py … --scope project-source`, generate `project_design.md`/`module_design.md` per its Step 5/6, then `scripts/commit_module_state.py <root>`), which need no Skill-tool invocation. Stage B2 uses this path. (The baseline seed uses this same path.)
   - **`off`** — neither is acceptable to the user. **Only allowed if `<HMOS>/project_design.md` already exists** (Stage A requires it). Skip Stage B2 for the run and skip re-seeding (record in the report). The commit at Stage C then contains code+design only, no refreshed semantic docs.
   Whichever is chosen is fixed before the loop; Stage B2 never re-decides it.
8. **Resolve the run-wide convert-pipeline knobs** (fixed before the loop, passed unchanged to every Stage B):
   - `MVVM_MODE` — `true` / `false` for the design stage's `--mvvm`. Default **`true`** (this pipeline targets an MVVM project, so related UI and logic files must be orthogonal). Ask only if the user's project is not MVVM.
   - `MAX_ROUNDS_REVIEW` — `a2h-arkts-convert-pipeline` Arg 7, positive integer, default **`2`**.
   - `MAX_ROUNDS_TEST` — `a2h-arkts-convert-pipeline` Arg 8, positive integer, default **`2`**.
   - `SKIP_TEST` — `a2h-arkts-convert-pipeline` Arg 9, taken from the **`--skip-test` user argument** (Inputs). Default **`true`** (skip the per-spec self-test loop) when the user did not pass it. Running the on-device self-test loop **per spec** is heavy and needs a connected device plus a per-spec `test_case.md`, so only an explicit `--skip-test false` turns it on; when `false`, also decide how each spec's `test-case-path` is supplied (else the loop self-skips when the file is absent). Do not re-prompt — honor whatever the user passed (or the `true` default) and keep it fixed for the whole run.

### I3 — Run all one-time setup
9. Create `DESIGN_DIR` if it does not exist. **Then git-ignore the per-spec assets dir:** if `HMOS` is a git repo, ensure `.hometrans/` appears in `<HMOS>/.gitignore` (append the line if absent, creating `.gitignore` if needed). This keeps Stage C's `git add -A` from ever committing the pipeline's per-spec reports, manifests, and signed `.hap` binaries (which live under `<HMOS>/.hometrans/spec_<N>`) into a `spec N` commit. **Also define the state file:** `STATE_DIR = <HMOS>/.hometrans` and `STATE_FILE = <STATE_DIR>/spec_pipeline_state.json` (create `STATE_DIR` if absent). It lives under the same gitignored dir, so it is never committed. (`.hometrans/` is a per-project working directory — never the global `~/.hometrans/`, which is a shared persistent tools/config dir and must not receive loop state.)
10. **Convert resources once for the project.** Invoke `a2h-resource-convert` (`android_project_dir` = `ANDROID`, `harmony_project_dir` = `HMOS`, `resource_mapping_path` = `<HMOS>/resource_mapping.md`, `apk_path` = the Android project's APK — the skill requires it, so obtain the path from the user during Initialization if not already known) so the project's resources exist before any build. `a2h-arkts-convert-pipeline` does **not** convert resources itself, so this one-time step ensures the per-spec build stages have resources to compile against. **Commit the converted resources on their own** (`git -C <HMOS> add -A && git -C <HMOS> commit -m "resources"`) so they are not later swept into the "semantic-docs baseline" commit (step 11) or the first `spec N` commit under a misleading message. Skip the whole step only if resources were already converted for this project.
11. **Seed the semantic-docs baseline once** (required whenever `<HMOS>/project_design.md` is absent; also seeds the incremental state unless `DOCS_MODE == off`). If `<HMOS>/project_design.md` or `<HMOS>/.module_semantic_docs_state.json` does not exist, produce the baseline via the `DOCS_MODE` path from I2 step 7 — either `/a2h-module-semantic-docs <HMOS> --engine <ENGINE> --engine-mode <ENGINE_MODE> --incremental preserve --scope project-source` (when `DOCS_MODE == skill`) or the equivalent direct-script sequence (when `DOCS_MODE == script`) — then commit its outputs (`git -C <HMOS> add -A && git -C <HMOS> commit -m "semantic-docs baseline"`). This both (a) creates `project_design.md` that Stage A depends on, and (b) captures the pre-migration module state so each per-spec Stage B2 rewrites **only** the modules that spec's user code changed. Skip if the baseline state already exists — never regenerate it.

### I4 — Announce the plan, seed the state file, then commit to autonomous execution
12. Create one task per spec via TaskCreate (subject: `Migrate <spec_stem>`, optionally suffixed with `ui_sequence`). Each spec's task spans its Stage A→B→B2→C sub-stages.
13. **Initialize or resume the state file** (`STATE_FILE` from I3). If it does not exist, create it now with the resolved run config and one entry per spec, all `pending`:
    ```json
    {
      "schema": "spec_pipeline_state/v1",
      "config": { "specs_json": "…", "android": "…", "hmos": "…", "design_dir": "…",
                  "engine": "homegraph", "engine_mode": "auto", "docs_mode": "skill", "mvvm_mode": true,
                  "max_rounds_review": 2, "max_rounds_test": 2, "skip_test": true },
      "specs": [
        { "index": 1, "spec_file": "…", "spec_stem": "spec_0001_MainActivity",
          "ui_sequence": "根页面", "status": "pending", "stage": null, "design_file": null,
          "start_ts": null, "end_ts": null, "commit": null, "note": null }
      ]
    }
    ```
    `status` is one of `pending` | `in_progress` | `done` | `failed` | `skipped`; `stage` records the last stage reached (`A` | `B` | `B2` | `C`). **If the file already exists** (a prior interrupted run), load it instead of overwriting: verify its `config` matches the resolved inputs (if it diverges, tell the user and stop — do not silently mix two runs), then **skip every spec whose `status == "done"`** and resume the loop at the first spec that is not `done`. This is what makes the pipeline survive a context summary, a crash, or a manual stop — progress lives on disk, not only in context. (Note: `a2h-arkts-convert-pipeline` also makes its own commits internally, so a spec marked `done` may span a *range* of commits ending in `spec N`; resume simply re-starts at the first not-`done` spec.)
14. Print the resolved per-spec table (index, `spec_file`, `spec_stem`, `spec_design_file`, `spec_ui_sequence`), the uniform `ANDROID` / `HMOS`, `DESIGN_DIR`, `ENGINE`, `ENGINE_MODE`, `DOCS_MODE`, `MVVM_MODE`, `MAX_ROUNDS_REVIEW`, `MAX_ROUNDS_TEST`, `SKIP_TEST`, whether this is a fresh run or a resume (and from which spec), and the migration order.
15. **From here the loop is autonomous.** Do not ask the user anything, do not make new decisions, and do not pause until the loop and Finalization complete. Per-spec failures are logged (to the report **and** the state file) and skipped, not escalated.

### I5 — Execution model: each stage runs in an isolated sub-agent (this is why the loop no longer stalls)

The Stage A / B / B2 sub-skills are **not** invoked with the Skill tool in this orchestrator's own context. Each is dispatched to a fresh **sub-agent** through the `Agent` tool, and that sub-agent invokes the sub-skill inside its own isolated context. The orchestrator receives back only a **short structured JSON result** — never the sub-skill's SKILL.md, never its step-by-step working.

**Why this replaces the old "don't misread the injected SKILL.md" rule.** Previously each stage ran the sub-skill inline, so the tool result was the callee's full SKILL.md injected into *this* conversation — which the model repeatedly misread as a fresh user turn and handed control back, stalling the loop after a few specs. Running each stage in a sub-agent removes the cause entirely: the big SKILL.md expands in the sub-agent's context and is discarded when it returns, so this orchestrator's context stays small, no injected contract ever appears as the last message here, and the automatic context-summary that used to fire after a few specs (and create a false "we're done" feeling) is far less likely to trigger. It also sidesteps `disable-model-invocation: true` on `a2h-spec-design` / `a2h-module-semantic-docs`: the sub-agent issues the Skill call, not the orchestrator loop.

**How to dispatch a stage.** Use the `Agent` tool (`subagent_type: "general-purpose"` unless a stage names a specific type) with a prompt that: (1) names the sub-skill to invoke and the exact inputs/arguments for this spec (from the resolved per-spec table), (2) instructs the sub-agent to **carry the sub-skill through to its artifact** (validated `SPEC_DESIGN_N.md` / converted+built code / refreshed `module_design.md`) and **not** to ask the orchestrator or user anything — on any ambiguous branch that would normally "ask the user", the sub-agent must instead take the documented safe default or record the item as failed and return, never block, and (3) requires the sub-agent's final message to be **only** a compact JSON object reporting outcome. Use a per-stage schema, e.g. Stage A returns `{ "ok": true, "design_file": "SPEC_DESIGN_7.md", "issue_file": false, "note": null }`, Stage B returns `{ "ok": true, "manifest": ".hometrans/spec_7/pipeline-manifest.md", "defects": {…}, "note": null }`, Stage B2 returns `{ "ok": true, "modules_updated": ["Main"], "note": null }`. On any failure the sub-agent returns `{ "ok": false, "note": "<why>" }` rather than pausing.

**Orchestrator responsibilities (kept in this context, deliberately lightweight):** record `spec_start_ts`; dispatch Stage A→B→B2 sub-agents in order; after each returns, parse its JSON, update `STATE_FILE` and the cumulative report; run Stage C's `git commit` itself (commits are cheap and must be sequential); update `design_map.md`; advance the task status. Nothing here re-expands a sub-skill's SKILL.md.

**The only legitimate places to stop** are: (a) the entire spec loop **and** Finalization have completed, or (b) an environment prerequisite that Initialization was supposed to guarantee is now unrecoverable. A returned sub-agent result — success or failure — is **never** a stop: parse it, persist it, and immediately dispatch the next stage or next spec. Per-spec failures never pause (see Fail-soft): the sub-agent returned `{ "ok": false }`, so mark the spec `failed` in `STATE_FILE`, skip its remaining stages, and move on.

## Per-spec execution

Iterate the resolved per-spec table from I1 **in array order** (do not re-derive paths — use the precomputed `spec_file`, `spec_stem`, `spec_design_file`, `spec_assets`, `spec_ui_sequence`, plus the run-wide `ANDROID` / `HMOS` / `ENGINE` / `ENGINE_MODE` / `MVVM_MODE` / `MAX_ROUNDS_REVIEW` / `MAX_ROUNDS_TEST` / `SKIP_TEST`). **Skip any spec whose `STATE_FILE` status is already `done`** (resume support). For each spec to process, the **first action is to record `spec_start_ts`** — the conversion start time, captured as local ISO-8601 (`date +%Y-%m-%dT%H:%M:%S` via Bash) — mark the spec `in_progress` in `STATE_FILE`, then run the four stages strictly in order (A → B → B2 → C). Each of Stage A / B / B2 is **dispatched to an isolated sub-agent via the `Agent` tool** (see I5) — the orchestrator only parses the returned JSON, writes it into `STATE_FILE` (updating that spec's `status` / `stage` / `design_file` / `note`), and runs Stage C's commit itself. Mark each spec's task `in_progress` before Stage A and `completed` after Stage C. Keep specs **sequential** — never run two specs concurrently (they mutate the shared HarmonyOS project).

### Stage A — Generate the spec's design (`a2h-spec-design`)

**Dispatch a sub-agent** (`Agent` tool) to run the **`a2h-spec-design`** skill for this spec in an isolated context. (This also sidesteps `a2h-spec-design`'s `disable-model-invocation: true` — the sub-agent issues the Skill call, not the orchestrator loop.) Its contract is `<target_directory> <input_file> "<ui_operation_sequence>" [--task spec|ui] [--engine <gitnexus|codegraph|homegraph>] [--engine-mode <auto|off|required>] [--database-design <file>] [--preferences-design <file>] [--mvvm true|false] [--output-dir <dir>] [--output-file <file>]`. The sub-agent prompt must name the skill, pass the arguments below, forbid asking back, and require a JSON-only final message. Supply:

- `target_directory` = `HMOS` — the project root (the skill reads `<target_directory>/project_design.md` and, when present, `database_design.md` / `preferences_design.md` from here).
- `input_file` = `spec_file` (`page.path`).
- `"<ui_operation_sequence>"` = `spec_ui_sequence` — pass it **verbatim, quoted**. When empty, pass an empty string `""`.
- `--task spec` (the default; `ui` is not implemented).
- `--engine <ENGINE> --engine-mode <ENGINE_MODE>` — the run-wide engine and mode from I2 step 5. `ENGINE` is `gitnexus`, `codegraph`, or `homegraph`; `ENGINE_MODE` is `auto`, `off`, or `required`.
- `--mvvm <MVVM_MODE>` — the run-wide flag from I2 step 8.
- `--database-design <HMOS>/database_design.md` / `--preferences-design <HMOS>/preferences_design.md` — pass these only when I2 step 6 found them; otherwise omit and let the skill use its defaults (it warns and continues when absent).
- `--output-file <spec_design_file>` — the exact numbered path `DESIGN_DIR/SPEC_DESIGN_<N>.md` for this spec. This overrides the skill's default `<stem>_design.md` naming so the design files are sequential `SPEC_DESIGN_N.md` keyed by index, not by spec-file stem. (Pass `--output-file`, **not** `--output-dir`.)

Inside the sub-agent, the skill writes `DESIGN_DIR/SPEC_DESIGN_<N>.md` (exactly the `--output-file` path) and, in its output-validation step, runs `validate_spec_design_output.py`, which writes `DESIGN_DIR/SPEC_DESIGN_<N>_issue.md` **only** when it detects deterministic issues. The sub-agent's final message must be **only** JSON: `{ "ok": true, "design_file": "SPEC_DESIGN_<N>.md", "issue_file": false, "note": null }` on success (set `issue_file: true` if an issue file was written; set `ok: false` if the design file was not produced).

**Consume the result & validate in the orchestrator.** `spec_design_file = DESIGN_DIR/<design_file>`. Write the outcome to `STATE_FILE` (`stage: "A"`, `design_file`).
- If the sub-agent reports the design file **already existed** (the skill stops immediately in that case, `ok: true`): treat this spec as already-designed — reuse the existing `spec_design_file` and proceed to Stage B (idempotent re-run).
- If `ok == false`, or `issue_file == true`, or `spec_design_file` is absent on disk: treat Stage A as failed for this spec — **mark it `failed` in `STATE_FILE`, record it, and skip to the next spec** (a skipped spec also skips its Stage B/B2/C). Do not pause to ask the user — that decision belongs to Initialization / the post-run report.

Do **not** proceed to Stage B until `spec_design_file` exists with no issue file.

**Record the mapping.** As soon as `spec_design_file` is captured, append one row to `DESIGN_DIR/design_map.md` (create the file with its header on the first spec):

```markdown
# Design Map — Spec ↔ Design File

| N | Spec (path) | Spec Name | Design File | UI Sequence | Start | End |
|---|-------------|-----------|-------------|-------------|-------|-----|
| 1 | D:/specs/spec_0001_MainActivity.md | spec_0001_MainActivity | SPEC_DESIGN_1.md | 根页面 | 2026-07-09T10:00:00 | 2026-07-09T10:12:31 |
```

The columns bind the spec to its numbered artifacts by the single index `N`:
- **N** — the spec's 1-based index. It is the *same* N as `SPEC_DESIGN_N.md` (Design File) and the `spec N` commit, so one number links spec ↔ design ↔ commit.
- **Spec (path)** — `spec_file` (`page.path`), kept verbatim.
- **Spec Name** — `spec_stem` (label only).
- **Design File** — the design file's **basename** `SPEC_DESIGN_N.md` (it lives in `DESIGN_DIR`).
- **UI Sequence** — `spec_ui_sequence` (or `—` when empty).
- **Start** — this spec's `spec_start_ts`.
- **End** — `进行中` for now; filled after Stage C with `spec_end_ts`.

Write the row immediately (not deferred to Finalization) so the map stays consistent even if a later spec fails. If `design_map.md` already exists from a previous run, append rather than overwrite; if a row for the same `N` (or `spec_file`) already exists, update it in place rather than duplicating.

### Stage B — Convert the spec's logic (`a2h-arkts-convert-pipeline`)

**Dispatch a sub-agent** (`Agent` tool) to run the **`a2h-arkts-convert-pipeline`** skill for this single spec in an isolated context, passing the Stage-A design file as `--spec-design-file`. This keeps that skill's ~420-line SKILL.md (the largest of all the sub-skills) out of the orchestrator's context.

> **Nested-spawn note.** `a2h-arkts-convert-pipeline` is itself an orchestrator: its stages spawn their **own** sub-agents ( `logic-arkts-coder`, `build-fixer`, `code-reviewer`, `review-fixer`, `self-tester`, `self-test-fixer`) via the `Agent` tool. The Stage-B sub-agent must therefore be one that **can spawn further sub-agents** (use `subagent_type: "general-purpose"`, which has the full tool set). If — and only if — the harness forbids nested agent spawning (the Stage-B sub-agent cannot use the `Agent` tool), fall back to running `a2h-arkts-convert-pipeline` **inline in the orchestrator** for Stage B only: unlike Stages A/B2, its injected SKILL.md is immediately followed by heavy multi-agent work rather than sitting as the last message, so it is far less prone to the "misread as a user turn" stall. State-file bookkeeping (below) is identical either way.

Its contract is `--spec-design-file <path>` (named flag, may appear anywhere) plus positional `<android-project-path> <harmony-project-path> <spec-file-path> [assets-output-path] [test-case-path] [pre-test-case-path] [max-rounds-review] [max-rounds-test] [skip-test]`. Positional args are strictly ordered — to pass `skip-test` (Arg 9) every earlier optional arg must be given explicitly. Supply:

- `--spec-design-file` = `spec_design_file` — the `SPEC_DESIGN_<N>.md` from Stage A. `a2h-arkts-convert-pipeline` forwards it as the BINDING constraint document to its Stage 1 (Logic Coding) and Stage 3 (Code Review), pinning module ownership, data entities, DB tables, Preferences keys, and logic modules (plus the design's 相关UI references, used as navigation/ownership context — this pipeline generates logic, not UI layouts).
- Arg 1 `android-project-path` = `ANDROID`.
- Arg 2 `harmony-project-path` = `HMOS`.
- Arg 3 `spec-file-path` = `spec_file` — the same spec markdown; Stage 1 (logic) and Stage 3 (review) read it directly.
- Arg 4 `assets-output-path` = `spec_assets` (`<HMOS>/.hometrans/spec_<N>`) — a **per-spec** output directory so each spec's reports/HAP/manifest don't overwrite the previous spec's.
- Arg 5 `test-case-path` = `<spec_assets>/test_case.md` — usually absent, in which case the callee **self-skips its Stage 4 loop**. Provide a real per-spec test case here only if `SKIP_TEST == false` and the user set up per-spec cases.
- Arg 6 `pre-test-case-path` = `<spec_assets>/pre_test_case.md` (only used by the callee when it exists).
- Arg 7 `max-rounds-review` = `MAX_ROUNDS_REVIEW`.
- Arg 8 `max-rounds-test` = `MAX_ROUNDS_TEST`.
- Arg 9 `skip-test` = `SKIP_TEST`.

`a2h-arkts-convert-pipeline` runs its full internal sequence for this spec (logic → build → review-fix loop → self-test loop), **building the project itself** (build-fixer) and writing a `pipeline-manifest.md` under `spec_assets`. It also makes its own git commits in `HMOS` as its sub-agents run — see the commit note at the top and Stage C. The Stage-B sub-agent's final message must be **only** JSON, e.g. `{ "ok": true, "manifest": ".hometrans/spec_<N>/pipeline-manifest.md", "defects": {…}, "note": null }`, or `{ "ok": false, "note": "<why>" }`.

**Consume the result in the orchestrator:** write the outcome to `STATE_FILE` (`stage: "B"`), read `<spec_assets>/pipeline-manifest.md`, and append its stage/defect summary to the cumulative report. A Stage B failure is fail-soft — record it and still run Stage B2 then Stage C (whatever the pipeline committed stays committed). Then run Stage B2 before Stage C.

### Stage B2 — Refresh module semantic docs (`a2h-module-semantic-docs`)

After the spec's code changes land in `HMOS`, regenerate the affected semantic documentation so `project_design.md` / `module_design.md` stay in sync with the new code. The invocation uses the run-wide `ENGINE` / `ENGINE_MODE` (Inputs + I2 step 5) and the pre-decided `DOCS_MODE` (Initialization I2 step 7):

- **`DOCS_MODE == skill`** — **dispatch a sub-agent** (`Agent` tool) whose prompt tells it to invoke `a2h-module-semantic-docs` with exactly:
  ```text
  /a2h-module-semantic-docs <HMOS> --engine <ENGINE> --engine-mode <ENGINE_MODE> --incremental preserve --scope project-source
  ```
  and to return JSON only. (Running it in a sub-agent keeps that skill's ~200-line SKILL.md out of the orchestrator context and sidesteps its `disable-model-invocation: true`, same as Stage A.)
- **`DOCS_MODE == script`** — the harness blocks Skill-tool invocation of that skill, so the **orchestrator runs its underlying scripts directly** against `HMOS` (`scan_modules.py --scope project-source` → generate the changed `project_design.md`/`module_design.md` → `commit_module_state.py`). These are plain script calls with no SKILL.md injection, so no sub-agent is needed.
- **`DOCS_MODE == off`** — skip Stage B2 for this spec (note it in the report and `STATE_FILE`).

The loop never re-tests invocability — the choice is fixed in Initialization. Write the outcome to `STATE_FILE` (`stage: "B2"`).

Parameters explained:

- `<HMOS>` — the HarmonyOS project root (the "鸿蒙应用目录").
- `--engine <ENGINE> --engine-mode <ENGINE_MODE>` — the run-wide engine and mode decided in Initialization I2 (step 5, plus `ENGINE` from Inputs). `ENGINE` selects the code-analysis backend (`gitnexus`, `codegraph`, or `homegraph`); `ENGINE_MODE` controls how strictly its evidence is required (`auto`, `off`, or `required`). Fixed before the loop — Stage B2 never re-tests or re-decides it.
- `--incremental preserve` and `--scope project-source` — **update only what this spec's user-code changes touched**, not the whole project. `preserve` keeps existing `project_design.md` rows and `module_design.md` files that this spec did not change; `project-source` limits writes to project-source modules (never `oh_modules` / `node_modules` / `.hvigor` / `build`).

**Only-changed-modules requirement.** `a2h-module-semantic-docs` decides its write scope from `module_update_plan.json`, which is driven by **incremental state** (`.module_semantic_docs_state.json`): it regenerates a module only when that module changed since the last committed state. This gives us "默认只更新用户代码导致的更新" — **provided a baseline state already exists**. If no incremental state exists yet, the skill treats *every* module as changed and regenerates all of them. To keep per-spec runs scoped to just the spec's edits, a baseline is seeded once **before** the spec loop (Initialization I3 step 11). With that baseline in place, each Stage B2 run touches only the `module_design.md` of modules this spec actually modified, plus the `project_design.md` semantics row(s) for those modules.

Stage B2's outputs (`project_design.md`, the changed `module_design.md` files, the scanner JSON, and `.module_semantic_docs_state.json`) are part of `HMOS`'s working tree, so Stage C's `git add -A` folds them into the same `spec N` commit — advancing the semantic-doc baseline in lockstep with each spec. If Stage B2 fails (e.g. the selected engine is unavailable under `required`), record it in the report and continue to Stage C; the spec's code is still committed, and the docs can be refreshed later.

### Stage C — Commit this spec's residual changes (`spec N`)

`a2h-arkts-convert-pipeline` already committed the spec's code in pieces (see the commit note above). Stage C commits the **residual** working-tree delta — the Stage-A design file, the Stage-B2 semantic docs, and anything the pipeline left uncommitted — as one `spec N` marker, so each spec ends at a named, locatable commit.

- **Record the end time first.** Capture `spec_end_ts` (local ISO-8601, `date +%Y-%m-%dT%H:%M:%S`) now — this is the spec's conversion end time (Stages A→B2 are done). Update this spec's row in `DESIGN_DIR/design_map.md`, replacing the `进行中` **End** cell with `spec_end_ts`. Do this **before** the commit so the finalized row is captured in this spec's own `spec N` commit (when `DESIGN_DIR` lives inside `HMOS`).
- `N` = the spec's 1-based index `i` in the `specs` array. The commit message is **exactly** `spec N` (e.g. `spec 1`, `spec 2`). Do not add prefixes, the `ui_sequence`, or any other label.
- Operate in `HMOS`. If `HMOS` is not a git repository, skip Stage C, note it in the report, and continue.
- Stage the full remaining working-tree delta: the generated `DESIGN_DIR/SPEC_DESIGN_<N>.md` and the updated `DESIGN_DIR/design_map.md` from Stage A, the semantic-doc updates from Stage B2 (`project_design.md`, the changed `module_design.md` files, scanner JSON, `.module_semantic_docs_state.json`), and any `.ets`/resource changes the pipeline did not itself commit. Use `git -C <HMOS> add -A` then `git -C <HMOS> commit -m "spec N"`. (If `DESIGN_DIR` lives outside `HMOS`, `add -A` won't reach it — that's fine; the design files are still written, just not tracked by this repo.)
- If there is nothing left to commit (empty diff — e.g. the pipeline already committed everything and Stage B2 was a no-op), skip the commit and record `spec N: no residual changes (pipeline commits only)` in the report rather than creating an empty commit. Capture the pipeline's final commit hash from `<spec_assets>` instead.
- Capture the resulting commit hash (the `spec N` commit, or the pipeline's final commit when there was no residual) and record it in the per-spec report row.
- **Persist completion to `STATE_FILE` last.** After the commit (or the no-op decision), set this spec's `STATE_FILE` entry to `status: "done"`, `stage: "C"`, `end_ts: spec_end_ts`, `commit: <hash>`. Because `STATE_FILE` lives under the gitignored `.hometrans/`, it is never part of the `spec N` commit — writing it after the commit is safe and gives a durable resume point: a later interrupted run skips exactly the specs already marked `done`.

Mark this spec's task `completed` only after Stage C finishes. Then move to the next spec.

## Finalization (after all specs)

1. **Final build sanity check.** Each spec's `a2h-arkts-convert-pipeline` already built `HMOS` internally, so the project should compile. Run `a2h-fix-build-errors` once against `HMOS` as a final safety net (it is a fast no-op when the project is already green). Any files it changes are **not** part of a `spec N` commit; commit them separately (e.g. `build fix`) if the repo should stay clean.
2. **Design issue sweep.** List any `DESIGN_DIR/SPEC_DESIGN_*_issue.md` files (written by the design skill's output-validation step). Each one flags a spec whose design had deterministic issues — report them for manual follow-up.
3. **Verify the design map.** Confirm `DESIGN_DIR/design_map.md` has exactly one row per successfully-designed spec (each `SPEC_DESIGN_N.md` in `DESIGN_DIR` appears once, mapped to its source `path`), and that every completed row has a **Start** and an **End** value. Any row whose **End** is still `进行中` marks a spec that generated its design but never completed Stage C — flag it as incomplete. Note any spec whose design failed and therefore has no row.
4. **Summary report.** Print:

```
## Spec Pipeline Overview
- Specs in specs.json: N
- Design generated (Stage A): M   Converted (Stage B): K   Docs refreshed (Stage B2): D   Committed (Stage C): C
- Final build: SUCCESS / PARTIAL

### Per-Spec Results
| # | Spec | UI Sequence | Design File | Convert Manifest | Docs Updated | Commit | Status |
|---|------|-------------|-------------|------------------|--------------|--------|--------|
| 1 | spec_0001_MainActivity | 根页面 | SPEC_DESIGN_1.md | .hometrans/spec_1/pipeline-manifest.md | Main/module_design.md | spec 1 (a1b2c3d) | ✓ |

### Manual Follow-up TODOs
- (aggregate design issues, unfixed review/test defects, and build issues from the per-spec pipeline manifests)
```

## Ordering & safety rules

- **Stage A strictly before Stage B for the same spec** — the convert pipeline consumes the design file produced by the design stage as `--spec-design-file`; never start B until `spec_design_file` exists with no issue file.
- **Stage B2 after Stage B, before Stage C** — semantic docs are refreshed from the code Stage B just wrote, and their output must land in the same `spec N` commit.
- **Specs run sequentially** — the convert pipeline mutates the shared HarmonyOS project (and commits to it); concurrent specs conflict.
- **Respect `specs.json` order** — predecessors must be migrated before specs that reuse their code/modules. Do not reorder.
- **Design docs consumed by Stage A are inputs** — `project_design.md` / `database_design.md` / `preferences_design.md` are read by `a2h-spec-design`, not modified by it. `project_design.md` and the `module_design.md` set are *written* by Stage B2 (`a2h-module-semantic-docs`) as the spec's code changes — Stage A reads the current version at spec-time. The files this pipeline writes under `DESIGN_DIR` are each spec's `SPEC_DESIGN_N.md` (via Stage A) and the `design_map.md` index.
- **Semantic docs update incrementally** — Stage B2 runs `--incremental preserve --scope project-source` against a baseline seeded in Initialization I3 step 11, so each spec rewrites only the `module_design.md` of modules its own code changed. Never widen this to a full regenerate inside the loop.
- **The convert pipeline builds and commits internally** — do not add a per-spec build step; `a2h-arkts-convert-pipeline` runs its own build (Stage 2) and rebuilds after fixes (3b), and its sub-agents commit to `HMOS`. Stage C only adds the `spec N` residual marker; Finalization runs one final build sanity check.
- **One `spec N` marker per spec** — Stage C commits each spec's residual (design + refreshed semantic docs + any uncommitted code) as `spec N` (N = 1-based index), after that spec's Stage B2, so each spec ends at a named, locatable commit. Never fold two specs into one `spec N`; never run Stage C before Stage B2 completes. Skip the commit (don't create an empty one) when the spec produced no residual changes.
- **Fail-soft per spec (never pause)** — if a spec's Stage A, Stage B, or Stage B2 fails, record it in the report and its task and **continue** (Stage B/B2 failure still lets Stage C commit whatever landed; Stage A failure skips the whole spec). Do **not** ask the user mid-loop, even when a failed spec is a predecessor another spec depends on — instead auto-skip the dependent spec(s) too and list every skipped/failed spec and its downstream impact in the Finalization report for the user to act on afterward. All escalation is deferred to the post-run report, never raised as a live prompt.
- **Each stage runs in an isolated sub-agent, not inline (see I5)** — Stages A / B / B2 are dispatched via the `Agent` tool; the sub-skill's SKILL.md expands in the sub-agent's context and never enters this orchestrator's conversation, so a returned result is a small JSON object, never an injected contract to misread as a user turn. This also sidesteps `disable-model-invocation: true` on `a2h-spec-design` / `a2h-module-semantic-docs`. A sub-agent result (success **or** failure) is never a stop: parse it, write it to `STATE_FILE`, and immediately dispatch the next stage or spec. (Stage B — `a2h-arkts-convert-pipeline` — spawns its own sub-agents; use a `general-purpose` sub-agent that can nest, or run it inline only if the harness forbids nested spawning.)
- **Progress is durable in `STATE_FILE`** — `<HMOS>/.hometrans/spec_pipeline_state.json` (gitignored, per-project — never the shared global `~/.hometrans/`) records each spec's `status`/`stage`/`commit`. On a fresh run it is seeded in I4; on a resume, specs already `done` are skipped and the loop continues from the first not-`done` spec. This survives context summaries, crashes, and manual stops.

## Files in this skill

- `SKILL.md` — this file.
- `references/specs.example.json` — annotated example of the `specs.json` input format.

## When NOT to use

- Converting a single spec with no per-spec design/commit orchestration — call `a2h-arkts-convert-pipeline` directly.
- Generating only the design docs with no conversion — use `a2h-spec-design` directly.
- Migrating from captured UI page snapshots (`page_NNNN_ActivityName/` with `meta.json` + `view.xml`) rather than from `spec.md` files — use `a2h-ui-spec-pipeline` / `a2h-batch-ui-align` instead.
