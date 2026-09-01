#!/usr/bin/env python3
"""根据 PROJECT_DESIGN.md 中的「项目结构」创建并验证目录树。

用法：
    python3 generate_structure.py
    python3 generate_structure.py /path/to/PROJECT_DESIGN.md
    python3 generate_structure.py -f /path/to/PROJECT_DESIGN.md
    python3 generate_structure.py --out harmony_project
    python3 generate_structure.py PROJECT_DESIGN.md --out harmony_project
    python3 generate_structure.py PROJECT_DESIGN.md --dry-run

行为约定：
- PROJECT_DESIGN.md 路径可以作为位置参数传入，也可以通过 -f/--file 传入。
- 未提供文档路径时，默认读取当前工作目录下的 PROJECT_DESIGN.md。
- --out 是可选参数；未提供时使用当前工作目录作为结果目录。
- 相对文档路径和相对输出路径均相对于当前工作目录解析。
- 结果目录可以非空；已有内容会被保留，只创建缺失的目录。
- 如果计划目录对应的路径已经存在但不是目录，则停止并报错。
- 目录行允许包含行尾 # 注释。
- 第一条有效目录行允许使用 entry/src/main/ets/ 形式的复合路径，并自动拆分。
- 非第一条有效目录行禁止使用复合路径。
- 创建完成后，验证文档声明的所有目录均存在且均为目录。
- 结果目录中原有的额外文件或目录不会导致验证失败。
- 本脚本只创建目录，不创建、覆盖或删除任何文件。
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path


VERSION = "2026.08.03-8"

_PROJECT_STRUCTURE_SECTION = re.compile(
    r"^## 项目结构[ \t]*\r?\n"
    r"(?P<section>.*?)"
    r"(?=^## 模块语义[ \t]*$)",
    re.MULTILINE | re.DOTALL,
)

_TEXT_BLOCK = re.compile(
    r"```text[ \t]*\r?\n"
    r"(?P<tree>.*?)"
    r"\r?\n```[ \t]*",
    re.DOTALL,
)

_TREE_LINE = re.compile(
    r"^(?P<indent>(?:(?:│   )|(?:    ))*)"
    r"(?P<branch>├── |└── )?"
    r"(?P<node>.+)$"
)


class InputError(ValueError):
    """输入文档或目录树无法解析。"""


class TargetError(ValueError):
    """目标目录或计划目录存在冲突。"""


class VerificationError(ValueError):
    """创建后的目录结构与文档声明不一致。"""


def resolve_from_cwd(path: Path) -> Path:
    """将相对路径按照当前工作目录解析。"""
    expanded = path.expanduser()

    if not expanded.is_absolute():
        expanded = Path.cwd() / expanded

    return expanded.resolve(strict=False)


def resolve_document(
    positional_document: Path | None,
    file_option: Path | None,
) -> Path:
    """确定 PROJECT_DESIGN.md 的实际路径。"""
    if positional_document is not None and file_option is not None:
        raise InputError(
            "不能同时使用位置参数和 -f/--file 指定 PROJECT_DESIGN.md"
        )

    selected = positional_document or file_option or Path("PROJECT_DESIGN.md")
    return resolve_from_cwd(selected)


def extract_tree_block(markdown: str) -> str:
    """提取「项目结构」章节中的唯一 text 代码块。"""
    section_match = _PROJECT_STRUCTURE_SECTION.search(markdown)

    if not section_match:
        raise InputError(
            "未找到固定的「## 项目结构」和「## 模块语义」章节"
        )

    section = section_match.group("section")
    blocks = list(_TEXT_BLOCK.finditer(section))

    if len(blocks) != 1:
        raise InputError(
            "「项目结构」章节必须包含且仅包含一个 text 代码块，"
            f"实际找到 {len(blocks)} 个"
        )

    tree = blocks[0].group("tree")

    if not tree.strip():
        raise InputError("「项目结构」代码块为空")

    return tree


def strip_trailing_comment(raw_line: str) -> str:
    """移除目录行尾的 # 注释。

    示例：
        entry/ # Entry 模块
        └── account/ # 账号功能
    """
    return raw_line.split("#", 1)[0].rstrip()


def validate_segment(segment: str, line_number: int) -> str:
    """验证一个目录名称片段。"""
    name = segment.strip()

    if not name:
        raise InputError(
            f"项目结构第 {line_number} 行包含空目录名称"
        )

    if name in {".", ".."}:
        raise InputError(
            f"项目结构第 {line_number} 行包含非法目录名称: {name!r}"
        )

    if "/" in name or "\\" in name or "#" in name:
        raise InputError(
            f"项目结构第 {line_number} 行包含非法目录名称: {name!r}"
        )

    return name


def parse_first_node(node: str, line_number: int) -> list[str]:
    """解析第一条有效目录行。

    第一条有效目录行允许是：

        entry/

    也允许是：

        entry/src/main/ets/
    """
    if not node.endswith("/"):
        raise InputError(
            f"项目结构第 {line_number} 行不是目录节点: {node!r}"
        )

    raw_path = node[:-1]

    if not raw_path:
        raise InputError(
            f"项目结构第 {line_number} 行目录路径为空"
        )

    if "\\" in raw_path:
        raise InputError(
            f"项目结构第 {line_number} 行不能使用反斜杠路径: {node!r}"
        )

    segments = raw_path.split("/")

    if any(not segment.strip() for segment in segments):
        raise InputError(
            f"项目结构第 {line_number} 行包含无效复合目录路径: {node!r}"
        )

    return [
        validate_segment(segment, line_number)
        for segment in segments
    ]


def parse_regular_node(node: str, line_number: int) -> str:
    """解析非首条目录行。

    非首条有效目录行只能包含单个目录名称，不能包含复合路径。
    """
    if not node.endswith("/"):
        raise InputError(
            f"项目结构第 {line_number} 行不是目录节点: {node!r}"
        )

    name = node[:-1].strip()

    if "/" in name or "\\" in name:
        raise InputError(
            f"项目结构第 {line_number} 行使用了复合目录路径；"
            "只有第一条有效目录行允许使用该形式"
        )

    return validate_segment(name, line_number)


def append_unique(
    paths: list[Path],
    seen: set[str],
    path: Path,
) -> None:
    """按出现顺序加入路径，同时避免重复。"""
    key = path.as_posix()

    if key in seen:
        return

    seen.add(key)
    paths.append(path)


def parse_tree(tree_text: str) -> list[Path]:
    """将目录树转换为相对目录路径列表。

    第一条有效目录行构成当前树的基础路径。

    示例：

        entry/src/main/ets/
        ├── features/
        │   └── account/
        └── common/

    会转换为：

        entry
        entry/src
        entry/src/main
        entry/src/main/ets
        entry/src/main/ets/features
        entry/src/main/ets/features/account
        entry/src/main/ets/common
    """
    paths: list[Path] = []
    seen: set[str] = set()

    # 当前顶层节点对应的基础路径。
    # 首行是复合路径时，可能包含多个片段。
    base_segments: list[str] = []

    # 基础路径下面的相对树形层级。
    relative_stack: list[str] = []

    first_effective_line = True

    for line_number, raw_line in enumerate(
        tree_text.splitlines(),
        start=1,
    ):
        line = strip_trailing_comment(raw_line)

        # 空行或仅包含注释的行直接忽略。
        if not line.strip():
            continue

        match = _TREE_LINE.fullmatch(line)

        if not match:
            raise InputError(
                f"项目结构第 {line_number} 行无法解析: {raw_line!r}"
            )

        indent = match.group("indent")
        branch = match.group("branch")
        node = match.group("node").strip()

        if first_effective_line:
            if indent or branch:
                raise InputError(
                    f"项目结构第 {line_number} 行是第一条有效目录行，"
                    "不能包含缩进或树形分支标记"
                )

            base_segments = parse_first_node(node, line_number)
            relative_stack = []

            cumulative: list[str] = []

            for segment in base_segments:
                cumulative.append(segment)
                append_unique(
                    paths,
                    seen,
                    Path(*cumulative),
                )

            first_effective_line = False
            continue

        if branch is None:
            # 后续没有分支标记且没有缩进的节点，表示一棵新的顶层目录树。
            if indent:
                raise InputError(
                    f"项目结构第 {line_number} 行缺少树形分支标记"
                )

            name = parse_regular_node(node, line_number)
            base_segments = [name]
            relative_stack = []

            append_unique(
                paths,
                seen,
                Path(name),
            )
            continue

        name = parse_regular_node(node, line_number)

        # 每个缩进单元占四个字符。
        # 无缩进且有分支表示基础路径下面的第一级。
        relative_depth = len(indent) // 4 + 1

        # 只能进入当前层级的下一层，不能跨层跳跃。
        if relative_depth > len(relative_stack) + 1:
            raise InputError(
                f"项目结构第 {line_number} 行发生层级跳跃"
            )

        relative_stack = relative_stack[: relative_depth - 1]
        relative_stack.append(name)

        full_path = Path(*(base_segments + relative_stack))

        append_unique(
            paths,
            seen,
            full_path,
        )

    if not paths:
        raise InputError("未解析到任何目录")

    return paths


def check_target_root(target_root: Path) -> None:
    """检查目标根路径。

    目标根目录：
    - 不存在：允许后续自动创建；
    - 已存在且是目录：允许，包括非空目录；
    - 已存在但不是目录：报错。
    """
    if target_root.exists() and not target_root.is_dir():
        raise TargetError(
            f"目标根路径已存在但不是目录: {target_root}"
        )


def preflight_targets(
    target_root: Path,
    paths: list[Path],
) -> tuple[list[Path], list[Path]]:
    """检查全部计划目录。

    返回：
        existing: 已经存在的目录；
        missing: 尚未创建的目录。
    """
    existing: list[Path] = []
    missing: list[Path] = []

    for relative_path in paths:
        target = target_root / relative_path

        if target.exists():
            if not target.is_dir():
                raise TargetError(
                    f"计划目录路径已存在但不是目录: {target}"
                )

            existing.append(relative_path)
        else:
            missing.append(relative_path)

    return existing, missing


def print_plan(
    target_root: Path,
    existing: list[Path],
    missing: list[Path],
) -> None:
    """输出 dry-run 目录计划。"""
    print(f"目标根目录: {target_root}")

    for relative_path in existing:
        print(f"[已存在] {target_root / relative_path}")

    for relative_path in missing:
        print(f"[将创建] {target_root / relative_path}")


def create_directories(
    target_root: Path,
    missing: list[Path],
) -> None:
    """创建所有缺失目录。"""
    target_root.mkdir(parents=True, exist_ok=True)

    for relative_path in missing:
        target = target_root / relative_path
        target.mkdir(parents=True, exist_ok=True)


def verify_created_structure(
    target_root: Path,
    paths: list[Path],
) -> None:
    """验证文档声明的目录全部存在且均为目录。

    目标根目录可以包含文档未声明的其他已有内容，因此采用包含关系验证：

        文档声明目录集合 ⊆ 目标目录中的实际目录集合
    """
    missing: list[str] = []
    wrong_type: list[str] = []

    for relative_path in paths:
        target = target_root / relative_path

        if not target.exists():
            missing.append(relative_path.as_posix())
        elif not target.is_dir():
            wrong_type.append(relative_path.as_posix())

    if not missing and not wrong_type:
        return

    details: list[str] = []

    if missing:
        details.append(
            "缺失目录: " + ", ".join(missing)
        )

    if wrong_type:
        details.append(
            "不是目录: " + ", ".join(wrong_type)
        )

    raise VerificationError("；".join(details))


def build_parser() -> argparse.ArgumentParser:
    """创建命令行解析器。"""
    parser = argparse.ArgumentParser(
        description="根据 PROJECT_DESIGN.md 创建并验证目录结构"
    )

    parser.add_argument(
        "document",
        nargs="?",
        type=Path,
        help=(
            "PROJECT_DESIGN.md 路径；"
            "未提供时默认使用 cwd/PROJECT_DESIGN.md"
        ),
    )

    parser.add_argument(
        "-f",
        "--file",
        dest="file_option",
        type=Path,
        help="PROJECT_DESIGN.md 路径，与位置参数二选一",
    )

    parser.add_argument(
        "-o",
        "--out",
        type=Path,
        default=Path.cwd(),
        help="结果目录；未提供时使用当前工作目录",
    )

    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="检查并打印目录计划，不创建目录",
    )

    parser.add_argument(
        "--version",
        action="version",
        version=f"%(prog)s {VERSION}",
    )

    return parser


def main() -> int:
    args = build_parser().parse_args()

    try:
        document = resolve_document(
            args.document,
            args.file_option,
        )
        target_root = resolve_from_cwd(args.out)

        if not document.is_file():
            raise InputError(
                f"找不到 PROJECT_DESIGN.md: {document}"
            )

        try:
            markdown = document.read_text(encoding="utf-8")
        except UnicodeDecodeError as exc:
            raise InputError(
                f"PROJECT_DESIGN.md 不是有效 UTF-8 文件: {document}"
            ) from exc
        except OSError as exc:
            raise InputError(
                f"无法读取 PROJECT_DESIGN.md: {document}: {exc}"
            ) from exc

        tree_text = extract_tree_block(markdown)
        paths = parse_tree(tree_text)

        check_target_root(target_root)

        existing, missing = preflight_targets(
            target_root,
            paths,
        )

        if args.dry_run:
            print_plan(
                target_root,
                existing,
                missing,
            )

            print(
                "\n检查通过："
                f"计划目录 {len(paths)} 个，"
                f"已存在 {len(existing)} 个，"
                f"待创建 {len(missing)} 个；"
                "dry-run 未修改文件系统。"
            )
            return 0

        try:
            create_directories(
                target_root,
                missing,
            )
        except OSError as exc:
            print(
                f"错误: 创建目录失败: {exc}",
                file=sys.stderr,
            )
            return 3

        verify_created_structure(
            target_root,
            paths,
        )

        print(
            "完成："
            f"计划目录 {len(paths)} 个，"
            f"新建 {len(missing)} 个，"
            f"已存在 {len(existing)} 个；"
            "创建后验证通过，"
            f"目标根目录 {target_root}"
        )
        return 0

    except InputError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1

    except TargetError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2

    except VerificationError as exc:
        print(
            f"错误: 创建后验证失败: {exc}",
            file=sys.stderr,
        )
        return 4


if __name__ == "__main__":
    raise SystemExit(main())