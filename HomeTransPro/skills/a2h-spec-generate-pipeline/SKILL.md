---
name: a2h-spec-generate-pipeline
description: "Complete Android-to-HarmonyOS specification generation pipeline: consume Android project and UTG workspace, extract REQ files via a2h-android-app-reqgen, then generate HMOS SPECs via a2h-spec-generate-batch. Produces specs.json and N feature SPEC markdown files. Use when you need the full A2H spec generation flow from Android source to implementation-ready HarmonyOS specifications."
argument-hint: "<android-project-path> utg-workspace=<utg-workspace> [output=<run-directory>]"
---

# Android to HarmonyOS Spec Generation Pipeline

Complete end-to-end workflow from Android source + UTG workspace to HarmonyOS implementation specifications with global ordering and validated manifest.

## Overview

This skill chains two major stages:

1. **Stage 1 (a2h-android-app-reqgen)**: Android source + UTG → Chinese REQ files
2. **Stage 2 (a2h-spec-generate-batch)**: REQ files → HarmonyOS SPEC files + specs.json

The pipeline is fail-fast: Stage 2 only starts after Stage 1 completes successfully.

## Inputs

### Required

- `<android-project-path>`: Absolute path to the Android project root (required by both stages).
- `utg-workspace=<utg-workspace>`: Absolute path to existing UTG workspace containing `utg.json` and `click_paths.json` (Stage 1 input).

### Optional

- `output=<run-directory>`: Override the default `.app-reqgen/` run directory for Stage 1. If omitted, a2h-android-app-reqgen determines it automatically.
- `concurrency=<n>`: Max concurrent subagents for Stage 1 (default 8). Stage 2 always uses max 8.

## Expected Output

Final directory structure (assuming Stage 1 outputs to `<run-directory>`):

```text
<run-directory>/
├── stagem-input.json              # Stage 1 inputs
├── imported-utg.json
├── area-graph.json
├── source-facts.json
├── req-model.json
├── run-report.json
├── gap-audit.json
├── name-traceability.json
├── interaction/
└── generation/                    # Stage 1 REQ outputs, Stage 2 input root
    ├── req.md
    ├── req-1.txt
    ├── req-2.txt
    ├── ...
    ├── req-N.txt
    └── specs/                     # Stage 2 outputs
        ├── 1/
        │   ├── <feature-a>-SPEC.md
        │   ├── <feature-b>-SPEC.md
        │   └── .trace/
        │       ├── <feature-a>.md
        │       └── <feature-b>.md
        ├── 2/
        │   ├── <feature-c>-SPEC.md
        │   └── .trace/
        │       └── <feature-c>.md
        ├── ...
        ├── N/
        ├── conversion-order.md    # Global implementation order
        ├── conversion-order.trace.md
        └── specs.json             # ✓ Validated manifest
```

**Key deliverables**:
- `specs.json`: Bench-validated manifest of all SPECs with global ordering
- `N × <feature>-SPEC.md`: Platform-neutral HarmonyOS implementation specifications
- `conversion-order.md`: Cross-page implementation order table

## Workflow

### Step 0 — Parse and validate inputs

1. Parse the user's prompt to extract:
   - `<android-project-path>` (required, positional or named)
   - `utg-workspace=<path>` (required, named)
   - `output=<path>` (optional, named)
   - `concurrency=<n>` (optional, named)

2. Validate required paths exist:
   - `<android-project-path>` must be a directory.
   - `<utg-workspace>` must be a directory containing both `utg.json` and `click_paths.json`.

3. If validation fails, report the exact missing path or file and stop.

### Step 1 — Run a2h-android-app-reqgen (REQ generation)

Invoke the `a2h-android-app-reqgen` skill with the validated inputs:

```text
a2h-android-app-reqgen <android-project-path> utg-workspace=<utg-workspace> [output=<run-directory>] [concurrency=<n>]
```

- Pass `output=<run-directory>` only if the user provided it.
- Pass `concurrency=<n>` only if the user provided it.
- Let a2h-android-app-reqgen determine all other parameters (case-id, application-module, configuration).

**Success criteria**: a2h-android-app-reqgen completes and reports:
- The run directory path (extract this for Step 2)
- REQ file locations (`<run-directory>/generation/req-*.txt`)
- StageM and Stage2 completion status

**Failure handling**: If a2h-android-app-reqgen fails (infrastructure error, UTG mismatch, source unavailable), surface its error verbatim and stop. Do not proceed to Stage 2 with incomplete REQs.

**Extract from Stage 1 output**: The exact `<run-directory>` path that a2h-android-app-reqgen used or created. This becomes the input for Stage 2.

### Step 2 — Validate Stage 1 outputs

Before invoking Stage 2, verify:

1. `<run-directory>/generation/` exists.
2. `<run-directory>/generation/` contains at least one `req-<idx>.txt` file.

If validation fails, report the missing directory or files and stop.

### Step 3 — Run a2h-spec-generate-batch (SPEC generation)

Invoke the `a2h-spec-generate-batch` skill:

```text
a2h-spec-generate-batch <run-directory>/generation <android-project-path>
```

- `reqs_dir` is always `<run-directory>/generation`.
- `android_project` is the same `<android-project-path>` from Step 0.
- a2h-spec-generate-batch processes all discovered `req-*.txt` files.

**Success criteria**: a2h-spec-generate-batch completes and reports:
- All selected REQ indices generated SPECs successfully
- Audit passed (every SPEC and trace exists)
- `a2h-spec-order` ran successfully
- Paths to `conversion-order.md`, `conversion-order.trace.md`, and `specs.json`

**Failure handling**: If any index fails to generate, or audit fails, or `a2h-spec-order` fails, surface the exact failure from a2h-spec-generate-batch and stop. Do not fabricate missing outputs.

### Step 4 — Final verification and delivery

After Stage 2 completes:

1. Verify the three key outputs exist:
   - `<run-directory>/generation/specs/specs.json`
   - `<run-directory>/generation/specs/conversion-order.md`
   - `<run-directory>/generation/specs/conversion-order.trace.md`

2. Count:
   - Total REQ files processed (from Stage 1)
   - Total SPEC files generated (glob `<run-directory>/generation/specs/*/*.SPEC.md`)
   - Total trace files generated (glob `<run-directory>/generation/specs/*/.trace/*.md`)

3. Read `specs.json` to extract:
   - Manifest item count
   - First and last `so-id` to confirm contiguous ordering

If any verification fails, report the missing file or inconsistency.

### Step 5 — Report

Provide a concise summary:

**Inputs**:
- Android project: `<android-project-path>`
- UTG workspace: `<utg-workspace>`
- Run directory: `<run-directory>`

**Stage 1 (a2h-android-app-reqgen)**:
- Status: ✓ Complete / ✗ Failed
- REQ files generated: N
- Output directory: `<run-directory>/generation/`

**Stage 2 (a2h-spec-generate-batch)**:
- Status: ✓ Complete / ✗ Failed
- REQ range processed: `<start..end>` or "all"
- SPEC files generated: M
- Trace files generated: M

**Final deliverables**:
- `specs.json`: `<run-directory>/generation/specs/specs.json` (P items)
- `conversion-order.md`: `<run-directory>/generation/specs/conversion-order.md`
- Individual SPECs: `<run-directory>/generation/specs/<idx>/<feature>-SPEC.md`

**Next steps** (optional, only if both stages succeeded):
- Review `conversion-order.md` for the global implementation order.
- Use `specs.json` for downstream tooling or validation.
- Each `<feature>-SPEC.md` is ready for HarmonyOS implementation.

Keep the report under 30 lines. Detailed stage outputs are in a2h-android-app-reqgen and a2h-spec-generate-batch responses.

## Error Recovery

- **Stage 1 fails**: Fix the Android project, UTG workspace, or HomeGraph index per a2h-android-app-reqgen's error, then rerun this skill from scratch.
- **Stage 2 fails on specific REQ indices**: Regenerate those REQ files by rerunning a2h-android-app-reqgen (or fix the Android source that caused unresolved interactions), then rerun this skill with the same `output=<run-directory>`.
- **Partial run**: If interrupted between stages, rerun this skill with the same `output=<run-directory>`. Stage 1 will reuse existing StageM outputs if fingerprints match; Stage 2 will process any missing SPEC indices.

## Invariants

- This skill never modifies Android source, UTG workspace, or existing REQ/SPEC files beyond what its invoked skills produce.
- Stage 2 only starts after Stage 1 reports success.
- Paths are always absolute or explicitly relative to a known absolute root.
- All subagent concurrency and fingerprint handling is delegated to the invoked skills.

## Forbidden

- Do not run Stage 2 if Stage 1 failed or produced no REQ files.
- Do not fabricate `specs.json` or any SPEC/trace file; only report what the invoked skills produce.
- Do not modify the `<run-directory>` layout; respect a2h-android-app-reqgen's directory structure.
- Do not invoke a2h-android-app-reqgen or a2h-spec-generate-batch more than once per stage unless explicitly recovering from a partial run.
