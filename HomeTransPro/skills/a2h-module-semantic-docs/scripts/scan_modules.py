#!/usr/bin/env python3
"""Deterministic scanner for module-semantic documentation generation."""

from __future__ import annotations

import hashlib
import json
import sys

import json5
from pathlib import Path
from typing import Dict, Iterable, List, Set, Tuple


EXCLUDED_DIR_NAMES: Set[str] = {
    ".git",
    ".repo",
    ".hg",
    ".svn",
    ".claude",
    ".vscode",
    ".gitnexus",
    ".homegraph",
    ".hometrans",
    "out",
    "build",
    "dist",
    "target",
    "coverage",
    "node_modules",
    "third_party",
    "prebuilts",
    ".idea",
    ".vscode",
    ".hvigor",
    ".gradle",
    ".pytest_cache",
    "__pycache__",
    "cmake-build-debug",
    "cmake-build-release",
    "tmp",
    "temp",
    "cache",
    "resources",
    "oh_modules"
}

EXCLUDED_NAME_FRAGMENTS: Tuple[str, ...] = (
    "test",
    "mock",
)

GENERATED_DOCS: Set[str] = {
    "project_design.md",
    "module_design.md",
}

VALID_SOURCE_EXTENSIONS: Set[str] = {
    ".ets",
    ".ts",
    ".js",
    ".c",
    ".cc",
    ".cpp",
    ".cxx",
    ".h",
    ".hh",
    ".hpp",
    ".hxx",
    ".py",
}

EXCLUDED_EXACT_NAMES: Set[str] = {
    "project_design.md",
    "module_design.md",
    "hvigorfile.ts",
    "hvigorfile.js",
    "setup.py",
    "vite.config.ts",
    "vite.config.js",
    "webpack.config.ts",
    "webpack.config.js",
    "rollup.config.ts",
    "rollup.config.js",
    "babel.config.js",
    "jest.config.ts",
    "jest.config.js",
    "eslint.config.ts",
    "eslint.config.js",
    "metro.config.js",
    "karma.conf.ts",
    "karma.conf.js",
}

EXCLUDED_NAME_SUFFIXES: Tuple[str, ...] = (
    ".config.ts",
    ".config.js",
    ".config.cjs",
    ".config.mjs",
    ".conf.ts",
    ".conf.js",
)

BINARY_OR_GENERATED_EXTENSIONS: Set[str] = {
    ".o",
    ".so",
    ".a",
    ".dll",
    ".dylib",
    ".exe",
    ".class",
    ".jar",
    ".zip",
    ".tar",
    ".gz",
    ".7z",
    ".rar",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".mp4",
    ".mov",
    ".avi",
    ".log",
}

BUILD_PROFILE_JSON = "build-profile.json5"

MODULE_UNDERSTANDING_JSON = "module_understanding.json"
PROJECT_DIRECTORY_STRUCTURE_JSON = "project_directory_structure.json"
MODULE_STRUCTURE_JSON = "module_structure.json"
MODULE_UPDATE_PLAN_JSON = "module_update_plan.json"
INCREMENTAL_STATE_JSON = ".module_semantic_docs_state.json"
MODULE_UNDERSTANDING_DIR = "module_understanding"
VALID_SCOPE_MODES: Set[str] = {"project-source", "ask"}
DOC_LAYOUT_SOURCE = "source"
DOC_LAYOUT_HOMETRANS = "hometrans"
VALID_DOC_LAYOUTS: Set[str] = {DOC_LAYOUT_SOURCE, DOC_LAYOUT_HOMETRANS}
HOMETRANS_DEFAULT_DIR_NAME = ".hometrans"
GITIGNORE_RULES: Tuple[str, ...] = ("/project_design.md", "**/module_design.md")


def sort_key(path_or_name: Path | str) -> str:
    return str(path_or_name).lower()


def rel_path(path: Path, base: Path) -> str:
    value = path.relative_to(base).as_posix()
    return "." if value == "." else value


def join_rel(parent: str, child: str) -> str:
    return child if parent == "." else f"{parent}/{child}"


def is_at_or_under(path: Path, base: Path) -> bool:
    try:
        path.resolve().relative_to(base.resolve())
        return True
    except ValueError:
        return False


def module_design_path(module_dir: str) -> str:
    return "module_design.md" if module_dir == "." else f"{module_dir}/module_design.md"


def contains_excluded_fragment(name: str) -> bool:
    lower_name = name.lower()
    return any(fragment in lower_name for fragment in EXCLUDED_NAME_FRAGMENTS)


def should_exclude_dir(path: Path) -> bool:
    return path.name in EXCLUDED_DIR_NAMES or contains_excluded_fragment(path.name)


def is_config_like_name(name: str) -> bool:
    lower_name = name.lower()
    if lower_name in EXCLUDED_EXACT_NAMES:
        return True
    return any(lower_name.endswith(suffix) for suffix in EXCLUDED_NAME_SUFFIXES)


def is_valid_source_file(path: Path) -> bool:
    if not path.is_file():
        return False
    if contains_excluded_fragment(path.name):
        return False
    if is_config_like_name(path.name):
        return False
    suffix = path.suffix.lower()
    if suffix in BINARY_OR_GENERATED_EXTENSIONS:
        return False
    return suffix in VALID_SOURCE_EXTENSIONS


def iter_children(directory: Path) -> Iterable[Path]:
    try:
        return sorted(directory.iterdir(), key=lambda p: p.name.lower())
    except (PermissionError, FileNotFoundError):
        return []


def load_content_scan_dirs_from_build_profile(
    target_dir: Path,
) -> Tuple[List[Path] | None, Dict[str, object], int]:
    """Resolve declared HarmonyOS module scan roots from root build-profile.json5."""
    build_profile_path = target_dir / BUILD_PROFILE_JSON

    if not build_profile_path.is_file():
        return None, {
            "error": "harmony_project_root_not_found",
            "message": (
                "build-profile.json5 was not found directly under target_directory. "
                "The target directory may not be a HarmonyOS project root."
            ),
            "target_directory": str(target_dir),
            "expected_file": str(build_profile_path),
        }, 2

    try:
        with build_profile_path.open("r", encoding="utf-8") as file:
            build_profile = json5.load(file)
    except (OSError, ValueError) as exc:
        return None, {
            "error": "invalid_build_profile",
            "message": "Failed to parse build-profile.json5 with json5.",
            "build_profile_path": str(build_profile_path),
            "details": str(exc),
        }, 2

    if not isinstance(build_profile, dict):
        return None, {
            "error": "invalid_build_profile",
            "message": "build-profile.json5 must contain a top-level object.",
            "build_profile_path": str(build_profile_path),
        }, 2

    modules = build_profile.get("modules")
    if not isinstance(modules, list) or not modules:
        return None, {
            "error": "modules_not_defined",
            "message": "build-profile.json5 must define a non-empty modules array.",
            "build_profile_path": str(build_profile_path),
        }, 2

    content_scan_dirs: List[Path] = []
    content_scan_directories: List[str] = []
    seen_relative_paths: Set[str] = set()

    for index, module in enumerate(modules):
        if not isinstance(module, dict):
            return None, {
                "error": "invalid_module_entry",
                "message": "Each modules[] entry must be an object.",
                "build_profile_path": str(build_profile_path),
                "module_index": index,
            }, 2

        src_path = module.get("srcPath")
        if not isinstance(src_path, str) or not src_path.strip():
            return None, {
                "error": "module_src_path_missing",
                "message": "Each modules[] entry must define a non-empty srcPath string.",
                "build_profile_path": str(build_profile_path),
                "module_index": index,
                "module_name": module.get("name"),
            }, 2

        scan_dir = (target_dir / src_path).resolve()
        try:
            scan_dir.relative_to(target_dir)
        except ValueError:
            return None, {
                "error": "module_src_path_outside_project",
                "message": "modules[].srcPath must resolve inside target_directory.",
                "build_profile_path": str(build_profile_path),
                "module_index": index,
                "module_name": module.get("name"),
                "srcPath": src_path,
                "resolved_path": str(scan_dir),
            }, 2

        if not scan_dir.exists():
            return None, {
                "error": "module_src_path_not_found",
                "message": "A modules[].srcPath directory does not exist.",
                "build_profile_path": str(build_profile_path),
                "module_index": index,
                "module_name": module.get("name"),
                "srcPath": src_path,
                "resolved_path": str(scan_dir),
            }, 2

        if not scan_dir.is_dir():
            return None, {
                "error": "module_src_path_not_directory",
                "message": "A modules[].srcPath path is not a directory.",
                "build_profile_path": str(build_profile_path),
                "module_index": index,
                "module_name": module.get("name"),
                "srcPath": src_path,
                "resolved_path": str(scan_dir),
            }, 2

        relative_scan_dir = rel_path(scan_dir, target_dir)
        if relative_scan_dir in seen_relative_paths:
            continue

        seen_relative_paths.add(relative_scan_dir)
        content_scan_dirs.append(scan_dir)
        content_scan_directories.append(relative_scan_dir)

    resolution = {
        "requires_user_input": False,
        "target_directory": str(target_dir),
        "build_profile_path": str(build_profile_path),
        "content_scan_directories": content_scan_directories,
        "resolution": "build_profile_modules",
    }
    return content_scan_dirs, resolution, 0


def add_ancestor_chain(
    relative_dir: str,
    effective_dir_paths: Set[str],
    child_dirs_by_dir: Dict[str, Set[str]],
) -> None:
    """Add project-root ancestors needed to connect a declared scan root into the tree."""
    effective_dir_paths.add(".")
    if relative_dir == ".":
        return

    parent = "."
    for part in relative_dir.split("/"):
        current = join_rel(parent, part)
        effective_dir_paths.add(current)
        child_dirs_by_dir.setdefault(parent, set()).add(part)
        child_dirs_by_dir.setdefault(current, set())
        parent = current


def walk_effective_dirs(
    scan_dir: Path,
    path_base: Path,
    hometrans_dir: Path,
) -> Tuple[List[Path], List[str]]:
    effective_dirs: List[Path] = []
    excluded_dirs: List[str] = []

    def visit(directory: Path) -> None:
        effective_dirs.append(directory)
        for child in iter_children(directory):
            if child.is_dir():
                if should_exclude_dir(child):
                    excluded_dirs.append(rel_path(child, path_base))
                    continue
                if is_at_or_under(child, hometrans_dir):
                    excluded_dirs.append(rel_path(child, path_base))
                    continue
                visit(child)

    visit(scan_dir)
    return effective_dirs, sorted(excluded_dirs, key=sort_key)


def direct_source_files(directory: Path) -> List[str]:
    return [child.name for child in iter_children(directory) if is_valid_source_file(child)]


def direct_child_dirs(directory: Path, hometrans_dir: Path) -> List[str]:
    return [
        child.name
        for child in iter_children(directory)
        if child.is_dir()
        and not should_exclude_dir(child)
        and not is_at_or_under(child, hometrans_dir)
    ]


def has_descendant_module(directory: str, module_dirs: Set[str]) -> bool:
    if directory == ".":
        return any(module_dir != "." for module_dir in module_dirs)
    prefix = f"{directory}/"
    return any(module_dir != directory and module_dir.startswith(prefix) for module_dir in module_dirs)


def directory_type(directory: str, module_dirs: Set[str], transitive_structural_dirs: Set[str]) -> str:
    if directory in module_dirs:
        return "module"
    if directory in transitive_structural_dirs:
        return "transitive_structural"
    return "structural"


def build_directory_tree_text(target_dir: Path, tree_dirs: Set[str]) -> str:
    root_name = target_dir.name or target_dir.resolve().name
    children: Dict[str, Set[str]] = {item: set() for item in tree_dirs}

    for item in tree_dirs:
        if item == ".":
            continue
        parent = "." if "/" not in item else item.rsplit("/", 1)[0]
        if parent in tree_dirs:
            children.setdefault(parent, set()).add(item)

    lines = [f"{root_name}/"]

    def render(node: str, prefix: str) -> None:
        node_children = sorted(children.get(node, set()), key=sort_key)
        for index, child in enumerate(node_children):
            is_last = index == len(node_children) - 1
            connector = "└── " if is_last else "├── "
            child_name = child.split("/")[-1]
            lines.append(f"{prefix}{connector}{child_name}/")
            render(child, prefix + ("    " if is_last else "│   "))

    render(".", "")
    return "\n".join(lines)


def build_direct_module_structure_text(files: List[str], child_dirs: List[str]) -> str:
    entries = [(name, False) for name in files] + [(name, True) for name in child_dirs]
    entries = sorted(entries, key=lambda item: item[0].lower())
    lines = ["./"]

    for index, (name, is_dir) in enumerate(entries):
        is_last = index == len(entries) - 1
        connector = "└── " if is_last else "├── "
        suffix = "/" if is_dir else ""
        lines.append(f"{connector}{name}{suffix}")

    return "\n".join(lines)


def select_module_structure_dirs(
    module_dir: str,
    child_dirs_by_dir: Dict[str, List[str]],
    module_dirs: Set[str],
) -> Set[str]:
    """Select directory entries that should appear in this module's structure tree.

    The selected tree includes:
    1. all direct child folders;
    2. transitive structural folders under the module;
    3. nested module boundaries;
    4. no files inside nested modules.
    """
    selected_dirs: Set[str] = set()

    def traverse_structural_dir(global_dir: str, inside_dir: str) -> None:
        for child_name in child_dirs_by_dir.get(global_dir, []):
            child_global = join_rel(global_dir, child_name)
            child_inside = f"{inside_dir}/{child_name}"

            if child_global in module_dirs:
                selected_dirs.add(child_inside)
                continue

            if has_descendant_module(child_global, module_dirs):
                selected_dirs.add(child_inside)
                traverse_structural_dir(child_global, child_inside)

    for child_name in child_dirs_by_dir.get(module_dir, []):
        child_global = join_rel(module_dir, child_name)
        child_inside = child_name

        selected_dirs.add(child_inside)

        if child_global in module_dirs:
            continue

        if has_descendant_module(child_global, module_dirs):
            traverse_structural_dir(child_global, child_inside)

    return selected_dirs


def build_module_design_structure_text(files: List[str], selected_dirs: Set[str]) -> str:
    """Build module_design.md structure tree from root files and selected folders."""
    dir_children: Dict[str, Set[str]] = {".": set()}

    for directory in selected_dirs:
        parts = directory.split("/")
        parent = "."
        for index in range(len(parts)):
            current = "/".join(parts[: index + 1])
            dir_children.setdefault(parent, set()).add(current)
            dir_children.setdefault(current, set())
            parent = current

    lines = ["./"]

    def render(node: str, prefix: str) -> None:
        entries: List[Tuple[str, bool, str]] = []

        if node == ".":
            for file_name in files:
                entries.append((file_name, False, file_name))

        for child_dir in dir_children.get(node, set()):
            child_name = child_dir.split("/")[-1]
            entries.append((child_name, True, child_dir))

        entries.sort(key=lambda item: item[0].lower())

        for index, (name, is_dir, path_value) in enumerate(entries):
            is_last = index == len(entries) - 1
            connector = "└── " if is_last else "├── "
            suffix = "/" if is_dir else ""
            lines.append(f"{prefix}{connector}{name}{suffix}")

            if is_dir:
                render(path_value, prefix + ("    " if is_last else "│   "))

    render(".", "")
    return "\n".join(lines)


def detect_existing_docs(doc_base: Path, module_dirs: List[str]) -> List[Dict[str, str]]:
    existing_docs: List[Dict[str, str]] = []

    if (doc_base / "project_design.md").exists():
        existing_docs.append({
            "path": "project_design.md",
            "associated_directory": ".",
            "type": "project_design",
        })

    for module_dir in module_dirs:
        module_path = doc_base if module_dir == "." else doc_base / module_dir
        doc_path = module_path / "module_design.md"
        if doc_path.exists():
            existing_docs.append({
                "path": module_design_path(module_dir),
                "associated_directory": module_dir,
                "type": "module_design",
            })

    return existing_docs


def normalize_semantic_file_path(file_path: str) -> str:
    return file_path[2:] if file_path.startswith("./") else file_path


def hash_json_payload(payload: object) -> str:
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def load_json_if_present(path: Path) -> Dict[str, object]:
    if not path.exists():
        return {}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def semantic_source_file_signature(target_dir: Path, module_dir: str, semantic_file_path: str) -> Dict[str, object]:
    module_base = target_dir if module_dir == "." else target_dir / module_dir
    absolute_path = module_base / normalize_semantic_file_path(semantic_file_path)
    try:
        stat = absolute_path.stat()
        return {
            "path": semantic_file_path,
            "exists": True,
            "mtime_ns": stat.st_mtime_ns,
            "size": stat.st_size,
        }
    except FileNotFoundError:
        return {
            "path": semantic_file_path,
            "exists": False,
            "mtime_ns": None,
            "size": None,
        }


def module_state_entry(target_dir: Path, module_record: Dict[str, object]) -> Dict[str, object]:
    module_dir = str(module_record["path"])
    semantic_source_files = [str(item) for item in module_record.get("semantic_source_files", [])]
    file_signatures = {
        file_path: semantic_source_file_signature(target_dir, module_dir, file_path)
        for file_path in semantic_source_files
    }
    structure_hash = hash_json_payload(module_record.get("module_structure_tree", ""))
    fingerprint_payload = {
        "module_structure_tree_hash": structure_hash,
        "semantic_source_files": file_signatures,
    }
    return {
        "path": module_dir,
        "module_design_path": str(module_record["module_design_path"]),
        "module_structure_tree_hash": structure_hash,
        "semantic_source_files": file_signatures,
        "module_fingerprint": hash_json_payload(fingerprint_payload),
    }


def module_design_exists(doc_base: Path, module_design_path_value: str) -> bool:
    return (doc_base / module_design_path_value).exists()


def build_module_update_plan(
    target_dir: Path,
    module_records: List[Dict[str, object]],
    scope_mode: str,
    doc_layout: str,
    doc_base: Path,
    hometrans_dir: Path,
) -> Dict[str, object]:
    state_path = hometrans_dir / MODULE_UNDERSTANDING_DIR / INCREMENTAL_STATE_JSON
    previous_state = load_json_if_present(state_path)
    previous_modules = previous_state.get("modules", {}) if previous_state else {}
    if not isinstance(previous_modules, dict):
        previous_modules = {}

    state_exists = bool(previous_state)
    modules_to_update: List[Dict[str, object]] = []
    skipped_modules: List[Dict[str, object]] = []
    next_modules: Dict[str, object] = {}

    for module_record in module_records:
        current_entry = module_state_entry(target_dir, module_record)
        module_dir = str(current_entry["path"])
        module_design_path_value = str(current_entry["module_design_path"])
        previous_entry = previous_modules.get(module_dir)
        reasons: List[str] = []

        if not state_exists:
            reasons.append("state_missing")
        if not module_design_exists(doc_base, module_design_path_value):
            reasons.append("module_design_missing")
        if previous_entry is None:
            reasons.append("module_not_in_previous_state")
        elif not isinstance(previous_entry, dict):
            reasons.append("previous_state_invalid")
        elif previous_entry.get("module_fingerprint") != current_entry["module_fingerprint"]:
            reasons.append("module_input_changed")

        next_modules[module_dir] = current_entry

        plan_item = {
            "path": module_dir,
            "module_design_path": module_design_path_value,
            "reasons": reasons,
        }
        if reasons:
            modules_to_update.append(plan_item)
        else:
            skipped_modules.append(plan_item)

    stale_modules = sorted(
        [path for path in previous_modules.keys() if path not in next_modules],
        key=sort_key,
    )

    next_state = {
        "schema_version": 1,
        "target_directory": str(target_dir),
        "hometrans_directory": str(hometrans_dir),
        "doc_layout": doc_layout,
        "scope_mode": scope_mode,
        "modules": next_modules,
    }

    return {
        "schema_version": 1,
        "target_directory": str(target_dir),
        "hometrans_directory": str(hometrans_dir),
        "doc_layout": doc_layout,
        "scope_mode": scope_mode,
        "state_path": INCREMENTAL_STATE_JSON,
        "state_exists": state_exists,
        "requires_scope_confirmation": scope_mode == "ask",
        "normal_run_scope": "project-source",
        "module_update_policy": "changed-or-missing",
        "modules_to_update": modules_to_update,
        "skipped_modules": skipped_modules,
        "stale_modules": stale_modules,
        "next_state": next_state,
        "counts": {
            "modules_total": len(module_records),
            "modules_to_update": len(modules_to_update),
            "skipped_modules": len(skipped_modules),
            "stale_modules": len(stale_modules),
        },
    }


def parse_args(argv: List[str]) -> Tuple[Path | None, str | None, str | None, Path | None, int]:
    if len(argv) < 2:
        print(json.dumps({"error": "target_directory is required"}, ensure_ascii=False, indent=2))
        return None, None, None, None, 2

    target_dir = Path(argv[1]).expanduser().resolve()
    scope_mode = "project-source"
    doc_layout = DOC_LAYOUT_SOURCE
    hometrans_dir: Path | None = None
    index = 2

    while index < len(argv):
        arg = argv[index]
        if arg == "--scope":
            if index + 1 >= len(argv):
                print(json.dumps({"error": "--scope requires a value"}, ensure_ascii=False, indent=2))
                return None, None, None, None, 2
            scope_mode = argv[index + 1]
            index += 2
            continue
        if arg.startswith("--scope="):
            scope_mode = arg.split("=", 1)[1]
            index += 1
            continue
        if arg == "--hometrans-dir":
            if index + 1 >= len(argv):
                print(json.dumps({"error": "--hometrans-dir requires a value"}, ensure_ascii=False, indent=2))
                return None, None, None, None, 2
            hometrans_dir = Path(argv[index + 1]).expanduser()
            index += 2
            continue
        if arg.startswith("--hometrans-dir="):
            hometrans_dir = Path(arg.split("=", 1)[1]).expanduser()
            index += 1
            continue
        if arg == "--doc-layout":
            if index + 1 >= len(argv):
                print(json.dumps({"error": "--doc-layout requires a value"}, ensure_ascii=False, indent=2))
                return None, None, None, None, 2
            doc_layout = argv[index + 1]
            index += 2
            continue
        if arg.startswith("--doc-layout="):
            doc_layout = arg.split("=", 1)[1]
            index += 1
            continue
        print(json.dumps({"error": "unsupported argument", "argument": arg}, ensure_ascii=False, indent=2))
        return None, None, None, None, 2

    if scope_mode not in VALID_SCOPE_MODES:
        print(json.dumps({
            "error": "invalid scope mode",
            "scope_mode": scope_mode,
            "valid_values": sorted(VALID_SCOPE_MODES),
        }, ensure_ascii=False, indent=2))
        return None, None, None, None, 2

    if doc_layout not in VALID_DOC_LAYOUTS:
        print(json.dumps({
            "error": "invalid doc layout",
            "doc_layout": doc_layout,
            "valid_values": sorted(VALID_DOC_LAYOUTS),
        }, ensure_ascii=False, indent=2))
        return None, None, None, None, 2

    if hometrans_dir is None:
        hometrans_dir = target_dir / HOMETRANS_DEFAULT_DIR_NAME
    if not hometrans_dir.is_absolute():
        hometrans_dir = target_dir / hometrans_dir
    hometrans_dir = hometrans_dir.resolve()

    return target_dir, scope_mode, doc_layout, hometrans_dir, 0


def write_json(path: Path, payload: Dict[str, object]) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def ensure_gitignore_doc_rules(target_dir: Path) -> Dict[str, object]:
    gitignore_path = target_dir / ".gitignore"
    existing_lines: List[str] = []
    if gitignore_path.exists():
        existing_lines = gitignore_path.read_text(encoding="utf-8").splitlines()

    existing_stripped = {line.strip() for line in existing_lines}
    missing_rules = [rule for rule in GITIGNORE_RULES if rule not in existing_stripped]

    if missing_rules:
        lines = list(existing_lines)
        if lines and lines[-1].strip() != "":
            lines.append("")
        lines.extend(missing_rules)
        gitignore_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    return {
        "gitignore_path": str(gitignore_path),
        "gitignore_rules": list(GITIGNORE_RULES),
        "gitignore_updated": bool(missing_rules),
    }


def main() -> int:
    target_dir, scope_mode, doc_layout, hometrans_dir, parse_status = parse_args(sys.argv)
    if parse_status != 0:
        return parse_status
    assert target_dir is not None
    assert scope_mode is not None
    assert doc_layout is not None
    assert hometrans_dir is not None

    if not target_dir.exists():
        print(json.dumps({
            "error": "target_directory does not exist",
            "target_directory": str(target_dir),
        }, ensure_ascii=False, indent=2))
        return 2

    if not target_dir.is_dir():
        print(json.dumps({
            "error": "target_directory is not a directory",
            "target_directory": str(target_dir),
        }, ensure_ascii=False, indent=2))
        return 2

    understanding_dir = hometrans_dir / MODULE_UNDERSTANDING_DIR
    doc_base = target_dir if doc_layout == DOC_LAYOUT_SOURCE else hometrans_dir

    content_scan_dirs, content_scan_resolution, resolution_status = (
        load_content_scan_dirs_from_build_profile(target_dir)
    )
    if resolution_status != 0:
        print(json.dumps(content_scan_resolution, ensure_ascii=False, indent=2))
        return resolution_status
    assert content_scan_dirs is not None

    effective_dir_path_set: Set[str] = set()
    excluded_dir_set: Set[str] = set()
    source_files_by_dir: Dict[str, List[str]] = {}
    child_dir_sets_by_dir: Dict[str, Set[str]] = {}

    for content_scan_dir in content_scan_dirs:
        scan_root_relative = rel_path(content_scan_dir, target_dir)
        add_ancestor_chain(
            scan_root_relative,
            effective_dir_path_set,
            child_dir_sets_by_dir,
        )

        effective_dirs, excluded_dirs = walk_effective_dirs(content_scan_dir, target_dir, hometrans_dir)
        excluded_dir_set.update(excluded_dirs)

        for directory in effective_dirs:
            relative = rel_path(directory, target_dir)
            files = direct_source_files(directory)
            children = direct_child_dirs(directory, hometrans_dir)

            effective_dir_path_set.add(relative)
            child_dir_sets_by_dir.setdefault(relative, set()).update(children)

            if files:
                source_files_by_dir[relative] = files

    all_effective_dir_paths = sorted(effective_dir_path_set, key=sort_key)
    direct_module_dirs = sorted(source_files_by_dir.keys(), key=sort_key)
    direct_module_dir_set = set(direct_module_dirs)

    structural_dirs = sorted(
        [
            directory
            for directory in all_effective_dir_paths
            if directory not in direct_module_dir_set
        ],
        key=sort_key,
    )

    child_dirs_by_dir: Dict[str, List[str]] = {
        directory: sorted(children, key=sort_key)
        for directory, children in child_dir_sets_by_dir.items()
    }
    for directory in all_effective_dir_paths:
        child_dirs_by_dir.setdefault(directory, [])

    transitive_structural_dirs = sorted(
        [
            directory
            for directory in structural_dirs
            if has_descendant_module(directory, direct_module_dir_set)
        ],
        key=sort_key,
    )
    transitive_structural_dir_set = set(transitive_structural_dirs)

    plain_structural_dirs = sorted(
        [
            directory
            for directory in structural_dirs
            if directory not in transitive_structural_dir_set
        ],
        key=sort_key,
    )

    module_doc_dirs = sorted(
        (direct_module_dir_set | transitive_structural_dir_set) - {"."},
        key=sort_key,
    )
    module_doc_dir_set = set(module_doc_dirs)

    # project_design.md includes every non-excluded directory in the declared
    # build-profile module scan ranges plus the ancestor paths needed to connect
    # those ranges to the project root.
    project_tree_dirs: Set[str] = set(all_effective_dir_paths)
    if not project_tree_dirs:
        project_tree_dirs.add(".")

    project_structure_tree = build_directory_tree_text(target_dir, project_tree_dirs)

    module_understanding_records: List[Dict[str, object]] = []
    module_structure_records: List[Dict[str, object]] = []

    for module_dir in module_doc_dirs:
        files = source_files_by_dir.get(module_dir, [])
        children = child_dirs_by_dir.get(module_dir, [])

        # Direct-source directories remain the nested module boundaries used to
        # render structure trees. Transitive structural documentation targets do
        # not prematurely truncate their parents' recursive structure context.
        selected_dirs = select_module_structure_dirs(
            module_dir=module_dir,
            child_dirs_by_dir=child_dirs_by_dir,
            module_dirs=direct_module_dir_set,
        )

        module_design_structure_tree = build_module_design_structure_text(files, selected_dirs)

        module_understanding_records.append({
            "path": module_dir,
            "direct_source_files": files,
            "direct_child_dirs": children,
            "direct_module_structure_tree": build_direct_module_structure_text(files, children),
            "module_design_structure_tree": module_design_structure_tree,
            "module_design_path": module_design_path(module_dir),
        })

        module_structure_records.append({
            "path": module_dir,
            "module_design_path": module_design_path(module_dir),
            "module_structure_tree": module_design_structure_tree,
            "semantic_source_files": [f"./{file_name}" for file_name in files],
        })

    directory_semantic_targets: List[Dict[str, str]] = []
    for directory in all_effective_dir_paths:
        item: Dict[str, str] = {
            "path": directory,
            "type": directory_type(
                directory,
                direct_module_dir_set,
                transitive_structural_dir_set,
            ),
        }
        if directory in module_doc_dir_set:
            item["module_design_path"] = module_design_path(directory)
        directory_semantic_targets.append(item)

    existing_generated_docs = detect_existing_docs(doc_base, module_doc_dirs)

    gitignore_result = (
        ensure_gitignore_doc_rules(target_dir)
        if doc_layout == DOC_LAYOUT_SOURCE
        else {
            "gitignore_path": None,
            "gitignore_rules": [],
            "gitignore_updated": False,
        }
    )

    project_directory_structure = {
        "schema_version": 1,
        "project_design_path": "project_design.md",
        "doc_layout": doc_layout,
        "hometrans_directory": str(hometrans_dir),
        "project_structure_tree": project_structure_tree,
        "directory_semantic_targets": directory_semantic_targets,
        "existing_generated_docs": existing_generated_docs,
        "content_scan_resolution": content_scan_resolution,
        "scope_mode": scope_mode,
        "module_update_plan_path": MODULE_UPDATE_PLAN_JSON,
    }

    module_structure = {
        "schema_version": 1,
        "doc_layout": doc_layout,
        "hometrans_directory": str(hometrans_dir),
        "modules": module_structure_records,
        "content_scan_resolution": content_scan_resolution,
        "scope_mode": scope_mode,
        "module_update_plan_path": MODULE_UPDATE_PLAN_JSON,
    }

    module_update_plan = build_module_update_plan(
        target_dir=target_dir,
        module_records=module_structure_records,
        scope_mode=scope_mode,
        doc_layout=doc_layout,
        doc_base=doc_base,
        hometrans_dir=hometrans_dir,
    )

    inventory = {
        "target_directory": str(target_dir),
        "target_directory_name": target_dir.name,
        "hometrans_directory": str(hometrans_dir),
        "module_understanding_directory": str(understanding_dir),
        "doc_layout": doc_layout,
        "content_scan_directories": content_scan_resolution["content_scan_directories"],
        "content_scan_resolution": content_scan_resolution,
        "scope_mode": scope_mode,
        "project_design_path": "project_design.md",
        "module_update_plan_path": MODULE_UPDATE_PLAN_JSON,
        "incremental_state_path": str(understanding_dir / INCREMENTAL_STATE_JSON),
        "project_structure_tree": project_structure_tree,
        "module_dirs": module_understanding_records,
        "structural_dirs": structural_dirs,
        "transitive_structural_dirs": transitive_structural_dirs,
        "plain_structural_dirs": plain_structural_dirs,
        "excluded_dirs": sorted(excluded_dir_set, key=sort_key),
        "existing_generated_docs": existing_generated_docs,
        "gitignore": gitignore_result,
        "scanner_outputs": {
            "module_understanding": str(understanding_dir / MODULE_UNDERSTANDING_JSON),
            "project_directory_structure": str(understanding_dir / PROJECT_DIRECTORY_STRUCTURE_JSON),
            "module_structure": str(understanding_dir / MODULE_STRUCTURE_JSON),
            "module_update_plan": str(understanding_dir / MODULE_UPDATE_PLAN_JSON),
            "incremental_state": str(understanding_dir / INCREMENTAL_STATE_JSON),
        },
        "counts": {
            "effective_dirs": len(all_effective_dir_paths),
            "module_dirs": len(module_doc_dirs),
            "direct_source_module_dirs": len(direct_module_dirs),
            "structural_dirs": len(structural_dirs),
            "transitive_structural_dirs": len(transitive_structural_dirs),
            "plain_structural_dirs": len(plain_structural_dirs),
            "excluded_dirs": len(excluded_dir_set),
        },
    }

    understanding_dir.mkdir(parents=True, exist_ok=True)
    write_json(understanding_dir / MODULE_UNDERSTANDING_JSON, inventory)
    write_json(understanding_dir / PROJECT_DIRECTORY_STRUCTURE_JSON, project_directory_structure)
    write_json(understanding_dir / MODULE_STRUCTURE_JSON, module_structure)
    write_json(understanding_dir / MODULE_UPDATE_PLAN_JSON, module_update_plan)

    print(json.dumps(inventory, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
