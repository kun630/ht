#!/usr/bin/env python3
"""Move an exact level-2 '## 技术参考' section from a SPEC to its design file."""

from __future__ import annotations

import argparse
import os
import re
import stat
import tempfile
from pathlib import Path

TECHNICAL_REFERENCE_HEADING = "## 技术参考"
RELATED_UI_HEADING = "## 相关 UI"
LEVEL_2_HEADING = re.compile(r"^##(?:\s|$)")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Move '## 技术参考' from an input SPEC to immediately before "
            "'## 相关 UI' in the generated SPEC design file."
        )
    )
    parser.add_argument("input_file", type=Path)
    parser.add_argument("design_path", type=Path)
    return parser.parse_args()


def read_text(path: Path) -> str:
    with path.open("r", encoding="utf-8", newline="") as handle:
        return handle.read()


def exact_heading_indexes(lines: list[str], heading: str) -> list[int]:
    return [
        index
        for index, line in enumerate(lines)
        if line.rstrip("\r\n").rstrip() == heading
    ]


def section_end(lines: list[str], start: int) -> int:
    for index in range(start + 1, len(lines)):
        if LEVEL_2_HEADING.match(lines[index].rstrip("\r\n")):
            return index
    return len(lines)


def newline_for(text: str) -> str:
    return "\r\n" if "\r\n" in text else "\n"


def write_temp(path: Path, content: str) -> Path:
    mode = stat.S_IMODE(path.stat().st_mode)
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    temp_path = Path(temp_name)
    try:
        os.chmod(temp_path, mode)
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as handle:
            handle.write(content)
    except Exception:
        temp_path.unlink(missing_ok=True)
        raise
    return temp_path


def main() -> int:
    args = parse_args()
    input_file = args.input_file.resolve()
    design_path = args.design_path.resolve()

    if not input_file.is_file():
        raise SystemExit(f"input SPEC does not exist or is not a file: {input_file}")
    if not design_path.is_file():
        raise SystemExit(f"design file does not exist or is not a file: {design_path}")

    spec_text = read_text(input_file)
    design_text = read_text(design_path)
    spec_lines = spec_text.splitlines(keepends=True)
    design_lines = design_text.splitlines(keepends=True)

    technical_indexes = exact_heading_indexes(spec_lines, TECHNICAL_REFERENCE_HEADING)
    if not technical_indexes:
        print("technical_reference=absent")
        print("moved=false")
        return 0
    if len(technical_indexes) != 1:
        raise SystemExit(
            f"expected at most one exact '{TECHNICAL_REFERENCE_HEADING}' section, "
            f"found {len(technical_indexes)}"
        )

    related_ui_indexes = exact_heading_indexes(design_lines, RELATED_UI_HEADING)
    if len(related_ui_indexes) != 1:
        raise SystemExit(
            f"expected exactly one exact '{RELATED_UI_HEADING}' heading in design file, "
            f"found {len(related_ui_indexes)}"
        )
    if exact_heading_indexes(design_lines, TECHNICAL_REFERENCE_HEADING):
        raise SystemExit(
            f"design file already contains exact '{TECHNICAL_REFERENCE_HEADING}'; "
            "refusing to duplicate the section"
        )

    start = technical_indexes[0]
    end = section_end(spec_lines, start)
    section_lines = spec_lines[start:end]
    new_spec_text = "".join(spec_lines[:start] + spec_lines[end:])

    insert_at = related_ui_indexes[0]
    inserted_lines = list(section_lines)
    if inserted_lines and inserted_lines[-1].strip():
        inserted_lines.append(newline_for(design_text))
    new_design_text = "".join(
        design_lines[:insert_at] + inserted_lines + design_lines[insert_at:]
    )

    spec_temp = write_temp(input_file, new_spec_text)
    design_temp = write_temp(design_path, new_design_text)
    try:
        os.replace(spec_temp, input_file)
        try:
            os.replace(design_temp, design_path)
        except Exception:
            # Restore the SPEC content if the second replacement fails.
            restore_temp = write_temp(input_file, spec_text)
            os.replace(restore_temp, input_file)
            raise
    finally:
        spec_temp.unlink(missing_ok=True)
        design_temp.unlink(missing_ok=True)

    print("technical_reference=present")
    print("moved=true")
    print(f"input_file={input_file}")
    print(f"design_path={design_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())