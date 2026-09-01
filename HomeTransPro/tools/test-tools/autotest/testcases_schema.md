# testcases.json 生成规范

> 本文件是 `testcases.json` 的**唯一权威格式定义**。
> 生成 `testcases.json` 时，必须严格遵循本规范。

---

## 1. 文件结构

根元素必须是 **JSON 数组 `[]`**，每个元素是一个测试用例对象。

```json
[
  { ... },
  { ... }
]
```

## 2. 测试用例对象（4 个必填字段）

| 字段 | 类型 | 说明 | 示例 |
|------|------|------|------|
| `case_name` | `string` | 测试场景标题，来自 `### Scenario:` | `"冷启动初始化后正常进入主页面"` |
| `bundle_name` | `string` | HarmonyOS 应用包名 | `"com.example.tuku"` |
| `app_name` | `string` | 应用显示名称（不要翻译，保持原始值） | `"Tuku"` |
| `test_steps` | `string` | 测试步骤文本（见下方模板） | 见第 3 节 |

> **不允许**出现其他字段（如 `id`、`priority`、`preconditions`、`spec_id` 等）。

## 3. `test_steps` 字符串模板

每个测试用例的 `test_steps` 必须严格按以下模板生成：

```
动作：{actions}
预期结果：{expected_results}
```

`test_steps` 中**只包含** `动作：` 和 `预期结果：` 两行，不包含任何段落头（如 `【说明】`、`【待测应用信息】`、`【测试用例】` 等）。

### 变量说明

| 变量 | 来源 | 处理规则 |
|------|------|----------|
| `{actions}` | `test_case.md` 中的 `- 动作：` 行 | 所有应用名引用（如"图库应用"、"Tuku"等）替换为 `bundle_name` |
| `{expected_results}` | `test_case.md` 中的 `- 预期结果：` 行 | 原样使用，同样执行 app_name → bundle_name 替换 |

## 4. 完整示例

```json
[
  {
    "case_name": "冷启动初始化后正常进入主页面",
    "bundle_name": "com.example.tuku",
    "app_name": "Tuku",
    "test_steps": "动作：打开com.example.tuku\n预期结果：文件夹网格主页面成功展示文件夹列表"
  },
  {
    "case_name": "首次打开应用-授权通过-展示所有文件夹",
    "bundle_name": "com.example.tuku",
    "app_name": "Tuku",
    "test_steps": "动作：打开com.example.tuku -> 点击允许按钮授予媒体访问权限\n预期结果：权限授予成功，跳转到文件夹网格主页面，可见所有包含媒体的文件夹"
  }
]
```

## 5. 禁止字符串

以下字符串**不得出现在 `test_steps` 中的任何位置**。如果 `test_case.md` 源文件中包含这些内容，提取时必须删除或改写：

| 禁止字符串 | 原因 | 处理方式 |
|------------|------|----------|
| `前置条件` | 前置条件不应进入测试步骤 | 删除含该词的句子 |
| `Spec:` | Spec 引用不应出现 | 删除 |
| `Scenario:` | Scenario 引用不应出现 | 删除 |
| `ability_name:` | 不允许出现在 test_steps 中 | 删除 |
| `module_name:` | 不允许出现在 test_steps 中 | 删除 |

> **不得出现任何 `【xxx】` 段落头**（如 `【说明】`、`【待测应用信息】`、`【测试用例】`、`【前置条件】` 等）。`test_steps` 只包含 `动作：` 和 `预期结果：` 两行。

## 6. 错误格式示例

### 错误 1：使用结构化对象数组代替纯文本字符串

```json
{
  "test_steps": [
    { "step": 1, "action": "launch_app", "params": { "bundle_name": "..." } }
  ]
}
```
**正确做法**: `test_steps` 必须是字符串，不是数组。

### 错误 2：根元素是对象而非数组

```json
{
  "spec_id": "SPEC-01",
  "test_cases": [ ... ]
}
```
**正确做法**: 根元素必须是 `[ ... ]`。

### 错误 3：包含段落头

```json
{
  "test_steps": "【说明】\n...\n\n【待测应用信息】\napp_name: Tuku\nbundle_name: com.example.tuku\n\n【测试用例】\n动作：...\n预期结果：..."
}
```
**正确做法**: `test_steps` 中不允许任何 `【xxx】` 段落头，只包含 `动作：` 和 `预期结果：` 两行。

### 错误 4：包含额外字段

```json
{
  "id": "TC-001",
  "priority": "P0",
  "preconditions": ["..."],
  "case_name": "...",
  "test_steps": "..."
}
```
**正确做法**: 只允许 `case_name`、`bundle_name`、`app_name`、`test_steps` 四个字段。

### 错误 5：缺少必要行

```json
{
  "test_steps": "打开图库应用 -> 检查主页面"
}
```
**正确做法**: 必须包含 `动作：` 和 `预期结果：` 两行。

## 7. 验证

生成后必须运行验证脚本：

```bash
node "$HOMETRANS_HOME/dist/test-tools/autotest/testcases-tool.js" validate "<path-to-testcases.json>"
```

只有输出 `VALIDATION PASSED` 才算生成成功。
