---
name: a2h-arkts-logic-coder
description: generate logic code of a given spec document and design document
argument-hint: <spec-document-path> <design-document-path>
allowed-tools: Agent, Read, Write, Edit, Glob, Grep, Bash
---

# Logic Code Generation

A skill for generating ArkTS logic code of a given spec document and a design document.

## Inputs
| Argument        | Required | Description          |
|-----------------|---|----------------------|
| `$ARGUMENTS[0]` | Yes | spec document path   |
| `$ARGUMENTS[1]` | Yes | design document path |

---

## Goal
All scenarios in the spec document must be correctly implemented and the generated ArkTS code must follow the design rules in the design document.

## Principles
The principles are divided into scenario principles and design principles.
Scenario principles conclude the principles that must be strictly followed of the spec document.
Design principles conclude the principles that must be strictly followed of the design document.

### Scenario Principles
1. A scenario is an atomic requirement, thus all scenarios must be implemented in the spec document without omission.
2. The logic steps of each scenario are defined in the spec document, thus the generated code must follow the logic steps.

### Design Principles
1. If the design document contains "## 技术参考", make sure that the generated code use the references (such as API, permission and so on) in "技术参考".
2. Before generating code, use the content in "### 相关UI", "### 相关数据", and "### 相关逻辑" as the exploring anchor point in the design document for exploring the code context of scenarios. Agentic search (such as grep and glob) are allowed to expand the code context.
3. All generated code must belong to the path defined in "### 当前SPEC生成的代码所从属的模块路径".

## ArkTS Code Generate Workflow

### Step 1: read input
Read spec document and design document.

### Step 2: generate code
Follow all principles and then generate code according to the principles.

### Step 3: self check
For each scenario in the spec document, check it one by one:
1. whether the scenario is correctly implemented.
2. whether the scenario strictly follow the principles.

Output the check report in the following format:

|场景|自检是否通过|不通过原因|
|---|---|---|
||||

If self check is not satisfied, fix the bugs and do self check again until satisfied or reach 3 iterations.

### Step 4: hook check

Before finishing, run the scope + MVVM check scripts in `scripts/` against the generated code and fix any violation.

Check scripts:

- **`scripts/check_mvvm.py`** — flags view/page/component files that **import the `model/` layer directly** (they must go through a ViewModel). Document-format-agnostic.
- **`scripts/check_module_scope.py`** — lists changed `.ets` files outside the module paths declared in the design document's `### 当前SPEC生成的代码所从属的模块路径`. A file outside the declared scope must be moved back in scope or recorded with a reason.
- **`scripts/stop_check_hook.py`** — the **Stop-event hook**; runs the two checks above on **uncommitted** changes when a turn is about to end:
  - MVVM violation → **hard block** (emits `{"decision":"block","reason":...}`; fix before ending).
  - Out-of-scope file → **blocks only if not yet recorded** with a reason.
  - Allowed module paths come from the `--spec-design-file` design document (the leading `<path_display_root>/` prefix is handled automatically).
- **`scripts/extract_imports.py`, `scripts/ui_design_md.py`** — helper scripts (`check_module_scope.py`'s CLI entry depends on `ui_design_md`).

**How to configure** (in the HarmonyOS project's `.claude/settings.json`, or injected by the runner). Point `--spec-design-file` at the design document (`$ARGUMENTS[1]`) used this run:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [ {
        "type": "command",
        "command": "python /abs/skills/arkts-logic-coder/scripts/stop_check_hook.py --harmony-project-dir /abs/HMOS --spec-design-file /abs/design-document.md --output-dir /abs/HMOS/.hometrans_output/logic-coder",
        "timeout": 120000
      } ] }
    ]
  }
}
```

The hook has two safeguards: **no repeated blocking** (when `stop_hook_active==true` it passes through directly); and **pass-through on error** (on an internal error, a non-git repository, or when no design document is found, it exits 0 and never stalls the session).

**When not using the Stop hook, self-check manually before finishing:**

```
python scripts/check_mvvm.py <HMOS> --head-only
python scripts/stop_check_hook.py --harmony-project-dir <HMOS> --spec-design-file <design-document> --output-dir <OUTPUT>   # stdin may be left empty
```

An MVVM boundary violation is blocked outright; an out-of-scope file is permitted for functional completeness but must be recorded (with its reason).

## Common Issues Reference

While generating code, follow `references/ISSUES.md` to avoid repeating known mistakes.