# Android BFS Crawl Tools

This folder contains standalone runtime UI crawl utilities for Android apps.
`android_viewtree_bfs_crawler.ts` is the crawler used by the
`a2h-test-case-generation` skill when it needs to produce Android runtime
view-tree dumps.

## `android_viewtree_bfs_crawler.ts`

`android_viewtree_bfs_crawler.ts` uses ADB + `uiautomator dump` to traverse
reachable pages, write page snapshots, and record crawl diagnostics.

Typical command:

```powershell
node .\tools\bfs-crawl\android_viewtree_bfs_crawler.ts `
  --package com.example.app `
  --device <adb-serial> `
  --output C:\path\to\bfs_output `
  --max-depth 6 `
  --max-pages 500 `
  --max-scrolls 10 `
  --skip-same-activity
```

Main outputs:

- `index.json`: committed page metadata.
- `page_*/meta.json`, `page_*/view.xml`, `page_*/screenshot.png`: per-page evidence.
- `gaps.json`: explicit coverage gaps such as input-required controls, skipped destructive actions, weak locators, and external-app blocks. This is a manual-review supplement, not part of `ui_elements.json`.
- `crawl_stats.json`: crawl counters, termination reason, and persisted learned root recovery paths with success/failure scores.
- `crawl_decisions.jsonl`: append-only decision trace for skipped, merged, or navigated queue items.

The crawler is pure script execution. It does not require an AI model.

## Convert Crawl Output To `ui_elements.json`

The mapping conversion is handled by the converter that ships next to the crawler:

```powershell
node .\tools\bfs-crawl\convert_to_ui_elements.ts `
  --dump C:\path\to\bfs_output `
  --out C:\path\to\bfs_output\ui_elements.json `
  --package com.example.app
```

`convert_to_ui_elements.ts` reads the crawler dump directly from `meta.json` and
`view.xml`. No extra parser script is required between crawler output and
`ui_elements.json`. The converter targets the common dump contract
(`page_*/meta.json` + `view.xml`) and preserves the existing `ui_elements.json`
shape. It does not consume crawler diagnostics such as `gaps.json`,
`crawl_stats.json`, or `crawl_decisions.jsonl`; treat those files as
supplementary reports for manual follow-up.

## Relationship To The TCG Skill

`a2h-test-case-generation` takes `ui_elements.json` as an optional **input**
(`ui-elements-path`); it does not produce one itself. Run this two-step pipeline
by hand when you want to supply it:

```text
tools/bfs-crawl/android_viewtree_bfs_crawler.ts   → dump (page_*/meta.json + view.xml)
tools/bfs-crawl/convert_to_ui_elements.ts         → ui_elements.json
```

then pass the result as `ui-elements-path`. When it is absent the skill records
"no ui_elements" and skips the corresponding soft checks — a documented
degradation, not an error.

The crawler produces the common dump contract consumed by
`convert_to_ui_elements.ts`. Diagnostics (`gaps.json`, `crawl_stats.json`,
`crawl_decisions.jsonl`) remain supplementary reports for manual follow-up and
are not inlined into `ui_elements.json`.
