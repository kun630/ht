<div align="center">

# HomeTrans

![HomeTrans](https://raw.gitcode.com/SMAT/HomeTrans/raw/main/resource/title_dark.png)

**HomeTrans工具用于辅助鸿蒙开发者完成原生安卓应用迁移到鸿蒙应用，为应用迁移的各个环节提供能力支持。**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D%2022.18-339933.svg?logo=node.js&logoColor=white)](https://nodejs.org/en/download)
[![DevEco Studio](https://img.shields.io/badge/DevEco_Studio-required-2563eb.svg)](https://developer.huawei.com/consumer/cn/download/)
[![Android Studio](https://img.shields.io/badge/Android_Studio-required-3DDC84.svg?logo=androidstudio&logoColor=white)](https://developer.android.com/studio)
[![DevEco CLI](https://img.shields.io/badge/DevEco_CLI-required-f59e0b.svg)](https://gitcode.com/openharmony-sig/deveco-cli)

[![Claude Code](https://img.shields.io/badge/Claude_Code-supported-blueviolet.svg)](#选择本地editor)
[![Cursor](https://img.shields.io/badge/Cursor-supported-blueviolet.svg)](#选择本地editor)
[![OpenCode](https://img.shields.io/badge/OpenCode-supported-blueviolet.svg)](#选择本地editor)
[![DevEco Code](https://img.shields.io/badge/DevEco_Code-supported-blueviolet.svg)](#选择本地editor)
[![Codex](https://img.shields.io/badge/Codex-supported-blueviolet.svg)](#选择本地editor)
[![CodeBuddy](https://img.shields.io/badge/CodeBuddy-supported-blueviolet.svg)](#选择本地editor)

</div>

## 能力全景图
![project_architecture.svg](resource/project_architecture.svg)

---

## 安卓应用迁移鸿蒙指导

> 💡 提示:为了提升迁移效果,请尽可能选择上下文窗口大的模型。

## 步骤0:安装依赖

### 0.1安装依赖并连接设备

按以下顺序安装(`ht init` 会逐项检测)。各依赖下列出「被依赖」的步骤,不执行对应步骤可不安装。

1. **安装DevEco Studio** — 下载地址:<https://developer.huawei.com/consumer/cn/download/>。安装完成后,配置以下 **PATH环境变量**(`<DevEco安装目录>` 指DevEco Studio的安装根目录):

   | 工具 | PATH中加入的目录 |
      |------|------------------|
   | node / npm / npx | `<DevEco安装目录>\tools\node` |
   | java | `<DevEco安装目录>\jbr\bin` |
   | hdc | `<DevEco安装目录>\sdk\default\openharmony\toolchains` |

   验证方式:执行 `node -v`、`java -version`、`hdc -v` 均返回正常

   被依赖:步骤2 UI迁移、步骤4 规格设计实现流水线(必需,构建门禁)
2. **安装Android Studio** — 下载地址:<https://developer.android.com/studio>,并在 **SDK Manager** 中安装SDK。

   验证方式:执行 `adb version` 返回正常

   被依赖:步骤2 UI迁移(可选,仅自动爬取页面快照时需要)
3. **安装python** — 安装指引:<https://www.python.org/downloads/>,要求 ≥ 3.12。

   验证方式:执行 `python  --version` 返回正常

   被依赖:步骤1 架构生成、步骤2 UI迁移(必需)
4. **安装 [CodeWiki](https://github.com/FSoft-AI4Code/CodeWiki)** — 参照官方仓库安装指引。

   被依赖:步骤1 架构生成(必需,作为Android项目语义源)
5. **安装 [homegraph](https://gitcode.com/ProgramAnalysis/homegraph)** — 执行 `npm install -g homegraph arkanalyzer`(`arkanalyzer` 用于解析 ArkTS `.ets`,需与 `homegraph` 一并全局安装)

   验证方式:执行 `homegraph --version` 返回正常

   被依赖:步骤3 生成需求规格流水线、步骤4 规格设计实现流水线(必需,默认代码分析引擎)
6. **安装 devecocli** — 执行 `npm install -g @deveco/deveco-cli`(需 DevEco Studio ≥ 6.1.0)

   验证方式:执行 `devecocli --version` 返回正常

   被依赖:步骤1 架构生成(搭建新鸿蒙工程骨架时需要;`--allow-existing` 复用已有工程时可跳过)、步骤2 UI迁移、步骤4 规格设计实现流水线(必需,构建入口 `npx --yes devecocli build`)
7. **连接设备** — 连接安卓和鸿蒙真机,或启动模拟器

   被依赖:
   - 安卓真机/模拟器 — 步骤2 UI迁移(动态爬取页面快照时需要;已有快照则不需要)
   - 鸿蒙真机 — 步骤4 `--skip-test false` 时的逐spec自测阶段

### 0.2安装hometrans

执行 `npm install -g @buaa_smat/hometrans`。

验证方式:执行 `hometrans --version` 或 `ht --version` 返回正常

## 环境初始化

执行 `hometrans init` 或 `ht init`。

> 如果在PowerShell下运行,命令需要加上 `.cmd` 后缀,如 `hometrans.cmd --version`、`ht.cmd init`。
>
> `ht init` 的 Dependency Installation 阶段只自动安装 git

### 选择本地editor:
![choose_editor.png](resource/choose_editor.png)

### 参数配置:

#### 配置鸿蒙SDK:
![set_sdk.png](resource/set_sdk.png)

#### 将配置信息添加到环境变量:
![set_environment.png](resource/set_environment.png)

### 0.3准备项目

准备 **Android源项目** 与 **HarmonyOS目标项目目录**。

---
## 迁移流程
![convert_pipeline_process.svg](resource/convert_pipeline_process.svg)

---

## 步骤1:架构生成(`a2h-arch-generate`)

> 📦 依赖:[CodeWiki](https://github.com/FSoft-AI4Code/CodeWiki)(必需);python(必需)。

```
/a2h-arch-generate <android_project_dir> [--app-module auto|<module>] [--project-kind auto|application|library] [--conversion-mode logical|direct] [--output-dir <path>] [--layered-architecture true|false] [--allow-existing]
```

**输入参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `<android_project_dir>` | **必选** | Android项目根目录路径 |
| `--app-module` | 可选 | Android应用模块(如`:app`);默认`auto`自动检测 |
| `--project-kind` | 可选 | 项目类型:`auto`(默认)、`application`(APK)、`library`(AAR) |
| `--conversion-mode` | 可选 | 转换模式:`logical`(默认,平台无关逻辑架构)或`direct`(责任保留式转换) |
| `--output-dir` | 可选 | 架构文档输出目录;默认`<android_project_dir>/` |
| `--layered-architecture` | 可选 | 是否生成分层架构(products/features/common);默认`true` |
| `--allow-existing` | 可选 | 复用已存在的鸿蒙工程(已含`build-profile.json5`时跳过`devecocli create`,仅挂载arch目录树) |

**输出产物**

| 产物 | 位置 | 说明 |
|------|------|------|
| `PROJECT_DESIGN.md` | `output_dir` | HarmonyOS目标架构设计:项目结构树+模块语义表 |
| `database_design.md` | `output_dir` | 数据库设计:表结构、字段、键约束(无数据库时为空状态格式) |
| `preferences_design.md` | `output_dir` | Preferences设计:键值存储的键、类型、默认值(无KV存储时为空状态格式) |
| 分析产物 | `<android_project_dir>/docs/android_to_harmony/`(由`--artifacts-dir`控制) | Android项目分析结果、CodeWiki语义文档、验证报告 |
| 鸿蒙工程骨架 | 目标工程目录 | 经`devecocli`搭建的可DevEco打开的空工程,按`PROJECT_DESIGN.md`挂载arch目录树(不含实现代码) |

> **架构设计是一次性工作**:设计目标架构、生成三份绑定文档并搭建鸿蒙空工程骨架。后续步骤均以这三份文档为约束,不应修改它们。

---

## 步骤2:UI迁移(`a2h-batch-ui-align`)

> 📦 依赖:DevEco Studio + devecocli(必需,构建门禁,需配置 `DEVECO_HOME` 环境变量);Node.js、python(必需);Android Studio + 安卓真机/模拟器(可选,仅自动爬取页面快照时需要)。

```
/a2h-batch-ui-align android_project_dir=<安卓项目路径> harmony_project_dir=<鸿蒙项目路径> apk_path=<APK文件路径> [ui_info_root=<页面快照目录>] [pages=<页面子集>]
```

**输入参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `android_project_dir` | **必选** | Android项目根目录路径 |
| `harmony_project_dir` | **必选** | HarmonyOS目标项目路径(步骤1产出的工程) |
| `apk_path` | **必选** | Android APK文件完整路径(资源转换时解码以提取含库依赖的完整合并资源集) |
| `ui_info_root` | 可选 | 含 `page_NNNN_ActivityName` 格式子目录的父目录(每子目录含 `meta.json` + `view.xml` + 可选 `screenshot.png`);默认 `<harmony_project_dir>/.hometrans/ui_info`;无现成快照时自动爬取 |
| `pages` | 可选 | 显式列出的页面子集(不提供则处理所有页面) |

**输出产物**

| 产物 | 位置 | 说明 |
|------|------|------|
| ArkTS页面文件 | HarmonyOS项目下 | Android Activity转换生成的ArkTS页面(MVVM,V1/V2范式按目标工程自动检测) |
| 资源与映射文档 | HarmonyOS项目下、`.hometrans/resource_mapping.md` | 内部自动触发 `a2h-resource-convert` 的转换产物及Android ↔ HarmonyOS资源映射 |
| UTG workspace | `<harmony_project_dir>/.hometrans/utg_static/` | Android UI迁移图(`utg.json` + `click_paths.json`),供步骤3使用 |
| 页面快照与`pages.json` | `ui_info_root` 下 | 各页面快照及按拓扑排序生成的页面清单(保证被引用页面先迁移) |
| 进度与报告 | `.hometrans/batch_progress.json`、`.hometrans/batch_report.md` | 逐页进度检查点(支持断点续跑)与批量转换报告 |

> **流程:** 资源转换(`a2h-resource-convert`,以APK为源)→ 页面探索(静态UTG骨架 + 动态爬取:配置了`AUTOGLM_API_KEY`用引导式爬取,否则BFS脚本)→ 逐页子代理转换为ArkTS MVVM页面(含Lottie动画绑定)→ 静态检查 + `a2h-fix-build-errors` 统一构建至整工程编译通过。

---

## 步骤3:生成需求规格流水线(`a2h-spec-generate-pipeline`)

> 📦 依赖:homegraph(必需)。

> 前置:**UTG workspace** — 即步骤2产出的 `<harmony_project_dir>/.hometrans/utg_static/`,直接作为 `utg-workspace` 传入。

```
/a2h-spec-generate-pipeline <android_project_dir> utg-workspace=<utg_workspace> [output=<run_directory>]
```

**输入参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `<android_project_dir>` | **必选** | Android项目根目录路径 |
| `utg-workspace` | **必选** | UTG工作空间路径(包含`utg.json`和`click_paths.json`) |
| `output` | 可选 | 运行目录;默认`<android_project_dir>/.app-reqgen/` |

**输出产物**

| 产物 | 位置 | 说明 |
|------|------|------|
| `specs.json` | `<output>/generation/specs/` | **规格清单** — 已验证的迁移规格列表,含全局实现顺序 |
| `<feature>-SPEC.md` | `<output>/generation/specs/<N>/` | 每个功能的原子场景规格文档 |
| `.trace/<feature>.md` | `<output>/generation/specs/<N>/.trace/` | 每个规格对应的代码trace(homegraph探索结果) |
| `conversion-order.md` | `<output>/generation/specs/` | 跨页面全局实现顺序表 |

> **流程:** Stage 1(`a2h-android-app-reqgen`):Android源码 + UTG → 中文REQ需求文件;Stage 2(`a2h-spec-generate-batch`):REQ文件 → SPEC规格文件 + specs.json。

---

## 步骤4:规格设计实现流水线(`a2h-spec-design-pipeline`)

> 📦 依赖:DevEco Studio + devecocli(必需,构建);homegraph(必需,默认代码分析引擎);鸿蒙真机(仅`--skip-test false`时需要)。

> 前置:步骤3生成的 `specs.json`;鸿蒙工程须为git仓库且 `build-profile.json5` 含签名配置。

```
/a2h-spec-design-pipeline <specs.json> <android_project_dir> <harmony_project_dir> <design_output_dir> [--skip-test true|false] [--engine gitnexus|codegraph|homegraph] [--engine-mode auto|off|required]
```

**输入参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `<specs.json>` | **必选** | 步骤3生成的规格清单(`{specs:[{path, ui_sequence}]}`,数组顺序即迁移顺序) |
| `<android_project_dir>` | **必选** | Android项目根目录路径 |
| `<harmony_project_dir>` | **必选** | HarmonyOS项目根目录路径(须为git仓库) |
| `<design_output_dir>` | 可选 | 设计文档输出目录(存放`SPEC_DESIGN_N.md`);默认`<harmony_project_dir>/spec_design/` |
| `--skip-test` | 可选 | 是否跳过逐spec真机自测循环;默认`true`(仅设计+逻辑转换+文档+提交) |
| `--engine` | 可选 | 代码分析引擎:`homegraph`(默认)、`gitnexus`、`codegraph` |
| `--engine-mode` | 可选 | 引擎证据严格度:`auto`(默认,尽力而为)、`off`(禁用)、`required`(无证据即中止) |

**输出产物**

| 产物 | 位置 | 说明 |
|------|------|------|
| `SPEC_DESIGN_N.md` + `design_map.md` | `design_output_dir` | 每个spec的设计文档(模块归属、数据约束)及索引表 |
| 业务逻辑代码 | HarmonyOS项目下 | ViewModels、services、repositories、数据访问、导航接线(不含ArkUI页面布局) |
| `pipeline-manifest.md` | `<harmony_project_dir>/.hometrans/spec_<N>/` | 流水线清单:阶段耗时、轮数、缺陷统计 |
| 语义文档 | HarmonyOS项目下 | `project_design.md`、各模块`module_design.md`(增量刷新) |
| git提交 | HarmonyOS项目 | 每个spec以`spec N`标记提交收尾 |

> **流程:** 初始化先做一次性准备(`a2h-resource-convert`一次性资源转换、`a2h-module-semantic-docs`播种语义文档基线),随后对每个spec依次执行:Stage A(`a2h-spec-design`)设计 → Stage B(`a2h-arkts-convert-pipeline`)逻辑转换(编码→构建→评审→自测)→ Stage B2(`a2h-module-semantic-docs`)增量刷新文档 → Stage C 提交`spec N`;收尾运行一次`a2h-fix-build-errors`兜底并输出汇总报告。默认(`--skip-test true`)不做真机自测;单个spec失败为fail-soft,记录后继续,全部问题汇总到运行结束后的报告。

---

## 步骤5:人工验收(👤 用户介入)

通读各spec的 `pipeline-manifest.md` 与步骤4汇总报告,结合自测报告(`--skip-test false`时产出)与构建产物,真机走查核心场景,处理遗留缺陷/TODO后发布。

---

## 独立skill能力

### 转换看板(`hmos-dashboard`)

Node.js 版本为默认入口，要求 Node.js 22.18.0 或更高版本，不依赖第三方 npm 包：

```powershell
node skills/hmos-dashboard/dashboard.mjs <HarmonyOS项目路径>
```

使用配置文件跟踪项目、Spec/UI 状态文件及 Android 对照工程。先复制示例并把路径
改成自己的项目路径：

```powershell
Copy-Item skills/hmos-dashboard/dashboard.config.example.json dashboard.config.json
node skills/hmos-dashboard/dashboard.mjs --config dashboard.config.json
```

仅生成静态 HTML：

```powershell
node skills/hmos-dashboard/dashboard.mjs <HarmonyOS项目路径> --once --out dashboard.html --no-open
```

看板读取 `batch_progress.json`、`spec_pipeline_state.json`、各 Spec 的
`pipeline-manifest.md` 及构建/评审/自测报告；缺失的权威状态显示为“未记录”，
不会按文件存在性猜测完成。

### 资源转换(`a2h-resource-convert`)

> 📦 依赖:DevEco Studio中的java(可选,缺失时回退读取源码 `res/`)。已执行步骤2或步骤4时无需单独调用(两者内部均已包含资源转换)。

```
/a2h-resource-convert android_project_dir=<安卓项目路径> harmony_project_dir=<鸿蒙项目路径> resource_mapping_path=<资源映射文档路径> apk_path=<APK路径>
```

**输入参数**

| 参数 | 类型 | 说明 |
|------|------|------|
| `android_project_dir` | **必选** | Android项目根目录路径(含 `build.gradle` 或 `build.gradle.kts`) |
| `harmony_project_dir` | **必选** | HarmonyOS项目输出路径 |
| `resource_mapping_path` | **必选** | Android ↔ HarmonyOS资源映射文档的完整输出路径(`.md`) |
| `apk_path` | **必选** | Android APK文件路径(用于提取完整合并资源集) |

**输出产物**

| 产物 | 位置 | 说明 |
|------|------|------|
| `resources/` 目录 | HarmonyOS项目下 | 转换后的HarmonyOS资源(strings、colors、dimensions、images等) |
| 资源映射文档 | `resource_mapping_path` | Android ↔ HarmonyOS资源条目映射(`.md`) |
| 转换报告 | HarmonyOS项目下 | 资源转换过程与统计 |

---

## 关键约束与说明

1. **架构文档是绑定的** — 步骤1的三份文档(`PROJECT_DESIGN.md`、`database_design.md`、`preferences_design.md`)决定模块归属、数据表结构、Preferences键,只读,后续步骤不应修改。

2. **步骤顺序** — 按 1 → 2 → 3 → 4 执行:步骤1定义目标项目结构并搭建工程骨架;步骤3的UTG workspace由步骤2产出;步骤4依赖步骤3的`specs.json`。

3. **验证范围** — 步骤4默认(`--skip-test true`)执行设计、逻辑转换、构建与代码评审;逐spec真机自测需`--skip-test false`(鸿蒙真机 + 每spec的`test_case.md`);最终人工验收(步骤5)必不可少。

4. **断点续跑** — 步骤2(`batch_progress.json`)与步骤4(`spec_pipeline_state.json`)均持久化进度,中断后重新调用同一命令即可从断点继续。
