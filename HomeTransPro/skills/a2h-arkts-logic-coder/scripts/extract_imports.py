#!/usr/bin/env python3
"""Extract import module information from .ets files in a HarmonyOS project."""

import os
import re
import sys
import json
from pathlib import Path

IMPORT_PATTERNS = [
    # Pattern A: import { X, Y } from 'module'  (named imports, possibly multiline)
    re.compile(
        r"""^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""",
        re.MULTILINE,
    ),
    # Pattern B: import X from 'module'  (default import)
    re.compile(
        r"""^import\s+(\w+)\s+from\s*['"]([^'"]+)['"]""",
        re.MULTILINE,
    ),
    # Pattern C: import X, { Y, Z } from 'module'  (combined default + named)
    re.compile(
        r"""^import\s+(\w+)\s*,\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""",
        re.MULTILINE,
    ),
    # Pattern E: import type { X } from 'module'  (type-only import)
    re.compile(
        r"""^import\s+type\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""",
        re.MULTILINE,
    ),
    # Pattern G: export { X } from 'module'  (re-export)
    re.compile(
        r"""^export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""",
        re.MULTILINE,
    ),
    # Pattern I: import { X } from '@ohos.xxx'  (already covered by A, but also handles sub-path)
    # Pattern F: alias handling is done in post-processing of named symbols
]


def classify_module(module_path: str) -> str:
    if module_path.startswith("@kit."):
        return "system_kit"
    if module_path.startswith("@ohos."):
        return "system_ohos"
    if module_path.startswith(".") or module_path.startswith(".."):
        return "local"
    return "third_party"


def parse_named_symbols(symbol_str: str) -> list[dict]:
    symbols = []
    for raw in symbol_str.split(","):
        raw = raw.strip()
        if not raw:
            continue
        as_match = re.match(r"(\w+)\s+as\s+(\w+)", raw)
        if as_match:
            symbols.append({"name": as_match.group(1), "alias": as_match.group(2)})
        else:
            symbols.append({"name": raw, "alias": None})
    return symbols


def extract_imports_from_file(filepath: str) -> list[dict]:
    try:
        with open(filepath, "r", encoding="utf-8") as f:
            content = f.read()
    except (UnicodeDecodeError, OSError):
        return []

    results = []
    seen_from = set()

    # Pattern C: combined default + named  (must match before A and B)
    for m in IMPORT_PATTERNS[2].finditer(content):
        default_name = m.group(1)
        named_str = m.group(2)
        module = m.group(3)
        seen_from.add((m.start(), m.end(), module))
        results.append({
            "style": "default_named",
            "module": module,
            "category": classify_module(module),
            "default_import": default_name,
            "named_imports": parse_named_symbols(named_str),
        })

    # Pattern E: type-only import
    for m in IMPORT_PATTERNS[3].finditer(content):
        module = m.group(2)
        key = (m.start(), m.end(), module)
        if key in seen_from:
            continue
        seen_from.add(key)
        results.append({
            "style": "type_named",
            "module": module,
            "category": classify_module(module),
            "named_imports": parse_named_symbols(m.group(1)),
        })

    # Pattern A: named imports
    for m in IMPORT_PATTERNS[0].finditer(content):
        module = m.group(2)
        key = (m.start(), m.end(), module)
        if key in seen_from:
            continue
        seen_from.add(key)
        results.append({
            "style": "named",
            "module": module,
            "category": classify_module(module),
            "named_imports": parse_named_symbols(m.group(1)),
        })

    # Pattern B: default import
    for m in IMPORT_PATTERNS[1].finditer(content):
        module = m.group(2)
        key = (m.start(), m.end(), module)
        if key in seen_from:
            continue
        seen_from.add(key)
        results.append({
            "style": "default",
            "module": module,
            "category": classify_module(module),
            "default_import": m.group(1),
        })

    # Pattern G: re-export
    for m in IMPORT_PATTERNS[4].finditer(content):
        module = m.group(2)
        key = (m.start(), m.end(), module)
        if key in seen_from:
            continue
        seen_from.add(key)
        results.append({
            "style": "re_export",
            "module": module,
            "category": classify_module(module),
            "named_imports": parse_named_symbols(m.group(1)),
        })

    return results


def scan_project(root_dir: str) -> dict:
    ets_root = Path(root_dir)
    file_imports = {}

    if ets_root.is_file():
        imports = extract_imports_from_file(str(ets_root))
        if imports:
            file_imports[ets_root.name] = imports
        return {
            "project_root": str(ets_root.parent),
            "total_files_with_imports": len(file_imports),
            "files": file_imports,
        }

    for ets_path in ets_root.rglob("*.ets"):
        rel_path = str(ets_path.relative_to(ets_root))
        imports = extract_imports_from_file(str(ets_path))
        if imports:
            file_imports[rel_path] = imports

    return {
        "project_root": str(ets_root),
        "total_files_with_imports": len(file_imports),
        "files": file_imports,
    }


def print_summary(result: dict):
    category_counts = {"local": 0, "system_kit": 0, "system_ohos": 0, "third_party": 0}
    style_counts = {}
    module_usage = {}

    for rel_path, imports in result["files"].items():
        for imp in imports:
            cat = imp["category"]
            style = imp["style"]
            category_counts[cat] = category_counts.get(cat, 0) + 1
            style_counts[style] = style_counts.get(style, 0) + 1
            mod = imp["module"]
            module_usage.setdefault(mod, {"count": 0, "category": cat, "files": []})
            module_usage[mod]["count"] += 1
            module_usage[mod]["files"].append(rel_path)

    print(f"Project: {result['project_root']}")
    print(f"Files with imports: {result['total_files_with_imports']}")
    print()
    print("=== Import category counts ===")
    for cat, count in sorted(category_counts.items(), key=lambda x: -x[1]):
        print(f"  {cat}: {count}")
    print()
    print("=== Import style counts ===")
    for style, count in sorted(style_counts.items(), key=lambda x: -x[1]):
        print(f"  {style}: {count}")
    print()
    print("=== Top 30 most-used modules ===")
    top_modules = sorted(module_usage.items(), key=lambda x: -x[1]["count"])[:30]
    for mod, info in top_modules:
        print(f"  {mod} ({info['category']}) — used {info['count']}x in {len(info['files'])} files")


def main():
    if len(sys.argv) < 2:
        print("Usage: python extract_imports.py <project_root_dir> [--json] [--summary]")
        print("  --json      Output full result as JSON")
        print("  --summary   Print summary statistics only")
        sys.exit(1)

    root_dir = sys.argv[1]
    do_json = "--json" in sys.argv
    do_summary = "--summary" in sys.argv

    result = scan_project(root_dir)

    if do_json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    elif do_summary:
        print_summary(result)
    else:
        print_summary(result)
        print()
        print("Use --json for full per-file output, --summary for stats only.")


if __name__ == "__main__":
    main()