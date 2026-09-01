# ui_elements.json — static-UTG variant (producer schema)

This is the schema **provided by UTG upstream** (passed to TCG via the `ui-elements-path`
parameter). UTG produces `ui_elements.json` from a static-UTG zip
(nodes/edges/phase_plan + e2/e3 logs).

It reuses the same element / flow **field names** for TCG-derive compatibility, but carries
**static-UTG-derived** locators (`text` only — no runtime bounds) plus a top-level `gaps[]`
aggregated from phase_plan + e2/e3 logs.

## Top-level

```json
{
  "pages":  [ ... ],
  "flows":  [ ... ],
  "gaps":   [ ... ],
  "extraction_note": "..."
}
```

> ponytail: no `app_info` top-level field — TCG never reads it from inside ui_elements.json.

## `pages[]`

```json
{
  "page_id": "compose_route_SONG",
  "page_name": "compose-route:SONG",
  "page_name_cn": "SongScreen",
  "component_type": "Screen",
  "component_name": "compose-route:SONG",
  "description": null,
  "repr_text": ["歌曲", "菜单", "搜索", "..."],
  "elements": [ ... ],
  "_display_texts": ["已选中 %d 项", "..."],
  "_kind": "compose-route"
}
```

| field | source | notes |
|---|---|---|
| `page_id` | `node.id` slugified | typed-uri → snake_case; `@path:line` instances append `basename_line` (e.g. `overlay_YesNoDialog_FolderMenuDialog_47`) |
| `page_name` | `node.id` | raw typed-uri |
| `page_name_cn` | `node.label` / `node.name` | human-readable |
| `component_type` | fixed | always `"Screen"` |
| `component_name` | `node.id` | |
| `description` | fixed | always `null` |
| `repr_text` | first `expected.title_any` + first 5 `elements[].element_name` | ≤8 items, for req matching |
| `elements[]` | `node.widgets[]` (kind=action) + edge-inferred | see below |
| `_display_texts` | `node.widgets[]` (kind=text) + `node.expected.title_any` | display-only assertion targets, **inlined** (static has no separate `page.parsed.json`) |
| `_kind` | `node.kind` | `activity / compose-route / compose-route-variant / sheet / sheet-screen / dialog / menu / mode / pager-page / fragment` |

### `elements[]`

```json
{
  "element_id": "歌曲_0",
  "element_name": "歌曲",
  "element_type": "Clickable",
  "locator": {
    "type": "text",
    "value": "歌曲"
  },
  "bounds": [0, 0, 0, 0],
  "source": "static-utg",
  "_at": "app/src/main/java/com/salt/music/ui/screen/song/SongScreen.kt:43",
  "_gesture": "onClick",
  "_via": "FirstScreenMenuIcon",
  "_trigger_targets": ["overlay:SongSortDialog"]
}
```

| field | source | notes |
|---|---|---|
| `element_id` | slug of `widget.text` / `widget.widget`, + index | unique within page |
| `element_name` | `widget.text`, or `"<widget>@<basename>"` when text-less | on-screen copy or composable-name fallback |
| `element_type` | `widget.kind` | `"input"` → `TextInput`; else `Clickable` |
| `locator` | `widget.text` present → `{type:"text", value:<text>}`; else `{type:"bounds", value:""}` | text-only — no real bounds in static scan |
| `bounds` | fixed | always `[0,0,0,0]` placeholder (TCG soft-check skips) |
| `source` | origin tag | `"static-utg"` (from `node.widgets[]`) / `"static-utg-edge-inferred"` (synthesized from `edge.args.label` when no widget match) |
| `_at` | `widget.at` | source `file:line`, for LLM-agent disambiguation |
| `_gesture` | `widget.gesture_param` | optional |
| `_via` | `widget.via` | parent composable, optional |
| `_trigger_targets` | `widget.trigger_targets` | node-ids this widget triggers, optional |

> Only `widget.kind === "action"` widgets become elements. `kind === "text"` widgets
> (display-only) are routed to `_display_texts` instead.

## `flows[]` — directed edges (onClick-trigger only)

```json
{
  "flow_id": "overlay_MainMenuUI_e1",
  "source_page_id": "activity_MainActivity",
  "trigger_event": {
    "event_id": "overlay_MainMenuUI_e1_click",
    "event_type": "CLICK",
    "target_element_id": "菜单_1",
    "description": "点击「菜单」"
  },
  "target_page_id": "overlay_MainMenuUI",
  "transition_type": "Navigate_overlay",
  "source": "static-utg-edge"
}
```

| field | source | notes |
|---|---|---|
| `flow_id` | synthesized | `<target_page_id>_e<index>` |
| `source_page_id` / `target_page_id` | `edge.source` / `edge.target` slugified | |
| `trigger_event.event_id` | synthesized | `<flow_id>_click` |
| `trigger_event.event_type` | `edge.args.gesture` | `tap` → `CLICK`; `double_tap` → `DOUBLE_TAP`; `long_press` → `LONG_PRESS` |
| `trigger_event.target_element_id` | reverse-lookup `widget.at` matching `edge.trigger`'s `file:line` in source page's elements; fallback synthesize from `edge.args.label` | may be `""` if neither resolves (TCG Rule 2 tolerates) |
| `trigger_event.description` | prefer `nl_hints_answers` Chinese narrative (key=`<label>\|<target_id>`); fallback `点击「<args.label>」`; final fallback raw `trigger` string | LLM-friendly Chinese narrative when available |
| `transition_type` | `MECHANISM_MAP[edge.mechanism]` | see table below |
| `source` | fixed | `"static-utg-edge"` |

### mechanism → transition_type mapping

| `edge.mechanism` | `transition_type` |
|---|---|
| `compose-navigate` | `Navigate_compose` |
| `open-overlay` | `Navigate_overlay` |
| `startActivity-explicit` | `Navigate_activity` |
| `enter-mode` | `Navigate_mode` |
| `pager-swipe` | `Swipe_pager` |
| `data-variant` | `Data_variant` |
| `fragment-transaction` | `Navigate_fragment` |
| (unknown) | `Navigate_compose` (default) |

### Filter: only onClick-family triggers are emitted

Edge `trigger` must match `^(onClick|onLongClick|onDoubleClick|onClickLabel)@(.+)$`.
Non-click triggers are skipped:
- `startDestination@...` (app launch — not a user click)
- `render-branch@...` (data-variant state branch — not a click)
- `FxActivity@...` (fragment host load — not a click)

## `gaps[]` — three structural types

```json
// type=page: BYPASS nodes (from phase_plan_nodes.json level=BYPASS)
{"type": "page", "location": "<page_id>", "reason": "BYPASS_paywall: paywalled — never entered"}

// type=flow: orphan overlays / dropped OS-mediated / ambiguous call-graph hops (from e2.log / e3.log)
{"type": "flow", "location": "<page_id | __os_mediated__ | __ambiguous__>", "reason": "..."}

// type=element: 0-element pages (page has 0 widgets from static scan)
{"type": "element", "location": "<page_id>", "reason": "page has 0 elements from static scan"}
```

### BYPASS phases (from `phase_plan_nodes.json`)

| phase | level | reason |
|---|---|---|
| `P0_fresh` | AUTO | reachable on fresh install |
| `P0b_content_empty` | AUTO | empty-library render state (visit before media push) |
| `P1_content` | AUTO_ADB | populate content (adb push + media scan) |
| `BYPASS_paywall` | BYPASS | paywalled — never entered |
| `BYPASS_env` | BYPASS | env-locked (flavor / OEM / hardware / expired time window) |
| `BYPASS_orphan` | BYPASS | no static route from home |

### e2.log / e3.log parsed lines

- `orphan overlays ... [...]` → one `type=flow` gap per orphan overlay id
- `OS-mediated entry point(s) dropped [...]` → one summary `type=flow` gap (location=`__os_mediated__`)
- `call-graph hops REFUSED as ambiguous [...]` → one summary `type=flow` gap (location=`__ambiguous__`)

## `extraction_note`

Fixed string describing the data provenance and limitations:
- Source: static-UTG zip (nodes/edges/phase_plan + e2/e3 logs)
- Locators: text-only (no runtime bounds)
- bounds: `[0,0,0,0]` placeholder
- display_texts: inlined in `page._display_texts` (no separate `page.parsed.json`)
- Source file:line carried in `element._at` for LLM-agent disambiguation

## Consumer rules (TCG generator S2/S3)

The TCG generator consumes this `ui_elements.json` as a soft reference. Four rules govern the UTG-provided shape:

### 1. Locators are screen copy — adopt verbatim

`element_name` / `locator.value` (type=`text`) is the on-screen copy from the static scan. Adopt it **verbatim** (`「{copy}」`) at the **highest** reliability tier. When `widget.text` is absent (icon-only), `element_name` falls back to `<widget>@<basename>` and `locator` is `{type:"bounds", value:""}` — disambiguate via `_at` (source `file:line`) or surrounding context.

### 2. Flow tolerance — absent metadata is a plain CLICK

`transition_type` is finer-grained (7 variants) but consumers may treat any value as plain **CLICK**. `target_element_id` may be `""` when neither widget reverse-lookup nor `args.label` resolves — treat as a plain click on the source page (use `description` for natural-language guidance).

### 3. gaps → `review_notes` logging

The produced `ui_elements.json` carries **no** `audit_hooks` / `ui_elements_gaps` field — gap surfacing to humans happens via `review_notes` logging. BYPASS_* gaps are informational (these nodes are intentionally skipped); orphan / OS-mediated / ambiguous gaps are structural limits of static scan. Log them into `review_notes.md` `残留缺陷` for human follow-up.

### 4. `_display_texts` is inlined

The static variant inlines display-only texts in `page._display_texts` (no separate `page.parsed.json`). Use it for assertion-target lookup beyond the interactive `elements[]`.

## Field naming convention

Fields **without** `_` prefix are part of the producer schema (TCG-derive compatible).

Fields **with** `_` prefix (`_at`, `_gesture`, `_via`, `_trigger_targets`, `_display_texts`,
`_kind`) are static-UTG-specific extensions — TCG soft-check ignores them, LLM agents may
optionally use `_at` (source `file:line`) for precise element disambiguation.
