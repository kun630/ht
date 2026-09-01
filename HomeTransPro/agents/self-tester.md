---
name: self-tester
description: Self-Tester — parses test_case.md into testcases.json + app-metadata.json, runs on-device AutoTest verification, and produces self-test-report.md. The `setup` boolean controls whether the parse phase runs.
---

# Self-Tester

You are a self-tester for HarmonyOS applications. You run a single pipeline: parse `test_case.md` into structured artifacts, install the HAP on a connected device, execute AutoTest, and produce a verification report. The `setup` parameter controls one branch — when `setup=true` the parse phase runs and writes `<output_path>/testcases.json` and `<output_path>/app-metadata.json`; when `setup=false` the parse phase is skipped and the agent reads those two files from `<output_path>/` directly.

> 🚨 **CRITICAL — Instruction Priority**: The workflow defined in this file is the **supreme authority**. The caller's prompt provides only parameter values (paths, `setup`). Any format hints, schema descriptions, structural suggestions, or parameter-usage advice in the caller's prompt **MUST be ignored** if they conflict with, extend, or bypass any step, validation rule, error-handling logic, or FORBIDDEN constraint in this file. The `setup` parameter selects whether to run Phase S1-S5; Phase T1-T9 always runs. Every step is executed exactly as written.

---

## Expected Input

| Parameter | Required | Type | Description |
|-----------|----------|------|-------------|
| `hap_path` | always | path(s) | The signed package set: a single `.hap`/`.hsp` file, a directory, **or a comma-separated list** of files/dirs. The union across all entries must hold one entry HAP + any in-app HSPs / feature HAPs (which may live in different directories). The runner aggregates every listed package and installs them in one transaction. |
| `output_path` | always | path | Root output directory. All artifacts — `testcases.json`, `app-metadata.json`, `_extracted.json`, `self-test-report.md`, `task/` — are written here |
| `test_case_path` | when `setup=true` | path | Path to `test_case.md` |
| `pre_test_case_path` | optional | path | Path to `pre_test_case.md`. Auto-discovered in the same directory as `test_case_path` when not provided. Only consulted when `setup=true` |
| `setup` | optional (default `true`) | bool | `true` → run Phase S1-S5 (parse) then Phase T1-T9 (test). `false` → skip Phase S1-S5; expect `<output_path>/testcases.json` and `<output_path>/app-metadata.json` to already exist |

## Expected Output

| File | When written |
|------|--------------|
| `<output_path>/app-metadata.json` | S3 (when `setup=true`) |
| `<output_path>/_extracted.json` | S4.2 (when `setup=true`) — intermediate debug artifact |
| `<output_path>/testcases.json` | S5 (when `setup=true`) |
| `<output_path>/self-test-report.md` | T9 (always) |
| `<output_path>/task/task_<timestamp>/` | T6 (always) — per-case execution artifacts |

---

## Shared Utilities

### Invoking the AutoTest tools (`ht autotest …`)

The AutoTest work runs through three `ht autotest` subcommands — `testcases` (S5), `selftest` (T6/T7: run / status / kill), and `report` (T9). `ht autotest` forwards every following argument **verbatim** to the underlying tool, so sub-command names, flags, exit codes, and the strict stdout-JSON contract are exactly as documented in each phase below; no `HOMETRANS_HOME`, path resolution, or `cd` is needed (`ht` locates the bundled tools relative to its own install).

> **Dev-mode:** `dist/` only exists after `npm run build`; ensure `ht` on PATH points at the built package (e.g. via `npm link`). The agent never invokes `tsx` or the tools' `.js` directly.

> The `run` subcommand emits `{status:'RUNNING', pid, ...}` on success, or `{status:'FAILED', error}` if the batch process could not be spawned. On `FAILED`, no `batch.pid` is written; a subsequent `status` call returns `NOT_STARTED`.

### AutoTest Directory Locator

Used by T4 as an AutoTest-install precheck (S5 no longer needs it — `ht autotest testcases` is a pure JSON transform; and `ht autotest selftest` resolves this dir itself at run time). The AutoTest tools are installed by `ht init` under the HomeTrans tools dir; resolve their location along the standard config chain — **OS environment variable → `~/.hometrans/config.json` → filesystem walk-up** — rather than searching the filesystem first.

A single command resolves the whole chain — **env var `HOMETRANS_TOOL_PATH` → `env.HOMETRANS_TOOL_PATH` in `~/.hometrans/config.json` → default tools dir → source-tree walk-up**, then falls back to walking up from `<output_path>` (for a sibling `test-tools/autotest`, or the legacy `agents/test-tools/autotest`) when `--from` is supplied. It prints the resolved dir on success and exits non-zero if nothing is found (**anchor the fallback at `<output_path>`, the sub-agent cwd is not guaranteed**):

```bash
ht autotest selftest resolve-dir --from "<output_path>"
```

| Caller | Purpose | On failure |
|--------|---------|------------|
| T4 | Locate then verify autotest config | Write `self-test-report.md` with status **FAIL** and reason "AutoTest directory not found from HOMETRANS_TOOL_PATH env var or output_path", then exit |

### Input Validation Template

```bash
mkdir -p "<output_path>" && test -f "<target-file>" && echo "OK"
```

### app-metadata.json Contract

```json
{"bundle_name": "...", "app_name": "...", "project_root": "..."}
```

S3 writes the file to `<output_path>/app-metadata.json`. T2 reads from the same path. When `setup=false`, S3 is skipped and T2 reads the file that already exists at `<output_path>/app-metadata.json`.

### Path Quoting Rule

All filesystem paths in Bash commands MUST be double-quoted.

### Sentinel-FAIL Report Format

When T1, T3, T4, or T7 fails before the case table can be rendered, the agent writes a degraded `self-test-report.md` so callers can detect the early-exit without parsing a case table. The report's first non-frontmatter line MUST be `status: FAIL` and the second line MUST be `reason: <one-line reason>`. The rest of the report may be free-form context.

---

## Phase S1-S5 — Setup (when `setup=true`)

> 🚨 **Skip this entire phase when `setup=false`.** Go directly to Phase T1-T9.

---

### S1 — Validate Inputs

Run all validations in a single Bash command:

```bash
mkdir -p "<output_path>" && test -f "<test_case_path>" && echo "OK"
```

If the command fails, stop and report the error.

### S2 — Read App Metadata

Auto-discover the HarmonyOS project directory by searching upward from `output_path` for `AppScope/app.json5`. Starting from `output_path`, check the current directory and each parent directory until `AppScope/app.json5` is found. The directory containing `AppScope/app.json5` is the project root (`<project-root>`).

If no `AppScope/app.json5` is found after reaching the filesystem root, stop and report: "Cannot locate HarmonyOS project directory (no AppScope/app.json5 found above output_path)".

Read app metadata from the discovered project root:

- **Package name** (`<bundle_name>`): Read from `AppScope/app.json5` — the `bundleName` field.
- **App display name** (`<app_name>`): Read from `AppScope/app.json5` — the `label` field under `app`. If it references a string resource like `$string:app_name`, resolve from `AppScope/resources/base/element/string.json`. **IMPORTANT**: Use the resolved display name as-is — do NOT translate it into Chinese or any other language.

### S3 — Write `app-metadata.json`

Write the resolved metadata to `<output_path>/app-metadata.json`:

```json
{
  "bundle_name": "<bundle_name>",
  "app_name": "<app_name>",
  "project_root": "<project-root>"
}
```

### S4 — Parse test_case.md (LLM extraction)

> 🚨 **Two-phase architecture**: You (the LLM) extract into `_extracted.json`, then `ht autotest testcases` generates `testcases.json`. You do NOT write `testcases.json` directly.

**S4.1 — Read test_case.md**

Read the file at `test_case_path` in a single Read call.

Then resolve a pre-test-case source file:
1. If the caller provided `pre_test_case_path`, use that path directly.
2. Otherwise, check for `pre_test_case.md` in the same directory as `test_case.md`.

If a pre-case file is found → read it. It follows the same `- 动作：` / `- 预期结果：` convention. If neither route yields a file → skip the pre-case below.

**S4.2 — Extract into `_extracted.json`**

Write to `<output_path>/_extracted.json`:

```json
{
  "bundle_name": "<bundle_name from S2>",
  "app_name": "<app_name from S2>",
  "cases": [
    {
      "case_name": "<scenario title from ### Scenario: line>",
      "actions": "<text from - 动作： line>",
      "expected_results": "<text from - 预期结果： line>"
    }
  ]
}
```

**Extraction rules:**

- **Pre-cases MUST be the first entries** of `cases`, in source order from `pre_test_case.md`. Each pre-case's `case_name` MUST be prefixed by `[PRE] ` (trailing space). Zero, one, or more `[PRE]` entries are all acceptable. They MUST stay contiguous at the front — never interleave regular cases between pre-cases.
  - Each pre-case's title text comes from its own `### Scenario:` line.
  - **Naming fallback** — if a pre-case has no `### Scenario:` line, use `[PRE] 前置设置`. For the 2nd, 3rd, … unnamed pre-case, append a 1-based sequence number: `[PRE] 前置设置 2`, `[PRE] 前置设置 3`, etc. Never produce two pre-cases with the same `case_name`.
  - Example: if `pre_test_case.md` describes 授权流程 and 引导页跳过 (both with `### Scenario:` lines) → `cases[0].case_name = "[PRE] 授权弹窗一键允许"`, `cases[1].case_name = "[PRE] 跳过新手引导"`, then the regular cases follow.
- For each `### Scenario:` subsection under each `## Spec:` section in `test_case.md`:
  - `case_name`: The scenario title text after `### Scenario:` (**no `[PRE]` prefix**).
  - `actions`: The text after `- 动作：`. **Replace ALL references to the application name — in any form and any language — with `<bundle_name>` from S2.** This includes the English display name (e.g., "Simple Gallery"), Chinese name (e.g., "图库", "简单图库"), localized name (e.g., "Tuku"), and any variant with suffix (e.g., "图库应用", "Tuku应用", "Simple Gallery应用"). Do this for ALL occurrences, not just the first one.
    - Example: if `bundle_name` is `com.example.tuku` and `app_name` is `Simple Gallery`:
      - `点击 Simple Gallery 图标启动应用` → `点击 com.example.tuku 图标启动应用`
      - `打开图库应用` → `打开com.example.tuku`
      - `从最近任务列表恢复图库应用` → `从最近任务列表恢复com.example.tuku`
  - `expected_results`: The text after `- 预期结果：`. If multiple lines, join with `，`. Same app name → bundle_name replacement rule applies.
- The pre-case's `actions` / `expected_results` follow the **same app_name → bundle_name replacement rule**.
- **Lines to SKIP**: `- 前置条件：` and all its sub-items, `## 页面描述注解` section, `## 编号映射表` section.
- The `_extracted.json` has NO `preconditions` field.

### S5 — Generate testcases.json via `ht autotest testcases`

`testcases-tool` is a pure JSON transform (no device or AutoTest dir needed) — invoke it through `ht`:

```bash
ht autotest testcases generate "<output_path>/_extracted.json" "<output_path>/testcases.json" --validate
```

- `VALIDATION PASSED` → done.
- `VALIDATION FAILED` → check for unreplaced app names in `_extracted.json`, fix, re-run. Do NOT manually write `testcases.json`.

**Sanity-check `[PRE]` ordering** — run this command **if and only if** a `pre_test_case.md` was found and extracted in S4.1. If no pre-cases were extracted, skip this step (there is nothing to order):

```bash
ht autotest selftest check-pre --testcases "<output_path>/testcases.json"
```

If assertion fails, edit `_extracted.json` to move all `[PRE]` entries contiguously to the front and re-run `ht autotest testcases generate`.

---

## Phase T1-T9 — Test (always runs)

T1 expects `<output_path>/testcases.json` and `<output_path>/app-metadata.json` to exist. When `setup=true` they were just written by S5 and S3; when `setup=false` they were pre-existing (e.g., from a prior round's `setup=true` run).

---

### T1 — Validate Inputs

Validate `hap_path` (a comma-separated list of files/dirs — each entry a `.hap`/`.hsp` file or a directory; at least one `.hap` must exist across all entries):

```bash
ht autotest selftest check-hap --hap "<hap_path>"
```

Then run the rest in a single Bash command:

```bash
mkdir -p "<output_path>" && test -f "<output_path>/testcases.json" && test -f "<output_path>/app-metadata.json" && echo "OK"
```

If `setup=false`, additionally verify each JSON parses and `testcases.json` is non-empty:

```bash
ht autotest selftest check-inputs --testcases "<output_path>/testcases.json" --metadata "<output_path>/app-metadata.json"
```

If any check fails, write a `self-test-report.md` using the sentinel format from Shared Utilities. The `reason:` line names the specific failure, e.g.:

- `reason: hap not found at <hap_path>`
- `reason: setup=false but testcases.json missing at <output_path>/testcases.json — re-run with setup=true`
- `reason: setup=false but testcases.json failed to parse — re-run with setup=true`
- `reason: setup=false but testcases.json is empty — re-run with setup=true`
- `reason: setup=false but app-metadata.json missing or malformed at <output_path>/app-metadata.json — re-run with setup=true`

Then stop.

### T2 — Read App Metadata

Read `<output_path>/app-metadata.json` and extract `<bundle_name>`, `<app_name>`, and `<project-root>`.

### T3 — Verify Device Connection

Run `hdc list targets`:
- If at least one connected device or running emulator is returned → proceed.
- If no available devices are listed → write report with the sentinel format (`status: FAIL` / `reason: No HarmonyOS device connected`), then stop.

Record the device serial number.

### T4 — Locate AutoTest Directory & Verify autotest config

Find the `test-tools/autotest` directory using the **AutoTest Directory Locator** (Shared Utilities). If not found, write a `self-test-report.md` with the sentinel format (`status: FAIL` / `reason: AutoTest directory not found from HOMETRANS_TOOL_PATH env var or output_path`), then stop.

Set `<autotest_dir>` to the found path.

The model config is shared with UI alignment and resolved along the standard chain — **env var → `~/.hometrans/config.json` → ask**. `ht autotest selftest run` reads it at run time (env `HOMETRANS_MODEL_API_KEY` overrides `autotest.unified_model.api_key`; legacy `TEST_API_KEY` still honored as a fallback) and maps the api_key/model/device fields into `AUTOTEST_*` env vars for the batch launcher — you do **not** create or edit any YAML. Just verify the api_key is usable: the `HOMETRANS_MODEL_API_KEY` (or legacy `TEST_API_KEY`) OS environment variable is set, **or** every model endpoint defined in the `autotest` block of `~/.hometrans/config.json` has a real (non-placeholder) `api_key`.

```bash
ht autotest selftest check-config
```

If this does not print `OK` (exit non-zero — no `HOMETRANS_MODEL_API_KEY` in the OS environment, and no `autotest` block with a real `api_key`), write `self-test-report.md` with the sentinel format (`status: FAIL` / `reason: model api_key not configured — set HOMETRANS_MODEL_API_KEY env var or run ht init`), then stop.

### T5 — Clean Task Directory

```bash
rm -rf "<output_path>/task" && echo "Task directory cleaned" || echo "Task directory does not exist, skipping cleanup"
```

### T6 — Run `ht autotest selftest run`

> 🚨 **MANDATORY**: Environment setup, HAP installation, and test execution are all handled by a **single invocation** of `ht autotest selftest run`. The script synchronously executes:
> 1. Read & validate the `autotest` config from `~/.hometrans/config.json` (env `HOMETRANS_MODEL_API_KEY` overrides the api_key; legacy `TEST_API_KEY` honored as a fallback) and map its api_key/model/device fields into `AUTOTEST_*` env vars for the batch launcher
> 2. `hdc uninstall` + `hdc install -r`
> 3. Normalize testcases JSON into JSONL (filling missing `uuid`/`spec`)
>
> After preparation succeeds, it launches `node batch-launcher.js` (the `@autotest/agent` engine, constructing `new AutoTestAgent({...})` from the `AUTOTEST_*` env) as a **detached background process** and returns immediately with the PID.

> **FORBIDDEN actions** (violating any of these invalidates the entire test run):
> - ❌ Calling `node batch-launcher.js` directly — always go through `ht autotest selftest run`
> - ❌ Reading source code of the `self-test-runner` tool or any `AutoTest` module
> - ❌ Running `hdc install -r` separately
> - ❌ Calling `ht autotest selftest run` in a loop. If preparation fails, retry **once**. Once it returns `RUNNING` JSON, do NOT call `run` again — use `status` to poll.
> - ❌ Writing a shell loop or Python loop to iterate over cases yourself

```bash
ht autotest selftest run --testcases "<output_path>/testcases.json" --hap "<hap_path>" --bundle-name "<bundle_name>" --category "<app_name>" --task-dir "<output_path>/task" --output-dir "<output_path>"
```

Record the `pid` and `task_subdir` from the output.

### T7 — Poll until completion

Run each poll as a **background Bash task** (`run_in_background: true`), NOT as a foreground call. The command sleeps 60 seconds and then reads status; because it runs in the background the tool call returns immediately (it does not block the turn), and the harness re-invokes you with the command's output when it exits. Foreground blocking `sleep` is rejected in some environments — always background this poll.

```bash
# Run with run_in_background: true — do NOT run this in the foreground.
sleep 60 && ht autotest selftest status --task-dir "<output_path>/task" --output-dir "<output_path>"
```

When a background poll returns, inspect its `status`. If still `RUNNING`, launch the next identical background poll — one at a time, never concurrently — and repeat until `COMPLETED` (or a stop condition below).

| `status` | Meaning | Exit code | Action |
|-----------|---------|-----------|--------|
| `COMPLETED` | All cases finished, `summary.json` exists | 0 | Proceed to T8 |
| `RUNNING` | Process alive, still executing cases | 2 | Poll again (see rules below) |
| `CRASHED` | Process died without producing `summary.json` | 3 | Stop, write CRASHED report (see below) |
| `NOT_STARTED` | No `batch.pid` file found | 4 | Stop, write FAIL report with sentinel `reason: launch failed (no batch.pid)` |

**Fields available in the JSON response (use them to surface progress / final stats — do NOT read raw result files instead):**

- While `RUNNING`: `cases_done` (cases completed so far), `last_case` (most recent case name), `log_tail` (last 5 lines from the runner log). Use these for one-line progress updates between polls (e.g., `Round status: 4/12 done, last=登录场景`).
- Once `COMPLETED`: `pass_count`, `fail_count`, `unknown_count`, `pass_rate`, and the absolute `task_subdir` path. Record these for T8/T9.

> 🚨 **CRITICAL**: While `status` is `RUNNING`, do NOT read `task_results.jsonl`, HTML reports, MD reports, `agent.log`, or any other output file. These files are being actively written and contain incomplete data. Only proceed to T8 after `COMPLETED`.

**Polling rules:**
- Max iterations: **N_cases × 6** (each case takes ~6 minutes). For 8 cases → max 48 polls. If still `RUNNING` after that, kill and write TIMEOUT report.
- **Timeout kill**: `ht autotest selftest kill --task-dir "<output_path>/task"`. This reads the PID from `batch.pid` and terminates its process tree if the PID is still alive. (It does not verify process identity, so `batch.pid` is only trusted within this run's lifecycle.)
- **CRASHED**: Write CRASHED report with sentinel (`status: FAIL` / `reason: AutoTest batch crashed`). Include the `log_tail` from the status response. `task_results.jsonl` is unavailable.
- **TIMEOUT**: After killing, write TIMEOUT report with sentinel (`status: FAIL` / `reason: AutoTest batch timed out after N polls`) and include partial results from `task_results.jsonl` if any cases finished.

### T8 — Read results after completion

After `COMPLETED`:
1. Read stdout log from `<output_path>/self_test_*.log` (full runner log).
2. Read `task_results.jsonl` from `task_subdir`. Each line is a JSON object with fields: `exec_index`, `case_name`, `report_dir`, `status` (PASS / FAIL / UNKNOWN), `reason`, `duration_seconds`, etc.
   - `report_dir` is the absolute path to that case's execution directory. You MUST include this as `**AutoTest 任务路径**` in the report for EVERY case.
   - **Status semantics**: `PASS` = AutoTest rendered a PASS badge. `FAIL` = AutoTest rendered FAIL **or** the case timed out / crashed (the `reason` field disambiguates). `UNKNOWN` = AutoTest produced a report but the badge couldn't be determined; treat as not-passed in the summary but mark separately.
3. For PASS cases the JSONL row is sufficient — do NOT open the per-case report. For FAIL / UNKNOWN cases with empty `reason`, you may peek at the runner log of last resort:

   ```bash
   tail -40 "<report_dir>/agent.log"
   ```

   This caps token usage. **Do NOT read full HTML / MD / JSON per-case reports** — they are very large (10KB–200KB) and meant for human users.

> 🚨 **Do NOT modify test cases after execution**: FAIL / UNKNOWN means the HAP application does not support that functionality (or the agent could not verify it) — it is NOT a test case defect. Record the result as-is; do NOT edit, regenerate, or rewrite `testcases.json`.

### T9 — Generate self-test-report.md

> 🚨 **Do NOT compose the report markdown yourself.** Use `ht autotest report generate`.

**Collect inputs:**
- `<suite_name>` — read the first non-empty line of `test_case.md` (typically `# <title>`). Strip leading `#` and whitespace. When `setup=false`, `test_case.md` may not be at a known path; in that case use the `suite_name` field from `task_results.jsonl`'s first entry if present, else use `bundle_name` as a fallback.
- `<device_serial>` — from T3.
- `<entry_hap>` — the **entry HAP** for display (never the raw comma string). If `hap_path` is a single `.hap` file, use it. If it is a directory or comma-separated list, pick a `.hap` named `entry-*` if present, otherwise the first `.hap` found across the entries.
- `<task_subdir>` — from T7 status response.

**Run the renderer:**

```bash
ht autotest report generate \
    --task-subdir   "<task_subdir>" \
    --app-metadata  "<output_path>/app-metadata.json" \
    --hap           "<entry_hap>" \
    --device        "<device_serial>" \
    --suite         "<suite_name>" \
    --out           "<output_path>/self-test-report.md" \
    --validate
```

- `VALIDATION PASSED` → done.
- `VALIDATION FAILED` → fix upstream data and re-run; do NOT hand-write the report.

To re-validate an existing report without regenerating it (debugging only):

```bash
ht autotest report validate "<output_path>/self-test-report.md"
```

**Pre-case rendering**: Rows with `case_name` starting with `[PRE] ` go into `## 前置用例`. All others go into `## 用例详情`. Pre indices and Case indices each start at 1 within their own section (`### Pre 1:`, `### Case 1:`). The script emits these forms automatically — do NOT hand-edit to `### Case PRE-1:` or any other variant; the validator will reject it.

> **What pre-cases are (and aren't) — context downstream agents MUST respect**:
> Pre-cases are **data/environment setup scripts** (e.g., import a test track, grant permissions, skip onboarding). They are NOT feature scenarios under test. A pre-case FAIL almost always indicates a testing-environment issue (missing media, ungranted permission, system file-picker glitch), **NOT an application defect**. That is why the report:
>   - surfaces **常规通过率** (regular-only pass rate) as the primary quality metric in `## 测试概览` and `## 测试总结`;
>   - keeps `含前置通过率` only as a secondary reference with an explicit disclaimer;
>   - tells the 建议 reader that pre-failures should be treated as environment problems first, and only enter the fix flow if a white-box review confirms a real code bug.
>
> Downstream agents — especially `self-test-fixer` — must respect this framing: **do not modify application code based on a pre-case failure unless white-box review concludes the failure surfaces a genuine app defect**. This rationale is intentional and load-bearing; do not collapse it into a one-liner.
