import {
  INTERACTION_ANALYSIS_CONTRACT_VERSION,
  type InteractionAreaExpected,
  type InteractionShardExpected
} from "../interaction-analysis/contracts.ts";

function commands(
  reqgenRoot: string,
  runDirectory: string,
  taskId: string
): string {
  return `
\`npm --prefix ${JSON.stringify(reqgenRoot)} run stagem -- query --input ${JSON.stringify(runDirectory)} --task ${JSON.stringify(taskId)} --area <area-ref>\`

\`npm --prefix ${JSON.stringify(reqgenRoot)} run stagem -- query --input ${JSON.stringify(runDirectory)} --task ${JSON.stringify(taskId)} --candidate <candidate-key>\`

\`npm --prefix ${JSON.stringify(reqgenRoot)} run stagem -- query --input ${JSON.stringify(runDirectory)} --task ${JSON.stringify(taskId)} --source <project-relative-file> --start <line> --end <line>\`
`;
}

export function renderInteractionTask(
  expected: InteractionShardExpected,
  reqgenRoot: string,
  runDirectory: string
): string {
  const units = expected.reviewUnits.map((unit) =>
    `- ${unit.reviewUnitKey}: anchor=${JSON.stringify(unit.controlAnchor)}; ` +
    `candidates=${unit.candidateKeys.join(", ")}`
  ).join("\n");
  return `# StageM candidate review

本任务只审核 Area \`${expected.areaRef}\` 中 scanner 已提出的候选。完整读取同目录的
\`expected.json\`。源码、UTG 和其他任务目录只读；唯一允许写入的是本目录的 \`output.json\`。
不得启动子 Agent。

## 职责边界

- 每个 candidate 恰好选择 \`accept\`、\`correct\` 或 \`exclude\`。不得输出 merge、unresolved
  或 discovery；本任务不负责找漏项，也不负责判断多个候选是否属于同一最终 Control。
- \`accept\` 表示 candidate 的完整 interaction 都与源码一致，不只是“控件确实存在”或“回调
  确实注册”。必须沿当前回调实际会执行的路径逐项核对 Control 名称、trigger、conditions，以及
  每个 Effect 的 kind、target、conditionKeys 和因果归属；任一字段错误都必须使用 \`correct\`。
- \`accept\` 的 interaction 必须至少包含一个用户可感知或业务上可观察的 Effect，并且不得保留
  \`kind=unknown\`。仅注册了 listener 不构成功能；空回调、只有注释、只读值、只构造或修改随后
  未使用的局部对象，都必须 \`exclude\`。scanner 未分类的调用必须沿调用链判断实际结果：例如
  \`setText(\"\")\` 应修正为清空输入内容，不能因为 scanner 写成 unknown 就 accept。
- HomeGraph 对 \`show\`、\`dismiss\`、\`setValue\` 等同名方法可能给出其他类的候选目标。若某个
  Effect 只来自与当前接收者类型不符的类，或无法从当前回调到达，必须在 correctedInteraction
  中删除。不得因为它带有 HomeGraph evidence 就保留。
- 在当前回调中注册、但要等用户再次点击或确认才执行的嵌套 listener，属于后续独立交互；当前
  candidate 只保留“打开相应界面/弹窗”等当前点击已经发生的 Effect，不得把后续确认按钮的
  提交、成功提示或跳转提前挂到当前 Action。异步请求完成回调仍可作为当前操作结果保留。
- 一个 ReviewUnit 表示 scanner 初步认为属于同一 Control 的一组 Action，必须整体核对；任务内
  可以包含多个 ReviewUnit，但全部只属于同一个 Area。
- candidate 是源码定位种子。存在但某些 Effect 细节静态不可知时，保留已经核实的交互与
  unknown 字段，但必须使用 \`correct\` 提交完整 correctedInteraction 和 citation，并在 rationale
  中说明源码缺少的具体信息。不要仅因字段不全 exclude，也不要用 unknown 掩盖源码已经能够确认的
  Effect。rationale 已经说出了用户可感知结果时，correctedInteraction 必须结构化记录该结果。
- correct 必须提交完整 correctedInteraction 和真实 citations；exclude 必须给出 reasonCode。
- 不创建 Area 或 UTG link，不写最终 Control/Action ID，也不要用可见文字或业务描述充当身份。

## ReviewUnits

${units || "- 无 candidate；正常情况下不会创建空 review task。"}

## 查询
${commands(reqgenRoot, runDirectory, expected.taskId)}

## 输出与校验

输出 JSON：\`contractVersion=${INTERACTION_ANALYSIS_CONTRACT_VERSION}\`、逐字复制 \`taskId\` 和
\`inputFingerprint\`、\`finalized=true\`、\`decisions=[]\`。除这些字段外不要添加字段。

\`npm --prefix ${JSON.stringify(reqgenRoot)} run stagem -- check-task --input ${JSON.stringify(runDirectory)} --task ${JSON.stringify(expected.taskId)}\`

校验失败时只修正本目录的 \`output.json\`；通过后结束。
`;
}

export function renderInteractionAreaTask(
  expected: InteractionAreaExpected,
  reqgenRoot: string,
  runDirectory: string
): string {
  return `# StageM Area reconciliation and discovery

本任务是 Area \`${expected.areaRef}\` 唯一的统一归并与漏项发现任务。只有依赖的 candidate-review
任务全部通过后才可启动。完整读取同目录的 \`expected.json\`；源码、UTG、review 输出和其他任务
目录只读，唯一允许写入的是本目录的 \`output.json\`。不得启动子 Agent。

## 职责

1. 通过 query 查看全部 review 结果和源码，在整个 Area 范围内一次性检查 scanner 是否漏掉交互。
2. 把所有 accept/correct 候选以及本任务的 discovery 划分成完整 Control，再在每个 Control 内
   划分 Action。同一个真实控件无论来自 XML、binding、listener 或源码补充，都只能进入一个
   Control group；同一控件的 click、long-press、toggle 等分别进入对应 Action group。
3. review 已 exclude 的候选默认不能进入 group；只有新源码 citation 能证明它存在时，才写入
   restorations 并归组。
4. Agent 只提交结构化身份事实，不写最终 ID。Control identityAnchor 优先使用 resource-id、
   preference-key、menu-id 或 test-tag；其次使用限定 binding-symbol；最后才使用包含源码路径和
   owner 的 ast-binding。Action identityAnchor 使用 callback-symbol、xml-handler 或 binding-site。
   可见文字、目标页面和业务描述不能作为身份锚点。
5. \`controlGroupKey\` 与 \`actionGroupKey\` 只是本 output 内部引用标签。Node 会根据 caseId、
   Area、结构化锚点和 trigger 生成最终稳定 ID，并拒绝同一 Area 内重复锚点。
6. 已知交互的部分字段无法静态确定时仍保留交互；未知字段保持 unknown 或省略。只有源码确实
   无法完成整个 Area 的检查时才把 coverage 标为 incomplete。
7. UTG Area/link 已冻结。可以报告源码导航，但不得创建页面或 link。
8. 对全部 review 结果做 Area 级最终复核。review 接纳的 interaction 如果漏掉、错分或错误保留了
   Effect，写入 \`overrides[]\` 并以 \`correct\` 提交完整 interaction；如果 listener 没有用户可感知
   或业务上可观察的结果，使用 \`exclude\`。不能仅分组后原样放行，也不能用 discovery 叠加一个
   已有 Action 来掩盖错误的原 interaction。

## 查询
${commands(reqgenRoot, runDirectory, expected.taskId)}

对 Area task 执行 \`query --area\` 会同时返回全部 review decision 和有效 candidate；
\`query --candidate\` 返回单个 scanner candidate 与对应 review decision。

## 输出与校验

输出 JSON：\`contractVersion=${INTERACTION_ANALYSIS_CONTRACT_VERSION}\`、逐字复制 \`taskId\` 和
\`inputFingerprint\`、\`finalized=true\`，以及：

- \`restorations[]\`：只包含有新 citation 的恢复项；
- \`overrides[]\`：只覆盖 review 已 accept/correct 的候选；每项选择 \`correct\` 或 \`exclude\`，
  correct 提交完整 correctedInteraction，exclude 提交 reasonCode，二者都提交 rationale 和 citation；
- \`discoveries[]\`：完整 interaction、identityAnchors、rationale 和 citations；
- \`controlGroups[]\`：每组含唯一 identityAnchor、candidateKeys、discoveryKeys 和非空 actions；
- 每个 action 含 trigger、identityAnchor、candidateKeys、discoveryKeys；
- \`coverage\`：status 与 rationale。

每个最终被接纳的 candidate/discovery 必须在一个 Control、一个 Action 中恰好出现一次；review
或 Area override 排除的项不得出现。完成后运行：

\`npm --prefix ${JSON.stringify(reqgenRoot)} run stagem -- check-task --input ${JSON.stringify(runDirectory)} --task ${JSON.stringify(expected.taskId)}\`

校验会读取 review 依赖、核对全集守恒、citation、Area 范围和锚点唯一性。失败时只修正本任务的
\`output.json\`；通过后结束。
`;
}
