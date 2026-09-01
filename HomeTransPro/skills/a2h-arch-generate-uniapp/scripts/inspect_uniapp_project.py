#!/usr/bin/env python3
"""Resolve a one-time uniapp analysis scope and inspect deterministic uniapp surfaces.

A uniapp repository is a Vue-based cross-platform project rooted at a directory
containing pages.json, manifest.json and App.vue. The source architecture is the
Vue layer (pages, components, uni_modules, App.vue), not any downstream
HBuilderX/DCloud native packaging shell. The native shell, when present, is a
derived artifact and is excluded from the deterministic source surface.

This inspector is the sole build/source-resolution authority for the
uniapp-arch-generate-uniapp skill. It mirrors the JSON contract shape of the
Android a2h-arch-generate inspector (scope.json + inspection.json) so that the
shared target-side scripts (scaffold, structure generator, and all validators)
reuse it unchanged. Only the source-facing semantics differ.
"""

from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Iterator

SCHEMA_VERSION = "1.0"
EXCLUDED_PARTS = {
    ".git", ".idea", "node_modules", "uni_modules", "unpackage",
    "unpacked-resources", "dist", "build", "generated",
}
SOURCE_SUFFIXES = {".vue", ".js", ".ts", ".json", ".css", ".scss", ".less"}
PAGE_SOURCE_SUFFIXES = {".vue", ".js", ".ts"}
UNI_MODULE_MARKERS = ("package.json", "index.js", "index.uts")
CONDITIONAL_COMPILE_PATTERN = re.compile(
    r"#ifdef\s+([A-Z0-9-]+)|#ifndef\s+([A-Z0-9-]+)|#if\s+([A-Z0-9-]+)",
)
PAGES_JSON_KEYS = ("pages", "globalStyle", "tabBar", "condition", "subPackages", "easycom", "uniIdRouter")
MANIFEST_KEYS = (
    "name", "appid", "vueVersion", "versionName", "versionCode",
    "app-plus", "h5", "mp-weixin", "quickapp", "uniStatistics",
    "networkTimeout", "permission",
)


@dataclass
class SourceFile:
    path: Path
    module: str = "app"
    source_set: str = "app"


@dataclass
class PageNode:
    path: str
    style: dict[str, Any] = field(default_factory=dict)
    module: str = "app"


def _strip_comment_signals(text: str) -> str:
    """Remove JS/HTML comment blocks so regexes do not match commented-out code.

    uniapp conditional-compilation directives are themselves line/block comments
    (// #ifdef APP-PLUS, /* #ifdef MP-WEIXIN */), so the tokens that carry the
    #ifdef/#ifndef/#if/#endif marker are preserved through a substitution guard.
    """
    # Guard the preprocessor directives, which are spelled as comments in source.
    text = re.sub(r"//\s*(#(?:ifdef|ifndef|if|elif|else|endif)\b[^\n]*)", r"__PREPROC__\1__/PREPROC__", text)
    text = re.sub(r"/\*\s*(#(?:ifdef|ifndef|if|elif|else|endif)\b[^\n]*?)\*/", r"__PREPROC__\1__/PREPROC__", text, flags=re.S)
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    text = re.sub(r"//[^\n]*", "", text)
    text = re.sub(r"__PREPROC__(.*?)__/PREPROC__", r"// \1", text)
    return text


def _uni_api_calls(source_text: str) -> list[str]:
    return re.findall(r"\buni\.([A-Za-z][A-Za-z0-9_]*)\s*\(", source_text)


def _uni_storage_calls(source_text: str) -> Iterator[tuple[str, str, str]]:
    """Yield (operation, key_literal, value_text) for uni set/get storage calls.

    For a set call value_text holds the assigned literal; for a get call it holds
    the default literal. Both are used to infer a storage type, mirroring the
    Android inspector's treatment of SharedPreferences get/set defaults.
    """
    for op, key, value in re.findall(
        r"\buni\.(setStorageSync?|getStorageSync?)\s*\(\s*['\"]([^'\"]+)['\"]\s*(?:,\s*([^)]*))?\)",
        source_text,
    ):
        yield op, key, (value or "").strip()


def _sql_signals(source_text: str) -> Iterator[tuple[str, str]]:
    """Yield (kind, fragment) for literal SQL DDL fragments in .vue/.js source."""
    for frag in re.findall(r"CREATE\s+TABLE[^;]*", source_text, flags=re.I | re.S):
        yield "sqlite", re.sub(r"\s+", " ", frag).strip()[:800]
    for frag in re.findall(r"(?:uni\.sqlite|sqlite\.)?(?:openDatabase|executeSql)\s*\([^)]*['\"]([^'\"]+)['\"]", source_text):
        yield "sqlite-js", frag[:800]


def load_json_if(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def resolve_effective_repo(input_repo: Path) -> Path:
    """Walk down from the input root to the top of the uniapp source layer.

    The input may be an umbrella directory containing one or more uniapp roots.
    Climb toward the deepest directory that still holds pages.json + manifest.json
    + App.vue; if none is found, stop at the first directory made of the standard
    uniapp entry markers.
    """
    if (input_repo / "pages.json").exists() and (input_repo / "manifest.json").exists():
        return input_repo
    matches = [input_repo]
    for child in sorted(input_repo.iterdir()):
        if not child.is_dir() or any(part in child.name for part in EXCLUDED_PARTS):
            continue
        if (child / "pages.json").exists() and (child / "manifest.json").exists():
            matches.append(child)
    if len(matches) > 1:
        raise SystemExit(
            "Multiple plausible uniapp roots detected; pass the uniapp source root "
            f"explicitly. Candidates: {', '.join(str(m) for m in matches)}"
        )
    return matches[0]


def collect_source_files(repo: Path) -> list[SourceFile]:
    files: list[SourceFile] = []
    for path in repo.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(repo)
        parts = rel.parts
        if any(part in EXCLUDED_PARTS for part in parts):
            continue
        if rel.name in {"pages.json", "manifest.json"} or path.suffix in SOURCE_SUFFIXES:
            # uni_modules are published plugins: record their presence, but treat
            # their internals as external surface, not app source.
            if "uni_modules" in parts:
                module = parts[1]
                files.append(SourceFile(path, module=module, source_set="uni_module"))
                continue
            files.append(SourceFile(path))
    files.sort(key=lambda f: str(f.path.relative_to(repo)))
    return files


def read_source_files(repo: Path, files: Iterable[SourceFile]) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    for f in files:
        rel = str(f.path.relative_to(repo))
        try:
            text = f.path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        records.append({
            "path": rel, "module": f.module, "source_set": f.source_set, "text": text,
        })
    return records


def parse_pages_json(path: Path | None, records: list[dict[str, Any]]) -> list[PageNode]:
    if path is None:
        return []
    data = load_json_if(path)
    if not data:
        return [PageNode(path=str(path), module="app")]
    pages: list[PageNode] = []
    for entry in data.get("pages", []):
        if isinstance(entry, str):
            pages.append(PageNode(path=entry, module="app"))
        elif isinstance(entry, dict) and entry.get("path"):
            pages.append(PageNode(path=entry["path"], style=entry.get("style", {}), module="app"))
    for sub in data.get("subPackages", []) or data.get("subpackages", []):
        root = sub.get("root", "")
        for entry in sub.get("pages", []):
            if isinstance(entry, str):
                pages.append(PageNode(path=f"{root}/{entry}", module="app"))
            elif isinstance(entry, dict) and entry.get("path"):
                pages.append(PageNode(path=f"{root}/{entry['path']}", style=entry.get("style", {}), module="app"))
    return pages


def build_records_by_path(records: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {r["path"]: r for r in records}


def add_surface(
    bucket: list[dict[str, Any]], record: dict[str, str] | None, kind: str,
    symbol: str, declaration: str, confidence: str = "high",
    review_required: bool = False, module: str = "app", source_set: str = "app",
) -> None:
    item: dict[str, Any] = {
        "kind": kind, "symbol": symbol,
        "source_path": record["path"] if record else "",
        "module": module, "source_set": source_set,
        "declaration": re.sub(r"\s+", " ", declaration).strip()[:800],
        "confidence": confidence, "review_required": review_required,
    }
    if record:
        item["module"] = record["module"]
        item["source_set"] = record["source_set"]
        item["source_path"] = record["path"]
    bucket.append(item)


def item_key(item: dict[str, Any]) -> str:
    return json.dumps(
        [item.get("kind"), item.get("source_path"), item.get("symbol"),
         item.get("module"), item.get("source_set")],
        ensure_ascii=False, sort_keys=True,
    )


def dedupe(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for item in items:
        result[item_key(item)] = item
    return [result[key] for key in sorted(result)]


def _infer_storage_type(value_text: str) -> str:
    """Best-effort value literal -> uniapp storage type; `unknown` if not literal."""
    v = value_text.strip()
    if v.startswith("'") or v.startswith('"') or v.startswith("`"):
        return "String"
    if re.fullmatch(r"[+-]?\d+", v):
        return "Number"
    if re.fullmatch(r"[+-]?\d*\.\d+", v):
        return "Number"
    if v.lower() in {"true", "false"}:
        return "Boolean"
    if v in {"null", "undefined", ""}:
        return "unknown"
    return "unknown"


def parse_preferences(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    stores: dict[str, dict[str, Any]] = {}

    def ensure_store(name: str, source_path: str, kind: str, confidence: str) -> dict[str, Any]:
        store = stores.setdefault(name, {"name": name, "kind": kind, "confidence": confidence, "sources": [], "keys": []})
        if source_path not in store["sources"]:
            store["sources"].append(source_path)
        return store

    for record in records:
        if record["source_set"] == "uni_module":
            continue
        text = _strip_comment_signals(record["text"])
        for op, key, value_text in _uni_storage_calls(text):
            # A set call's literal is the written value and infers the stored
            # type, not a default. A get call's second argument is a default.
            value_type = _infer_storage_type(value_text)
            if op.startswith("set"):
                value_text = ""
            store = ensure_store("uniapp-storage", record["path"], "UniStorage", "authoritative")
            if not any(k["key"] == key for k in store["keys"]):
                store["keys"].append({
                    "key": key,
                    "type": value_type,
                    "default": value_text,
                    "operation": op,
                    "confidence": "authoritative",
                    "source_path": record["path"],
                })
    out: list[dict[str, Any]] = []
    for name in sorted(stores):
        store = stores[name]
        store["keys"] = sorted(store["keys"], key=lambda k: k["key"])
        out.append(store)
    return out


def parse_database_schemas(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Recover SQLite facts from uni-sqlite usage and literal CREATE TABLE DDL.

    The uniapp ecosystem has no exported schema artifact equivalent to Room's
    schemas/ directory, so confidence is authoritative only for a literal
    CREATE TABLE that names its columns, and review_required otherwise.
    """
    tables: dict[str, dict[str, Any]] = {}

    def ensure_table(db: str, table_name: str, source_path: str) -> dict[str, Any]:
        key = f"{db}.{table_name}"
        table = tables.setdefault(key, {
            "name": table_name, "database": db, "columns": [],
            "confidence": "review_required", "source_path": source_path,
        })
        return table

    def add_column(table: dict[str, Any], field: str, ctype: str, key: str, constraints: list[str], confidence: str) -> None:
        if any(c["field"] == field for c in table["columns"]):
            return
        table["columns"].append({
            "field": field, "type": ctype, "key": key,
            "constraints": constraints, "confidence": confidence,
            "source_path": table.get("source_path", ""),
        })

    # Map each CREATE TABLE fragment to a database name and columns.
    for record in records:
        if record["source_set"] == "uni_module":
            continue
        text = _strip_comment_signals(record["text"])
        # uni-sqlite DB handles -> database name (string or { name } object arg)
        db_names_here: list[str] = []
        for m in re.finditer(r"\.openDatabase\s*\(([^)]*)\)", text):
            inner = m.group(1)
            name_match = re.search(r"name\s*:\s*['\"]([^'\"]+)['\"]", inner)
            if name_match:
                db_names_here.append(name_match.group(1))
            elif inner.strip():
                db_names_here.append(inner.strip().strip("'\"`"))
        for db_name in db_names_here:
            # If a CREATE TABLE follows in the same file, attribute it to this DB.
            for db_fragment in re.findall(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_]\w*)\s*\(([^;]*)\)", text, flags=re.I):
                table_name, body = db_fragment
                table = ensure_table(db_name, table_name, record["path"])
                for col in re.findall(r"([A-Za-z_]\w*)\s+([A-Za-z]+\w*)\s*(.*?)(?:,|$)", body, flags=re.I):
                    field, ctype, tail = col[0], col[1], col[2].strip()
                    cons = []
                    for token in ("PRIMARY KEY", "NOT NULL", "AUTOINCREMENT", "UNIQUE", "REFERENCES", "DEFAULT"):
                        if token in tail.upper():
                            cons.append(token)
                    if "PRIMARY KEY" in tail.upper():
                        key = "PK"
                    else:
                        key = ""
                    add_column(table, field, ctype, key, cons, "authoritative")
    # Fallback: literal CREATE TABLE not tied to a DB handle. Skip any table
    # already attributed to a named database in the same file to avoid a
    # duplicate @unresolved sibling.
    for record in records:
        if record["source_set"] == "uni_module":
            continue
        text = _strip_comment_signals(record["text"])
        for db_fragment in re.findall(r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_]\w*)\s*\(([^;]*)\)", text, flags=re.I):
            table_name, body = db_fragment
            key = f"@unresolved.{table_name}"
            if key in tables:
                continue
            if any(t["name"] == table_name and t["source_path"] == record["path"] for t in tables.values()):
                continue
            table = ensure_table("@unresolved", table_name, record["path"])
            for col in re.findall(r"([A-Za-z_]\w*)\s+([A-Za-z]+\w*)\s*(.*?)(?:,|$)", body, flags=re.I):
                field, ctype, tail = col[0], col[1], col[2].strip()
                cons = []
                for token in ("PRIMARY KEY", "NOT NULL", "AUTOINCREMENT", "UNIQUE", "REFERENCES", "DEFAULT"):
                    if token in tail.upper():
                        cons.append(token)
                add_column(table, field, ctype, "PK" if "PRIMARY KEY" in tail.upper() else "", cons, "authoritative")
    out: list[dict[str, Any]] = []
    for key in sorted(tables):
        table = tables[key]
        if not table["columns"]:
            # A DB handle or DDL mention with no recoverable columns stays a
            # review_required surface, but must not claim invented columns.
            continue
        out.append({
            "name": table["database"],
            "kind": "uniapp-sqlite",
            "confidence": table["confidence"],
            "tables": [table],
            "sources": [table["source_path"]],
        })
    return out


def scan_manifest(manifest: Path | None, records: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    integrations: list[dict[str, Any]] = []
    configs: list[dict[str, Any]] = []
    if manifest is None:
        return integrations, configs
    data = load_json_if(manifest)
    if not data:
        return integrations, configs
    record = next((r for r in records if r["path"] == "manifest.json"), None) or {
        "path": "manifest.json", "module": "app", "source_set": "app"
    }
    rec_stub = dict(record)
    for key in ("app-plus", "h5", "mp-weixin", "quickapp"):
        if key in data:
            configs.append({"kind": f"PlatformConfig:{key}", "symbol": key,
                            "source_path": record["path"], "module": "app",
                            "source_set": "app", "declaration": json.dumps(data[key], ensure_ascii=False)[:800],
                            "confidence": "high", "review_required": False})
    for key in ("permission", "networkTimeout"):
        if key in data:
            configs.append({"kind": f"PlatformConfig:{key}", "symbol": key,
                            "source_path": record["path"], "module": "app",
                            "source_set": "app", "declaration": json.dumps(data[key], ensure_ascii=False)[:800],
                            "confidence": "high", "review_required": False})
    # native modules declared under app-plus -> native integration surface
    app_plus = data.get("app-plus", {})
    native_modules = app_plus.get("modules", {}) or {}
    for name in native_modules:
        integrations.append({"kind": "NativeModule", "symbol": name,
                             "source_path": record["path"], "module": "app",
                             "source_set": "app", "declaration": name,
                             "confidence": "high", "review_required": True})
    return integrations, configs


def _records_with_text(effective_repo: Path, scope: dict[str, Any]) -> list[dict[str, Any]]:
    """Attach source text to admitted-file records for in-memory inspection."""
    records: list[dict[str, Any]] = []
    for item in scope.get("admitted_files", []):
        if not isinstance(item, dict) or "path" not in item:
            continue
        rec = dict(item)
        path = effective_repo / rec["path"]
        try:
            rec["text"] = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        records.append(rec)
    return records


def inspect_project(effective_repo: Path, scope: dict[str, Any]) -> dict[str, Any]:
    records = _records_with_text(effective_repo, scope)

    result: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "project": {
            "effective_source_repo": str(effective_repo),
            "source_kind": "uniapp",
            "build_resolution_mode": scope.get("build_resolution_mode", "static"),
            "build_confidence": scope.get("build_confidence", "high"),
            "selected_modules": scope.get("selected_modules", ["app"]),
            "selected_source_roots": scope.get("selected_source_roots", {"app": [str(effective_repo)]}),
            "project_kind": scope.get("project_kind", "application"),
        },
        "entry_points": [],
        "background_capabilities": [],
        "system_integrations": [],
        "platform_configurations": [],
        "dynamic_review_candidates": [],
        "public_api_surfaces": [],
        "database_schemas": [],
        "preference_stores": [],
        "storage_presence": {},
        "warnings": list(scope.get("warnings", [])),
    }

    pages_json = effective_repo / "pages.json"
    manifest = effective_repo / "manifest.json"
    page_nodes = parse_pages_json(pages_json, records)

    # Entry points: pages in navigation order; manifest-launched page first.
    for node in page_nodes:
        result["entry_points"].append({
            "kind": "UniPage", "symbol": node.path,
            "source_path": pages_json.name, "module": "app", "source_set": "app",
            "declaration": node.path, "confidence": "high", "review_required": False,
        })

    # Background capabilities from App.vue lifecycle hooks.
    app_vue = effective_repo / "App.vue"
    if app_vue.exists():
        record = next((r for r in records if r["path"] == "App.vue"), None)
        text = record["text"] if record else app_vue.read_text(encoding="utf-8", errors="ignore")
        text = _strip_comment_signals(text)
        for hook in ("onLaunch", "onShow", "onHide", "onError"):
            if re.search(rf"{re.escape(hook)}\s*\(", text):
                result["background_capabilities"].append({
                    "kind": "AppLifecycle", "symbol": hook,
                    "source_path": "App.vue", "module": "app", "source_set": "app",
                    "declaration": f"{hook}()", "confidence": "high", "review_required": False,
                })
        if re.search(r"\b(?:setInterval|setTimeout)\s*\(", text):
            result["background_capabilities"].append({
                "kind": "Timer", "symbol": "App.vue:timers",
                "source_path": "App.vue", "module": "app", "source_set": "app",
                "declaration": "setInterval|setTimeout", "confidence": "medium", "review_required": True,
            })

    # System integrations: uni.* platform APIs across page/component source.
    SYSTEM_UNI_APIS = {
        "getLocation": "Location", "chooseLocation": "Location", "openLocation": "Location",
        "getSystemInfo": "SystemInfo", "getNetworkType": "Network",
        "scanCode": "Camera", "chooseImage": "Media", "chooseVideo": "Media",
        "login": "Login", "getUserInfo": "Login", "loginWithHuaweiID": "Login",
        "requestPayment": "Payment", "request": "Network", "downloadFile": "Network", "uploadFile": "Network",
        "createMapContext": "Map", "getRecorderManager": "Audio", "getBackgroundAudioManager": "Audio",
        "push": "Push", "getPushClientId": "Push",
        "navigateTo": "Navigation", "switchTab": "Navigation", "redirectTo": "Navigation",
        "setStorageSync": "Storage", "getStorageSync": "Storage",
    }
    seen_security: set[str] = set()
    for record in records:
        if record["source_set"] == "uni_module":
            continue
        text = _strip_comment_signals(record["text"])
        for api in _uni_api_calls(text):
            category = SYSTEM_UNI_APIS.get(api)
            if not category:
                continue
            symbol = f"{record['path']}:{api}"
            result["system_integrations"].append({
                "kind": f"Uni{category}Api", "symbol": symbol,
                "source_path": record["path"], "module": record["module"], "source_set": record["source_set"],
                "declaration": f"uni.{api}()", "confidence": "high", "review_required": category in {"Camera", "Login", "Payment", "Push"},
            })
        # Native module access heuristic
        for api in _uni_api_calls(text):
            if api.startswith("requireNativePlugin"):
                result["system_integrations"].append({
                    "kind": "NativePlugin", "symbol": f"{record['path']}:nativePlugin",
                    "source_path": record["path"], "module": record["module"], "source_set": record["source_set"],
                    "declaration": "uni.requireNativePlugin", "confidence": "medium", "review_required": True,
                })

    # Platform configs
    integrations, configs = scan_manifest(manifest, records)
    result["system_integrations"].extend(integrations)
    result["platform_configurations"].extend(configs)

    # Dynamic review candidates: conditional compilation and runtime-computed API names.
    for record in records:
        if record["source_set"] == "uni_module":
            continue
        text = _strip_comment_signals(record["text"])
        for m in CONDITIONAL_COMPILE_PATTERN.finditer(text):
            platform = next((g for g in m.groups() if g), "condition")
            result["dynamic_review_candidates"].append({
                "kind": "ConditionalCompilation", "symbol": f"{record['path']}:{platform}",
                "source_path": record["path"], "module": record["module"], "source_set": record["source_set"],
                "declaration": f"#ifdef {platform}", "confidence": "medium", "review_required": True,
            })
        if re.search(r"uni\.\$emit|uni\.on[A-Z]", text):
            result["dynamic_review_candidates"].append({
                "kind": "DynamicApi", "symbol": f"{record['path']}:dynamic",
                "source_path": record["path"], "module": record["module"], "source_set": record["source_set"],
                "declaration": "uni.$emit|uni.on*", "confidence": "medium", "review_required": True,
            })

    # Public API surfaces: exported methods in uni_modules plugin wrappers.
    for record in records:
        if record["source_set"] != "uni_module":
            continue
        text = _strip_comment_signals(record["text"])
        for m in re.finditer(r"export\s+(?:default\s+)?(?:const|function|class)\s+([A-Za-z_]\w*)", text):
            result["public_api_surfaces"].append({
                "kind": "UniModuleExport", "symbol": f"{record['module']}:{m.group(1)}",
                "source_path": record["path"], "module": record["module"], "source_set": "uni_module",
                "declaration": m.group(0), "confidence": "high", "review_required": False,
            })

    # Storage facts
    result["preference_stores"] = parse_preferences(records)
    result["database_schemas"] = parse_database_schemas(records)

    result["entry_points"] = dedupe(result["entry_points"])
    result["background_capabilities"] = dedupe(result["background_capabilities"])
    result["system_integrations"] = dedupe(result["system_integrations"])
    result["platform_configurations"] = dedupe(result["platform_configurations"])
    result["dynamic_review_candidates"] = dedupe(result["dynamic_review_candidates"])
    result["public_api_surfaces"] = dedupe(result["public_api_surfaces"])

    result["storage_presence"] = {
        "database": bool(result["database_schemas"]),
        "preferences": bool(result["preference_stores"]),
    }
    result["summary"] = {
        "entry_points": len(result["entry_points"]),
        "background_capabilities": len(result["background_capabilities"]),
        "system_integrations": len(result["system_integrations"]),
        "platform_configurations": len(result["platform_configurations"]),
        "dynamic_review_candidates": len(result["dynamic_review_candidates"]),
        "public_api_surfaces": len(result["public_api_surfaces"]),
        "databases": len(result["database_schemas"]),
        "preference_stores": len(result["preference_stores"]),
        "warnings": len(result["warnings"]),
    }
    return result


def admitted_files(repo: Path) -> list[dict[str, Any]]:
    """Admit source records used by the inspector, excluding generated dirs."""
    records: list[dict[str, Any]] = []
    for f in collect_source_files(repo):
        rel = str(f.path.relative_to(repo))
        try:
            text = f.path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        records.append({"path": rel, "module": f.module, "source_set": f.source_set})
    records.sort(key=lambda r: r["path"])
    return records


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("uniapp_repo", type=Path)
    parser.add_argument("--project-kind", choices=("auto", "application", "library"), default="auto")
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--artifacts-dir", type=Path)
    parser.add_argument("--conversion-mode", choices=("logical", "direct"), default="logical")
    parser.add_argument("--layered-architecture", choices=("true", "false"), default="true")
    parser.add_argument("--codewiki-required", choices=("true", "false"), default="true")
    args = parser.parse_args()

    input_repo = args.uniapp_repo.expanduser().resolve()
    if not input_repo.is_dir():
        raise SystemExit(f"uniapp_repo is not a directory: {input_repo}")

    effective_repo = resolve_effective_repo(input_repo)
    output_dir = (args.output_dir or effective_repo).expanduser().resolve()
    artifacts_dir = (args.artifacts_dir or effective_repo / "docs" / "uniapp_to_harmony").expanduser().resolve()
    if output_dir == artifacts_dir:
        raise SystemExit("output_dir and artifacts_dir cannot resolve to the same path")
    if any(part in {"build", "generated"} for part in artifacts_dir.parts):
        raise SystemExit("artifacts_dir must not be placed in a generated build directory")

    project_kind = args.project_kind
    if project_kind == "auto":
        # A uniapp repo is an application unless it is explicitly presented as a
        # reusable plugin/published surface. Deterministic source markers decide.
        has_uni_module = (effective_repo / "uni_modules").exists()
        project_kind = "library" if has_uni_module and not (effective_repo / "pages.json").exists() else "application"

    modules = ["app"]
    selected_source_roots = {"app": [str(effective_repo)]}
    warnings: list[dict[str, Any]] = []

    scope: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "input_repository": str(input_repo),
        "effective_source_repo": str(effective_repo),
        # Shared target-side validators and the CodeWiki validator index their
        # repository identity under the Android-era key. Keep it populated so the
        # unchanged scripts resolve the effective root correctly.
        "effective_android_repo": str(effective_repo),
        "source_kind": "uniapp",
        "build_resolution_mode": "static",
        "build_confidence": "high",
        "requested_project_kind": args.project_kind,
        "project_kind": project_kind,
        "selected_modules": modules,
        "module_dependency_graph": {"app": []},
        "requested_variant": "auto",
        "build_configuration": {"kind": "configuration", "requested": "auto"},
        "selected_source_sets": {"app": ["app"]},
        "selected_source_roots": selected_source_roots,
        "modules": [{"id": "app", "directory": str(effective_repo), "kind": "application", "build_system": "uniapp"}],
        "output_dir": str(output_dir),
        "artifacts_dir": str(artifacts_dir),
        "formal_documents": {
            "project_design": str(output_dir / "PROJECT_DESIGN.md"),
            "database_design": str(output_dir / "database_design.md"),
            "preferences_design": str(output_dir / "preferences_design.md"),
        },
        "conversion_mode": args.conversion_mode,
        "packaging_mode": "layered" if args.layered_architecture == "true" else "single-entry",
        "codewiki_required": args.codewiki_required == "true",
        "native_inspection": "automatic",
        "warnings": warnings,
    }
    scope["admitted_files"] = admitted_files(effective_repo)
    inspection = inspect_project(effective_repo, scope)

    scope_path = artifacts_dir / "scope.json"
    inspection_path = artifacts_dir / "inspection.json"
    atomic_write_json(scope_path, scope)
    atomic_write_json(inspection_path, inspection)
    print(json.dumps({
        "scope": str(scope_path),
        "inspection": str(inspection_path),
        "effective_source_repo": str(effective_repo),
        "source_kind": "uniapp",
        "build_resolution_mode": scope["build_resolution_mode"],
        "build_confidence": scope["build_confidence"],
        "project_kind": scope["project_kind"],
        "selected_modules": scope["selected_modules"],
        "selected_source_sets": scope["selected_source_sets"],
        "selected_source_roots": scope["selected_source_roots"],
        "storage_presence": inspection["storage_presence"],
        "conversion_mode": scope["conversion_mode"],
        "packaging_mode": scope["packaging_mode"],
        "codewiki_required": scope["codewiki_required"],
        "summary": inspection["summary"],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
