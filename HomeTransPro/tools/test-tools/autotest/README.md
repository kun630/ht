# Self-Test Runner

HarmonyOS 应用自测执行器。负责把自然语言写的测试用例（`test_case.md`）跑在真机上，产出可读的测试报告。底层引擎是 Node.js 的 `@autotest/agent`，通过 `new AutoTestAgent({...})` 编程式构造。Agent 编排由 `self-tester`（统一的自测 agent，通过 `setup` 布尔参数控制是否生成用例）与 `self-test-fixer`（可选，按报告修复 HarmonyOS 代码）完成。

---

## 一、一次性准备

每台机器装好插件后做一次即可。

### 1. 工具依赖

确认下列工具在 `PATH` 中：

| 工具 | 用途 | 验证命令 |
|------|------|----------|
| `node` | 运行 `@autotest/agent` 引擎与 HomeTrans CLI（建议 ≥ 22，兼容 ≥ 18） | `node -v` |
| `npm` | 安装 `@autotest/agent`（仅在 `npm install` 时需要，运行时不调用） | `npm -v` |
| `python` | `@autotest/agent` 运行时通过 `python -m hypium_mcp` 调用设备交互层（≥ 3.10） | `python --version` |
| `hdc` | 设备连接 / 安装 HAP | `hdc version` |

> `@autotest/agent` 是 HomeTrans 的直接依赖（根 `package.json` 里 `"@autotest/agent": "file:tools/test-tools/autotest/autotest-agent-0.1.1.tgz"`）。在 HomeTrans 根目录执行一次 `npm install` 即把它（及其 `sharp` / `ai` 等依赖）装进根 `node_modules`，运行时 `batch-launcher.js` 通过 `require('@autotest/agent')` 直接加载。
>
> `hypium_mcp`（Python 包）在 HomeTrans 根目录执行 `npm install` 时自动安装：`@autotest/agent` 包的 `postinstall` 钩子（`node_modules/@autotest/agent/dist/scripts/install-python-deps.js`）从包内 `assets/hypium_mcp-*.whl` 执行 `python -m pip install`（要求机器上已有 Python ≥ 3.10；`ht init` 不会安装它）。也可手动运行 `node node_modules/@autotest/agent/dist/scripts/install-python-deps.js`。

### 2. 配置 `autotest`（在 `~/.hometrans/config.json` 中）

AutoTest 配置集中存放在 HomeTrans 全局配置
`~/.hometrans/config.json` 的 **`autotest`** 字段（与 `env`、`editors` 同级）。

```jsonc
{
  "editors": [ /* ... */ ],
  "env": { /* ... */ },
  "autotest": {
    "unified_model": {
      "name": "",
      "base_url": "",
      "api_key": "YOUR_API_KEY_HERE",
      "provider": "openai",
      "temperature": 0.1,
      "top_p": 0.9,
      "frequency_penalty": 0.5
    },
    "device":  { "device_sn": null, "ip": "127.0.0.1", "port": 8710, "device_log_level": "debug" },
    "agent":   { "max_steps": 50, "verbose": true, "lang": "zh", "enable_preprocess": false, "debug_mode": null }
  }
}
```

- `ht init` 的 **模型配置** 环节会展示该块默认内容并提示填写 `api_key`（及 `name`/`base_url`/`provider`），写入 `~/.hometrans/config.json` 的 `autotest.unified_model`，并导出为 `HOMETRANS_MODEL_*` 环境变量（与 UI 对齐共用同一个模型）。
- 模型字段解析链路「环境变量 → config.json → 报错」：`self-test-runner.js` 跑用例前用 OS 环境变量 `HOMETRANS_MODEL_API_KEY` / `HOMETRANS_MODEL_NAME` / `HOMETRANS_MODEL_BASE_URL` 覆盖 config.json 里 `unified_model` 的对应字段（api_key 兼容老版本 `TEST_API_KEY` 作兜底；`provider` 不导出为环境变量，始终取 config.json，默认 openai）；覆盖后 api_key 仍是占位符/空才报错退出。
- **运行时配置注入**：`self-test-runner.js` 读取该块后，把 `unified_model`（api_key/name/base_url/provider）、`device`（device_sn/ip/port）、`agent_mode` 映射成 `AUTOTEST_*` 环境变量，传给后台进程 `batch-launcher.js`；后者用这些值构造 `new AutoTestAgent({ apiKey, modelName, baseUrl, provider, deviceSn, ip, port, agentMode, ... })`。缺 `agent_mode` 时默认补 `"single"`。
- 默认单层模式只需填 `unified_model.api_key`；如需双层模式，可在 `autotest` 块里手动加 `execute_model` / `decision_model`（各自含 `api_key`）并把 `agent_mode` 设为 `"layered"`。

> **Prompt 版本**：`SingleAgent` 从 `config.model.unified.promptType` 取 prompt 版本（zod 默认 `'default'` 会被拼成无效的 `'vdefault'`）。`batch-launcher.js` 通过构造器的 `configOverrides: { model: { unified: { promptType: <version> } } }` 注入它，默认 `v2.0`（可选 `v3.0` / `v1.0`），可用环境变量 `AUTOTEST_PROMPT_VERSION` 覆盖。

---

## 二、准备测试输入

在某个目录（下文记为 `<case-dir>`）下放置：

| 文件 | 必需 | 说明 |
|------|------|------|
| `test_case.md` | 是 | 常规测试用例集，多条 `### Scenario:` 块 |
| `pre_test_case.md` | 否 | 前置用例（如首启授权、新手引导）；可写 0 / 1 / 多条 scenario |

格式约定：每条 scenario 写两行

```markdown
### Scenario: 冷启动初始化后正常进入主页面
- 动作：打开应用 → 等待 5 秒
- 预期结果：文件夹网格主页面成功展示文件夹列表
```

并且 `<case-dir>` 向上某层目录里要能找到 `AppScope/app.json5`（HarmonyOS 工程根）—— `self-tester` 据此自动读取 `bundleName` 与 `app_name`。

---

## 三、Agent 流水线

### 1. `self-tester`：解析用例并执行真机测试

读取 `test_case.md`（首轮）与 `pre_test_case.md`（可选）→ 写入 `<output-path>/testcases.json` 和 `<output-path>/app-metadata.json` → 检测真机 → 安装 HAP → 跑 AutoTest → 渲染 `<output-path>/self-test-report.md`。前置用例自动以 `[PRE] ` 前缀置顶，按源文件顺序排列。`setup` 布尔参数控制是否运行解析阶段：

| 参数 | 是否必填 | 说明 |
|------|----------|------|
| `hap-path` | 必填 | 待测签名包：单个 `.hap`/`.hsp` 文件、目录，或逗号分隔的多个文件/目录（entry HAP + 应用内 HSP / feature HAP，可分布在不同目录），所有 `.hap`/`.hsp` 汇总后一次事务安装 |
| `output-path` | 必填 | 产物目录（JSON、报告、`task/` 都写在此根目录） |
| `test-case-path` | `setup=true` 时必填 | `test_case.md` 路径 |
| `pre-test-case-path` | 可选 | 前置用例文件路径；不传时自动从 `test-case-path` 同目录查找 |
| `setup` | 可选，默认 `true` | `true` = 解析 + 测试；`false` = 仅测试，要求 `<output-path>/testcases.json` 与 `<output-path>/app-metadata.json` 已存在 |

产出：

- `<output-path>/testcases.json` — 用例数组（`setup=true` 时写入）
- `<output-path>/app-metadata.json` — `{ bundle_name, app_name, project_root }`（`setup=true` 时写入）
- `<output-path>/_extracted.json` — 用例提取的中间文件（`setup=true` 时写入）
- `<output-path>/self-test-report.md` — 自测报告（每次都写）
- `<output-path>/task/task_<timestamp>/` — AutoTest 原始产物（每条用例的报告、日志、截图）

> **多轮迭代测试**：首轮用 `setup=true`，第二轮起用 `setup=false` 复用首轮产出的两个 JSON，不重复解析 `test_case.md`。

执行前请先确认设备已连接：

```bash
hdc list targets
```

agent 通过 `ht autotest selftest run` 完成前 4 步（1-3 同步、4 后台启动）：

1. 读取并校验 `autotest` 配置（`~/.hometrans/config.json`），把 api_key/model/device 映射成 `AUTOTEST_*` 环境变量
2. `hdc uninstall` + `hdc install -r`（多个 `.hap`/`.hsp` 一次事务安装）
3. 把用例 JSON 规整为 JSONL（补 `uuid` / `spec`）
4. 后台启动 `node batch-launcher.js`，后者 `new AutoTestAgent({...})` 构造 agent 并逐条 `runTask`

随后 agent 用 `ht autotest selftest status` 每 60 秒轮询一次直到 `COMPLETED`，再调 `ht autotest report generate` 把 `task_<ts>/` 产物渲染成 `self-test-report.md`。报告把前置用例与常规用例分两节渲染（`## 前置用例` / `## 用例详情`），由模板生成，不依赖 LLM 现写。

`<output-path>/task/task_<timestamp>/` 会保存 batch 运行期间的中间产物（每条用例的 `report_dir` 子目录、`task_results.jsonl`、`summary.json`）—— `batch-launcher.js` 启动时 cwd 即此目录，所有产物都落在该任务子目录下。

### 2. `self-test-fixer`：按报告修复 HarmonyOS 代码（可选）

入参就是上一步的 `self-test-report.md`。当 `self-tester` 报告里有 FAIL 时再跑这一步。

---

## 四、直接调用（不通过 agent）

agent 内部用的就是这几个工具，开发自测时可以直接调 —— `ht` 已在 PATH 中（`ht init` 后），无需解析安装路径：

```bash
# 启动一次自测（前台同步做准备 + 后台启动 batch，立即返回 PID）
ht autotest selftest run \
    --testcases  <path-to-testcases.json>  \
    --hap        <path-to-app.hap>          \
    --bundle-name com.example.xxx           \
    --category   <app_name>                 \
    --task-dir   <out>/task                 \
    --output-dir <out>

# 轮询状态（agent 每 60s 查一次）
ht autotest selftest status --task-dir <out>/task --output-dir <out>

# 强行终止后台 batch
ht autotest selftest kill   --task-dir <out>/task
```

> 若要绕过 `ht` 直接调编译后的 JS：在 HomeTrans 仓库根目录（开发态）执行 `node dist/test-tools/autotest/<script>.js <args…>`（`dist/` 需先 `npm run build` 生成）；安装态则从 `ht` 的实际安装位置定位 `dist/test-tools/autotest/`。

### `report-tool` — 单独重渲染报告

batch 跑完后 agent 会自动调一次 report-tool；本地调试想重渲染某次历史 task：

```bash
ht autotest report generate \
    --task-subdir   <out>/task/task_<ts>          \
    --app-metadata  <out>/app-metadata.json        \
    --hap           <hap-path>                     \
    --device        127.0.0.1:5555                 \
    --suite         "<title from test_case.md>" \
    --out           <out>/self-test-report.md      \
    --validate
```

也可以只校验一份已有的 `self-test-report.md`：

```bash
ht autotest report validate <out>/self-test-report.md
```

读取 `summary.json` + `task_results.jsonl` + 每个 case 的结构化运行日志（解析 AutoTest planner 写入的 `<judgment>` 块；目录结构不符预期时，`loadCaseJudgment` 会优雅降级为用 `reason` 兜底），用模板渲染整份报告。完全无 LLM 调用。

参数说明：

| 参数 | 含义 |
|------|------|
| `--testcases` | JSON 数组或 JSONL 均可，旧 JSON 数组会被自动转 JSONL |
| `--hap` | 待测签名包：单个 `.hap`/`.hsp` 文件、目录、或逗号分隔的多个；所有 `.hap`/`.hsp` 一次事务安装（至少一个 `.hap`） |
| `--bundle-name` | HAP 包名，用于 `hdc uninstall` |
| `--category` | 测试分类标签，会传给 batch-launcher，建议直接用 `app_name` |
| `--task-dir` | 任务工作目录，脚本会在内部创建 `task_<timestamp>` 子目录 |
| `--output-dir` | 日志目录（`self_test_*.log`） |
| `--config` | 指定 HomeTrans 配置文件（`config.json`）路径；默认 `~/.hometrans/config.json`，从中读取 `autotest` 配置 |

`status` 子命令的 JSON 响应字段：

| 字段 | 含义 |
|------|------|
| `status` | `RUNNING` / `COMPLETED` / `CRASHED` / `NOT_STARTED` |
| `cases_done` | 已完成的用例数 |
| `pass_count` / `fail_count` / `unknown_count` | 仅 `COMPLETED` 时给出 |
| `task_subdir` | `task_<timestamp>` 绝对路径，AutoTest 产物都在里面 |
| `log_tail` | runner 日志最近 5 行 |

---

## 五、目录布局一览

```
tools/test-tools/autotest/                # 本目录
├── README.md                              # 本文件
├── .gitignore                            # 排除运行期日志等
├── testcases_schema.md                    # testcases.json 字段规范
└── autotest-agent-0.1.1.tgz               # @autotest/agent 打包快照（被根 package.json 以 file: 引用，内含 hypium_mcp whl + 安装脚本）

# 引擎入口脚本（TypeScript 源码 → 编译进 HomeTrans dist/）：
#   源码：  src/test-tools/autotest/{self-test-runner, batch-launcher, testcases-tool, report-tool}.ts
#   编译后：dist/test-tools/autotest/{self-test-runner, batch-launcher, testcases-tool, report-tool}.js
# @autotest/agent 本体装在根 node_modules/@autotest/agent/dist/（由根 npm install 安装），
# 内含 assets/hypium_mcp-*.whl + dist/scripts/install-python-deps.js（npm install 时由 postinstall 自动执行安装 hypium_mcp）。
#
# 运行时 self-test-runner.js 经 HOMETRANS_TOOL_PATH → ~/.hometrans/config.json → 向上查找 解析到本目录，
# 但只是用作 cwd/产物定位；引擎本身由 batch-launcher.js 通过 require('@autotest/agent') 从根 node_modules 加载。
```

---

## 六、常见问题

**Q: `autotest 配置缺失 / api_key 没填`**
A: 跑 `ht init` 配置统一模型，它会写入 `~/.hometrans/config.json` 的 `autotest.unified_model` 并导出 `HOMETRANS_MODEL_*` 环境变量；或手动把 `autotest.unified_model.api_key` 改成真实 key；或设置 OS 环境变量 `HOMETRANS_MODEL_API_KEY`（兼容老版本 `TEST_API_KEY`）后重试。

**Q: `require('@autotest/agent')` 找不到 / `batch-launcher` 启动即 FAILED**
A: `@autotest/agent` 没装进根 `node_modules`。在 HomeTrans 根目录跑一次 `npm install`（它会把 `tools/test-tools/autotest/autotest-agent-0.1.1.tgz` 安装为 `@autotest/agent`）。确认 `node_modules/@autotest/agent/dist/index.js` 存在。

**Q: 报 `Prompt version 'vdefault' not found`**
A: `SingleAgent` 从 `model.unified.promptType` 取 prompt 版本，默认 `'default'` 会被拼成无效的 `'vdefault'`。`batch-launcher.js` 已通过构造器 `configOverrides` 默认注入 `v2.0`；如需换版本，设环境变量 `AUTOTEST_PROMPT_VERSION=v3.0`（可选 `v1.0`/`v2.0`/`v3.0`）。

**Q: 测试过程被打断，下次跑会冲突吗？**
A: 不会。`ht autotest selftest run` 启动时会读取上一次的 pid 文件，若其记录的 batch 进程仍存活则先杀掉；`task/` 目录在 agent 流程里也会被清空。

**Q: 想彻底重置一遍本地状态再跑？**
A: 删掉 `<output>/task/` 残留（`task_<ts>/`、`batch.pid`、`batch_stdout.log`）以及 `<output>/self_test_*.log` 即可。引擎依赖在根 `node_modules`，无需在本目录重装。

**Q: 想自己改 `testcases.json` 后再跑？**
A: 改完后跑一遍校验，再交给 `self-tester`（`setup=false`）：

```bash
ht autotest testcases validate <path-to-testcases.json>
```

只有打印 `VALIDATION PASSED` 才能用。

**Q: 报告里 `AutoTest 任务路径` 指向哪？**
A: 每条用例的 AutoTest 执行目录（报告 + 日志 + 截图），路径形如 `<output>/task/task_<ts>/<uuid>_<case_name>/`。报告里所有 case 都必须带这个字段。
