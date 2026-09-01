#!/usr/bin/env python3
import argparse
import json
import sys
from pathlib import Path


def emit(payload, code=0):
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    sys.exit(code)


def fail(message: str, **extra):
    payload = {"ok": False, "error": message}
    payload.update(extra)
    emit(payload, 1)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("target_directory")
    parser.add_argument("input_file")
    parser.add_argument("--task", choices=["spec", "ui"], default="spec")
    parser.add_argument("--engine", choices=["gitnexus", "codegraph", "homegraph"], default="homegraph",
                        help="代码分析引擎：gitnexus、codegraph 或 homegraph（默认 homegraph）。")
    parser.add_argument("--engine-mode", choices=["auto", "off", "required"], default="auto",
                        help="引擎证据要求：auto（失败则降级）/ off（禁用） / required（不可用即终止）。")
    parser.add_argument("--database-design", default=None)
    parser.add_argument("--preferences-design", default=None)
    parser.add_argument("--mvvm", choices=["true", "false"], default="false")
    parser.add_argument("--output-dir", default=None)
    args = parser.parse_args()

    root = Path(args.target_directory).expanduser().resolve()
    input_file = Path(args.input_file).expanduser().resolve()
    hometrans_dir = root / ".hometrans"

    if not root.is_dir():
        fail("target_directory 不存在或不是目录。", target_directory=str(root))

    if not input_file.is_file():
        fail("input_file 不存在。", input_file=str(input_file))

    project_design = hometrans_dir / "project_design.md"
    if not project_design.is_file():
        project_design = root / "project_design.md"
    if not project_design.is_file():
        fail("未找到 project_design.md（已尝试 .hometrans/ 和项目根目录）", project_design=str(project_design))

    if args.task == "ui":
        fail("task=ui 已预留，但当前未实现输出格式。", task=args.task)

    output_dir = (
        Path(args.output_dir).expanduser().resolve()
        if args.output_dir
        else input_file.parent
    )
    if not output_dir.is_dir():
        fail("output_dir 不存在或不是目录。", output_dir=str(output_dir))

    design_path = output_dir / f"{input_file.stem}_design.md"
    if design_path.exists():
        fail(f"{design_path.name} 已存在，停止生成。", design_path=str(design_path))

    issue_path = output_dir / f"{input_file.stem}_design_issue.md"

    database_design = (
        Path(args.database_design).expanduser().resolve()
        if args.database_design
        else (hometrans_dir / "database_design.md").resolve()
    )
    if not database_design.is_file():
        database_design = (root / "database_design.md").resolve()

    preferences_design = (
        Path(args.preferences_design).expanduser().resolve()
        if args.preferences_design
        else (hometrans_dir / "preferences_design.md").resolve()
    )
    if not preferences_design.is_file():
        preferences_design = (root / "preferences_design.md").resolve()

    has_database_design = database_design.is_file()
    has_preferences_design = preferences_design.is_file()

    warnings = []
    if not has_database_design:
        warnings.append(f"database_design.md 不存在（已尝试 .hometrans/ 和根目录）：{database_design}")
    if not has_preferences_design:
        warnings.append(f"preferences_design.md 不存在（已尝试 .hometrans/ 和根目录）：{preferences_design}")

    doc_layout = "hometrans" if (root / ".hometrans" / "project_design.md").is_file() else "source"

    emit({
        "ok": True,
        "task": args.task,
        "engine": args.engine,
        "engine_mode": args.engine_mode,
        "target_directory": str(root),
        "project_root_name": root.name,
        "path_display_root": f"/{root.name}",
        "doc_layout": doc_layout,
        "input_file": str(input_file),
        "project_design": str(project_design),
        "database_design": str(database_design),
        "has_database_design": has_database_design,
        "preferences_design": str(preferences_design),
        "has_preferences_design": has_preferences_design,
        "output_directory": str(output_dir),
        "design_path": str(design_path),
        "issue_path": str(issue_path),
        "warnings": warnings,
        "mvvm": args.mvvm,
        "is_mvvm": args.mvvm == "true",
    })


if __name__ == "__main__":
    main()
