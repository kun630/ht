---
name: a2h-spec-generate-batch
description: "Generate SPECs concurrently from a group of numbered REQ text files, then summarize, audit, and generate implementation order. Use when converting multiple page REQ files to HarmonyOS migration SPECs in one command."
argument-hint: <reqs_dir> <android_project> [req_range]
---

# HMOS Spec Generate Batch

Use `a2h-spec-generate` for each REQ file, then use `a2h-spec-order` once after all generation finishes.

## Inputs

- `reqs_dir`: directory containing `req-<idx>.txt`.
- `android_project`: Android project path.
- `req_range`: closed index range in the form `start..end`. Both ends are included; default value: all indices in `reqs_dir`.

Require every selected REQ file to exist before launching subagents.

## Workflow

For every `i` in the closed `req_range`:

```text
launch a subagent with prompt:
"use a2h-spec-generate skill to generate spec for <reqs_dir>/req-<i>.txt,
android_project=<android_project>, output to <reqs_dir>/specs/<i>"
```

Launch at most 8 subagents concurrently on a rolling basis. Whenever one finishes, launch the next immediately; do not wait for the other subagents in that group.

After all subagents finish:

1. Summarize their results.
2. Audit that every selected index generated SPEC and trace outputs under `<reqs_dir>/specs/<i>`. If any generation failed or output is missing, report it and stop. Also audit that every successful trace's `## Status` block carries all four non-pending fields — `owning-page`, `page-path`, `page-order`, and `page-order-acceptance` — with a `page-order` sequence contiguous from 1 inside its `owning-page`; a `pending` field on a successful trace means that page batch has not finished `a2h-spec-generate` Step 4, and `a2h-spec-order` would block on it. `no_recall` / `error` traces are exempt (they carry no Spec and keep `pending` by design). Cross-index check: if two different indices normalized to the same `owning-page`, stop and ask the caller to merge those `req-<idx>.txt` files into a single page file — `a2h-spec-order` rejects an owner split across batch directories.
3. Run `a2h-spec-order` once with `spec_batches_root=<reqs_dir>/specs`.

Report the selected range, per-index generation status, audit result, and the paths produced by `a2h-spec-order`.
