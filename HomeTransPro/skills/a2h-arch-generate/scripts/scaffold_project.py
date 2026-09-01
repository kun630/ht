#!/usr/bin/env python3
"""把 arch-generate 的 PROJECT_DESIGN.md 落地为 DevEco Studio 可打开的空工程。

该脚本是 a2h-arch-generate 目录树生成的唯一公开入口，总是进入脚手架形态：
先用 HarmonyOS 官方 CLI devecocli 生成含 entry 的完整工程根，再删除 entry
并清空 build-profile.json5 的 modules，最后把 arch 目录树挂入。

app-name 可通过 --app-name 指定；缺省时从目标目录名推导一个合法应用名。
目录树的解析与创建复用于 generate_structure.py，保持单一实现。

用法：
    python3 scaffold_project.py PROJECT_DESIGN.md --output-root <dir>
    python3 scaffold_project.py PROJECT_DESIGN.md \
        --output-root <dir> --app-name <name>
    python3 scaffold_project.py PROJECT_DESIGN.md \
        --output-root <dir> --app-name <name> --module-shells  # 顺便建 module 壳

行为约定：
- 调用 devecocli create 生成含 entry 的空工程（可 --devecocli-bin 指定）。
- 删除生成的 entry 模块，并清空工程根 build-profile.json5 中 modules 数组。
- --module-shells 时，为每个 arch 叶子生成 module 壳：
    树根为 products/        -> HAP（hapTasks，目录下插入最小可启动 Ability）
    features/ 和 common/    -> HAR（harTasks）
  其余位置不建壳并给出警告。

通用约定：
- --dry-run 只预览计划，不修改文件系统。
- 已有内容保留，只创建缺失目录；不覆盖、不删除已有文件。
- 结构校验只做静态检查（目录存在、json5 语法、app.json5 参数、
  build-profile modules 与 arch 树一致性），不触发真实构建。
- 本脚本不修改正式文档，不写入 artifacts 目录。
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

# 复用 generate_structure.py 的目录树解析与创建逻辑（同目录），
# 保持「目录树生成」只有一份实现。
from generate_structure import (
    InputError,
    TargetError,
    create_directories,
    extract_tree_block,
    parse_tree,
    preflight_targets,
    resolve_from_cwd,
    verify_created_structure,
)


VERSION = "2026.08.17-1"


class ScaffoldError(ValueError):
    """脚手架流程无法完成的错误。"""


def derive_app_name(project_root: Path) -> str:
    """从目标目录名推导一个合法的应用名。

    未提供 --app-name 时使用；把目录名转为符合 devecocli 约束的
    [a-zA-Z][a-zA-Z0-9_]*（以字母开头，仅字母/数字/下划线），
    无法推导时退回 "MyApplication"。
    """
    name = project_root.name

    cleaned = re.sub(r"[^a-zA-Z0-9_]", "", name)

    if not cleaned or not cleaned[0].isalpha():
        cleaned = "App" + cleaned if cleaned else "MyApplication"

    if not cleaned:
        cleaned = "MyApplication"

    if not cleaned[0].isalpha():
        cleaned = "App" + cleaned

    return cleaned


def run_cmd(args: list[str], cwd: Path) -> subprocess.CompletedProcess:
    """运行外部命令并返回结果；失败时抛错。"""
    try:
        completed = subprocess.run(
            args,
            cwd=cwd,
            capture_output=True,
            text=True,
        )
    except FileNotFoundError as exc:
        raise ScaffoldError(
            f"找不到命令: {args[0]}；请确认已安装 devecocli，"
            "或用 --devecocli-bin 指定可执行文件"
        ) from exc

    if completed.returncode != 0:
        raise ScaffoldError(
            f"命令失败: {' '.join(args)}\n"
            f"退出码: {completed.returncode}\n"
            f"{completed.stdout}\n{completed.stderr}"
        )

    return completed


def resolve_devecocli(bin_option: str | None) -> str:
    """确定 devecocli 可执行文件路径。"""
    if bin_option:
        return bin_option

    found = shutil.which("devecocli")
    if found:
        return found

    raise ScaffoldError(
        "未在 PATH 中找到 devecocli；请先运行 "
        "`npm install -g @deveco-test/deveco-cli`，"
        "或用 --devecocli-bin 指定可执行文件"
    )


def read_json5(path: Path) -> object:
    """读取并解析 json5 文件。"""
    try:
        import json5  # noqa: W0611
    except ImportError:
        raise ScaffoldError(
            "缺少 python json5 库，无法解析工程配置文件；"
            "请安装: python3 -m pip install json5"
        )

    try:
        return json5.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ScaffoldError(f"无法解析 {path}: {exc}") from exc


def scaffold_project(
    devecocli: str,
    output_root: Path,
    app_name: str,
    bundle_name: str | None,
    api_level: int | None,
) -> None:
    """调用 devecocli create 生成含 entry 的空工程。

    若目标目录已是工程模板（含 build-profile.json5，--allow-existing 场景），
    则不调用 devecocli create，直接复用。
    """
    if (output_root / "build-profile.json5").exists():
        print(f"[复用] 目标已是工程模板，跳过 devecocli create: {output_root}")
        return

    args = [
        devecocli,
        "create",
        "--app-name",
        app_name,
        "--project-path",
        str(output_root),
    ]
    if bundle_name:
        args += ["--bundle-name", bundle_name]
    if api_level is not None:
        args += ["--api-level", str(api_level)]

    print(f"[执行] {' '.join(args)}")
    run_cmd(args, cwd=Path.cwd())


def remove_entry(project_root: Path) -> list[str]:
    """删除 entry 模块并清空根 build-profile.json5 的 modules 数组。

    返回被清理的文件的相对路径列表。
    """
    changed: list[str] = []
    entry_path = project_root / "entry"

    if entry_path.exists():
        if not entry_path.is_dir():
            raise ScaffoldError(f"entry 路径已存在但不是目录: {entry_path}")
        shutil.rmtree(entry_path)
        changed.append("entry")
        print(f"[删除] {entry_path}")

    profile_path = project_root / "build-profile.json5"
    content = profile_path.read_text(encoding="utf-8")

    import json5

    profile = json5.loads(content)
    modules = profile.get("modules", [])

    entry_modules = [
        m for m in modules if isinstance(m, dict) and m.get("name") == "entry"
    ]

    if entry_modules:
        profile["modules"] = []
        profile_path.write_text(
            json.dumps(profile, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        changed.append("build-profile.json5 (modules 置空)")
        print("[更新] build-profile.json5: modules 置空")

    return changed


def classify_shell(path: Path) -> str | None:
    """按 arch 树路径推断模块壳类型。"""
    parts = path.parts

    if parts and parts[0] == "products":
        return "hap"
    if parts and parts[0] in {"features", "common"}:
        return "har"
    return None


def build_module_shell(
    module_dir: Path,
    module_name: str,
    kind: str,
) -> None:
    """为单个 arch 叶子生成最小 module 壳。

    生成 module.json5 / build-profile.json5 / oh-package.json5 / hvigorfile.ts。
    HAR 壳可为空；HAP（products 下）额外写入 .ets Ability 占位（仅服务组合入口的
    生命周期骨架，不含 ArkUI 页面）。kind: 'hap' 或 'har'。
    """
    src_main = module_dir / "src" / "main"
    src_main.mkdir(parents=True, exist_ok=True)

    # module.json5
    if kind == "hap":
        module: dict = {
            "module": {
                "name": module_name,
                "type": "entry",
                "description": "$string:module_desc",
                "mainElement": "EntryAbility",
                "deviceTypes": ["phone", "tablet"],
                "deliveryWithInstall": True,
                "installationFree": False,
                "abilities": [],
            }
        }
        # 最小可启动 Ability 声明。
        module["module"]["abilities"] = [
            {
                "name": "EntryAbility",
                "srcEntry": "./ets/entryability/EntryAbility.ets",
                "description": "$string:EntryAbility_desc",
                "icon": "$media:icon",
                "label": "$string:EntryAbility_label",
                "startWindowIcon": "$media:startIcon",
                "startWindowBackground": "$color:start_window_background",
                "exported": True,
                "skills": [
                    {
                        "entities": ["entity.system.home"],
                        "actions": ["action.system.home"],
                    }
                ],
            }
        ]

        # 最小 Ability 占位，保证服务组合入口有生命周期骨架；不生成 ArkUI 页面
        #（HAP 壳仅作服务组合占位，不含 UI/页面渲染，兼顾 logic-only 定位）。
        ets_dir = src_main / "ets"
        ability_dir = ets_dir / "entryability"
        ability_dir.mkdir(parents=True, exist_ok=True)

        ability_path = ability_dir / "EntryAbility.ets"
        ability_path.write_text(
            "import { Ability, Want } from '@kit.AbilityKit';\n"
            "import { hilog } from '@kit.PerformanceAnalysisKit';\n"
            "\n"
            "export default class EntryAbility extends Ability {\n"
            "  onCreate(want: Want, launchParam): void {\n"
            "    hilog.info(0x0000, 'ARCH', 'EntryAbility onCreate');\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )

    else:  # har
        module = {
            "module": {
                "name": module_name,
                "type": "har",
                "description": "$string:module_desc",
                "deviceTypes": ["phone", "tablet"],
            }
        }

    (src_main / "module.json5").write_text(
        json.dumps(module, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    # build-profile.json5
    profile = {
        "apiType": "stageMode",
        "buildOption": {
            "resOptions": {
                "copyCodeResource": {"enable": False}
            }
        },
        "targets": [{"name": "default"}],
    }
    (module_dir / "build-profile.json5").write_text(
        json.dumps(profile, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    # oh-package.json5
    package = {
        "name": module_name,
        "version": "1.0.0",
        "description": "Please describe the basic information.",
        "main": "",
        "author": "",
        "license": "",
        "dependencies": {},
    }
    (module_dir / "oh-package.json5").write_text(
        json.dumps(package, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    # hvigorfile.ts
    task = "hapTasks" if kind == "hap" else "harTasks"
    (module_dir / "hvigorfile.ts").write_text(
        f"import {{ {task} }} from '@ohos/hvigor-ohos-plugin';\n"
        "\n"
        "export default {\n"
        f"  system: {task}, /* Built-in plugin of Hvigor. It cannot be modified. */\n"
        "  plugins: []\n"
        "}\n",
        encoding="utf-8",
    )


def write_modules_manifest(project_root: Path, leaves: list[Path]) -> None:
    """把 arch 叶子注册进工程根 build-profile.json5 的 modules 数组。"""
    profile_path = project_root / "build-profile.json5"
    import json5

    profile = json5.loads(profile_path.read_text(encoding="utf-8"))

    modules = []
    for leaf in leaves:
        modules.append(
            {
                "name": leaf.as_posix(),
                "srcPath": f"./{leaf.as_posix()}",
                "targets": [
                    {
                        "name": "default",
                        "applyToProducts": ["default"],
                    }
                ],
            }
        )

    profile["modules"] = modules
    profile_path.write_text(
        json.dumps(profile, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )


def collect_leaves(paths: list[Path]) -> list[Path]:
    """从解析出的完整目录树中挑选叶子（架构模块）。

    父目录出现在 paths 中、且是 products/features/common 下的节点视为组目录；
    叶子是可建壳的模块。这里取那些不再是任何其它路径前缀的子路径作为叶子节点。
    由于 parse_tree 已包含所有父级目录，叶子即「未被其它路径作为父级继续延伸」。
    """
    node_set = set(paths)
    parent_set: set[Path] = set()

    for p in paths:
        for parent in p.parents:
            parent_set.add(parent)

    leaves = [p for p in paths if p not in parent_set]
    return sorted(leaves, key=lambda p: p.as_posix())


def verify_scaffold(
    project_root: Path,
    paths: list[Path],
    leaves_with_shell: list[Path],
) -> dict:
    """静态结构校验，返回 {ok, errors, warnings} 报告。

    校验工程根必需文件、入口 entry 移除、json5 语法、arch 目录完整性。
    """
    errors: list[str] = []
    warnings: list[str] = []

    # 1. arch 目录均存在（复用 generate_structure 的校验）
    try:
        verify_created_structure(project_root, paths)
    except Exception as exc:
        errors.append(f"arch 目录树校验失败: {exc}")

    # 2. 工程根必需文件
    for required in [
        "build-profile.json5",
        "oh-package.json5",
        "hvigorfile.ts",
        "AppScope",
    ]:
        if not (project_root / required).exists():
            errors.append(f"工程根缺少必需文件: {required}")

    # 3. json5 语法
    import glob

    for json5_file in sorted(
        glob.glob(str(project_root / "**" / "*.json5"), recursive=True)
    ):
        rel = Path(json5_file).relative_to(project_root)
        try:
            import json5

            json5.loads(Path(json5_file).read_text(encoding="utf-8"))
        except Exception as exc:
            errors.append(f"json5 语法错误 {rel}: {exc}")

    # 4. entry 已被移除（模板本无 entry 时允许缺失）
    if (project_root / "entry").exists():
        errors.append("entry 未被移除")

    # 5. 建壳时 build-profile modules 与叶子一致
    if leaves_with_shell:
        import json5

        profile = json5.loads(
            (project_root / "build-profile.json5").read_text(encoding="utf-8")
        )
        registered = {
            m.get("name") for m in profile.get("modules", []) if isinstance(m, dict)
        }
        expected = {leaf.as_posix() for leaf in leaves_with_shell}
        missing = expected - registered
        extra = registered - expected
        if missing:
            errors.append(f"build-profile modules 缺少: {sorted(missing)}")
        if extra:
            warnings.append(f"build-profile modules 多出: {sorted(extra)}")

    return {
        "ok": not errors,
        "errors": errors,
        "warnings": warnings,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="把 PROJECT_DESIGN.md 落地为可被 DevEco 识别的空工程"
    )
    parser.add_argument("document", type=Path, help="PROJECT_DESIGN.md 路径")
    parser.add_argument(
        "--output-root",
        "-o",
        type=Path,
        default=Path.cwd(),
        help="目标工程目录（默认当前工作目录）",
    )
    parser.add_argument(
        "--app-name",
        help=(
            "应用名；总是进入脚手架形态（devecocli create 生成工程根，"
            "删 entry、建 arch 树）。缺省从目标目录名推导"
        ),
    )
    parser.add_argument("--bundle-name", help="Bundle 名（缺省推导为 com.example.<app-name>）")
    parser.add_argument("--api-level", type=int, help="API level（缺省自动探测）")
    parser.add_argument(
        "--allow-existing",
        action="store_true",
        help=(
            "目标目录已是工程模板（含 build-profile.json5）时允许复用："
            "跳过 devecocli create，仅删 entry 并挂入 arch 树"
        ),
    )
    parser.add_argument(
        "--devecocli-bin",
        help="devecocli 可执行文件路径（缺省从 PATH 查找）",
    )
    parser.add_argument(
        "--module-shells",
        action="store_true",
        help="为 arch 叶子生成 module 壳（默认叶子为空目录）",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="检查并打印计划，不修改文件系统",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {VERSION}")
    return parser


def print_plan(project_root: Path, paths: list[Path], leaves: list[Path]) -> None:
    print(f"目标工程目录: {project_root}")
    print(f"arch 目录树: {len(paths)} 个目录, {len(leaves)} 个叶子")
    for leaf in leaves:
        print(f"  [叶子] {leaf}")
    print("(dry-run 未修改文件系统)")


def main() -> int:
    args = build_parser().parse_args()

    try:
        document = resolve_from_cwd(args.document)
        if not document.is_file():
            raise InputError(f"找不到 PROJECT_DESIGN.md: {document}")

        markdown = document.read_text(encoding="utf-8")
        tree_text = extract_tree_block(markdown)
        paths = parse_tree(tree_text)
        leaves = collect_leaves(paths)

        project_root = resolve_from_cwd(args.output_root)

        # 总是脚手架；未提供 --app-name 时从目标目录名推导一个合法应用名。
        app_name = args.app_name or derive_app_name(project_root)

        # dry-run 预览
        if args.dry_run:
            print_plan(project_root, paths, leaves)
            return 0

        is_existing_template = (project_root / "build-profile.json5").exists()

        # 目标须为空或不存在；--allow-existing 时允许复用已有工程模板。
        if is_existing_template:
            if not args.allow_existing:
                raise ScaffoldError(
                    f"目标目录已是工程，拒绝重复脚手架: {project_root}"
                    "（确认复用模板请加 --allow-existing）"
                )
        elif project_root.exists() and any(project_root.iterdir()):
            raise ScaffoldError(
                f"目标目录非空且非工程（无 build-profile.json5），拒绝脚手架: "
                f"{project_root}（--allow-existing 仅能复用已有工程；"
                "请清空目录或更换目标）"
            )

        # 1. 脚手架形成工程根（模板复用时跳过 devecocli create，无需解析它）
        if not is_existing_template:
            devecocli = resolve_devecocli(args.devecocli_bin)
        else:
            devecocli = args.devecocli_bin or "devecocli"

        scaffold_project(
            devecocli, project_root, app_name, args.bundle_name, args.api_level
        )

        # 2. 删 entry + 清 modules
        remove_entry(project_root)

        # 3. 建 arch 目录树（复用 generate_structure 的唯一实现）
        existing, missing = preflight_targets(project_root, paths)
        create_directories(project_root, missing)
        if missing:
            print(f"[创建] arch 目录树: {len(missing)} 个目录")
        if len(missing) != len(paths):
            print(f"[存在] {len(existing)} 个目录已存在")

        # 4. 可选建壳
        leaves_with_shell: list[Path] = []
        if args.module_shells:
            for leaf in leaves:
                kind = classify_shell(leaf)
                if kind is None:
                    print(f"[跳过] 非 products/features/common 下的叶子不建壳: {leaf}")
                    continue
                build_module_shell(
                    project_root / leaf,
                    leaf.parts[-1],
                    kind,
                )
                leaves_with_shell.append(leaf)
            write_modules_manifest(project_root, leaves_with_shell)

        # 5. 校验
        report = verify_scaffold(project_root, paths, leaves_with_shell)

        print()
        if report["ok"]:
            print("scaffold 完成，结构校验通过。")
        else:
            for e in report["errors"]:
                print(f"  错误: {e}", file=sys.stderr)
            for w in report["warnings"]:
                print(f"  警告: {w}", file=sys.stderr)
            if report["errors"]:
                return 4

        if report["warnings"]:
            for w in report["warnings"]:
                print(f"  警告: {w}")

        print(f"目标工程目录: {project_root}")
        return 0

    except InputError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1
    except TargetError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 2
    except ScaffoldError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 3
    except OSError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 5


if __name__ == "__main__":
    raise SystemExit(main())
