# a2h-spec-generate-batch 预期输出目录

假设调用参数为：

```text
reqs_dir=C:\.app-reqgen\my-android-project--2026-08-08_09-13-42\generation
req_range=1..2
```

预期目录结构如下：

```text
~\.app-reqgen\my-android-project--2026-08-08_09-13-42\generation
├── req-1.txt
├── req-2.txt
├── REQ.md                              # 可选：上游生成的完整需求汇总
└── specs\
    ├── 1\                              # req-1.txt 的 a2h-spec-generate 输出
    │   ├── <feature-a>-SPEC.md
    │   ├── <feature-b>-SPEC.md         # 一个 REQ 文件可能生成多个 SPEC
    │   └── .trace\
    │       ├── <feature-a>.md
    │       └── <feature-b>.md
    ├── 2\                              # req-2.txt 的 a2h-spec-generate 输出
    │   ├── <feature-c>-SPEC.md
    │   └── .trace\
    │       └── <feature-c>.md
    ├── conversion-order.md             # a2h-spec-order 生成的全局实现顺序
    ├── conversion-order.trace.md       # 跨页面排序的决策记录
    └── specs.json                      # Bench 校验后生成的 SPEC 清单
```

编号目录与输入文件一一对应：`req-<idx>.txt` 的输出写入 `specs/<idx>/`。每个 `<feature>-SPEC.md` 都应有同名的 `.trace/<feature>.md`。所有编号目录生成并通过审计后，`a2h-spec-order` 在 `specs/` 根目录写入三个全局产物。

每条成功 trace 的 `## Status` 块必须携带四个非 pending 字段（`owning-page`、`page-path`、`page-order`、`page-order-acceptance`，且同一编号目录内 `page-order` 从 1 起连续）；成功 trace 仍为 `pending` 表示该页面批次未完成 `a2h-spec-generate` Step 4，此时不得调用 `a2h-spec-order`。`no_recall` / `error` trace 无对应 SPEC，刻意保持 `pending`，审计时豁免。
