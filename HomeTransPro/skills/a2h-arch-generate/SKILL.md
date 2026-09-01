---
name: a2h-arch-generate
description: Design a target HarmonyOS ArkTS/Stage architecture for a product currently implemented in an Android repository. Reverse-engineer the Android source architecture with CodeWiki when available, use either an explicit platform-independent logical transformation or a responsibility-preserving direct transformation, and always generate PROJECT_DESIGN.md, database_design.md, and preferences_design.md. Use for one-time architecture design, not implementation migration or incremental maintenance.
argument-hint: <android_repo> [--app-module auto|<module>[,<module>...]] [--project-kind auto|application|library] [--variant auto|<variant>] [--conversion-mode logical|direct] [--output-dir <path>] [--artifacts-dir <path>] [--layered-architecture true|false] [--codewiki-required true|false] [--app-name <name>] [--allow-existing]
allowed-tools:
  - Read
  - Glob
  - Grep
  - Bash
  - Write
  - mcp__codewiki__analyze_repo
  - mcp__codewiki__get_prompt
  - mcp__codewiki__read_code_components
  - mcp__codewiki__save_module_tree
  - mcp__codewiki__get_processing_order
  - mcp__codewiki__write_doc_file
  - mcp__codewiki__edit_doc_file
  - mcp__codewiki__close_session
---

# Android-to-HarmonyOS Architecture Reconstruction Skill

## Purpose

Design a target HarmonyOS ArkTS/Stage architecture for a product whose current implementation is contained in an Android repository.

The Android repository is evidence, not the target taxonomy. Examine Android packages, classes, Gradle modules, resources, manifests, navigation declarations, persistence implementations, and platform integrations to recover implemented product and platform responsibilities. Do not reproduce those implementation structures automatically as HarmonyOS module boundaries.

The workflow supports two transformation modes.

### Logical Transformation

```text
Android implementation
→ Android source architecture
→ platform-independent logical architecture
→ HarmonyOS target architecture
```

This mode independently reconstructs product domains, cross-cutting capabilities, and complete behavioral units before selecting HarmonyOS packaging. Android source boundaries have no default authority in the logical model.

### Direct Transformation

```text
Android implementation
→ Android source architecture
→ HarmonyOS target architecture
```

This mode does not establish a separate, complete platform-independent logical model. It begins with confirmed Android source-architecture responsibility boundaries, preserves those boundaries by default when they are cohesive and valid for HarmonyOS, and restructures them only when required by product responsibility, platform compatibility, lifecycle, dependency, reuse, or deployment constraints. Direct transformation is therefore a responsibility-preserving conversion, not a package-, class-, directory-, or Gradle-module copy.

This skill produces architecture documentation plus the target directory structure. Its default workflow must not generate ArkTS business implementation, Android migration code, HarmonyOS module source code, or modifications to Android source files. The only scaffolding is Step 9, which always mounts the arch directory tree into a DevEco-openable empty project shell; it never produces module implementation code.

This is a one-time architecture design workflow. Incremental scans, Git snapshots, change sets, committed analysis state, and long-lived evidence indexes are outside its scope.

For every completed architecture run, the formal deliverables are always:

- `PROJECT_DESIGN.md`;
- `database_design.md`;
- `preferences_design.md`.

When no database or key-value storage exists in the selected Android scope, generate the corresponding data document using the defined empty-state format. An empty-state document preserves the formal Markdown structure but contains no invented stores, tables, fields, keys, defaults, or placeholders.

Generated directory names, module names, module paths, and CodeWiki semantic-document filenames must use formal English identifiers. Product-behavior descriptions in the three formal documents must be written in precise Chinese.

## Invocation

```text
/android-to-harmony-arch <android_repo> [--app-module auto|<module>[,<module>...]] [--project-kind auto|application|library] [--variant auto|<variant>] [--conversion-mode logical|direct] [--output-dir <path>] [--artifacts-dir <path>] [--layered-architecture true|false] [--codewiki-required true|false] [--app-name <name>] [--allow-existing]
```

## Inputs

- `android_repo`: an Android Gradle repository or an umbrella directory containing one.
- `app_module`: an Android application module such as `:app`. When `project_kind` resolves to `library`, it instead names one or more Android library modules, comma-separated (for example `:core,:ui`), that are the shipped `.aar` artifacts. The default is `auto`. Stop when several application modules remain plausible.
- `project_kind`: `auto`, `application`, or `library`. The default is `auto`, which first tries to resolve an application (APK-producing) scope exactly as before. It falls back to a library (`.aar`-only) scope only when zero `com.android.application` modules exist anywhere in the repository. Set explicitly to `library` to force library-scope resolution even when a sample/demo application module is present. Set explicitly to `application` to force the original application-scope resolution.
- `variant`: the Android product variant to examine. The default is `auto`. Mutually exclusive source-set branches must not be represented as simultaneously active target capabilities.
- `conversion_mode`: `logical` or `direct`. The default is `logical`.
- `output_dir`: directory for the three formal documents. The default is `<effective_android_repo>/`.
- `artifacts_dir`: directory for inspection, CodeWiki, review, and validation artifacts. The default is `<effective_android_repo>/docs/android_to_harmony`.
- `layered_architecture`: `false` produces a single Entry HAP architecture, or a single HAR module architecture when `project_kind=library`. `true` produces a `products / features / common` architecture, or a `features / common` architecture without `products` when `project_kind=library`. The default is `true`.
- `codewiki_required`: whether CodeWiki absence or failure terminates the workflow. The default is `true`.
- `app_name`: the target application name. When omitted, generate a valid one yourself (starts with a letter; letters, digits, underscores only).
- `allow_existing`: allow reusing an existing HarmonyOS project at the target. Remove its `entry` module if present and mount the arch tree into the project. Default: `off`.

## Required Contents

The skill package must contain:

```text
scripts/scaffold_project.py
scripts/generate_structure.py
scripts/inspect_android_project.py
scripts/validate_architecture_docs.py
scripts/validate_data_docs.py
scripts/validate_codewiki_artifacts.py
references/arkts-mvvm-v2.md
references/bpta-layered-architecture-design.md
references/database-schema-recovery.md
examples/simple-conversion.md
```

The references provide normative architecture and data-recovery guidance. The example illustrates the method only; never copy its product names or boundaries into another repository.

## Workflow

### Step 1: Resolve Scope and Inspect Deterministic Android Surfaces

1. Resolve all inputs from `$ARGUMENTS`.
2. Verify that `android_repo` exists and is a directory.
3. Run the one-time deterministic inspection:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/inspect_android_project.py" \
  "<android_repo>" \
  --app-module "<app_module>" \
  --project-kind "<auto|application|library>" \
  --variant "<variant>" \
  --conversion-mode "<logical|direct>" \
  --layered-architecture "<true|false>" \
  --codewiki-required "<true|false>" \
  [--output-dir "<output_dir>"] \
  [--artifacts-dir "<artifacts_dir>"]
```

4. Stop if the effective repository or application-module scope remains ambiguous.
5. Read:

```text
<artifacts_dir>/scope.json
<artifacts_dir>/android_inspection.json
```

6. Use `scope.json` as authoritative for the effective repository, selected modules, selected source sets, requested variant, conversion mode, packaging mode, `project_kind` (`application` or `library`), CodeWiki failure policy, output directory, artifacts directory, and formal document paths. When `project_kind=library`, also treat the `module_dependency_graph` among selected modules as authoritative.
7. Use `android_inspection.json` as authoritative for deterministic Android platform declarations, native integration surfaces, and source-recovered storage facts. When `project_kind=library`, also use its `public_api_surfaces` bucket (public Kotlin/Java top-level declarations, AIDL interfaces, App Startup initializers, library auto-init providers) as the deterministic inventory of the library's externally consumable surface. It is not a product-capability inventory and must not determine the target taxonomy.
8. Do not edit inspection outputs to force a preferred architecture.

The inspection may identify:

- manifest and navigation entry points;
- background execution and system integrations;
- platform configuration and dynamic-behavior risks;
- native build configuration, JNI boundaries, library loading, and native source surfaces when present;
- Room, SQLite, and LitePal schema facts;
- SharedPreferences, DataStore, and MMKV keys;
- whether database and key-value storage facts exist;
- when `project_kind=library`, the library's public API surface (public classes, interfaces, functions, AIDL interfaces, App Startup initializers, auto-init `ContentProvider`s).

### Step 2: Reverse-Engineer the Android Source Architecture

Attempt CodeWiki against `effective_android_repo`, not an umbrella repository root.

Use the available protocol:

```text
analyze_repo
→ get_prompt("cluster")
→ read_code_components
→ save_module_tree
→ get_processing_order
→ write_doc_file or edit_doc_file
→ close_session
```

Use CodeWiki, when usable, as the primary semantic source for product and platform responsibilities, entry flows, component relationships, execution paths, persistence and state lifecycles, background behavior, platform integrations, variant conditions, and candidate source-architecture boundaries.

Reconcile CodeWiki with `android_inspection.json`. Deterministic repository scope, source-set provenance, manifest declarations, and source-recovered storage constraints remain authoritative until a contradiction is resolved.

Persist usable CodeWiki results under:

```text
<artifacts_dir>/codewiki/
├── status.json
└── docs/
    └── <one or more semantic documents>.md
```

CodeWiki persistence rules:

- `status.json` records the status, required flag, effective repository, docs root, and a concrete reason when unavailable or failed;
- a successful run preserves at least one non-empty semantic Markdown document under `docs/`;
- preserve component indexes, source module trees, processing orders, and additional semantic documents when usable results are available;
- do not synthesize missing artifact types merely to satisfy a fixed directory structure;
- do not delete previously persisted CodeWiki artifacts during failure handling;
- when CodeWiki is usable, prefer targeted `read_code_components` calls over repeating whole-repository analysis with local tools.

Validate the persisted result:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/validate_codewiki_artifacts.py" \
  --codewiki-dir "<artifacts_dir>/codewiki" \
  --scope "<artifacts_dir>/scope.json" \
  --required "<true|false>" \
  --report "<artifacts_dir>/codewiki_validation_report.json"
```

Failure behavior:

- When `codewiki_required=true` and CodeWiki is unavailable or fails, persist the failure status and validation report, then terminate the task immediately. Do not continue to transformation or generate or overwrite the three formal documents. Tell the user to provide or restore CodeWiki, or rerun explicitly with `--codewiki-required false`.
- When `codewiki_required=false`, record a degradation warning and continue by reconstructing the Android source architecture from `android_inspection.json`, Gradle and module structure, manifests, navigation declarations, and deliberate `Glob`, `Grep`, and `Read` inspection. Record degraded local analysis only in artifacts and validation reports, never in the formal documents.

A blocking validation result stops the workflow. A warning caused solely by optional CodeWiki degradation permits explicit local continuation.

### Step 3: Establish the Transformation Model

#### Logical mode

When `conversion_mode=logical`, independently derive a platform-independent logical architecture.

A logical capability must be expressible as:

```text
trigger → complete product behavior → observable result
```

Create an independent capability when evidence establishes an independent entry, state lifecycle, persisted behavior, acceptance boundary, ownership or replacement boundary, or reusable cross-domain responsibility.

Use the shallowest sufficient hierarchy:

```text
BusinessDomain | CrossCuttingDomain
└── Subdomain        optional
    └── FeatureGroup optional
        └── FeatureUnit
```

Android packages, directories, class roles, and Gradle-module boundaries have no default authority in this model. Establish logical boundaries from product responsibility, behavior, cohesion, lifecycle, reuse, dependency, ownership, or acceptance boundaries.

Activities, Fragments, Views, ViewModels, repositories, DAOs, entities, DTOs, mappers, adapters, and utilities normally remain internal implementation mechanisms.

Before HarmonyOS projection, every relevant Android entry point, background component, platform integration, storage responsibility, variant condition, and dynamic-review candidate must be represented, incorporated, explicitly excluded with a defensible reason, or retained as a blocking issue.

When `project_kind=library`, apply logical-mode capability derivation to `public_api_surfaces` in place of UI entry points. A `trigger` is a public API call, a registered callback, a manifest-declared component invoked by the host application, or an App Startup initializer, not a user-initiated UI action. An SDK-shipped, independently launchable UI surface, for example a login or checkout screen bundled inside the library, remains a valid trigger and entry. Do not introduce a `BusinessDomain` representing an independent shippable product. The repository has no product of its own, and the logical model's output is the complete set of capabilities and cross-cutting infrastructure offered to an unknown downstream host application.

#### Direct mode

When `conversion_mode=direct`, do not construct a separate complete logical hierarchy. Begin from confirmed Android source-architecture responsibility boundaries and apply:

```text
preserve by default, restructure by exception
```

Preserve a source boundary when it already expresses a cohesive product or platform responsibility and can be represented validly in HarmonyOS.

Restructure it only when it:

- is merely an Android implementation layer or class-role grouping;
- combines incohesive responsibilities;
- conflicts with HarmonyOS lifecycle or platform mechanisms;
- creates invalid target dependency direction;
- requires separation for genuine reuse or deployment;
- requires combination with another boundary to preserve one complete behavior.

Direct mode does not authorize automatic copying. Retention requires semantic confirmation of the existing responsibility, but unlike logical mode it does not independently rebuild every valid source boundary from first principles.

For each retained or changed responsibility, establish:

```text
Android source responsibility
→ required HarmonyOS responsibility
→ target platform mechanism
→ target module boundary
```

When `project_kind=library`, treat each `public_api_surfaces` entry the same way a UI entry point is treated in an application repository. Its confirmed Android source responsibility is the public contract the AAR exposes (a public class or interface, an AIDL interface, a manifest-exported component, an App Startup initializer), and preservation by default applies to that contract, not to internal implementation classes. Do not restructure the repository into a `products` layer. A pure library repository has no independent product composition to preserve or restructure.

### Step 4: Design the HarmonyOS Target Architecture

Read:

```text
references/arkts-mvvm-v2.md
references/bpta-layered-architecture-design.md
```

When `layered_architecture=false`, use one Entry HAP rooted at:

```text
entry/src/main/ets
```

When `layered_architecture=true`, use:

```text
products/   product composition
features/   business capabilities
common/     cross-cutting capabilities
```

The default dependency direction is:

```text
products → features → common
```

When `project_kind=library`, there is no independent product to compose, so `products/` and Entry HAP are never generated:

- `layered_architecture=false`: use one HAR module rooted at `<library>/src/main/ets`, where `<library>` is a formal English identifier derived from the library's Gradle module name or published `artifactId` (never the literal name `entry`).
- `layered_architecture=true`: use only

```text
features/   business capabilities
common/     cross-cutting capabilities
```

  with dependency direction `features → common`.

Apply these rules:

1. Product composition uses Entry HAP. Not applicable when `project_kind=library`.
2. Feature modules use HAR by default unless verified deployment requirements justify HSP or Feature HAP.
3. Common modules use HAR.
4. A common module must not depend on a feature module.
5. Common-to-common dependencies remain acyclic.
6. Feature-to-feature dependencies require an explicit architectural reason.
7. HSP and Feature HAP require a verified packaging reason.
8. Logical mode packaging must not silently add, remove, merge, or split logical capabilities.
9. Direct mode boundary changes must be limited to necessary, explicitly justified corrections.
10. Android platform mechanisms must be replaced by appropriate HarmonyOS responsibilities and mechanisms, not merely renamed.

### AAR → HarmonyOS Packaging

An `.aar` is a compiled, non-independently-launchable library consumed by a host application at build time. It has no default authority as an Android source boundary beyond that of any other module, but it does determine the default HarmonyOS packaging target:

1. **Default to HAR.** A `.aar`'s responsibility maps by default to a HAR module. This is the direct HarmonyOS analog of compiled reusable code the host depends on, with no Ability lifecycle of its own. Do not generate an Entry HAP or a `products` layer for a capability that only ever existed as an AAR dependency.
2. **Promote to HSP only with verified cross-application or independent-deployment evidence.** Promote a capability from HAR to HSP only when the repository or task context establishes that it must be shared at runtime across multiple independently installed applications on one device, or independently updated without recompiling the consuming HAP. Absent that evidence, a single-repository AAR migration stays on HAR. This is the same verified-packaging-reason bar Step 4 rule 7 already sets, applied concretely to the library case.
3. **Promote to Feature HAP only for an AAR-bundled, independently launchable UI surface.** When the AAR itself ships a screen meant to be started directly by the host (a login flow, a payment checkout screen, a camera capture flow), that specific responsibility maps to a Feature HAP because it needs its own Ability lifecycle entry. The AAR's other public API and logic responsibilities remain HAR.
4. **No Entry HAP, no `products/`.** A pure library repository (`project_kind=library`) never produces an Entry HAP or a `products` composition layer, because it has no independently deployable product. Its `PROJECT_DESIGN.md` tree is rooted directly at its HAR/HSP/Feature-HAP module(s).
5. **Public surface coverage.** Every recovered `public_api_surfaces` entry (public class, interface, function, AIDL interface, exported manifest component, App Startup initializer, library auto-init `ContentProvider`) must be represented in the target architecture, incorporated into a capability, explicitly excluded with a defensible reason, or retained as a blocking issue. This is the same completeness bar Step 3 already applies to entry points in application repositories.

Architecture projection maps recovered responsibility and behavior into HarmonyOS module boundaries, dependencies, lifecycle mechanisms, storage responsibilities, platform integrations, and HAP/HAR/HSP packaging. It is not textual or structural copying of the Android repository.

### Step 5: Generate `PROJECT_DESIGN.md`

Write exactly one file at `<output_dir>/PROJECT_DESIGN.md`.

Use exactly:

````markdown
## 项目结构

```text
<directory-only HarmonyOS target tree>
```

## 模块语义

| 模块路径 | 模块功能 |
|---|---|
| relative/module/path | 该模块所实现的完整产品责任、触发方式、处理行为与可观察结果。 |
````

Rules:

1. The document contains exactly the two second-level headings `项目结构` and `模块语义`.
2. The tree describes the HarmonyOS target architecture, never the Android source tree.
3. The tree contains directories only; every node ends in `/`.
4. Each non-empty line identifies one directory segment.
5. Top-level directories begin at column zero.
6. Child levels use the strict four-character grammar: `├── `, `└── `, `│   `, or four spaces.
7. Tabs, absolute paths, inline comments, explanatory annotations, package labels, and ellipses are prohibited.
8. Directory segments must not contain `/`, `\`, `#`, or complete `.` and `..` segments.
9. Module paths use normalized slash-separated relative paths without leading or trailing slash.
10. Every module path corresponds exactly to a represented directory.
11. Every leaf capability or module directory receives a module-semantics row.
12. Module descriptions state target product or platform responsibility, not Android implementation structure.
13. Warnings, confidence values, source mappings, migration notes, unresolved questions, and packaging rationales remain outside this document.

The project-structure block is a machine-readable downstream interface and must remain compatible with the four-character directory-tree grammar.

### Step 6: Generate the Data Documents

Always generate both data documents.

Read `references/database-schema-recovery.md` when database or key-value storage facts exist or deterministic storage facts require review.

#### `database_design.md`

Write exactly one file at `<output_dir>/database_design.md`.

When database storage exists, use:

```markdown
# database_design

## 存储总览

| 数据库 | 用途 |
|---|---|

## 数据库表

### `<database>`

#### `<table>`

| 字段 | 类型 | 键 | 约束 |
|---|---|---|---|
```

Requirements when database storage exists:

- include every recovered database, table, and column in scope;
- use `PK`, `FK -> table.field`, or `PK, FK -> table.field` in `键`;
- record applicable `NOT NULL`, `AUTO_INCREMENT`, `UNIQUE`, `DEFAULT ...`, `CHECK ...`, `ON DELETE ...`, and `ON UPDATE ...` clauses in `约束`;
- do not leave source-established keys or constraints blank;
- do not infer a physical foreign key solely from Room `@Relation`;
- represent composite constraints consistently in the fixed field-level format;
- do not invent databases, tables, fields, keys, or constraints absent from the recovered source facts.

Source precedence:

```text
Room exported schema
→ static SQLite DDL or metadata
→ Room annotations
→ LitePal configuration and mapped model source
→ CodeWiki targeted evidence when available
→ direct source inspection
```

When no database storage exists, use exactly this empty state:

```markdown
# database_design

## 存储总览

| 数据库 | 用途 |
|---|---|

## 数据库表
```

#### `preferences_design.md`

Write exactly one file at `<output_dir>/preferences_design.md`.

When key-value storage exists, use:

```markdown
# Preferences

## Preferences 相关键

### `<store>`

| 键 | 类型 | 默认值 |
|---|---|---|
```

Record every recovered literal key, type, namespace, and actual default value. Resolve computed keys, ambiguous stores, and uncertain defaults before delivery. Do not invent stores, keys, types, or defaults.

When no key-value storage exists, use exactly this empty state:

```markdown
# Preferences

## Preferences 相关键
```

The angle-bracket names shown in populated format examples are notation only and must never appear as placeholders in a delivered document.

### Step 7: Perform Mode-Specific Semantic Review

Python validators cannot replace this review.

#### Logical mode review

Confirm that:

1. Android implementation structures were removed from the logical taxonomy;
2. every logical boundary was independently justified;
3. every source responsibility was represented, incorporated, excluded, or blocked;
4. every logical capability was projected into HarmonyOS;
5. physical packaging did not silently change the logical capability set;
6. HAP, HAR, HSP, and Feature HAP boundaries have explicit technical reasons.

#### Direct mode review

Confirm that:

1. every retained source boundary has a clear, cohesive existing responsibility;
2. Android implementation-layer groupings were not retained merely because they exist;
3. Android platform mechanisms were converted rather than renamed;
4. boundaries incompatible with HarmonyOS lifecycle, dependencies, reuse, or deployment were corrected;
5. changes did not exceed the minimum restructuring necessary for a valid target architecture;
6. every merge, split, or dependency adjustment has a concrete reason.

For both modes, confirm that mutually exclusive variants are not represented as simultaneously active and every deterministic inspection finding has been considered.

#### Library scope review (`project_kind=library`)

Confirm that:

1. every recovered `public_api_surfaces` entry was represented, incorporated, or explicitly excluded with a defensible reason;
2. no `products` layer or Entry HAP was introduced;
3. every HSP or Feature HAP promotion is backed by verifiable repository evidence (a genuine cross-application sharing requirement, or an AAR-bundled independently launchable UI surface) rather than an assumption;
4. internal/implementation-only classes were not mistaken for public capability boundaries.

### Step 8: Validate and Deliver

Validate `PROJECT_DESIGN.md`:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/validate_architecture_docs.py" \
  --document "<output_dir>/PROJECT_DESIGN.md" \
  --packaging-mode "<single-entry|layered>" \
  --conversion-mode "<logical|direct>" \
  --project-kind "<application|library>" \
  --report "<artifacts_dir>/architecture_validation_report.json"
```

Validate both data documents:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/validate_data_docs.py" \
  --inspection "<artifacts_dir>/android_inspection.json" \
  --database-doc "<output_dir>/database_design.md" \
  --preferences-doc "<output_dir>/preferences_design.md" \
  --report "<artifacts_dir>/data_validation_report.json"
```

Validation scopes are intentionally separate:

- CodeWiki validation checks persisted availability, minimal usability, path safety, and required/optional failure policy.
- Architecture validation checks `PROJECT_DESIGN.md` structure, directory-tree grammar, module-path correspondence, and packaging layout.
- Data validation checks both data documents against deterministic storage facts and their required populated or empty-state formats.

Fix every blocking error and rerun the relevant validator. Review every warning before delivery. Validators establish structural integrity and consistency with deterministic facts; they do not establish the semantic correctness of CodeWiki interpretation, capability boundaries, transformation decisions, or HarmonyOS architecture strategy.

During normal execution, modify only:

- `<output_dir>/PROJECT_DESIGN.md`;
- `<output_dir>/database_design.md`;
- `<output_dir>/preferences_design.md`;
- files under `<artifacts_dir>` generated by inspection, CodeWiki persistence, review, or validation.

Preserve every other source file and Git metadata.

### Step 9: Generate the Target Directory Structure

After validation passes, scaffold a DevEco-openable empty project and mount the directory tree declared by the `项目结构` block of `<output_dir>/PROJECT_DESIGN.md`:

```bash
python3 "${CLAUDE_SKILL_DIR}/scripts/scaffold_project.py" \
  "<output_dir>/PROJECT_DESIGN.md" \
  --output-root "<output_dir>" \
  --app-name "<app_name>" \
  [--allow-existing]
```

Where `<app_name>` is the `app_name` input when provided; otherwise a name you generate. Pass `--allow-existing` only when the `allow_existing` input is set.

Rules:

1. `<output_dir>` must be absent or empty. If `allow_existing` is enabled, it may instead contain an existing HarmonyOS project. The script handles the rest and rejects all other cases.
2. Use `--dry-run` to preview the planned changes before scaffolding.
3. Use `--module-shells` to additionally generate module shells (HAP under `products/`, HAR under `features/` and `common/`); omit it to leave arch leaves empty.
4. If scaffolding or post-creation verification fails, stop and report the error; never edit the formal documents to work around a filesystem conflict.
5. The filesystem change this step performs is scaffolding the project with `devecocli`, creating the arch directory tree, and optionally the module shells.

## Quality Constraints

1. Generate exactly one copy of each of the three formal documents in `output_dir`.
2. Use the exact empty-state data-document formats when corresponding storage facts do not exist.
3. Persist usable CodeWiki artifacts under `<artifacts_dir>/codewiki/`; never treat them as disposable temporary output.
4. Honor `codewiki_required`: terminate after persisting failure artifacts when true; warn and continue through explicit local degradation when false.
5. Preserve all fixed Markdown formats and the machine-readable project-tree grammar.
6. Use formal English identifiers for generated paths and precise Chinese for formal product-behavior descriptions.
7. Do not generate implementation code, migration code, or module source beyond the empty project shell and optional module shells created in Step 9.
8. Do not deliver placeholders, invented storage facts, omitted deterministic facts, unresolved scaffolds, or blocking findings.
9. Keep evidence, warnings, confidence values, review notes, and packaging rationales outside the three formal documents.
10. Preserve non-generated source files, Git metadata, and all previously persisted CodeWiki artifacts.
