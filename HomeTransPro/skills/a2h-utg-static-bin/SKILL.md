---
name: a2h-utg-static-bin
description: "Build an Android UI Transition Graph (UTG) from source code on Apple-silicon macOS using bundled native executables. Produces utg.json, click paths, phase planning, UI-element handoff data, GraphML, Mermaid, and interactive HTML without a device. Use for static Android page/navigation analysis or as the prior for a2h-utg-crawler."
---

# Android UTG Static — macOS arm64

Build a page-transition graph from Android source without starting an emulator or device. Use the bundled executables as opaque local tools; do not reimplement their extraction logic.

## Requirements

- Apple-silicon Mac (arm64), macOS 11 or later
- Python 3.9+ with `networkx` for the source-based `phase_plan.py` tail stage
- Node.js 22.18+ for the `ui_elements.json` converter

Install the only Python dependency when needed:

```bash
python3 -m pip install networkx
```

## Run

From this skill directory:

```bash
bin/run_pipeline <android-project> [--package <applicationId>] \
  [--workspace <output-dir>] [--only STAGE,...] [--skip STAGE,...] \
  [--dry-run] [--lang en|zh]
```

The default workspace is `<android-project>/utg_static_output`. The driver detects the app architecture and chooses the required extractors automatically. Use `--only` and `--skip` only for a focused retry after a partial failure.

The normal run may stop after phase A and create `llm_pending.json`. If either worklist contains items, read it, write the corresponding answers file, then continue without repeating phase A:

```bash
bin/run_pipeline <android-project> --workspace <output-dir> --resume
```

The two answer cycles are:

- `state_guard_worklist.json` → `state_guard_answers.json`; prefer `abstain: true` over guessing and use evidence offered by the worklist.
- `nl_hints_worklist.json` → `nl_hints_answers.json`; provide executable UI-language instructions and source evidence.

`--skip-llm` is available for explicitly degraded runs and is recorded in `pipeline_summary.json`.

## Outputs

- `utg.json`, `utg.graphml`, `utg.mermaid`, `utg.html`
- `click_paths.json`
- `phase_plan_nodes.json`, `phase_plan.txt`
- `ui_elements.json`
- `pipeline_summary.json` and per-stage logs

## Validation and reporting

Inspect `pipeline_summary.json`, all non-zero exit codes, and log lines containing `SANITY:`, `LINT`, `dropped_fallback`, `unclassified`, `orphan`, or `ambiguous_hops`. Report node counts by kind, edge counts by mechanism, audit findings, and known static-analysis gaps. Do not turn uncovered runtime-only behavior into a coverage percentage.

Every edge must retain its extractor provenance and trigger evidence. Never fabricate or silently add edges from reasoning alone. Hand `utg.json` and `click_paths.json` to `a2h-utg-crawler` for guided dynamic verification.
