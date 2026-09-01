---
name: a2h-spec-order
description: "Build the cross-page implementation order and Bench-validated specs.json manifest for a HarmonyOS migration campaign after a2h-spec-generate has generated every same-page REQ batch and recorded page-order metadata in each feature trace. It preserves each page's already-published internal order, compares only page groups, and writes the global conversion-order.md. Use for cross-page spec ordering, inter-page implementation order, or after all page SPEC batches are ready; do not use it to sort REQs inside one page."
license: MIT
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Glob
  - Grep
---

# HMOS Cross-page Spec Order

Produce the global implementation order for a complete migration campaign. `a2h-spec-generate` owns spec generation, traces, and the `page-order` / `page-order-acceptance` fields inside each feature trace. This skill starts only after every page batch is ready; it owns the relation **between** those page batches.

The boundary matters: changing a page's internal sequence here would silently undo the evidence-based order produced with the page's REQ input. Treat every trace's page-order metadata as immutable input. If its sequence is wrong, rerun `a2h-spec-generate` for that page; do not patch it in this skill.

## Expected input

- `spec_batches_root`: absolute path to one complete campaign root. It recursively contains exactly one generated page-batch directory per page. Each page-batch directory contains the listed `*-SPEC.md` files and matching `.trace/<feature>.md` files; each trace carries that feature's page-order metadata. Required.

Example layout:

```text
C:\migration\specs\
├── settings-ui\
│   ├── cover-SPEC.md
│   └── .trace\
│       └── cover.md                 # includes page-order metadata
├── settings-lyrics\
│   ├── karaoke-SPEC.md
│   └── .trace\
│       └── karaoke.md               # includes page-order metadata
└── conversion-order.md              # this skill writes it
```

The root is a campaign boundary, not a convenient broad directory. If it also contains stale or unrelated `*-SPEC.md` files, stop and ask for a clean campaign root; silently folding unrelated pages into a global order makes the result non-auditable.

## Expected output

- `<spec_batches_root>/conversion-order.md`: one global Markdown table. It preserves every page's page-order metadata sequence exactly and only decides the order of page groups.
- `<spec_batches_root>/conversion-order.trace.md`: the page-level decision ledger: discovered page batches, prerequisite overrides, score evidence, final page order, and self-check result. This report is evidence for review; it is not a second source of ordering truth.
- `<spec_batches_root>/specs.json`: the Bench-validated manifest derived from the global table and each referenced Spec's `UI Sequence:` line — or its `## UI序列` section when no `UI Sequence:` line exists. Its schema is `references/specs.schema.json`.

All output files overwrite their previous versions. Do not modify Specs or Traces.

## Workflow

### Step 0 — Validate the completed page batches

1. Verify `spec_batches_root` exists and normalize it to an absolute path. This skill writes only `<spec_batches_root>/conversion-order.md` and `<spec_batches_root>/conversion-order.trace.md`; do not redirect either artifact into a page-batch directory.
2. Use `Glob` recursively below the root to find every `*-SPEC.md`. If none exist, stop. For each Spec, load the matching `.trace/<feature>.md`; a missing trace blocks the run.
3. Read each trace's `## Status` block. Require all of these non-pending fields: `owning-page`, `page-path`, `page-order`, and `page-order-acceptance`. `page-order` is a positive integer; `page-order-acceptance` is a non-empty UI-visible action. A trace without either page-order field means the owning page has not completed a2h-spec-generate Step 4. Trace files whose status is `no_recall` or `error` carry no Spec, are excluded from a2h-spec-generate Step 4 and from this validation, and are ignored here; do not diagnose them as unfinished page batches.
4. Group traces by `owning-page`. In each group, require one batch directory, one consistent `page-path`, and a unique contiguous `page-order` sequence beginning at 1. A `__shared_capability__` group is allowed only when all its traces use that exact virtual owner and an empty `page-path` — `page-path: []` is the canonical empty spelling.
5. Reject duplicate Spec paths, a trace whose feature does not match its Spec, an owner split across multiple batch directories, or stale/unowned Specs below the root. The latter two cases require a clean campaign root or a regenerated page batch; do not guess how to interleave them.

Keep one immutable page-batch record per page: its directory, `owning-page`, `page-path`, entries sorted by `page-order`, acceptance actions, and the Spec/Trace evidence backing every entry.

### Step 1 — Establish proven cross-page prerequisites

Compare page batches, never individual REQs. A page may precede another as a **correctness prerequisite** only when the latter cannot be implemented first without making persistence, read-back, state updates, or a minimal verifiable loop incorrect. Mere reuse, similar UI, or a familiar app architecture is not enough.

For every accepted prerequisite, record in `conversion-order.trace.md`:

- provider page and consumer page;
- the exact Spec/Trace paths and quoted evidence from both sides;
- why implementing the consumer page first is incorrect rather than merely less convenient.

If the evidence is ambiguous, do not invent a hard prerequisite. Let the score decide and record the uncertainty. A prerequisite cycle blocks the run; report the cycle with its evidence instead of breaking it arbitrarily.

### Step 2 — Score the remaining page groups

For page pairs not constrained by Step 1, rate each page from 0–5 using explicit REQ/Spec/Trace evidence and calculate:

`page_score = enablement × 9 + ordinary_reachability × 6 + shallowness × 5` (maximum 100; higher converts earlier).

- **Enablement (45%)** — use the highest evidence-backed enablement rating among the page's REQs. `5`: difficult to mock or bound, ambiguous in data ownership, and correctness-relevant across many features. `3`: reused across several features but cleanly isolatable. `1`: page-local. Repeated persistence keys, storage operations, data-flow hops, and consumers are evidence; a feature name is not.
- **Ordinary reachability (30%)** — `5`: reachable in normal app state. `3`: needs a common business state such as existing data, login, or permission. `0`: first-launch only or reachable only after clearing/resetting app-global state. Use intermediate ratings where evidence supports them.
- **Shallowness (25%)** — `5`: launch/main page; `4`: one page navigation; `3`: two; `2`: three; `1`: four or more. Derive depth from page boundaries in `page-path`, not click count. `__shared_capability__` uses neutral `3`.

Record each rating, calculation, evidence path, and evidence summary in the decision ledger. Do not promote a page because its name sounds foundational.

### Step 3 — Produce the cross-page order without touching local order

1. Apply Step 1's prerequisite edges.
2. Sort remaining page groups by descending `page_score`.
3. Only inside a score band whose highest and lowest scores differ by at most 10 points, make local adjustments:
   - preserve proven page-click order (an entry page before the page reached from it);
   - keep pages with similar purpose, interaction pattern, or data presentation adjacent.
4. Do not move a page across a group more than 10 score points away merely for click order or similarity. Fully tied pages use deterministic normalized `owning-page` order.
5. Expand each selected page group by copying its entries in ascending trace `page-order`. Never interleave rows from different pages and never re-rank a page's entries.

**UI-visible acceptance constraint**: copy each row's acceptance action unchanged. It must already name its normal click path or any required fixture, permission, reset, app-data clear, first-launch condition, or other state preparation. Do not weaken it during global ordering.

### Step 4 — Write and self-check the outputs

Write `<spec_batches_root>/conversion-order.md` with exactly one Markdown table and no title, headings, prose, Mermaid graph, or YAML block:

````markdown
| # | spec | specFilePath | UI 可见验收动作 |
|---|---|---|---|
| 1 | <feature> | <root-relative/page-dir/feature-SPEC.md> | <copied UI-visible acceptance action> |
````

`specFilePath` is relative to `spec_batches_root`, uses forward slashes, and must not leave the root. Feature labels need not be globally unique; the path is the identity.

Before writing, mechanically verify all of the following:

1. The global table has exactly the four required columns and one row for every discovered spec, with no duplicates and a contiguous sequence beginning at 1.
2. Every global path resolves to the expected Spec and its sibling Trace; every acceptance action is non-empty.
3. Rows from one `owning-page` are contiguous in the global order.
4. Projecting the global table onto any page yields exactly that page's trace `page-order` sequence and `page-order-acceptance` text.
5. Every proven prerequisite has provider page before consumer page; every non-prerequisite page movement obeys the score-band rule; no prerequisite cycle exists.

Then write `<spec_batches_root>/conversion-order.trace.md`. Include the campaign root, each discovered feature trace with its page-order metadata, the validation result, each prerequisite or rejected candidate with evidence, the three score dimensions and total for each page, final page order, and the five self-check results. If any check fails, do not publish a partial global table.

Finally run Bench from this skill directory:

```bash
node <skill-dir>/scripts/Bench.mjs --order <spec_batches_root>/conversion-order.md
```

Bench is the publication gate. It validates that `conversion-order.md` contains only the exact four-column table, checks contiguous row IDs and non-empty cells, resolves every `specFilePath` relative to `spec_batches_root`, and fails when any referenced document does not exist. It then reads each Spec, validates the generated document against the current `references/specs.schema.json`, and writes `<spec_batches_root>/specs.json`; a Spec with neither a `UI Sequence:` line nor a `## UI序列` section yields `ui_sequence` `"未知"` and does not fail the run. Schema properties that are optional and have no current source, including the reserved `deps`, remain absent rather than being fabricated.

If Bench reports a table-format error, repair `conversion-order.md` and rerun Bench. Continue this tight loop until Bench exits successfully and writes `specs.json`. If Bench reports a missing Spec document, stop with the exact row and path so the upstream batch can be restored; do not fabricate or repair the Spec in this skill. Re-read `specs.json` after success and require one manifest item per table row with matching `so-id` and path before declaring completion.

## Final response

Report the global order path, decision-ledger path, `specs.json` path, page-batch count, spec count, prerequisite count, and whether the self-check and Bench passed. If blocked, name the validation or ordering stage, exact artifact paths, and evidence-backed reason. Do not report an order as complete until every page batch has a valid local order, all self-checks pass, and Bench has generated `specs.json`.

## Forbidden

- Do not generate or repair Specs or Traces; rerun `a2h-spec-generate` for the owning page instead.
- Do not sort individual REQs across pages, interleave page rows, or replace a page's acceptance action.
- Do not infer dependencies from labels, code reuse alone, or common app conventions.
- Do not include stale or unowned artifacts merely because they are beneath a broad folder.
