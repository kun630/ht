# Trace file template

The trace is the machine-readable contract between code exploration (2.3) and spec synthesis (2.5). It is written to `<spec_output_dir>/.trace/<feature>.md`, using the same `<feature>` stem as the spec, and it is the **only** input 2.5 may synthesize from.

The trace is an **evidence** document, not a deliverable. It keeps Android symbol names, package names, resource ids, `file:line` anchors, and original English strings verbatim — `## 平台中立化规则` and `## No-Vagueness Rules` govern the spec, never this file. De-platforming happens at 2.5.

Every H2 section below is mandatory. A section with nothing to record is written with an explicit `None`; a missing section fails the 2.4 review.

---

## Field schema

| Field | Meaning |
|---|---|
| `claim` | One sentence, the user-observable behavior this entry carries |
| `layers` | Three fixed sub-fields — `code`, `resource`, `manifest`. Each is a `file:line` hit or `N/A: <reason>`. Omission = not checked, never = not present |
| `interaction` | State writes, persistence keys (verbatim), in-memory mutations |
| `data_flow` | trigger → state/coordination layer → repository/service → data source, **each hop carrying `file:line`** |

`code` MUST anchor the **listener / callback registration line**, not only the handler body. Handler-only anchoring fails review.

Every `file:line` is project-root-relative and resolves to exactly one file (see the anchor write-time resolution gate in 2.3).

---

## Template

```markdown
# Code trace · <feature>

## Status
status: ok | no_recall | error
project-path: <android_project_dir>
backend: homegraph-cli
req-title: <原始需求标题行，逐字照抄>
ui-sequence: <该需求的 UI 路径，与 spec 的 `## UI序列` 一字不差>
terse-req: true | false
candidate-hosts: [<仅在召回出现 ≥3 个候选宿主时列出>]
owning-page: <规范化页面归属；同一批次所有 trace 必须一致；无页面归属时用 __shared_capability__>
page-path: <自应用入口到 owning-page 的页面导航路径，只按页面边界拆分；__shared_capability__ 用 []>
page-order: pending（Step 4 替换为页内唯一连续正整数，从 1 起）
page-order-acceptance: pending（Step 4 替换为非空 UI 可见验收动作，需点名桩数据/被替换行为及观察方式）

## Recalled entry points (Path 1 + Path 2 union, deduplicated)
- Entry 1: <UI 路径 / 页面名> — <file:line> — recalled by: path 1 | path 2 | both
- ...

## Entry · <name>
- claim: <一句话描述用户可观察行为>
- layers:
  - code:     <file:line>                  # 必填；命中或 `N/A: <reason>`
  - resource: <file:line> | N/A: <reason>  # res/layout、res/menu、res/values、res/xml …
  - manifest: <file:line> | N/A: <reason>  # AndroidManifest.xml / Gradle / BuildConfig
- interaction: <状态写入、持久化 key（逐字）、内存态变更>
- data_flow:   <trigger → state 层 → repository/service → data source，每跳带 file:line>

## Entry · <name 2> … Entry · <name N>
（每个入口重复上面的 claim / layers / interaction / data_flow 字段块）

## Implicit triggers (non-UI state changes that activate this feature)
- Trigger: <切歌 / 权限变化 / 前后台切换 / 网络变化 / 当前歌曲为空 / …> — <file:line> — behavior: <一句话>
- （无则显式写 None）

## User-visible literals (concrete values the spec must state)
| 用途 | 值（逐字） | file:line | 备注 |
|---|---|---|---|
| toast / dialog / label 文案 | <resource 中的原文> | <res/values/strings.xml:NN> | 有无 values-zh 译文 |
| 长度 / 数量 / 时长上限 | <100 字符 / 20 条 / 500 毫秒> | <file:line> | |
| 默认值 / 开关默认态 | <关闭 / 150dp / 14.0dp> | <file:line> | 声明默认 vs 读侧生效默认 |
| 排序规则与方向 | <按添加时间倒序> | <file:line> | |
| 位置 / 尺寸 / 颜色 | <…> | <file:line> | 需布局属性坐实 |
（这一节是 2.5 满足 `## No-Vagueness Rules` 的取值来源；无则写 None）

## Core business entities (data model / persistence key / state machine)
- Entity X: <file:line + 字段列表 + 语义>
- 依赖型需求：<依赖的 key 名> 来自 feature `<被依赖 feature>`，见 <file:line>
- ...

## Cross-entry shared declarations
- <多个入口共用的 AndroidManifest / Gradle 声明，带 file:line>
- （无则显式写 None；单入口的 manifest 事实写在该入口的 `manifest` 层字段里）

## Deviations from REQ_DESC
1. <需求写 A，但 file:line 处代码行为是 B>
2. ...
（无则显式写 None，以确认这项检查执行过）

## Scope / Boundary — Exhaustive entry enumeration
### Touched entries (所有触达该功能/状态的 UI 路径，不限于需求原文提到的)
（每条沿用与 `## Entry` 相同的 claim / layers / interaction / data_flow 字段块）

### Consumers (谁读取该状态 / 数据)
- Consumer: <组件名> — <file:line>

### Non-consumers (带证据的边界反例)
- claim:          <例："桌面小组件不读取该 key">
  closure_layers: [code, resource, manifest]
  tools:          [Grep "<pattern>", npx --yes homegraph callers "<symbol>", Read "<path>"]
  zero_hits:      <逐字零命中证据：搜索的文件范围、使用的正则、命中数>

## Claim evidence ledger (fabrication-prone classes)
| claim（与 trace/spec 中措辞一致） | class（guard / retention / position / order / default / string-visibility / global-attribution / displayed-value / quantifier） | file:line | verbatim source quote |
|---|---|---|---|
（上述所有小节与 spec 草稿中，落入易伪造类别的每条声明各占一行；引文必须能推出该声明；无则显式写 None）
```

---

## Notes

- **`ui-sequence`** mirrors the spec's `## UI序列` body exactly — the requirement title copied verbatim. It is not re-derived here.
- **`terse-req: true`** is set when the requirement body is under ~20 substantive characters or carries only topical keywords. It tells 2.4 to additionally verify that every settings screen discovered during the broad enumeration passes has at least one Entry or Touched-entry.
- **`status: no_recall`** is written when both recall paths return zero and the user declines to name an entry point. 2.3's remaining sections, 2.4, and 2.5 are then skipped and the requirement is flagged in the Step 3 report. Never fabricate entry points to avoid this state.
- **Library-source anchors**: facts read from a dependency's sources are replayable evidence, but the `path:line` colon format is reserved for files under the project root. Write library evidence as `«artifactId:version» path/inside/jar.kt line N` — the word `line`, never a colon.
- **Ownership & order metadata**: `owning-page` and `page-path` are derived in Step 0 and never rewritten; `page-path: []` is the canonical empty spelling for `__shared_capability__`. `page-order` and `page-order-acceptance` start as `pending` and are replaced by Step 4 only after intra-page ordering. `a2h-spec-order` requires all four fields (non-pending) before it can include this trace in the global order. A trace that still carries `pending` means its page batch has not finished Step 4 — except for `no_recall` / `error` traces, which carry no Spec, are excluded from Step 4 and from `a2h-spec-order`, and legitimately keep `pending` after a completed run.
