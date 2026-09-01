#!/usr/bin/env python3
import argparse
import json
import sys
from pathlib import Path


FILE_PATH_TABLE_HEADINGS = {
    "### 相关 UI 及文件路径",
    "### 相关数据实体及文件路径",
    "### 相关逻辑模块及文件路径",
}


def emit(payload, code=0):
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    sys.exit(code)


def fail(message: str, **extra):
    payload = {"ok": False, "error": message}
    payload.update(extra)
    emit(payload, 1)


def is_table_row(line: str) -> bool:
    stripped = line.strip()
    return stripped.startswith("|") and stripped.endswith("|")


def split_table_row(line: str):
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def is_separator_row(cells):
    return bool(cells) and all(set(cell.replace(" ", "")) <= {"-", ":"} for cell in cells)


def add_issue(issues, line_no, location, problem, suggestion):
    issues.append({
        "line": line_no,
        "location": location,
        "problem": problem,
        "suggestion": suggestion,
    })


def display_path_to_real_path(display_path: str, root: Path):
    display_root = f"/{root.name}"
    if not display_path.startswith(display_root + "/"):
        return None
    rel = display_path[len(display_root) + 1:]
    return root / rel


def collect_file_path_table_issues(lines, root: Path, issues):
    active_heading = None

    for idx, line in enumerate(lines, start=1):
        stripped = line.strip()

        if stripped.startswith("### "):
            active_heading = stripped if stripped in FILE_PATH_TABLE_HEADINGS else None
            continue

        if stripped.startswith("## "):
            active_heading = None
            continue

        if not active_heading or not is_table_row(line):
            continue

        cells = split_table_row(line)
        if not cells or is_separator_row(cells):
            continue
        if any(cell == "文件路径" for cell in cells):
            continue

        if any(cell == "None" for cell in cells):
            add_issue(
                issues,
                idx,
                active_heading,
                "文件路径表格行包含 None。",
                "删除该行，或补充真实存在的文件路径和语义描述。"
            )

        path_text = cells[-1] if cells else ""
        real_path = display_path_to_real_path(path_text, root)

        if real_path is None:
            add_issue(
                issues,
                idx,
                active_heading,
                "文件路径未使用 path_display_root 格式。",
                f"路径应使用 /{root.name}/<relative/path>。"
            )
            continue

        if not real_path.exists():
            add_issue(
                issues,
                idx,
                active_heading,
                "文件路径不存在。",
                "删除该行，或替换为真实存在的文件路径。"
            )
        elif not real_path.is_file():
            add_issue(
                issues,
                idx,
                active_heading,
                "文件路径不是文件。",
                "文件路径不能指向目录；删除该行，或替换为具体文件。"
            )


def collect_none_line_issues(lines, issues):
    for idx, line in enumerate(lines, start=1):
        stripped = line.strip()

        if stripped == "关联数据实体：None":
            add_issue(
                issues,
                idx,
                "### 数据库表",
                "关联数据实体为 None。",
                "删除该行。"
            )

        if stripped == "表依赖关系：None":
            add_issue(
                issues,
                idx,
                "### 数据库表",
                "表依赖关系为 None。",
                "删除该行。"
            )


def next_non_empty_line(lines, start_idx):
    for idx in range(start_idx + 1, len(lines)):
        if lines[idx].strip():
            return idx + 1, lines[idx].strip()
    return None, None


def collect_not_involved_issues(lines, issues):
    for idx, line in enumerate(lines):
        stripped = line.strip()

        if stripped == "### 数据库表":
            line_no, value = next_non_empty_line(lines, idx)
            if value == "None":
                add_issue(
                    issues,
                    line_no,
                    "### 数据库表",
                    "数据库表不涉及时写成了 None。",
                    "改为“不涉及”。"
                )

        if stripped == "### Preferences 相关键":
            line_no, value = next_non_empty_line(lines, idx)
            if value == "None":
                add_issue(
                    issues,
                    line_no,
                    "### Preferences 相关键",
                    "Preferences 不涉及时写成了 None。",
                    "改为“不涉及”。"
                )


def write_issue_file(issue_path: Path, design_path: Path, issues):
    rows = [
        f"# {design_path.name} 输出校验问题",
        "",
        "| 序号 | 行号 | 位置 | 问题 | 建议 |",
        "|---|---:|---|---|---|",
    ]

    for i, item in enumerate(issues, start=1):
        rows.append(
            f"| {i} | {item['line']} | {item['location']} | {item['problem']} | {item['suggestion']} |"
        )

    issue_path.write_text("\n".join(rows) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("target_directory")
    parser.add_argument("design_path")
    args = parser.parse_args()

    root = Path(args.target_directory).expanduser().resolve()
    design_path = Path(args.design_path).expanduser().resolve()

    if not root.is_dir():
        fail("target_directory 不存在或不是目录。", target_directory=str(root))

    if not design_path.is_file():
        fail("design_path 不存在。", design_path=str(design_path))

    issue_path = design_path.with_name(f"{design_path.stem}_issue.md")

    text = design_path.read_text(encoding="utf-8")
    lines = text.splitlines()

    issues = []
    collect_file_path_table_issues(lines, root, issues)
    collect_none_line_issues(lines, issues)
    collect_not_involved_issues(lines, issues)

    if issues:
        write_issue_file(issue_path, design_path, issues)
    elif issue_path.exists():
        issue_path.unlink()

    emit({
        "ok": True,
        "design_path": str(design_path),
        "issue_path": str(issue_path),
        "has_issues": bool(issues),
        "issue_count": len(issues),
        "issues": issues,
    })


if __name__ == "__main__":
    main()
