#!/usr/bin/env python3
"""Commit incremental state after module-semantic documentation generation."""

from __future__ import annotations

import json
import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Set, Tuple


MODULE_UNDERSTANDING_DIR = "module_understanding"
MODULE_UPDATE_PLAN_JSON = "module_update_plan.json"
INCREMENTAL_STATE_JSON = ".module_semantic_docs_state.json"
STATE_BACKUP_JSON = ".module_semantic_docs_state.json.bak"
STATE_TMP_JSON = ".module_semantic_docs_state.json.tmp"
PROJECT_DESIGN_MD = "project_design.md"
DOC_LAYOUT_SOURCE = "source"
DOC_LAYOUT_HOMETRANS = "hometrans"
VALID_DOC_LAYOUTS: Set[str] = {DOC_LAYOUT_SOURCE, DOC_LAYOUT_HOMETRANS}
HOMETRANS_DEFAULT_DIR_NAME = ".hometrans"


def read_json(path: Path) -> Dict[str, object]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise SystemExit(f"missing required file: {path}")
    except json.JSONDecodeError as exc:
        raise SystemExit(f"invalid JSON file: {path}: {exc}")
    if not isinstance(payload, dict):
        raise SystemExit(f"JSON root must be an object: {path}")
    return payload


def write_json_atomic(path: Path, payload: Dict[str, object]) -> None:
    tmp_path = path.with_name(STATE_TMP_JSON)
    tmp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_path, path)


def assert_inside_base(base_dir: Path, relative_path: str) -> Path:
    candidate = (base_dir / relative_path).resolve()
    try:
        candidate.relative_to(base_dir)
    except ValueError:
        raise SystemExit(f"unsafe path outside base directory: {relative_path}")
    return candidate


def validate_generated_docs(doc_base: Path, plan: Dict[str, object]) -> None:
    project_design = doc_base / PROJECT_DESIGN_MD
    if not project_design.is_file():
        raise SystemExit(f"missing generated project document: {project_design}")

    modules_to_update = plan.get("modules_to_update", [])
    if not isinstance(modules_to_update, list):
        raise SystemExit("module_update_plan.modules_to_update must be a list")

    missing: List[str] = []
    for item in modules_to_update:
        if not isinstance(item, dict):
            raise SystemExit("each modules_to_update item must be an object")
        module_design_path = item.get("module_design_path")
        if not isinstance(module_design_path, str) or not module_design_path:
            raise SystemExit("modules_to_update item missing module_design_path")
        doc_path = assert_inside_base(doc_base, module_design_path)
        if not doc_path.is_file():
            missing.append(module_design_path)

    if missing:
        raise SystemExit("missing generated module documents: " + ", ".join(missing))


def parse_args(argv: List[str]) -> Tuple[Path | None, Path | None, int]:
    if len(argv) < 2:
        print(json.dumps({
            "error": "usage: commit_module_state.py <target_directory> [--hometrans-dir <path>]",
        }, ensure_ascii=False, indent=2))
        return None, None, 2

    target_dir = Path(argv[1]).expanduser().resolve()
    hometrans_dir: Path | None = None
    index = 2

    while index < len(argv):
        arg = argv[index]
        if arg == "--hometrans-dir":
            if index + 1 >= len(argv):
                print(json.dumps({"error": "--hometrans-dir requires a value"}, ensure_ascii=False, indent=2))
                return None, None, 2
            hometrans_dir = Path(argv[index + 1]).expanduser()
            index += 2
            continue
        if arg.startswith("--hometrans-dir="):
            hometrans_dir = Path(arg.split("=", 1)[1]).expanduser()
            index += 1
            continue
        print(json.dumps({"error": "unsupported argument", "argument": arg}, ensure_ascii=False, indent=2))
        return None, None, 2

    if hometrans_dir is None:
        hometrans_dir = target_dir / HOMETRANS_DEFAULT_DIR_NAME
    if not hometrans_dir.is_absolute():
        hometrans_dir = target_dir / hometrans_dir
    hometrans_dir = hometrans_dir.resolve()

    return target_dir, hometrans_dir, 0


def main() -> int:
    target_dir, hometrans_dir, parse_status = parse_args(sys.argv)
    if parse_status != 0:
        return parse_status
    assert target_dir is not None
    assert hometrans_dir is not None

    if not target_dir.is_dir():
        print(json.dumps({"error": "target_directory is not a directory", "target_directory": str(target_dir)}, ensure_ascii=False, indent=2))
        return 2

    understanding_dir = hometrans_dir / MODULE_UNDERSTANDING_DIR
    plan_path = understanding_dir / MODULE_UPDATE_PLAN_JSON
    state_path = understanding_dir / INCREMENTAL_STATE_JSON
    backup_path = understanding_dir / STATE_BACKUP_JSON

    plan = read_json(plan_path)

    doc_layout = plan.get("doc_layout", DOC_LAYOUT_SOURCE)
    if doc_layout not in VALID_DOC_LAYOUTS:
        print(json.dumps({"error": "invalid doc_layout in module_update_plan.json", "doc_layout": doc_layout}, ensure_ascii=False, indent=2))
        return 2
    doc_base = target_dir if doc_layout == DOC_LAYOUT_SOURCE else hometrans_dir

    validate_generated_docs(doc_base, plan)

    next_state = plan.get("next_state")
    if not isinstance(next_state, dict):
        print(json.dumps({"error": "module_update_plan.next_state must be an object"}, ensure_ascii=False, indent=2))
        return 2

    committed_state = dict(next_state)
    committed_state["committed_at"] = datetime.now(timezone.utc).isoformat()
    committed_state["source_plan_path"] = MODULE_UPDATE_PLAN_JSON

    if state_path.exists():
        shutil.copy2(state_path, backup_path)

    write_json_atomic(state_path, committed_state)

    print(json.dumps({
        "state_committed": True,
        "state_path": str(state_path),
        "backup_path": str(backup_path) if backup_path.exists() else None,
        "modules_to_update": len(plan.get("modules_to_update", [])),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
