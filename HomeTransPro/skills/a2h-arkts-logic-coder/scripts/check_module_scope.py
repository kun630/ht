import subprocess
import sys
import os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ui_design_md import md_to_json
from check_mvvm import is_excluded


def _parse_code_modules(content):
    """Parse the '## 实现当前UI所生成代码的归属模块' section directly.

    The current format is a single-column table of module *path* strings:

        ## 实现当前UI所生成代码的归属模块

        | 模块路径 |
        |---------|
        | entry/src/main/ets/pages |

    Legacy two-column rows (逻辑模块名字 | 绝对文件路径) are still tolerated:
    the last non-empty cell is taken as the path. Returns a list of path
    strings (empty / 'None' filtered out).
    """
    lines = content.split("\n")
    paths = []
    in_section = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("## "):
            # entering or leaving the target section
            in_section = stripped == "## 实现当前UI所生成代码的归属模块"
            continue
        if not in_section:
            continue
        if not stripped.startswith("|"):
            continue
        inner = stripped[1:]
        if inner.endswith("|"):
            inner = inner[:-1]
        cells = [c.strip() for c in inner.split("|")]
        # skip separator rows (e.g. |---|---|)
        if all(c.replace("-", "").replace(" ", "") == "" for c in cells):
            continue
        # skip header rows (no path-looking cell)
        candidate = next(
            (c for c in reversed(cells) if c and c != "None" and "/" in c),
            "",
        )
        if candidate:
            paths.append(candidate)
    return paths


def parse_module_paths(md_path):
    with open(md_path, "r", encoding="utf-8") as f:
        content = f.read()
    data = md_to_json(content)
    # Allowed scope = code_modules (module paths whose code gets created/modified)
    # PLUS data_entities (already-implemented data entity / Preferences-backing
    # .ets store files this page references). Both are legitimate edit targets.
    #
    # code_modules is now a single-column table of module path strings, parsed
    # directly here (md_to_json's table parser assumes >=2 columns and would
    # otherwise drop these rows). data_entities is still object-shaped.
    paths = list(_parse_code_modules(content))
    for e in data.get("data_entities", []):
        p = e.get("path", "") if isinstance(e, dict) else str(e)
        p = p.strip()
        if p and p != "None":
            paths.append(p)
    if not paths:
        print(f"[WARN] no code_modules / data_entities defined: {md_path}")
    return paths


def normalize_path(p):
    return p.rstrip("/") + "/"


def get_recent_ets_changes(repo_path, since=None, head_only=False):
    cwd = os.getcwd()
    os.chdir(repo_path)

    changed_files = set()

    try:
        if head_only:
            cmds = [
                ["git", "diff", "HEAD", "--name-only"],
                ["git", "diff", "--cached", "--name-only"],
                ["git", "ls-files", "--others", "--exclude-standard"],
            ]
            for cmd in cmds:
                result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
                if result.returncode == 0:
                    for line in result.stdout.strip().splitlines():
                        changed_files.add(line.strip())
        else:
            cmd = ["git", "log", "--name-only", "--pretty=format:", "--diff-filter=AM"]
            if since:
                cmd.append(f"--since={since}")
            result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
            if result.returncode == 0:
                for line in result.stdout.strip().splitlines():
                    f = line.strip()
                    if f:
                        changed_files.add(f)
    finally:
        os.chdir(cwd)

    ets_files = [f for f in changed_files if f.endswith(".ets") and not is_excluded(f)]
    return sorted(ets_files)


def check_scope(ets_files, module_paths):
    normalized_modules = [normalize_path(p) for p in module_paths]

    out_scope = []

    for f in ets_files:
        matched = False
        for mp in normalized_modules:
            if f.startswith(mp) or f == mp.rstrip("/"):
                matched = True
                break
        if not matched:
            out_scope.append(f)

    return out_scope


def main():
    import argparse

    parser = argparse.ArgumentParser(
        description="Check that recent .ets changes fall within the module scope defined in UI_DESIGN.md"
    )
    parser.add_argument("md_path", help="Path to UI_DESIGN.md file")
    parser.add_argument("repo_path", help="Path to the git repository root directory")
    parser.add_argument("--since", default=None, help="Git log --since (e.g. '1 day ago', '2025-01-01')")
    parser.add_argument("--head-only", action="store_true", help="Only check uncommitted changes")

    args = parser.parse_args()

    md_path = os.path.abspath(args.md_path)
    repo_path = os.path.abspath(args.repo_path)

    if not os.path.isfile(md_path):
        print(f"[ERROR] MD file not found: {md_path}")
        sys.exit(1)
    if not os.path.isdir(os.path.join(repo_path, ".git")):
        print(f"[ERROR] Not a git repository: {repo_path}")
        sys.exit(1)

    module_paths = parse_module_paths(md_path)

    ets_files = get_recent_ets_changes(repo_path, since=args.since, head_only=args.head_only)

    if not ets_files:
        sys.exit(0)

    out_scope = check_scope(ets_files, module_paths)

    for f in out_scope:
        print(f)

    sys.exit(1 if out_scope else 0)


if __name__ == "__main__":
    main()