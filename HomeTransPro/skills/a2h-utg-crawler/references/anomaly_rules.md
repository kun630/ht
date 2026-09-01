# Anomaly Detection & Handling Rules

这是 crawl_engine 在每次点击候选后判定"是否撞上异常场景"的规则表，以及对应处理策略。
词表的可调部分放在 `config.json` 的 `anomaly` 段，本文件解释语义与优先级，供主 agent 和维护者参考。

## 处理总原则

1. **永不进入敏感流程**：登录、注册、支付、实名、人脸、授权绑定、充值提现等。这类入口只在 UTG 中记一条 `blocked` 边，绝不点进去、绝不输入任何凭据。
2. **优先自动消解，其次升级**：能用通用关闭键/返回键关掉的弹窗、广告、引导层，引擎自动处理，不打扰主 agent。判断不清或消解失败才升级。
3. **不改变设备状态**：权限弹窗一律拒绝；不开启定位/通知/蓝牙等系统开关。

## 三层漏斗

### ① 硬规则检测（crawl_engine 内置，零成本即时）

点击候选并 `wait_idle` 后，按下列顺序判定：

| 信号 | 判定来源 | 归类 |
|------|----------|------|
| 当前焦点包名 ≠ 目标 package | `dumpsys window` 的 `mCurrentFocus` | `external`（跳出 App） |
| 焦点/包名命中 `permission_dialog_packages` | 焦点包名 | `permission`（系统权限框） |
| view tree 文本命中 `sensitive_terms` 且页面以该流程为主 | dump XML 文本聚合 | `sensitive`（登录/支付等） |
| 输入法弹起 `mInputShown=true` | `dumpsys input_method` | `text_input`（文本录入流） |

> 注意 `sensitive_terms` 命中需结合语境：候选**文案本身**是敏感词（如按钮写"立即登录"）→ 视为敏感入口，标 blocked 不点进；若只是普通页面里恰好出现该词 → 不算异常。引擎用"候选 text/content-desc 命中"优先于"全页命中"来降低误判。

### ② 自动消解尝试（引擎执行，不升级）

命中 `external` / `permission` / `text_input` 时：

- **permission**：在当前弹窗里找 `permission_deny_labels`（拒绝/DENY）并点击；找不到则 `press_back`。
- **text_input**：`press_back` 收起输入法。
- **external / 普通弹窗广告**：依次尝试
  1. 在 view tree 中找 `auto_dismiss_labels`（关闭/取消/跳过/以后再说/X…）对应的可点元素并点击；
  2. 找不到 → `press_back`。
- 处理后重新读焦点：**回到目标 App** → 把引发异常的候选在 UTG 标 `blocked=<reason>`，**不深入**，继续该父页下一个候选；**仍未回到** → 升级（③）。

`sensitive` 一律不尝试进入：直接标 `blocked=sensitive`，记录入口存在即可。

### ③ 升级主 agent（escalation）

触发条件：自动消解后仍不在目标 App、或引擎无法判断当前是"合法新页面"还是"异常层"。

引擎写出 escalation 请求（含截图路径、当前焦点、view tree 摘要、引发候选上下文），暂停并轮询主 agent 的决策文件。主 agent 可返回：

| 决策 | 含义 | 引擎动作 |
|------|------|----------|
| `dismiss` | 是弹窗/广告，关掉继续 | 调 AutoGLM：「关闭当前弹窗/广告并返回 App 主流程，严禁登录、严禁支付、严禁输入个人信息」，成功后继续 |
| `skip_branch` | 放弃这条分支 | 标 blocked，回父页继续其余候选 |
| `treat_as_page` | 其实是合法新页面 | 当作正常新页采集 + 入队 |
| `abort` | 整体停止 | 保存状态退出 |

所有升级给 AutoGLM 的 prompt 都必须重申安全约束：**严禁登录 / 支付 / 授权 / 输入个人信息**。

## 维护说明

- 新增一类需跳过的入口 → 加进 `config.json` 的 `sensitive_terms`。
- 新增一种通用关闭按钮文案 → 加进 `auto_dismiss_labels`。
- 词表为子串匹配（大小写不敏感），尽量用稳定、低歧义的短词。
