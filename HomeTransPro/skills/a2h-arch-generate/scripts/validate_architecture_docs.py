#!/usr/bin/env python3
"""Validate the fixed PROJECT_DESIGN.md contract and deterministic tree/table consistency."""

from __future__ import annotations

import argparse
import json
import os
import re
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import Any

PLACEHOLDER_PATTERN = re.compile(
    r"\b(?:TODO|TBD|Placeholder|Candidate\d*|待确认|待补充|占位|未完成|稍后补充)\b",
    re.I,
)
PATH_SEGMENT = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]*$")
CJK_PATTERN = re.compile(r"[\u3400-\u9fff]")
ANDROID_TERMS = re.compile(
    r"\b(?:Activity|Fragment|Service|BroadcastReceiver|ContentProvider|ViewModel|Repository|DAO|DTO|Gradle|Android)\b",
    re.I,
)


class Report:
    def __init__(self) -> None:
        self.errors: list[dict[str, Any]] = []
        self.warnings: list[dict[str, Any]] = []

    def error(self, code: str, message: str, **context: Any) -> None:
        self.errors.append({"code": code, "message": message, **context})

    def warning(self, code: str, message: str, **context: Any) -> None:
        self.warnings.append({"code": code, "message": message, **context})


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=path.name + ".", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        os.replace(temporary, path)
    except Exception:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def split_markdown_row(line: str) -> list[str]:
    value = line.strip()
    if not value.startswith("|") or not value.endswith("|"):
        return []
    cells: list[str] = []
    current: list[str] = []
    escaped = False
    for char in value[1:-1]:
        if escaped:
            current.append(char)
            escaped = False
        elif char == "\\":
            escaped = True
        elif char == "|":
            cells.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    cells.append("".join(current).strip())
    return cells


def is_separator_row(line: str, columns: int) -> bool:
    cells = split_markdown_row(line)
    return len(cells) == columns and all(
        re.fullmatch(r":?-{3,}:?", cell.replace(" ", "")) for cell in cells
    )


def extract_section(lines: list[str], heading: str, next_heading: str | None = None) -> list[str]:
    try:
        start = lines.index(heading) + 1
    except ValueError:
        return []
    if next_heading is None:
        return lines[start:]
    try:
        end = lines.index(next_heading, start)
    except ValueError:
        end = len(lines)
    return lines[start:end]


def extract_tree_block(section: list[str], report: Report) -> list[str]:
    nonblank = [index for index, line in enumerate(section) if line.strip()]
    if not nonblank:
        report.error("missing_project_tree", "项目结构 must contain one ```text code block")
        return []

    first = nonblank[0]
    if section[first].strip() != "```text":
        report.error("project_tree_opening", "项目结构 must begin with a ```text code block")
        return []

    try:
        end = next(
            index for index in range(first + 1, len(section))
            if section[index].strip() == "```"
        )
    except StopIteration:
        report.error("unterminated_project_tree", "The project tree code block is not terminated")
        return []

    if any(line.strip() for line in section[end + 1:]):
        report.error(
            "project_tree_extra_content",
            "No prose, annotations, or additional code blocks are permitted in 项目结构",
        )

    tree = section[first + 1:end]
    if not any(line.strip() for line in tree):
        report.error("empty_project_tree", "The project tree must not be empty")
    return tree


def parse_tree(
    tree_lines: list[str], report: Report
) -> tuple[set[str], dict[str, set[str]], set[str]]:
    """Parse the strict four-character, directory-only tree grammar."""
    paths: set[str] = set()
    children: dict[str, set[str]] = defaultdict(set)
    roots: set[str] = set()
    stack: list[str] = []

    for line_number, raw in enumerate(tree_lines, start=1):
        if not raw.strip():
            continue
        if "\t" in raw:
            report.error("tree_tab", "Tabs are prohibited in the project tree", tree_line=line_number)
            continue
        if "#" in raw:
            report.error(
                "tree_annotation",
                "Inline comments and package annotations are prohibited in the project tree",
                tree_line=line_number,
            )
            continue
        if "..." in raw or "…" in raw:
            report.error("tree_ellipsis", "Ellipses are prohibited in the project tree", tree_line=line_number)
            continue

        line = raw.rstrip()
        branch = re.fullmatch(
            r"((?:(?:│   )|(?:    ))*)(?:├── |└── )([A-Za-z][A-Za-z0-9_.-]*)/",
            line,
        )
        root = re.fullmatch(r"([A-Za-z][A-Za-z0-9_.-]*)/", line)

        if root:
            depth = 0
            segment = root.group(1)
        elif branch:
            depth = len(branch.group(1)) // 4 + 1
            segment = branch.group(2)
        else:
            report.error(
                "invalid_tree_line",
                "Each tree line must contain exactly one directory ending in '/' and use the four-character tree grammar",
                tree_line=line_number,
                content=raw,
            )
            continue

        if segment in {".", ".."} or not PATH_SEGMENT.fullmatch(segment):
            report.error(
                "invalid_tree_segment",
                f"Invalid directory segment: {segment}",
                tree_line=line_number,
            )
            continue

        if depth > len(stack):
            report.error(
                "tree_depth_jump",
                "A directory is attached below a parent level that has not been declared",
                tree_line=line_number,
                depth=depth,
                available_parent_depth=len(stack),
            )
            continue

        stack = stack[:depth]
        stack.append(segment)
        path = "/".join(stack)
        if path in paths:
            report.error("duplicate_tree_path", f"Duplicate directory path: {path}", tree_line=line_number)
            continue
        paths.add(path)

        if depth == 0:
            roots.add(path)
        else:
            parent = "/".join(stack[:-1])
            children[parent].add(path)

    return paths, children, roots


def parse_semantic_table(section: list[str], report: Report) -> dict[str, str]:
    index = 0
    while index < len(section) and not section[index].strip():
        index += 1

    expected_header = ["模块路径", "模块功能"]
    if index >= len(section) or split_markdown_row(section[index]) != expected_header:
        report.error(
            "module_semantics_header",
            "模块语义 must use the fixed table header: 模块路径 | 模块功能",
        )
        return {}
    index += 1

    if index >= len(section) or not is_separator_row(section[index], 2):
        report.error("module_semantics_separator", "模块语义 must contain a Markdown separator row")
        return {}
    index += 1

    rows: dict[str, str] = {}
    while index < len(section):
        line = section[index]
        if not line.strip():
            index += 1
            continue
        cells = split_markdown_row(line)
        if len(cells) != 2:
            report.error(
                "module_semantics_extra_content",
                "Only two-column rows are permitted after the 模块语义 table header",
                line=index + 1,
            )
            index += 1
            continue

        path, behavior = cells
        normalized_path = path.strip().strip("`").strip("/")
        normalized_behavior = behavior.strip()
        if not normalized_path or not normalized_behavior:
            report.error(
                "module_semantics_required",
                "Module paths and module functions must be non-empty",
                line=index + 1,
            )
        elif normalized_path in rows:
            report.error("duplicate_module_path", f"Duplicate module path: {normalized_path}")
        else:
            rows[normalized_path] = normalized_behavior
        index += 1

    if not rows:
        report.error("empty_module_semantics", "The module semantics table must contain at least one row")
    return rows


def validate_module_path(path: str, report: Report) -> None:
    if path.startswith("/") or path.endswith("/") or "\\" in path:
        report.error("module_path_normalization", f"Module paths must be normalized relative paths: {path}")
        return
    if CJK_PATTERN.search(path):
        report.error("non_english_module_path", f"Module paths must use formal English naming: {path}")
    for segment in path.split("/"):
        if segment in {"", ".", ".."} or not PATH_SEGMENT.fullmatch(segment):
            report.error("invalid_module_path_segment", f"Invalid module path segment: {segment}", path=path)
        elif any(char.isupper() for char in segment):
            report.warning(
                "uppercase_module_path",
                "Lowercase module paths are recommended for stable project generation",
                path=path,
                segment=segment,
            )


def validate_packaging(mode: str, project_kind: str, tree_paths: set[str], roots: set[str], report: Report) -> None:
    if project_kind == "library":
        if "products" in roots:
            report.error(
                "library_products_layer_present",
                "project_kind=library must not include a products/ composition layer; a pure library repository has no independently deployable product",
            )
        if mode == "single-entry":
            if len(roots) != 1:
                report.error(
                    "library_single_structure_root_count",
                    "A library single-structure tree must contain exactly one top-level module directory",
                )
            elif not any(f"{root}/src/main/ets" in tree_paths for root in roots):
                report.error(
                    "library_single_structure_layout",
                    "A library single-structure tree must contain <module>/src/main/ets under its top-level directory",
                )
        else:
            required = {"features", "common"}
            for missing in sorted(required - roots):
                report.error(
                    "layered_layout_missing_root",
                    f"Layered mode must contain the top-level directory: {missing}/",
                )
        return

    if mode == "single-entry":
        if "entry/src/main/ets" not in tree_paths:
            report.error("single_entry_layout", "Single-entry mode must contain entry/src/main/ets")
    else:
        required = {"products", "features", "common"}
        for missing in sorted(required - roots):
            report.error(
                "layered_layout_missing_root",
                f"Layered mode must contain the top-level directory: {missing}/",
            )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--document", type=Path, required=True)
    parser.add_argument("--packaging-mode", choices=("single-entry", "layered"), required=True)
    parser.add_argument("--conversion-mode", choices=("logical", "direct"), required=True)
    parser.add_argument("--project-kind", choices=("application", "library"), default="application")
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()

    report = Report()
    try:
        content = args.document.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise SystemExit(f"PROJECT_DESIGN.md does not exist: {args.document}") from exc

    if PLACEHOLDER_PATTERN.search(content):
        report.error("architecture_placeholder", "PROJECT_DESIGN.md contains unresolved placeholder text")

    lines = content.splitlines()
    headings = [line.strip() for line in lines if re.match(r"^#{1,6}\s+", line)]
    h2 = [line for line in headings if line.startswith("## ") and not line.startswith("### ")]
    if h2 != ["## 项目结构", "## 模块语义"]:
        report.error(
            "formal_section_contract",
            "PROJECT_DESIGN.md must contain exactly 项目结构 and 模块语义 as level-two headings, in that order",
        )
    unexpected_headings = [
        heading for heading in headings
        if heading not in {"## 项目结构", "## 模块语义"}
    ]
    if unexpected_headings:
        report.error(
            "unexpected_heading",
            "No additional Markdown headings are permitted in PROJECT_DESIGN.md",
            headings=unexpected_headings,
        )

    tree_section = extract_section(lines, "## 项目结构", "## 模块语义")
    semantics_section = extract_section(lines, "## 模块语义")
    tree_lines = extract_tree_block(tree_section, report)
    tree_paths, children, roots = parse_tree(tree_lines, report)
    semantic_rows = parse_semantic_table(semantics_section, report)

    for path, behavior in semantic_rows.items():
        validate_module_path(path, report)
        if path not in tree_paths:
            report.error(
                "semantic_path_not_in_tree",
                f"A module semantics path does not appear exactly in the project tree: {path}",
            )
        if not CJK_PATTERN.search(behavior):
            report.error(
                "module_function_not_chinese",
                f"Module functions must be written in precise Chinese: {path}",
            )
        if ANDROID_TERMS.search(behavior):
            report.warning(
                "android_structure_in_target_semantics",
                "The target module description contains Android implementation terminology and requires semantic review",
                path=path,
            )

    leaves = {path for path in tree_paths if not children.get(path)}
    for leaf in sorted(leaves - set(semantic_rows)):
        report.error(
            "leaf_without_semantics",
            f"Every leaf capability or module directory must have a module-semantics row: {leaf}",
        )

    validate_packaging(args.packaging_mode, args.project_kind, tree_paths, roots, report)

    status = "incomplete" if report.errors else (
        "complete_with_warnings" if report.warnings else "complete"
    )
    report_path = (
        args.report
        or args.document.parent / "docs" / "android_to_harmony" / "architecture_validation_report.json"
    ).resolve()
    payload = {
        "schema_version": "2.0",
        "validation_status": status,
        "blocking_errors": report.errors,
        "warnings": report.warnings,
        "document": str(args.document.resolve()),
        "packaging_mode": args.packaging_mode,
        "conversion_mode": args.conversion_mode,
        "project_kind": args.project_kind,
        "statistics": {
            "tree_paths": len(tree_paths),
            "leaf_paths": len(leaves),
            "semantic_rows": len(semantic_rows),
        },
        "semantic_review": {
            "performed_by_script": False,
            "note": (
                "Business-domain correctness, capability cohesion, and source-to-target architectural fidelity "
                "require CodeWiki-assisted or explicitly degraded local model review. In logical mode this includes "
                "Android-to-logical abstraction and logical-to-HarmonyOS projection; in direct mode it includes "
                "responsibility-preserving conversion with only necessary boundary changes."
            ),
        },
    }
    atomic_write_json(report_path, payload)
    print(
        json.dumps(
            {
                "validation_status": status,
                "report": str(report_path),
                "errors": len(report.errors),
                "warnings": len(report.warnings),
            },
            ensure_ascii=False,
        )
    )
    return 2 if report.errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
