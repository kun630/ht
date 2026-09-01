# Stage 2 subagent 渲染协议

本文件供 `a2h-android-app-reqgen` skill 在 StageM finalize 完成之后使用。Stage 2 CLI 只准备任务与
确定性合并，运行 skill 的主 Agent 负责派发渲染子任务。

> 若运行环境是 Windows PowerShell，npm 传参到脚本有已知 bug（[npm/cli#3136](https://github.com/npm/cli/issues/3136)）。
> PowerShell 中请统一用 `cmd /c "npm run stage2 -- --arg ..."` 执行，让 cmd 处理 `--` 分隔。

## 1. 先决条件

确认 StageM 的 `run-report.json` 已发布、validation 已完成，且 req model、area graph、
gap audit 与同一次 run 相符。`semanticCompleteness: "incomplete-known"` 是允许渲染的已知
缺口状态；基础设施失败、未 finalize 或强引用不闭合的目录不可使用。

确认当前编码 Agent 环境能够派发子任务。每个 `task.md` 都是自包含协议，因此默认可以交给
普通隔离 subagent 执行；宿主能够发现 `reqgen-renderer` profile 时优先使用该 profile，并沿用
其中已有的模型配置。不要替换用户已有的有效配置，也不要发送真实模型请求作为连通性测试。
子任务的源码探索范围仅限 `task.md` 中的 `project.root`；除读取 `task.md` 外，只能写自己的
`output.json`。

StageM 提供的是 `interation-renderer` 已判定 resolved 的 Feature 基线；只有这些 resolved 交互
通过 ReqModel 以详细事实进入 Stage2。StageM unresolved/limited interaction 的完整记录不进入
ReqModel，但允许通过 gap-audit 旁路向 task 传递简短的状态、语义键、类别和源码位置。这个基线
仍不是 Stage2 的封闭输出集合。每个 task 都必须结合源码复核 ReqModel
`features[].interactions[]`，并以源码证据作出
可审计的保留、修改或省略决定：被源码否定或只属于静态呈现的项不得写入最终 REQ。反过来，若
源码复核发现 StageM 漏掉了交互入口，可以输出带 `kind: "agent-added"` 的新增 ReqFeature，并为
它给出有效 citation 和审计理由。因此 Stage2 可以增加、修改或减少一个 Area 的最终 ReqFeature。

这种二次确认不授权 Stage2 创建 Area、UTG link，或把任何 unresolved default、effect value、
target 等字段写成已确认事实。gap-audit 中的 unresolved/limited interaction 只是低置信源码定位
线索，描述粒度必须明显低于 resolved Feature；它不能单独充当正文功能事实。Stage2 只有沿线索
在源码中重新核实并给出 citation 后，才能据此增加、修改或减少 ReqFeature。

进度来源是 prepare 阶段生成的 `render-list.md` 与 `render-manifest.json`。

## 2. Prepare：生成可派发清单

对刚 finalize 的 StageM run 执行：

```powershell
cmd /c "npm run stage2 -- --input <finalized-run-directory> --project-root <android-project>"
```

命令不发起渲染调用；它会为每个可渲染 Area 生成：

- `rendering/<unit>/task.md` 与 `expected.json`；
- `render-list.md`，以勾选状态标识已定稿与待办单元；
- `render-manifest.json`，列出每个单元的 `taskPath`、`expectedPath` 与 `outputPath`；
- stdout JSON 摘要，其中含 `checkScript`、`done`、`pending` 和完整 entries。

prepare 默认自动选择派发粒度：Area 至多包含 2 个 Feature 且实际生成的 `task.md` 不超过
30 KiB 时生成一个 `kind: "area"` 单元，否则为其中每个 Feature 生成一个
`kind: "feature"` 单元。`render-manifest.json` 的 `decisions` 会记录 Feature 数、task 字节数与
拆分原因。不要自行重切 task；需要强制对照时使用 `--per-area` 或 `--per-feature`，需要调整默认
边界时使用 `--max-area-features`、`--max-area-task-bytes`。

重复执行 prepare 可安全续跑：它绝不覆盖已有 `output.json`，只重新计算清单状态。必须以
`render-list.md`/`render-manifest.json` 和 stdout 摘要为准，不得手改 `task.md`、`expected.json`
或 `output.json` 来伪造进度。

默认只渲染可达 Area。只有用户要求保留不可达 Area 时才在 snapshot 命令上加
`--with-unreachable-area`。

## 3. 滚动派发并自检

从 `render-manifest.json` 读取所有未完成条目。用户没有指定时以最多 8 个并发槽滚动派发；宿主
上限更低时使用当前可用的最大并发，不需要因此询问用户。一个子任务完成就补上下一个，不要等
整批返回。派发时只传该条目的 `task.md` 路径，不要把文件内容转述给子任务；`task.md` 是唯一
完整、可信的任务说明。

子任务必须严格完成 `task.md` 规定的流程：读完整任务、写自己的原始 `output.json`、运行
task.md 给出的 `reqgen-selfcheck.mjs check`、按错误修正并重跑，最后运行 `finalize`。宿主支持
命名 profile 时使用 `reqgen-renderer`；不支持时只把 `task.md` 路径交给普通 subagent，不附加
另一套任务说明。只有 `output.json` 同时具有 `status: "ok"` 和 `finalized: true` 才算完成。
不能以口头总结、手写摘要或未定稿文件代替。

派发失败或 `output.json` 缺失/未定稿时，重新派发该单元一次；同一单元连续两次失败后记录为
blocked，但继续处理其他未完成单元，以便保留最大可恢复进度。blocked 单元不能标记为完成，
也不能在最后被静默跳过。证据不足时，子任务可以在原始判断中如实使用
`insufficient-evidence`，并按 task 的边界形成能够通过 schema 和 self-check 的保守内容；
self-check finalize 会把通过验证的最终文件统一写成 `status: "ok"`、`finalized: true`。如果连
保守内容也没有足够证据通过校验，该单元保持 blocked，不得编造引用。

## 4. Snapshot、收尾与恢复

全部必需单元都具有 `status: "ok"`、`finalized: true` 的 `output.json` 后，离线合并：

```powershell
cmd /c "npm run stage2 -- --input <finalized-run-directory> --snapshot"
```

若用户要求 `--with-unreachable-area`，在 snapshot 命令上使用相同选项。snapshot 只读取
`output.json`，不发起新的模型调用。默认 snapshot 读取同一份 `render-manifest.json`，因此混合
的 Area/Feature 单元仍按 Area 顺序确定性合并。只要有一个计划单元的输出缺失或未定稿，
snapshot 就会以 `STAGE2_AREA_OUTPUT_INCOMPLETE` 或 `STAGE2_UNIT_OUTPUT_INCOMPLETE` 拒绝合并；此时
保留 run directory，报告 blocked unit，并在恢复后补齐，不能把缺失 Area 回退成模板后冒充完整
REQ。全部输出就绪后，snapshot 写出带时间戳的 `req-<timestamp>.md` 与 `req-*.txt`，主 Agent
必须将这份最新 Markdown 快照复制为 `<run>/generation/req.md`。

随后主 Agent 自己只对合并后的 `req.md` 做一次呈现层全文审校：检查格式、措辞和前后一致性，
可以串行修正这些问题；不要重新核验功能事实或证据。若审校直接修改了 `req.md`，必须把相同
修改同步到对应的 `req-*.txt`，保证两类正式交付物一致。功能保真与引用校验已经由每个子任务
的 self-check/finalize 流程负责。

每个 `req-*.txt` 必须以 `访问路径：` 开头，内容与 `req.md` 中同一 Area 的最终访问路径逐字
一致；其后保留原有前置条件、完整功能标题和功能正文，不增加 `区域说明：`。

若中途被打断，重新运行第 2 节的 prepare 命令；它会根据已经 `finalized: true` 的
`output.json` 刷新 `render-list.md`，然后只派发剩余单元。

## 5. 错误处理

子任务派发能力或模型/provider 凭据不可用时，是环境阻塞问题。缺少命名
`reqgen-renderer` profile 本身不是阻塞，因为普通 subagent 可以执行自包含 task；如果宿主既
不能发现 profile，也不能派发普通 subagent，则保留 StageM 目录、prepare 清单与任务日志，
说明准确原因。不要自动切换到其他模型、伪造输出或降低校验标准。
