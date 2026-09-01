#!/usr/bin/env python3
"""Validate fixed-format database and preference Markdown against Android inspection facts."""

from __future__ import annotations

import argparse
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

PLACEHOLDER_PATTERN = re.compile(r"\b(?:TODO|TBD|Placeholder|Candidate\d*|待确认|待补充|占位)\b", re.I)

DATABASE_EMPTY_STATE = """# database_design

## 存储总览

| 数据库 | 用途 |
|---|---|

## 数据库表
"""

PREFERENCES_EMPTY_STATE = """# Preferences

## Preferences 相关键
"""


class Report:
    def __init__(self) -> None:
        self.errors: list[dict[str, Any]] = []
        self.warnings: list[dict[str, Any]] = []

    def error(self, code: str, message: str, **context: Any) -> None:
        self.errors.append({"code": code, "message": message, **context})

    def warning(self, code: str, message: str, **context: Any) -> None:
        self.warnings.append({"code": code, "message": message, **context})


def load_json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise SystemExit(f"Required JSON file does not exist: {path}") from exc
    except json.JSONDecodeError as exc:
        raise SystemExit(f"Invalid JSON in {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise SystemExit(f"JSON root must be an object: {path}")
    return value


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
    escape = False
    for char in value[1:-1]:
        if escape:
            current.append(char)
            escape = False
        elif char == "\\":
            escape = True
        elif char == "|":
            cells.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    cells.append("".join(current).strip())
    return cells


def is_separator_row(line: str, columns: int) -> bool:
    cells = split_markdown_row(line)
    return len(cells) == columns and all(re.fullmatch(r":?-{3,}:?", cell.replace(" ", "")) for cell in cells)


def parse_table(lines: list[str], start: int, expected_header: list[str], report: Report, location: str) -> tuple[list[list[str]], int]:
    index = start
    while index < len(lines) and not lines[index].strip():
        index += 1
    if index >= len(lines) or split_markdown_row(lines[index]) != expected_header:
        report.error("invalid_table_header", f"{location} must use the fixed table header", expected=expected_header)
        return [], index
    index += 1
    if index >= len(lines) or not is_separator_row(lines[index], len(expected_header)):
        report.error("invalid_table_separator", f"{location} must contain a Markdown separator row")
        return [], index
    index += 1
    rows: list[list[str]] = []
    while index < len(lines):
        line = lines[index]
        if not line.strip():
            break
        cells = split_markdown_row(line)
        if not cells:
            break
        if len(cells) != len(expected_header):
            report.error("invalid_table_row", f"{location} contains a row with the wrong number of columns", line=index + 1)
        else:
            rows.append(cells)
        index += 1
    return rows, index


def clean_heading_name(value: str) -> str:
    value = value.strip()
    if value.startswith("`") and value.endswith("`"):
        value = value[1:-1]
    return value.strip()


def parse_database_doc(path: Path, report: Report) -> dict[str, Any]:
    try:
        content = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        report.error("missing_database_document", f"Required database document is absent: {path}")
        return {"overview": {}, "databases": {}, "content": None}
    except UnicodeDecodeError as exc:
        report.error("database_document_not_utf8", f"database_design.md is not UTF-8: {path}", error=str(exc))
        return {"overview": {}, "databases": {}, "content": None}
    if PLACEHOLDER_PATTERN.search(content):
        report.error("database_placeholder", "database_design.md contains unresolved placeholder text")
    lines = content.splitlines()
    h1 = [line.strip() for line in lines if line.startswith("# ")]
    h2 = [line.strip() for line in lines if line.startswith("## ")]
    if h1 != ["# database_design"]:
        report.error("database_title_contract", "database_design.md must contain exactly '# database_design' as its level-one title")
    if h2 != ["## 存储总览", "## 数据库表"]:
        report.error("database_section_contract", "database_design.md must contain exactly 存储总览 and 数据库表 sections")

    overview: dict[str, str] = {}
    databases: dict[str, dict[str, Any]] = {}
    try:
        overview_index = lines.index("## 存储总览") + 1
        rows, _ = parse_table(lines, overview_index, ["数据库", "用途"], report, "存储总览")
        for name, purpose in rows:
            if not name or not purpose:
                report.error("database_overview_empty", "Database overview rows require a database name and purpose")
                continue
            if name in overview:
                report.error("duplicate_database_overview", f"Duplicate database in overview: {name}")
            overview[name] = purpose
    except ValueError:
        pass

    try:
        index = lines.index("## 数据库表") + 1
    except ValueError:
        index = len(lines)
    current_database: str | None = None
    while index < len(lines):
        line = lines[index].strip()
        if line.startswith("### ") and not line.startswith("#### "):
            current_database = clean_heading_name(line[4:])
            if not current_database:
                report.error("empty_database_heading", "Database headings must not be empty", line=index + 1)
            elif current_database in databases:
                report.error("duplicate_database_section", f"Duplicate database section: {current_database}")
            else:
                databases[current_database] = {"tables": {}}
            index += 1
            continue
        if line.startswith("#### "):
            table_name = clean_heading_name(line[5:]).removesuffix("（已废弃）")
            if current_database is None:
                report.error("table_without_database", f"Table section has no database parent: {table_name}", line=index + 1)
                index += 1
                continue
            table_map = databases[current_database]["tables"]
            if table_name in table_map:
                report.error("duplicate_table_section", f"Duplicate table section: {current_database}.{table_name}")
            header_index = index + 1
            while header_index < len(lines):
                candidate = lines[header_index].strip()
                if candidate.startswith("### ") or candidate.startswith("## "):
                    break
                if split_markdown_row(lines[header_index]) == ["字段", "类型", "键", "约束"]:
                    break
                header_index += 1
            rows, end = parse_table(lines, header_index, ["字段", "类型", "键", "约束"], report, f"{current_database}.{table_name}")
            columns: dict[str, dict[str, str]] = {}
            for field, field_type, key, constraint in rows:
                if not field or not field_type:
                    report.error("database_column_required", f"Fields and types must be non-empty in {current_database}.{table_name}")
                    continue
                if field in columns:
                    report.error("duplicate_database_column", f"Duplicate field in {current_database}.{table_name}: {field}")
                columns[field] = {"type": field_type, "key": key, "constraint": constraint}
            table_map[table_name] = {"columns": columns}
            index = max(index + 1, end)
            continue
        index += 1

    for name in overview:
        if name not in databases:
            report.error("overview_database_missing_detail", f"Database in overview has no detail section: {name}")
    for name in databases:
        if name not in overview:
            report.error("database_detail_missing_overview", f"Database detail is absent from overview: {name}")
    return {"overview": overview, "databases": databases, "content": content}


def parse_preferences_doc(path: Path, report: Report) -> dict[str, Any]:
    try:
        content = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        report.error("missing_preferences_document", f"Required preferences document is absent: {path}")
        return {"stores": {}, "content": None}
    except UnicodeDecodeError as exc:
        report.error("preferences_document_not_utf8", f"preferences_design.md is not UTF-8: {path}", error=str(exc))
        return {"stores": {}, "content": None}
    if PLACEHOLDER_PATTERN.search(content):
        report.error("preferences_placeholder", "preferences_design.md contains unresolved placeholder text")
    lines = content.splitlines()
    h1 = [line.strip() for line in lines if line.startswith("# ")]
    h2 = [line.strip() for line in lines if line.startswith("## ")]
    if h1 != ["# Preferences"]:
        report.error("preferences_title_contract", "preferences_design.md must contain exactly '# Preferences' as its level-one title")
    if h2 != ["## Preferences 相关键"]:
        report.error("preferences_section_contract", "preferences_design.md must contain exactly Preferences 相关键")

    stores: dict[str, dict[str, Any]] = {}
    index = 0
    while index < len(lines):
        line = lines[index].strip()
        if line.startswith("### "):
            name = clean_heading_name(line[4:])
            if name in stores:
                report.error("duplicate_preference_store", f"Duplicate preference store: {name}")
            rows, end = parse_table(lines, index + 1, ["键", "类型", "默认值"], report, name)
            keys: dict[str, dict[str, str]] = {}
            for key, value_type, default in rows:
                if not key or not value_type:
                    report.error("preference_key_required", f"Preference keys and types must be non-empty in {name}")
                    continue
                if key in keys:
                    report.error("duplicate_preference_key", f"Duplicate preference key in {name}: {key}")
                keys[key] = {"type": value_type, "default": default}
            stores[name] = {"keys": keys}
            index = max(index + 1, end)
            continue
        index += 1
    return {"stores": stores, "content": content}


def normalize_text_document(value: str) -> str:
    return "\n".join(line.rstrip() for line in value.replace("\r\n", "\n").replace("\r", "\n").strip().split("\n")) + "\n"


def normalize_type(value: str) -> str:
    return re.sub(r"\s+", "", value).upper()


def normalize_key(value: str) -> str:
    value = value.upper().replace("→", "->").replace("主键", "PK").replace("外键", "FK")
    return re.sub(r"\s+", "", value)


def normalize_constraint(value: str) -> str:
    value = value.upper().replace("AUTOINCREMENT", "AUTO_INCREMENT")
    value = value.replace("_", " ")
    return re.sub(r"\s+", " ", value).strip()


def normalize_default(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip().strip("`\"'")


def expected_severity(confidence: str) -> str:
    return "warning" if confidence == "review_required" else "error"


def emit(report: Report, severity: str, code: str, message: str, **context: Any) -> None:
    if severity == "warning":
        report.warning(code, message, **context)
    else:
        report.error(code, message, **context)


def compare_database(inspection: dict[str, Any], parsed: dict[str, Any], report: Report) -> None:
    document_databases = parsed["databases"]
    expected_databases: dict[str, dict[str, Any]] = {
        str(database.get("name", "")): database
        for database in inspection.get("database_schemas", [])
        if str(database.get("name", ""))
    }

    for database_name, database in expected_databases.items():
        confidence = str(database.get("confidence", "review_required"))
        severity = expected_severity(confidence)
        if database_name not in document_databases:
            emit(report, severity, "database_missing_from_document", f"Recovered database is missing from database_design.md: {database_name}", source_kind=database.get("source_kind"))
            continue
        tables = document_databases[database_name]["tables"]
        expected_tables = {
            str(table.get("name", "")): table
            for table in database.get("tables", [])
            if str(table.get("name", ""))
        }
        for table_name, table in expected_tables.items():
            table_confidence = str(table.get("confidence", confidence))
            table_severity = expected_severity(table_confidence)
            if table_name not in tables:
                emit(report, table_severity, "table_missing_from_document", f"Recovered table is missing: {database_name}.{table_name}", source_path=table.get("source_path"))
                continue
            columns = tables[table_name]["columns"]
            expected_columns = {
                str(column.get("field", "")): column
                for column in table.get("columns", [])
                if str(column.get("field", ""))
            }
            for field, expected in expected_columns.items():
                column_confidence = str(expected.get("confidence", table_confidence))
                column_severity = expected_severity(column_confidence)
                if field not in columns:
                    emit(report, column_severity, "column_missing_from_document", f"Recovered field is missing: {database_name}.{table_name}.{field}", source_path=expected.get("source_path"))
                    continue
                actual = columns[field]
                expected_type = normalize_type(str(expected.get("type", "")))
                actual_type = normalize_type(actual.get("type", ""))
                if expected_type and expected_type != actual_type:
                    emit(report, column_severity, "database_type_mismatch", f"Field type differs for {database_name}.{table_name}.{field}", expected=expected.get("type"), actual=actual.get("type"), source_path=expected.get("source_path"))
                expected_key = normalize_key(str(expected.get("key", "")))
                actual_key = normalize_key(actual.get("key", ""))
                if expected_key and expected_key not in actual_key:
                    emit(report, column_severity, "database_key_missing", f"Primary/foreign key information is missing or inconsistent for {database_name}.{table_name}.{field}", expected=expected.get("key"), actual=actual.get("key"), source_path=expected.get("source_path"))
                actual_constraint = normalize_constraint(actual.get("constraint", ""))
                for expected_constraint in expected.get("constraints", []):
                    normalized = normalize_constraint(str(expected_constraint))
                    if normalized and normalized not in actual_constraint:
                        emit(report, column_severity, "database_constraint_missing", f"A recovered constraint is missing for {database_name}.{table_name}.{field}", expected=expected_constraint, actual=actual.get("constraint"), source_path=expected.get("source_path"))

            for extra_field in sorted(set(columns) - set(expected_columns)):
                report.warning(
                    "database_column_not_in_inspection",
                    f"A documented field was not present in deterministic inspection and requires source review: {database_name}.{table_name}.{extra_field}",
                )

            if table.get("columns") and not any("PK" in normalize_key(column.get("key", "")) for column in columns.values()):
                report.warning("document_table_without_primary_key", f"No primary key is documented for {database_name}.{table_name}; verify whether the table relies on an implicit row identifier")
            for table_constraint in table.get("table_constraints", []):
                raw_constraint = str(table_constraint)
                unique_match = re.search(r"\bUNIQUE\s*\(([^)]*)\)", raw_constraint, re.I)
                if unique_match:
                    fields = [value.strip().strip("`\"[]") for value in unique_match.group(1).split(",") if value.strip()]
                    missing = [
                        field for field in fields
                        if field not in columns or "UNIQUE" not in normalize_constraint(columns[field].get("constraint", ""))
                    ]
                    if missing:
                        emit(report, table_severity, "table_unique_constraint_missing", f"A table-level UNIQUE constraint is not represented consistently for {database_name}.{table_name}", fields=fields, missing_fields=missing, constraint=raw_constraint)
                    continue
                normalized_table_constraint = normalize_constraint(raw_constraint)
                represented = any(
                    normalized_table_constraint and normalized_table_constraint in normalize_constraint(column.get("constraint", ""))
                    for column in columns.values()
                )
                if not represented:
                    emit(report, table_severity, "table_constraint_not_represented", f"A table-level constraint requires explicit representation in the fixed field-level format: {database_name}.{table_name}", constraint=raw_constraint)

        for extra_table in sorted(set(tables) - set(expected_tables)):
            report.warning(
                "database_table_not_in_inspection",
                f"A documented table was not present in deterministic inspection and requires source review: {database_name}.{extra_table}",
            )

    for extra_database in sorted(set(document_databases) - set(expected_databases)):
        report.warning(
            "database_not_in_inspection",
            f"A documented database was not present in deterministic inspection and requires source review: {extra_database}",
        )


def compare_preferences(inspection: dict[str, Any], parsed: dict[str, Any], report: Report) -> None:
    document_stores = parsed["stores"]
    expected_stores: dict[str, dict[str, Any]] = {
        str(store.get("name", "")): store
        for store in inspection.get("preference_stores", [])
        if str(store.get("name", ""))
    }
    for store_name, expected_store in expected_stores.items():
        confidence = str(expected_store.get("confidence", "review_required"))
        severity = expected_severity(confidence)
        if store_name not in document_stores:
            emit(report, severity, "preference_store_missing", f"Recovered preference store is missing: {store_name}", sources=expected_store.get("sources"))
            continue
        actual_keys = document_stores[store_name]["keys"]
        expected_keys = {
            str(key.get("key", "")): key
            for key in expected_store.get("keys", [])
            if str(key.get("key", ""))
        }
        for key, expected in expected_keys.items():
            key_severity = expected_severity(str(expected.get("confidence", confidence)))
            if key not in actual_keys:
                emit(report, key_severity, "preference_key_missing", f"Recovered preference key is missing: {store_name}.{key}", source_path=expected.get("source_path"))
                continue
            actual = actual_keys[key]
            expected_type = normalize_type(str(expected.get("type", "")))
            actual_type = normalize_type(actual.get("type", ""))
            if expected_type and expected_type != actual_type:
                emit(report, key_severity, "preference_type_mismatch", f"Preference type differs for {store_name}.{key}", expected=expected.get("type"), actual=actual.get("type"))
            expected_default = normalize_default(str(expected.get("default", "")))
            actual_default = normalize_default(actual.get("default", ""))
            if expected_default != actual_default:
                emit(report, key_severity, "preference_default_mismatch", f"Preference default differs for {store_name}.{key}", expected=expected_default, actual=actual_default)
        for extra_key in sorted(set(actual_keys) - set(expected_keys)):
            report.warning(
                "preference_key_not_in_inspection",
                f"A documented preference key was not present in deterministic inspection and requires source review: {store_name}.{extra_key}",
            )

    for extra_store in sorted(set(document_stores) - set(expected_stores)):
        report.warning(
            "preference_store_not_in_inspection",
            f"A documented preference store was not present in deterministic inspection and requires source review: {extra_store}",
        )


def validate_empty_state(parsed: dict[str, Any], expected: str, report: Report, *, kind: str) -> None:
    content = parsed.get("content")
    if not isinstance(content, str):
        return
    if normalize_text_document(content) != normalize_text_document(expected):
        report.error(
            f"{kind}_empty_state_contract",
            f"{kind} document must use the exact empty-state format when corresponding storage does not exist",
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inspection", type=Path, required=True)
    parser.add_argument("--database-doc", type=Path, required=True)
    parser.add_argument("--preferences-doc", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()

    inspection_path = args.inspection.expanduser().resolve()
    inspection = load_json(inspection_path)
    database_doc = args.database_doc.expanduser().resolve()
    preferences_doc = args.preferences_doc.expanduser().resolve()
    report_path = args.report.expanduser().resolve()
    report = Report()

    storage_presence = inspection.get("storage_presence")
    if not isinstance(storage_presence, dict):
        report.error("storage_presence_missing", "android_inspection.json must contain storage_presence")
        storage_presence = {}
    database_present = storage_presence.get("database")
    preferences_present = storage_presence.get("preferences")
    if not isinstance(database_present, bool):
        report.error("database_presence_invalid", "storage_presence.database must be boolean")
        database_present = bool(inspection.get("database_schemas"))
    if not isinstance(preferences_present, bool):
        report.error("preferences_presence_invalid", "storage_presence.preferences must be boolean")
        preferences_present = bool(inspection.get("preference_stores"))

    database_parsed = parse_database_doc(database_doc, report)
    preferences_parsed = parse_preferences_doc(preferences_doc, report)

    if database_present:
        if not inspection.get("database_schemas"):
            report.error("database_presence_without_schema", "Database presence is true but no database schema facts are available")
        compare_database(inspection, database_parsed, report)
    else:
        validate_empty_state(database_parsed, DATABASE_EMPTY_STATE, report, kind="database")
        if database_parsed.get("overview") or database_parsed.get("databases"):
            report.error("invented_database_content", "database_design.md contains database content although no database storage was recovered")

    if preferences_present:
        if not inspection.get("preference_stores"):
            report.error("preferences_presence_without_facts", "Preferences presence is true but no preference store facts are available")
        compare_preferences(inspection, preferences_parsed, report)
    else:
        validate_empty_state(preferences_parsed, PREFERENCES_EMPTY_STATE, report, kind="preferences")
        if preferences_parsed.get("stores"):
            report.error("invented_preferences_content", "preferences_design.md contains store or key content although no key-value storage was recovered")

    status = "incomplete" if report.errors else ("complete_with_warnings" if report.warnings else "complete")
    payload = {
        "schema_version": "1.0",
        "validation_status": status,
        "blocking_errors": report.errors,
        "warnings": report.warnings,
        "inspection": str(inspection_path),
        "storage_presence": {
            "database": database_present,
            "preferences": preferences_present,
        },
        "documents": {
            "database": str(database_doc),
            "preferences": str(preferences_doc),
        },
        "statistics": {
            "inspection_databases": len(inspection.get("database_schemas", [])),
            "document_databases": len(database_parsed.get("databases", {})),
            "inspection_preference_stores": len(inspection.get("preference_stores", [])),
            "document_preference_stores": len(preferences_parsed.get("stores", {})),
        },
    }
    atomic_write_json(report_path, payload)
    print(json.dumps({"validation_status": status, "report": str(report_path), "errors": len(report.errors), "warnings": len(report.warnings)}, ensure_ascii=False))
    return 2 if report.errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
