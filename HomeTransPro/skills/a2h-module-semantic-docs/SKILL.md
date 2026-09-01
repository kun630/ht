---
name: a2h-module-semantic-docs
description: Generate project-level and module-level semantic documentation for a selected source directory. Identifies module documentation targets from source-bearing directory structure and writes project_design.md and module_design.md.
argument-hint: <target_directory> [--hometrans-dir <path>] [--doc-layout source|hometrans] [--engine gitnexus|codegraph|homegraph] [--engine-mode auto|off|required] [--incremental off|preserve] [--scope project-source|ask]
disable-model-invocation: true
allowed-tools:
  - Read
  - Glob
  - Grep
  - Bash
  - Write
---

# Module Semantic Documentation Skill

## Purpose

Generate concise semantic documentation for a selected source directory.

This skill produces:

* one project-level document: `project_design.md`
* module-level documents selected by the scanner update plan: `module_design.md`

All generated content written into `project_design.md` and `module_design.md` must be in Chinese.

## Invocation

```text
/module-semantic <target_directory> [--hometrans-dir <path>] [--doc-layout source|hometrans] [--engine gitnexus|codegraph|homegraph] [--engine-mode auto|off|required] [--incremental off|preserve] [--scope project-source|ask]
```

## Inputs

* `target_directory`: analysis root directory. It must directly contain `build-profile.json5`. The scanner reads `modules[].srcPath` from this file to determine content scan directories.
* `hometrans_directory`: optional working-root path supplied through `--hometrans-dir`. A relative path is resolved against `target_directory`. The default value is `<target_directory>/.hometrans`. This path is resolved for every execution, irrespective of the document layout.
* `doc_layout`: optional document-placement mode supplied through `--doc-layout`; valid values are `source` and `hometrans`. The default value is `hometrans`.
  * `source`: write generated Markdown documents into their original project locations.
  * `hometrans`: write generated Markdown documents beneath `hometrans_directory`, preserving project-relative module paths.
* `engine`: optional code-analysis engine supplied through `--engine`; valid values are `gitnexus`, `codegraph`, and `homegraph`. The default value is `homegraph`.
* `engine_mode`: optional semantic-enrichment mode supplied through `--engine-mode`; valid values are `auto`, `off`, and `required`. The default value is `auto`. Mode semantics are identical for all three engines (see Step 2).
* `incremental_mode`: optional preservation mode supplied through `--incremental`; valid values are `off` and `preserve`. The default value is `preserve`.
* `scope_mode`: optional write-scope mode supplied through `--scope`; valid values are `project-source` and `ask`. The default value is `project-source`.

The scanner always stores temporary analysis files and incremental state beneath:

```text
<hometrans_directory>/module_understanding/
```

## Workflow

### Step 1: Validate and Scan

1. Resolve `target_directory`, `hometrans_directory`, `doc_layout`, `engine`, `engine_mode`, `incremental_mode`, and `scope_mode` from `$ARGUMENTS`.
2. Ensure scanner Python dependencies:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/ensure_python_dependencies.py"
```

3. Run the scanner before generation:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/scan_modules.py" \
  "<target_directory>" \
  --hometrans-dir "<hometrans_directory>" \
  --doc-layout "<doc_layout>" \
  --scope "<scope_mode>"
```

4. Read the scanner stdout. If it reports `requires_user_input=true`, ask the user to provide the actual module directory path and do not continue generation until the user provides it.
5. If dependency initialization or scanning fails, stop generation and report the error.
6. Read the scanner outputs from `<hometrans_directory>/module_understanding/`:

```text
<hometrans_directory>/module_understanding/project_directory_structure.json
<hometrans_directory>/module_understanding/module_structure.json
<hometrans_directory>/module_understanding/module_update_plan.json
<hometrans_directory>/module_understanding/module_understanding.json
```

`module_understanding.json` is a supplementary per-module view (`direct_source_files`, `direct_child_dirs`, `direct_module_structure_tree`, `module_design_structure_tree`, `module_design_path`). It is written by the scanner for all three engines but is **not** authoritative for write scope or structure — use `module_structure.json` and `module_update_plan.json` for those, as specified below.

7. Use `project_directory_structure.json` as the authoritative input for `project_design.md`.
8. Use `module_structure.json` as the authoritative semantic input for module documentation.
9. Use `module_update_plan.json` as the authoritative write plan for `module_design.md` generation.
10. In normal `scope_mode=project-source` execution, existing generated documentation is not a blocking collision. Do not search for existing `module_design.md` files to decide write scope. Do not ask the user to choose overwrite-all, missing-only, project-design-only, project-source-only, or everything. Only `scope_mode=ask` may ask for a write-scope decision.

The scanner outputs are authoritative. Do not add, remove, reclassify, or restructure directories, modules, files, document paths, or tree entries beyond the scanner outputs.

### Step 2: Collect Engine Evidence

Use the code-analysis engine selected by `--engine` according to `--engine_mode`. All three engines share the same mode semantics:

* `auto`: attempt the engine with timeout `120000ms`. If the command times out, or starts but does not complete, retry the same command once with timeout `300000ms`. After successful indexing, use the engine's graph evidence (MCP query / context / process / cluster / hook-enriched code-navigation results, when available) as auxiliary evidence. If both attempts fail, or no usable graph evidence is available in the current session, continue with local analysis.
* `off`: skip engine evidence entirely.
* `required`: stop generation if the selected engine cannot complete indexing and provide usable graph evidence.

**Homegraph (`--engine homegraph`, default):** the CLI binary is `homegraph`; ArkTS analysis additionally requires `arkanalyzer`. When Homegraph is enabled, first try the local CLI to initialize and index the target project:

```bash
homegraph init -i "<target_directory>"
```

If the local `homegraph` command is unavailable, fall back to:

```bash
npx -y -p homegraph@latest -p arkanalyzer@latest homegraph init -i "<target_directory>"
```

Once the project has been indexed, use the `mcp__homegraph__search`, `explore`, `node`, `impact`, `callers`, `callees`, and `files` tools for code-graph queries. Pass `projectPath: "<target_directory>"` to each tool call.

**GitNexus (`--engine gitnexus`):** the CLI binary is `gitnexus`. When GitNexus is enabled, first try the local command:

```bash
gitnexus analyze "<target_directory>"
```

If the local `gitnexus` command is unavailable, fall back to:

```bash
npx -y gitnexus@latest analyze "<target_directory>"
```

**CodeGraph (`--engine codegraph`):** refers to `@agentllm/codegraph-arkts`. When CodeGraph is enabled, first try the local CLI `codegraph`. If unavailable, fall back to:

```bash
npx -y @agentllm/codegraph-arkts
```

Engine evidence may refine semantic descriptions, but it must not determine documentation placement.

Do not use the engine to bypass scanner boundaries:

* For project-level documentation, use the engine only to refine descriptions for paths listed in `directory_semantic_targets`.
* For module-level documentation, use the engine only as auxiliary relationship evidence for the selected module and its `semantic_source_files`.
* Do not inspect, classify, or generate file semantics for files excluded by the scanner.
* Engine-managed index, context, hook, or skill artifacts are auxiliary-tool artifacts. Do not edit them manually as part of documentation generation.

### Step 3: Analyze Scanner Inputs

For project-level generation:

1. Use `project_structure_tree` from `project_directory_structure.json`.
2. Use `project_design_path` from `project_directory_structure.json` as the sole output path for the project document.
3. Generate one module-semantics row for every item in `directory_semantic_targets`.
4. If `incremental_mode` is `preserve` and a document already exists at `project_design_path`, preserve existing rows in its `模块语义` table that are not replaced by rows for `directory_semantic_targets`.
5. Do not write scanner directory-type metadata into `project_design.md`.

For module-level generation:

1. Generate `module_design.md` only for modules listed in `module_update_plan.modules_to_update`.
2. Match each selected module back to its entry in `module_structure.json.modules`.
3. Use each selected module's `module_design_path` as the sole output path.
4. Use each selected module's `module_structure_tree` exactly as reported by the scanner.
5. Inspect only files listed in that module's `semantic_source_files`.
6. Do not analyze files outside `semantic_source_files`.
7. Do not include generated documentation files or scanner JSON files as semantic evidence.
8. A selected module may have no direct semantic source files when its module documentation is required by recursive descendant source structure. In that case, use `module_structure_tree` as the module-level structural context and do not infer file semantics for descendant files.

### Step 4: Document Placement and Write Scope

`doc_layout=source` writes:

```text
<target_directory>/project_design.md
<target_directory>/<module_path>/module_design.md
```

`doc_layout=hometrans` writes:

```text
<hometrans_directory>/project_design.md
<hometrans_directory>/<module_path>/module_design.md
```

`scope_mode=project-source` is the default non-interactive mode. It rewrites the project document at the scanner-provided `project_design_path` and updates only changed-or-missing project-source `module_design.md` files listed in `module_update_plan.modules_to_update`.

`scope_mode=ask` may ask the user to choose the write scope before writing.

### Step 5: Generate `project_design.md`

Write exactly one file at the `project_design_path` reported by `project_directory_structure.json`.

Use `project_directory_structure.json` as the authoritative input.

Use this format:

````md
## 项目结构

```text
<project_structure_tree>
```

## 模块语义

| 模块路径 | 模块功能 |
|---|---|
| relative/module/path | 该目录中文件、子目录或结构关系所形成的整体职责说明。 |
````

Rules:

1. The project structure must use `project_structure_tree` exactly.
2. The module semantics table must include every path listed in `directory_semantic_targets`.
3. If `incremental_mode` is `preserve`, the module semantics table must preserve existing non-duplicate rows from the previous `project_design.md` `模块语义` table.
4. The module semantics table must include only module path and module function.
5. Do not require every row in `project_design.md` to have a corresponding `module_design.md`.
6. Create the parent directory of `project_design_path` when necessary.

### Step 6: Generate `module_design.md`

Use `module_structure.json` and `module_update_plan.json` as authoritative inputs.

For each module listed in `module_update_plan.modules_to_update`, write:

```text
<module_design_path>
```

Use this format:

````md
## 模块结构

```text
<module_structure_tree>
```

## 文件语义

| 文件路径 | 文件功能 |
|---|---|
| ./direct_file.ext | 该文件的职责说明。 |
````

Rules:

1. `模块结构` must use the module's `module_structure_tree` exactly.
2. `文件语义` must include only files listed in the module's `semantic_source_files`.
3. Use file paths exactly as reported in `semantic_source_files`.
4. If `semantic_source_files` is empty, keep the `文件语义` table header and write no data rows.
5. Do not rewrite skipped modules listed in `module_update_plan.skipped_modules`.
6. Create the parent directory of each `module_design_path` when necessary.

### Step 7: Commit Incremental State

After `project_design.md` and all selected `module_design.md` files have been written successfully, run:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/commit_module_state.py" \
  "<target_directory>" \
  --hometrans-dir "<hometrans_directory>"
```

This script validates generated documents, backs up the previous state when present, and atomically writes:

```text
<hometrans_directory>/module_understanding/.module_semantic_docs_state.json
```

## Quality Constraints

1. Generate exactly one `project_design.md` at the scanner-provided `project_design_path`.
2. Generate `module_design.md` only for entries selected by `module_update_plan.modules_to_update`.
3. Preserve all non-generated files.
4. During documentation generation, modify only:
   * the scanner-provided `project_design_path`;
   * scanner-provided `module_design_path` files selected by `module_update_plan.modules_to_update`;
   * scanner output files beneath `<hometrans_directory>/module_understanding/`;
   * `<hometrans_directory>/module_understanding/.module_semantic_docs_state.json` and its `.bak` backup through `commit_module_state.py`;
   * `<target_directory>/.gitignore` when `doc_layout=source`.
5. Write all generated documentation content in Chinese.
6. In `incremental_mode=preserve`, `project_design.md` may contain module-semantics rows that do not correspond to generated `module_design.md` files.
7. In default `scope_mode=project-source`, never ask the user to choose between overwrite-all, missing-only, project-design-only, project-source-only, or everything. Existing generated documentation is non-blocking and must be resolved through `module_update_plan.json`.
