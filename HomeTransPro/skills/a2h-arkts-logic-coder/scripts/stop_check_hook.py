#!/usr/bin/env python3
"""Stop-event hook for the a2h-arkts-logic-coder skill.

Runs the MVVM boundary check (check_mvvm.py) and the module-scope check
(check_module_scope.py) against the *uncommitted* changes in the HarmonyOS
project whenever Claude tries to finish a turn. If either check finds a
violation, the hook emits a `{"decision":"block", ...}` JSON object on stdout,
which forces Claude to keep working and fix the reported errors before it is
allowed to stop.

This is the SPEC_DESIGN variant of a2h-batch-ui-align's stop_check_hook.py:
the module-scope allow-list is read from the SPEC_name_design.md section

    ## 当前SPEC生成的代码所从属的模块路径

instead of UI_DESIGN.md / MODULE_DESIGN.md. The MVVM check is identical
(check_mvvm.py is design-format-agnostic).

An MVVM violation is a hard block. An out-of-scope changed .ets is NOT a hard
block: out-of-scope files are permitted for functional completeness, so such a
file blocks the stop ONLY if it has not been recorded (with a reason) in a
per-spec <SPEC-stem>_out_of_scope.md file. Pass --output-dir to point at where
those record files live (defaults to scanning the project).

Wiring (in the HarmonyOS project's .claude/settings.json, or passed by the
skill runner). Point --spec-design-file at the SPEC_name_design.md that governs
this run (repeatable), or --spec-design-dir at a directory of SPEC_DESIGN files;
point --output-dir at the artifact directory holding *_out_of_scope.md:

    {
      "hooks": {
        "Stop": [
          {
            "hooks": [
              {
                "type": "command",
                "command": "python /abs/path/to/skills/a2h-arkts-logic-coder/scripts/stop_check_hook.py --harmony-project-dir /abs/HMOS --spec-design-file /abs/SPEC_name_design.md --output-dir /abs/HMOS/.hometrans_output/design-coder",
                "timeout": 120000
              }
            ]
          }
        ]
      }
    }

stdin (provided by Claude Code) is JSON with at least:
    { "cwd": "...", "stop_hook_active": false, "session_id": "...", ... }

Behaviour:
  * stop_hook_active == true  -> exit 0 immediately (loop guard: never block
    twice in a row).
  * no violations             -> exit 0 (Claude is allowed to stop).
  * violations                -> print block JSON on stdout, exit 0. The
    `reason` lists every offending file so Claude knows what to fix.

All diagnostics go to stderr; stdout carries ONLY the decision JSON. On any
internal error the hook fails open (exit 0) — a broken hook must never trap
the user in a session.
"""

import argparse
import json
import os
import re
import sys
from pathlib import Path

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

# Reuse the existing, tested check logic instead of re-implementing it.
import check_mvvm  # noqa: E402
import check_module_scope  # noqa: E402


def _log(msg: str) -> None:
    print(msg, file=sys.stderr)


def _read_hook_input() -> dict:
    raw = sys.stdin.read() if not sys.stdin.isatty() else ""
    if not raw.strip():
        return {}
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return {}


def _resolve_harmony_dir(cli_dir, hook_input: dict):
    candidate = cli_dir or hook_input.get("cwd")
    if not candidate:
        return None
    candidate = os.path.abspath(candidate)
    if not os.path.isdir(os.path.join(candidate, ".git")):
        _log(f"[stop-hook] not a git repo, skipping checks: {candidate}")
        return None
    return candidate


# ---------------------------------------------------------------------------
# SPEC_DESIGN scope parsing:  ## 当前SPEC生成的代码所从属的模块路径
# ---------------------------------------------------------------------------
_SCOPE_HEADING = "## 当前SPEC生成的代码所从属的模块路径"


def _parse_spec_design_module_paths(content: str):
    """Return the module-path strings under the SPEC_DESIGN scope heading.

    The section is a table whose last path-looking cell is the module path:

        ## 当前SPEC生成的代码所从属的模块路径

        | 模块路径 |
        |---|
        | <path_display_root>/entry/src/main/ets/model |

    Two-column variants (模块名称 | 文件路径) are tolerated — the last cell
    containing a '/' is taken. Empty / 'None' cells are skipped.
    """
    paths = []
    in_section = False
    for line in content.split("\n"):
        stripped = line.strip()
        if stripped.startswith("## "):
            in_section = stripped == _SCOPE_HEADING
            continue
        if not in_section or not stripped.startswith("|"):
            continue
        inner = stripped[1:]
        if inner.endswith("|"):
            inner = inner[:-1]
        cells = [c.strip() for c in inner.split("|")]
        if all(c.replace("-", "").replace(" ", "") == "" for c in cells):
            continue  # separator row
        candidate = next(
            (c for c in reversed(cells) if c and c != "None" and "/" in c), ""
        )
        if candidate:
            paths.append(candidate)
    return paths


def _scope_variants(module_path: str):
    """Yield repo-relative candidates for a SPEC_DESIGN module path.

    SPEC_DESIGN paths carry a <path_display_root>/ prefix (the project dir
    name) that git repo-relative paths do NOT have. So for every path we also
    emit an 'entry/...'-anchored variant (from the first 'entry'/'AppScope'
    segment) and a first-segment-stripped variant, so check_scope matches
    regardless of whether the display root is present.
    """
    p = module_path.strip().strip("/")
    if not p:
        return
    seen = set()

    def emit(x):
        x = x.strip("/")
        if x and x not in seen:
            seen.add(x)
            yield_list.append(x)

    yield_list = []
    emit(p)
    segs = p.split("/")
    # Anchor at a well-known HarmonyOS source root segment if present.
    for anchor in ("entry", "AppScope", "features", "commons", "products", "library"):
        if anchor in segs:
            idx = segs.index(anchor)
            emit("/".join(segs[idx:]))
            break
    else:
        # No known anchor: also try dropping the leading display-root segment.
        if len(segs) > 1:
            emit("/".join(segs[1:]))
    return yield_list


def _collect_allowed_paths(spec_design_files):
    """Union of module paths across every SPEC_DESIGN file, as repo-relative
    scope prefixes. Returns (allowed_paths, doc_count)."""
    allowed = set()
    doc_count = 0
    for md_path in spec_design_files:
        try:
            content = Path(md_path).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        doc_count += 1
        for raw in _parse_spec_design_module_paths(content):
            for variant in (_scope_variants(raw) or []):
                allowed.add(variant)
    return sorted(allowed), doc_count


def _discover_spec_design_files(cli_files, cli_dirs, harmony_dir):
    """Resolve the set of SPEC_DESIGN files to enforce scope against.

    Priority: explicit --spec-design-file(s) > --spec-design-dir globs >
    scan the harmony project for *_design.md containing the scope heading.
    """
    files = []
    for f in cli_files or []:
        if os.path.isfile(f):
            files.append(os.path.abspath(f))
    for d in cli_dirs or []:
        if os.path.isdir(d):
            for p in Path(d).rglob("*_design.md"):
                files.append(str(p))
    if files:
        return sorted(set(files))
    # Fallback: scan the project for design docs that carry the scope heading.
    for p in Path(harmony_dir).rglob("*_design.md"):
        try:
            if _SCOPE_HEADING in p.read_text(encoding="utf-8"):
                files.append(str(p))
        except (OSError, UnicodeDecodeError):
            continue
    return sorted(set(files))


# ---------------------------------------------------------------------------
# MVVM boundary check (view/page/component files must not import model/ directly)
# ---------------------------------------------------------------------------
def run_mvvm_check(harmony_dir: str):
    repo_root = Path(harmony_dir)
    ets_files = check_mvvm.get_changed_ets(harmony_dir, since=None, head_only=True)
    view_files = [f for f in ets_files if check_mvvm.is_view_file(f)]
    lines = []
    for f in view_files:
        for v in check_mvvm.check_file(repo_root, f):
            lines.append(
                f"{f}: imports model layer directly -> {v['module']} "
                f"(resolves to {v['resolved']})"
            )
    return lines


# ---------------------------------------------------------------------------
# Module-scope check (changed .ets outside the SPEC_DESIGN module paths are
# ALLOWED for functional completeness, but must be recorded — with a reason —
# in a per-spec out-of-scope file. Only *unrecorded* out-of-scope files block.)
# ---------------------------------------------------------------------------
def _collect_recorded_out_of_scope(harmony_dir: str, output_dirs):
    """Return the set of file paths already recorded in any *_out_of_scope.md.

    A path is considered recorded if its repo-relative form, or its basename,
    or its display-root-prefixed form appears verbatim in a recorded file. We
    match loosely (substring on a normalized path) so the <path_display_root>/
    prefix used in the doc still matches git's repo-relative report.
    """
    recorded_text = []
    search_roots = list(output_dirs or [])
    search_roots.append(harmony_dir)
    seen_files = set()
    for root in search_roots:
        if not root or not os.path.isdir(root):
            continue
        for p in Path(root).rglob("*_out_of_scope.md"):
            sp = str(p)
            if sp in seen_files:
                continue
            seen_files.add(sp)
            try:
                recorded_text.append(p.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError):
                continue
    return "\n".join(recorded_text)


def _is_recorded(rel_path: str, recorded_blob: str) -> bool:
    """Decide whether a changed out-of-scope file has been recorded.

    Two acceptable forms of "recorded":

      1. The full repo-relative path appears verbatim in the record blob
         (e.g. ``entry/src/main/ets/pages/Foo.ets``).
      2. The last two path segments (``parent/basename``) appear together in
         the record blob. This still pins the directory, so a recorded
         ``pages/Index.ets`` does NOT falsely discharge an out-of-scope
         ``components/Index.ets`` (different parent dir). It also survives the
         ``<path_display_root>/`` prefix mismatch between the design doc and
         the git repo-relative path, because the last two segments are the
         same in both forms.

    A bare basename match (e.g. just ``Index.ets`` on some line) is NOT
    accepted, because same-named files in different directories are common in
    ArkUI projects and would cause false negatives.
    """
    if not recorded_blob:
        return False
    norm = rel_path.replace("\\", "/").strip("/")
    if norm and norm in recorded_blob:
        return True
    if not norm:
        return False
    segs = norm.split("/")
    if len(segs) < 2:
        return False
    tail = "/".join(segs[-2:])
    return tail in recorded_blob


def run_module_scope_check(harmony_dir: str, spec_design_files, output_dirs):
    allowed_paths, doc_count = _collect_allowed_paths(spec_design_files)
    if doc_count == 0 or not allowed_paths:
        _log("[stop-hook] no SPEC_DESIGN module-path scopes found, "
             "skipping module-scope check")
        return []
    ets_files = check_module_scope.get_recent_ets_changes(
        harmony_dir, since=None, head_only=True
    )
    out_scope = check_module_scope.check_scope(ets_files, allowed_paths)
    if not out_scope:
        return []
    recorded_blob = _collect_recorded_out_of_scope(harmony_dir, output_dirs)
    unrecorded = [f for f in out_scope if not _is_recorded(f, recorded_blob)]
    return [f"{f}: outside every SPEC_DESIGN module scope and NOT recorded "
            f"in any *_out_of_scope.md" for f in unrecorded]


def main() -> int:
    ap = argparse.ArgumentParser(description="Stop hook: MVVM + SPEC_DESIGN module-scope gate")
    ap.add_argument("--harmony-project-dir", default=None,
                    help="HarmonyOS project root (git repo). Defaults to the hook's cwd.")
    ap.add_argument("--spec-design-file", action="append", default=None,
                    help="SPEC_name_design.md governing this run (repeatable).")
    ap.add_argument("--spec-design-dir", action="append", default=None,
                    help="Directory of SPEC_DESIGN files (*_design.md) to enforce (repeatable).")
    ap.add_argument("--output-dir", action="append", default=None,
                    help="Output directory holding the per-spec *_out_of_scope.md "
                         "record(s) (repeatable). Defaults to scanning the project.")
    args = ap.parse_args()

    hook_input = _read_hook_input()

    # Loop guard: if we already blocked once this turn, let Claude stop now.
    if hook_input.get("stop_hook_active") is True:
        _log("[stop-hook] stop_hook_active=true -> allowing stop (loop guard)")
        return 0

    harmony_dir = _resolve_harmony_dir(args.harmony_project_dir, hook_input)
    if not harmony_dir:
        return 0  # fail open

    try:
        spec_design_files = _discover_spec_design_files(
            args.spec_design_file, args.spec_design_dir, harmony_dir
        )
        mvvm_viol = run_mvvm_check(harmony_dir)
        scope_viol = run_module_scope_check(
            harmony_dir, spec_design_files, args.output_dir
        )
    except Exception as exc:  # noqa: BLE001 - never trap the session on a bug
        _log(f"[stop-hook] internal error, failing open: {exc}")
        return 0

    if not mvvm_viol and not scope_viol:
        _log("[stop-hook] MVVM + SPEC_DESIGN module-scope checks passed.")
        return 0

    parts = [
        "Stop blocked: the uncommitted HarmonyOS changes have unresolved items. "
        "You MUST resolve every item below (targeted edits — do not rewrite from "
        "scratch), then finish.",
    ]
    if mvvm_viol:
        parts.append(
            "\n## MVVM boundary violations "
            "(view/page/component files must import the ViewModel layer, "
            "never the model/ layer directly):"
        )
        parts.extend(f"  - {v}" for v in mvvm_viol)
        parts.append(
            "  Fix: route the data access through the matching ViewModel "
            "(Page/View -> ViewModel -> Model)."
        )
    if scope_viol:
        parts.append(
            "\n## Unrecorded out-of-scope files "
            "(files outside the SPEC_DESIGN section "
            "'当前SPEC生成的代码所从属的模块路径' are ALLOWED for functional "
            "completeness, but every such file must be recorded with a reason):"
        )
        parts.extend(f"  - {v}" for v in scope_viol)
        parts.append(
            "  Fix: for each file above, add a row to the per-spec "
            "<SPEC-stem>_out_of_scope.md (| Out-of-scope file | Reason |) stating "
            "why the change was necessary for the feature to work. Do NOT edit the "
            "read-only SPEC_DESIGN document. (If a file was changed only "
            "incidentally and is not needed, revert it instead of recording it.)"
        )

    reason = "\n".join(parts)
    print(json.dumps({"decision": "block", "reason": reason}, ensure_ascii=False))
    _log(f"[stop-hook] BLOCK: {len(mvvm_viol)} MVVM + {len(scope_viol)} "
         f"unrecorded out-of-scope file(s).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
