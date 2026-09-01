---
name: a2h-android-app-reqgen
description: Consume an existing Android or UniApp UTG workspace, extract interactions for every UTG Area through deterministic scanner opinions plus Agent tasks, and continue through ReqModel and Stage2 when requested. Use when a caller already has matching utg.json and click_paths.json and wants HomeTrans requirements or a bounded StageM extraction. The skill never generates or modifies UTG, and never runs Android Lint, Gradle, JDK, Android SDK, adb, or dynamic crawling.
---

# App REQ：现成 UTG → StageM → Stage2 → 结构化投影交付

`<reqgen-root>` 固定为当前 Skill 的 `scripts/reqgen/`，其中包含 `package.json`、`src/` 和
`assets/`。不要要求用户提供该内部路径，也不要搜索仓库外的 reqgen checkout。

调用方必须同时提供 Android 或 UniApp 源码目录和一个已经完成的 UTG workspace。该 workspace 可以由
用户直接提供，也可以由上层主 Agent 在调用本 Skill 之前通过现有 UTG Skill 取得；获取过程
不属于本 Skill。本 Skill 只校验并消费其中的 `utg.json` 与 `click_paths.json`，不得自行调用、
复制、修改或替换任何 UTG 实现。

传入的 UTG 是 StageM 的冻结上游拓扑：Area、Dialog、Sheet、Variant、内部跳转和
canonical path 在 StageM 中均只读。StageM 先让 candidate-review worker 核对 scanner 已提出的
候选，再为每个 Area 启动且只启动一个 reconciliation worker。后者统一判断候选属于哪个 Control
和 Action，并在完整检查该 Area 源码后补充漏项。Node 根据结构化源码锚点生成最终 Control/Action
ID；Agent 写的自由文本不参与身份计算。已知交互即使仍有 unknown 字段也进入 ReqModel，未知字段
保持 unknown 或省略。Stage2 再基于源码二次确认，增加、修改或减少最终写入中文需求的 ReqFeature。

默认使用一次委托完成 reqgen 流程。用户需要给出项目源码和 UTG workspace；主
Agent 自行确定 `case-id`、application module、`configuration`、run directory 和并发度，
随后完成 StageM、Stage2、结构化投影与最终交付。只有输入无法唯一定位、application module
存在多个同等合理的选择，或者运行环境缺少无法就地补齐的前置条件时，才向用户提问。用户
明确要求手动控制或只执行某个阶段时，再停在对应阶段交付中间结果。

Stage2 的 subagent 派发与恢复协议见
[references/subagent-render.md](./references/subagent-render.md)。开始 Stage2 前必须完整阅读。

## 不变量

- `<utg-workspace>` 必须直接包含匹配的 `utg.json` 和 `click_paths.json`。缺失、格式错误或内容
  不匹配时明确报错，不搜索其他结果目录，不生成替代 UTG，也不提供 fallback。
- StageM 自身只使用 Node.js、与冻结 UTG runtime 匹配的确定性 scanner 和当前 Agent 平台的
  subagent 能力。Android 使用 HomeGraph/Tree-sitter/XML，其中 XML 范围只包括 `res/layout*`、
  `menu*`、`navigation*`、`xml*`；不读取 Manifest/values，也不模拟 resource merge。UniApp
  自动使用冻结 UTG 中的 action widget、route trigger 和对应 Vue 绑定位置，不初始化 HomeGraph，
  也不要求显式 mode。HomeGraph 或 scanner 失败时必须在 `stagem-input.json` 中记录原因，并继续
  为每个 Area 生成 Agent reconciliation task。
- 不修改项目的业务源码、UTG 工件、`expected.json` 或已 finalized 的 worker
  输出来掩盖缺口。
- UTG node/link/click path 只读导入。源码中发现但无法匹配既有 UTG link 的内部导航记录为
  `UTG_NAV_CONFLICT`，不新增 Area 或 link，也不阻止其他页面继续发布。
- candidate-review task 始终只属于一个 Area；同一 Control 的多个 Action 位于同一个原子
  ReviewUnit。每个 Area 的全部 review 结束后，立即启动该 Area 唯一的 reconciliation task；
  不等待其他 Area，两个阶段的 worker 都不得递归派发 subagent。
- Agent 失败、incomplete Area、provider fallback 和导航冲突必须进入审计产物与最终回复；不得用
  虚构默认值、空答案或未说明的 fallback 冒充完整结果。

## 1. 解析输入、建立统一运行根目录

先从用户提示和当前 workspace 中解析以下路径：

- `<project-path>`：本轮业务源码只读边界；Android 项目允许 HomeGraph 在项目根写入或更新
  `.homegraph/` 分析索引，UniApp 项目不初始化 HomeGraph；两者都不得改写应用源码、资源或构建文件；
- `<utg-workspace>`：必填，必须直接包含同一次 UTG 生成得到的 `utg.json` 和
  `click_paths.json`。

`<reqgen-root>` 不是用户输入。始终根据当前 `SKILL.md` 的位置将其解析为
`<skill-root>/scripts/reqgen/`。

两个输入路径能够唯一确定时直接继续。路径不存在、UTG workspace 不完整，或者存在多个同等
合理的源码范围时，向用户询问一次并说明准确问题。不要猜测 UTG 结果目录，也不要让用户填写
可以由 Agent 稳定产生的内部参数。

主 Agent 按下面的规则确定其余参数：

- `case-id` 是稳定 ID 的内部命名空间。恢复任务时读取既有 `stagem-input.json` 并沿用原值；
  新任务根据源码项目目录名生成小写 slug，使用与 `src/core/stable-id.ts` 中
  `deriveCaseId()` 相同的规则。时间只进入新的 run directory，不进入 `case-id`。
- `application-module` 只记录分析上下文，不负责选择扫描目录。Android 项目先结合 UTG 源码锚点
  和 module 目录判断，能够唯一匹配时使用 Gradle 风格名称，例如 `:app`；UniApp 使用 appid、
  package 名或项目目录 slug 中最稳定且可唯一确定的一项。证据不足时再询问用户，不运行构建工具
  猜测；真实源码边界始终是 `<project-path>`。
- `configuration` 是分析上下文标签，不会触发 variant 构建。用户没有指定时使用 `source`；
  只有用户明确要求用 `debug`、`release` 等标签区分产物时才采用对应值。
- `run-directory` 优先使用用户指定路径；恢复任务时复用用户指出或唯一可识别的既有目录。
  新任务默认放在当前 workspace 根下的 `.app-reqgen/` 中：先把 `case-id` 中的 `.` 和 `_` 仅作为
  路径名转换成 `-`，得到 `<case-id-path-slug>`，再使用
  `<workspace-root>/.app-reqgen/<case-id-path-slug>--YYYY-MM-DD_HH-mm-ss`。该转换不改变产物中
  的真实 `case-id`。这是整条流水线唯一的运行根目录；在开始模型调用前告诉用户准确位置。
- 并发度优先使用用户指定值，否则目标上限为 8；宿主可用 subagent 槽位更少时使用当前上限，
  不需要因此询问用户。

首次运行使用不存在或为空的新 run 目录；恢复运行复用同一目录，并以 manifest 中的输入
fingerprint 为准。`<run-directory>` 本身就是 StageM workspace，不创建 `stage1/` 或 `stagem/`
包装目录。目录布局固定如下，StageM 与 Stage2 不得各自再推导默认输出根：

```text
<run-directory>/
├── stagem-input.json
├── imported-utg.json
├── area-graph.json
├── source-facts.json
├── req-model.json
├── run-report.json
├── gap-audit.json
├── name-traceability.json
├── interaction/
│   ├── review-<id>/        # 只核对 scanner candidates
│   └── area-<id>/          # 每个 Area 唯一的归并与漏项检查
└── generation/             # Stage2 的唯一默认输出目录
    ├── req.md
    ├── req-1.txt
    ├── req-2.txt
    ├── quality-report.json
    └── rendering/
```

StageM output 与 Stage2 input 都是 `<run-directory>`，Stage2 默认 output 是
`<run-directory>/generation`。传入的 UTG workspace 保持在运行根之外并始终只读，不要把它复制
进 run directory。fingerprint 不一致时创建新 run，不复用旧 shard 答案。只接受上述运行目录
布局，不执行目录结构迁移或兼容探测。

检查 Node.js 22.19（当前验证版本）或兼容的新版本、内嵌 runtime 依赖和源码范围。首次使用或
lockfile 变化后，只在 `<reqgen-root>` 中运行：

```bash
npm ci --omit=optional
```

HomeGraph 由内嵌 runtime 固定为 `homegraph@1.5.2`，不要求全局安装。它只用于当前支持的
Android 确定性扫描；UniApp 不运行下面的 HomeGraph 初始化或同步命令，直接进入 StageM prepare。
Android 默认数据库是 `<project-path>/.homegraph/homegraph.db`，用户不需要提供这个内部路径。

随后从 `<reqgen-root>` 按状态维护索引：

```bash
npm run homegraph -- status <project-path> --json
npm run homegraph -- init -i <project-path>
npm run homegraph -- sync <project-path>
npm run homegraph -- index <project-path>
```

在 Windows PowerShell 中，上述命令同样通过 `cmd /c "npm run homegraph -- ..."` 执行，
确保 `--json`、`-i` 等参数原样转发给 HomeGraph。

`status` 返回未初始化时执行 `init -i`；`index.state` 不是 `complete`、
`index.reindexRecommended` 为 true，或者旧索引无法满足当前协议时执行完整 `index`。只在首次
运行 `init -i`，也不要在索引健康时无条件执行完整重建。无论 watcher 是否可用，每次 StageM
prepare 前都执行一次 `sync`，然后再让 prepare 冻结当前数据库和源码 fingerprint。

WSL 的 `/mnt` 路径会停用实时 watcher，并可能在首次 `init -i` 时询问怎样保持索引新鲜。首次
初始化必须使用可控的交互式终端并明确选择 manual sync，不安装或修改项目源码仓库的 Git
hooks；宿主无法控制该交互时，在运行 init 前说明阻塞并请求用户提供已完成索引，不能接受默认
hook 选项。普通平台 watcher 可用时不会出现这个提示。HomeGraph 目录必须位于
`<run-directory>` 之外，因为 prepare 要求一个全新的 StageM workspace 为空，prepare 与
finalize 之间还需要冻结同一份索引。Android 的索引命令失败或重建后仍不完整时，不再阻塞
prepare；让 StageM 记录 provider 失败并退化为 Area Agent reconciliation。不得退回 Android
Lint、Gradle 或局部正则扫描来伪装 HomeGraph 结果。

## 2. StageM prepare

从 reqgen 根目录运行：

```powershell
cmd /c "npm run stagem -- prepare --utg <utg-workspace> --source <project-path> --output <run-directory> --case-id <case-id> --application <application-module> --configuration <configuration>"
```

非 PowerShell 环境运行等价的 `npm run stagem -- prepare ...`。prepare 必须完成：

1. 校验并冻结导入 `utg.json`、`click_paths.json`；
2. 根据冻结 UTG 自动选择 scanner：Android 尝试 HomeGraph、Tree-sitter 与限定范围的 XML；
   UniApp 跳过 HomeGraph，从 action widget、route trigger 和冻结 Vue 绑定位置提出候选。任一
   provider 失败时记录原因并使用空候选继续，不把失败伪装为成功；
3. 将候选归属到既有 UTG Area，并把导航候选绑定到既有 UTG link；
4. 为每个 scanner candidate 写入独立的 source record key，并提取 resource id、preference key、
   menu id、test tag、binding symbol 或 AST binding 等结构化身份锚点；这些锚点不是最终 ID；
5. 在单个 Area 内按强身份锚点形成原子 ReviewUnit，再按候选预算打包 candidate-review task。
   不同 Area 不得进入同一个 review task；一个 ReviewUnit 即使超过软预算也不得拆开；
6. 为冻结 UTG 中的每个 Area 生成且只生成一个 reconciliation task，并记录它依赖的全部 review；
7. 写出 `interaction/manifest.json` 和每个 review/Area task 的 `task.md`、`expected.json`。

prepare 后读取 stdout 摘要和 manifest。任何 node/link/path 增删、源码越界或输入指纹漂移均为
基础设施错误；停止并报告。普通候选 unresolved、弱 Area 归属和 `UTG_NAV_CONFLICT` 是可恢复
语义缺口，继续派发其他 task。HomeGraph/scanner 的状态从 `providers` 读取；失败或跳过时直接派发
没有 review 依赖的 Area reconciliation task。

仅在调用方明确需要覆盖默认值或默认 HomeGraph 路径时，才把
`--homegraph <database>`、`--max-areas-per-shard <n>` 或
`--max-candidates-per-shard <n>` 作为真实实参追加到命令末尾；不要输入说明中的方括号。
每个 review task 固定为一个 Area，默认候选软上限为 12。上限属于输入 fingerprint，调整后必须
使用新的 run，不能复用旧 worker 输出。候选预算只决定一个 Area 需要多少 review task，不决定
Area reconciliation 的数量。

## 3. StageM interaction extraction

以用户指定并发度滚动运行 manifest 中未完成的 task；未指定时目标并发最多为 8。每次只把一个
task 的 `task.md` 路径交给 worker，并把 workspace 固定为该文件所在的 `review-<id>/` 或
`area-<id>/`。task 是完整权威说明，不附加另一套提示；项目源码、UTG、reqgen 和其他任务
目录均只读，worker 只能写自己的 `output.json`，也不得启动子 Agent。

调度顺序由依赖决定：

1. 先并行派发所有 candidate-review task。review worker 只审核自己的 ReviewUnit；每个 candidate
   恰好输出 `accept`、`correct` 或 `exclude`，不得 discovery、merge 或 unresolved。
2. review worker 写完后运行 task 中的 `check-task`。correct 必须有源码 citation，exclude 必须
   有 reasonCode。已知交互的局部字段未知时保留 candidate，不因字段不全而排除。
3. 某个 Area 的全部 review 都通过后，立即派发该 Area 唯一的 reconciliation task；其他 Area
   可以仍在 review，不设全局等待点。没有 scanner candidate 的 Area 可直接派发 reconciliation。
4. reconciliation worker 查看该 Area 的全部 review 结果和源码，一次性完成漏项发现、Control
   分组和 Action 分组。review 已排除的 candidate 只有提交新 citation 才能 restoration。
5. reconciliation 输出 resource/preference/menu/test-tag、binding symbol 或 AST binding 等结构化
   身份锚点；`controlGroupKey`/`actionGroupKey` 只是本文件内标签。可见文字、目标页面和业务描述
   不能用作身份。Node 随后生成最终稳定 ID。
6. reconciliation 写完后运行 `check-task`。校验要求每个接纳的 candidate/discovery 在一个
   Control、一个 Action 中恰好出现一次，并拒绝同一 Area 内重复的规范化锚点。

只重试失败 task。fingerprint 相同且已经通过校验的输出直接复用。连续重试后仍失败的 task
记入失败清单并继续处理不依赖它的 Area；依赖失败 review 的 Area 标为 incomplete。

## 4. StageM finalize

完成全部可执行 shard 后运行。同一个 run directory 只允许一个 finalize writer，不得并发定稿：

```powershell
cmd /c "npm run stagem -- finalize --input <run-directory>"
```

finalize 负责候选处置守恒、review/Area 依赖、citation 范围、结构化锚点、稳定 ID 以及
SourceFacts/AreaGraph/ReqModel 一致性。它不再根据 Agent 自由填写的 semanticKey 猜测两个记录
是否属于同一控件；Area reconciliation 的分组是语义决定，Node 只校验全集和锚点并生成 ID。
以下问题必须停止，因为产物无法可信发布：

- UTG、源码或 prepare 时成功使用的 HomeGraph fingerprint 在运行中变化；
- UTG 引用不闭合；
- 最终 SourceFacts、AreaGraph 或 ReqModel 强引用不闭合。

以下问题不会中止 finalize。它仍会写出并发布结构一致的可用产物；通过 Area 分组校验的已知
交互进入 ReqModel，局部 unknown 字段保持 unknown 或省略。失败任务和 incomplete Area 的记录
保留在 StageM 审计中；其中有证据位置的条目可以通过 gap-audit 以简短定位线索传给 Stage2。
run report 保持
`publishable: true`，同时以 `semanticCompleteness: "incomplete-known"` 和 gap audit 记录质量
状态。Stage2 可以继续消费，最终回复必须说明缺口：

- `UTG_NAV_CONFLICT`；
- Area output 中候选未归组、多重归组、重复结构化 Control/Action 锚点或非法 restoration；
- failed review/Area task，包括 Agent 越权创建 Area/link 或提交其他不合法内容；
- callback flow 达到预算；
- interaction/Effect 的局部 unknown 字段；
- 部分 Area 只有一部分交互得到确认。

读取 `run-report.json`、`gap-audit.json` 与 interaction conservation summary，确认 Area/link 数量
与冻结 UTG 一致，且成功 task、确定性事实和可恢复缺口都进入同一次发布。不要手改 JSON。

## 5. Stage2

Stage2 消费刚刚 finalize 的 `req-model.json` 作为 resolved 基线：一个 Feature 对应一个
Control，`interactions[]` 对应该 Control 的全部操作入口。Stage2 必须结合源码逐项二次确认，
因此允许改变一个 Area 的最终 ReqFeature 数量：

- 有足够源码证据的 StageM 候选才保留为最终 ReqFeature；证据不足、被源码否定或仅属静态呈现的
  候选必须省略，从而减少数量。
- 源码复核发现、且有可验证引用支撑的漏项可以输出为 `kind: "agent-added"` ReqFeature，从而
  增加数量；每个新增项必须记录与其引用相连的审计理由，不能凭推测补写。
- Stage2 仍不得创建 Area、UTG link，或把 task 中的 unresolved default、effect value、target
  等字段升级为确定事实。每条 `bodyBoundary: omit-unresolved-field` 都必须从正文省略，并由
  self-check 阻止越界输出。
- gap-audit 旁路传入的 unresolved/limited interaction 只提供低置信源码定位线索，不提供 resolved
  交互的详细语义。Stage2 不得直接复述；只有在源码中独立核实并给出 citation 后，才可据此
  增加、修改或减少 ReqFeature。

Stage2 的最终 Feature 集合是该轮二次确认的结果，而非对 StageM 数量的机械一一映射；空集合仅在
该 Area 所有候选均被排除且没有新增交互时成立。

按 [references/subagent-render.md](./references/subagent-render.md) 执行 prepare、滚动派发、
self-check/finalize 和 snapshot。每个 Stage2 输出必须为每个保留、新增或省略的候选留下可追溯的
审计决定；可以用 gap-audit/unresolved 简述定位源码，但不得把简述本身当成可临时补写到正文的
事实。

使用 prepare 生成的自动混合 manifest：小 Area 作为 Area unit，超过默认 Feature 数或 task
字节预算的 Area 拆为 Feature units；按 manifest 并发执行，snapshot 仍确定性地按 Area 合并。

## 6. 结构化 REQ 投影

StageM 在 `req-model.json` 中保留全部 UTG Area，并为已证明的宿主/从属关系写入
`projection` 与 `Feature.areaScope`。Stage2 和 snapshot 消费同一份确定性投影视图：

- 有明确 `embedded_in`/containment 证据的嵌入内容可以并入其展示宿主；
- 只有具备正向框架/源码归属证据的瞬态 Surface 才能成为某个 Feature 的
  `supportingAreaRefs`。例如 `ListPreference` 的 key、选项、默认值、选择回调与对应
  `pref-dialog` 已精确绑定时，"打开 → 选择 → 生效"作为一条端到端 Feature 渲染；
- 普通 Dialog、具有独立交互的 Surface、多入口 Surface、归属不唯一或扫描为空但缺少正向
  从属证据的 Area 保持独立；不能因为 Area 当前没有 Feature 就推断它应被折叠；
- AreaGraph 和原始 ReqModel 始终保留全部 UTG Area、link 和证据，投影只决定 Stage2 的呈现归属。

snapshot 后不得再手工合并 Markdown、删除章节或重切 `req-*.txt`。如果最终文档仍有重复，回到
StageM 的结构化关系或 Stage2 unit 输出修正后重新 snapshot，保证 `req.md`、分 Area 文本和
机器可验证产物一致。

每个 `generation/req-*.txt` 必须以 `访问路径：` 开头，该行与 `req.md` 中同一 Area 的最终访问
路径逐字一致；后续继续保留原有前置条件、完整功能标题和正文，不增加 `区域说明：`。

## 7. 交付与缺口汇总

成功时报告：

- 项目源码根和调用方提供的 UTG workspace；
- 统一运行根 `<run-directory>` 与其中的最终 `run-report.json`；
- `<run-directory>/generation/req.md` 和分 Area `req-*.txt`；
- `gap-audit.json` 和 interaction manifest；
- UTG Area/link 总数与 StageM 提取覆盖的 Area 数；
- candidate accepted、corrected、excluded、final unresolved，以及 Area reconciliation 合并的重复
  Action 记录和 discovery 数量；
- review task、Area task、incomplete Area、failed task、callback budget 和 `UTG_NAV_CONFLICT`
  数量及受影响 Area；
- UTG Area 总数、Stage2 投影后的展示 Area 数，以及 supporting Area 数。

已生成的可用 REQ 与已知缺口同时交付。最终回复明确区分：

- 基础设施失败：无法生成可信产物；
- `complete`：每个 Area 的 review、统一归并和漏项检查均完成；
- `incomplete-known`：已发布可用部分，并列出仍未解决的页面交互。

不要声称 UTG 页面绝对完整，也不要把“所有已发现候选均有处置”表述为“运行时交互绝对
全面”。若本轮被打断，保留 run 目录；下次先重跑 prepare 校验 fingerprint，再只派发未完成
review/Area task 和 Stage2 unit。
