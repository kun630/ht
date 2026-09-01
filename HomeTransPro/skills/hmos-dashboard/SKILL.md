---
name: hmos-dashboard
description: "Render a real-time kanban-style dashboard showing, per interactive module/capability, whether the Android-to-HarmonyOS conversion has completed, is blocked, or is still in progress — independent of whether the overall REQ's build/signing succeeded. Trigger phrases include 'hmos-dashboard', '转换看板', '迁移看板', '哪些功能转好了', or any request to see conversion/migration status across features at a glance."
---

# HomeTrans 转换看板 (`hmos-dashboard`)

## HomeTrans_new 适配说明

本目录以 `dashboard.mjs` 作为默认入口。当前 HomeTrans_new 的目标代码是 ArkTS，
看板会扫描 `entry/src/main/ets/{pages,components}/**/*.ets`，并读取以下权威产物：

- `.hometrans/batch_progress.json`：批量 UI 迁移进度；
- `.hometrans/spec_pipeline_state.json`：Spec A/B/B2/C 状态；
- `.hometrans/spec_*/pipeline-manifest.md`：逻辑、构建、评审和自测阶段；
- 配置中的 `ui_pipeline_state`：存在时读取 UI A/B/B1/B2/C 权威状态。

缺少权威产物时不得伪造完成度，只展示可由 `pipeline-manifest.md` 和状态 JSON 证明
的阶段进度，并把未记录的字段如实标为未记录及原因。

页面每次刷新都会重新扫描磁盘上的报告文件，不需要重启脚本、也不依赖当前
Claude 会话 —— 只要你的转换流水线继续跑,报告文件更新了,刷新浏览器就能看到
最新状态。视觉上刻意做得很通用(没有针对某个具体 app 的图片/配色),这样换一个
app 转换也能直接用,不用改代码。

## 何时用

- 你手上有一个或多个「鸿蒙目标项目目录」,每个代表一个 REQ/功能的转换产出
  (通常是 `hmos-convert-pipeline` 里 `harmony_project_dir` 参数指向的目录,
  里面有 `.hometrans/pipeline-manifest.md`)。
- 想要一眼看清楚:哪些具体的交互功能模块已经转好了、哪些还卡着,而不是只看到
  "整个 REQ 是不是通过"这种粗粒度结论。

## 用法

```
/hmos-dashboard <harmony_project_dir_1> <harmony_project_dir_2> ...
```

看板的运行入口为 Node.js 原生版（Node.js >=22.18.0，无第三方依赖）：

```bash
node skills/hmos-dashboard/dashboard.mjs --config skills/hmos-dashboard/dashboard.config.json
```

导出静态快照：

```bash
node skills/hmos-dashboard/dashboard.mjs --config skills/hmos-dashboard/dashboard.config.json --once --out dashboard.html
```

Node.js 原生版覆盖总览权重与三级进度明细、UI 迁移任务及设备截图对比、
Spec/场景下钻、步骤三 3.1～3.4 报告证据、流水线耗时、平台查询与 Codex
本机用量；动态模式每次请求重新读取磁盘并每 30 秒刷新，同时保留当前 Tab、
滚动位置和展开状态。截图顺序：先探测当前 ADB/HDC 设备并主动
采集，成功后以原子目录替换对应缓存；采集结果还会核对前台应用 bundle/包名、页面名与配置的可见内容指纹，系统权限弹窗必须处理后重新截图，不能冒充应用页面。未连接、采集失败或采到错误页面时保留旧图，
回退读取 `ui_capture_dir`、项目 `ui_info` 或 `.hometrans/dashboard-ui-capture`。
HDC 的 `view.xml` 会转成交互点，供截图与右侧说明联动高亮；没有合成长图时，Node 采集器保存的全部 `screenshot_scroll_*` 滚动帧也会连续展示，不丢失首屏以下证据。`--once` 也会先尝试
一次设备采集再冻结 HTML。Agent 用量默认使用 `auto`，会自动发现 Claude Code、Codex、OpenCode 和 DevEco Code；也可使用 `--claude-code`、`--codex`、`--opencode`、`--deveco-code` 或可重复的 `--usage-source <id>` 显式限定，`--usage-source none` 关闭。缺少权威产物
或字段时只显示未记录及原因。

等价于直接跑脚本(推荐,因为看板要长期开着,不需要占用 agent 会话):

```bash
node skills/hmos-dashboard/dashboard.mjs "C:\w\WeatherApp-ohos-spec-001" "C:\w\WeatherApp-ohos-spec-002"
```

浏览器打开 `http://127.0.0.1:8765/`,刷新页面即可看到最新状态。默认每 30 秒
自动刷新一次。按 `Ctrl+C` 停止服务器。

### 两种指定项目的方式

1. **直接传路径**(适合项目不多、临时看一下):
   ```bash
   node skills/hmos-dashboard/dashboard.mjs "C:\w\proj-spec-001" "C:\w\proj-spec-002"
   ```
2. **配置文件**(适合想给每个项目起个好记的名字,长期维护):
   ```bash
   node skills/hmos-dashboard/dashboard.mjs --config dashboard.config.json
   ```
   配置文件格式见 `dashboard.config.example.json`。

   Node 入口 `dashboard.mjs` 还会读取以下可选的设计流水线扩展路径；相对路径
   统一以配置文件所在目录为基准解析，产物尚未生成时允许目标路径暂时不存在：

   ```json
   {
     "specs_json": "inputs/specs.json",
     "pages_json": "inputs/pages.json",
     "ui_pipeline_state": "output/.hometrans_output/ui_pipeline_state.json",
     "architecture_output_dir": "output/architecture",
     "architecture_artifacts_dir": "output/architecture-artifacts",
     "spec_design_dir": "output/spec-design",
     "page_design_dir": "output/page-design"
   }
   ```

   这七项统一进入配置模型；其中两个架构目录已经由架构 adapter 消费，
   `pages_json` / `page_design_dir` / `ui_pipeline_state` 已由 UI adapter 消费；
   `specs_json` / `spec_design_dir` / `spec_pipeline_state` 已由 Spec adapter 消费。
   这些扩展不会改变现有 `.hometrans` 扫描规则。

   配置中还可设置 `android_paths`（数组），指向迁移前 Android 工程根目录，供
   “架构生成”Tab 的 Android 范围探测与架构对照复用。Node 入口不提供迁移前
   Android 工程的命令行参数，统一通过该配置项指定。

   Node 看板的“架构生成”Tab 会消费其中的 `architecture_output_dir` 与
   `architecture_artifacts_dir`：按 Android 范围探测、源码架构恢复、
   HarmonyOS 目标架构设计、数据库/Preferences 设计、三类验证门禁、目标目录
   创建六步展示。CodeWiki 不可用且非必需时，读取经过校验的
   `source_architecture/` 本地语义 fallback；目录创建只认
   `structure_generation_report.json`。两者都不允许根据相邻文件或目录存在性
   猜测完成。

   “UI界面迁移”Tab 对 dev-design 按页展示 A（UI Design）→ B（页面对齐）→
   B1（MVVM/模块合规）→ B2（语义文档刷新）→ C（page N 提交）。它优先读取
   `ui_pipeline_state.json`；状态文件缺失时只对 `pages.json`、设计映射和旧
   `batch_progress.json` 能直接证明的 A/B 阶段做兼容推断，B1/B2/C 保持未开始。

   “需求规格生成”Tab 对 dev-design 按 spec 展示 A（Spec 设计）→ B（逻辑转换）→
   B2（语义文档刷新）→ C（spec N 提交）。它优先读取
   `spec_pipeline_state.json`（逐 spec 的权威 per-stage 状态）；状态文件缺失时只对
   `specs.json`、`design_map.md` 和磁盘 SPEC 文件能直接证明的 A 阶段做兼容推断，
   B/B2/C 保持未开始。场景内容仍来自 SPEC markdown 本身，流水线状态只是把每个
   spec 的 A/B/B2/C 进度叠加到场景看板之上。
