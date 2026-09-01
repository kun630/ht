#!/usr/bin/env python3
"""Resolve a one-time Android analysis scope and inspect deterministic platform/data surfaces."""

from __future__ import annotations

import argparse
import json
import os
import re
import tempfile
import xml.etree.ElementTree as ET
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

SCHEMA_VERSION = "1.0"
ANDROID_NS = "{http://schemas.android.com/apk/res/android}"
RELEVANT_EXTENSIONS = {
    ".kt", ".java", ".xml", ".gradle", ".kts", ".aidl", ".proto",
    ".c", ".cc", ".cpp", ".h", ".hpp", ".json", ".properties", ".toml",
}
SOURCE_SUFFIXES = {".kt", ".java", ".aidl"}
NATIVE_SUFFIXES = {".c", ".cc", ".cpp", ".h", ".hpp"}
NATIVE_BUILD_FILES = {"CMakeLists.txt", "Android.mk", "Application.mk"}
EXCLUDED_PARTS = {
    ".git", ".gradle", ".idea", ".cxx", "build", "generated", "node_modules",
    "oh_modules", "test", "androidTest", "benchmark", "captures",
}
TEST_SOURCE_SETS = {"test", "androidTest", "benchmark", "testFixtures"}
GENERATED_DOCUMENTS = {"PROJECT_DESIGN.md", "database_design.md", "preferences_design.md"}
HARNESS_MODULE_NAME_PATTERN = re.compile(r"sample|demo|example|playground", re.I)
INTERNAL_PACKAGE_SEGMENTS = {"internal", "impl", "internals"}
PROJECT_DEPENDENCY_PATTERN = re.compile(r"project\s*\(\s*['\"](:[^'\"]+)['\"]\s*\)")

COMPONENT_BASES = {
    "Activity": ("entry_points", "Activity"),
    "AppCompatActivity": ("entry_points", "Activity"),
    "ComponentActivity": ("entry_points", "Activity"),
    "FragmentActivity": ("entry_points", "Activity"),
    "Fragment": ("entry_points", "Fragment"),
    "DialogFragment": ("entry_points", "DialogFlow"),
    "BottomSheetDialogFragment": ("entry_points", "DialogFlow"),
    "Service": ("background_capabilities", "Service"),
    "IntentService": ("background_capabilities", "Service"),
    "JobService": ("background_capabilities", "JobService"),
    "Worker": ("background_capabilities", "Worker"),
    "CoroutineWorker": ("background_capabilities", "Worker"),
    "ListenableWorker": ("background_capabilities", "Worker"),
    "BroadcastReceiver": ("system_integrations", "BroadcastReceiver"),
    "ContentProvider": ("system_integrations", "ContentProvider"),
    "AppWidgetProvider": ("system_integrations", "AppWidget"),
    "TileService": ("system_integrations", "QuickSettingsTile"),
    "AccessibilityService": ("system_integrations", "AccessibilityService"),
    "NotificationListenerService": ("system_integrations", "NotificationListenerService"),
    "VpnService": ("system_integrations", "VpnService"),
    "InputMethodService": ("system_integrations", "InputMethodService"),
    "DeviceAdminReceiver": ("system_integrations", "DeviceAdminReceiver"),
}

PLATFORM_XML_KINDS = {
    "shortcuts.xml": "AppShortcuts",
    "network_security_config.xml": "NetworkSecurityConfiguration",
    "file_paths.xml": "FileProviderPaths",
    "backup_rules.xml": "BackupRules",
    "data_extraction_rules.xml": "DataExtractionRules",
    "widget_info.xml": "AppWidgetConfiguration",
}

DYNAMIC_PATTERNS = {
    "Reflection": re.compile(r"Class\.forName|kotlin\.reflect|\.javaClass\b"),
    "GeneratedRouting": re.compile(r"ARouter|AutoRoute|RouteMap|generated.*route", re.I),
    "FeatureFlag": re.compile(r"FirebaseRemoteConfig|feature[_ ]?flag|experiment", re.I),
    "DynamicReceiver": re.compile(r"\bregisterReceiver\s*\("),
    "DynamicSql": re.compile(r"(?:CREATE|ALTER)\s+TABLE[^\n]*(?:\+|\$\{)", re.I),
}

BACKGROUND_PATTERNS = {
    "WorkScheduling": re.compile(r"\bWorkManager\b|enqueueUniqueWork|PeriodicWorkRequest"),
    "AlarmScheduling": re.compile(r"\bAlarmManager\b"),
    "JobScheduling": re.compile(r"\bJobScheduler\b"),
    "ForegroundExecution": re.compile(r"startForeground\s*\(|FOREGROUND_SERVICE"),
}

SYSTEM_PATTERNS = {
    "Notification": re.compile(r"NotificationCompat|NotificationManager"),
    "BinderIntegration": re.compile(r"\b(?:AIDL|IBinder|Binder)\b"),
    "NativeIntegration": re.compile(r"System\.loadLibrary|external\s+fun|\bnative\s+"),
}

APP_STARTUP_INITIALIZER_PATTERN = re.compile(
    r"class\s+(\w+)\s*(?:\([^)]*\))?\s*:\s*[^\n{]*\bInitializer\s*<"
)

PUBLIC_TOP_LEVEL_KOTLIN = re.compile(
    r"^(?:@[\w.]+(?:\([^)]*\))?\s*)*"
    r"(?:(?:public|open|abstract|sealed|data|final|inline|external|suspend)\s+)*"
    r"(?P<keyword>class|interface|object|fun)\s+(?P<name>\w+)",
    re.M,
)
PUBLIC_TOP_LEVEL_JAVA = re.compile(
    r"^public\s+(?:final\s+|abstract\s+|static\s+)*(?:class|interface|enum)\s+(\w+)",
    re.M,
)

CONSTRAINT_KEYWORDS = {
    "PRIMARY", "FOREIGN", "UNIQUE", "CHECK", "NOT", "NULL", "DEFAULT", "REFERENCES",
    "CONSTRAINT", "COLLATE", "GENERATED", "AUTOINCREMENT",
}


@dataclass(frozen=True)
class Module:
    gradle_path: str
    directory: Path
    kind: str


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


def read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        return path.read_text(encoding="utf-8", errors="replace")


def rel(path: Path, root: Path) -> str:
    return path.resolve().relative_to(root.resolve()).as_posix()


def local_name(value: str) -> str:
    return value.rsplit("}", 1)[-1]


def is_internal_source_path(source_path: str) -> bool:
    return any(part.lower() in INTERNAL_PACKAGE_SEGMENTS for part in Path(source_path).parts)


def attr(element: ET.Element, name: str) -> str | None:
    for key, value in element.attrib.items():
        if local_name(key) == name:
            return value
    return None


def is_android_root(path: Path) -> bool:
    if any((path / name).exists() for name in ("settings.gradle", "settings.gradle.kts")):
        return True
    return any(path.glob("*/src/main/AndroidManifest.xml"))


def find_android_roots(root: Path, max_depth: int = 3) -> list[Path]:
    candidates: set[Path] = set()
    if is_android_root(root):
        candidates.add(root)
    for settings_name in ("settings.gradle", "settings.gradle.kts"):
        for settings in root.rglob(settings_name):
            try:
                depth = len(settings.parent.relative_to(root).parts)
            except ValueError:
                continue
            if depth <= max_depth and not any(part in EXCLUDED_PARTS for part in settings.parts):
                candidates.add(settings.parent)
    return sorted(candidates, key=lambda path: (len(path.parts), str(path)))


def module_path_to_dir(value: str) -> str:
    value = value.strip().strip("'\"")
    if value in {"", ":"}:
        return "."
    return value.lstrip(":").replace(":", "/")


def normalize_module(value: str) -> str:
    value = value.strip()
    if value == "auto":
        return value
    return value if value.startswith(":") else ":" + value.strip("/").replace("/", ":")


def discover_modules(repo: Path) -> list[Module]:
    declared: set[str] = set()
    for name in ("settings.gradle", "settings.gradle.kts"):
        path = repo / name
        if not path.exists():
            continue
        text = read_text(path)
        for match in re.finditer(r"\binclude\s*\((.*?)\)", text, re.S):
            declared.update(re.findall(r"['\"](:[^'\"]+)['\"]", match.group(1)))
        for match in re.finditer(r"\binclude\s+([^\n]+)", text):
            declared.update(re.findall(r"['\"](:[^'\"]+)['\"]", match.group(1)))

    candidates: dict[str, Path] = {
        gradle_path: repo / module_path_to_dir(gradle_path) for gradle_path in declared
    }
    for build_file in repo.rglob("build.gradle*"):
        if any(part in EXCLUDED_PARTS for part in build_file.parts):
            continue
        directory = build_file.parent
        if directory == repo:
            continue
        relative = directory.relative_to(repo).as_posix()
        candidates.setdefault(":" + relative.replace("/", ":"), directory)

    modules: list[Module] = []
    for gradle_path, directory in sorted(candidates.items()):
        if not directory.exists():
            continue
        text = "\n".join(
            read_text(path)
            for path in (directory / "build.gradle", directory / "build.gradle.kts")
            if path.exists()
        )
        if re.search(r"com\.android\.application", text):
            kind = "application"
        elif re.search(r"com\.android\.dynamic-feature", text):
            kind = "dynamic-feature"
        elif re.search(r"com\.android\.library", text):
            kind = "library"
        else:
            kind = "unknown"
        modules.append(Module(gradle_path, directory, kind))

    if not modules:
        for manifest in repo.glob("*/src/main/AndroidManifest.xml"):
            directory = manifest.parents[2]
            relative = directory.relative_to(repo).as_posix()
            modules.append(Module(":" + relative.replace("/", ":"), directory, "unknown"))
    return modules


def root_contains_module(root: Path, requested: str) -> bool:
    if requested.strip() == "auto":
        return True
    parts = [normalize_module(part) for part in requested.split(",") if part.strip()]
    if not parts:
        return True
    discovered = {module.gradle_path for module in discover_modules(root)}
    return any(part in discovered for part in parts)


def resolve_effective_repo(input_repo: Path, requested_module: str) -> Path:
    candidates = find_android_roots(input_repo)
    if not candidates:
        raise SystemExit("No Android Gradle project was found under the selected directory.")
    if is_android_root(input_repo):
        return input_repo
    matching = [candidate for candidate in candidates if root_contains_module(candidate, requested_module)]
    if len(matching) == 1:
        return matching[0]
    if len(candidates) == 1:
        return candidates[0]
    formatted = "\n".join(f"  - {path}" for path in candidates)
    raise SystemExit(
        "Several Android Gradle projects were found. Select a more specific repository or app module:\n"
        + formatted
    )


def declared_dynamic_features(application: Module) -> set[str]:
    text = "\n".join(
        read_text(path)
        for path in (application.directory / "build.gradle", application.directory / "build.gradle.kts")
        if path.exists()
    )
    result: set[str] = set()
    for block in re.findall(r"dynamicFeatures\s*(?:=|\+=)\s*(?:setOf|listOf)?\s*\((.*?)\)", text, re.S):
        result.update(re.findall(r"['\"](:[^'\"]+)['\"]", block))
    for block in re.findall(r"dynamicFeatures\s*(?:=|\+=)\s*\[(.*?)\]", text, re.S):
        result.update(re.findall(r"['\"](:[^'\"]+)['\"]", block))
    for match in re.finditer(r"dynamicFeatures\s*(?:\+=|\.add\s*\()\s*['\"](:[^'\"]+)['\"]", text):
        result.add(match.group(1))
    return result


def select_modules(modules: list[Module], requested: str) -> tuple[list[Module], list[dict[str, Any]]]:
    warnings: list[dict[str, Any]] = []
    requested = normalize_module(requested)
    if requested != "auto":
        applications = [module for module in modules if module.gradle_path == requested]
        if not applications:
            raise SystemExit(f"Requested application module was not found: {requested}")
        if applications[0].kind not in {"application", "unknown"}:
            raise SystemExit(f"Requested module is not an Android application module: {requested}")
    else:
        applications = [module for module in modules if module.kind == "application"]
        if not applications:
            raise SystemExit("No Android application module could be identified.")
        if len(applications) > 1:
            names = ", ".join(module.gradle_path for module in applications)
            raise SystemExit(f"Application scope is ambiguous. Specify --app-module. Candidates: {names}")

    application = applications[0]
    selected = [application]
    declared = declared_dynamic_features(application)
    dynamic_by_path = {module.gradle_path: module for module in modules if module.kind == "dynamic-feature"}
    for path in sorted(declared):
        if path in dynamic_by_path:
            selected.append(dynamic_by_path[path])
        else:
            warnings.append({
                "code": "missing_declared_dynamic_feature",
                "message": f"The application declares a dynamic feature that was not discovered: {path}",
            })
    unassociated = sorted(set(dynamic_by_path) - declared)
    if unassociated:
        warnings.append({
            "code": "unassociated_dynamic_features",
            "message": "Dynamic-feature modules not declared by the selected application were excluded.",
            "modules": unassociated,
        })
    return selected, warnings


def resolve_project_kind(modules: list[Module], requested_kind: str, requested_app_module: str) -> str:
    if requested_kind in {"application", "library"}:
        return requested_kind
    normalized_request = normalize_module(requested_app_module)
    if normalized_request != "auto":
        matching = [module for module in modules if module.gradle_path == normalized_request]
        if matching and matching[0].kind == "library":
            return "library"
        return "application"
    return "application" if any(module.kind == "application" for module in modules) else "library"


def select_library_modules(modules: list[Module], requested: str) -> tuple[list[Module], list[dict[str, Any]]]:
    warnings: list[dict[str, Any]] = []
    requested = requested.strip()
    library_by_path = {module.gradle_path: module for module in modules if module.kind in {"library", "unknown"}}

    if requested != "auto":
        requested_paths = [normalize_module(part) for part in requested.split(",") if part.strip()]
        selected: list[Module] = []
        for path in requested_paths:
            module = library_by_path.get(path)
            if module is None:
                raise SystemExit(f"Requested library module was not found or is not a library module: {path}")
            selected.append(module)
        if not selected:
            raise SystemExit("No library module was resolved from --app-module.")
        return selected, warnings

    candidates = [module for module in modules if module.kind == "library"]
    if not candidates:
        raise SystemExit(
            "No Android library module could be identified. "
            "Specify --app-module explicitly or use --project-kind application."
        )
    harness = [module for module in candidates if HARNESS_MODULE_NAME_PATTERN.search(module.gradle_path)]
    selected = [module for module in candidates if module not in harness]
    if not selected:
        raise SystemExit(
            "Every discovered library module looks like a sample/demo harness. "
            "Specify --app-module explicitly to select the intended module(s)."
        )
    if harness:
        warnings.append({
            "code": "excluded_harness_library_modules",
            "message": "Library modules that appear to be sample/demo harnesses were excluded from automatic selection.",
            "modules": sorted(module.gradle_path for module in harness),
        })
    return selected, warnings


def internal_project_dependencies(module: Module) -> set[str]:
    text = "\n".join(
        read_text(path)
        for path in (module.directory / "build.gradle", module.directory / "build.gradle.kts")
        if path.exists()
    )
    return set(PROJECT_DEPENDENCY_PATTERN.findall(text))


def build_module_dependency_graph(selected: list[Module]) -> dict[str, list[str]]:
    selected_paths = {module.gradle_path for module in selected}
    graph: dict[str, list[str]] = {}
    for module in selected:
        deps = (internal_project_dependencies(module) & selected_paths) - {module.gradle_path}
        graph[module.gradle_path] = sorted(deps)
    return graph


def split_camel(value: str) -> list[str]:
    return [part.lower() for part in re.findall(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+", value)]


def resolve_source_sets(module: Module, variant: str) -> tuple[list[Path], list[dict[str, Any]]]:
    warnings: list[dict[str, Any]] = []
    source_root = module.directory / "src"
    if not source_root.exists():
        return [], warnings
    candidates = [path for path in source_root.iterdir() if path.is_dir()]
    candidates = [
        path for path in candidates
        if path.name not in TEST_SOURCE_SETS
        and not path.name.lower().startswith(("test", "androidtest", "benchmark"))
    ]
    by_lower = {path.name.lower(): path for path in candidates}
    if variant == "auto":
        non_main = sorted(path.name for path in candidates if path.name != "main")
        if non_main:
            warnings.append({
                "code": "variant_union_scope",
                "message": "Auto variant includes all non-test source sets. Mutually exclusive behavior must remain conditional during semantic review.",
                "module": module.gradle_path,
                "source_sets": non_main,
            })
        return sorted(candidates), warnings

    requested = variant.lower()
    selected_names = {"main"}
    if requested in by_lower:
        selected_names.add(requested)
    parts = split_camel(variant)
    for name in by_lower:
        if name == "main":
            continue
        if name in parts or requested.startswith(name) or requested.endswith(name):
            selected_names.add(name)
    selected = [by_lower[name] for name in selected_names if name in by_lower]
    if requested not in by_lower:
        warnings.append({
            "code": "variant_resolution_inferred",
            "message": "The exact variant source set was absent; source-set components were inferred from directory names.",
            "module": module.gradle_path,
            "variant": variant,
            "selected_source_sets": sorted(path.name for path in selected),
        })
    if len(selected) == 1 and selected[0].name == "main":
        warnings.append({
            "code": "variant_components_not_found",
            "message": "No source-set component of the requested variant was found; only main is in scope.",
            "module": module.gradle_path,
            "variant": variant,
        })
    return sorted(selected), warnings


def path_is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def admitted_files(
    repo: Path,
    modules: list[Module],
    source_sets: dict[str, list[Path]],
    artifacts_dir: Path,
    formal_documents: set[Path],
) -> list[dict[str, str]]:
    records: dict[str, dict[str, str]] = {}

    def include(path: Path, module: str, source_set: str) -> None:
        if not path.is_file() or (path.suffix not in RELEVANT_EXTENSIONS and path.name not in NATIVE_BUILD_FILES):
            return
        if any(part in EXCLUDED_PARTS for part in path.parts):
            return
        resolved = path.resolve()
        if path_is_within(resolved, artifacts_dir) or resolved in formal_documents:
            return
        if path.name in GENERATED_DOCUMENTS:
            return
        relative = rel(path, repo)
        records[relative] = {"path": relative, "module": module, "source_set": source_set}

    for name in (
        "settings.gradle", "settings.gradle.kts", "build.gradle", "build.gradle.kts",
        "gradle.properties", "gradle/libs.versions.toml",
    ):
        include(repo / name, "@project", "@project")

    for module in modules:
        for name in ("build.gradle", "build.gradle.kts", "gradle.properties"):
            include(module.directory / name, module.gradle_path, "@module")
        for source_set in source_sets.get(module.gradle_path, []):
            for path in source_set.rglob("*"):
                include(path, module.gradle_path, source_set.name)
        schema_dir = module.directory / "schemas"
        if schema_dir.exists():
            for path in schema_dir.rglob("*.json"):
                include(path, module.gradle_path, "@room-schema")
    return [records[key] for key in sorted(records)]


def item_key(item: dict[str, Any]) -> str:
    return json.dumps(
        [item.get("kind"), item.get("source_path"), item.get("symbol"), item.get("module"), item.get("source_set")],
        ensure_ascii=False,
        sort_keys=True,
    )


def dedupe(items: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for item in items:
        result[item_key(item)] = item
    return [result[key] for key in sorted(result)]


def normalize_declaration(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip()[:800]


def add_surface(
    bucket: list[dict[str, Any]], record: dict[str, str], kind: str, symbol: str,
    declaration: str, confidence: str = "high", review_required: bool = False,
) -> None:
    bucket.append({
        "kind": kind,
        "symbol": symbol,
        "source_path": record["path"],
        "module": record["module"],
        "source_set": record["source_set"],
        "declaration": normalize_declaration(declaration),
        "confidence": confidence,
        "review_required": review_required,
    })


def scan_manifest(path: Path, record: dict[str, str], result: dict[str, list[dict[str, Any]]]) -> None:
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        result["warnings"].append({"code": "manifest_parse_error", "source_path": record["path"], "message": str(exc)})
        return
    component_tags = {"activity", "activity-alias", "service", "receiver", "provider"}
    for element in root.iter():
        tag = local_name(element.tag)
        if tag in component_tags:
            name = element.attrib.get(ANDROID_NS + "name", "<unnamed>")
            exported = element.attrib.get(ANDROID_NS + "exported")
            target = "entry_points" if tag in {"activity", "activity-alias"} else (
                "background_capabilities" if tag == "service" else "system_integrations"
            )
            declaration = ET.tostring(element, encoding="unicode")
            add_surface(result[target], record, f"Manifest{tag.title()}", name, declaration)
            if exported == "true":
                add_surface(result["system_integrations"], record, "ExportedComponent", name, declaration)
            if tag == "provider":
                authorities = element.attrib.get(ANDROID_NS + "authorities", "")
                if name.endswith("InitProvider") or "androidx-startup" in authorities:
                    add_surface(result["system_integrations"], record, "LibraryAutoInitProvider", name, declaration, "medium", True)
            for intent_filter in [child for child in element if local_name(child.tag) == "intent-filter"]:
                actions = [
                    child.attrib.get(ANDROID_NS + "name", "")
                    for child in intent_filter if local_name(child.tag) == "action"
                ]
                categories = [
                    child.attrib.get(ANDROID_NS + "name", "")
                    for child in intent_filter if local_name(child.tag) == "category"
                ]
                data_items = [
                    {local_name(key): value for key, value in child.attrib.items()}
                    for child in intent_filter if local_name(child.tag) == "data"
                ]
                payload = json.dumps({"component": name, "actions": actions, "categories": categories, "data": data_items}, ensure_ascii=False, sort_keys=True)
                if "android.intent.category.LAUNCHER" in categories:
                    kind = "Launcher"
                elif data_items:
                    kind = "DeepLink"
                else:
                    kind = "IntentEntry"
                add_surface(result["entry_points"], record, kind, name, payload)
        elif tag in {"uses-permission", "permission", "uses-feature", "queries"}:
            name = element.attrib.get(ANDROID_NS + "name", tag)
            add_surface(result["platform_configurations"], record, tag, name, ET.tostring(element, encoding="unicode"))


def scan_navigation(path: Path, record: dict[str, str], result: dict[str, list[dict[str, Any]]]) -> None:
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        result["warnings"].append({"code": "navigation_parse_error", "source_path": record["path"], "message": str(exc)})
        return
    for element in root.iter():
        tag = local_name(element.tag)
        if tag in {"fragment", "activity", "dialog", "navigation", "composable"}:
            symbol = attr(element, "id") or attr(element, "name") or tag
            add_surface(result["entry_points"], record, f"Navigation{tag.title()}", symbol, ET.tostring(element, encoding="unicode"))
        elif tag == "deepLink":
            uri = attr(element, "uri") or json.dumps({local_name(key): value for key, value in element.attrib.items()}, sort_keys=True)
            add_surface(result["entry_points"], record, "DeepLink", uri, ET.tostring(element, encoding="unicode"))


def scan_source_surfaces(path: Path, record: dict[str, str], result: dict[str, list[dict[str, Any]]]) -> None:
    if path.suffix in NATIVE_SUFFIXES:
        add_surface(result["system_integrations"], record, "NativeSource", path.name, path.name, "medium", True)
        return
    if path.name in NATIVE_BUILD_FILES:
        add_surface(result["platform_configurations"], record, "NativeBuildConfiguration", path.name, read_text(path)[:800], "medium", True)
        return
    if path.suffix not in SOURCE_SUFFIXES:
        return
    text = read_text(path)
    class_pattern = re.compile(r"\b(class|object)\s+(\w+)[^\n{]*(?::|extends)\s*([^\n{]+)")
    for match in class_pattern.finditer(text):
        name, bases = match.group(2), match.group(3)
        for base, (bucket, kind) in COMPONENT_BASES.items():
            if re.search(rf"\b{re.escape(base)}\b", bases):
                add_surface(result[bucket], record, kind, name, match.group(0))
                break

    for match in re.finditer(r"\b(composable|dialog|navigation)\s*\(\s*(['\"])(.*?)\2", text, re.S):
        add_surface(result["entry_points"], record, f"Compose{match.group(1).title()}", match.group(3), match.group(0))
    for match in re.finditer(r"\b(composable|dialog|navigation)\s*\(([^\n)]*)", text):
        argument = match.group(2).strip()
        if argument and not argument.startswith(("'", '"')):
            add_surface(result["dynamic_review_candidates"], record, "DynamicComposeRoute", path.stem, match.group(0), "medium", True)

    for kind, pattern in BACKGROUND_PATTERNS.items():
        for match in pattern.finditer(text):
            add_surface(result["background_capabilities"], record, kind, f"{path.stem}:{kind}", match.group(0), "medium")
            break
    for kind, pattern in SYSTEM_PATTERNS.items():
        for match in pattern.finditer(text):
            add_surface(result["system_integrations"], record, kind, f"{path.stem}:{kind}", match.group(0), "medium", kind in {"BinderIntegration", "NativeIntegration"})
            break
    for kind, pattern in DYNAMIC_PATTERNS.items():
        for match in pattern.finditer(text):
            add_surface(result["dynamic_review_candidates"], record, kind, f"{path.stem}:{kind}", match.group(0), "medium", True)
            break

    for match in APP_STARTUP_INITIALIZER_PATTERN.finditer(text):
        add_surface(result["system_integrations"], record, "AppStartupInitializer", match.group(1), match.group(0), "medium", True)


def scan_public_api_surface(path: Path, record: dict[str, str], result: dict[str, list[dict[str, Any]]]) -> None:
    if path.suffix == ".aidl":
        add_surface(result["public_api_surfaces"], record, "AidlInterface", path.stem, path.name, "medium")
        return
    if path.suffix not in {".kt", ".java"} or is_internal_source_path(record["path"]):
        return
    text = read_text(path)
    if path.suffix == ".kt":
        for match in PUBLIC_TOP_LEVEL_KOTLIN.finditer(text):
            keyword, name = match.group("keyword"), match.group("name")
            kind = "PublicKotlinFunction" if keyword == "fun" else f"PublicKotlin{keyword.title()}"
            add_surface(result["public_api_surfaces"], record, kind, name, match.group(0), "medium")
    else:
        for match in PUBLIC_TOP_LEVEL_JAVA.finditer(text):
            add_surface(result["public_api_surfaces"], record, "PublicJavaType", match.group(1), match.group(0), "medium")


def scan_platform_xml(path: Path, record: dict[str, str], result: dict[str, list[dict[str, Any]]]) -> None:
    kind = PLATFORM_XML_KINDS.get(path.name)
    if kind:
        add_surface(result["platform_configurations"], record, kind, path.name, read_text(path)[:800])


def strip_identifier(value: str) -> str:
    value = value.strip().strip("`\"'[]")
    return value.split(".")[-1]


def split_top_level(value: str, delimiter: str = ",") -> list[str]:
    parts: list[str] = []
    start = 0
    depth = 0
    quote: str | None = None
    escape = False
    for index, char in enumerate(value):
        if escape:
            escape = False
            continue
        if char == "\\":
            escape = True
            continue
        if quote:
            if char == quote:
                quote = None
            continue
        if char in {"'", '"', "`"}:
            quote = char
            continue
        if char == "(":
            depth += 1
        elif char == ")":
            depth = max(0, depth - 1)
        elif char == delimiter and depth == 0:
            parts.append(value[start:index].strip())
            start = index + 1
    tail = value[start:].strip()
    if tail:
        parts.append(tail)
    return parts


def find_balanced(value: str, start: int, opening: str = "(", closing: str = ")") -> tuple[str, int] | None:
    if start >= len(value) or value[start] != opening:
        return None
    depth = 0
    quote: str | None = None
    escape = False
    for index in range(start, len(value)):
        char = value[index]
        if escape:
            escape = False
            continue
        if char == "\\":
            escape = True
            continue
        if quote:
            if char == quote:
                quote = None
            continue
        if char in {"'", '"', "`"}:
            quote = char
            continue
        if char == opening:
            depth += 1
        elif char == closing:
            depth -= 1
            if depth == 0:
                return value[start + 1:index], index + 1
    return None


def extract_create_table_statements(text: str) -> list[str]:
    statements: list[str] = []
    pattern = re.compile(r"CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+[^\s(]+\s*\(", re.I)
    for match in pattern.finditer(text):
        open_index = text.find("(", match.start())
        balanced = find_balanced(text, open_index)
        if balanced:
            body, end = balanced
            statements.append(text[match.start():end])
    return statements


def canonical_constraint_tokens(fragment: str) -> list[str]:
    upper = re.sub(r"\s+", " ", fragment).strip().upper()
    result: list[str] = []
    if re.search(r"\bNOT\s+NULL\b", upper):
        result.append("NOT NULL")
    if re.search(r"\bAUTOINCREMENT\b", upper):
        result.append("AUTO_INCREMENT")
    if re.search(r"\bUNIQUE\b", upper):
        result.append("UNIQUE")
    default = re.search(r"\bDEFAULT\s+((?:\([^)]*\))|(?:'[^']*')|(?:\"[^\"]*\")|[^\s,]+)", fragment, re.I)
    if default:
        result.append("DEFAULT " + re.sub(r"\s+", " ", default.group(1)).strip())
    check = re.search(r"\bCHECK\s*(\([^)]*\))", fragment, re.I | re.S)
    if check:
        result.append("CHECK " + re.sub(r"\s+", " ", check.group(1)).strip())
    collate = re.search(r"\bCOLLATE\s+(\w+)", fragment, re.I)
    if collate:
        result.append("COLLATE " + collate.group(1).upper())
    return result


def parse_create_table(statement: str, source_path: str, confidence: str) -> dict[str, Any] | None:
    header = re.match(r"CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+([^\s(]+)\s*\(", statement, re.I)
    if not header:
        return None
    table_name = strip_identifier(header.group(1))
    open_index = statement.find("(", header.start())
    balanced = find_balanced(statement, open_index)
    if not balanced:
        return None
    body, _ = balanced
    fragments = split_top_level(body)
    columns: dict[str, dict[str, Any]] = {}
    table_constraints: list[str] = []
    pending_primary: set[str] = set()
    pending_foreign: list[tuple[list[str], str, list[str], list[str]]] = []

    for fragment in fragments:
        cleaned = re.sub(r"[\"']\s*\+\s*[\"']", "", fragment).strip()
        if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in {"\"", "'"}:
            cleaned = cleaned[1:-1].strip()
        upper = cleaned.upper()
        if upper.startswith(("PRIMARY KEY", "CONSTRAINT")) and "PRIMARY KEY" in upper:
            match = re.search(r"PRIMARY\s+KEY\s*\(([^)]*)\)", cleaned, re.I)
            if match:
                pending_primary.update(strip_identifier(item) for item in split_top_level(match.group(1)))
            continue
        if upper.startswith(("FOREIGN KEY", "CONSTRAINT")) and "FOREIGN KEY" in upper:
            match = re.search(
                r"FOREIGN\s+KEY\s*\(([^)]*)\)\s+REFERENCES\s+([^\s(]+)\s*\(([^)]*)\)(.*)",
                cleaned,
                re.I | re.S,
            )
            if match:
                child = [strip_identifier(item) for item in split_top_level(match.group(1))]
                parent_table = strip_identifier(match.group(2))
                parent = [strip_identifier(item) for item in split_top_level(match.group(3))]
                actions: list[str] = []
                for action_name in ("DELETE", "UPDATE"):
                    action = re.search(rf"ON\s+{action_name}\s+(CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)", match.group(4), re.I)
                    if action:
                        normalized_action = re.sub(r'\s+', ' ', action.group(1)).upper()
                        actions.append(f"ON {action_name} {normalized_action}")
                pending_foreign.append((child, parent_table, parent, actions))
            continue
        if upper.startswith(("UNIQUE", "CHECK")):
            table_constraints.append(re.sub(r"\s+", " ", cleaned))
            continue

        tokens = re.findall(r"`[^`]+`|\[[^]]+\]|\"[^\"]+\"|'[^']+'|\S+", cleaned)
        if not tokens:
            continue
        name = strip_identifier(tokens[0])
        type_tokens: list[str] = []
        for token in tokens[1:]:
            if token.upper().strip("(,") in CONSTRAINT_KEYWORDS:
                break
            type_tokens.append(token.strip(","))
        column_type = " ".join(type_tokens).strip() or "UNKNOWN"
        key = "PK" if re.search(r"\bPRIMARY\s+KEY\b", cleaned, re.I) else ""
        reference = re.search(r"\bREFERENCES\s+([^\s(]+)\s*\(([^)]*)\)", cleaned, re.I)
        if reference:
            parent_table = strip_identifier(reference.group(1))
            parent_column = strip_identifier(split_top_level(reference.group(2))[0])
            key = f"FK -> {parent_table}.{parent_column}" if not key else f"{key}, FK -> {parent_table}.{parent_column}"
        constraints = canonical_constraint_tokens(cleaned)
        for action_name in ("DELETE", "UPDATE"):
            action = re.search(rf"ON\s+{action_name}\s+(CASCADE|RESTRICT|SET\s+NULL|SET\s+DEFAULT|NO\s+ACTION)", cleaned, re.I)
            if action:
                normalized_action = re.sub(r'\s+', ' ', action.group(1)).upper()
                constraints.append(f"ON {action_name} {normalized_action}")
        columns[name] = {
            "field": name,
            "type": column_type,
            "key": key,
            "constraints": list(dict.fromkeys(constraints)),
            "source_path": source_path,
            "confidence": confidence,
        }

    for name in pending_primary:
        if name in columns:
            columns[name]["key"] = "PK" if not columns[name]["key"] else columns[name]["key"]
    for child_columns, parent_table, parent_columns, actions in pending_foreign:
        for index, child in enumerate(child_columns):
            if child not in columns:
                continue
            parent = parent_columns[index] if index < len(parent_columns) else parent_columns[0]
            fk = f"FK -> {parent_table}.{parent}"
            columns[child]["key"] = fk if not columns[child]["key"] else f"{columns[child]['key']}, {fk}"
            columns[child]["constraints"] = list(dict.fromkeys(columns[child]["constraints"] + actions))

    for column in columns.values():
        key_value = str(column.get("key", ""))
        components = re.findall(r"PK|FK\s*->\s*[^,]+", key_value, re.I)
        unique_components: list[str] = []
        for component in components:
            normalized = re.sub(r"\s+", " ", component).strip()
            if normalized.upper() not in {value.upper() for value in unique_components}:
                unique_components.append(normalized)
        column["key"] = ", ".join(unique_components)

    return {
        "name": table_name,
        "source_path": source_path,
        "confidence": confidence,
        "columns": list(columns.values()),
        "table_constraints": table_constraints,
    }


def parse_room_exported_schema(path: Path, record: dict[str, str]) -> tuple[str, int, list[dict[str, Any]]] | None:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    database = raw.get("database") if isinstance(raw, dict) else None
    if not isinstance(database, dict) or not isinstance(database.get("entities"), list):
        return None
    version = database.get("version")
    if not isinstance(version, int):
        try:
            version = int(path.stem)
        except ValueError:
            version = 0
    db_name = (path.parent.name.split(".")[-1] if path.parent.name else "RoomDatabase")
    tables: list[dict[str, Any]] = []
    for entity in database.get("entities", []):
        if not isinstance(entity, dict):
            continue
        table_name = str(entity.get("tableName") or entity.get("entityName") or "unknown")
        create_sql = str(entity.get("createSql") or "")
        parsed = parse_create_table(create_sql, record["path"], "authoritative") if create_sql else None
        if parsed:
            parsed["name"] = table_name
            table = parsed
        else:
            primary = entity.get("primaryKey") if isinstance(entity.get("primaryKey"), dict) else {}
            primary_columns = set(primary.get("columnNames") or [])
            columns = []
            for field in entity.get("fields", []):
                if not isinstance(field, dict):
                    continue
                column_name = str(field.get("columnName") or field.get("fieldPath") or "")
                if not column_name:
                    continue
                constraints: list[str] = []
                if field.get("notNull") is True:
                    constraints.append("NOT NULL")
                if field.get("defaultValue") is not None:
                    constraints.append(f"DEFAULT {field['defaultValue']}")
                columns.append({
                    "field": column_name,
                    "type": str(field.get("affinity") or "UNKNOWN"),
                    "key": "PK" if column_name in primary_columns else "",
                    "constraints": constraints,
                    "source_path": record["path"],
                    "confidence": "authoritative",
                })
            table = {
                "name": table_name,
                "source_path": record["path"],
                "confidence": "authoritative",
                "columns": columns,
                "table_constraints": [],
            }

        by_field = {column["field"]: column for column in table["columns"]}
        for foreign in entity.get("foreignKeys", []):
            if not isinstance(foreign, dict):
                continue
            children = foreign.get("columnNames") or foreign.get("columns") or []
            parents = foreign.get("referenceColumnNames") or foreign.get("referencedColumns") or []
            parent_table = str(foreign.get("referenceTable") or foreign.get("table") or "")
            for index, child in enumerate(children):
                if child not in by_field or not parent_table:
                    continue
                parent = parents[index] if index < len(parents) else (parents[0] if parents else "")
                fk = f"FK -> {parent_table}.{parent}" if parent else f"FK -> {parent_table}"
                by_field[child]["key"] = fk if not by_field[child]["key"] else f"{by_field[child]['key']}, {fk}"
                for action_key, label in (("onDelete", "ON DELETE"), ("onUpdate", "ON UPDATE")):
                    action = foreign.get(action_key)
                    if action and str(action).upper() != "NO ACTION":
                        by_field[child]["constraints"].append(f"{label} {str(action).replace('_', ' ').upper()}")
        for index in entity.get("indices", []):
            if not isinstance(index, dict) or index.get("unique") is not True:
                continue
            names = index.get("columnNames") or index.get("columns") or []
            label = "UNIQUE" if len(names) == 1 else "UNIQUE INDEX(" + ", ".join(map(str, names)) + ")"
            for name in names:
                if name in by_field:
                    by_field[name]["constraints"].append(label)
        for column in table["columns"]:
            column["constraints"] = list(dict.fromkeys(column["constraints"]))
            components = re.findall(r"PK|FK\s*->\s*[^,]+", str(column.get("key", "")), re.I)
            unique_components: list[str] = []
            for component in components:
                normalized = re.sub(r"\s+", " ", component).strip()
                if normalized.upper() not in {value.upper() for value in unique_components}:
                    unique_components.append(normalized)
            column["key"] = ", ".join(unique_components)
        tables.append(table)
    return db_name, version, tables


def string_array(value: str) -> list[str]:
    return re.findall(r"['\"]([^'\"]+)['\"]", value)


def constant_name(value: str) -> str:
    value = value.strip()
    value = re.sub(r"::class(?:\.java)?", "", value)
    return value.split(".")[-1].strip()


def build_room_entity_database_map(source_texts: dict[str, str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for text in source_texts.values():
        for match in re.finditer(r"@Database\s*\(", text):
            balanced = find_balanced(text, text.find("(", match.start()))
            if not balanced:
                continue
            params, end = balanced
            class_match = re.search(r"(?:abstract\s+)?class\s+(\w+)", text[end:end + 800])
            if not class_match:
                continue
            database_name = class_match.group(1)
            entities_match = re.search(r"entities\s*=\s*(?:arrayOf\s*\(|\[)(.*?)(?:\)|\])", params, re.S)
            if not entities_match:
                continue
            for entity in re.findall(r"(\w+)\s*::\s*class", entities_match.group(1)):
                mapping[entity] = database_name
    return mapping


def extract_annotation_calls(value: str, name: str) -> list[str]:
    result: list[str] = []
    pattern = re.compile(rf"\b{re.escape(name)}\s*\(")
    for match in pattern.finditer(value):
        start = value.find("(", match.start())
        balanced = find_balanced(value, start)
        if balanced:
            result.append(balanced[0])
    return result



def build_room_entity_table_map(source_texts: dict[str, str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for text in source_texts.values():
        for match in re.finditer(r"@Entity\b", text):
            cursor = match.end()
            while cursor < len(text) and text[cursor].isspace():
                cursor += 1
            params = ""
            annotation_end = cursor
            if cursor < len(text) and text[cursor] == "(":
                balanced = find_balanced(text, cursor)
                if not balanced:
                    continue
                params, annotation_end = balanced
            class_match = re.search(r"(?:data\s+)?class\s+(\w+)", text[annotation_end:annotation_end + 4000])
            if not class_match:
                continue
            class_name = class_match.group(1)
            table_match = re.search(r"tableName\s*=\s*['\"]([^'\"]+)['\"]", params)
            mapping[class_name] = table_match.group(1) if table_match else class_name
    return mapping

def parse_room_source_entities(source_texts: dict[str, str], records: dict[str, dict[str, str]]) -> list[dict[str, Any]]:
    database_map = build_room_entity_database_map(source_texts)
    entity_table_map = build_room_entity_table_map(source_texts)
    databases: dict[str, dict[str, Any]] = {}
    for source_path, text in source_texts.items():
        record = records[source_path]
        for match in re.finditer(r"@Entity\b", text):
            start_after = match.end()
            while start_after < len(text) and text[start_after].isspace():
                start_after += 1
            params = ""
            annotation_end = start_after
            if start_after < len(text) and text[start_after] == "(":
                balanced = find_balanced(text, start_after)
                if not balanced:
                    continue
                params, annotation_end = balanced
            class_match = re.search(r"(?:data\s+)?class\s+(\w+)", text[annotation_end:annotation_end + 4000])
            if not class_match:
                continue
            class_name = class_match.group(1)
            class_pos = annotation_end + class_match.start()
            class_end = annotation_end + class_match.end()
            snippet_end = min(len(text), class_end + 12000)
            cursor = class_end
            while cursor < len(text) and text[cursor].isspace():
                cursor += 1
            constructor = ""
            if cursor < len(text) and text[cursor] == "(":
                constructor_balanced = find_balanced(text, cursor)
                if constructor_balanced:
                    constructor, cursor = constructor_balanced
            while cursor < len(text) and text[cursor].isspace():
                cursor += 1
            body = ""
            brace = text.find("{", cursor, snippet_end)
            if brace != -1:
                body_balanced = find_balanced(text, brace, "{", "}")
                if body_balanced:
                    body, snippet_end = body_balanced
            snippet = constructor + "\n" + body

            table_match = re.search(r"tableName\s*=\s*['\"]([^'\"]+)['\"]", params)
            table_name = table_match.group(1) if table_match else class_name
            primary_keys_match = re.search(r"primaryKeys\s*=\s*(?:arrayOf\s*\(|\[)(.*?)(?:\)|\])", params, re.S)
            primary_keys = set(string_array(primary_keys_match.group(1))) if primary_keys_match else set()

            foreign_by_child: dict[str, tuple[str, str, list[str]]] = {}
            for foreign_params in extract_annotation_calls(params, "ForeignKey"):
                entity_match = re.search(r"entity\s*=\s*([^,]+)", foreign_params)
                parent_columns_match = re.search(r"parentColumns\s*=\s*(?:arrayOf\s*\(|\[)(.*?)(?:\)|\])", foreign_params, re.S)
                child_columns_match = re.search(r"childColumns\s*=\s*(?:arrayOf\s*\(|\[)(.*?)(?:\)|\])", foreign_params, re.S)
                if not entity_match or not parent_columns_match or not child_columns_match:
                    continue
                parent_entity = constant_name(entity_match.group(1))
                parent_table = entity_table_map.get(parent_entity, parent_entity)
                parent_columns = string_array(parent_columns_match.group(1))
                child_columns = string_array(child_columns_match.group(1))
                actions: list[str] = []
                for parameter, label in (("onDelete", "ON DELETE"), ("onUpdate", "ON UPDATE")):
                    action = re.search(rf"{parameter}\s*=\s*(?:ForeignKey\.)?(\w+)", foreign_params)
                    if action and action.group(1).upper() != "NO_ACTION":
                        actions.append(f"{label} {action.group(1).replace('_', ' ').upper()}")
                for index, child in enumerate(child_columns):
                    parent = parent_columns[index] if index < len(parent_columns) else (parent_columns[0] if parent_columns else "")
                    foreign_by_child[child] = (parent_table, parent, actions)

            unique_columns: dict[str, str] = {}
            for index_params in extract_annotation_calls(params, "Index"):
                unique = re.search(r"unique\s*=\s*true", index_params, re.I) is not None
                values_match = re.search(r"(?:value|columns)\s*=\s*(?:arrayOf\s*\(|\[)(.*?)(?:\)|\])", index_params, re.S)
                if not unique or not values_match:
                    continue
                names = string_array(values_match.group(1))
                label = "UNIQUE" if len(names) == 1 else "UNIQUE INDEX(" + ", ".join(names) + ")"
                for name in names:
                    unique_columns[name] = label

            property_pattern = re.compile(
                r"((?:@[A-Za-z_][\w.]*\s*(?:\([^)]*\))?\s*)*)"
                r"(?:private\s+|protected\s+|public\s+|internal\s+)?"
                r"(?:val|var)\s+(\w+)\s*:\s*([A-Za-z_][\w.?<>, ]*)",
                re.S,
            )
            columns: list[dict[str, Any]] = []
            seen_fields: set[str] = set()
            for prop in property_pattern.finditer(snippet):
                annotations, field_name, field_type = prop.group(1), prop.group(2), re.sub(r"\s+", " ", prop.group(3)).strip().rstrip(",").rstrip(",")
                column_match = re.search(r"@ColumnInfo\s*\([^)]*name\s*=\s*['\"]([^'\"]+)['\"]", annotations, re.S)
                column_name = column_match.group(1) if column_match else field_name
                if column_name in seen_fields:
                    continue
                seen_fields.add(column_name)
                is_primary = bool(re.search(r"@PrimaryKey\b", annotations)) or column_name in primary_keys or field_name in primary_keys
                constraints: list[str] = []
                if not field_type.rstrip().endswith("?"):
                    constraints.append("NOT NULL")
                default_match = re.search(r"@ColumnInfo\s*\([^)]*defaultValue\s*=\s*['\"]([^'\"]*)['\"]", annotations, re.S)
                if default_match:
                    constraints.append("DEFAULT " + default_match.group(1))
                if re.search(r"@PrimaryKey\s*\([^)]*autoGenerate\s*=\s*true", annotations, re.S):
                    constraints.append("AUTO_INCREMENT")
                if column_name in unique_columns or field_name in unique_columns:
                    constraints.append(unique_columns.get(column_name) or unique_columns[field_name])
                key = "PK" if is_primary else ""
                fk = foreign_by_child.get(column_name) or foreign_by_child.get(field_name)
                if fk:
                    parent_table, parent_column, actions = fk
                    label = f"FK -> {parent_table}.{parent_column}" if parent_column else f"FK -> {parent_table}"
                    key = label if not key else f"{key}, {label}"
                    constraints.extend(actions)
                columns.append({
                    "field": column_name,
                    "type": field_type,
                    "key": key,
                    "constraints": list(dict.fromkeys(constraints)),
                    "source_path": source_path,
                    "confidence": "probable",
                })

            database_name = database_map.get(class_name, "RoomDatabase")
            database = databases.setdefault(database_name, {
                "name": database_name,
                "source_kind": "room_annotations",
                "confidence": "probable",
                "sources": [],
                "tables": [],
            })
            database["sources"].append(source_path)
            database["tables"].append({
                "name": table_name,
                "source_path": source_path,
                "confidence": "probable",
                "columns": columns,
                "table_constraints": [],
            })
    for database in databases.values():
        database["sources"] = sorted(set(database["sources"]))
    return list(databases.values())


def parse_sqlite_databases(source_texts: dict[str, str]) -> list[dict[str, Any]]:
    databases: dict[str, dict[str, Any]] = {}
    for source_path, text in source_texts.items():
        statements = extract_create_table_statements(text)
        if not statements:
            continue
        class_match = re.search(r"class\s+(\w+)\s*(?:\([^)]*\))?\s*(?::|extends)\s*[^\n{]*SQLiteOpenHelper", text)
        database_name = class_match.group(1) if class_match else Path(source_path).stem
        database = databases.setdefault(database_name, {
            "name": database_name,
            "source_kind": "sqlite_ddl",
            "confidence": "probable",
            "sources": [],
            "tables": [],
        })
        database["sources"].append(source_path)
        for statement in statements:
            table = parse_create_table(statement, source_path, "probable")
            if table:
                database["tables"].append(table)
    for database in databases.values():
        database["sources"] = sorted(set(database["sources"]))
    return list(databases.values())


def source_class_fields(text: str) -> list[dict[str, Any]]:
    fields: list[dict[str, Any]] = []
    seen: set[str] = set()
    kotlin = re.compile(r"(?:val|var)\s+(\w+)\s*:\s*([A-Za-z_][\w.?<>, ]*)")
    java = re.compile(r"(?:private|protected|public)?\s*([A-Za-z_][\w.?<>,\[\] ]*)\s+(\w+)\s*(?:=|;)")
    for match in kotlin.finditer(text):
        name, field_type = match.group(1), re.sub(r"\s+", " ", match.group(2)).strip()
        if name not in seen:
            seen.add(name)
            fields.append({"field": name, "type": field_type, "key": "", "constraints": ["NOT NULL"] if not field_type.endswith("?") else []})
    for match in java.finditer(text):
        field_type, name = re.sub(r"\s+", " ", match.group(1)).strip(), match.group(2)
        if name not in seen and name not in {"serialVersionUID"}:
            seen.add(name)
            fields.append({"field": name, "type": field_type, "key": "", "constraints": []})
    return fields


def parse_litepal(repo: Path, records: dict[str, dict[str, str]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    databases: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    source_lookup: dict[str, Path] = {}
    for source_path in records:
        path = repo / source_path
        if path.suffix in {".kt", ".java"}:
            source_lookup[path.stem] = path
    for source_path, record in records.items():
        path = repo / source_path
        if path.name != "litepal.xml":
            continue
        try:
            root = ET.parse(path).getroot()
        except ET.ParseError as exc:
            warnings.append({"code": "litepal_parse_error", "source_path": source_path, "message": str(exc)})
            continue
        database_name = next((element.attrib.get("value") for element in root.iter() if local_name(element.tag) == "dbname"), None) or "LitePalDatabase"
        database: dict[str, Any] = {
            "name": database_name,
            "source_kind": "litepal",
            "confidence": "probable",
            "sources": [source_path],
            "tables": [],
        }
        for element in root.iter():
            if local_name(element.tag) != "mapping":
                continue
            qualified = element.attrib.get("class") or ""
            class_name = qualified.split(".")[-1]
            model_path = source_lookup.get(class_name)
            columns: list[dict[str, Any]] = []
            table_source = source_path
            if model_path:
                model_text = read_text(model_path)
                table_source = rel(model_path, repo)
                for field in source_class_fields(model_text):
                    field.update({"source_path": table_source, "confidence": "probable"})
                    columns.append(field)
            else:
                warnings.append({
                    "code": "litepal_model_missing",
                    "source_path": source_path,
                    "message": f"The LitePal model class could not be located: {qualified}",
                })
            if not any(column["field"].lower() == "id" for column in columns):
                columns.insert(0, {
                    "field": "id",
                    "type": "INTEGER",
                    "key": "PK",
                    "constraints": ["AUTO_INCREMENT"],
                    "source_path": source_path,
                    "confidence": "review_required",
                })
                warnings.append({
                    "code": "litepal_implicit_id_review",
                    "source_path": source_path,
                    "message": f"An implicit LitePal id was added for review: {class_name}",
                })
            database["tables"].append({
                "name": class_name,
                "source_path": table_source,
                "confidence": "probable",
                "columns": columns,
                "table_constraints": [],
            })
        databases.append(database)
    return databases, warnings


def merge_database_schemas(databases: list[dict[str, Any]]) -> list[dict[str, Any]]:
    priority = {"authoritative": 3, "probable": 2, "review_required": 1}
    merged: dict[str, dict[str, Any]] = {}
    for database in databases:
        name = database["name"]
        current = merged.get(name)
        if current is None or priority.get(database.get("confidence", "review_required"), 0) > priority.get(current.get("confidence", "review_required"), 0):
            merged[name] = database
            continue
        if current.get("confidence") == database.get("confidence"):
            table_names = {table["name"] for table in current.get("tables", [])}
            current["sources"] = sorted(set(current.get("sources", []) + database.get("sources", [])))
            for table in database.get("tables", []):
                if table["name"] not in table_names:
                    current.setdefault("tables", []).append(table)
    for database in merged.values():
        database["tables"] = sorted(database.get("tables", []), key=lambda item: item["name"])
        for table in database["tables"]:
            table["columns"] = list(table.get("columns", []))
    return [merged[key] for key in sorted(merged)]


def parse_preferences(source_texts: dict[str, str], records: dict[str, dict[str, str]]) -> list[dict[str, Any]]:
    stores: dict[str, dict[str, Any]] = {}

    def ensure_store(name: str, source_path: str, kind: str, confidence: str) -> dict[str, Any]:
        store = stores.setdefault(name, {"name": name, "kind": kind, "confidence": confidence, "sources": [], "keys": []})
        store["sources"].append(source_path)
        return store

    for source_path, text in source_texts.items():
        record = records[source_path]
        store_names = re.findall(r"getSharedPreferences\s*\(\s*['\"]([^'\"]+)['\"]", text)
        if re.search(r"PreferenceManager\.getDefaultSharedPreferences", text):
            store_names.append("defaultSharedPreferences")
        literal_store = store_names[0] if len(set(store_names)) == 1 else None

        shared_pattern = re.compile(
            r"\b(get|put)(StringSet|String|Int|Long|Boolean|Float)\s*\(\s*['\"]([^'\"]+)['\"]\s*(?:,\s*([^)]*))?\)",
            re.S,
        )
        for match in shared_pattern.finditer(text):
            operation, value_type, key, second = match.groups()
            store_name = literal_store or f"@unresolved:{source_path}"
            confidence = "authoritative" if literal_store else "review_required"
            store = ensure_store(store_name, source_path, "SharedPreferences", confidence)
            default = ""
            if operation == "get" and second:
                default = normalize_declaration(second.split(",", 1)[0])
            store["keys"].append({
                "key": key,
                "type": value_type,
                "default": default,
                "source_path": source_path,
                "confidence": confidence,
            })

        data_store_pattern = re.compile(r"(string|int|long|boolean|float|double|stringSet)PreferencesKey\s*\(\s*['\"]([^'\"]+)['\"]\s*\)", re.I)
        for match in data_store_pattern.finditer(text):
            value_type, key = match.group(1), match.group(2)
            store = ensure_store("PreferencesDataStore", source_path, "DataStore", "authoritative")
            store["keys"].append({
                "key": key,
                "type": value_type,
                "default": "",
                "source_path": source_path,
                "confidence": "authoritative",
            })

        mmkv_pattern = re.compile(r"\b(?:encode|decodeString|decodeInt|decodeLong|decodeBool|decodeFloat|decodeDouble)\s*\(\s*['\"]([^'\"]+)['\"]", re.I)
        for match in mmkv_pattern.finditer(text):
            call = match.group(0).split("(", 1)[0]
            key = match.group(1)
            inferred_type = "String"
            for suffix, value_type in (("Int", "Int"), ("Long", "Long"), ("Bool", "Boolean"), ("Float", "Float"), ("Double", "Double")):
                if suffix.lower() in call.lower():
                    inferred_type = value_type
            store = ensure_store("MMKV", source_path, "MMKV", "authoritative")
            store["keys"].append({
                "key": key,
                "type": inferred_type,
                "default": "",
                "source_path": source_path,
                "confidence": "authoritative",
            })

    for store in stores.values():
        unique: dict[str, dict[str, Any]] = {}
        for item in store["keys"]:
            current = unique.get(item["key"])
            if current is None or (not current.get("default") and item.get("default")):
                unique[item["key"]] = item
        store["keys"] = [unique[key] for key in sorted(unique)]
        store["sources"] = sorted(set(store["sources"]))
    return [stores[key] for key in sorted(stores)]

def inspect_project(scope: dict[str, Any]) -> dict[str, Any]:
    repo = Path(scope["effective_android_repo"]).resolve()
    records_list = scope.get("admitted_files", [])
    records = {item["path"]: item for item in records_list}
    result: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "project": {
            "effective_android_repo": str(repo),
            "selected_modules": scope["selected_modules"],
            "requested_variant": scope["requested_variant"],
            "selected_source_sets": scope["selected_source_sets"],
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
    project_kind = result["project"]["project_kind"]

    source_texts: dict[str, str] = {}
    for source_path, record in records.items():
        path = repo / source_path
        if path.suffix in SOURCE_SUFFIXES:
            source_texts[source_path] = read_text(path)
        if path.name == "AndroidManifest.xml":
            scan_manifest(path, record, result)
        elif path.suffix == ".xml" and "/res/navigation/" in f"/{source_path}":
            scan_navigation(path, record, result)
        elif path.suffix == ".xml":
            scan_platform_xml(path, record, result)
        if path.suffix in SOURCE_SUFFIXES | NATIVE_SUFFIXES or path.name in NATIVE_BUILD_FILES:
            scan_source_surfaces(path, record, result)
        if project_kind == "library" and path.suffix in SOURCE_SUFFIXES:
            scan_public_api_surface(path, record, result)

    room_versions: dict[str, tuple[int, dict[str, Any]]] = {}
    for source_path, record in records.items():
        path = repo / source_path
        if path.suffix != ".json" or record.get("source_set") != "@room-schema":
            continue
        parsed = parse_room_exported_schema(path, record)
        if not parsed:
            continue
        database_name, version, tables = parsed
        database = {
            "name": database_name,
            "source_kind": "room_exported_schema",
            "confidence": "authoritative",
            "version": version,
            "sources": [source_path],
            "tables": tables,
        }
        if database_name not in room_versions or version > room_versions[database_name][0]:
            room_versions[database_name] = (version, database)

    database_candidates = [value[1] for value in room_versions.values()]
    room_source = parse_room_source_entities(source_texts, records)
    exported_names = {database["name"] for database in database_candidates}
    database_candidates.extend(database for database in room_source if database["name"] not in exported_names)
    database_candidates.extend(parse_sqlite_databases(source_texts))
    litepal, litepal_warnings = parse_litepal(repo, records)
    database_candidates.extend(litepal)
    result["warnings"].extend(litepal_warnings)
    result["database_schemas"] = merge_database_schemas(database_candidates)
    result["preference_stores"] = parse_preferences(source_texts, records)

    for key in (
        "entry_points", "background_capabilities", "system_integrations",
        "platform_configurations", "dynamic_review_candidates", "public_api_surfaces",
    ):
        result[key] = dedupe(result[key])

    for database in result["database_schemas"]:
        for table in database.get("tables", []):
            columns = table.get("columns", [])
            if columns and not any("PK" in str(column.get("key", "")).upper() for column in columns):
                result["warnings"].append({
                    "code": "database_primary_key_not_recovered",
                    "database": database["name"],
                    "table": table["name"],
                    "source_path": table.get("source_path"),
                    "message": "No primary key was recovered. Review CodeWiki or source before completing database_design.md.",
                })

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


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("android_repo", type=Path)
    parser.add_argument("--app-module", default="auto")
    parser.add_argument("--project-kind", choices=("auto", "application", "library"), default="auto")
    parser.add_argument("--variant", default="auto")
    parser.add_argument("--output-dir", type=Path)
    parser.add_argument("--artifacts-dir", type=Path)
    parser.add_argument("--conversion-mode", choices=("logical", "direct"), default="logical")
    parser.add_argument("--layered-architecture", choices=("true", "false"), default="true")
    parser.add_argument("--codewiki-required", choices=("true", "false"), default="true")
    args = parser.parse_args()

    input_repo = args.android_repo.expanduser().resolve()
    if not input_repo.is_dir():
        raise SystemExit(f"android_repo is not a directory: {input_repo}")

    effective_repo = resolve_effective_repo(input_repo, args.app_module)
    output_dir = (args.output_dir or effective_repo).expanduser().resolve()
    artifacts_dir = (args.artifacts_dir or effective_repo / "docs" / "android_to_harmony").expanduser().resolve()
    if output_dir == artifacts_dir:
        raise SystemExit("output_dir and artifacts_dir cannot resolve to the same path")
    if any(part in {"build", "generated"} for part in artifacts_dir.parts):
        raise SystemExit("artifacts_dir must not be placed in a generated build directory")

    formal_documents = {
        (output_dir / "PROJECT_DESIGN.md").resolve(),
        (output_dir / "database_design.md").resolve(),
        (output_dir / "preferences_design.md").resolve(),
    }

    modules = discover_modules(effective_repo)
    project_kind = resolve_project_kind(modules, args.project_kind, args.app_module)
    if project_kind == "library":
        selected, warnings = select_library_modules(modules, args.app_module)
        module_dependency_graph = build_module_dependency_graph(selected)
    else:
        selected, warnings = select_modules(modules, args.app_module)
        module_dependency_graph = {}
    source_sets: dict[str, list[Path]] = {}
    for module in selected:
        resolved, module_warnings = resolve_source_sets(module, args.variant)
        source_sets[module.gradle_path] = resolved
        warnings.extend(module_warnings)

    scope = {
        "schema_version": SCHEMA_VERSION,
        "input_repository": str(input_repo),
        "effective_android_repo": str(effective_repo),
        "requested_app_module": args.app_module,
        "project_kind": project_kind,
        "selected_modules": [module.gradle_path for module in selected],
        "associated_dynamic_features": [module.gradle_path for module in selected if module.kind == "dynamic-feature"],
        "module_dependency_graph": module_dependency_graph,
        "requested_variant": args.variant,
        "selected_source_sets": {
            module.gradle_path: [path.name for path in source_sets[module.gradle_path]] for module in selected
        },
        "modules": [
            {"gradle_path": module.gradle_path, "directory": rel(module.directory, effective_repo), "kind": module.kind}
            for module in modules
        ],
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
    scope["admitted_files"] = admitted_files(
        effective_repo,
        selected,
        source_sets,
        artifacts_dir,
        formal_documents,
    )
    inspection = inspect_project(scope)

    scope_path = artifacts_dir / "scope.json"
    inspection_path = artifacts_dir / "android_inspection.json"
    atomic_write_json(scope_path, scope)
    atomic_write_json(inspection_path, inspection)
    print(json.dumps({
        "scope": str(scope_path),
        "inspection": str(inspection_path),
        "effective_android_repo": str(effective_repo),
        "project_kind": scope["project_kind"],
        "selected_modules": scope["selected_modules"],
        "selected_source_sets": scope["selected_source_sets"],
        "storage_presence": inspection["storage_presence"],
        "conversion_mode": scope["conversion_mode"],
        "packaging_mode": scope["packaging_mode"],
        "codewiki_required": scope["codewiki_required"],
        "summary": inspection["summary"],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
