#!/usr/bin/env python3
"""Validate the minimal persisted CodeWiki contract without regenerating artifacts."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import tempfile
from pathlib import Path
from typing import Any

USABLE_STATUSES = {"generated", "updated", "reused"}
FAILURE_STATUSES = {"unavailable", "failed"}
ALLOWED_STATUSES = USABLE_STATUSES | FAILURE_STATUSES
OPTIONAL_JSON = ("component_index.json", "module_tree.json", "processing_order.json")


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


def read_json(path: Path, report: Report, *, blocking: bool) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        method = report.error if blocking else report.warning
        method("missing_json_artifact", f"JSON artifact is absent: {path.name}")
    except UnicodeDecodeError as exc:
        method = report.error if blocking else report.warning
        method("json_not_utf8", f"JSON artifact is not UTF-8: {path.name}", error=str(exc))
    except json.JSONDecodeError as exc:
        method = report.error if blocking else report.warning
        method("invalid_json_artifact", f"JSON artifact is invalid: {path.name}", error=str(exc))
    return None


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except (OSError, ValueError):
        return False


def validate_tree_paths(root: Path, report: Report) -> None:
    if not root.exists():
        return
    for current, directories, files in os.walk(root, followlinks=False):
        current_path = Path(current)
        for name in directories + files:
            path = current_path / name
            if path.is_symlink() and not is_within(path, root):
                report.error(
                    "codewiki_path_escape",
                    "A CodeWiki artifact symlink resolves outside the CodeWiki directory",
                    path=str(path),
                )


def read_markdown(path: Path, report: Report) -> tuple[bool, str | None]:
    if not is_within(path, path.parents[1]):
        report.error("codewiki_document_path_escape", "A semantic document resolves outside docs/", path=str(path))
        return False, None
    try:
        content = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        report.warning("unreadable_codewiki_document", "A CodeWiki Markdown document is unreadable", path=str(path), error=str(exc))
        return False, None
    if not content.strip():
        report.warning("empty_codewiki_document", "A CodeWiki Markdown document is empty", path=str(path))
        return False, None
    if content.count("```") % 2:
        report.warning("unterminated_codewiki_fence", "A CodeWiki Markdown document has an unterminated fenced block", path=str(path))
        return False, None
    return True, sha256_file(path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codewiki-dir", type=Path, required=True)
    parser.add_argument("--scope", type=Path, required=True)
    parser.add_argument("--required", choices=("true", "false"), required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()

    codewiki_dir = args.codewiki_dir.expanduser().resolve()
    docs_dir = codewiki_dir / "docs"
    scope_path = args.scope.expanduser().resolve()
    report_path = args.report.expanduser().resolve()
    required = args.required == "true"
    report = Report()

    scope = read_json(scope_path, report, blocking=True)
    status_path = codewiki_dir / "status.json"
    status = read_json(status_path, report, blocking=True)
    validate_tree_paths(codewiki_dir, report)

    effective_repo: Path | None = None
    if isinstance(scope, dict):
        raw_artifacts_dir = scope.get("artifacts_dir")
        if not isinstance(raw_artifacts_dir, str) or not raw_artifacts_dir.strip():
            report.error("scope_artifacts_dir_missing", "scope.json does not contain artifacts_dir")
        else:
            expected_codewiki_dir = Path(raw_artifacts_dir).expanduser().resolve() / "codewiki"
            if codewiki_dir != expected_codewiki_dir:
                report.error(
                    "codewiki_directory_mismatch",
                    "--codewiki-dir must resolve to <scope.artifacts_dir>/codewiki",
                    expected=str(expected_codewiki_dir),
                    actual=str(codewiki_dir),
                )
        raw_repo = scope.get("effective_android_repo")
        if isinstance(raw_repo, str) and raw_repo.strip():
            effective_repo = Path(raw_repo).expanduser().resolve()
        else:
            report.error("scope_repository_missing", "scope.json does not contain effective_android_repo")

    status_value: str | None = None
    if isinstance(status, dict):
        raw_status = status.get("status")
        status_value = raw_status if isinstance(raw_status, str) else None
        if status_value not in ALLOWED_STATUSES:
            report.error("invalid_codewiki_status", f"Unknown or missing CodeWiki status: {status_value}")

        status_required = status.get("required")
        if not isinstance(status_required, bool):
            report.error("status_required_missing", "status.json must contain a boolean required field")
        elif status_required != required:
            report.error(
                "status_required_mismatch",
                "status.json required does not match the validator invocation",
                expected=required,
                actual=status_required,
            )

        status_repo = status.get("effective_android_repo")
        if not isinstance(status_repo, str) or not status_repo.strip():
            report.error("status_repository_missing", "status.json must contain effective_android_repo")
        elif effective_repo is not None and Path(status_repo).expanduser().resolve() != effective_repo:
            report.error(
                "codewiki_repository_mismatch",
                "CodeWiki status refers to a different effective Android repository",
                expected=str(effective_repo),
                actual=status_repo,
            )

        docs_root = status.get("docs_root")
        if not isinstance(docs_root, str) or not docs_root.strip():
            report.error("status_docs_root_missing", "status.json must contain docs_root")
        elif Path(docs_root).expanduser().resolve() != docs_dir.resolve():
            report.error(
                "codewiki_docs_root_mismatch",
                "status.json docs_root must resolve to <codewiki-dir>/docs",
                expected=str(docs_dir.resolve()),
                actual=docs_root,
            )

    artifact_hashes: dict[str, str] = {}
    if status_path.is_file():
        artifact_hashes["status.json"] = sha256_file(status_path)

    usable_documents: list[str] = []
    unusable_documents: list[str] = []
    if docs_dir.exists() and docs_dir.is_dir():
        for path in sorted(docs_dir.rglob("*.md")):
            if not path.is_file():
                continue
            if not is_within(path, docs_dir):
                report.error("codewiki_document_path_escape", "A CodeWiki document resolves outside docs/", path=str(path))
                continue
            usable, digest = read_markdown(path, report)
            relative = path.relative_to(codewiki_dir).as_posix()
            if usable and digest:
                usable_documents.append(relative)
                artifact_hashes[relative] = digest
            else:
                unusable_documents.append(relative)

    for name in OPTIONAL_JSON:
        path = codewiki_dir / name
        if not path.exists():
            continue
        value = read_json(path, report, blocking=False)
        if path.is_file():
            artifact_hashes[name] = sha256_file(path)
        if value is None:
            report.warning(
                "optional_codewiki_artifact_unusable",
                "An optional CodeWiki JSON artifact exists but could not be parsed",
                artifact=name,
            )

    terminate_workflow = False
    next_action: str | None = None

    if status_value in USABLE_STATUSES:
        if not docs_dir.is_dir():
            report.error("missing_codewiki_docs", "A successful CodeWiki run requires a docs directory")
        if not usable_documents:
            report.error(
                "no_usable_codewiki_document",
                "A successful CodeWiki run requires at least one non-empty readable Markdown document",
            )
    elif status_value in FAILURE_STATUSES:
        reason = status.get("reason") if isinstance(status, dict) else None
        if not isinstance(reason, str) or not reason.strip():
            report.error("missing_codewiki_failure_reason", "A failed or unavailable CodeWiki status requires a concrete reason")
        if required:
            report.error(
                "codewiki_required_failure",
                f"CodeWiki status is {status_value} while codewiki_required=true",
            )
            terminate_workflow = True
            next_action = "Provide or restore CodeWiki, or rerun explicitly with --codewiki-required false."
        else:
            report.warning(
                "codewiki_degraded",
                f"CodeWiki status is {status_value}; explicit degraded local analysis is permitted",
            )

    if unusable_documents and usable_documents:
        report.warning(
            "partial_codewiki_document_damage",
            "Some persisted CodeWiki documents are unusable, but at least one usable document remains",
            documents=unusable_documents,
        )

    if report.errors:
        terminate_workflow = True

    validation_status = "incomplete" if report.errors else (
        "complete_with_warnings" if report.warnings else "complete"
    )
    payload = {
        "schema_version": "1.0",
        "validation_status": validation_status,
        "blocking_errors": report.errors,
        "warnings": report.warnings,
        "terminate_workflow": terminate_workflow,
        "next_action": next_action,
        "codewiki_dir": str(codewiki_dir),
        "codewiki_required": required,
        "codewiki_status": status_value,
        "effective_android_repo": str(effective_repo) if effective_repo else None,
        "usable_documents": usable_documents,
        "unusable_documents": unusable_documents,
        "artifact_sha256": artifact_hashes,
        "semantic_review": {
            "performed_by_script": False,
            "note": "This validator checks persistence, minimal usability, path safety, and failure policy only.",
        },
    }
    atomic_write_json(report_path, payload)
    print(json.dumps({
        "validation_status": validation_status,
        "terminate_workflow": terminate_workflow,
        "report": str(report_path),
        "errors": len(report.errors),
        "warnings": len(report.warnings),
    }, ensure_ascii=False))
    return 2 if report.errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
