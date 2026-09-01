#!/usr/bin/env python3
"""Check MVVM boundary in a HarmonyOS project: view/components files must not
import from model/ directly. Importing viewmodel/ is fine."""

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath


IMPORT_PATTERNS = [
    re.compile(r"""^import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""", re.MULTILINE),
    re.compile(r"""^import\s+(\w+)\s+from\s*['"]([^'"]+)['"]""", re.MULTILINE),
    re.compile(r"""^import\s+(\w+)\s*,\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""", re.MULTILINE),
    re.compile(r"""^import\s+type\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""", re.MULTILINE),
    re.compile(r"""^export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]""", re.MULTILINE),
]


def classify_module(module_path: str) -> str:
    if module_path.startswith("@kit."):
        return "system_kit"
    if module_path.startswith("@ohos."):
        return "system_ohos"
    if module_path.startswith(".") or module_path.startswith(".."):
        return "local"
    return "third_party"


def extract_imports(content: str) -> list[dict]:
    seen = set()
    results = []

    def add(module: str, style: str, span):
        if span in seen:
            return
        seen.add(span)
        results.append({
            "module": module,
            "style": style,
            "category": classify_module(module),
        })

    for m in IMPORT_PATTERNS[2].finditer(content):
        add(m.group(3), "default_named", (m.start(), m.end()))
    for m in IMPORT_PATTERNS[3].finditer(content):
        add(m.group(2), "type_named", (m.start(), m.end()))
    for m in IMPORT_PATTERNS[0].finditer(content):
        add(m.group(2), "named", (m.start(), m.end()))
    for m in IMPORT_PATTERNS[1].finditer(content):
        add(m.group(2), "default", (m.start(), m.end()))
    for m in IMPORT_PATTERNS[4].finditer(content):
        add(m.group(2), "re_export", (m.start(), m.end()))
    return results


def read_imports(filepath: str) -> list[dict]:
    try:
        with open(filepath, "r", encoding="utf-8") as f:
            return extract_imports(f.read())
    except (UnicodeDecodeError, OSError):
        return []


# Vendored / build / tooling directories that are never first-party source.
# Any .ets whose repo-relative path has one of these as a path segment is
# excluded from MVVM scanning (they are third-party deps or generated output,
# not code this project owns).
EXCLUDED_SEGMENTS = {
    "oh_modules", "node_modules", "build", "hvigor", ".git", ".hvigor",
    ".idea", ".cxx", "oh-package-lock", "dist", ".preview",
}


def is_excluded(rel_path: str) -> bool:
    parts = PurePosixPath(rel_path.replace("\\", "/")).parts
    return any(seg in EXCLUDED_SEGMENTS for seg in parts)


def get_changed_ets(repo_path: str, since: str | None, head_only: bool) -> list[str]:
    """Return repo-relative posix paths of changed .ets files."""
    cwd = os.getcwd()
    os.chdir(repo_path)
    files = set()
    try:
        if head_only:
            cmds = [
                ["git", "diff", "HEAD", "--name-only"],
                ["git", "diff", "--cached", "--name-only"],
                ["git", "ls-files", "--others", "--exclude-standard"],
            ]
        else:
            base = ["git", "log", "--name-only", "--pretty=format:", "--diff-filter=AM"]
            if since:
                base.append(f"--since={since}")
            cmds = [base]
        for cmd in cmds:
            r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
            if r.returncode == 0:
                for line in r.stdout.splitlines():
                    line = line.strip()
                    if line:
                        files.add(line)
    finally:
        os.chdir(cwd)
    return sorted(f for f in files if f.endswith(".ets") and not is_excluded(f))


VIEW_SEGMENTS = {"view", "views", "components", "component", "pages", "page"}


def is_view_file(rel_path: str) -> bool:
    parts = PurePosixPath(rel_path.replace("\\", "/")).parts
    lowered = [p.lower() for p in parts]
    return any(seg in VIEW_SEGMENTS for seg in lowered)


def resolve_local_import(importer_rel: str, module: str) -> str | None:
    """Return repo-relative posix path of the imported file (without extension check)."""
    if not (module.startswith(".") or module.startswith("..")):
        return None
    importer = PurePosixPath(importer_rel.replace("\\", "/"))
    base = importer.parent
    target = base / module
    parts = []
    for seg in target.parts:
        if seg == "." or seg == "":
            continue
        if seg == "..":
            if parts:
                parts.pop()
            continue
        parts.append(seg)
    return "/".join(parts)


def is_model_path(resolved: str) -> bool:
    parts = [p.lower() for p in resolved.split("/")]
    return "model" in parts and "viewmodel" not in parts


def check_file(repo_root: Path, rel_path: str) -> list[dict]:
    abs_path = repo_root / rel_path
    if not abs_path.is_file():
        return []
    violations = []
    for imp in read_imports(str(abs_path)):
        if imp["category"] != "local":
            continue
        resolved = resolve_local_import(rel_path, imp["module"])
        if resolved and is_model_path(resolved):
            violations.append({
                "module": imp["module"],
                "resolved": resolved,
                "style": imp["style"],
            })
    return violations


def main():
    ap = argparse.ArgumentParser(
        description="Check MVVM: view/components files must not import model/ directly."
    )
    ap.add_argument("repo_path", help="Git repository root")
    ap.add_argument("--since", default=None, help="git log --since (e.g. '1 day ago')")
    ap.add_argument("--head-only", action="store_true",
                    help="Only check uncommitted changes (default if --since not given)")
    ap.add_argument("--all", action="store_true",
                    help="Scan all .ets files in repo instead of git-changed set")
    args = ap.parse_args()

    repo_path = os.path.abspath(args.repo_path)
    if not os.path.isdir(os.path.join(repo_path, ".git")):
        print(f"[ERROR] Not a git repository: {repo_path}", file=sys.stderr)
        sys.exit(2)
    repo_root = Path(repo_path)

    if args.all:
        ets_files = sorted(
            rel
            for p in repo_root.rglob("*.ets")
            for rel in (str(p.relative_to(repo_root)).replace("\\", "/"),)
            if not is_excluded(rel)
        )
    else:
        head_only = args.head_only or not args.since
        ets_files = get_changed_ets(repo_path, since=args.since, head_only=head_only)

    if not ets_files:
        print("[OK] no changed .ets files")
        sys.exit(0)

    view_files = [f for f in ets_files if is_view_file(f)]
    total_violations = 0
    for f in view_files:
        viols = check_file(repo_root, f)
        if not viols:
            continue
        print(f)
        for v in viols:
            print(f"  -> {v['module']}  (resolves to {v['resolved']})  [{v['style']}]")
        total_violations += len(viols)

    print()
    print(f"Scanned {len(ets_files)} changed .ets ({len(view_files)} view/component/page).")
    print(f"Violations: {total_violations}")
    sys.exit(1 if total_violations else 0)


if __name__ == "__main__":
    main()
