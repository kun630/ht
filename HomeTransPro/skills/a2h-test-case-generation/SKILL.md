---
name: a2h-test-case-generation
description: "Generate test_case.md with built-in evidence from a SPEC file whose filename ends in -SPEC.md (produced by a2h-spec-generate; ## 场景N atomic scenario blocks) plus optional ui_elements.json. Orchestrates generation-review separation: generate four-honesty evidence cases per scenario via page rotation, then finalize through two review gates — validate.ts (decidable) and validator (undecidable) — producing test_case.md / pre_test_case.md / a single manual companion document. Triggers: generate test cases, test case generation, TCG, scenarios to cases, test case generation. Downstream: a2h-integration-test."
license: MIT
allowed-tools: [Read, Write, Edit, Bash, Agent, Glob, Grep, AskUserQuestion]
---

# TCG Orchestrator · Generation-Review Separation

> In one sentence: **every test case must stand trial for its own authenticity.**
> Sole goal = test case quality (four honesty dimensions: sourced/complete/traceable/provable); bounded context is the cost side; evidence lives in `test_case.md`, **`scenarios.json` is forbidden**.

You are an **orchestrator skill**. Your job is the **§10 "mechanical preparation/scheduling" type**: perform judgment-free routines like **S0 build index / S1 enumerate-claim + batch by context window / S6 global finalization**, and **drive the per-batch page-rotation loop + two review gates**. You **do not write evidence cases (delegated to generator), do not perform decidable checks (delegated to validate.ts), do not make semantic judgments (delegated to validator)**.

**Two iron rules (the basis for role separation, non-negotiable):**
1. **Decidability boundary** — S4 (the program `validate.ts`) and S5 (the `validator` agent) sit on opposite sides of the boundary; mechanical checks make no semantic judgments, semantic validation cannot be mechanically asserted true; the two cannot be merged.
2. **Producer ≠ Reviewer** — S3 generation (generator) and S4/S5 review must be separated; self-evidencing without self-review is the entire point of "generation-review separation".

> **Path convention**: `<skill_dir>` = this skill's install directory (i.e. the directory containing this `SKILL.md`). The validation script you run via Bash is at `<skill_dir>/tools/validate.ts`; reference materials are in `<skill_dir>/references/`. The two sub-agents (`test-case-generation-generator` / `test-case-generation-validator`) live in **a separate agents directory** and cannot relatively locate this skill's resources, so **when dispatching an agent you must pass the absolute path `<skill_dir>/references/contract.md` explicitly as `contract-path`**.

---

## Input / Output

| Input | Required | Notes |
|---|---|---|
| `spec-path` | **yes** | `<feature>-SPEC.md` (produced by spec-generate; `## 场景N` atomic scenario blocks = `### 场景概述` + `### 场景逻辑步骤`). **Intent ≈ scenario**: claim pre-split scenarios, do not discover intent yourself. |
| `ui-elements-path` | no | `ui_elements.json`. **Soft reference**: not guaranteed faithful, may be absent. If absent, the relevant soft checks are skipped. |
| `references-dir` | no | External reference pack: operation definitions / page descriptions / templates / reusable precondition-case library / special test data / "allowed default precondition list". Soft reference; if absent, the relevant reuse opportunities disappear but the flow proceeds. |
| `output-path` | no | Default `<sibling of spec-path>/testcase-output/`. |

> **Removed** `spec-filter`, producer priority, extraction-only mode, and the old `_internal/` machinery — this flow enters directly from SPEC.

| Output | Required | Produced at step |
|---|---|---|
| `test_case.md` | **yes** | Produced per intent at S3, merged at S6. Carries built-in four-honesty evidence; SKIP records are also written here |
| `pre_test_case.md` | conditional | Accumulated per batch by the generator at S3 from "see precondition case" preconditions, then globally deduplicated/renumbered and finalized at S6; required when at least one such precondition exists, omitted only when there are no hits |
| Single manual companion document `review_notes.md` (blocking region + non-blocking region **merged into one file**; **must not also produce manual-intervention.md**) | **yes** | Accumulated throughout S0–S6, rendered at S6. Splitting into two files → validate.ts `md` judges `manual_intervention_forbidden` / `companion_not_merged` FAIL |

---

## Configuration Constants

| Constant | Default | Meaning |
|---|---|---|
| `CTX` | 200000 | Target model context window (rough char-count anchor, not exact token count) |
| `SAFE_FRACTION` | 0.5 | Safety fraction: per-batch merged working-set rough-size upper bound = `CTX × SAFE_FRACTION` (leaving half for output + reasoning + slack) |
| `MAX_RETRY` | 3 | Independent retry cap for S4 and S5 respectively; see each gate's loop for semantics |

---

## Process Overview (S0–S6)

You own **S0 build index / S1 enumerate + batch / S6 finalize + whole-flow scheduling**; in the per-batch loop: dispatch `test-case-generation-generator` for **S2+S3**, run `validate.ts cases` via Bash for **S4 (gate 1)**, dispatch `test-case-generation-validator` for **S5 (gate 2)**. Each gate carries ≤3 retries.

```
S0 build index ── S1 enumerate + batch by window ──┐
                                                   │  for batch in batches:
                                                   ├──→ S2+S3  generator (generate, no self-review)
                                                   ├──→ S4 gate 1  validate.ts cases (program, decidable)  ≤3 retry → repair
                                                   └──→ S5 gate 2  validator (semantic, undecidable)        ≤3 retry → repair
S6 global finalization ←───────────────────────────┘
```

---

## S0 — Build Index Base (you do this, mechanical)

1. **Parse SPEC**: read `spec-path`, grep all `## 场景N` blocks, build `SceneIndex := {scene_id → {overview span, steps span}}`. This is the sole authoritative base.
   - Here just slice out each scenario's "overview span" and "steps span" (line numbers / char ranges suffice); **do not deep-read, do not judge semantics** — deep reading is done by the generator at S2 when it looks up the original text.
2. **Create output and work directories**: if `output-path` is omitted → `<sibling of spec-path>/testcase-output/`; set `work := {output-path}.work` (first strip any trailing `/` from `output-path`); create both directories. `{output-path}/` is the clean delivery directory, while `{work}/` holds validation reports and standalone debugging verdicts.
3. **Light-probe soft references**: do one "can-read" probe (exists and is readable) for each of `ui-elements-path` and `references-dir`.
   - **Do not parse contents**. If absent, record one entry "no mapping table" / "no references" to the companion-document buffer; **do not error, do not abort**.
4. **Assert non-empty**: `assert SceneIndex has ≥1 ## 场景N`.
   - If there is not a single scenario → **do not silently exit**: write a SKIP record (`skip_reason: 输入缺失`) into the companion document, then jump to S6 finalization (emit `TCG_COMPLETE specs=0 ...`).

---

## S1 — Claim Worklist + Batch by Budget (you do this, mechanical)

1. **Enumerate intents**: `worklist := [ scenario-intent{scene_id, dim_type=base} for scene in SceneIndex ]`.
   - Each `## 场景N` is claimed as one intent (faithfully render the scenario itself).
2. **Assert totality**: `assert every ## 场景N is claimed as ≥1 intent` (scenario totality; missed claims are reported), eliminating "upstream split it, downstream missed testing it".
3. **Do not make derivation judgments** (role boundary): branch derivation (A/B classification, pairwise, semantic implication) residual within a scenario is judgment work → **belongs to generator** (done inside S3 + bookkeeping). The generator classifies every derived or pruned branch with the authoritative type table in contract §3.3; S4 checks only structure, and S5 independently verifies each recorded classification. **You only enumerate scenarios, you do not make derivation judgments.**
4. **Batch by context window** `batches := pack_by_ctx(worklist)`; assign each result its 1-based `batch_no`:
   - Anchor = `CTX` (configuration constant). **Do not count tokens exactly, just roughly estimate text volume**.
   - **Greedy bin-packing**: sequentially stuff scenarios into a batch, accumulating each scenario's rough size as you go; keep stuffing as long as `current batch rough-sum < CTX × SAFE_FRACTION`; **the moment it exceeds, seal the batch and open a new one**.
   - **A single scenario itself is too large** (its rough size already ≥ `CTX × SAFE_FRACTION`) → **occupy a batch alone** (the generator then processes it per-intent / or converts to SKIP[上下文超窗] if needed).
   - **Rough-estimate formula** (crude but enough for batching): `scenario span char count + roughly matched element count`. The real fallback is in the generator's S2 (it compares the actually assembled material against the window; if exceeded, it splits / leaves a debit).
   - Result: each batch = one or several **small scenarios** batched together (merged ≤ window safety fraction), or one **large scenario** occupying alone.
> You **never stuff the full SPEC / the entire element table into any single generation** — only pass "this batch's scene ids + span references" to the generator, which decides its own working set.

---

## Per-Batch Page-Rotation Loop (page boundary = one batch)

For each `batch` in `batches`, reuse the run-level `work := {output-path}.work` for process reports. All batches write the accumulated deliverables to `{output-path}/`; run the following three segments in order: **S2+S3 generate → S4 gate 1 → S5 gate 2**. Only when a batch completes (both gates pass) do you rotate the page and take the next batch.

### S2+S3 — Dispatch Generator to Generate (generate only, no self-review)

Dispatch the generator once to process this batch. It decides its own working set + does intra-scenario derivation + writes four-honesty evidence.

```
Agent({
  subagent_type: "test-case-generation-generator",
  description: "Generate cases for batch (scenes={list of scene_ids in batch})",
  prompt: `
    Input parameters:
    - scenes: {batch}                          # scenarios in this batch: each contains scene_id + overview/steps span (merged already ≤ window safety fraction)
    - spec-path: {spec-path}                    # look up span original text
    - ui-elements-path: {ui-elements-path or (empty)}   # soft reference; if absent, the relevant soft-check slots are empty
    - references-dir: {references-dir or (empty)}
    - contract-path: {skill_dir}/references/contract.md
    - output-path: {output-path}
    Task: S2 via reference-bounded BFS cut out the minimal working set for this batch (≤ window; if exceeded, split / leave debit) → intra-scenario branch derivation (bookkeeping)
          → S3 write test_case.md in the real format per contract §3 (with four-honesty evidence embedded); for every `[推导]`, record derivation type + trigger + change in `## 场景来源映射` or review_notes; for what cannot be done, write [SKIP: <reason>] records.
          Generate only, no self-review.
  `
})
```

**Wait for return.** Then proceed to S4.

### S4 — Gate 1: Decidable Review (`validate.ts cases`, program, not LLM)

Immediately before this batch's S4, **generate** `{work}/spec-through-current-batch.md` **deterministically with the tool — do not hand-assemble it** (a mis-stitched view, one dropped scene or garbled line, silently corrupts the totality check):

```
node {skill_dir}/tools/validate.ts slice-spec {spec-path} \
     --scenes <comma-joined scene numbers claimed by batches 1..batch_no, taken from SceneIndex> \
     --out {work}/spec-through-current-batch.md
```

This emits the SPEC preamble plus the complete `## 场景N` blocks for exactly those scenes, **verbatim and in source order** (a nonzero exit means the slice failed — common causes: requested scene id not in the SPEC, spec file missing, or usage error; check stderr for the reason). This rolling validation view reaches the full scenario set in the final batch; the generator and validator continue to use the original `spec-path`.

Run the program against the accumulated `{output-path}/test_case.md` and this cumulative SPEC view, so earlier batches are regression-checked without treating future batches as missing. **Initialize this gate's retry counter `r4 := 0` (MAX_RETRY=3) once for this batch**, enter the loop:

> **Fold-pointer check (part of `cases`)**: `cases` also mechanically verifies `去向=fold:N-M#TP-k` fold rows in `## 场景来源映射` (contract §3.3 「折叠记账」) — a pointer to a missing Scenario → `fold_target_scenario_missing`, to a missing TP-k → `fold_target_tp_missing` (both exit 1, repairable). This is the **decidable half of "禁空白折叠"**: the empty fold (a fold claimed with no TP behind it) is caught here, before it reaches S5. Whether the cited TP is *semantically adequate* to cover the folded field stays with the validator (S5). The prose-fold-literal ban (`折叠进/折叠入/folded into`) is a separate `md`-subcommand gate at S6 (rule `prose_fold_claim`). Only triggers when `去向=fold:` pointers are present → no effect on legacy baselines.

```
loop:
    code := run: node {skill_dir}/tools/validate.ts cases \
                   {output-path}/test_case.md \
                   --spec {work}/spec-through-current-batch.md \
                   --ui {ui-elements-path}      # if ui-elements-path is absent, omit this arg (--ui is accepted but only used for an existence warning; the soft/grounding checks are performed by the validator agent in S5, not validate.ts)
                   --report {work}/cases-report.json
    branch on code (see table below)
```

| Exit code | Meaning | Action |
|---|---|---|
| **0** | PASS | Break out of this gate's loop → proceed to **S5 gate 2**. |
| **1** | Rule failure (retryable, has emitted `cases-report.json`) | `r4++`. **If `r4 ≤ 3`** → dispatch generator in **repair mode** (pass `cases-report.json`, **reopen on the same page, no page rotation**) to rewrite the named fields, then **return to the top of the loop and re-run S4**. **If `r4 > 3`** (i.e. after the 3rd repair the re-check still fails, retries exhausted) → **do not discard**: record a self-contained `FAIL_VALIDATE` summary into the companion review_notes per `review-notes-template.md`, **break out of this gate's loop, still proceed to S5** (leave a marker for humans, do not block remaining batches). |
| **2** | Batch/scenario-level fatal (unparseable) | Record a `FATAL` (this batch) into the companion document, **break out of this gate, skip S5 for this batch**, rotate the page directly to the next batch (**do not block remaining batches**). |
| **3** | Global config fatal (config/script missing) | `ABORT_PIPELINE`: stop the entire pipeline, emit failure finalization (see end of S6), do not process subsequent batches. |

**S4 repair dispatch (reopen on the same page, fix only named fields, do not re-dispatch the full set):**

```
Agent({
  subagent_type: "test-case-generation-generator",
  description: "Repair cases for batch (S4 retry {r4})",
  prompt: `
    mode: repair
    Input parameters:
    - scenes: {batch}
    - spec-path: {spec-path}
    - ui-elements-path: {ui-elements-path or (empty)}
    - references-dir: {references-dir or (empty)}
    - contract-path: {skill_dir}/references/contract.md
    - output-path: {output-path}
    - report: {work}/cases-report.json          # failure items named by validate.ts
    Task: rewrite on the same page (no page rotation), fix only the named fields, do not re-dispatch the full set.
  `
})
```

> **Unambiguous retry boundary (S4)**: `r4` starts from 0; on exit code 1, `r4++`. The 1st/2nd/3rd failures (`r4=1,2,3`) each dispatch one repair then re-run; **if after the 3rd repair it still exits 1**, `r4` has now incremented to 4 (`>3`), i.e. "exhausted" — no more repairs, record `FAIL_VALIDATE` for humans and proceed to S5 as usual. At most **3 repair dispatches**.

### S5 — Gate 2: Undecidable Judgment (dispatch validator, independent reviewer)

Dispatch the validator to read this batch's cases + cross-check against SPEC scenarios, performing four categories of semantic verdicts + dedup data-equivalence judgment. **Initialize this gate's retry counter `r5 := 0` (MAX_RETRY=3)**, enter the loop:

```
loop:
    current_report := {work}/validator-report-batch-{batch_no}-attempt-{r5}.json
    Agent({
      subagent_type: "test-case-generation-validator",
      description: "Validator review for batch (S5 retry {r5})",
      prompt: `
        Input parameters:
        - scenes: {batch}                       # authoritative scope for this call; test_case.md is accumulated, so review only cases mapped to these scene ids
        - test-case-path: {output-path}/test_case.md
        - spec-path: {spec-path}
        - contract-path: {skill_dir}/references/contract.md
        - ui-elements-path: {ui-elements-path or (empty)}
        - pre-test-case-path: {output-path}/pre_test_case.md if it exists, otherwise (empty)
        - output-path: {output-path}
        - report-path: {current_report}          # versioned per batch/attempt; never overwrite prior reports
        Task: four categories of semantic verdicts (source-relevance + expected-faithfulness / semantic completeness [incl. derivation type review] / oracle sufficiency [incl. TP tautology judgment] / cross-state stability [incl. action-ambiguity and restart-overreach judgments])
              + dedup data-equivalence judgment + lightweight consistency check between this batch's "see precondition case" references and the currently accumulated pre_test_case.md. Each FAIL verdict carries a citation ({req_span, quoted snippet}).
              FAIL loop-closing: repairable defects → disposition=repair; structurally infeasible → disposition=convert_to_skip. The generator performs every test_case.md rewrite.
              Merge verdicts into the single review_notes.md (blocking region + non-blocking region merged; follow review-notes-template.md; do not start a separate manual-intervention.md).
    })
    Require the validator to write {current_report} using the schema in its agent contract. First perform the small process-integrity check below; only then read failed_items and branch.
```

After the validator returns, read `current_report` without making any semantic judgment. It is **structurally usable** only when: the file exists and is valid JSON; `batch_scenes` exactly matches this batch; `reviewed_scenarios` lists every Scenario belonging to this batch exactly once and no earlier Scenario; `failed_items` is an array; and every failed item names a current-batch `scenario`, a non-empty `field/reason/req_span/quote/fix_hint`, a `semantic_class` from `sourced|complete|provable|traceable`, and a `disposition` from `repair|convert_to_skip`.

Then run the **mechanical citation-grounding check** — the citation is the one decidable core of an undecidable verdict, so the orchestrator does **not** take it on faith:

```
node {skill_dir}/tools/validate.ts verify {current_report} \
     --spec {work}/spec-through-current-batch.md \
     --test-case {output-path}/test_case.md \
     --report {work}/verify-report-batch-{batch_no}-attempt-{r5}.json
```

Per failed item it checks that `req_span` names a scene that **exists** in the SPEC and that `quote` appears **verbatim (whitespace-folded)** in the SPEC source or the test_case ledger — i.e. the validator did not hallucinate a citation to FAIL an innocent case. Exit `0` = all citations grounded; `1` = at least one ungrounded citation (**treat the whole report as untrustworthy, same as malformed** — a fabricated citation voids the routing); `≥2` = report unreadable. Together with the structural check this verifies **routing data + citation authenticity** only — never whether the verdict is *correct*, only that its cited span/quote is real (not a third semantic gate).

Then check whether it has any **outstanding FAIL** that "needs the orchestrator to return to the generator for repair":

| Report state | Action |
|---|---|
| Missing, malformed, failing the process-integrity check, **or failing `verify` (ungrounded citation, exit ≠ 0)** | `r5++`. **If `r5 ≤ 3`** → redispatch the validator for the same page and a new versioned `current_report`; do not dispatch the generator because no trustworthy semantic repair request was obtained. **If `r5 > 3`** → record a self-contained `FAIL_VALIDATOR_REPORT` summary in review_notes per `review-notes-template.md` and release this batch with a human marker. |
| `failed_items` is empty | Break out of this gate's loop → release this batch (proceed to "page-rotation criteria"). |
| `failed_items` is non-empty (each item has `disposition=repair` or `convert_to_skip`) | `r5++`. **If `r5 ≤ 3`** → dispatch generator in **repair mode** with `current_report`, then follow the repair path below. **If `r5 > 3`** → record a self-contained `FAIL_VALIDATOR` summary in review_notes per `review-notes-template.md`, release this batch with a human marker. |

> The validator **never edits `test_case.md`**. For a structurally infeasible case it reports `disposition=convert_to_skip`; the generator applies the SKIP conversion in repair mode, and the result goes through S4 then S5 again.

> **Explicit repair path**: `S5 → generator (mode: repair, same page) → S4 → S5`. This reopens the current S3 output, but does **not** rerun normal S2/S3 generation, BFS, or full-set derivation.

**S5 repair dispatch** (same shape as S4, except `report` is replaced with the validator's FAIL verdict):

```
Agent({
  subagent_type: "test-case-generation-generator",
  description: "Repair cases for batch (S5 validator retry {r5})",
  prompt: `
    mode: repair
    Input parameters:
    - scenes: {batch}
    - spec-path: {spec-path}
    - ui-elements-path: {ui-elements-path or (empty)}
    - references-dir: {references-dir or (empty)}
    - contract-path: {skill_dir}/references/contract.md
    - output-path: {output-path}
    - report: {current_report}              # structured semantic defects named by the validator
    Task: rewrite on the same page (no page rotation), apply only failed_items named by the validator (including disposition=convert_to_skip), and synchronize only directly dependent ledger/precondition artifacts; do not re-dispatch the full set.
  `
})
```

> **Unambiguous retry boundary (S5)**: `r5` starts from 0 and is independent of `r4`; re-entering S4 preserves the current `r4`. Every non-releasing result — malformed/citation-ungrounded report, or non-empty `failed_items` — consumes one S5 retry (routed per the table above). If the result after the 3rd retry still cannot release (`r5>3`) → record `FAIL_VALIDATOR` or `FAIL_VALIDATOR_REPORT` for humans and release. At most **3 S5 retry dispatches** and **4 validator reports**, all preserved under versioned paths.

### Page-Rotation Criteria

This batch **S4 PASS (or S4 exhausted with marker) + S5 no outstanding FAIL (or S5 exhausted with `FAIL_VALIDATOR` / `FAIL_VALIDATOR_REPORT` marker) + every intent in this batch has a destination (case emitted / SKIP emitted / marker left)** → rotate the page, take the next batch. S4 exit code 2 (batch FATAL) rotates the page directly; exit code 3 ABORTs directly.

> **Worst-case dispatch count per batch**: `1×generate + ≤3×S4-repair + ≤3×S5-repair` = ≤ **7 generator dispatches** + ≤7 `validate.ts cases` runs (including S4 re-checks after S5 repairs) + ≤4 validator dispatches + ≤4 `validate.ts verify` runs (program, no LLM) + 1 `slice-spec` per batch.

---

## S6 — Global Finalization (you do this, mechanical: set-difference + assemble deliverables)

After all batches have run (or ABORT):

1. **Totality final scan (prevent silent evaporation)**:
   `totality := setdiff({full set of intents enumerated at S1}, {cases emitted in test_case.md ∪ SKIP records ∪ marker-left set})`.
   - Non-empty = some intent silently evaporated → for each evaporated intent, **FAIL fallback**: add a SKIP record with a reason (or re-run the corresponding batch, depending on cost), ensuring the "every intent must have a destination" invariant holds.
2. **Full-exact dedup final scan**:
   `dedup_final := case_signature_ledger full-exact char-by-char dedup final scan`, and verify **"each scenario still has ≥1 case after dedup"** (lower half of scenario totality); if some scenario reduces to zero after dedup → FAIL fallback for that scenario.
3. **Assemble deliverables** (**the delivery directory holds only deliverables, no process files**):
   > **Directory discipline (iron rule)**: `{output-path}/` **lands only these three** —— `test_case.md` + (if any) `pre_test_case.md` + **single manual companion document** (i.e. **one** `review_notes.md`, blocking region + non-blocking region merged; **must not also produce manual-intervention.md**, splitting files will be judged `manual_intervention_forbidden` / `companion_not_merged` FAIL by the `md` review). **All process files** (`cases-report.json` / `md-report.json` / any standalone semantic-validation verdict file) are written to `{work}/`, **never to `{output-path}/`**. The deliverables remain self-contained per `review-notes-template.md`; process locations stay in run logs. Semantic-validation verdicts are **merged into the single manual companion document** by design, not started as separate files; if a verdict file is left standalone for debugging, it is a process file and belongs in `{work}/`.
   - `test_case.md`: all accumulated cases (already including SKIP records from each batch).
   - `pre_test_case.md`: take the S3-accumulated segments as the baseline and finalize them **in this order**:
     1. **Exact-dedup**: collapse byte-identical segments (genuine cross-batch reuse), preserving the generator's dependency order.
     2. **Global fixture-name reconciliation (cross-batch collision guard)**: batches accumulate blind (batch 2+ does not reread batch 1's bodies), so two batches can each emit a segment that builds a fixture with the **same data name but different content** (e.g. both build `测试歌单1` with different members). Segments are separate AutoTest tasks whose persisted data carries over, so two same-name-but-non-identical fixtures corrupt each other at runtime. For every data name (playlist / song / etc.) bound by **≥2 non-identical** surviving segments: keep the first occurrence, **rename each later occurrence to a fresh global neutral name** (continue the global `测试歌单K` / `歌曲X` counter), and **synchronize every verbatim `（见前置用例）` reference in `test_case.md`** that depended on the renamed name/state, so each consuming precondition still names the concrete fixture it actually uses. Byte-identical read-only baselines are not collisions — step 1 already merged them.
     3. **Renumber** segment ids (`## 段N`) into final contiguous order.
     - Decide whether the file is required by scanning `test_case.md` for `（见前置用例）`; if a referenced segment is still missing after S5, record a finalization marker instead of synthesizing an operation chain. Only when there are no hits is the file omitted.
   - **Single manual companion document**: apply `{skill_dir}/references/review-notes-template.md`, render the two regions accumulated throughout the flow into **one file `review_notes.md`** — blocking region on top (cross-app / white-box etc. SKIPs + special data that must be constructed first + empty-state execution-order exceptions aggregated) + non-blocking region at the bottom (pruning/sampling bookkeeping + stub-implementation background awareness items + validator semantic-validation verdicts + S4/S5 exhausted markers). **The companion file is always emitted (required deliverable); within it, emit each section only when it has content — fold empty categories as entire sections**. **Never split into `manual-intervention.md` + `review_notes.md` as two files** — blocking is just a region at the top of this file; landing multiple companion documents at once will be judged `manual_intervention_forbidden` / `companion_not_merged` FAIL by the `md` review in step 4.
4. **Deliverable review (optional `md` subcommand)**: run `validate.ts md {output-path} --report {work}/md-report.json` to check the deliverable artifacts (filenames / forbidden fields / MI filtering / pre_test_case form / prose-fold-literal ban `prose_fold_claim`). **Report is written to `{work}/`, not landed in the delivery directory** (same directory discipline as step 3). Exit-code semantics are the same as the S4 table (0 pass / 1 record in review_notes / 2 this-directory FATAL / 3 ABORT).
5. **Red-line declaration on disk**: write explicitly in the companion document that **"S6 PASS does not imply the scenario set is exhaustive"** (missing-from-universe is undecidable, belongs to S5, outside the red line).
6. **Finalization signal** (the last line of stdout, no other decoration):
   - Normal: `TCG_COMPLETE specs={N} ok={K} failed={A} output={output-path}`
     (`N` = number of scenarios, `K` = number of scenarios released by both gates, `A` = number of scenarios with markers / FATAL)
   - ABORT (S4/S5 exit code 3): `TCG_ABORT reason=<global-config-fatal> output={output-path}`

---

## Control Invariants (hard constraints, one violation = error)

1. **Decidability boundary**: S4 = program, S5 = validator, separated on two sides, not mixed (criterion ①).
2. **Producer ≠ Reviewer**: generator only generates, no self-review; S4/S5 do not redo generation (criterion ②).
3. **Every intent must have a destination**: either emit a case, or write a SKIP with a reason (non-empty "should-have" expectation); silent evaporation is forbidden.
4. **Scenario totality**: every `## 场景N` must be claimed as ≥1 intent, and still have ≥1 case after dedup.
5. **ui_elements trust grading**: locator/observable verification against the json is a **non-blocking soft check** (misses record suspicion, absences are skipped), **never a hard gate**; hard gates are reserved for "text self-consistency + SPEC foreign keys".
6. **Page rotation by context-window rough estimate**: the anchor is the target model's context window CTX (not exact token budget, not a rigid "one scenario per pass"); a batch's rough text volume < CTX safety fraction is enough, small scenarios are batched together, large scenarios occupy alone, the orchestrator never stuffs the full SPEC / the entire table into any single generation.
7. **Retry**: S4 and S5 each independently ≤3 times; when exhausted **do not discard, leave a marker for humans** (record in review_notes), a single intent's failure does not block the rest.

---

## Reference Files

| File | Role |
|---|---|
| `references/contract.md` | ★ Four honesty dimensions + 7 hard constraints + evidence encoding format (written by generator / read by validator / scanned by validate.ts, shared by all three). Pass as `contract-path` (absolute path) when dispatching agents. |
| `references/review-notes-template.md` | Template + filled example for the single manual companion document `review_notes.md` (blocking region on top + non-blocking region at bottom, merged into one file); apply when rendering the companion document at S6. |
| `references/ui-elements-schema.md` | Schema for the `ui_elements.json` artifact + generator consumer rules (§Consumer rules: locator verbatim against on-screen text / flow tolerance / gaps→review_notes logging / display_texts external link). |
| `tools/validate.ts` | S4 decidable review · **pure-format check (Plan A)**: only checks non-empty / structure / enum / foreign-key / count; ambiguity · tautology judgments belong to semantic validation (`cases` scans test_case.md cases / `md` checks deliverable artifacts) |
| `agents/test-case-generation-generator.md` | S2+S3 generator (dispatch it for generation + repair) |
| `agents/test-case-generation-validator.md` | S5 semantic validation (dispatch it for semantic verdicts) |
