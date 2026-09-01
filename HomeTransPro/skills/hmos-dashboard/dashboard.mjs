#!/usr/bin/env node

/**
 * HomeTrans dashboard — Node.js native runtime.
 *
 * This is intentionally dependency-free (only Node.js built-ins).
 * Requires Node.js >=22.18.0.
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DeviceCaptureManager } from './device_capture.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIN_NODE_VERSION = [22, 18, 0];

function supportsNodeVersion(version = process.versions.node) {
  const actual = String(version).split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < MIN_NODE_VERSION.length; index += 1) {
    if ((actual[index] ?? 0) > MIN_NODE_VERSION[index]) return true;
    if ((actual[index] ?? 0) < MIN_NODE_VERSION[index]) return false;
  }
  return true;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function readJson(file) {
  const raw = readText(file);
  if (raw == null) return null;
  try { return JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return null; }
}

function exists(file) {
  try { return fs.existsSync(file); } catch { return false; }
}

function firstExisting(candidates) {
  return candidates.find(exists) ?? null;
}

function listFiles(dir, predicate = () => true) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(dir, entry.name))
      .filter(predicate);
  } catch { return []; }
}

function statusBucket(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (/^(done|complete|completed|success|passed|pass|ok|implemented|encoded)$/.test(value) || /已完成|完成|通过|已实现|已编码/.test(value)) return 'done';
  if (/block|fail|error|阻塞|失败/.test(value)) return 'blocked';
  if (/running|progress|active|进行|执行中/.test(value)) return 'in_progress';
  if (/skip|跳过/.test(value)) return 'skipped';
  return 'not_started';
}

function statusLabel(bucket) {
  return ({ done: '已完成', blocked: '阻塞', in_progress: '进行中', skipped: '已跳过', not_started: '未开始' })[bucket] ?? '未开始';
}

function parseArgs(argv) {
  const args = { projects: [], requirements: [], usageSources: [], port: 8765, once: false, out: '', open: true, config: '', hmosHap: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--config') args.config = argv[++i] ?? '';
    else if (token === '--hmos-hap') args.hmosHap = argv[++i] ?? '';
    else if (token === '--port') args.port = Number(argv[++i] ?? 8765);
    else if (token === '--once') args.once = true;
    else if (token === '--out') args.out = argv[++i] ?? '';
    else if (token === '--no-open') args.open = false;
    else if (token === '--codex') args.usageSources.push('codex');
    else if (token === '--claude-code') args.usageSources.push('claude');
    else if (token === '--opencode') args.usageSources.push('opencode');
    else if (token === '--deveco-code') args.usageSources.push('deveco');
    else if (token === '--usage-source') args.usageSources.push((argv[++i] ?? '').toLowerCase());
    else if (token === '--requirements') {
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) args.requirements.push(argv[++i]);
    } else if (token === '--help' || token === '-h') args.help = true;
    else if (!token.startsWith('--')) args.projects.push(token);
    else throw new Error(`不支持的参数：${token}`);
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) throw new Error(`端口无效：${args.port}`);
  return args;
}

function helpText() {
  return `HomeTrans Node 看板（Node.js >=22.18.0，不需要 Python）

用法：
  node dashboard.mjs <Harmony工程...>
  node dashboard.mjs --config dashboard.config.json
  node dashboard.mjs --config dashboard.config.json --port 8765
  node dashboard.mjs --config dashboard.config.json --once --out dashboard.html

参数：
  --config <file>       读取与 Python 版兼容的 projects 配置
  --hmos-hap <file>     单工程模式显式指定工程外的 signed HAP；多工程请在各 project 中配置 hmos_hap
  --requirements <...> 显式指定 REQ.txt
  --usage-source <id>  Agent 用量来源：auto/claude/codex/opencode/deveco/none（可重复）
  --claude-code        仅读取 Claude Code，等价于 --usage-source claude
  --codex              仅读取 Codex，等价于 --usage-source codex
  --opencode           仅读取 OpenCode，等价于 --usage-source opencode
  --deveco-code        仅读取 DevEco Code，等价于 --usage-source deveco
  --port <number>       动态服务端口，默认 8765
  --once --out <file>  导出静态看板
  --no-open             不自动打开浏览器`;
}

function pipelineRunContext(root) {
  const candidates = [
    path.join(root, '.hometrans', 'pipeline-checkpoint.md'),
    path.join(root, 'pipeline-checkpoint.md'),
  ];
  for (const file of candidates) {
    const text = readText(file);
    const raw = text?.match(/^\s*-\s*arguments:\s*(.+)$/im)?.[1]?.trim();
    if (!raw) continue;
    const values = {};
    for (const key of ['SRC', 'HMOS', 'SPEC', 'OUTPUT']) {
      const match = new RegExp(`(?:^|\\s)${key}=([\\s\\S]*?)(?=\\s+[A-Z][A-Z0-9_]*=|$)`).exec(raw);
      if (!match) continue;
      values[key] = match[1].trim().replace(/^(["'])(.*)\1$/, '$2');
    }
    return { file, ...values };
  }
  return {};
}

function inferEntryPaths(entry) {
  const root = path.resolve(entry.path);
  const context = pipelineRunContext(root);
  const inferredAndroid = context.SRC && exists(context.SRC) ? path.resolve(context.SRC) : '';
  const inferredHmos = context.HMOS && exists(context.HMOS) ? path.resolve(context.HMOS) : '';
  const androidProject = entry.android_project_dir || inferredAndroid;
  const inferredUiInfo = androidProject ? path.join(androidProject, 'ui_info') : '';
  return {
    ...entry,
    path: root,
    android_project_dir: entry.android_project_dir || inferredAndroid,
    ui_info_root: entry.ui_info_root || inferredUiInfo,
    hmos_capture_project_dir: entry.hmos_capture_project_dir || inferredHmos,
    pipeline_checkpoint_path: entry.pipeline_checkpoint_path || context.file || '',
  };
}

function loadEntries(args) {
  let entries = args.projects.map((projectPath) => ({ name: path.basename(path.resolve(projectPath)), path: projectPath }));
  let requirements = [...args.requirements];
  let androidPaths = [];
  let specNames = {};
  let usageSources = [...args.usageSources];
  let architectureOutputDir = '';
  let architectureArtifactsDir = '';
  let pipelineConfig = {};
  if (args.config) {
    const configPath = path.resolve(args.config);
    const config = readJson(configPath);
    if (!config) throw new Error(`配置文件不是有效的 UTF-8 JSON：${configPath}`);
    const base = path.dirname(configPath);
    const resolveConfiguredPath = (value, key = '配置项') => {
      if (!value) return '';
      if (typeof value !== 'string') throw new Error(`${key} 必须是路径字符串`);
      return path.isAbsolute(value) ? value : path.resolve(base, value);
    };
    entries = (config.projects ?? []).map((item) => {
      const raw = typeof item === 'string' ? item : item.path;
      const resolved = path.isAbsolute(raw) ? raw : path.resolve(base, raw);
      const objectItem = typeof item === 'object' ? item : {};
      return {
        ...objectItem,
        name: objectItem.name || path.basename(resolved),
        path: resolved,
        ui_capture_dir: resolveConfiguredPath(objectItem.ui_capture_dir),
        ui_info_root: resolveConfiguredPath(objectItem.ui_info_root),
        android_project_dir: resolveConfiguredPath(objectItem.android_project_dir),
        android_apk: resolveConfiguredPath(objectItem.android_apk),
        android_adb: resolveConfiguredPath(objectItem.android_adb),
        hmos_capture_project_dir: resolveConfiguredPath(objectItem.hmos_capture_project_dir),
        hmos_hap: resolveConfiguredPath(objectItem.hmos_hap),
        hmos_hdc: resolveConfiguredPath(objectItem.hmos_hdc),
      };
    });
    requirements = [...requirements, ...(config.requirements ?? []).map(resolveConfiguredPath)];
    androidPaths = (config.android_paths ?? []).map((item) => (
      path.isAbsolute(item) ? item : path.resolve(base, item)
    ));
    specNames = config.spec_names ?? {};
    usageSources = [...usageSources, ...(config.usage_sources ?? [])];
    architectureOutputDir = resolveConfiguredPath(config.architecture_output_dir);
    architectureArtifactsDir = resolveConfiguredPath(config.architecture_artifacts_dir);
    pipelineConfig = Object.fromEntries([
      'specs_json', 'pages_json', 'ui_pipeline_state', 'spec_pipeline_state',
      'spec_design_dir', 'page_design_dir',
    ].map((key) => [key, resolveConfiguredPath(config[key], key)]).filter(([, value]) => value));
  }
  if (!entries.length) throw new Error('没有目标工程。请传入工程路径或使用 --config。');
  if (args.hmosHap) {
    if (entries.length !== 1) throw new Error('--hmos-hap 只适用于单工程；多工程请分别配置 projects[].hmos_hap。');
    entries[0].hmos_hap = path.resolve(args.hmosHap);
  }
  return {
    entries: entries.map((entry, index) => inferEntryPaths({
      ...entry,
      ...pipelineConfig,
      dashboard_config: { ...pipelineConfig, ...(entry.dashboard_config ?? {}) },
      path: path.resolve(entry.path),
      android_project_dir: entry.android_project_dir
        ? (path.isAbsolute(entry.android_project_dir) ? entry.android_project_dir : path.resolve(entry.android_project_dir))
        : (androidPaths[index] ?? androidPaths[0] ?? ''),
      ui_info_root: entry.ui_info_root
        ? (path.isAbsolute(entry.ui_info_root) ? entry.ui_info_root : path.resolve(entry.ui_info_root))
        : '',
      hmos_capture_project_dir: entry.hmos_capture_project_dir
        ? (path.isAbsolute(entry.hmos_capture_project_dir) ? entry.hmos_capture_project_dir : path.resolve(entry.hmos_capture_project_dir))
        : '',
      hmos_hap: entry.hmos_hap
        ? (path.isAbsolute(entry.hmos_hap) ? entry.hmos_hap : path.resolve(entry.hmos_hap))
        : '',
    })),
    requirements: requirements.map((item) => path.resolve(item)),
    androidPaths,
    specNames,
    usageSources: [...new Set(usageSources.filter(Boolean))],
    architectureOutputDir,
    architectureArtifactsDir,
    architecture_output_dir: architectureOutputDir,
    architecture_artifacts_dir: architectureArtifactsDir,
    ...pipelineConfig,
  };
}

function uiInfoRoot(root, entry = {}) {
  const candidates = [
    entry.ui_info_root,
    entry.android_project_dir ? path.join(entry.android_project_dir, 'ui_info') : '',
    path.join(root, 'ui_info'),
    path.join(root, '.hometrans', 'ui_info'),
  ].filter(Boolean).map((candidate) => path.resolve(candidate));
  return candidates.find((candidate) => exists(path.join(candidate, 'index.json')))
    || candidates.find((candidate) => exists(candidate))
    || candidates[0]
    || path.join(root, 'ui_info');
}

function sourceScreenshotInventory(root, entry = {}) {
  const infoRoot = uiInfoRoot(root, entry);
  const index = readJson(path.join(infoRoot, 'index.json'));
  const rawRows = Array.isArray(index) ? index : (Array.isArray(index?.pages) ? index.pages : []);
  const rows = [];
  const seen = new Set();
  const add = (id, row = {}) => {
    const pageId = String(id || '').trim();
    if (!pageId || seen.has(pageId)) return;
    const pageDir = path.join(infoRoot, pageId);
    const configured = row.screenshot ? path.resolve(infoRoot, String(row.screenshot)) : '';
    const screenshot = firstExisting([
      configured,
      path.join(pageDir, 'screenshot.png'),
      path.join(pageDir, 'screenshot.jpg'),
      path.join(pageDir, 'screenshot.jpeg'),
    ].filter(Boolean));
    // Scroll supplements belong to the same page.  Step 1 counts one base
    // source screenshot/page directory, never every long-image frame.
    if (!screenshot) return;
    seen.add(pageId);
    rows.push({ id: pageId, screenshot, label: String(row.label || row.name || pageId) });
  };
  rawRows.forEach((row, indexNumber) => add(row?.page_id || row?.id || row?.name || `page_${indexNumber + 1}`, row || {}));
  if (!rows.length && exists(infoRoot)) {
    let dirs = [];
    try { dirs = fs.readdirSync(infoRoot, { withFileTypes: true }); } catch { dirs = []; }
    dirs.filter((item) => item.isDirectory() && /^page_\d+_/i.test(item.name))
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }))
      .forEach((item) => add(item.name));
  }
  return { root: infoRoot, rows };
}

function configuredRows(file, key) {
  const payload = file ? readJson(file) : null;
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.[key]) ? payload[key] : [];
}

function pipelineStage(id, raw, inferred = false) {
  const object = raw && typeof raw === 'object' ? raw : {};
  return {
    id,
    status: statusBucket(object.status ?? raw),
    evidence: Array.isArray(object.evidence) ? object.evidence : [],
    note: String(object.note ?? ''),
    inferred,
  };
}

const UI_STAGE_LABELS = {
  A: 'UI 设计', B: '页面迁移', B1: '合规检查', B2: '构建验证', C: '提交',
  complete: '已完成', done: '已完成',
};
function uiStageLabel(row) {
  const current = String(row.current_stage || '').toLowerCase();
  if (current && UI_STAGE_LABELS[current]) return UI_STAGE_LABELS[current];
  if (current) return current;
  const overall = statusBucket(row.status);
  return overall === 'done' ? '已完成' : '未记录';
}

function uiPipelineModel(root, entry = {}, config = {}, legacy = null) {
  const stageIds = ['A', 'B', 'B1', 'B2', 'C'];
  const stateFile = config.ui_pipeline_state || path.join(root, '.hometrans_output', 'ui_pipeline_state.json');
  const state = exists(stateFile) ? readJson(stateFile) : null;
  const pageRows = configuredRows(config.pages_json, 'pages');
  const fallback = legacy ?? findUiProgress(root, entry, {}, true);

  if (state && Array.isArray(state.pages)) {
    const designDir = config.page_design_dir || '';
    const pages = state.pages.map((row, index) => {
      const stages = stageIds.map((id) => pipelineStage(id, row.stages?.[id]));
      const id = String(row.page_id || row.id || `page_${index + 1}`);
      // Prefer the UI_DESIGN_N.md document title as the page summary — it
      // carries the page's actual role (e.g. "初始/加载完成态基线", "点击
      // 搜索按钮后的初始搜索浮层"), far richer than the pipeline's
      // current_stage token. Fall back to note, then the stage label.
      let summary = row.note || '';
      if (!summary && designDir) {
        const designFile = path.join(designDir, `UI_DESIGN_${index + 1}.md`);
        const text = readText(designFile);
        const title = text?.match(/^#\s+(.+)$/m)?.[1]?.trim();
        if (title) summary = title.replace(/^UI_DESIGN_\d+\s*[—–-]\s*/, '');
      }
      if (!summary) summary = `页面流水线当前阶段：${uiStageLabel(row)}`;
      // Append a migration suffix when the page actually reached done, so the
      // row reads "MainActivity 初始/加载完成态基线 · 已迁移" etc.
      if (statusBucket(row.status) === 'done' && !summary.includes('已迁移')) {
        summary = `${summary} · 已迁移`;
      }
      return {
        id,
        status: statusBucket(row.status),
        output: Array.isArray(row.aligned_files) ? row.aligned_files[0] || '' : '',
        summary,
        pipelineStages: stages,
        stages,
        designFile: designDir ? path.join(designDir, `UI_DESIGN_${index + 1}.md`) : String(row.design_file || ''),
      };
    });
    return { authoritative: true, file: stateFile, pages, done: pages.filter((row) => row.status === 'done').length, total: pages.length };
  }

  const designDir = config.page_design_dir || '';
  const byId = new Map((fallback.tasks ?? []).map((row) => [String(row.id), row]));
  const sourceRows = pageRows.length ? pageRows : (fallback.tasks ?? []).map((row) => ({ page_id: row.id }));
  const pages = sourceRows.map((row, index) => {
    const id = String(row.page_id || row.id || path.basename(row.page_dir || '') || `page_${index + 1}`);
    const old = byId.get(id) ?? {};
    const designFile = designDir ? path.join(designDir, `UI_DESIGN_${index + 1}.md`) : '';
    const aDone = Boolean(designFile && exists(designFile));
    const bDone = old.status === 'done';
    const stages = [
      pipelineStage('A', aDone ? 'done' : 'not_started', aDone),
      pipelineStage('B', bDone ? 'done' : 'not_started', bDone),
      pipelineStage('B1', 'not_started'), pipelineStage('B2', 'not_started'), pipelineStage('C', 'not_started'),
    ];
    const status = aDone || bDone ? 'in_progress' : 'not_started';
    return { ...old, id, status, pipelineStages: stages, stages };
  });
  return { authoritative: false, file: null, pages, done: pages.filter((row) => row.status === 'done').length, total: pages.length };
}

function findUiProgress(root, entry = {}, config = {}, skipPipeline = false) {
  const inventory = sourceScreenshotInventory(root, entry);
  const file = firstExisting([
    path.join(inventory.root, 'batch_progress.json'),
    path.join(root, 'ui_info', 'batch_progress.json'),
    path.join(root, '.hometrans', 'ui_info', 'batch_progress.json'),
    path.join(root, '.hometrans', 'batch_progress.json'),
    path.join(root, 'batch_progress.json'),
  ]);
  const payload = file ? readJson(file) : null;
  const rawPages = payload?.pages ?? {};
  const pairs = Array.isArray(rawPages)
    ? rawPages.map((row, index) => [row.id || row.name || row.page_id || `page_${index + 1}`, row])
    : Object.entries(rawPages);
  const checkpointTasks = pairs.map(([id, row]) => ({
    id,
    status: statusBucket(row?.status),
    output: row?.output ?? '',
    summary: row?.summary ?? '',
    specHints: [
      row?.spec,
      row?.spec_id,
      row?.specId,
      ...(Array.isArray(row?.specs) ? row.specs : []),
      ...(Array.isArray(row?.spec_ids) ? row.spec_ids : []),
      ...(Array.isArray(row?.specIds) ? row.specIds : []),
    ].filter(Boolean).map((value) => String(value).trim()),
  }));
  // batch_progress.json is the authoritative Step-1 task ledger.  ui_info
  // contains source screenshots and interaction states, not necessarily one
  // independently converted task per screenshot. Never expand an existing
  // checkpoint back to every source state. UTG currently has no persistent
  // task ledger, though, so in that one case the base screenshot inventory is
  // the only safe denominator; every row stays pending until real completion
  // evidence appears instead of being guessed from target source-file counts.
  const tasks = file ? checkpointTasks : inventory.rows.map((page) => ({
    id: page.id,
    status: 'not_started',
    output: '',
    summary: `已发现源端页面快照 ${page.label || page.id}；等待 UTG UI 转换写入逐页完成证据。`,
    specHints: [],
    captureName: page.label || page.id,
    sourceScreenshot: page.screenshot,
    inventoryOnly: true,
  }));
  const taskDone = tasks.filter((row) => row.status === 'done').length;
  const result = {
    file,
    updatedAt: payload?.updated_at ?? '',
    tasks,
    taskDone,
    taskTotal: tasks.length,
    uiInfoRoot: inventory.root,
    sourceScreenshots: inventory.rows,
    inferredFromInventory: !file && inventory.rows.length > 0,
    done: taskDone,
    total: tasks.length,
  };
  if (skipPipeline) return result;
  const configured = Boolean(config.pages_json || config.page_design_dir || config.ui_pipeline_state);
  if (!configured) return result;
  const pipeline = uiPipelineModel(root, entry, config, result);
  result.pipeline = pipeline;
  result.tasks = pipeline.pages;
  result.done = pipeline.done;
  result.total = pipeline.total;
  // The authoritative page pipeline state supersedes the batch_progress ledger.
  // Mirror its done/total into taskDone/taskTotal too, otherwise the UI task
  // counter (e.g. "0/0 条迁移任务完成") shows the stale pre-pipeline value.
  result.taskDone = pipeline.done;
  result.taskTotal = pipeline.total;
  return result;
}

function balancedEnd(text, openIndex, openChar = '{', closeChar = '}') {
  let depth = 0;
  let quote = '';
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1] || '';
    if (lineComment) { if (char === '\n') lineComment = false; continue; }
    if (blockComment) { if (char === '*' && next === '/') { blockComment = false; index += 1; } continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '/' && next === '/') { lineComment = true; index += 1; continue; }
    if (char === '/' && next === '*') { blockComment = true; index += 1; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === openChar) depth += 1;
    else if (char === closeChar) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function arkTsBuildBody(structText) {
  const match = /\b(?:func\s+)?build\s*\(\s*\)\s*\{/m.exec(structText);
  if (!match) return '';
  const open = structText.indexOf('{', match.index);
  const end = balancedEnd(structText, open);
  return end > open ? structText.slice(open + 1, end - 1) : '';
}

function arkTsFullScreenBuild(body) {
  // ArkTS constructors use `Column() {}`, while Cangjie builders use
  // `Column {}`. Both are the same full-screen root for dashboard purposes.
  const root = /\b[A-Z][A-Za-z0-9_]*\s*(?:\([^{}]*\))?\s*\{/g.exec(body);
  if (!root) return false;
  const blockOpen = body.indexOf('{', root.index);
  if (blockOpen < 0) return false;
  const blockEnd = balancedEnd(body, blockOpen);
  if (blockEnd < 0) return false;
  const tail = body.slice(blockEnd, blockEnd + 500);
  const fullWidth = /\.width\(\s*(?:['"]100%['"]|100(?:\.0)?\.percent)\s*\)/i.test(tail);
  const fullHeight = /\.height\(\s*(?:['"]100%['"]|100(?:\.0)?\.percent)\s*\)/i.test(tail);
  return fullWidth && fullHeight;
}

function harmonyEntryModuleRoot(root) {
  const modules = walkFilesRecursive(root, 'module.json5')
    .filter((file) => file.toLowerCase().endsWith(`${path.sep}src${path.sep}main${path.sep}module.json5`));
  const moduleFile = modules.find((file) => /["']?type["']?\s*:\s*["']entry["']/i.test(readText(file) ?? ''))
    || modules.find((file) => /["']?mainElement["']?\s*:/i.test(readText(file) ?? ''))
    || modules[0];
  return moduleFile ? path.resolve(moduleFile, '..', '..', '..') : '';
}

function discoverArkTsDisplayPages(root) {
  const moduleRoot = harmonyEntryModuleRoot(root) || path.join(root, 'entry');
  const files = [
    ...['ets', 'cangjie'].flatMap((language) => walkFilesRecursive(path.join(moduleRoot, 'src', 'main', language, 'pages'), language === 'ets' ? '.ets' : '.cj').map((file) => ({ file, isPageFile: true }))),
    ...['ets', 'cangjie'].flatMap((language) => walkFilesRecursive(path.join(moduleRoot, 'src', 'main', language, 'components'), language === 'ets' ? '.ets' : '.cj').map((file) => ({ file, isPageFile: false }))),
  ];
  const pages = [];
  for (const { file, isPageFile } of files) {
    const text = readText(file) ?? '';
    const pattern = /@Component\s+(?:(?:export|public|internal|private|protected)\s+)*(?:struct|class)\s+([A-Za-z0-9_]+)/g;
    for (const match of text.matchAll(pattern)) {
      const open = text.indexOf('{', match.index + match[0].length);
      if (open < 0) continue;
      const end = balancedEnd(text, open);
      if (end < 0) continue;
      const structText = text.slice(match.index, end);
      const buildBody = arkTsBuildBody(structText);
      if (!buildBody || (!isPageFile && !arkTsFullScreenBuild(buildBody))) continue;
      pages.push({ component: match[1], sourceFile: file, sourceName: path.basename(file) });
    }
  }
  return pages;
}

function applyDisplayPageProgress(root, entry, ui) {
  const discovered = discoverArkTsDisplayPages(root);
  const discoveredByComponent = new Map(discovered.map((page) => [page.component, page]));
  const bindings = entry.ui_page_bindings && typeof entry.ui_page_bindings === 'object'
    ? entry.ui_page_bindings
    : {};
  const displayPages = new Map(discovered.map((page) => [page.component, {
    component: page.component,
    title: page.component,
    sourceFile: page.sourceFile,
    taskId: '',
  }]));
  for (const [component, binding] of Object.entries(bindings)) {
    if (!binding || typeof binding !== 'object') continue;
    const page = discoveredByComponent.get(component);
    displayPages.set(component, {
      component,
      title: String(binding.title || component),
      sourceFile: page?.sourceFile || '',
      taskId: String(binding.task_id || ''),
    });
  }
  const tasksById = new Map(ui.tasks.map((task) => [String(task.id), task]));
  const rows = [...displayPages.values()].map((page) => {
    const task = page.taskId ? tasksById.get(page.taskId) : null;
    const done = task ? task.status === 'done' : Boolean(page.sourceFile);
    return { ...page, done, taskStatus: task?.status || (done ? 'done' : 'not_started') };
  });
  return {
    ...ui,
    displayPages: rows,
    displayPageSource: Object.keys(bindings).length
      ? 'HarmonyOS ArkTS/Cangjie pages/components 整屏页面扫描 + ui_page_bindings 显式页面绑定'
      : 'HarmonyOS ArkTS/Cangjie pages/components 整屏页面扫描',
    done: ui.done,
    total: ui.total,
  };
}

function associateUiTasksWithSpecs(root, ui, specProgress) {
  const specs = specProgress.specs ?? [];
  const evidenceBySpec = new Map(specs.map((spec) => {
    const base = path.join(root, '.hometrans', spec.id);
    const evidence = [
      path.join(base, 'logic', 'plan.md'),
      path.join(base, 'pipeline-manifest.md'),
    ].map((file) => readText(file) ?? '').join('\n').replaceAll('\\', '/').toLowerCase();
    return [spec.id, evidence];
  }));
  const tasks = ui.tasks.map((task) => {
    const specIds = new Set();
    const hints = new Set((task.specHints ?? []).map((value) => value.toLowerCase()));
    const output = String(task.output ?? '').replaceAll('\\', '/').toLowerCase();
    for (const spec of specs) {
      const aliases = [spec.id, spec.title, path.basename(spec.file || '')]
        .filter(Boolean).map((value) => String(value).toLowerCase());
      if (aliases.some((alias) => hints.has(alias))) specIds.add(spec.id);
      if (output && evidenceBySpec.get(spec.id)?.includes(output)) specIds.add(spec.id);
    }
    return { ...task, specIds: [...specIds] };
  });
  return { ...ui, tasks };
}

function markdownTitle(text, fallback) {
  const match = text.match(/^#\s+(.+?)\s*$/m);
  return match ? match[1].replace(/\s*SPEC\s*$/i, '').trim() : fallback;
}

function parseScenarios(text) {
  const heading = /^##\s+(?:场景|Scenario)\s*([^\r\n]*)/gim;
  const matches = [...text.matchAll(heading)];
  if (matches.length > 0) return matches.map((match, index) => {
    const start = match.index + match[0].length;
    const end = matches[index + 1]?.index ?? text.length;
    const body = text.slice(start, end);
    const description = body.match(/###\s*(?:场景概述|Scenario\s+(?:Overview|Description))\s*\r?\n+([\s\S]*?)(?=\r?\n###|$)/i)?.[1]?.trim() ?? '';
    const steps = body.match(/###\s*(?:场景逻辑步骤|Scenario\s+(?:Steps|Logic))\s*\r?\n+([\s\S]*?)(?=\r?\n###|$)/i)?.[1]?.trim() ?? '';
    const expected = body.match(/###\s*(?:期望结果|预期结果|Expected\s+Result)\s*\r?\n+([\s\S]*?)(?=\r?\n###|$)/i)?.[1]?.trim() ?? description;
    return { name: `场景${match[1].trim() || index + 1}`, description, steps, expected, complete: Boolean(description && steps) };
  });

  // UTG generate-spec uses one `## 原子场景` section and puts each atomic
  // scenario under an H3 heading.  Keep this parser separate from the legacy
  // H2 shape so headings such as `### 场景概述` cannot become scenarios.
  const atomicStart = /^##\s+原子场景\s*$/im.exec(text);
  const atomicBodyStart = atomicStart ? atomicStart.index + atomicStart[0].length : -1;
  const nextH2 = atomicBodyStart >= 0 ? /^##\s+/m.exec(text.slice(atomicBodyStart)) : null;
  const atomicSection = atomicBodyStart < 0
    ? ''
    : text.slice(atomicBodyStart, nextH2 ? atomicBodyStart + nextH2.index : text.length);
  const atomicHeading = /^###\s+场景\s+([^：:\r\n]+?)(?:\s*[：:]\s*([^\r\n]+))?\s*$/gim;
  const atomicMatches = [...atomicSection.matchAll(atomicHeading)];
  return atomicMatches.map((match, index) => {
    const start = match.index + match[0].length;
    const end = atomicMatches[index + 1]?.index ?? atomicSection.length;
    const body = atomicSection.slice(start, end);
    const description = body.match(/^语义\s*[：:]\s*([^\r\n]+(?:\r?\n(?!\s*(?:触发与流程|签名)\s*[：:])[\s\S]*?)?)(?=^\s*(?:触发与流程|签名)\s*[：:]|$)/im)?.[1]?.trim() ?? '';
    const steps = body.match(/^触发与流程\s*[：:]\s*\r?\n+([\s\S]*?)$/im)?.[1]?.trim() ?? '';
    const number = match[1].trim() || String(index + 1);
    const title = match[2]?.trim();
    return {
      name: title ? `场景 ${number}：${title}` : `场景 ${number}`,
      description,
      steps,
      expected: description,
      complete: Boolean(description && steps),
    };
  });
}


function findSpecPipelineState(root) {
  return firstExisting([
    path.join(root, '.hometrans', 'spec_pipeline_state.json'),
  ]);
}

function specStageStatus(raw) {
  const value = String(raw?.status ?? raw ?? '').trim().toLowerCase();
  if (/^(done|complete|completed|success|passed|pass|ok)$/.test(value)) return 'done';
  if (/^(block|fail|error)$/.test(value)) return 'blocked';
  if (/^(running|progress|active|in_progress)$/.test(value)) return 'in_progress';
  if (/^(skip|skipped)$/.test(value)) return 'skipped';
  return 'not_started';
}

function findSpecProgress(root) {
  return firstExisting([
    path.join(root, '.hometrans', 'spec_progress.json'),
    path.join(root, 'spec_progress.json'),
    path.join(root, 'specs', 'spec_progress.json'),
  ]);
}

function specArtifactReferences(root) {
  const result = new Set();
  const add = (base, rawPath) => {
    const cleaned = String(rawPath ?? '').trim().replace(/^`|`$/g, '');
    if (!cleaned || !/\.md$/i.test(cleaned)) return;
    const file = path.isAbsolute(cleaned) ? cleaned : path.resolve(base, cleaned);
    if (fs.existsSync(file)) result.add(path.resolve(file));
  };

  const hometrans = path.join(root, '.hometrans');
  let stageDirs = [];
  try { stageDirs = fs.readdirSync(hometrans, { withFileTypes: true }); } catch { stageDirs = []; }
  for (const entry of stageDirs) {
    if (!entry.isDirectory() || !/^S\d+$/i.test(entry.name)) continue;
    const manifest = path.join(hometrans, entry.name, 'pipeline-manifest.md');
    const text = readText(manifest) ?? '';
    const specPath = text.match(/^\|\s*SPEC\s*\|\s*`?([^|`]+?)`?\s*\|/mi)?.[1];
    add(root, specPath);
  }

  // UTG generate-spec makes conversion-order.md the authoritative index. Its
  // paths are relative to the specs directory containing the index.
  for (const orderFile of listFiles(path.join(root, 'specs'), (name) => path.basename(name).toLowerCase() === 'conversion-order.md')) {
    const text = readText(orderFile) ?? '';
    for (const line of text.split(/\r?\n/)) {
      if (!/^\s*\|/.test(line)) continue;
      const match = line.match(/`?([^|`]*-SPEC\.md)`?/i);
      if (match) add(path.dirname(orderFile), match[1].trim());
    }
  }
  return result;
}

function specFiles(root) {
  const seen = new Set();
  const files = [];
  const add = (file) => {
    const key = path.resolve(file).toLowerCase();
    if (!seen.has(key)) { seen.add(key); files.push(path.resolve(file)); }
  };

  for (const file of specArtifactReferences(root)) add(file);

  // Never scan the project root for Markdown. Legacy files without the
  // `-SPEC` suffix are accepted only inside a dedicated spec(s) directory and
  // only when they actually contain parseable scenarios.
  for (const dir of [path.join(root, 'specs'), path.join(root, 'spec')]) {
    for (const file of listFiles(dir, (name) => /\.md$/i.test(name))) {
      if (/-SPEC\.md$/i.test(path.basename(file)) || parseScenarios(readText(file) ?? '').length > 0) add(file);
    }
  }

  // origin/loop writes generated specs below
  // hometrans_output/<feature>/spec/<feature>-SPEC.md.
  for (const file of walkFilesRecursive(path.join(root, 'hometrans_output'), '.md').filter((name) => /-SPEC\.md$/i.test(path.basename(name)))) {
    const relative = path.relative(path.join(root, 'hometrans_output'), file);
    if (relative.split(path.sep).some((part) => part.toLowerCase() === 'spec')) {
      const key = path.resolve(file).toLowerCase();
      if (!seen.has(key)) add(file);
    }
  }
  return files.sort();
}

function manifestSpecPath(root, runDir, text) {
  const raw = String(text ?? '').match(/^\|\s*SPEC\s*\|\s*`?([^|`]+?)`?\s*\|/mi)?.[1]?.trim()
    ?? String(text ?? '').match(/^\s*(?:[-*]\s*)?(?:spec_file_path|spec(?:\s+file)?)\s*[:=]\s*`?([^`\r\n]+?)`?\s*$/mi)?.[1]?.trim()
    ?? '';
  if (!raw) return null;
  const candidates = path.isAbsolute(raw)
    ? [raw]
    : [path.resolve(root, raw), path.resolve(runDir, raw), path.resolve(root, 'specs', raw)];
  return path.resolve(candidates.find(exists) ?? candidates[0]);
}

function pipelineRuns(root) {
  const hometrans = path.join(root, '.hometrans');
  const isArchivedRun = (file) => /(?:^|[\\/])(?:history|archive|backup)(?:[\\/]|$)/i.test(path.relative(hometrans, file));
  const manifests = walkFilesRecursive(hometrans, 'pipeline-manifest.md').filter((file) => !isArchivedRun(file));
  const dirs = new Set(manifests.map((file) => path.dirname(file)));
  for (const file of walkFilesRecursive(hometrans, 'wave-plan.jsonl').filter((item) => !isArchivedRun(item))) dirs.add(path.dirname(path.dirname(file)));
  for (const file of walkFilesRecursive(hometrans, 'convergence.jsonl').filter((item) => !isArchivedRun(item))) dirs.add(path.dirname(file));
  for (const file of walkFilesRecursive(hometrans, 'preflight.json').filter((item) => !isArchivedRun(item))) dirs.add(path.dirname(file));
  return [...dirs].map((dir) => {
    const manifest = path.join(dir, 'pipeline-manifest.md');
    const manifestText = readText(manifest) ?? '';
    const wavePlanFile = path.join(dir, 'logic', 'wave-plan.jsonl');
    const ledgerFile = path.join(dir, 'convergence.jsonl');
    const preflightFile = path.join(dir, 'preflight.json');
    const utgManifest = /\bPhase\s+[0-3](?![.\d])/i.test(manifestText);
    return {
      dir,
      manifest: exists(manifest) ? manifest : null,
      manifestText,
      specPath: manifestSpecPath(root, dir, manifestText),
      kind: exists(wavePlanFile) || exists(ledgerFile) || exists(preflightFile) || utgManifest ? 'utg-wave' : 'legacy-stage',
      wavePlanFile,
      ledgerFile,
      preflightFile,
    };
  }).sort((left, right) => left.dir.localeCompare(right.dir));
}

function manifestSpecIds(root) {
  const result = new Map();
  for (const run of pipelineRuns(root)) {
    if (run.specPath) {
      const directoryId = /^S\d+$/i.test(path.basename(run.dir)) ? path.basename(run.dir).toUpperCase() : '';
      if (!directoryId) continue;
      result.set(path.resolve(run.specPath).toLowerCase(), directoryId);
      const basename = path.basename(run.specPath).toLowerCase();
      if (!result.has(basename)) result.set(basename, directoryId);
      else if (result.get(basename) !== directoryId) result.delete(basename);
    }
  }
  return result;
}

function findSpecs(root, specNames = {}) {
  const progressFile = findSpecProgress(root);
  const progress = progressFile ? readJson(progressFile) : null;
  const files = specFiles(root);
  const idsByFile = manifestSpecIds(root);
  const usedIds = new Set();
  const specs = files.map((file, index) => {
    const text = readText(file) ?? '';
    const scenarios = parseScenarios(text);
    let id = idsByFile.get(path.resolve(file).toLowerCase())
      ?? idsByFile.get(path.basename(file).toLowerCase())
      ?? '';
    if (!id || usedIds.has(id)) {
      let candidate = index + 1;
      while (usedIds.has(`S${candidate}`)) candidate += 1;
      id = `S${candidate}`;
    }
    usedIds.add(id);
    return {
      id,
      file,
      title: specNames[id] || markdownTitle(text, path.basename(file, '.md')),
      scenarios,
      complete: scenarios.length > 0 && scenarios.every((row) => row.complete),
    };
  }).sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)));
  // spec_progress.json is the authoritative live signal when present.  The
  // format has evolved, so accept arrays and common container keys.
  const progressRows = Array.isArray(progress)
    ? progress
    : (progress?.specs ?? progress?.items ?? progress?.requirements ?? []);
  if (Array.isArray(progressRows)) {
    for (const [index, row] of progressRows.entries()) {
      if (!specs[index]) {
        specs.push({ id: row.id || `S${index + 1}`, file: row.path || '', title: row.name || row.title || `Spec ${index + 1}`, scenarios: [], complete: false });
      }
      const bucket = statusBucket(row.status);
      if (bucket === 'done') specs[index].complete = true;
      specs[index].liveStatus = bucket;
    }
  }
  // spec_pipeline_state.json (A0/A/B/B2/C pipeline) — authoritative per-stage signal
  const stateFile = findSpecPipelineState(root);
  const statePayload = stateFile ? readJson(stateFile) : null;
  if (statePayload && Array.isArray(statePayload.specs)) {
    const stageIds = ['A0', 'A', 'B', 'B2', 'C'];
    for (const [index, stateRow] of statePayload.specs.entries()) {
      const spec = specs[index];
      if (!spec) continue;
      const rawStages = stateRow.stages && typeof stateRow.stages === 'object' ? stateRow.stages : {};
      spec.pipelineStages = stageIds.map((id) => {
        const rawStage = rawStages[id] ?? rawStages[id.toLowerCase()];
        const status = specStageStatus(rawStage);
        const note = String((rawStage && typeof rawStage === 'object') ? rawStage.note : '') || '';
        return { id, status, note };
      });
      spec.pipelineStage = String(stateRow.stage || stateRow.current || '').toUpperCase();
      spec.designFile = String(stateRow.design_file || '');
      spec.pipelineWaves = stateRow.waves || null;
      if (!spec.liveStatus) {
        const allDone = spec.pipelineStages.every((s) => s.status === 'done' || s.status === 'skipped');
        spec.liveStatus = allDone ? 'done' : spec.pipelineStages.some((s) => s.status !== 'not_started') ? 'in_progress' : 'not_started';
      }
    }
  }
  return { file: progressFile, specs, done: specs.filter((row) => row.complete).length, total: specs.length, stateFile };
}

function specPipelineModel(root, specNames = {}, config = {}, legacy = null) {
  const stageIds = ['A', 'B', 'B2', 'C'];
  const fallback = legacy ?? findSpecs(root, specNames);
  const stateFile = config.spec_pipeline_state || path.join(root, '.hometrans', 'spec_pipeline_state.json');
  const state = exists(stateFile) ? readJson(stateFile) : null;

  if (state && Array.isArray(state.specs)) {
    // specs.json (when configured) is the authoritative full set of specs for
    // this project — state.specs only records the subset that has run through
    // the pipeline (e.g. config.scope = first_2_specs). Overlay state's
    // completion status onto the full set so unconverted specs surface as
    // not_started instead of being invisible (2/15 rather than a misleading
    // 2/2). The denominator is dynamic: specs.json may hold 8, 15, or 20
    // entries depending on the project; nothing here hard-codes a count.
    const fullSet = configuredRows(config.specs_json, 'specs');
    const configuredSpecRoot = config.specs_json ? path.dirname(config.specs_json) : root;
    const designDir = config.spec_design_dir || '';
    const normSpecPath = (file) => path.resolve(file).replace(/\\/g, '/').toLowerCase();
    const stateByPath = new Map();
    for (const row of state.specs) {
      if (row.spec_file) stateByPath.set(normSpecPath(row.spec_file), row);
    }
    const buildStateStages = (row) => {
      const current = String(row.stage || '').toUpperCase();
      const currentIndex = stageIds.indexOf(current);
      const overall = statusBucket(row.status);
      return stageIds.map((id, stageIndex) => {
        if (row.stages?.[id] != null) return pipelineStage(id, row.stages[id]);
        if (overall === 'done') return pipelineStage(id, 'done', true);
        if (currentIndex < 0 || stageIndex > currentIndex) return pipelineStage(id, 'not_started', true);
        return pipelineStage(id, stageIndex < currentIndex ? 'done' : overall, true);
      });
    };

    // No full set available → fall back to state.specs as the whole set, so
    // projects without specs.json do not regress (total = state.specs.length).
    if (!fullSet.length) {
      const specs = state.specs.map((row, index) => {
        const file = String(row.spec_file || '');
        const text = file ? (readText(file) ?? '') : '';
        const id = `S${Number(row.index) || index + 1}`;
        const stages = buildStateStages(row);
        // `complete` reflects whether the SPEC.md scenarios are fully authored
        // (step 3 — 需求规格生成), NOT whether the conversion pipeline ran.
        // The pipeline status lives in `status`/`pipelineStages` (step 4).
        const scenarios = parseScenarios(text);
        const complete = scenarios.length > 0 && scenarios.every((scene) => scene.complete);
        return {
          id, file,
          title: specNames[id] || markdownTitle(text, row.spec_stem || `Spec ${index + 1}`),
          scenarios,
          status: statusBucket(row.status),
          liveStatus: statusBucket(row.status),
          pipelineStages: stages, stages,
          designFile: String(row.design_file || ''),
          complete,
        };
      });
      return { authoritative: true, file: stateFile, specs, done: specs.filter((row) => row.complete).length, total: specs.length };
    }

    const specs = fullSet.map((row, index) => {
      const configuredFile = String(row.path || row.spec_file || '');
      const file = configuredFile
        ? (path.isAbsolute(configuredFile) ? configuredFile : path.resolve(configuredSpecRoot, configuredFile))
        : '';
      const soId = Number(row['so-id']) || index + 1;
      const id = `S${soId}`;
      const stateRow = file ? stateByPath.get(normSpecPath(file)) : null;
      const text = file ? (readText(file) ?? '') : '';
      if (stateRow) {
        // Converted spec — authoritative per-stage status from the pipeline state.
        const overall = statusBucket(stateRow.status);
        const stages = buildStateStages(stateRow);
        const scenarios = parseScenarios(text);
        return {
          id, file,
          title: specNames[id] || markdownTitle(text, stateRow.spec_stem || `Spec ${index + 1}`),
          scenarios,
          status: overall, liveStatus: overall,
          pipelineStages: stages, stages,
          designFile: String(stateRow.design_file || ''),
          // `complete` = step 3 (需求规格生成) done = SPEC.md scenarios fully
          // authored. The pipeline run status is in `status`/`pipelineStages`.
          complete: scenarios.length > 0 && scenarios.every((scene) => scene.complete),
        };
      }
      // Member of the full set but not yet run through the pipeline.
      const designFile = designDir ? path.join(designDir, `SPEC_DESIGN_${soId}.md`) : '';
      const stages = stageIds.map((sid) => pipelineStage(sid, 'not_started', false));
      const scenarios = parseScenarios(text);
      return {
        id, file,
        title: specNames[id] || row.title || markdownTitle(text, path.basename(file, path.extname(file)) || `Spec ${index + 1}`),
        scenarios,
        status: 'not_started', liveStatus: 'not_started',
        pipelineStages: stages, stages, designFile,
        complete: scenarios.length > 0 && scenarios.every((scene) => scene.complete),
      };
    });
    return { authoritative: true, file: stateFile, specs, done: specs.filter((row) => row.complete).length, total: specs.length };
  }

  const configured = configuredRows(config.specs_json, 'specs');
  const source = configured.length ? configured : (fallback.specs ?? []).map((row) => ({ path: row.file, title: row.title }));
  const configuredSpecRoot = config.specs_json ? path.dirname(config.specs_json) : root;
  const designDir = config.spec_design_dir || '';
  const specs = source.map((row, index) => {
    const configuredFile = String(row.path || row.spec_file || '');
    const file = configuredFile
      ? (path.isAbsolute(configuredFile) ? configuredFile : path.resolve(configuredSpecRoot, configuredFile))
      : '';
    const text = file ? (readText(file) ?? '') : '';
    const id = `S${index + 1}`;
    const designFile = designDir ? path.join(designDir, `SPEC_DESIGN_${index + 1}.md`) : '';
    const aDone = Boolean(designFile && exists(designFile));
    const scenarios = parseScenarios(text);
    const complete = scenarios.length > 0 && scenarios.every((scenario) => scenario.complete);
    const stages = [
      pipelineStage('A', aDone ? 'done' : 'not_started', aDone),
      pipelineStage('B', 'not_started'), pipelineStage('B2', 'not_started'), pipelineStage('C', 'not_started'),
    ];
    const status = aDone ? 'in_progress' : 'not_started';
    return {
      id, file,
      title: specNames[id] || row.title || markdownTitle(text, path.basename(file, path.extname(file)) || `Spec ${index + 1}`),
      scenarios, status, liveStatus: status,
      pipelineStages: stages, stages, designFile, complete,
    };
  });
  return { authoritative: false, file: null, specs, done: specs.filter((row) => row.complete).length, total: specs.length };
}

function hasExplicitUserSkip(value) {
  const text = String(value ?? '');
  const hasSkip = /skip|跳过/i.test(text);
  if (!hasSkip) return false;
  return /按用户|用户.{0,12}(?:明确)?(?:要求|指示|命令|配置)|user.{0,16}(?:request|instruction|command|configuration)|skip[_-]?test\s*=\s*true|--skip[_-]?test/i.test(text);
}

function explicitUserSkipForStage(text, id, rawStatus) {
  if (hasExplicitUserSkip(rawStatus)) return true;
  const group = String(id ?? '').slice(0, 3);
  const number = group.split('.')[1] ?? '';
  return String(text ?? '').split(/\r?\n/).some((line) => {
    const mentionsStage = line.includes(group)
      || new RegExp(`(?:stage|步骤)\\s*${number}\\b`, 'i').test(line);
    return mentionsStage && hasExplicitUserSkip(line);
  });
}

// Map a manifest stage-cell token to the canonical 3.x group id used throughout
// the dashboard. Recognizes two numbering schemes:
//   - UTG-wave: 3.1 / 3.2 / 3.3 / 3.4 (optionally suffixed with a letter)
//   - hmos-arkts-convert-pipeline: 1 / 2 / 3 / 3a / 3b / 4 / 4a / 4b
// The arkts `N` ids are projected onto the same 3.x groups so downstream
// manifestTableStatuses / logicForSpec (which key by 3.x) work unchanged.
const ARKTS_STAGE_MAP = {
  '1': '3.1', '2': '3.2', '3': '3.3', '3a': '3.3', '3b': '3.3',
  '4': '3.4', '4a': '3.4', '4b': '3.4',
};
function manifestStageCell(cell) {
  // UTG-wave standalone stage id: 3.1 / 3.2 / 3.3 / 3.4 (optionally suffixed).
  // arkts stage ids (1/2/3/3a/4/4a/...) are intentionally NOT matched here as
  // standalone cells: they appear as a bare column value only in the manifest's
  // Configuration table (bare digits = config values) and its "Files Touched by
  // Stage" table (3a/3b = a file's stage-ownership tag, not a stage status row).
  // Matching those would pollute the stage groups with not_started rows lifted
  // from file descriptions. arkts stage status is read solely from the fused
  // "N - Name" Duration Summary rows in manifestStageRows below.
  if (/^3\.[1-4](?:[a-z])?$/.test(cell)) return { id: cell, group: cell.slice(0, 3) };
  return null;
}
// hmos-arkts-convert-pipeline writes its Duration Summary table with the stage
// id and the name fused in one cell, e.g. "1 - Logic Coding", "3a - Review Fix".
// Split that into { id, name }. Returns null for non-stage cells (TOTAL, headers).
function manifestArktsFusedCell(cell) {
  const match = cell.match(/^(\d+[a-z]?)\s*-\s*(.+)$/);
  if (!match) return null;
  if (/^(?:TOTAL|Stage|Parameter|Defects|Not|Details)$/i.test(match[1])) return null;
  return { id: match[1], name: match[2] };
}
// Infer an arkts Duration Summary row's status: a sub-stage whose start cell
// begins with SKIPPED is skipped; one with a timestamp ran and is done.
function manifestArktsRowStatus(cells) {
  const start = (cells[1] || '').trim();
  if (/^skipped/i.test(start)) return 'skipped';
  if (/\d{4}-\d{2}-\d{2}T/.test(start)) return 'done';
  return 'not_started';
}
function manifestStageRows(text) {
  const rows = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cleanMarkdown(cell).trim());
    // Scheme 1 (UTG-wave): a standalone 3.x or arkts numeric id occupies its own cell.
    const stageIndex = cells.findIndex((cell) => manifestStageCell(cell));
    if (stageIndex >= 0) {
      const { id, group } = manifestStageCell(cells[stageIndex]);
      const rawStatus = cells.at(-1) || '';
      let status = statusBucket(rawStatus);
      let effectiveStatus = rawStatus;
      if (status === 'skipped' && !explicitUserSkipForStage(text, id, rawStatus)) {
        status = 'not_started';
        effectiveStatus = `未开始（未发现用户跳过指令；原记录：${rawStatus}）`;
      }
      rows.push({ id, group, name: cells[stageIndex + 1] || LOGIC_STAGE_NAMES[group] || id, rawStatus, effectiveStatus, status });
      continue;
    }
    // Scheme 2 (arkts Duration Summary): "N - Name" fused in the first cell,
    // followed by start/end/duration (or SKIPPED). Skip the Defect Summary
    // table below it, whose first cell also looks like "N - Build" but carries
    // report-file/defect counts instead of timestamps — it has no stage status.
    const fused = manifestArktsFusedCell(cells[0] || '');
    if (fused && ARKTS_STAGE_MAP[fused.id.toLowerCase()]) {
      const group = ARKTS_STAGE_MAP[fused.id.toLowerCase()];
      const status = manifestArktsRowStatus(cells);
      // Only the Duration Summary table has 4 cells (start/end/duration); the
      // Defect Summary table has 6+ (report/defects/...). Restrict status
      // inference to the 4-cell duration rows so we don't misread defect rows.
      if (cells.length === 4) {
        rows.push({ id: fused.id, group, name: fused.name, rawStatus: status, effectiveStatus: status, status });
      }
    }
  }
  return rows;
}

function aggregateManifestStatuses(rows) {
  const statuses = rows.map((row) => row.status);
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.includes('in_progress')) return 'in_progress';
  if (statuses.includes('not_started')) return statuses.some((status) => ['done', 'skipped'].includes(status)) ? 'in_progress' : 'not_started';
  if (statuses.length && statuses.every((status) => status === 'skipped')) return 'skipped';
  return statuses.length ? 'done' : 'not_started';
}

function manifestTableStatuses(text) {
  const result = new Map();
  const grouped = new Map();
  for (const row of manifestStageRows(text)) grouped.set(row.group, [...(grouped.get(row.group) ?? []), row]);
  for (const [stage, rows] of grouped) result.set(stage, aggregateManifestStatuses(rows));
  return result;
}

function parseCoverageLedger(text) {
  const rows = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cleanMarkdown(cell).trim());
    if (cells.length < 5 || /^(?:场景|scenario)$/i.test(cells[0]) || /^[-:]+$/.test(cells[0])) continue;
    rows.push({ scene: cells[0], feature: cells[1], source: cells[2], target: cells[3], status: cells[4] });
  }
  return rows;
}

function readJsonLines(file) {
  return String(readText(file) ?? '').split(/\r?\n/).map((line) => {
    try { return line.trim() ? JSON.parse(line) : null; } catch { return null; }
  }).filter((row) => row && typeof row === 'object');
}

function normalizedArtifactName(value) {
  return String(value ?? '').toLowerCase().replace(/-spec\.md$/i, '').replace(/[^\p{L}\p{N}]+/gu, '');
}

function pipelineRunForSpec(root, spec, index) {
  const runs = pipelineRuns(root);
  const legacyDir = path.join(root, '.hometrans', spec.id || `S${index + 1}`);
  const exactLegacy = runs.find((run) => path.resolve(run.dir).toLowerCase() === path.resolve(legacyDir).toLowerCase());
  if (exactLegacy) return exactLegacy;
  const specPath = path.resolve(spec.file).toLowerCase();
  const exact = runs.find((run) => run.specPath && path.resolve(run.specPath).toLowerCase() === specPath);
  if (exact) return exact;

  const specKey = normalizedArtifactName(path.basename(spec.file));
  const titleKey = normalizedArtifactName(spec.title);
  const allSpecs = specFiles(root).map((file) => ({ file, count: parseScenarios(readText(file) ?? '').length }));
  const candidatesByCount = allSpecs.filter((item) => item.count === spec.scenarios.length);
  const scored = runs.map((run) => {
    const runKey = normalizedArtifactName(path.basename(run.dir));
    const plan = readJsonLines(run.wavePlanFile);
    const scenarioCount = new Set(plan.flatMap((wave) => Array.isArray(wave.scenarios) ? wave.scenarios : [])).size;
    const planName = normalizedArtifactName(plan.map((wave) => wave.name).join(' '));
    let score = 0;
    if (runKey && [specKey, titleKey, normalizedArtifactName(spec.id)].includes(runKey)) score += 70;
    if (specKey && normalizedArtifactName(run.manifestText).includes(specKey)) score += 60;
    if (titleKey && planName && (planName.includes(titleKey) || titleKey.includes(planName))) score += 35;
    if (run.kind === 'utg-wave' && scenarioCount === spec.scenarios.length && candidatesByCount.length === 1) score += 30;
    if (runs.length === 1 && allSpecs.length === 1) score += 25;
    return { run, score };
  }).sort((left, right) => right.score - left.score);
  return scored[0]?.score > 0 ? scored[0].run : {
    dir: legacyDir,
    manifest: exists(path.join(legacyDir, 'pipeline-manifest.md')) ? path.join(legacyDir, 'pipeline-manifest.md') : null,
    manifestText: readText(path.join(legacyDir, 'pipeline-manifest.md')) ?? '',
    specPath: null,
    kind: 'legacy-stage',
    wavePlanFile: path.join(legacyDir, 'logic', 'wave-plan.jsonl'),
    ledgerFile: path.join(legacyDir, 'convergence.jsonl'),
    preflightFile: path.join(legacyDir, 'preflight.json'),
  };
}

const UTG_SOURCE_PRIORITY = { build: 0, review: 0, unit: 1, uitest: 2, integration: 3 };

function utgLatestRecords(rows, sources = null) {
  const allowed = sources ? new Set(sources) : null;
  const grouped = new Map();
  for (const row of rows) {
    if (String(row.source ?? '').toLowerCase() === 'fixer') continue;
    if (allowed && !allowed.has(String(row.source ?? '').toLowerCase())) continue;
    const key = String(row.case_id ?? '').trim();
    if (!key) continue;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  return [...grouped.entries()].map(([caseId, records]) => {
    const sorted = [...records].sort((left, right) => {
      const time = (parseTimestamp(right.ts) ?? 0) - (parseTimestamp(left.ts) ?? 0);
      if (time) return time;
      return (UTG_SOURCE_PRIORITY[String(right.source ?? '').toLowerCase()] ?? 0) - (UTG_SOURCE_PRIORITY[String(left.source ?? '').toLowerCase()] ?? 0);
    });
    return { caseId, ...sorted[0] };
  });
}

function utgVerdictStatus(verdict) {
  const value = String(verdict ?? '').trim().toUpperCase();
  if (value === 'PASS') return 'done';
  if (['FAIL', 'PARTIAL', 'BLOCKED'].includes(value)) return 'blocked';
  if (['RETRY', 'UNABLE_TO_VERIFY', 'ENV_FALSE_POSITIVE', 'CONFIRMED_ENV_FALSE_POSITIVE'].includes(value)) return 'in_progress';
  if (value === 'SKIP') return 'skipped';
  return 'not_started';
}

function utgStopReasonStatus(reason) {
  const value = String(reason ?? '').trim().toLowerCase();
  // A terminal decision and a successful result are different dimensions.
  // Only all_passed is complete.  no_confirmed_defects means another Round
  // has no confirmed code defect to route, while a platform/environment
  // blocker may still remain; it therefore terminates as blocked, not done.
  if (value === 'all_passed') return 'done';
  if (['no_confirmed_defects', 'no_progress', 'max_rounds_reached'].includes(value)) return 'blocked';
  return 'not_started';
}

function utgAggregateTerminalRecords(aggregate, waveNumber) {
  if (!Array.isArray(aggregate?.per_case)) return [];
  const round = Number(aggregate?.defect_row?.rounds ?? 0);
  return aggregate.per_case.map((row) => ({
    caseId: String(row.case_id ?? '').trim(),
    case_id: String(row.case_id ?? '').trim(),
    verdict: String(row.terminal_verdict ?? '').trim().toUpperCase(),
    source: String(row.last_source ?? 'aggregate').trim().toLowerCase(),
    class: String(row.class ?? '').trim().toLowerCase(),
    wave: Number(waveNumber) || 0,
    round,
    failing_point: String(row.signature ?? '').trim(),
    root_cause: '',
    notes: 'aggregates/wave-N.json terminal verdict',
  })).filter((row) => row.caseId);
}

function aggregateUtgStatuses(statuses) {
  const values = statuses.filter(Boolean);
  if (!values.length || values.every((value) => value === 'not_started')) return 'not_started';
  const nonSkip = values.filter((value) => value !== 'skipped');
  if (nonSkip.every((value) => value === 'done') && (nonSkip.length || values.every((v) => v === 'skipped'))) return values.every((v) => v === 'skipped') ? 'skipped' : 'done';
  if (nonSkip.some((value) => value === 'blocked')) return 'blocked';
  return 'in_progress';
}

function utgRoundArtifacts(dir, basename) {
  return walkFilesRecursive(dir, basename).filter((file) => /[\\/]wave-\d+[\\/]round-\d+[\\/]/i.test(file));
}

function utgRecordSubsteps(records, label) {
  const grouped = new Map();
  for (const row of records) {
    const key = `${Number(row.wave) || 0}:${Number(row.round) || 0}:${String(row.source ?? '')}`;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  return [...grouped.values()].sort((left, right) => (Number(left[0].wave) - Number(right[0].wave)) || (Number(left[0].round) - Number(right[0].round)) || String(left[0].source).localeCompare(String(right[0].source))).map((rows) => {
    const first = rows[0];
    const statuses = rows.map((row) => utgVerdictStatus(row.verdict));
    const status = aggregateUtgStatuses(statuses);
    const source = String(first.source ?? '').toLowerCase();
    return {
      id: `${Number(first.wave) || 0}.${Number(first.round) || 0}.${source}`,
      displayId: `W${Number(first.wave) || 0}.R${Number(first.round) || 0}${source ? `.${source}` : ''}`,
      name: label,
      rawStatus: rows.map((row) => row.verdict).join(' / '),
      effectiveStatus: `${rows.filter((row) => utgVerdictStatus(row.verdict) === 'done').length}/${rows.length} 场景 PASS`,
      status,
    };
  });
}

const UTG_ROUND_STEPS = [
  { id: 'code', label: 'Code', detail: '交付本 Wave 的场景切片' },
  { id: 'build', label: 'Build + Lint 门', detail: '编译、静态检查与打包证据' },
  { id: 'unit', label: 'Unit Test', detail: '纯逻辑单元测试' },
  { id: 'review', label: 'Code Review + Fix', detail: '评审结论与修复闭环' },
  { id: 'uitest', label: 'UI Test', detail: '端到端 UI 验收与设备证据' },
  { id: 'integration', label: 'Integration Test', detail: '设备集成测试与最终验收' },
  { id: 'fixer', label: '修复路由', detail: '按缺陷类型路由到对应修复环节' },
  { id: 'terminal', label: '终止判定', detail: 'all_passed / no_confirmed_defects / no_progress / max_rounds_reached' },
];

const UTG_PHASES = [
  { phase: '0', title: 'Preflight', detail: '参数校验、环境与设备探测' },
  { phase: '1', title: '逻辑规划 + Wave 分解', detail: '读取 Spec，形成逻辑计划并确定 Wave 数量与依赖' },
  { phase: '2', title: 'Wave 执行', detail: '每个 Wave 通过多个 Round 完成八个执行环节并收敛' },
  { phase: '3', title: 'Finalization', detail: '汇总全量终态、交付物和最终报告' },
];

function utgManifestPhaseStatus(text, phase) {
  const matcher = new RegExp(`\\bPhase\\s+${phase}(?![.\\d])`, 'i');
  const lines = String(text ?? '').split(/\r?\n/).filter((line) => matcher.test(cleanMarkdown(line)));
  if (!lines.length) return 'not_started';
  const blob = lines.map((line) => cleanMarkdown(line)).join(' ');
  if (/\b(?:BLOCKED|FAIL(?:ED)?|ERROR)\b/i.test(blob)) return 'blocked';
  if (/\b(?:NOT[ _-]?STARTED|PENDING)\b|未开始|待开始/i.test(blob)) return 'not_started';
  if (/\b(?:IN[ _-]?PROGRESS|RUNNING|STARTED)\b|进行中|执行中/i.test(blob)) return 'in_progress';
  if (/\bSKIPPED\b|已跳过/i.test(blob)) return 'skipped';
  if (/\b(?:COMPLETED|COMPLETE|DONE|PASS(?:ED)?)\b|已完成|通过/i.test(blob)) return 'done';
  return 'in_progress';
}

function utgPhaseViews({ dir, manifestText, spec, wavePlan, waves, ledger, aggregates, preflightFile }) {
  const logicPlanFile = path.join(dir, 'logic', 'plan.md');
  const wavePlanFile = path.join(dir, 'logic', 'wave-plan.jsonl');
  const pipelineTotalFile = path.join(dir, 'aggregates', 'pipeline-total.json');
  const assignedCases = wavePlan.flatMap((wave) => Array.isArray(wave.scenarios) ? wave.scenarios.map(String) : []);
  const uniqueCases = [...new Set(assignedCases)];
  const duplicateCases = [...new Set(assignedCases.filter((caseId, index) => assignedCases.indexOf(caseId) !== index))];
  const expectedCases = spec.scenarios.length;
  const planValid = wavePlan.length > 0 && assignedCases.length === expectedCases && uniqueCases.length === expectedCases && duplicateCases.length === 0;
  const explicit = Object.fromEntries(UTG_PHASES.map(({ phase }) => [phase, utgManifestPhaseStatus(manifestText, phase)]));
  const preflight = readJson(preflightFile) ?? null;
  const preflightStatus = explicit['0'] !== 'not_started'
    ? explicit['0']
    : preflight
      ? statusBucket(preflight.status ?? preflight.result ?? 'in_progress')
      : 'not_started';
  const phase1Status = explicit['1'] === 'blocked'
    ? 'blocked'
    : planValid && preflightStatus === 'done'
      ? 'done'
      : wavePlan.length || exists(logicPlanFile)
        ? 'in_progress'
        : explicit['1'];
  const hasRoundEvidence = waves.some((wave) => wave.rounds.length > 0) || ledger.length > 0 || aggregates.size > 0;
  const phase2Status = !hasRoundEvidence
    ? 'not_started'
    : waves.length && waves.every((wave) => wave.status === 'done')
      ? 'done'
      : waves.some((wave) => wave.status === 'blocked')
        ? 'blocked'
        : 'in_progress';
  const phase3Status = exists(pipelineTotalFile)
    ? (explicit['3'] === 'blocked' ? 'blocked' : explicit['3'] === 'not_started' ? 'done' : explicit['3'])
    : explicit['3'];
  return UTG_PHASES.map((definition) => {
    if (definition.phase === '0') return { ...definition, status: preflightStatus, files: [preflightFile].filter(exists), preflight };
    if (definition.phase === '1') return {
      ...definition,
      status: phase1Status,
      files: [logicPlanFile, wavePlanFile].filter(exists),
      waveCount: wavePlan.length,
      assignedCount: uniqueCases.length,
      expectedCount: expectedCases,
      duplicateCases,
      planValid,
    };
    if (definition.phase === '2') return { ...definition, status: phase2Status, files: [], waves, hasRoundEvidence };
    return { ...definition, status: phase3Status, files: [pipelineTotalFile].filter(exists) };
  });
}

function utgRowsStatus(rows) {
  if (!rows.length) return 'not_started';
  return aggregateUtgStatuses(rows.map((row) => utgVerdictStatus(row.verdict)));
}

function utgWaveViews(wavePlan, ledger, aggregates, roundNotes, dir) {
  const infoFor = (file) => {
    const match = file.match(/[\\/]wave-(\d+)[\\/]round-(\d+)[\\/]/i);
    return { wave: Number(match?.[1] ?? 0), round: Number(match?.[2] ?? 0) };
  };
  return wavePlan.map((wave) => {
    const waveNumber = Number(wave.wave) || 0;
    const cases = Array.isArray(wave.scenarios) ? wave.scenarios.map(String) : [];
    const waveRows = ledger.filter((row) => Number(row.wave) === waveNumber);
    const noteFiles = roundNotes.filter((file) => infoFor(file).wave === waveNumber);
    const roundNumbers = [...new Set([
      ...waveRows.map((row) => Number(row.round) || 0),
      ...noteFiles.map((file) => infoFor(file).round),
    ].filter((value) => value > 0))].sort((left, right) => left - right);
    const latest = utgLatestRecords(waveRows);
    const aggregate = aggregates.get(waveNumber) ?? null;
    const aggregateTerminals = utgAggregateTerminalRecords(aggregate, waveNumber);
    const terminalRecords = aggregateTerminals.length ? aggregateTerminals : latest;
    const pass = cases.filter((caseId) => terminalRecords.find((row) => row.caseId === caseId)?.verdict === 'PASS').length;
    const stopReason = String(aggregate?.defect_row?.stop_reason ?? '').trim();
    const blockedNote = noteFiles.some((file) => /\bBLOCKED(?:\s+CHECKPOINT)?\b|\bAWAITING_HUMAN_DECISION\b|阻塞检查点|阻塞/i.test(readText(file) ?? ''));
    const stopStatus = utgStopReasonStatus(stopReason);
    const status = aggregate && stopStatus === 'done'
      ? 'done'
      : (blockedNote || stopStatus === 'blocked')
        ? 'blocked'
        : (roundNumbers.length || waveRows.length || stopReason)
          ? 'in_progress'
          : 'not_started';
    const rounds = roundNumbers.map((roundNumber) => {
      const rows = waveRows.filter((row) => Number(row.round) === roundNumber);
      const note = noteFiles.find((file) => infoFor(file).round === roundNumber) ?? null;
      const noteText = note ? readText(note) ?? '' : '';
      const noteBlocked = /\bBLOCKED(?:\s+CHECKPOINT)?\b|\bAWAITING_HUMAN_DECISION\b|阻塞检查点|阻塞/i.test(noteText);
      const roundLatest = utgLatestRecords(rows);
      const roundFiles = walkFilesRecursive(path.join(dir, `wave-${waveNumber}`, `round-${roundNumber}`), '');
      const isTerminalRound = Number(aggregate?.defect_row?.rounds ?? 0) === roundNumber && Boolean(stopReason);
      const roundTerminals = isTerminalRound && aggregateTerminals.length ? aggregateTerminals : roundLatest;
      const roundPass = cases.filter((caseId) => roundTerminals.find((row) => row.caseId === caseId)?.verdict === 'PASS').length;
      const steps = UTG_ROUND_STEPS.map((definition) => {
        if (definition.id === 'code') {
          return { ...definition, status: note ? (noteBlocked ? 'blocked' : 'done') : 'not_started', rows: [], files: note ? [note] : [] };
        }
        if (definition.id === 'terminal') {
          return { ...definition, status: isTerminalRound ? utgStopReasonStatus(stopReason) : 'not_started', rows: [], files: [], stopReason: isTerminalRound ? stopReason : '' };
        }
        const sourceRows = rows.filter((row) => String(row.source ?? '').toLowerCase() === definition.id);
        const files = roundFiles.filter((file) => {
          const name = path.basename(file).toLowerCase();
          if (definition.id === 'build') return /build|lint|package|\.hap$/.test(name);
          if (definition.id === 'review') return /review/.test(name);
          if (definition.id === 'unit') return /unit/.test(name);
          if (definition.id === 'uitest') return /ui[-_]?test/.test(name);
          if (definition.id === 'integration') return /integration|self-test/.test(name);
          if (definition.id === 'fixer') return /fix/.test(name);
          return false;
        });
        return { ...definition, status: utgRowsStatus(sourceRows), rows: sourceRows, files };
      });
      const roundStatus = isTerminalRound && stopStatus === 'done'
        ? 'done'
        : noteBlocked
          ? 'blocked'
          : rows.length || note
            ? (rows.some((row) => utgVerdictStatus(row.verdict) === 'blocked') ? 'blocked' : 'in_progress')
            : 'not_started';
      return { round: roundNumber, status: roundStatus, pass: roundPass, total: cases.length, rows, steps, note, stopReason: isTerminalRound ? stopReason : '' };
    });
    return { wave: waveNumber, name: wave.name || `Wave ${waveNumber}`, cases, dependsOn: wave.depends_on ?? [], notes: wave.notes ?? '', status, pass, total: cases.length, stopReason, rounds };
  });
}

function utgLogicForSpec(root, spec, run) {
  const dir = run.dir;
  const manifestText = run.manifestText ?? readText(run.manifest) ?? '';
  const preflightFile = run.preflightFile ?? path.join(dir, 'preflight.json');
  const wavePlan = readJsonLines(run.wavePlanFile).sort((left, right) => Number(left.wave) - Number(right.wave));
  const ledger = readJsonLines(run.ledgerFile).map((row) => ({ ...row, source: String(row.source ?? '').toLowerCase(), verdict: String(row.verdict ?? '').toUpperCase() }));
  const plannedCases = [...new Set(wavePlan.flatMap((wave) => Array.isArray(wave.scenarios) ? wave.scenarios.map(String) : []))];
  const aggregates = new Map(wavePlan.map((wave) => [Number(wave.wave), readJson(path.join(dir, 'aggregates', `wave-${Number(wave.wave)}.json`))]).filter(([, value]) => value));
  const roundNotes = utgRoundArtifacts(dir, 'round-notes.md');
  const reviewReports = utgRoundArtifacts(dir, 'code-review-report.md');
  const selfTestReports = [...utgRoundArtifacts(dir, 'self-test-report.md'), ...utgRoundArtifacts(dir, 'self-test-fix-report.md')];
  const packageFiles = walkFilesRecursive(dir, '.hap').filter((file) => /[\\/]package-set[\\/]/i.test(file));
  const roundInfo = (file) => {
    const match = file.match(/[\\/]wave-(\d+)[\\/]round-(\d+)[\\/]/i);
    return { wave: Number(match?.[1] ?? 0), round: Number(match?.[2] ?? 0) };
  };
  const logicSubsteps = wavePlan.flatMap((wave) => {
    const files = roundNotes.filter((file) => roundInfo(file).wave === Number(wave.wave));
    if (!files.length) return [{
      id: `wave-${wave.wave}`,
      displayId: `W${wave.wave}`,
      name: `${wave.name || '逻辑开发'}（${(wave.scenarios ?? []).length} 个场景）`,
      rawStatus: 'in_progress',
      effectiveStatus: ledger.some((row) => Number(row.wave) === Number(wave.wave)) ? '已进入轮次，等待 round-notes.md' : 'wave-plan.jsonl 已规划，等待首轮 round-notes.md',
      status: 'in_progress',
    }];
    return files.sort().map((file) => {
      const info = roundInfo(file);
      return { id: `wave-${info.wave}-round-${info.round}`, displayId: `W${info.wave}.R${info.round}`, name: `${wave.name || '逻辑开发'} · coder 记录`, rawStatus: 'completed', effectiveStatus: 'round-notes.md 已生成', status: 'done', file };
    });
  });
  // A coder note is evidence that a round ran, not evidence that its scenarios
  // converged. Reconcile the provisional note rows with the authoritative
  // terminal ledger and explicit checkpoint language before stage aggregation.
  for (const wave of wavePlan) {
    const waveNumber = Number(wave.wave);
    const waveCases = Array.isArray(wave.scenarios) ? wave.scenarios.map(String) : [];
    const waveLatest = utgLatestRecords(ledger.filter((row) => Number(row.wave) === waveNumber));
    const wavePassCount = waveCases.filter((caseId) => waveLatest.find((row) => row.caseId === caseId)?.verdict === 'PASS').length;
    const waveAllPass = waveCases.length > 0 && wavePassCount === waveCases.length;
    const stopStatus = utgStopReasonStatus(aggregates.get(waveNumber)?.defect_row?.stop_reason);
    for (const step of logicSubsteps.filter((item) => item.file && roundInfo(item.file).wave === waveNumber)) {
      const notes = readText(step.file) ?? '';
      const blockedCheckpoint = /\bBLOCKED(?:\s+CHECKPOINT)?\b|\bAWAITING_HUMAN_DECISION\b|阻塞检查点|阻塞/i.test(notes);
      step.status = waveAllPass ? 'done' : (blockedCheckpoint || stopStatus === 'blocked' ? 'blocked' : 'in_progress');
      step.rawStatus = waveAllPass ? 'completed' : (blockedCheckpoint ? 'BLOCKED CHECKPOINT' : 'in_progress');
      step.effectiveStatus = waveAllPass
        ? `${wavePassCount}/${waveCases.length} 场景终态 PASS`
        : blockedCheckpoint
          ? `round-notes.md 已生成，但记录为阻塞检查点；终态 PASS ${wavePassCount}/${waveCases.length}`
          : `round-notes.md 已生成；终态 PASS ${wavePassCount}/${waveCases.length}，尚未收敛`;
    }
  }
  const sources = {
    '3.2': ['build'],
    '3.3': ['review'],
    '3.4': ['unit', 'uitest', 'integration'],
  };
  const files = {
    '3.1': [run.wavePlanFile, ...roundNotes].filter(exists),
    '3.2': [run.ledgerFile, ...packageFiles].filter(exists),
    '3.3': [run.ledgerFile, ...reviewReports].filter(exists),
    '3.4': [run.ledgerFile, ...selfTestReports].filter(exists),
  };
  const stageRecords = Object.fromEntries(Object.entries(sources).map(([stage, allowed]) => [stage, ledger.filter((row) => allowed.includes(row.source))]));
  const stageStatus = (stage) => {
    if (stage === '3.1') return aggregateUtgStatuses(logicSubsteps.map((step) => step.status));
    const records = stageRecords[stage];
    if (!records.length) return 'not_started';
    if (stage === '3.4' && hasExplicitUserSkip(run.manifestText) && records.every((row) => /SKIP/i.test(`${row.failing_point ?? ''} ${row.notes ?? ''}`))) return 'skipped';
    const latest = utgLatestRecords(records, sources[stage]);
    const allPass = plannedCases.length > 0 && plannedCases.every((caseId) => latest.find((row) => row.caseId === caseId)?.verdict === 'PASS');
    const terminalStops = [...aggregates.values()].map((item) => utgStopReasonStatus(item?.defect_row?.stop_reason));
    if (allPass) {
      if (stage !== '3.4') return 'done';
      return aggregates.size === wavePlan.length && terminalStops.length > 0 && terminalStops.every((status) => status === 'done') ? 'done' : 'in_progress';
    }
    if (latest.some((row) => utgVerdictStatus(row.verdict) === 'blocked') && terminalStops.includes('blocked')) return 'blocked';
    return 'in_progress';
  };
  const stages = ['3.1', '3.2', '3.3', '3.4'].map((stage) => {
    const records = stage === '3.1' ? [] : stageRecords[stage];
    const substeps = stage === '3.1' ? logicSubsteps : utgRecordSubsteps(records, LOGIC_STAGE_NAMES[stage]);
    return { stage, status: stageStatus(stage), files: files[stage], substeps, records };
  });
  const aggregateTerminals = [...aggregates.entries()].flatMap(([waveNumber, aggregate]) => utgAggregateTerminalRecords(aggregate, waveNumber));
  const terminals = aggregateTerminals.length ? aggregateTerminals : utgLatestRecords(ledger);
  const waves = utgWaveViews(wavePlan, ledger, aggregates, roundNotes, dir);
  const phases = utgPhaseViews({ dir, manifestText, spec, wavePlan, waves, ledger, aggregates, preflightFile });
  const coverage = plannedCases.map((caseId, sceneIndex) => {
    const terminal = terminals.find((row) => row.caseId === caseId);
    const wave = wavePlan.find((item) => (item.scenarios ?? []).map(String).includes(caseId));
    return {
      scene: spec.scenarios[sceneIndex]?.name ?? caseId,
      feature: caseId,
      source: terminal ? `Wave ${terminal.wave} / Round ${terminal.round} · ${terminal.source}` : `Wave ${wave?.wave ?? '?'}`,
      target: terminal ? [terminal.failing_point, terminal.root_cause].filter(Boolean).join(' · ') : wave?.name ?? '',
      status: terminal?.verdict ?? 'PENDING',
    };
  });
  return {
    id: spec.id,
    title: spec.title,
    projectRoot: root,
    pipelineKind: 'utg-wave',
    dir,
    manifest: run.manifest,
    manifestText,
    preflightFile,
    planFile: run.wavePlanFile,
    plan: { file: exists(run.wavePlanFile) ? run.wavePlanFile : null, goal: wavePlan.map((wave) => wave.name).filter(Boolean).join('；'), targetSurface: '', ownerSource: '', accessPath: '', completionLines: [] },
    coverageFile: run.ledgerFile,
    coverage,
    stages,
    phases,
    wavePlan,
    waves,
    ledger,
    aggregates,
    plannedCases,
  };
}

function logicForSpec(root, spec, index) {
  const run = pipelineRunForSpec(root, spec, index);
  if (run.kind === 'utg-wave') return utgLogicForSpec(root, spec, run);
  const dir = run.dir;
  const manifest = run.manifest ?? path.join(dir, 'pipeline-manifest.md');
  const manifestText = run.manifestText ?? readText(manifest) ?? '';
  const manifestRows = manifestStageRows(manifestText);
  const statuses = manifestTableStatuses(manifestText);
  const planFile = path.join(dir, 'logic', 'plan.md');
  const coverageFile = path.join(dir, 'logic', 'coverage-ledger.md');
  const commitInfoFile = path.join(dir, 'logic', 'commit-info.md');
  const coverage = parseCoverageLedger(readText(coverageFile) ?? '');
  // Evidence files per 3.x stage. 3.1 is a union of UTG (plan.md/coverage-ledger.md)
  // and hmos-arkts-convert-pipeline (logic/commit-info.md) logic-coding artifacts;
  // either set being present indicates logic development happened.
  const evidence = {
    '3.1': [planFile, coverageFile, commitInfoFile],
    '3.2': [path.join(dir, 'build-fix-report.md')],
    '3.3': [path.join(dir, 'code-review-report.md'), path.join(dir, 'review-round-1', 'code-review-report.md')],
    '3.4': [path.join(dir, 'self-test-report.md'), path.join(dir, 'self-test-blocker.md')],
  };
  const stages = ['3.1', '3.2', '3.3', '3.4'].map((stage) => {
    const files = evidence[stage].filter(exists);
    let status = statuses.get(stage) ?? 'not_started';
    if (status === 'not_started' && files.length) {
      // 3.1 (logic coding): any logic artifact present ⇒ done. The UTG and arkts
      // pipelines emit disjoint artifact sets, so requiring ALL evidence files
      // would leave an arkts run (only commit-info.md) stuck at in_progress.
      if (stage === '3.1') status = 'done';
      else status = stage === '3.4' && files.some((file) => /blocker/i.test(file)) ? 'blocked' : 'done';
    }
    return { stage, status, files, substeps: manifestRows.filter((row) => row.group === stage) };
  });
  return { id: spec.id, title: spec.title, projectRoot: root, pipelineKind: 'legacy-stage', dir, manifest: exists(manifest) ? manifest : null, planFile, plan: parsePlanEvidence(planFile), coverageFile, coverage, stages };
}

function checkpoint(root) {
  const file = firstExisting([
    path.join(root, '.hometrans', 'pipeline-checkpoint.md'),
    path.join(root, '.hometrans', 'pipeline-checkpoint.json'),
  ]);
  const text = file ? (readText(file) ?? '') : '';
  const field = (key) => text.match(new RegExp(`^-\\s*${key}:\\s*(.+)$`, 'mi'))?.[1]?.trim() ?? '';
  return { file, currentStage: field('current_stage'), stageStatus: field('stage_status'), lastCompleted: field('last_completed_stage'), nextAction: field('next_action') };
}

function parseTimestamp(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return null;
    return raw > 10_000_000_000 ? raw : raw * 1000;
  }
  const cleaned = String(raw ?? '').replaceAll('`', '').trim();
  if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
    const value = Number(cleaned);
    if (!Number.isFinite(value) || value <= 0) return null;
    return value > 10_000_000_000 ? value : value * 1000;
  }
  const value = Date.parse(cleaned);
  return Number.isFinite(value) ? value : null;
}

function manifestMetrics(file) {
  const text = readText(file) ?? '';
  for (const line of text.split(/\r?\n/)) {
    if (!/^\|\s*\**\s*TOTAL\s*\**\s*\|/i.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.replaceAll('`', '').trim());
    const timestamps = cells.map(parseTimestamp);
    const tsCells = timestamps.filter((value) => value != null);
    const start = tsCells.length ? tsCells[0] : null;
    const end = tsCells.length > 1 ? tsCells[tsCells.length - 1] : start;
    const durationText = cells.find((cell) => /\b\d+:[0-5]\d:[0-5]\d\b/.test(cell) || /\d+\s*[hms]\b/i.test(cell)) ?? '';
    const durationSeconds = (() => {
      const hms = durationText.match(/\b(\d+):([0-5]\d):([0-5]\d)\b/);
      if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
      const units = [...durationText.matchAll(/(\d+(?:\.\d+)?)\s*([hms])\b/gi)];
      if (!units.length) return null;
      return Math.round(units.reduce((sum, match) => sum + Number(match[1]) * ({ h: 3600, m: 60, s: 1 })[match[2].toLowerCase()], 0));
    })();
    return { file, start, end, durationSeconds, durationText };
  }
  return { file, start: null, end: null, durationSeconds: null, durationText: '' };
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return `${hours}小时${String(minutes).padStart(2, '0')}分${String(rest).padStart(2, '0')}秒`;
}

function platformTrace(root) {
  const candidates = [path.join(root, '.hometrans', 'platform-context-trace.json')];
  let sdirs = [];
  try { sdirs = fs.readdirSync(path.join(root, '.hometrans'), { withFileTypes: true }); } catch { /* missing */ }
  for (const entry of sdirs) if (entry.isDirectory() && /^S\d+$/i.test(entry.name)) candidates.push(path.join(root, '.hometrans', entry.name, 'platform-context-trace.json'));
  const files = [...new Set(candidates.filter(exists))];
  let queries = 0;
  let elapsedMs = 0;
  for (const file of files) {
    const payload = readJson(file);
    if (!payload) continue;
    queries += Number(payload.query_count ?? payload.queries?.length ?? 0) || 0;
    elapsedMs += Number(payload.elapsed_ms ?? payload.duration_ms ?? 0) || 0;
  }
  return { files, queries, elapsedMs };
}

function projectConsumption(root, logic) {
  const manifests = logic.map((row) => row.manifest).filter(Boolean).map(manifestMetrics);
  const recorded = manifests.filter((row) => row.durationSeconds != null);
  const duration = manifests.length > 0 && recorded.length === manifests.length
    ? { available: true, seconds: recorded.reduce((sum, row) => sum + row.durationSeconds, 0), files: recorded.map((row) => row.file) }
    : { available: false, seconds: null, files: manifests.map((row) => row.file), reason: manifests.length ? '部分 pipeline-manifest.md 的 TOTAL Duration 未记录，不能用 Start/End 差值代替' : '未发现 pipeline-manifest.md' };
  return { manifests, duration, platform: platformTrace(root) };
}

function imageDataUri(file) {
  try {
    const ext = path.extname(file).toLowerCase();
    const type = ext === '.png' ? 'image/png' : 'image/jpeg';
    return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
  } catch { return ''; }
}

function captureScreenshot(dir, preferLong = false) {
  const names = preferLong
    ? ['long_screenshot.jpeg', 'long_screenshot.png', 'long_screenshot.jpg', 'screenshot.png', 'screenshot.jpeg', 'screenshot.jpg']
    : ['screenshot.png', 'screenshot.jpeg', 'screenshot.jpg', 'long_screenshot.jpeg', 'long_screenshot.png', 'long_screenshot.jpg'];
  return firstExisting(names.map((name) => path.join(dir, name)));
}

function captureFrames(dir, preferLong = false) {
  const primary = captureScreenshot(dir, preferLong);
  if (!primary) return [];
  // A meaningful stitched artifact is already the complete visual evidence.
  // Otherwise keep every live scroll frame collected by page_capture.ts so a
  // long page does not silently collapse to its first viewport in the board.
  if (/^long_screenshot\./i.test(path.basename(primary))) return [primary];
  let files = [];
  try {
    files = fs.readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isFile() && /^screenshot_scroll_\d+\.(?:png|jpe?g)$/i.test(item.name))
      .map((item) => path.join(dir, item.name))
      .sort((left, right) => Number(path.basename(left).match(/(\d+)/)?.[1] || 0) - Number(path.basename(right).match(/(\d+)/)?.[1] || 0));
  } catch {}
  return [primary, ...files.filter((file) => path.resolve(file) !== path.resolve(primary))];
}

function scrollRegionsFromXml(file, size) {
  const xml = readText(file);
  if (!xml || !size?.height) return [];
  const candidates = [];
  for (const tag of xml.match(/<node\b[^>]*>/gi) || []) {
    if (!/\bscrollable=["']true["']/i.test(tag)) continue;
    // A horizontal RecyclerView (hourly cards, tabs, carousels) is useful UI
    // evidence but it is not a vertical long-page segment. Keep vertical
    // ScrollView/ListView regions only, including nested precipitation lists.
    const nodeClass = tag.match(/\bclass=["']([^"']+)["']/i)?.[1] || '';
    if (/RecyclerView$/i.test(nodeClass)) continue;
    const bounds = tag.match(/\bbounds=["']\[(\d+),(\d+)\]\[(\d+),(\d+)\]["']/i);
    if (!bounds) continue;
    const [, x1, y1, x2, y2] = bounds.map(Number);
    const width = x2 - x1;
    const height = y2 - y1;
    if (width <= 0 || height <= 0) continue;
    candidates.push({
      left: Math.max(0, x1), top: Math.max(0, y1),
      right: Math.min(size.width, x2), bottom: Math.min(size.height, y2),
      area: width * height,
    });
  }
  return candidates.sort((left, right) => right.area - left.area);
}

function xmlNodeAttributes(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[match[1]] = match[2] ?? match[3] ?? '';
  }
  return attrs;
}

function textAnchorsFromXml(file, region) {
  const xml = readText(file);
  if (!xml || !region) return [];
  const anchors = [];
  for (const tag of xml.match(/<node\b[^>]*>/gi) || []) {
    const attrs = xmlNodeAttributes(tag);
    const text = String(attrs.text || attrs['content-desc'] || '').trim().toLowerCase();
    const bounds = String(attrs.bounds || '').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!text || !bounds) continue;
    const [, x1, y1, x2, y2] = bounds.map(Number);
    const centerY = (y1 + y2) / 2;
    if (centerY < region.top || centerY > region.bottom) continue;
    anchors.push({ text, className: String(attrs.class || ''), x1, x2, centerY });
  }
  return anchors;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function scrollOffsetFromXml(previousFile, nextFile, previousRegions, nextRegions) {
  const previousRegion = previousRegions[0];
  const nextRegion = nextRegions.find((candidate) => (
    Math.abs(candidate.left - previousRegion?.left) < 12
    && Math.abs(candidate.top - previousRegion?.top) < 12
    && Math.abs(candidate.right - previousRegion?.right) < 12
    && Math.abs(candidate.bottom - previousRegion?.bottom) < 12
  )) || nextRegions[0];
  if (!previousRegion || !nextRegion) return 0;
  const previous = textAnchorsFromXml(previousFile, previousRegion);
  const next = textAnchorsFromXml(nextFile, nextRegion);
  const key = (anchor) => `${anchor.className}\u0000${anchor.text}`;
  const previousGroups = new Map();
  const nextGroups = new Map();
  for (const anchor of previous) previousGroups.set(key(anchor), [...(previousGroups.get(key(anchor)) || []), anchor]);
  for (const anchor of next) nextGroups.set(key(anchor), [...(nextGroups.get(key(anchor)) || []), anchor]);
  const deltas = [];
  for (const [anchorKey, rows] of previousGroups) {
    const candidates = nextGroups.get(anchorKey) || [];
    // Repeated percentages/labels are ambiguous and can create a one-row
    // false overlap. Unique visible labels provide a deterministic scroll
    // displacement even when list rows look almost identical in pixels.
    if (rows.length !== 1 || candidates.length !== 1) continue;
    const before = rows[0];
    const after = candidates[0];
    if (Math.abs(before.x1 - after.x1) > 48 || Math.abs(before.x2 - after.x2) > 48) continue;
    const delta = before.centerY - after.centerY;
    const height = previousRegion.bottom - previousRegion.top;
    if (delta > 2 && delta < height - 2) deltas.push(delta);
  }
  if (!deltas.length) return 0;
  // Layout rounding can move matching rows by a few pixels. Select the densest
  // 12px cluster, then take its median instead of trusting one label.
  let cluster = [];
  for (const center of deltas) {
    const nearby = deltas.filter((value) => Math.abs(value - center) <= 12);
    if (nearby.length > cluster.length) cluster = nearby;
  }
  if (cluster.length < 2 && deltas.length > 1) return 0;
  return Math.round(median(cluster));
}

function captureFrameOffsets(dir, frames) {
  const rows = frames.map((frame) => {
    const size = imageSize(frame);
    const name = path.basename(frame);
    const scroll = name.match(/^screenshot_scroll_(\d+)\./i)?.[1];
    const xml = path.join(dir, scroll ? `view_scroll_${scroll}.xml` : 'view.xml');
    return { xml, regions: scrollRegionsFromXml(xml, size) };
  });
  return rows.map((row, index) => index === 0 ? 0 : scrollOffsetFromXml(
    rows[index - 1].xml,
    row.xml,
    rows[index - 1].regions,
    row.regions,
  ));
}

function captureFrameClips(dir, frames) {
  return frames.map((frame) => {
    const size = imageSize(frame);
    const name = path.basename(frame);
    const scroll = name.match(/^screenshot_scroll_(\d+)\./i)?.[1];
    const xml = path.join(dir, scroll ? `view_scroll_${scroll}.xml` : 'view.xml');
    return scrollRegionsFromXml(xml, size);
  });
}

function stitchOverlapDecision(hintedOffset, regionHeight, hasStructuredRegion, pixelOverlap = 0) {
  const hint = Number(hintedOffset);
  const height = Number(regionHeight);
  if (Number.isFinite(hint) && Number.isFinite(height) && hint > 2 && hint < height - 2) {
    return height - hint;
  }
  // Once XML has identified a real scroll container, a missing offset means
  // that consecutive viewports share no trustworthy text anchor. Repetitive
  // cards, list rows and progress bars make pixel matching select convincing
  // but false seams. In that case append the complete new viewport. Pixel
  // overlap remains a last resort only for captures without view-tree data.
  return hasStructuredRegion ? 0 : Math.max(0, Number(pixelOverlap) || 0);
}

function nestedStitchBoundary(activeRegions, tolerance = 12) {
  const area = (region) => Math.max(0, Number(region?.right) - Number(region?.left))
    * Math.max(0, Number(region?.bottom) - Number(region?.top));
  for (let index = 1; index < activeRegions.length; index += 1) {
    const outer = activeRegions[index - 1];
    const inner = activeRegions[index];
    if (!outer || !inner) continue;
    const contained = Number(inner.left) >= Number(outer.left) - tolerance
      && Number(inner.top) >= Number(outer.top) - tolerance
      && Number(inner.right) <= Number(outer.right) + tolerance
      && Number(inner.bottom) <= Number(outer.bottom) + tolerance;
    // Geometry can differ by a few pixels between dumps.  Requiring a
    // meaningful area reduction prevents an ordinary outer-scroll viewport
    // from being mistaken for a nested phase.
    if (contained && area(inner) > 0 && area(inner) < area(outer) * 0.9) {
      return {
        regionIndex: index,
        previousRegionIndex: index - 1,
        footerTop: Number(inner.bottom),
      };
    }
  }
  return null;
}

function imageSize(file) {
  try {
    const data = fs.readFileSync(file);
    if (data.length >= 24 && data.toString('ascii', 1, 4) === 'PNG') {
      return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
    }
    if (data.length >= 11 && data[0] === 0xff && data[1] === 0xd8) {
      const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
      let offset = 2;
      while (offset + 9 < data.length) {
        if (data[offset] !== 0xff) { offset += 1; continue; }
        const marker = data[offset + 1];
        if (sofMarkers.has(marker)) {
          const height = data.readUInt16BE(offset + 5);
          const width = data.readUInt16BE(offset + 7);
          return width && height ? { width, height } : { width: 0, height: 0 };
        }
        if (offset + 4 > data.length) break;
        const segmentLength = data.readUInt16BE(offset + 2);
        if (segmentLength < 2) break;
        offset += 2 + segmentLength;
      }
    }
  } catch {}
  return { width: 0, height: 0 };
}

function captureMarkers(dir, screenshot) {
  const meta = readJson(path.join(dir, 'meta.json')) ?? {};
  const size = imageSize(screenshot);
  if (!size.width || !size.height) return [];
  const candidates = (Array.isArray(meta.clickable_elements) ? meta.clickable_elements : [])
    .filter((item) => Number(item.scroll_index || 0) === 0)
    .map((item) => {
      const bounds = String(item.bounds || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (!bounds) return null;
      const [, x1, y1, x2, y2] = bounds.map(Number);
      return {
        left: (x1 / size.width) * 100,
        top: (y1 / size.height) * 100,
        width: ((x2 - x1) / size.width) * 100,
        height: ((y2 - y1) / size.height) * 100,
        boundsKey: `${x1},${y1},${x2},${y2}`,
        label: item['content-desc'] || item.text || item['resource-id'] || '',
      };
    })
    .filter(Boolean);
  // Device UI dumps can expose the same visible control more than once (for
  // example an AutoCompleteTextView/TextInput duplicated with identical
  // bounds).  One on-screen component must produce one hotspot and one legend
  // row; differently sized parent/child controls remain separate evidence.
  const unique = [];
  const byBounds = new Map();
  for (const candidate of candidates) {
    const prior = byBounds.get(candidate.boundsKey);
    if (prior) {
      if (!prior.label && candidate.label) prior.label = candidate.label;
      continue;
    }
    byBounds.set(candidate.boundsKey, candidate);
    unique.push(candidate);
  }
  return unique.map(({ boundsKey, ...marker }, index) => ({
    ...marker,
    number: index + 1,
    label: marker.label || `可点击元素 ${index + 1}`,
  }));
}

function findCaptures(entry) {
  const configuredRoot = entry.ui_capture_dir ? path.resolve(entry.ui_capture_dir) : '';
  const projectRoot = path.resolve(entry.path);
  const configuredUiInfoRoot = uiInfoRoot(projectRoot, entry);
  const legacyRoot = path.join(projectRoot, 'ui_info');
  // Keep the Node renderer compatible with the authoritative cache written by
  // the original dashboard capture flow. This also lets static exports reuse
  // a previously captured HarmonyOS page without reconnecting a device.
  const dashboardCaptureRoot = path.join(projectRoot, '.hometrans', 'dashboard-ui-capture');
  const roots = [configuredUiInfoRoot, legacyRoot, dashboardCaptureRoot, configuredRoot]
    .filter((value, index, all) => value && all.indexOf(value) === index && exists(value));
  const pairs = new Map();
  for (const captureRoot of roots) {
    let dirs = [];
    try { dirs = fs.readdirSync(captureRoot, { withFileTypes: true }); } catch { continue; }
    // a2h-utg-crawler writes pages.json in topological NAVIGATION order — that
    // order reflects how AutoGLM discovered pages (e.g. settings before search
    // because it tapped settings first), NOT a display order. Pairing by that
    // rank misaligns Android source captures against HarmonyOS pages whose
    // sequence follows the app's natural nav (home → search → settings →
    // language/temperature/pressure/wind). So for crawler folders we assign seq
    // from a fixed semantic-priority table that mirrors the HarmonyOS side;
    // pages.json rank is only a fallback for folders the table does not name.
    const crawlerPages = readJson(path.join(captureRoot, 'pages.json'));
    const crawlerRank = new Map((Array.isArray(crawlerPages?.pages) ? crawlerPages.pages : [])
      .map((row, index) => [path.basename(String(row?.page_dir || '')), index + 1]));
    // Semantic display order (lower = earlier). Mirrors the HarmonyOS capture
    // sequence so an Android source page lands opposite its HarmonyOS twin.
    const SEMANTIC_ORDER = [
      'activity_MainActivity',          // home
      'dyn_001',                        // search (SearchMenuFragment twin)
      'dyn_002',                        // settings (MainSettingsFragment twin, EN)
      'dyn_003',                        // MainFragment host region
      'pref-dialog_languagePrefs',
      'pref-dialog_temperaturePrefs',
      'pref-dialog_airPressurePrefs',
      'pref-dialog_windSpeedPrefs',
      'dyn_004',                        // settings (RU, post-Russian)
    ];
    const semanticRank = new Map(SEMANTIC_ORDER.map((name, index) => [name, index + 1]));
    for (const item of dirs) {
      if (!item.isDirectory()) continue;
      const dual = item.name.match(/^(android|ios|hmos)_page_(\d+)_(.+)$/i);
      const legacy = item.name.match(/^page_(\d+)_(.+)$/i);
      // Crawler slug-named folder: activity_*, fragment_*, overlay_*, mode_*,
      // route_*, dyn_*, pref-dialog_* / pref_dialog_* (preference dialogs slug
      // with a hyphen, kept verbatim by static_prior.slug). Any platform-prefixed
      // variant is hmos when under an hmos-… root, else android.
      const slug = dual ? null : item.name.match(/^(?:activity|fragment|overlay|mode|route|dyn|pref[-_]dialog)_/i);
      if (!dual && !legacy && !slug) continue;
      const platform = dual ? dual[1].toLowerCase() : 'android';
      // Crawler slug folders use the semantic table first (stable display
      // order that pairs with HarmonyOS), then pages.json rank, then none.
      const seq = Number(dual ? dual[2] : legacy?.[1])
        || semanticRank.get(item.name) || 0
        || crawlerRank.get(item.name) || 0;
      if (!seq) continue;
      const name = dual ? dual[3] : (legacy ? legacy[2] : item.name);
      const taskId = `page_${String(seq).padStart(4, '0')}_${name}`;
      // Source/Harmony snapshot directory labels can differ after migration.
      // The capture sequence is the authoritative pairing key.
      const key = String(seq);
      const row = pairs.get(key) ?? { seq, name, taskId, sourcePlatform: '', source: '', hmos: '', sourceRoot: '', hmosRoot: '', hmosVariants: [] };
      if (platform !== 'hmos') {
        row.name = name;
        row.taskId = taskId;
      }
      const captureDir = path.join(captureRoot, item.name);
      const screenshot = captureScreenshot(captureDir, platform === 'hmos');
      const viewportScreenshot = captureScreenshot(captureDir, false);
      const frames = captureFrames(captureDir, platform === 'hmos');
      if (platform === 'hmos') {
        if (screenshot) row.hmosVariants.push({
          name, hmos: screenshot, hmosViewport: viewportScreenshot, hmosRoot: captureRoot, hmosFrames: frames,
          hmosFrameClips: captureFrameClips(captureDir, frames),
          hmosFrameOffsets: captureFrameOffsets(captureDir, frames),
          hmosMarkers: captureMarkers(captureDir, screenshot),
        });
        row.hmos = screenshot || row.hmos;
        if (screenshot) {
          row.hmosRoot = captureRoot;
          row.hmosFrames = frames;
          row.hmosFrameClips = captureFrameClips(captureDir, frames);
          row.hmosFrameOffsets = captureFrameOffsets(captureDir, frames);
          row.hmosMarkers = captureMarkers(captureDir, screenshot);
        }
      }
      else {
        row.source = screenshot || row.source;
        row.sourcePlatform = platform;
        if (screenshot) {
          row.sourceRoot = captureRoot;
          row.sourceFrames = frames;
          row.sourceFrameClips = captureFrameClips(captureDir, frames);
          row.sourceFrameOffsets = captureFrameOffsets(captureDir, frames);
          row.sourceMarkers = captureMarkers(captureDir, screenshot);
        }
      }
      pairs.set(key, row);
    }
  }
  return [...pairs.values()].sort((a, b) => a.seq - b.seq).map((row) => ({
    ...row,
    sourceUri: row.source ? imageDataUri(row.source) : '',
    hmosUri: row.hmos ? imageDataUri(row.hmos) : '',
    sourceUris: (row.sourceFrames || (row.source ? [row.source] : [])).map(imageDataUri).filter(Boolean),
    hmosUris: (row.hmosFrames || (row.hmos ? [row.hmos] : [])).map(imageDataUri).filter(Boolean),
    hmosVariants: (row.hmosVariants || []).map((variant) => ({
      ...variant,
      hmosUri: variant.hmos ? imageDataUri(variant.hmos) : '',
      hmosViewportUri: variant.hmosViewport ? imageDataUri(variant.hmosViewport) : '',
      hmosUris: (variant.hmosFrames || (variant.hmos ? [variant.hmos] : [])).map(imageDataUri).filter(Boolean),
    })),
  }));
}

function uiTasksFromCaptureCache(ui, captures) {
  if (ui.tasks.length) {
    if (!ui.inferredFromInventory) return ui;
    const tasks = ui.tasks.map((task) => {
      const sequence = Number(String(task.id).match(/^page_(\d+)_/i)?.[1] ?? 0);
      const capture = captures.find((item) => item.taskId === task.id)
        ?? captures.find((item) => sequence > 0 && Number(item.seq) === sequence);
      if (!capture?.hmos || !capture.hmosUri) return task;
      return {
        ...task,
        status: 'done',
        output: capture.hmos,
        summary: `UTG 源页面快照已找到对应的 HarmonyOS 实机展示证据：${capture.name || task.captureName || task.id}。`,
        captureName: capture.name || task.captureName,
      };
    });
    const done = tasks.filter((task) => task.status === 'done').length;
    return { ...ui, tasks, taskDone: done, taskTotal: tasks.length, done, total: tasks.length };
  }
  const hmosCaptures = captures.filter((capture) => capture.hmos && capture.hmosUri);
  if (!hmosCaptures.length) return ui;
  return {
    ...ui,
    captureOnly: true,
    captureSource: hmosCaptures[0].hmosRoot || path.dirname(hmosCaptures[0].hmos),
    tasks: hmosCaptures.map((capture) => ({
      id: capture.taskId,
      status: 'not_started',
      output: capture.hmos,
      summary: `已从 Python 看板缓存读取 ${capture.name} 的鸿蒙真机${/^long_screenshot/i.test(path.basename(capture.hmos)) ? '长截图' : '截图'}。`,
      specHints: [],
      specIds: [],
      captureOnly: true,
      captureName: capture.name,
    })),
  };
}

function taskFriendlyTitle(task) {
  if (task.captureOnly) return task.captureName || task.id;
  // Take the first clause, then strip only a trailing migration/completion
  // suffix ("· 已迁移", "已完成", "完成" at the very end). The previous
  // `/(?:已)?完成.*$/u` deleted from the *first* occurrence of 完成 onward,
  // which truncated legitimate titles like "加载完成态基线 · 已迁移" to
  // "加载" mid-sentence.
  const first = String(task.summary || '')
    .split(/[；;]/)[0]
    .replace(/\s*[·•・]\s*已迁移\s*$/, '')
    .replace(/(?:^|[^成])已完成$/, (m) => m.endsWith('已完成') ? m.slice(0, -3) : m)
    .replace(/完成$/, '')
    .trim();
  return first || task.id;
}

function evidenceExcerpt(file, limit = 5000) {
  const text = readText(file);
  if (!text) return '';
  return text.slice(0, limit).trim();
}

function cleanMarkdown(value) {
  return String(value ?? '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\s*\*\*\s*/, '')
    .replace(/\s*\*\*\s*$/, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .trim();
}

function markdownField(text, names) {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = text.match(new RegExp(`^\\s*[-*]?\\s*(?:\\*\\*)?${escaped}(?:\\*\\*)?\\s*[:：]\\s*(.+)$`, 'mi'));
    if (match) return cleanMarkdown(match[1]);
  }
  return '';
}

function reportBullet(text, names) {
  const wanted = new Set(names.map((name) => name.trim().toLowerCase()));
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.match(/^\s*-\s*(.+?)\s*[:：]\s*(.*?)\s*$/);
    if (!match) continue;
    const key = match[1].replaceAll('**', '').trim().replace(/^`|`$/g, '').trim().toLowerCase();
    if (!wanted.has(key)) continue;
    let value = match[2].trim();
    if (value.startsWith('** ')) value = value.slice(3).trim();
    else if (value === '**') value = '';
    if (value.startsWith('**') && value.endsWith('**') && value.length >= 4) value = value.slice(2, -2).trim();
    return cleanMarkdown(value);
  }
  return '';
}

function meaningfulLines(text, limit = 6) {
  return text.split(/\r?\n/)
    .map((line) => cleanMarkdown(line.replace(/^#{1,6}\s*/, '')))
    .filter((line) => line && !/^[-|: ]+$/.test(line) && !/^#/.test(line))
    .slice(0, limit);
}

function markdownSection(text, names) {
  const lines = String(text ?? '').split(/\r?\n/);
  for (const name of names) {
    const target = cleanMarkdown(name).toLowerCase();
    const start = lines.findIndex((line) => {
      const match = line.match(/^#{1,6}\s+(.+?)\s*$/);
      return match && cleanMarkdown(match[1]).toLowerCase() === target;
    });
    if (start < 0) continue;
    const section = [];
    for (let index = start + 1; index < lines.length; index += 1) {
      if (/^#{1,6}\s+/.test(lines[index])) break;
      section.push(lines[index]);
    }
    return section.join('\n').trim();
  }
  return '';
}

function parsePlanEvidence(file) {
  const text = readText(file) ?? '';
  const decision = markdownSection(text, ['Decision Contract', '决策契约']);
  const completion = markdownSection(text, ['Completion Evidence', '完成证据']);
  return {
    file: exists(file) ? file : null,
    goal: markdownField(decision, ['Goal', '目标']),
    targetSurface: markdownField(decision, ['Target surface', '目标页面 / 组件', '目标页面/组件']),
    ownerSource: markdownField(decision, ['Owner/source', '状态所有者 / 数据源', '状态所有者/数据源']),
    accessPath: markdownField(decision, ['Access path', '访问与调用路径']),
    completionLines: meaningfulLines(completion, 20),
  };
}

function evidencePath(logic, file) {
  if (!file) return '';
  const projectRoot = logic.projectRoot ?? path.dirname(path.dirname(logic.dir));
  return path.relative(projectRoot, file).replaceAll('\\', '/');
}

function parseBuildEvidence(logic) {
  const report = path.join(logic.dir, 'build-fix-report.md');
  const text = readText(report) ?? '';
  if (!text) return null;
  const bullet = (...names) => reportBullet(text, names);
  const outputHap = bullet('Output HAP', '输出 HAP');
  const archivedHap = bullet('Archived HAP', '归档 HAP');
  const artifacts = [...text.matchAll(/^\s*-\s*`([^`]+\.hap)`\s*$/gmi)].map((match) => match[1]);
  for (const item of [outputHap, archivedHap]) if (item && !artifacts.includes(item)) artifacts.push(item);
  const remaining = markdownSection(text, ['Remaining errors', '剩余错误']);
  return {
    buildTime: bullet('构建时间', 'Start'),
    endTime: bullet('构建结束时间', 'End'),
    mode: bullet('构建模式', 'Build Type'),
    command: bullet('构建命令', 'Build Command'),
    duration: bullet('总耗时', 'Measured Duration'),
    hvigorDuration: bullet('Hvigor 耗时', 'Hvigor Duration'),
    compile: bullet('ArkTS 编译') || (/`?CompileArkTS`?[\s\S]{0,80}`?UP-TO-DATE`?/i.test(text) ? '通过（报告明确记录 UP-TO-DATE）' : ''),
    package: bullet('HAP 打包') || (/`?PackageHap`?[\s\S]{0,80}`?UP-TO-DATE`?/i.test(text) ? '通过（报告明确记录 UP-TO-DATE）' : ''),
    sign: bullet('HAP 签名', 'Signing'),
    errors: bullet('编译错误') || (/^\s*None[.\s]*$/mi.test(remaining) ? '0' : ''),
    errorsFixed: bullet('本轮修复错误数', 'Total Errors Fixed'),
    warnings: bullet('编译警告', 'Total Warnings', 'Warnings'),
    sha256: bullet('SHA-256'),
    artifacts,
    reportPath: evidencePath(logic, report),
  };
}

function reviewRoundReports(logic) {
  let entries = [];
  try { entries = fs.readdirSync(logic.dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((entry) => entry.isDirectory() && /^review-round-\d+$/i.test(entry.name))
    .map((entry) => ({
      round: Number(entry.name.match(/(\d+)$/)?.[1] ?? 0),
      file: path.join(logic.dir, entry.name, 'code-review-report.md'),
    }))
    .filter((entry) => exists(entry.file))
    .sort((a, b) => a.round - b.round);
}

function markdownSectionWithSubheadings(text, names, headingLevel = 2) {
  const lines = String(text ?? '').split(/\r?\n/);
  const wanted = new Set(names.map((name) => cleanMarkdown(name).toLowerCase()));
  const headingPattern = new RegExp(`^#{${headingLevel}}\\s+(.+?)\\s*$`);
  const start = lines.findIndex((line) => {
    const match = line.match(headingPattern);
    return match && wanted.has(cleanMarkdown(match[1]).toLowerCase());
  });
  if (start < 0) return '';
  const section = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const heading = lines[index].match(/^(#{1,6})\s+/);
    if (heading && heading[1].length <= headingLevel) break;
    section.push(lines[index]);
  }
  return section.join('\n').trim();
}

function parseMarkdownTable(section) {
  const lines = String(section ?? '').split(/\r?\n/);
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (!lines[index].trim().startsWith('|') || !lines[index + 1].trim().startsWith('|')) continue;
    const separator = lines[index + 1].split('|').slice(1, -1).map((cell) => cell.trim());
    if (!separator.length || !separator.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    const headers = lines[index].split('|').slice(1, -1).map((cell) => cleanMarkdown(cell).trim());
    const rows = [];
    for (let rowIndex = index + 2; rowIndex < lines.length; rowIndex += 1) {
      if (!lines[rowIndex].trim().startsWith('|')) break;
      const cells = lines[rowIndex].split('|').slice(1, -1).map((cell) => cleanMarkdown(cell).trim());
      if (!cells.length || cells.every((cell) => !cell)) continue;
      const row = {};
      headers.forEach((header, headerIndex) => { row[header] = cells[headerIndex] ?? ''; });
      rows.push(row);
    }
    return rows;
  }
  return [];
}

function reviewScenarioTitleKey(value) {
  return cleanMarkdown(value)
    .replace(/^\s*\d+\s*[.、:]\s*/, '')
    .replace(/^\s*场景\s*[一二三四五六七八九十百零〇0-9]+\s*[:：、.]\s*/, '')
    .replace(/[\s`*_，。、“”'"()（）:：·-]+/g, '')
    .toLowerCase();
}

function parseReviewDetailBody(body) {
  const fields = [];
  const blocks = [];
  let current = null;
  for (const rawLine of String(body ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^---+$/.test(line)) continue;
    const bold = line.match(/^\*\*(.+?)\*\*(?:\s*[:：]\s*(.*))?$/);
    if (bold) {
      let label = cleanMarkdown(bold[1]);
      let value = cleanMarkdown(bold[2] ?? '');
      if (!value) {
        const inside = label.match(/^(.+?)\s*[:：]\s*(.+)$/);
        if (inside) {
          label = cleanMarkdown(inside[1]);
          value = cleanMarkdown(inside[2]);
        }
      }
      if (value) {
        fields.push({ label, value });
        current = null;
      } else {
        current = { title: label, lines: [] };
        blocks.push(current);
      }
      continue;
    }
    const value = cleanMarkdown(line.replace(/^[-*]\s+/, ''));
    if (!value) continue;
    if (!current) {
      current = { title: '评审说明', lines: [] };
      blocks.push(current);
    }
    current.lines.push(value);
  }
  return { fields, blocks: blocks.filter((block) => block.lines.length) };
}

function parseReviewDetailSections(text) {
  const section = markdownSectionWithSubheadings(text, ['Detailed Review', 'Detailed Scenario Reviews', '详细评审', '逐场景评审']);
  if (!section) return [];
  const lines = section.split(/\r?\n/);
  const details = [];
  let current = null;
  for (const line of lines) {
    const heading = line.match(/^###\s+(.+?)\s*$/);
    if (heading) {
      current = { title: cleanMarkdown(heading[1]), body: [] };
      details.push(current);
    } else if (current) {
      current.body.push(line);
    }
  }
  return details.map((detail, index) => ({
    index,
    title: detail.title,
    key: reviewScenarioTitleKey(detail.title),
    ...parseReviewDetailBody(detail.body.join('\n')),
  }));
}

function parseReviewScenarios(text) {
  const summary = markdownSectionWithSubheadings(text, ['Scenario Coverage Summary', '场景覆盖汇总', '场景评审汇总']);
  const tableRows = parseMarkdownTable(summary);
  const details = parseReviewDetailSections(text);
  const valueFor = (row, names) => {
    for (const name of names) {
      const key = Object.keys(row).find((header) => cleanMarkdown(header).toLowerCase() === name.toLowerCase());
      if (key && row[key]) return row[key];
    }
    return '';
  };
  return tableRows.map((row, index) => {
    const name = valueFor(row, ['Scenario', '场景', '场景名称']);
    const result = valueFor(row, ['Result', 'Verdict', '结论', '结果']);
    const conclusion = valueFor(row, ['Conclusion', '评审结论']);
    const gap = valueFor(row, ['关键差距', 'Key Gaps', 'Gap']);
    const fixStatus = valueFor(row, ['修复状态', 'Fix Status']);
    const key = reviewScenarioTitleKey(name);
    const detail = details.find((item) => item.key && item.key === key) ?? details[index] ?? null;
    return {
      number: valueFor(row, ['#', '编号', '序号']) || String(index + 1),
      name: name || detail?.title || `场景 ${index + 1}`,
      result,
      conclusion,
      gap,
      fixStatus,
      detail,
    };
  });
}

function reviewMetric(text, label) {
  const direct = reportBullet(text, [label]);
  if (direct && /^\d+$/.test(direct.trim())) return direct.trim();
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.match(new RegExp(`(?:^|[|;；,，\\s])(\\d+)\\s+${escaped}(?=$|[|;；,，\\s])`, 'i'))?.[1]
    ?? text.match(new RegExp(`${escaped}\\s*[:：|]\\s*(\\d+)`, 'i'))?.[1]
    ?? direct;
}

function parseReviewEvidence(logic) {
  const finalReport = path.join(logic.dir, 'code-review-report.md');
  const fixReport = path.join(logic.dir, 'review-fix-report.md');
  const finalText = readText(finalReport) ?? '';
  const fixText = readText(fixReport) ?? '';
  const roundReports = reviewRoundReports(logic);
  const rounds = roundReports.map(({ round, file }) => {
    const text = readText(file) ?? '';
    const scenarios = parseReviewScenarios(text);
    return {
      round,
      verdict: reportBullet(text, ['总体结论', '结论', '最终复评', 'Overall result', 'Overall Verdict']),
      reviewed: reportBullet(text, ['Reviewed scenarios', 'Total Scenarios', '评审场景数']) || String(scenarios.length || ''),
      pass: reviewMetric(text, 'PASS'),
      partial: reviewMetric(text, 'PARTIAL'),
      fail: reviewMetric(text, 'FAIL'),
      unable: reviewMetric(text, 'UNABLE TO VERIFY'),
      confirmed: reportBullet(text, ['确认缺陷', '确认问题']),
      reportPath: evidencePath(logic, file),
      scenarios,
    };
  });
  if (!finalText && !fixText && !rounds.length) return null;
  const scenarioResult = finalText.match(/^\s*-\s*(\d+\s*\/\s*\d+\s*个场景[^\r\n]*)$/mi)?.[1]?.trim() ?? '';
  const findings = roundReports.flatMap(({ file }) => [...(readText(file) ?? '').matchAll(/^###\s+(CR-[^\r\n]+)$/gmi)].map((match) => match[1].trim()));
  const latestRound = rounds.at(-1);
  return {
    finalRound: reportBullet(finalText, ['最终轮次']) || String(latestRound?.round ?? ''),
    verdict: reportBullet(finalText, ['总体结论', '结论', '最终复评', 'Overall result', 'Overall Verdict']) || latestRound?.verdict || '',
    scenarioResult,
    stopReason: reportBullet(finalText, ['Stop reason', '停止原因']),
    confirmed: reportBullet(fixText, ['确认问题', '确认缺陷']),
    fixed: reportBullet(fixText, ['成功修复']),
    failed: reportBullet(fixText, ['修复失败']),
    rounds,
    findings,
    reportPath: finalText ? evidencePath(logic, finalReport) : '',
    fixReportPath: fixText ? evidencePath(logic, fixReport) : '',
  };
}

function parseSelfTestEvidence(logic) {
  const report = path.join(logic.dir, 'self-test-report.md');
  const blocker = path.join(logic.dir, 'self-test-blocker.md');
  const reportText = readText(report) ?? '';
  const blockerText = readText(blocker) ?? '';
  const text = reportText || blockerText;
  const file = reportText ? report : blocker;
  if (!text) return null;
  const reason = blockerText.split(/\r?\n\s*\r?\n/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .find((part) => part && !part.startsWith('#') && !part.startsWith('-') && part.includes('不能用')) ?? '';
  return {
    kind: reportText ? 'report' : 'blocker',
    checkedAt: reportBullet(text, ['检查时间', '测试时间']),
    hap: reportBullet(text, ['HAP']),
    hapStatus: reportBullet(text, ['HAP 状态']),
    device: reportBullet(text, ['HarmonyOS 设备', '设备']),
    apiKey: reportBullet(text, ['TEST_API_KEY']),
    passed: reportBullet(text, ['通过', 'PASS']),
    failed: reportBullet(text, ['失败', 'FAIL']),
    stopReason: reportBullet(text, ['Stop reason', '停止原因']),
    reason,
    reportPath: evidencePath(logic, file),
  };
}

function projectModel(entry, specNames, captureState = null, config = entry.dashboard_config ?? {}) {
  const root = path.resolve(entry.path);
  const configuredSpecPipeline = Boolean(config.specs_json || config.spec_design_dir || config.spec_pipeline_state);
  const spec = configuredSpecPipeline ? specPipelineModel(root, specNames, config) : findSpecs(root, specNames);
  const captures = findCaptures(entry);
  const associatedUi = associateUiTasksWithSpecs(root, uiTasksFromCaptureCache(findUiProgress(root, entry, config), captures), spec);
  const ui = applyDisplayPageProgress(root, entry, associatedUi);
  const logic = spec.specs.map((item, index) => logicForSpec(root, item, index));
  return {
    name: entry.name || path.basename(root),
    root,
    ui,
    spec,
    logic,
    checkpoint: checkpoint(root),
    captures,
    uiCaptureMap: entry.ui_capture_map ?? {},
    uiPageBindings: entry.ui_page_bindings ?? {},
    uiHmosContentMap: entry.ui_hmos_content_map ?? {},
    captureState,
    consumption: projectConsumption(root, logic),
  };
}

function walkFilesRecursive(root, suffix) {
  const result = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(suffix)) result.push(full);
    }
  }
  return result;
}

function usageWindows(projects) {
  const windowFor = (project, start, end) => {
    const resolved = path.resolve(project.root);
    const variants = new Set([
      project.root, resolved,
      project.root.replaceAll('\\', '/'), resolved.replaceAll('\\', '/'),
      JSON.stringify(project.root).slice(1, -1), JSON.stringify(resolved).slice(1, -1),
    ]);
    return { project, start, end, needles: [...variants].filter(Boolean) };
  };
  const fromManifests = projects.flatMap((project) => project.consumption.manifests
    .filter((row) => row.start != null && row.end != null && row.end >= row.start)
    .map((row) => windowFor(project, row.start, row.end)));
  if (fromManifests.length) return fromManifests;
  // No manifest windows: fall back to product-file mtimes so real Agent usage
  // still gets an anchored window when manifests lack a TOTAL Start/End row.
  const SKIP_DIRS = new Set(['capture_output', 'dashboard-ui-capture', 'utg_static', 'ui_test_captures']);
  return projects.flatMap((project) => {
    let start = Infinity, end = -Infinity, found = false;
    const hometrans = path.join(project.root, '.hometrans');
    const walk = (dir) => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(full); }
        else if (entry.isFile()) {
          let stat;
          try { stat = fs.statSync(full); } catch { continue; }
          found = true;
          if (stat.mtimeMs < start) start = stat.mtimeMs;
          if (stat.mtimeMs > end) end = stat.mtimeMs;
        }
      }
    };
    walk(hometrans);
    return found ? [windowFor(project, start, end)] : [];
  });
}

function inUsageWindow(timestamp, windows) {
  return timestamp != null && windows.some((window) => timestamp >= window.start && timestamp <= window.end);
}

function unavailableUsage(id, label, reason) {
  return { id, label, available: false, reason, note: reason };
}

function collectClaudeUsage(projects) {
  const windows = usageWindows(projects);
  if (!windows.length) return unavailableUsage('claude', 'Claude Code', 'pipeline-manifest.md 没有可解析的 TOTAL Start/End，无法限定本机 Claude Code 会话窗口');
  const root = path.join(os.homedir(), '.claude', 'projects');
  if (!exists(root)) return unavailableUsage('claude', 'Claude Code', '本机未找到 ~/.claude/projects');

  const selected = [];
  for (const file of walkFilesRecursive(root, '.jsonl')) {
    if (path.basename(path.dirname(file)).toLowerCase() === 'subagents') continue;
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const lower = raw.toLowerCase();
    const matched = windows.filter((window) => window.needles.some((needle) => lower.includes(needle.toLowerCase())));
    if (!matched.length) continue;
    selected.push({ file, windows: matched });
    const subagentRoot = path.join(file.slice(0, -path.extname(file).length), 'subagents');
    for (const subagent of walkFilesRecursive(subagentRoot, '.jsonl')) selected.push({ file: subagent, windows: matched });
  }

  const counts = { inputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: null, toolCalls: 0, files: 0 };
  const messageIds = new Set();
  const toolIds = new Set();
  for (const selection of selected) {
    let raw;
    try { raw = fs.readFileSync(selection.file, 'utf8'); } catch { continue; }
    let contributed = false;
    for (const line of raw.split(/\r?\n/)) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (!inUsageWindow(parseTimestamp(record.timestamp), selection.windows)) continue;
      const message = record.message ?? {};
      const usage = message.usage ?? {};
      const messageId = String(message.id ?? '');
      if (messageId && Object.keys(usage).length && !messageIds.has(messageId)) {
        messageIds.add(messageId);
        counts.inputTokens += Number(usage.input_tokens ?? 0) || 0;
        counts.cacheCreationTokens += Number(usage.cache_creation_input_tokens ?? 0) || 0;
        counts.cacheReadTokens += Number(usage.cache_read_input_tokens ?? 0) || 0;
        counts.outputTokens += Number(usage.output_tokens ?? 0) || 0;
        contributed = true;
      }
      const content = Array.isArray(message.content) ? message.content : (message.content && typeof message.content === 'object' ? [message.content] : []);
      for (const block of content) {
        if (block?.type !== 'tool_use') continue;
        const id = String(block.id ?? '');
        if (id) { toolIds.add(id); contributed = true; }
      }
    }
    if (contributed) counts.files += 1;
  }
  counts.toolCalls = toolIds.size;
  if (!counts.files && !counts.toolCalls && !counts.inputTokens && !counts.outputTokens) {
    return unavailableUsage('claude', 'Claude Code', '未找到同时匹配目标工程路径与流水线时间窗口的本机 Claude Code 会话');
  }
  return { id: 'claude', label: 'Claude Code', available: true, ...counts, note: `匹配 ${counts.files} 个主会话/子 Agent 日志` };
}

function collectCodexUsage(projects) {
  const windows = usageWindows(projects);
  if (!windows.length) return unavailableUsage('codex', 'Codex', 'pipeline-manifest.md 没有可解析的 TOTAL Start/End，无法限定本机 Codex 会话窗口');
  const earliest = Math.min(...windows.map((row) => row.start));
  const latest = Math.max(...windows.map((row) => row.end));
  const roots = [path.join(os.homedir(), '.codex', 'sessions'), path.join(os.homedir(), '.codex', 'archived_sessions')];
  const counts = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0, toolCalls: 0, files: 0 };
  const toolIds = new Set();
  const seenLogs = new Set();
  for (const root of roots) {
    for (const file of walkFilesRecursive(root, '.jsonl')) {
      const logKey = path.basename(file);
      if (seenLogs.has(logKey)) continue;
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (stat.mtimeMs < earliest - 86400000) continue;
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const matched = windows.filter((window) => window.needles.some((needle) => raw.includes(needle)));
      if (!matched.length) continue;
      let pending = null;
      let contributed = false;
      const flush = () => {
        if (!pending) return;
        const input = Number(pending.input_tokens ?? 0) || 0;
        const cached = Number(pending.cached_input_tokens ?? 0) || 0;
        const output = Number(pending.output_tokens ?? 0) || 0;
        const reasoning = Number(pending.reasoning_output_tokens ?? 0) || 0;
        counts.inputTokens += Math.max(0, input - cached);
        counts.cacheReadTokens += Math.max(0, cached);
        counts.outputTokens += Math.max(0, output - reasoning);
        counts.reasoningTokens += Math.max(0, reasoning);
        pending = null;
        contributed = true;
      };
      for (const line of raw.split(/\r?\n/)) {
        if (!line.includes('token_count') && !line.includes('task_started') && !line.includes('task_complete') && !line.includes('turn_aborted') && !line.includes('function_call') && !line.includes('custom_tool_call') && !line.includes('tool_use')) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        const timestamp = parseTimestamp(record.timestamp);
        if (timestamp != null && timestamp > latest) break;
        const payload = record.payload ?? {};
        const type = String(payload.type ?? '');
        const inside = timestamp != null && matched.some((window) => timestamp >= window.start && timestamp <= window.end);
        if (type === 'task_started') flush();
        else if (type === 'token_count' && inside) {
          const usage = payload.info?.last_token_usage;
          if (usage && typeof usage === 'object') pending = usage;
        } else if (type === 'task_complete' || type === 'turn_aborted') flush();
        else if (inside && ['function_call', 'custom_tool_call', 'tool_use'].includes(type)) {
          const id = String(payload.call_id ?? payload.callID ?? payload.id ?? '');
          if (id) { toolIds.add(id); contributed = true; }
        }
      }
      flush();
      if (contributed) { counts.files += 1; seenLogs.add(logKey); }
    }
  }
  counts.toolCalls = toolIds.size;
  if (!counts.files && !counts.toolCalls && !counts.inputTokens && !counts.outputTokens) return unavailableUsage('codex', 'Codex', '未找到同时匹配目标工程路径与流水线时间窗口的本机 Codex 会话');
  return { id: 'codex', available: true, label: 'Codex', ...counts, cacheCreationTokens: null, note: `匹配 ${counts.files} 个 Codex 会话日志` };
}

function parseJsonCommandOutput(raw) {
  const text = String(raw ?? '').trim();
  try { return JSON.parse(text); } catch { /* CLI may prefix diagnostics */ }
  const starts = [text.indexOf('{'), text.indexOf('[')].filter((index) => index >= 0).sort((a, b) => a - b);
  for (const start of starts) {
    for (const closing of ['}', ']']) {
      const end = text.lastIndexOf(closing);
      if (end < start) continue;
      try { return JSON.parse(text.slice(start, end + 1)); } catch { /* try next envelope */ }
    }
  }
  return null;
}

function runJsonCommand(executable, args, timeout = 15000) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8', timeout, windowsHide: true,
    shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable),
  });
  if (result.error) return { payload: null, error: result.error.message };
  if (result.status !== 0) return { payload: null, error: String(result.stderr || result.stdout || `exit ${result.status}`).trim() };
  const payload = parseJsonCommandOutput(result.stdout);
  return payload == null ? { payload: null, error: 'CLI 未返回可解析的 JSON' } : { payload, error: '' };
}

function findExecutable(names) {
  const extensions = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')
    : [''];
  for (const name of names) {
    if (path.isAbsolute(name) && exists(name)) return name;
    for (const directory of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      for (const extension of extensions) {
        const candidate = path.join(directory.replace(/^"|"$/g, ''), process.platform === 'win32' && !path.extname(name) ? `${name}${extension.toLowerCase()}` : name);
        if (exists(candidate)) return candidate;
      }
    }
  }
  return '';
}

function nestedTimestamp(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['created', 'createdAt', 'created_at', 'timestamp', 'time']) {
      if (key in value) {
        const parsed = nestedTimestamp(value[key]);
        if (parsed != null) return parsed;
      }
    }
  }
  return parseTimestamp(value);
}

function sessionRows(payload) {
  if (Array.isArray(payload)) return payload.filter((row) => row && typeof row === 'object');
  if (payload && typeof payload === 'object') {
    for (const key of ['sessions', 'data', 'items']) if (Array.isArray(payload[key])) return payload[key].filter((row) => row && typeof row === 'object');
  }
  return [];
}

function sessionId(row) {
  return String(row?.id ?? row?.sessionID ?? row?.session_id ?? '').trim();
}

function sessionMatchesProject(row, projects) {
  const info = row?.info && typeof row.info === 'object' ? row.info : {};
  const candidates = [row?.directory, row?.path, row?.cwd, row?.project, info.directory];
  const roots = projects.map((project) => path.resolve(project.root).toLowerCase());
  return candidates.some((candidate) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return false;
    const normalized = path.resolve(candidate).toLowerCase();
    return roots.some((root) => normalized === root || normalized.startsWith(`${root}${path.sep}`));
  });
}

function collectCliUsage(projects, executable, id, label) {
  const listed = runJsonCommand(executable, ['session', 'list', '--format', 'json']);
  if (listed.payload == null) return unavailableUsage(id, label, `无法读取会话列表：${listed.error}`);
  const windows = usageWindows(projects);
  const selected = sessionRows(listed.payload).filter((session) => {
    if (!sessionMatchesProject(session, projects) || !sessionId(session)) return false;
    const timestamp = nestedTimestamp(session.updatedAt ?? session.createdAt ?? session.time ?? session.timestamp);
    return timestamp == null || !windows.length || inUsageWindow(timestamp, windows);
  });

  const counts = { inputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0, toolCalls: 0, files: 0 };
  const messageIds = new Set();
  const toolIds = new Set();
  for (const session of selected) {
    const exported = runJsonCommand(executable, ['export', sessionId(session)]);
    const messages = exported.payload && typeof exported.payload === 'object' ? exported.payload.messages : null;
    if (!Array.isArray(messages)) continue;
    let contributed = false;
    messages.forEach((message, index) => {
      if (!message || typeof message !== 'object') return;
      const info = message.info && typeof message.info === 'object' ? message.info : message;
      const timestamp = nestedTimestamp(info.time ?? info.createdAt ?? info.timestamp);
      if (timestamp != null && windows.length && !inUsageWindow(timestamp, windows)) return;
      const usage = info.tokens ?? info.usage ?? {};
      const messageId = String(info.id ?? message.id ?? `${sessionId(session)}:${index}`);
      if (usage && typeof usage === 'object' && !messageIds.has(messageId)) {
        const cache = usage.cache && typeof usage.cache === 'object' ? usage.cache : {};
        counts.inputTokens += Number(usage.input ?? usage.input_tokens ?? 0) || 0;
        counts.outputTokens += Number(usage.output ?? usage.output_tokens ?? 0) || 0;
        counts.reasoningTokens += Number(usage.reasoning ?? usage.reasoning_tokens ?? 0) || 0;
        counts.cacheReadTokens += Number(cache.read ?? usage.cache_read ?? usage.cache_read_input_tokens ?? 0) || 0;
        counts.cacheCreationTokens += Number(cache.write ?? usage.cache_write ?? usage.cache_creation_input_tokens ?? 0) || 0;
        messageIds.add(messageId);
        contributed = true;
      }
      const parts = Array.isArray(message.parts ?? info.parts) ? (message.parts ?? info.parts) : ((message.parts ?? info.parts) ? [message.parts ?? info.parts] : []);
      for (const part of parts) {
        if (!part || !['tool', 'tool_use'].includes(part.type)) continue;
        const toolId = String(part.callID ?? part.callId ?? part.id ?? '');
        if (toolId) { toolIds.add(toolId); contributed = true; }
      }
    });
    if (contributed) counts.files += 1;
  }
  counts.toolCalls = toolIds.size;
  return { id, label, available: true, ...counts, note: `匹配 ${counts.files} 个会话` };
}

function resolveUsageSources(requested = []) {
  const values = (requested.length ? requested : ['auto']).map((value) => String(value).toLowerCase());
  const supported = new Set(['auto', 'claude', 'codex', 'opencode', 'deveco', 'none']);
  const invalid = values.filter((value) => !supported.has(value));
  if (invalid.length) throw new Error(`不支持的 Agent 用量来源：${[...new Set(invalid)].join(', ')}`);
  if (values.includes('none')) return [];
  if (values.includes('auto')) return ['claude', 'codex', 'opencode', 'deveco'];
  return [...new Set(values)];
}

function collectUsage(projects, requested = []) {
  const explicit = new Set(requested.map((value) => String(value).toLowerCase()).filter((value) => value !== 'auto'));
  const sources = resolveUsageSources(requested);
  const result = [];
  for (const source of sources) {
    let usage;
    if (source === 'claude') usage = collectClaudeUsage(projects);
    else if (source === 'codex') usage = collectCodexUsage(projects);
    else if (source === 'opencode') {
      const executable = findExecutable(['opencode']);
      usage = executable ? collectCliUsage(projects, executable, 'opencode', 'OpenCode') : unavailableUsage('opencode', 'OpenCode', '未在 PATH 中找到 opencode');
    } else if (source === 'deveco') {
      const executable = findExecutable(['deveco', 'deveco-code']);
      usage = executable ? collectCliUsage(projects, executable, 'deveco', 'DevEco Code') : unavailableUsage('deveco', 'DevEco Code', '未在 PATH 中找到 deveco 或 deveco-code');
    }
    if (usage?.available || explicit.has(source)) result.push(usage);
  }

  const tracked = projects.flatMap((project) => project.logic.map((logic) => ({ project, logic }))).filter(({ logic }) => logic.manifest);
  const covered = tracked.filter(({ project, logic }) => project.consumption.manifests.some((manifest) => manifest.file === logic.manifest && manifest.start != null && manifest.end != null));
  if (tracked.length && covered.length !== tracked.length) {
    const missing = tracked.filter((item) => !covered.includes(item)).map(({ logic }) => logic.title);
    const coverage = `Agent 用量仅覆盖 ${covered.length}/${tracked.length} 个 Spec；未覆盖项缺少 pipeline-manifest.md 的 TOTAL Start/End：${missing.join('、')}`;
    for (const usage of result) {
      usage.note = usage.note ? `${usage.note}；${coverage}` : coverage;
      if (!usage.available) usage.reason = usage.note;
    }
  }
  return result;
}

const ARCHITECTURE_BOARDS = [
  { id: 'project_design', title: 'HarmonyOS \u76ee\u6807\u67b6\u6784\u8bbe\u8ba1', purpose: 'PROJECT_DESIGN.md\uff1a\u9879\u76ee\u7ed3\u6784\u6811 + \u6a21\u5757\u8bed\u4e49\u8868' },
  { id: 'database_design', title: '\u6570\u636e\u5e93\u8bbe\u8ba1', purpose: 'database_design.md\uff1a\u8868\u7ed3\u6784\u3001\u5b57\u6bb5\u3001\u952e\u7ea6\u675f\uff08\u65e0\u6570\u636e\u5e93\u65f6\u4e3a\u7a7a\u72b6\u6001\u683c\u5f0f\uff09' },
  { id: 'preferences_design', title: 'Preferences \u8bbe\u8ba1', purpose: 'preferences_design.md\uff1a\u952e\u503c\u5b58\u50a8\u7684\u952e\u3001\u7c7b\u578b\u3001\u9ed8\u8ba4\u503c\uff08\u65e0 KV \u5b58\u50a8\u65f6\u4e3a\u7a7a\u72b6\u6001\u683c\u5f0f\uff09' },
  { id: 'analysis_artifacts', title: 'Android \u9879\u76ee\u5206\u6790\u7ed3\u679c\u3001CodeWiki \u8bed\u4e49\u6587\u6863\u3001\u9a8c\u8bc1\u62a5\u544a', purpose: 'scope/inspection/codewiki/source_architecture/\u5404\u9a8c\u8bc1\u62a5\u544a/\u7ed3\u6784\u751f\u6210\u62a5\u544a' },
]

function validationBucket(report, file = '') {
  if (file && exists(file) && !report) return 'blocked';
  const value = String(report?.validation_status ?? '').toLowerCase();
  if (value === 'incomplete') return 'blocked';
  if (value === 'complete' || value === 'complete_with_warnings') return 'done';
  return 'not_started';
}

function architectureModel(config = {}) {
  const outputDir = config.architectureOutputDir || '';
  const artifactsDir = config.architectureArtifactsDir || config.architectureOutputDir || '';
  const scopeFile = artifactsDir ? path.join(artifactsDir, 'scope.json') : '';
  const inspectionFile = artifactsDir ? path.join(artifactsDir, 'android_inspection.json') : '';
  const scope = scopeFile ? readJson(scopeFile) : null;
  const inspection = inspectionFile ? readJson(inspectionFile) : null;
  const codewikiDir = artifactsDir ? path.join(artifactsDir, 'codewiki') : '';
  const codewikiStatusFile = codewikiDir ? path.join(codewikiDir, 'status.json') : '';
  const codewikiStatus = codewikiStatusFile ? readJson(codewikiStatusFile) : null;
  const sourceArchitectureDir = artifactsDir ? path.join(artifactsDir, 'source_architecture') : '';
  const sourceArchitectureStatusFile = sourceArchitectureDir ? path.join(sourceArchitectureDir, 'status.json') : '';
  const sourceArchitectureStatus = sourceArchitectureStatusFile ? readJson(sourceArchitectureStatusFile) : null;
  const reportFiles = {
    codewiki: artifactsDir ? path.join(artifactsDir, 'codewiki_validation_report.json') : '',
    architecture: artifactsDir ? path.join(artifactsDir, 'architecture_validation_report.json') : '',
    data: artifactsDir ? path.join(artifactsDir, 'data_validation_report.json') : '',
    structure: artifactsDir ? path.join(artifactsDir, 'structure_generation_report.json') : '',
  };
  const reports = Object.fromEntries(Object.entries(reportFiles).map(([key, file]) => [key, file ? readJson(file) : null]));
  const formal = scope?.formal_documents ?? {};
  const projectDesign = formal.project_design || (outputDir ? path.join(outputDir, 'PROJECT_DESIGN.md') : '');
  const databaseDesign = formal.database_design || (outputDir ? path.join(outputDir, 'database_design.md') : '');
  const preferencesDesign = formal.preferences_design || (outputDir ? path.join(outputDir, 'preferences_design.md') : '');
  const configured = Boolean(scopeFile && exists(scopeFile));
  if (!configured) {
    // === Fallback: spec-driven 新流水线（无旧版 scope.json 等架构产物）===
    // 新流水线的架构生成阶段产出 project_design.md / PROJECT_DESIGN.md +
    // spec_pipeline_state.json + spec_design/SPEC_DESIGN_N.md，而非旧版
    // scope.json/android_inspection.json/codewiki 那套。探测这些产物，命中则
    // 构造一个 configured 的 architecture 对象，让架构 Tab 与总览进度能显示。
    const root = (Array.isArray(config.entries) && config.entries[0] && config.entries[0].path)
      || config.root
      || (config.architectureOutputDir ? path.resolve(config.architectureOutputDir, '..') : '');
    const hometransDir = root ? path.join(root, '.hometrans') : '';
    const candidates = [
      hometransDir ? path.join(hometransDir, 'project_design.md') : '',
      root ? path.join(root, 'PROJECT_DESIGN.md') : '',
    ].filter(Boolean);
    const designFound = candidates.find((file) => exists(file)) || '';
    const pipelineStateFile = hometransDir ? path.join(hometransDir, 'spec_pipeline_state.json') : '';
    const pipelineState = pipelineStateFile && exists(pipelineStateFile) ? readJson(pipelineStateFile) : null;
    const specDesignDir = config.spec_design_dir || (root ? path.join(root, 'spec_design') : '');
    const specDesignFiles = specDesignDir && exists(specDesignDir)
      ? listFiles(specDesignDir, (file) => /SPEC_DESIGN_\d+\.md$/i.test(path.basename(file)))
      : [];
    // 新流水线的架构生成阶段同样产出 database_design.md / preferences_design.md
    // （无数据库/KV 存储时为规范空状态文档，仍算已生成）。
    const databaseDesignFile = root ? path.join(root, 'database_design.md') : '';
    const preferencesDesignFile = root ? path.join(root, 'preferences_design.md') : '';
    const databaseDesignFound = databaseDesignFile && exists(databaseDesignFile) ? databaseDesignFile : '';
    const preferencesDesignFound = preferencesDesignFile && exists(preferencesDesignFile) ? preferencesDesignFile : '';
    if (designFound || pipelineState) {
      // 新流水线虽不写 scope.json/android_inspection.json，但 a2h-arch-generate
      // 在 Android 源工程 docs/android_to_harmony/ 下仍产出这批分析产物。
      // 复用其中的 summary（entry_points/system_integrations/...），避免架构页
      // 把"入口/系统集成"显示为 0——这些是源码分析事实，不因流水线模式而清零。
      const androidRoot = (Array.isArray(config.entries) && config.entries[0] && config.entries[0].android_project_dir)
        || (Array.isArray(config.androidPaths) ? config.androidPaths[0] : '');
      const androidArchDir = androidRoot ? path.join(androidRoot, 'docs', 'android_to_harmony') : '';
      const androidInspectionFile = androidArchDir ? path.join(androidArchDir, 'android_inspection.json') : '';
      const androidScopeFile = androidArchDir ? path.join(androidArchDir, 'scope.json') : '';
      const androidInspection = androidInspectionFile && exists(androidInspectionFile) ? readJson(androidInspectionFile) : null;
      const androidScope = androidScopeFile && exists(androidScopeFile) ? readJson(androidScopeFile) : null;
      const archSummary = (androidInspection && androidInspection.summary && typeof androidInspection.summary === 'object')
        ? androidInspection.summary
        : (androidScope && androidScope.summary && typeof androidScope.summary === 'object')
          ? androidScope.summary : {};
      const androidArchEvidence = [androidScopeFile, androidInspectionFile].filter(Boolean).filter(exists);
      const evidenceFiles = [
        designFound,
        databaseDesignFound,
        preferencesDesignFound,
        pipelineStateFile,
        ...specDesignFiles,
        ...androidArchEvidence,
      ].filter(Boolean).filter(exists);
      const stages = ARCHITECTURE_BOARDS.map((def) => {
        let status = 'not_started';
        if (def.id === 'project_design') status = designFound ? 'done' : 'not_started';
        else if (def.id === 'database_design') status = databaseDesignFound ? 'done' : 'not_started';
        else if (def.id === 'preferences_design') status = preferencesDesignFound ? 'done' : 'not_started';
        else if (def.id === 'analysis_artifacts') status = androidArchEvidence.length ? 'done' : 'skipped';
        const evidence = def.id === 'project_design'
          ? [designFound].filter(Boolean)
          : def.id === 'database_design' ? [databaseDesignFound].filter(Boolean)
          : def.id === 'preferences_design' ? [preferencesDesignFound].filter(Boolean)
          : def.id === 'analysis_artifacts' ? androidArchEvidence : [];
        return { ...def, status, evidence, caveat: def.id === 'analysis_artifacts' ? (androidArchEvidence.length ? '复用 Android 源工程 a2h-arch-generate 产物（scope.json / android_inspection.json）' : '新流水线不产生旧版 scope/codewiki 产物，此阶段按设计跳过') : '' };
      });
      const completed = stages.filter((s) => s.status === 'done' || s.status === 'skipped').length;
      const blocked = stages.some((s) => s.status === 'blocked');
      const overallStatus = blocked ? 'blocked' : (completed === stages.length ? 'done' : completed > 0 ? 'in_progress' : 'not_started');
      const formalDocuments = {
        projectDesign: designFound,
        databaseDesign: databaseDesignFound,
        preferencesDesign: preferencesDesignFound,
      };
      return {
        configured: true,
        source: 'new-pipeline',
        outputDir, artifactsDir,
        scope: androidScope || null, inspection: androidInspection || null,
        stages, completed, total: stages.length,
        overallStatus,
        summary: archSummary,
        selectedModules: [],
        conversionMode: pipelineState?.config?.engine ? String(pipelineState.config.engine) : '',
        packagingMode: '',
        formalDocuments,
        reports,
        evidenceFiles,
      };
    }
    return { configured: false, outputDir, artifactsDir, scope: null, inspection: null, stages: ARCHITECTURE_BOARDS, completed: 0, total: 0, overallStatus: 'not_started', summary: {}, selectedModules: [], conversionMode: '', packagingMode: '', formalDocuments: {}, reports };
  }
  const scopeExists = Boolean(scopeFile && exists(scopeFile));
  const inspectionExists = Boolean(inspectionFile && exists(inspectionFile));
  const inspectionPresent = Number(scopeExists) + Number(inspectionExists);
  const inspectionStatus = (scopeExists && !scope) || (inspectionExists && !inspection)
    ? 'blocked'
    : inspectionPresent === 2 ? 'done' : inspectionPresent ? 'in_progress' : 'not_started';
  const codewikiValidation = validationBucket(reports.codewiki, reportFiles.codewiki);
  const codewikiRawStatus = String(codewikiStatus?.status ?? '').toLowerCase();
  const semanticSource = String(reports.codewiki?.semantic_source ?? '').toLowerCase();
  const sourceArchStatus = String(sourceArchitectureStatus?.status ?? '').toLowerCase();
  const localSemanticActive = semanticSource === 'local_fallback'
    || (['failed', 'unavailable'].includes(codewikiRawStatus)
      && ['generated', 'updated', 'reused'].includes(sourceArchStatus)
      && sourceArchitectureStatus);
  let codewikiStageStatus = codewikiValidation;
  if (codewikiValidation === 'not_started' && ['generated', 'updated', 'reused'].includes(sourceArchStatus)) {
    codewikiStageStatus = localSemanticActive ? 'in_progress' : 'done';
  } else if (codewikiValidation === 'not_started' && ['failed', 'unavailable'].includes(codewikiRawStatus)) {
    codewikiStageStatus = scope?.codewiki_required === false ? (localSemanticActive ? 'in_progress' : 'skipped') : 'blocked';
  }
  const targetStatus = validationBucket(reports.architecture, reportFiles.architecture);
  const dataStatus = validationBucket(reports.data, reportFiles.data);
  const structureStatus = validationBucket(reports.structure, reportFiles.structure);
  const boardStatusMap = {
    project_design: targetStatus,
    database_design: dataStatus,
    preferences_design: dataStatus,
    analysis_artifacts: (inspectionStatus === 'done' && (codewikiStageStatus === 'done' || codewikiStageStatus === 'skipped') && structureStatus !== 'not_started')
      ? 'done'
      : (inspectionStatus === 'blocked' || codewikiStageStatus === 'blocked') ? 'blocked'
      : (inspectionStatus !== 'not_started' || codewikiStageStatus !== 'not_started') ? 'in_progress'
      : 'not_started',
  };
  // Map each board to its real evidence files on disk
  const codewikiDocsRoot = sourceArchitectureStatus?.docs_root
    ? (path.isAbsolute(sourceArchitectureStatus.docs_root) ? sourceArchitectureStatus.docs_root : path.resolve(sourceArchitectureDir, sourceArchitectureStatus.docs_root))
    : (sourceArchitectureDir ? path.join(sourceArchitectureDir, 'docs') : '');
  const codewikiDocs = codewikiDocsRoot
    ? listFiles(codewikiDocsRoot, (file) => file.toLowerCase().endsWith('.md'))
    : [];
  const boardEvidence = {
    project_design: [reportFiles.architecture, projectDesign].filter(Boolean).filter(exists),
    database_design: [reportFiles.data, databaseDesign].filter(Boolean).filter(exists),
    preferences_design: [reportFiles.data, preferencesDesign].filter(Boolean).filter(exists),
    analysis_artifacts: [
      scopeFile, inspectionFile, codewikiStatusFile, reportFiles.codewiki,
      sourceArchitectureStatusFile, ...codewikiDocs,
      artifactsDir ? path.join(artifactsDir, 'local_semantic_analysis.md') : '',
      reportFiles.structure,
    ].filter(Boolean).filter(exists),
  };
  const stages = ARCHITECTURE_BOARDS.map((def) => ({ ...def, status: boardStatusMap[def.id] || 'not_started', evidence: boardEvidence[def.id] || [], caveat: '' }));
  const completed = stages.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const blocked = stages.some((s) => s.status === 'blocked');
  const overallStatus = blocked ? 'blocked' : (completed === stages.length ? 'done' : completed > 0 ? 'in_progress' : 'not_started');
  const summary = inspection?.summary ?? scope?.summary ?? {};
  const selectedModules = scope?.selected_modules ?? [];
  const conversionMode = scope?.conversion_mode ?? '';
  const packagingMode = scope?.packaging_mode ?? '';
  const formalDocuments = { projectDesign, databaseDesign, preferencesDesign };
  return { configured: true, outputDir, artifactsDir, scope, inspection, stages, completed, total: stages.length, overallStatus, summary, selectedModules, conversionMode, packagingMode, formalDocuments, reports };
}

function renderArchitectureEvidence(evidence) {
  if (!evidence || !evidence.length) return '<div class="arch-evidence-empty">暂无验证证据文件</div>';
  return '<div class="arch-evidence">' + evidence.map((file) => '<div class="arch-evidence-file">' + escapeHtml(path.basename(file)) + '<small>' + escapeHtml(file) + '</small></div>').join('') + '</div>';
}

function renderArchitecture(architecture) {
  const arch = architecture || architectureModel();
  if (!arch.configured) {
    return '<section class="tab" id="architecture"><h2>架构生成</h2><div class="card empty">尚未配置架构产物目录。请在 dashboard.config.json 中设置 architecture_output_dir 和 architecture_artifacts_dir。</div></section>';
  }
  const summary = arch.summary || {};
  const statusText = arch.overallStatus === 'done' ? '全部可验证阶段均已有通过证据。' : arch.overallStatus === 'blocked' ? '存在阻塞报告，请展开对应阶段查看。' : '正在等待架构产物或验证报告继续落盘。';
  const statCards = [
    { label: '入口', value: Number(summary.entry_points || 0) },
    { label: '系统集成', value: Number(summary.system_integrations || 0) },
    { label: '数据库', value: Number(summary.databases || 0) },
    { label: '键值存储', value: Number(summary.preference_stores || 0) },
  ].map((item) => '<div class="arch-stat-card"><strong>' + item.value + '</strong><span>' + item.label + '</span></div>').join('');
  const archCard = '<article class="card arch-overview"><div class="arch-ring-col">' + ring(arch.completed, arch.total, arch.completed + '/' + arch.total) + '</div><div class="arch-info-col"><h3>架构证据门禁</h3><p>' + statusText + '</p><div class="arch-overview-tags">' + badge(arch.overallStatus) + (arch.conversionMode ? '<span>转换模式：' + escapeHtml(arch.conversionMode) + '</span>' : '') + (arch.packagingMode ? '<span>打包模式：' + escapeHtml(arch.packagingMode) + '</span>' : '') + '</div></div><div class="arch-stats-grid">' + statCards + '</div></article>';
  const stageCards = arch.stages.map((stage, index) => '<details class="card arch-stage-card ' + escapeHtml(stage.status) + '" ' + '' + '><summary><span class="arch-stage-index">' + (index + 1) + '</span><span><strong>' + escapeHtml(stage.title) + '</strong><small>' + escapeHtml(stage.purpose) + '</small></span>' + badge(stage.status) + '</summary><div class="arch-stage-body">' + renderArchitectureEvidence(stage.evidence) + '</div></details>').join('');

  const formalDocs = arch.formalDocuments || {};
  const docDefs = [
    { name: 'PROJECT_DESIGN.md', fallbackDesc: '目标项目结构 + 模块语义', fallbackDetail: '定义 HarmonyOS 目录树、模块职责、HAP/HAR/HSP 边界和依赖方向；它是后续 UI 与业务实现共同遵循的架构接口。', file: formalDocs.projectDesign },
    { name: 'database_design.md', fallbackDesc: '数据库设计', fallbackDetail: '记录恢复出的数据库、表、字段、主外键与约束；源项目没有数据库时仍生成规范的空状态文档。', file: formalDocs.databaseDesign },
    { name: 'preferences_design.md', fallbackDesc: '键值存储设计', fallbackDetail: '记录 Preferences、DataStore、MMKV 等存储的键、类型和真实默认值；没有键值存储时生成规范空状态文档。', file: formalDocs.preferencesDesign },
  ];
  const docCards = docDefs.map((item) => {
    const docExists = item.file && exists(item.file);
    let desc = item.fallbackDesc;
    let detail = item.fallbackDetail;
    if (docExists) {
      const text = readText(item.file) ?? '';
      const headings = [...text.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].trim());
      if (headings.length) desc = headings.join('、');
      const firstHeading = text.match(/^#\s+(.+)$/m);
      if (firstHeading) desc = firstHeading[1].trim();
      // detail: first meaningful line after headings, or first table row count
      const tables = text.match(/\|[^\n]+\|[^\n]*\n\|[-:|\s]+\|/g);
      const rowMatches = text.match(/^\|[^|\n]+\|/gm);
      const rowCount = rowMatches ? rowMatches.length - 1 : 0; // minus header separator
      if (item.name === 'PROJECT_DESIGN.md') {
        const moduleRows = text.match(/^\|[^|]+\|[^|]+\|/gm);
        const moduleCount = moduleRows ? moduleRows.length - 1 : 0;
        detail = 'HarmonyOS 目录树 + ' + moduleCount + ' 个模块语义行；' + (headings.length ? headings.join('、') : '');
      } else if (item.name === 'database_design.md') {
        const dbMatch = text.match(/\|\s*(.+?)\s*\|\s*(.+?)\s*\|/);
        detail = rowCount > 0 ? rowCount + ' 行数据库表定义' : '空状态文档（源项目没有数据库）';
      } else if (item.name === 'preferences_design.md') {
        const prefStores = [...text.matchAll(/^###\s+(.+)$/gm)].map((m) => m[1].trim());
        const keyRows = text.match(/^\|[^|]+\|[^|]+\|[^|]+\|/gm);
        const keyCount = keyRows ? keyRows.length - 1 : 0;
        detail = (prefStores.length ? prefStores.join('、') + '；' : '') + keyCount + ' 个键值定义';
      }
    }
    return '<article class="arch-doc-card"><div class="arch-doc-head"><strong>' + escapeHtml(item.name) + '</strong>' + badge(docExists ? 'done' : 'not_started', docExists ? '已生成' : '未生成') + '</div><p class="arch-doc-desc">' + escapeHtml(desc) + '</p><p class="arch-doc-detail">' + escapeHtml(detail) + '</p>' + (item.file ? '<div class="arch-doc-file">文件：' + escapeHtml(item.file) + '</div>' : '') + '</article>';
  }).join('');
  const formalBlock = '<h2 class="arch-subtitle">已生成的架构设计文档</h2><div class="arch-doc-grid">' + docCards + '</div>';

  const selectedModules = arch.selectedModules || [];
  const modulesText = selectedModules.length ? selectedModules.map((m) => escapeHtml(String(m))).join('、') : '未选择';
  let scopeBlock;
  if (arch.source === 'new-pipeline') {
    // 新流水线：架构设计产物（project_design/PROJECT_DESIGN/spec_design 等）+ 复用
    // Android 源工程 a2h-arch-generate 的分析产物（scope.json/android_inspection.json）。
    const newEvidenceDesc = '新流水线（spec-driven）的架构设计证据由 project_design.md、PROJECT_DESIGN.md、spec_pipeline_state.json（各 spec 的 A/B/B2/C 状态）与 spec_design/SPEC_DESIGN_N.md 构成；入口数、系统集成数等源码分析事实复用 Android 源工程 a2h-arch-generate 产出的 scope.json / android_inspection.json。';
    scopeBlock = '<h2 class="arch-subtitle">架构与设计产物</h2><article class="card arch-scope-card"><p>' + escapeHtml(newEvidenceDesc) + '</p><div class="arch-stage-body">' + renderArchitectureEvidence(arch.evidenceFiles || []) + '</div></article>';
  } else {
    const evidenceDesc = 'scope.json 固定本次分析范围；android_inspection.json 记录入口、系统能力、原生边界与存储事实；codewiki/ 或 source_architecture/ 保存源码语义恢复结果；校验报告与结构生成报告共同构成进入后续迁移的门禁依据。';
    scopeBlock = '<h2 class="arch-subtitle">同时保存的证据产物</h2><article class="card arch-scope-card"><p>' + escapeHtml(evidenceDesc) + '</p><div class="arch-scope-modules"><strong>已选择 Android 模块：</strong><span>' + modulesText + '</span></div></article>';
  }

  return '<section class="tab" id="architecture"><h2>架构生成</h2>' + archCard + '<h2 class="arch-subtitle">生成流程与实时状态</h2><div class="arch-stage-grid">' + stageCards + '</div>' + formalBlock + scopeBlock + '</section>';
}
function stage3Score(projects) {
  const rows = projects.flatMap((project) => project.logic);
  if (!rows.length) return { done: 0, total: 0, ratio: 0 };
  const total = rows.reduce((sum, row) => sum + (row.pipelineKind === 'utg-wave' ? 4 : row.stages.length), 0);
  const done = rows.reduce((sum, row) => {
    if (row.pipelineKind !== 'utg-wave') return sum + row.stages.filter((stage) => stage.status === 'done' || stage.status === 'skipped').length;
    return sum + (row.phases ?? []).reduce((phaseSum, phase) => {
      if (phase.status === 'done' || phase.status === 'skipped') return phaseSum + 1;
      if (phase.phase !== '2') return phaseSum;
      const waves = row.waves ?? [];
      if (!waves.length) return phaseSum;
      const waveProgress = waves.reduce((waveSum, wave) => waveSum + (wave.status === 'done' ? 1 : wave.total ? Math.min(1, wave.pass / wave.total) : 0), 0) / waves.length;
      return phaseSum + waveProgress;
    }, 0);
  }, 0);
  return { done, total, ratio: done / total };
}

function logicStageScore(projects) {
  const specs = projects.flatMap((project) => project.spec.specs);
  const logicRows = projects.flatMap((project) => project.logic);
  if (!specs.length) return { stages: [], ratio: 0, done: 0, total: 100 };
  const specTotal = specs.length;
  const stageDoneCount = (id) => specs.filter((spec) => {
    const stage = (spec.pipelineStages || []).find((item) => item.id === id);
    return stage && (stage.status === 'done' || stage.status === 'skipped');
  }).length;
  const a0Done = stageDoneCount('A0');
  const aDone = stageDoneCount('A');
  let wavePlanned = 0;
  let waveCompleted = 0;
  for (const row of logicRows) {
    const waves = row.waves ?? [];
    if (waves.length) {
      wavePlanned += waves.reduce((sum, wave) => sum + (wave.total || 0), 0);
      waveCompleted += waves.reduce((sum, wave) => sum + (wave.pass || 0), 0);
    }
  }
  const waveRatio = wavePlanned ? waveCompleted / wavePlanned : 0;
  const a0Ratio = specTotal ? a0Done / specTotal : 0;
  const aRatio = specTotal ? aDone / specTotal : 0;
  // A0 is a ui-spec-pipeline stage, absent from spec-design-pipeline runs.
  // Only count it toward the logic score when it actually has signal (a
  // done/skipped stage record or a testcase-output artifact); otherwise it
  // would drag the ratio down with a perpetual 0 and never let logic reach 100%.
  const a0HasSignal = a0Done > 0;
  const stages = [
    ...(a0HasSignal ? [{ id: 'A0', done: a0Done, total: specTotal, ratio: a0Ratio }] : []),
    { id: 'A', done: aDone, total: specTotal, ratio: aRatio },
    { id: 'B', done: stageDoneCount('B'), total: specTotal, ratio: specTotal ? stageDoneCount('B') / specTotal : 0 },
    { id: 'B2', done: stageDoneCount('B2'), total: specTotal, ratio: specTotal ? stageDoneCount('B2') / specTotal : 0 },
    { id: 'C', done: stageDoneCount('C'), total: specTotal, ratio: specTotal ? stageDoneCount('C') / specTotal : 0 },
  ];
  const ratio = stages.reduce((sum, stage) => sum + stage.ratio, 0) / stages.length;
  return { stages, ratio, done: Math.round(ratio * 100), total: 100 };
}
function overview(projects, architecture = null) {
  const archCompleted = architecture && architecture.configured ? architecture.completed : 0;
  const archTotal = architecture && architecture.configured ? architecture.total : 0;
  const archRatio = archTotal ? Math.min(1, archCompleted / archTotal) : 0;
  // 门禁链放宽：新流水线（source='new-pipeline'）不产生旧版 scope.json 架构产物，
  // 架构步骤视为"不适用"而非"未完成"，不锁死后置 UI/Spec/逻辑进度。
  // 已配置旧版架构产物（configured 且 source 非 new-pipeline）的项目走原逻辑。
  const archDone = (architecture && architecture.source === 'new-pipeline')
    ? true
    : (archTotal > 0 && archCompleted >= archTotal);

  const uiDoneCount = projects.reduce((sum, project) => sum + Number(project.ui.done || 0), 0);
  const uiTotalCount = projects.reduce((sum, project) => sum + Number(project.ui.total || 0), 0);
  const specDoneCount = projects.reduce((sum, project) => sum + Number(project.spec.done || 0), 0);
  const specTotalCount = projects.reduce((sum, project) => sum + Number(project.spec.total || 0), 0);
  const uiRatio = uiTotalCount ? Math.min(1, uiDoneCount / uiTotalCount) : 0;
  const specRatio = specTotalCount ? Math.min(1, specDoneCount / specTotalCount) : 0;
  const rawLogic = logicStageScore(projects);
  const uiUnlocked = archDone;
  const uiDone = uiTotalCount > 0 && uiDoneCount >= uiTotalCount;
  const specUnlocked = uiUnlocked && uiDone;
  const specDone = specTotalCount > 0 && specDoneCount >= specTotalCount;
  const logicUnlocked = specUnlocked && specDone;
  const effectiveUiRatio = uiUnlocked ? uiRatio : 0;
  const effectiveSpecRatio = specUnlocked ? specRatio : 0;
  const effectiveLogicRatio = logicUnlocked ? rawLogic.ratio : 0;
  const logic = {
    ...rawLogic,
    rawDone: rawLogic.done,
    rawRatio: rawLogic.ratio,
    done: logicUnlocked ? rawLogic.done : 0,
    ratio: effectiveLogicRatio,
    blocked: rawLogic.total > 0 && !logicUnlocked,
  };
  const percentage = Math.round(archRatio * 10 + effectiveUiRatio * 20 + effectiveSpecRatio * 10 + effectiveLogicRatio * 60);
  return {
    archDone,
    arch: { done: archCompleted, total: archTotal, ratio: archRatio, score: archRatio * 10, blocked: archTotal > 0 && !archDone },
    uiDone: uiUnlocked && uiDone,
    specDone: specUnlocked && specDone,
    ui: {
      done: uiUnlocked ? uiDoneCount : 0,
      rawDone: uiDoneCount,
      total: uiTotalCount,
      ratio: effectiveUiRatio,
      rawRatio: uiRatio,
      score: effectiveUiRatio * 20,
      blocked: uiTotalCount > 0 && !uiUnlocked,
    },
    spec: {
      done: specUnlocked ? specDoneCount : 0,
      rawDone: specDoneCount,
      total: specTotalCount,
      ratio: effectiveSpecRatio,
      rawRatio: specRatio,
      score: effectiveSpecRatio * 10,
      blocked: specTotalCount > 0 && !specUnlocked,
    },
    logic,
    percentage,
  };
}

function badge(status, text = statusLabel(status)) {
  return `<span class="badge ${escapeHtml(status)}">${escapeHtml(text)}</span>`;
}

function ring(done, total, label) {
  const ratio = total ? Math.max(0, Math.min(1, done / total)) : 0;
  return `<div class="ring ${total ? '' : 'zero'}" style="--p:${ratio * 360}deg"><span>${escapeHtml(label)}</span></div>`;
}

function sourceLine(label, file) {
  return `<div class="source"><strong>${escapeHtml(label)}：</strong>${file ? escapeHtml(file) : '未生成'}</div>`;
}

function stepStatus(done, total) {
  if (!total) return 'not_started';
  return done >= total ? 'done' : 'in_progress';
}

function renderTaskRows(projects) {
  const rows = projects.flatMap((project) => project.ui.tasks.map((task) => ({ project, task })));
  return rows.length ? rows.map(({ project, task }) => `<div class="row"><div><strong>${escapeHtml(taskFriendlyTitle(task))}</strong><small>${escapeHtml(project.name)} · ${escapeHtml(task.id)}${task.output ? ` · ${escapeHtml(task.output)}` : ''}</small></div>${task.captureOnly ? badge('done', '已缓存真机截图') : badge(task.status, task.status === 'done' ? '可展示' : statusLabel(task.status))}</div>`).join('') : '<div class="empty">尚未登记 UI 迁移任务</div>';
}

function renderSpecRows(projects) {
  const rows = projects.flatMap((project) => project.spec.specs.map((spec) => ({ project, spec })));
  return rows.length ? rows.map(({ project, spec }) => `<div class="row"><div><strong>${escapeHtml(spec.title)}</strong><small>${escapeHtml(project.name)} · ${spec.scenarios.filter((x) => x.complete).length}/${spec.scenarios.length} 个场景完整生成</small></div>${badge(spec.complete ? 'done' : (spec.liveStatus || 'in_progress'), spec.complete ? '已完整生成' : statusLabel(spec.liveStatus || 'in_progress'))}</div>`).join('') : '<div class="empty">尚未发现 Spec</div>';
}

function renderScenarioRows(projects) {
  const rows = projects.flatMap((project) => project.spec.specs.flatMap((spec) => spec.scenarios.map((scene) => ({ project, spec, scene }))));
  return rows.length ? rows.map(({ spec, scene }) => `<div class="row"><div><strong>${escapeHtml(scene.name)}（${escapeHtml(spec.title)}）</strong><small>${escapeHtml(scene.description || '场景概述尚未生成')}</small></div>${badge(scene.complete ? 'done' : 'in_progress', scene.complete ? '已完整生成' : '生成中')}</div>`).join('') : '<div class="empty">尚未生成场景</div>';
}

const LOGIC_STAGE_NAMES = {
  '3.1': '逻辑开发',
  '3.2': '编译构建',
  '3.3': '代码评审循环',
  '3.4': '自测循环',
};

function scenarioProgressFor(project, specId) {
  const spec = project.spec.specs.find((item) => item.id === specId);
  if (!spec) return { done: 0, total: 0 };
  return { done: spec.scenarios.filter((scene) => scene.complete).length, total: spec.scenarios.length };
}

function logicStageProgress(row) {
  const done = row.stages.filter((stage) => ['done', 'skipped'].includes(stage.status)).length;
  return { done, total: row.stages.length };
}

function renderStepLedgers(projects, kind, architecture = null) {
  if (kind === 'arch') {
    const arch = architecture || architectureModel();
    if (!arch.configured) return '<div class="step-ledger-row"><strong>架构产物目录</strong><span>未配置 architecture_output_dir / architecture_artifacts_dir</span></div>';
    return arch.stages.map((stage) => `<div class="step-ledger-row"><strong>${escapeHtml(stage.title)}</strong><span>${stage.status === 'done' ? '已通过验证' : stage.status === 'blocked' ? '阻塞' : stage.status === 'in_progress' ? '进行中' : stage.status === 'skipped' ? '已降级跳过' : '未开始'}</span></div>`).join('');
  }
  if (kind === 'ui') {
    return projects.map((project) => `<div class="step-ledger-row"><strong>${escapeHtml(project.name)}</strong><span>${project.ui.done}/${project.ui.total || 0} 个真实页面已修复 · ${project.ui.taskDone || 0}/${project.ui.taskTotal || 0} 条迁移任务完成</span></div>`).join('');
  }
  if (kind === 'spec') {
    return projects.flatMap((project) => project.spec.specs.map((spec) => {
      const done = spec.scenarios.filter((scene) => scene.complete).length;
      return `<div class="step-ledger-row"><strong>${escapeHtml(spec.title)}</strong><span>${done}/${spec.scenarios.length} 个场景完整生成</span></div>`;
    })).join('');
  }
  const stageLabels = { A0: '测试用例', A: '设计文档', B: '逻辑转换', B2: '语义文档', C: 'Spec 提交' };
  const allSpecs = projects.flatMap((project) => project.spec.specs);
  const specRoot = projects.length ? projects[0].root : '';
  // Fold A0 out of the logic ledger when it has neither stage signal nor a
  // testcase artifact (spec-design-pipeline runs have no A0 stage).
  const a0HasSignal = allSpecs.some((spec) => {
    const stage = (spec.pipelineStages || []).find((item) => item.id === 'A0');
    return stage && (stage.status === 'done' || stage.status === 'skipped');
  });
  const a0HasArtifact = allSpecs.some((spec, index) => exists(path.join(specRoot || '', '.hometrans', 'spec_' + (index + 1), 'testcase-output', 'test_case.md')));
  const stageIds = (a0HasSignal || a0HasArtifact) ? ['A0', 'A', 'B', 'B2', 'C'] : ['A', 'B', 'B2', 'C'];
  const stageRows = stageIds.map((id) => {
    const doneCount = allSpecs.filter((spec) => {
      const stage = (spec.pipelineStages || []).find((item) => item.id === id);
      return stage && (stage.status === 'done' || stage.status === 'skipped');
    }).length;
    const specTotal = allSpecs.length;
    return `<div class="step-ledger-row"><strong>Stage ${id} · ${stageLabels[id]}</strong><span>${doneCount}/${specTotal || 0} 个 Spec 完成</span></div>`;














  });
  return stageRows.join('');
}
function usageNumber(value) {
  return value == null ? '平台未提供' : Number(value).toLocaleString('en-US');
}

function renderConsumption(projects, usages) {
  const usageCards = usages.length ? usages.map((usage) => `<div class="usage-agent"><div class="usage-head"><h3>${escapeHtml(usage.label)}</h3>${badge(usage.available ? 'done' : 'not_started', usage.available ? '本机 Agent 记录' : '不可读取')}</div>${usage.available ? `<div class="metric-grid">
    <div class="metric"><span>普通输入 Token</span><strong>${usageNumber(usage.inputTokens)}</strong><small>未命中提示词缓存的输入</small></div>
    <div class="metric"><span>缓存写入 Token</span><strong>${usageNumber(usage.cacheCreationTokens)}</strong><small>该 Agent 未提供时不记为 0</small></div>
    <div class="metric"><span>缓存读取 Token</span><strong>${usageNumber(usage.cacheReadTokens)}</strong><small>复用缓存的上下文，不与普通输入合并</small></div>
    <div class="metric"><span>输出 Token</span><strong>${usageNumber(usage.outputTokens)}</strong><small>模型实际生成内容</small></div>
    <div class="metric"><span>推理 Token</span><strong>${usageNumber(usage.reasoningTokens)}</strong><small>平台单独记录的推理用量</small></div>
    <div class="metric"><span>Tool call</span><strong>${usageNumber(usage.toolCalls)}</strong><small>按唯一调用 ID 去重</small></div>
  </div>${usage.note ? `<p class="unavailable">${escapeHtml(usage.note)}</p>` : ''}` : `<p class="unavailable">${escapeHtml(usage.reason || usage.note)}</p>`}</div>`).join('') : '<div class="usage-agent"><div class="usage-head"><h3>Agent 用量</h3><span class="badge not_started">未读取</span></div><p class="unavailable">默认 auto 会自动发现 Claude Code、Codex、OpenCode 和 DevEco Code；可使用 --usage-source none 关闭。</p></div>';
  const durations = projects.map((p) => p.consumption.duration);
  const durationReady = durations.length && durations.every((d) => d.available);
  const durationSeconds = durationReady ? durations.reduce((sum, d) => sum + d.seconds, 0) : null;
  const queryCount = projects.reduce((sum, p) => sum + p.consumption.platform.queries, 0);
  const queryMs = projects.reduce((sum, p) => sum + p.consumption.platform.elapsedMs, 0);
  const queryFiles = projects.flatMap((p) => p.consumption.platform.files);
  return `<section class="card consumption"><h2>数据消耗统计</h2><p class="lead">严格按产物中明确记录的权威字段展示；文件缺失或字段未记录时直接说明原因，不用时间戳推算，也不拿相邻指标补值。</p>${usageCards}<div class="metric-grid bottom">
    <div class="metric"><span>权威流水线总耗时</span><strong>${durationReady ? formatDuration(durationSeconds) : '未记录'}</strong><small>${durationReady ? `${durations.flatMap((d) => d.files).length} 份 pipeline-manifest.md 的 TOTAL Duration 汇总` : escapeHtml(durations.find((d) => !d.available)?.reason || '没有权威耗时产物')}</small></div>
    <div class="metric"><span>可追踪平台查询</span><strong>${queryFiles.length ? `${queryCount} 次，累计 ${(queryMs / 1000).toFixed(1)} 秒` : '本次流水线未生成'}</strong><small>${queryFiles.length ? `来自 ${queryFiles.map((f) => path.basename(f)).join('、')}` : '当前工程根目录及各 Spec 目录均未生成 platform-context-trace.json'}</small></div>
  </div></section>`;
}

function renderOverview(projects, usages, architecture = null) {
  const arch = architecture || architectureModel();
  const total = overview(projects, arch);
  const archDone = arch.configured ? arch.completed : 0;
  const archTotal = arch.configured ? arch.total : 0;
  const uiDone = projects.reduce((sum, project) => sum + project.ui.done, 0);
  const uiTotal = projects.reduce((sum, project) => sum + project.ui.total, 0);
  const uiTaskDone = projects.reduce((sum, project) => sum + Number(project.ui.taskDone || 0), 0);
  const uiTaskTotal = projects.reduce((sum, project) => sum + Number(project.ui.taskTotal || 0), 0);
  const specDone = projects.reduce((sum, project) => sum + project.spec.done, 0);
  const specTotal = projects.reduce((sum, project) => sum + project.spec.total, 0);
  const sceneTotal = projects.reduce((sum, project) => sum + project.spec.specs.reduce((n, spec) => n + spec.scenarios.length, 0), 0);
  const inventoryFallback = projects.some((project) => project.ui.inferredFromInventory);
  const logicProgressCopy = 'A 设计文档 / B 逻辑转换 / B2 语义文档 / C 提交各按 Spec 完成数 / Spec 总数计分，四项各占 25%（产出测试用例时额外计入 Stage A0，按五项均分）。';
  const logicFlowCopy = '步骤四按 Stage A→B→B2→C 推进（spec_pipeline_state.json 权威记录这四个值；产出测试用例时前置可选 Stage A0）；Stage B 逻辑转换即 hmos-arkts-convert-pipeline，按 3.1 逻辑编码 → 3.2 编译构建 → 3.3 代码评审(Stage 3→3a→3b 评审循环) → 3.4 自测(Stage 4→4a→4b 自测循环) 推进，评审与自测各自多轮迭代直至收敛。';
  const logicPct = Math.round((total.logic.ratio || 0) * 100);
  return `<section class="tab active" id="overview">
    <div class="overall card"><div><h2>总体进度</h2><p>按全局阶段加权：架构生成占 10%，按已验证阶段数/阶段总数计分；UI界面迁移占 20%，按真实可展示页面的已修复数/页面总数计分；需求规格生成占 10%，按已完整生成 Spec 数/Spec 总数计分；逻辑代码转换占 60%，${escapeHtml(logicProgressCopy)}</p></div>${ring(total.percentage, 100, `${total.percentage}%`)}</div>
    <div class="section-heading"><h2>转换步骤</h2><p>步骤一 架构生成 → 步骤二 UI界面迁移 → 步骤三 需求规格生成 → 步骤四 逻辑代码转换；${escapeHtml(logicFlowCopy)}</p></div>
    <div class="step-grid">
      <article class="card">${ring(archDone, archTotal, `${archDone}/${archTotal || 0}`)}<h3>步骤一 · 架构生成</h3><p>源码架构恢复与 HarmonyOS 目标架构设计；按已通过验证的阶段数/阶段总数计分（范围探测、源码架构、目标设计、数据设计、门禁校验、目录结构）。</p><div class="step-ledger">${renderStepLedgers(projects, 'arch', arch)}</div><button class="outline" onclick="show('architecture')">展开看细节</button><div>${badge(stepStatus(archDone, archTotal))}</div></article>
      <article class="card">${ring(uiDone, uiTotal, `${uiDone}/${uiTotal || 0}`)}<h3>步骤二 · UI界面迁移</h3><p>${inventoryFallback ? 'UTG 未生成 batch_progress.json 时，以 ui_info/index.json 中有基础截图的 page_NNNN_* 作为总页面数；只有逐页台账或已配对的鸿蒙展示证据才增加完成数，滚动帧和交互状态不重复计页。' : '沿用 Python discover_pages_ets 口径：扫描 pages 下页面和 components 下真正整屏的组件，小型复用组件、滚动帧和交互状态不重复计页；按已修复页面数/真实页面总数计分。'}</p><div class="step-ledger">${renderStepLedgers(projects, 'ui')}</div><button class="outline" onclick="show('ui')">展开看细节</button><div>${total.ui.blocked ? badge('not_started', '等待步骤一完成') : badge(stepStatus(uiDone, uiTotal))}</div></article>
      <article class="card">${ring(total.spec.done, specTotal, `${total.spec.done}/${specTotal || 0}`)}<h3>步骤三 · 需求规格生成</h3><p>从需求生成完整 Spec 场景；以场景概述和场景逻辑步骤是否完整为准，并持续显示每个 Spec 的场景完成数。</p><div class="step-ledger">${renderStepLedgers(projects, 'spec')}</div><button class="outline" onclick="show('spec')">展开看细节</button><div>${total.spec.blocked ? badge('not_started', '等待步骤二完成') : badge(stepStatus(total.spec.done, specTotal))}</div></article>
      <article class="card">${ring(logicPct, 100, `${logicPct}%`)}<h3>步骤四 · 逻辑代码转换</h3><p>${escapeHtml(logicProgressCopy)}</p><div class="step-ledger">${renderStepLedgers(projects, 'logic')}</div><button class="outline" onclick="show('logic')">展开看细节</button><div>${total.logic.blocked ? badge('not_started', total.spec.blocked ? '等待步骤三完成' : '等待步骤二完成') : badge(stepStatus(logicPct, 100))}</div></article>
    </div>
    <div class="progress-grid"><article class="card compact"><h2>UI 迁移任务进度</h2><p class="lead">真实可展示页面修复进度 ${uiDone}/${uiTotal || 0}；${inventoryFallback ? `UTG 页面快照任务 ${uiTaskDone}/${uiTaskTotal || 0} 已有完成证据。` : `batch_progress.json 任务记录 ${uiTaskDone}/${uiTaskTotal || 0} 完成。`}</p><div class="scroll-list">${renderTaskRows(projects)}</div></article><article class="card compact"><h2>Spec 生成进度</h2><p class="lead">每一行一个 Spec，共 ${specTotal} 个。</p><div class="scroll-list">${renderSpecRows(projects)}</div></article><article class="card compact"><h2>场景生成进度</h2><p class="lead">每一行是 Spec 中一个场景，共 ${sceneTotal} 个。</p><div class="scroll-list">${renderScenarioRows(projects)}</div></article></div>
    ${renderConsumption(projects, usages)}
  </section>`;
}
function renderMarkerLegend(markers = [], counterpart = []) {
  if (!markers.length) return '<div class="capture-legend-empty">未检测到可交互元素</div>';
  const counterpartNumbers = new Set(counterpart.map((marker) => marker.number));
  return `<div class="capture-legend-list">${markers.map((marker) => `<div class="capture-legend-row" data-marker="${marker.number}" tabindex="0"><span class="capture-legend-no">${marker.number}</span><span class="capture-legend-label">${escapeHtml(marker.label)}</span><span class="capture-legend-state ${counterpartNumbers.has(marker.number) ? 'matched' : 'missing'}">${counterpartNumbers.has(marker.number) ? '对侧同号存在' : '对侧未找到同号'}</span></div>`).join('')}</div>`;
}

function renderCapture(pair, side, featureHtml = '') {
  const uri = side === 'source' ? pair.sourceUri : pair.hmosUri;
  const frameUris = side === 'source' ? pair.sourceUris : pair.hmosUris;
  const frameRegions = side === 'source' ? pair.sourceFrameClips : pair.hmosFrameClips;
  const frameOffsets = side === 'source' ? pair.sourceFrameOffsets : pair.hmosFrameOffsets;
  const markers = side === 'source' ? pair.sourceMarkers : pair.hmosMarkers;
  const counterpart = side === 'source' ? pair.hmosMarkers : pair.sourceMarkers;
  const sourcePlatform = (pair.sourcePlatform || 'Android').toUpperCase();
  const label = side === 'source' ? `迁移前 · ${sourcePlatform} 模拟器/真机` : '迁移后 · 鸿蒙真机';
  const subtitle = side === 'source' ? `${sourcePlatform} 模拟器/真机自动采集` : 'HarmonyOS 真机自动采集';
  const markerHtml = (markers || []).map((marker) => `<button class="capture-marker" type="button" title="${escapeHtml(marker.label)}" aria-label="${escapeHtml(marker.label)}" style="left:${marker.left.toFixed(3)}%;top:${marker.top.toFixed(3)}%;width:${marker.width.toFixed(3)}%;height:${marker.height.toFixed(3)}%" data-marker="${marker.number}"><span class="capture-marker-badge">${marker.number}</span></button>`).join('');
  const frames = Array.isArray(frameUris) && frameUris.length ? frameUris : (uri ? [uri] : []);
  const regions = Array.isArray(frameRegions) ? frameRegions : [];
  const offsets = Array.isArray(frameOffsets) ? frameOffsets : [];
  const frameHtml = frames.length > 1
    ? `<div class="phone-image-layer capture-stitch" data-capture-stitch data-frame-count="${frames.length}" data-scroll-regions="${escapeHtml(JSON.stringify(regions))}" data-scroll-offsets="${escapeHtml(JSON.stringify(offsets))}"><canvas aria-label="${escapeHtml(label)} · 去重长图"></canvas><div hidden>${frames.map((frame, index) => `<img src="${frame}" data-stitch-frame="${index}" alt="">`).join('')}</div>${markerHtml}</div>`
    : frames.map((frame) => `<div class="phone-image-layer" data-capture-frame="0"><img src="${frame}" alt="${escapeHtml(label)}">${markerHtml}</div>`).join('');
  const emptyHint = side === 'source'
    ? `请启动或连接 ${sourcePlatform} 模拟器/真机后重新运行看板命令`
    : '未读取到该任务对应的鸿蒙真机截图；请连接 HarmonyOS 真机后重新运行看板命令';
  return `<article class="capture phone-card"><div class="compare-tag ${side === 'source' ? '' : 'compare-tag-after'}">${escapeHtml(label)}</div><div class="phone-card-head"><h3>${side === 'source' ? `${sourcePlatform} 模拟器/真机截图` : '鸿蒙真机截图'}</h3><p>${escapeHtml(subtitle)}${frames.length > 1 ? ` · ${frames.length} 帧滚动截图` : ''}</p></div><div class="phone-body-row"><div class="phone-shell"><span class="phone-notch" aria-hidden="true"></span><div class="phone-screen">${frameHtml || `<div class="capture-empty"><strong>需要连接设备才能显示</strong><span>${escapeHtml(emptyHint)}</span></div>`}</div></div><aside class="capture-legend"><h4>交互点 · ${(markers || []).length}</h4><p>编号按各侧采集顺序对照，仅表示同号是否存在。</p>${renderMarkerLegend(markers || [], counterpart || [])}${featureHtml}</aside></div></article>`;
}

function renderUiCapabilities(project, task) {
  const related = project.logic
    .filter((logic) => task.specIds.includes(logic.id))
    .flatMap((logic) => logic.coverage.map((row) => ({ ...row, specTitle: logic.title })));
  const unique = [];
  const seen = new Set();
  for (const row of related) {
    const key = `${row.specTitle}::${row.feature}`;
    if (!row.feature || seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  if (!unique.length) return '<div class="page-features"><div class="page-features-empty">关联功能点：未在关联 Spec 的 coverage-ledger.md 中找到功能记录。</div></div>';
  return `<div class="page-features"><span class="page-features-label">关联功能点及迁移状态（按关联 Spec 台账汇总，共 ${unique.length} 个）：</span>${unique.map((row) => { const status = statusBucket(row.status); return `<div class="page-feature-chip ${status}"><span class="dot ${status}"></span><span><b>${escapeHtml(row.feature)}</b><small>${escapeHtml(row.specTitle)} · ${statusLabel(status)}</small></span></div>`; }).join('')}</div>`;
}

function renderUiTaskSummary(project, task, capture) {
  const sourceCount = capture.sourceMarkers?.length ?? 0;
  const hmosCount = capture.hmosMarkers?.length ?? 0;
  const delta = hmosCount - sourceCount;
  const countStatus = sourceCount === hmosCount ? 'done' : 'in_progress';
  const specs = task.specIds.map((id) => project.spec.specs.find((spec) => spec.id === id)).filter(Boolean);
  return `<div class="ui-page-summary">
    <div class="ui-summary-block"><span class="ui-summary-label">${task.captureOnly ? '真机截图状态' : '页面迁移结论'}</span><strong>${task.captureOnly ? '鸿蒙真机截图已缓存' : (task.status === 'done' ? '页面任务已完成' : statusLabel(task.status))}</strong><small>迁移前 ${sourceCount} 个交互点，迁移后 ${hmosCount} 个${delta ? `，数量相差 ${Math.abs(delta)} 个` : '，数量一致'}</small>${task.captureOnly ? badge('done', '真实采集缓存') : badge(countStatus, sourceCount === hmosCount ? '交互数一致' : '建议核对')}</div>
    <div class="ui-summary-block"><span class="ui-summary-label">关联 Spec</span>${specs.length ? `<div class="ui-spec-chips">${specs.map((spec) => `<span class="ui-spec-chip"><b>${escapeHtml(spec.title)}</b><small>${spec.scenarios.filter((scene) => scene.complete).length}/${spec.scenarios.length} 个场景</small></span>`).join('')}</div>` : '<small>未从 plan.md / 任务字段匹配到关联 Spec</small>'}</div>
    <div class="ui-summary-block"><span class="ui-summary-label">${task.captureOnly ? '截图证据' : '迁移证据'}</span><strong>${escapeHtml(task.id)}</strong><small>${task.output ? escapeHtml(task.output) : (task.captureOnly ? '未记录截图文件' : '未记录目标代码文件')}</small></div>
  </div>`;
}

function renderUiSpecOptions(project) {
  const options = [`<option value="">全部 Spec（${project.ui.tasks.length} 个任务）</option>`];
  for (const spec of project.spec.specs) {
    const count = project.ui.tasks.filter((task) => task.specIds.includes(spec.id)).length;
    options.push(`<option value="${escapeHtml(spec.id)}">${escapeHtml(spec.title)}（${count} 个任务）</option>`);
  }
  const unassigned = project.ui.tasks.filter((task) => task.specIds.length === 0).length;
  if (unassigned) options.push(`<option value="__unassigned__">未关联 Spec（${unassigned} 个任务）</option>`);
  return options.join('');
}

function renderLiveCaptureState(project) {
  const state = project.captureState;
  if (!state) return '';
  const row = (platform, label) => {
    const item = state[platform] || {};
    const bucket = item.status === 'ready' ? 'done' : item.status === 'capturing' || item.status === 'checking' ? 'in_progress' : item.status === 'error' ? 'blocked' : 'not_started';
    const mode = item.status === 'ready' ? '当前设备主动采集' : item.status === 'capturing' ? '正在主动采集' : '本地缓存回退';
    return `<span class="device-capture-state ${bucket}"><span class="dot ${bucket}"></span><b>${escapeHtml(label)}</b><small>${escapeHtml(mode)} · ${escapeHtml(item.detail || '')}</small></span>`;
  };
  return `<div class="device-capture-bar">${row('android', 'Android 截图')}${row('hmos', '鸿蒙截图')}</div>`;
}

function captureForTask(project, task, index) {
  const taskId = String(task.id || '').toLowerCase();
  const sequence = Number(taskId.match(/page_(\d+)/i)?.[1]);
  // Pairing is config-driven, not keyword-heuristic. Two independent maps in
  // my-weatherapp.config.json tell each task which capture seq to use on each
  // side, because the Android slug captures and the HarmonyOS page_N captures
  // use different seq spaces (Android slug seq comes from SEMANTIC_ORDER in
  // findCaptures; HarmonyOS seq comes from the page_N number in its folder
  // name), so a single seq cannot select both sides correctly.
  //   ui_capture_map       : task.id -> Android source seq
  //   ui_hmos_content_map   : task.id -> [HarmonyOS seq, ...] (first match wins)
  // Falls back to taskId match, then task index seq, when no map entry exists.
  const mappedSourceSeq = Number(project.uiCaptureMap?.[task.id] ?? project.uiCaptureMap?.[taskId]);
  const mappedHmosSeqs = Array.isArray(project.uiHmosContentMap?.[task.id])
    ? project.uiHmosContentMap[task.id]
    : project.uiHmosContentMap?.[taskId];
  const taskCapture = (Number.isFinite(mappedSourceSeq)
      && project.captures.find((row) => row.seq === mappedSourceSeq))
    ?? project.captures.find((row) => String(row.taskId || '').toLowerCase() === taskId)
    ?? project.captures.find((row) => Number.isFinite(sequence) && row.seq === sequence);
  const binding = Object.values(project.uiPageBindings || {}).find((row) => String(row?.task_id || '').toLowerCase() === taskId) || {};
  // HarmonyOS side: pick the first row whose seq is in the task's mapped
  // hmos seq list AND carries an hmos screenshot. If the list is absent or
  // nothing matches, stay on the same row as the Android side (taskCapture),
  // which is correct only when both sides share a seq space — i.e. never rely
  // on this fallback for apps whose Android slug seq differs from HarmonyOS.
  let hmosCapture = taskCapture;
  if (Array.isArray(mappedHmosSeqs) && mappedHmosSeqs.length) {
    hmosCapture = mappedHmosSeqs
      .map((seq) => project.captures.find((row) => row.seq === Number(seq) && row.hmos))
      .find(Boolean) || taskCapture;
  }
  // Never attach a capture merely because it occupies the same array slot.
  // Task ids and explicit ui_capture_map / ui_hmos_content_map entries are the
  // only valid evidence that two screenshots describe the same UI state.
  if (!taskCapture) return {};
  const hmosFile = hmosCapture.hmos;
  return binding.capture_scroll === false
    ? { ...taskCapture, hmos: hmosFile, hmosUri: hmosCapture.hmosUri, hmosRoot: hmosCapture.hmosRoot, hmosMarkers: hmosCapture.hmosMarkers, hmosUris: hmosCapture.hmosUri ? [hmosCapture.hmosUri] : [], hmosFrameClips: [], hmosFrameOffsets: [], sourceUris: taskCapture.sourceUri ? [taskCapture.sourceUri] : [] }
    : { ...taskCapture, hmos: hmosFile, hmosUri: hmosCapture.hmosUri, hmosRoot: hmosCapture.hmosRoot, hmosMarkers: hmosCapture.hmosMarkers, hmosUris: hmosCapture.hmosUris, hmosFrameClips: hmosCapture.hmosFrameClips, hmosFrameOffsets: hmosCapture.hmosFrameOffsets };
}

function renderUi(projects) {
  for (const project of projects) {
    const originalCaptures = project.captures;
    project.captures = project.ui.tasks.map((task, index) => captureForTask({ ...project, captures: originalCaptures }, task, index));
  }
  const inventoryFallback = projects.some((project) => project.ui.inferredFromInventory);
  return `<section class="tab" id="ui"><h2>UI界面迁移</h2><p class="lead">按 Python 版页面堆叠视角展示：${inventoryFallback ? 'UTG 无逐页台账时，总数来自 ui_info 的基础页面截图，完成状态只接受逐页台账或已配对鸿蒙展示证据；' : '任务状态来自 batch_progress.json，'}双端截图与交互点来自真实采集缓存；缺少截图或关联证据时明确标注，不虚构页面。</p>
    ${projects.map((project, projectIndex) => `<article class="card ui-project" data-ui-project="${projectIndex}"><div class="ui-toolbar"><div class="ui-toolbar-main"><select class="ui-task-select" data-ui-spec-select aria-label="按 Spec 筛选 UI 迁移任务">${renderUiSpecOptions(project)}</select><div class="ui-title-jump"><input type="search" data-ui-title-search placeholder="搜页面标题跳转，如 Main Page" aria-label="按页面标题跳转"><button class="outline" type="button" data-ui-title-jump>跳转</button></div><label class="ui-pending-filter"><input type="checkbox" data-ui-pending-only> 只看未完成任务</label></div><div class="pager"><button class="outline" type="button" data-ui-prev aria-label="上一页">← 上一页</button><span class="page-counter" data-ui-count>1 / ${Math.max(1, project.ui.tasks.length)}</span><button class="outline" type="button" data-ui-next aria-label="下一页">下一页 →</button></div></div><div class="ui-switch-hint">键盘 ← 上一页 · → 下一页；单击卡片看下一页，右键返回上一页。标题搜索忽略大小写与空格。</div>${renderLiveCaptureState(project)}<div class="ui-project-meta"><div><h2>${escapeHtml(project.name)} · ${project.ui.captureOnly ? `${project.ui.tasks.length} 张鸿蒙真机截图` : `${project.ui.done}/${project.ui.total} 个真实页面已修复`}</h2>${project.ui.captureOnly ? sourceLine('截图缓存目录', project.ui.captureSource) : `${sourceLine('页面统计口径', project.ui.displayPageSource)}${sourceLine('迁移任务来源', project.ui.file)}`}</div></div>
      ${project.ui.tasks.length ? `<div class="ui-stack" data-ui-stack>${project.ui.tasks.map((task, index) => { const capture = project.captures[index] || {}; const title = taskFriendlyTitle(task); return `<section class="ui-slide" data-ui-slide="${index}" data-ui-specs="${escapeHtml(task.specIds.join(' '))}" data-ui-status="${escapeHtml(task.status)}" data-ui-title="${escapeHtml(title.toLowerCase().replace(/\s+/g, ''))}" ${index ? 'hidden' : ''}><div class="page-title"><div><h2>${escapeHtml(title)}</h2><small data-ui-position>${task.captureOnly ? '真机截图' : 'UI 迁移任务'} ${index + 1} / ${project.ui.tasks.length}</small></div>${task.captureOnly ? badge('done', '已缓存真机截图') : badge(task.status, task.status === 'done' ? '可展示' : statusLabel(task.status))}</div><div class="checkpoint-note"><p>${escapeHtml(task.summary || 'batch_progress.json 尚未写入任务摘要')}</p></div>${renderUiTaskSummary(project, task, capture)}<div class="capture-grid">${renderCapture(capture, 'source')}<div class="arrow" aria-hidden="true">→</div>${renderCapture(capture, 'hmos', renderUiCapabilities(project, task))}</div></section>`; }).join('')}<div class="ui-filter-empty" data-ui-filter-empty hidden>当前筛选条件下没有 UI 迁移任务，请调整 Spec 或取消“只看未完成”。</div></div>` : '<div class="empty">尚未生成 batch_progress.json 或其中没有 UI 迁移任务，也未读取到 Python 看板缓存的鸿蒙真机截图。</div>'}
    </article>`).join('')}
  </section>`;
}

function logicStatusFor(project, specId) {
  return project.logic.find((row) => row.id === specId);
}

function scenarioCoverageRow(logic, scene, sceneIndex) {
  const rows = logic?.coverage ?? [];
  return rows.find((row) => row.scene === scene.name)
    ?? rows.find((row) => row.feature && scene.description && (row.feature.includes(scene.description) || scene.description.includes(row.feature)))
    ?? rows[sceneIndex] ?? null;
}

function renderScenarioLogicEvidenceLegacy(logic, scene, sceneIndex) {
  if (!logic) return '<div class="stage-empty">尚未发现该 Spec 的步骤三产物。</div>';
  return `<p class="scenario-note">以下状态与证据来自该 Spec 的步骤三转换产物；场景共享 Spec 级编译、评审和自测结果。</p>
    <div class="stage-strip">${logic.stages.map((stage) => `<div><span>${stage.stage} · ${escapeHtml(LOGIC_STAGE_NAMES[stage.stage])}</span>${badge(stage.status)}</div>`).join('')}</div>
    <div class="scenario-evidence">${logic.stages.filter((stage) => stage.status !== 'not_started').map((stage) => { const row = scenarioCoverageRow(logic, scene, sceneIndex); return stage.stage === '3.1' ? `<details class="stage-report" data-open-key="scenario:${escapeHtml(logic.id)}:${sceneIndex}:3.1"><summary><strong>3.1 · 逻辑开发证据</strong>${badge(stage.status)}</summary><div class="scenario-check"><p><strong>期望结果：</strong>${escapeHtml(scene.expected || scene.description || '未记录')}</p><p><strong>3.1 编码核对：</strong>${escapeHtml(row ? [row.status || statusLabel(stage.status), row.target ? `ArkTS 目标证据：${row.target}` : ''].filter(Boolean).join('；') : '未记录：coverage-ledger.md 中没有当前场景对应行。')}</p></div></details>` : `<details class="stage-report" data-open-key="scenario:${escapeHtml(logic.id)}:${sceneIndex}:${stage.stage}"><summary><strong>${stage.stage} · ${escapeHtml(LOGIC_STAGE_NAMES[stage.stage])}证据（Spec 级共享）</strong>${badge(stage.status)}</summary>${renderEvidence(stage)}</details>`; }).join('')}</div>`;
}

function renderScenario31Evidence(logic, scene, sceneIndex, stage) {
  const row = scenarioCoverageRow(logic, scene, sceneIndex);
  const specification = scene.description || scene.expected || '';
  const check = row
    ? [row.status || statusLabel(stage.status), row.target].filter(Boolean).join('：')
    : 'coverage-ledger.md 中没有当前场景对应记录';
  const traceRows = [
    ['场景规格（Spec）', specification],
    ['触发入口', row?.source],
    ['目标符号 / 调用链', row?.target],
  ].filter((item) => item[1]);
  return `<div class="scenario-build-record scenario-stage31">
    <div class="scenario-build-head"><span class="scenario-stage-dot ${escapeHtml(stage.status)}"></span><span class="scenario-stage-heading"><strong>3.1 场景编码记录</strong><span class="scenario-stage3-caption">${escapeHtml(scene.description || scene.name || '')}</span></span><span class="scenario-stage-status ${escapeHtml(stage.status)}">${escapeHtml(statusLabel(stage.status))}</span></div>
    <div class="scenario-summary-lines"><p><strong>期望结果：</strong>${escapeHtml(scene.expected || scene.description || '未记录')}</p><p><strong>3.1 编码核对：</strong>${escapeHtml(check)}</p></div>
    ${traceRows.length ? `<div class="scenario-inline-spec">${traceRows.map(([label, value]) => `<div class="scenario-inline-row"><strong>${escapeHtml(label)}：</strong>${escapeHtml(value)}</div>`).join('')}</div>` : ''}
  </div>`;
}

function renderScenarioStageRecord(stage, title, note, body) {
  return `<div class="scenario-build-record"><div class="scenario-build-head"><span class="scenario-stage-dot ${escapeHtml(stage.status)}"></span><strong>${escapeHtml(title)}</strong><span class="scenario-stage-status ${escapeHtml(stage.status)}">${escapeHtml(statusLabel(stage.status))}</span></div>${note ? `<div class="scenario-substage-note">${escapeHtml(note)}</div>` : ''}${body}</div>`;
}

function scenarioInlineRows(rows) {
  return rows.filter((row) => row[1]).map(([label, value]) => `<div class="scenario-inline-row"><strong>${escapeHtml(label)}：</strong>${escapeHtml(value)}</div>`).join('');
}

function renderScenario32Evidence(logic, stage) {
  const evidence = parseBuildEvidence(logic);
  if (!evidence) return renderScenarioStageRecord(stage, '3.2 Spec 编译构建记录', '', `<div class="scenario-stage3-empty">${stage.status === 'not_started' ? '尚未开始，未发现步骤三的编译构建报告。' : '状态已更新，但当前未发现可读取的编译构建报告。'}</div>`);
  const rows = scenarioInlineRows([
    ['构建时间', evidence.buildTime], ['构建结束时间', evidence.endTime], ['构建模式', evidence.mode],
    ['构建命令', evidence.command], ['总耗时', evidence.duration], ['Hvigor 耗时', evidence.hvigorDuration],
    ['ArkTS 编译', evidence.compile], ['HAP 打包', evidence.package], ['HAP 签名', evidence.sign],
    ['编译错误', evidence.errors], ['本轮修复错误数', evidence.errorsFixed], ['编译警告', evidence.warnings], ['SHA-256', evidence.sha256],
  ]);
  const artifacts = evidence.artifacts.map((item) => `<div class="scenario-build-artifact">${escapeHtml(item)}</div>`).join('');
  const body = `<div class="scenario-inline-detail">${rows}${artifacts ? `<div class="scenario-inline-evidence-title">构建产物</div>${artifacts}` : ''}${evidence.reportPath ? `<div class="scenario-inline-row scenario-evidence-file"><strong>构建报告：</strong>${escapeHtml(evidence.reportPath)}</div>` : ''}</div>`;
  return renderScenarioStageRecord(stage, '3.2 Spec 编译构建记录', '该构建结果由本 Spec 下所有场景共享，不表示每个场景被单独构建。', body);
}

function reviewVerdictStatus(value, fallback = 'not_started') {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (!normalized) return fallback;
  if (/SKIP|跳过/.test(normalized)) return 'skipped';
  if (/PARTIAL|UNABLE TO VERIFY|PASS WITH ISSUES|未验证|部分/.test(normalized)) return 'in_progress';
  if (/(^|\W)FAIL(?:ED)?($|\W)|失败|阻塞/.test(normalized)) return 'blocked';
  if (/(^|\W)PASS(?:ED)?($|\W)|通过|已完成/.test(normalized)) return 'done';
  return fallback;
}

function reviewVerdictPresentation(value, stageStatus = 'not_started') {
  const raw = String(value ?? '').trim();
  const normalized = raw.toUpperCase();
  if (/UNABLE TO VERIFY/.test(normalized)) {
    return {
      raw,
      status: stageStatus === 'done' ? 'done' : 'in_progress',
      label: stageStatus === 'done' ? '静态评审完成 · 待 3.4 真机验证' : '待 3.4 真机验证',
    };
  }
  return { raw, status: reviewVerdictStatus(raw, stageStatus), label: raw || '未记录结论' };
}

function reviewDetailLabel(value) {
  const label = String(value ?? '').trim();
  const translated = {
    Description: '场景说明',
    Result: '详细结论',
    Verdict: '详细结论',
    'Fix Status': '修复状态',
    'Spec expectation': 'Spec 期望',
    'Implementation evidence': '实现证据',
    Evidence: '实现证据',
    'Why this is not marked PASS': '未判定通过原因',
    'Review conclusion': '评审结论',
    Gaps: '关键差距 / 未验证项',
    'Fixes Applied': '已执行修复',
  };
  return translated[label] || label || '评审说明';
}

function renderReviewScenario(round, scenario, index, stage) {
  const verdict = scenario.result
    || scenario.detail?.fields.find((field) => /^(Result|Verdict|结论|结果)$/i.test(field.label))?.value
    || '未记录结论';
  const presentation = reviewVerdictPresentation(verdict, stage.status);
  const status = presentation.status;
  const summary = scenario.conclusion || scenario.gap || scenario.detail?.fields.find((field) => /^Description$/i.test(field.label))?.value || '';
  const topRows = scenarioInlineRows([
    ['原始报告判定', presentation.label !== verdict ? verdict : ''],
    ['评审结论', scenario.conclusion],
    ['关键差距', scenario.gap],
    ['修复状态', scenario.fixStatus],
  ]);
  const detailFields = (scenario.detail?.fields ?? [])
    .filter((field) => !/^(Result|Verdict|结论|结果)$/i.test(field.label))
    .map((field) => `<div class="logic-review-field"><strong>${escapeHtml(reviewDetailLabel(field.label))}</strong><span>${escapeHtml(field.value)}</span></div>`)
    .join('');
  const detailBlocks = (scenario.detail?.blocks ?? []).map((block) => `<section class="logic-review-detail-section"><h5>${escapeHtml(reviewDetailLabel(block.title))}</h5><ul>${block.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul></section>`).join('');
  const detailBody = topRows || detailFields || detailBlocks
    ? `<div class="logic-review-scenario-body">${topRows ? `<div class="logic-review-summary-rows">${topRows}</div>` : ''}${detailFields ? `<div class="logic-review-fields">${detailFields}</div>` : ''}${detailBlocks ? `<div class="logic-review-detail-grid">${detailBlocks}</div>` : ''}</div>`
    : '<div class="logic-review-scenario-empty">评审汇总包含该场景，但报告没有提供更细的证据段落。</div>';
  return `<details class="logic-review-scenario" data-review-scenario="${escapeHtml(scenario.number || index + 1)}" data-review-status="${escapeHtml(status)}" >
    <summary><span class="logic-review-scenario-index">${escapeHtml(scenario.number || index + 1)}</span><span class="logic-review-scenario-copy"><strong>${escapeHtml(scenario.name || `场景 ${index + 1}`)}</strong>${summary ? `<small>${escapeHtml(summary)}</small>` : ''}</span>${badge(status, presentation.label)}<i class="logic-review-scenario-chevron" aria-hidden="true">⌄</i></summary>
    ${detailBody}
  </details>`;
}

function renderReviewRound(round, stage) {
  const metrics = [
    ['评审场景', round.reviewed, 'reviewed'],
    ['PASS', round.pass, 'done'],
    ['PARTIAL', round.partial, 'in_progress'],
    ['FAIL', round.fail, 'blocked'],
    ['待 3.4 真机验证', round.unable, 'runtime'],
    ['确认缺陷', round.confirmed, 'blocked'],
  ].filter((item) => item[1] !== '' && item[1] != null);
  const metricHtml = metrics.map(([label, value, status]) => `<div class="logic-review-metric ${escapeHtml(status)}"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('');
  const scenarioHtml = (round.scenarios ?? []).map((scenario, index) => renderReviewScenario(round, scenario, index, stage)).join('');
  return `<section class="logic-review-round" data-review-round="${escapeHtml(round.round || '?')}">
    <div class="logic-review-round-head"><div><strong>第 ${escapeHtml(round.round || '?')} 轮逐场景评审</strong><span>报告原始判定：${escapeHtml(round.verdict || '未记录')}</span></div>${round.reportPath ? `<small>${escapeHtml(round.reportPath)}</small>` : ''}</div>
    ${metricHtml ? `<div class="logic-review-metrics">${metricHtml}</div>` : ''}
    ${scenarioHtml ? `<div class="logic-review-scenarios"><div class="logic-review-scenarios-title"><strong>逐场景评审明细</strong><span>展开场景查看评审依据、未验证项和修复状态</span></div>${scenarioHtml}</div>` : `<div class="scenario-inline-row"><strong>本轮记录：</strong>${escapeHtml(round.verdict || '未记录结论')}${round.reportPath ? `；${escapeHtml(round.reportPath)}` : ''}</div>`}
  </section>`;
}

function renderScenario33Evidence(logic, stage) {
  const evidence = parseReviewEvidence(logic);
  if (!evidence) return renderScenarioStageRecord(stage, '3.3 Spec 代码评审记录', '', `<div class="scenario-stage3-empty">${stage.status === 'not_started' ? '尚未开始，未发现步骤三的代码评审报告。' : '状态已更新，但当前未发现可读取的代码评审报告。'}</div>`);
  const lastRound = evidence.rounds.at(-1);
  const reviewCounts = [
    lastRound?.pass ? `${lastRound.pass} PASS` : '',
    lastRound?.partial ? `${lastRound.partial} PARTIAL` : '',
    lastRound?.fail ? `${lastRound.fail} FAIL` : '',
    lastRound?.unable ? `${lastRound.unable} 待 3.4 真机验证（原始 UNABLE TO VERIFY）` : '',
  ].filter(Boolean).join('，');
  const loopState = stage.status === 'done'
    ? `已结束（共记录 ${evidence.rounds.length || evidence.finalRound || 0} 轮）`
    : stage.status === 'skipped' ? '已跳过' : statusLabel(stage.status);
  const rows = scenarioInlineRows([
    ['3.3 循环状态', loopState], ['最终记录轮次', evidence.finalRound], ['报告原始判定', evidence.verdict],
    ['场景判定汇总', reviewCounts || evidence.scenarioResult],
    ['确认问题', evidence.confirmed], ['成功修复', evidence.fixed], ['修复失败', evidence.failed], ['停止原因', evidence.stopReason],
  ]);
  const rounds = evidence.rounds.map((round) => renderReviewRound(round, stage)).join('');
  const findings = evidence.findings.map((item) => `<div class="scenario-build-artifact">${escapeHtml(item)}</div>`).join('');
  const paths = [evidence.reportPath, evidence.fixReportPath].filter(Boolean).map((item) => `<div class="scenario-build-artifact">${escapeHtml(item)}</div>`).join('');
  const body = `<div class="scenario-inline-detail logic-review-overview">${rows}${findings ? `<div class="scenario-inline-evidence-title">已确认并处理的问题</div>${findings}` : ''}${paths ? `<div class="scenario-inline-evidence-title">评审证据文件</div>${paths}` : ''}</div>${rounds}`;
  return renderScenarioStageRecord(stage, '3.3 Spec 代码评审记录', '阶段是否完成读取 pipeline-manifest.md；原始评审判定读取评审报告。UNABLE TO VERIFY 表示静态评审已完成、运行期结果留给 3.4 真机验证，不表示 3.3 未完成。', body);
}

function renderScenario34Evidence(logic, stage) {
  const evidence = parseSelfTestEvidence(logic);
  if (!evidence) return renderScenarioStageRecord(stage, '3.4 Spec 自测记录', '', `<div class="scenario-stage3-empty">${stage.status === 'not_started' ? '尚未开始，未发现步骤三的自测报告或阻塞记录。' : '状态已更新，但当前未发现可读取的自测报告或阻塞记录。'}</div>`);
  const rows = scenarioInlineRows([
    ['记录类型', evidence.kind === 'report' ? '自测报告' : '自测阻塞记录'], ['检查时间', evidence.checkedAt],
    ['HAP', evidence.hap], ['HAP 状态', evidence.hapStatus], ['HarmonyOS 设备', evidence.device],
    ['TEST_API_KEY', evidence.apiKey], ['通过数量', evidence.passed], ['失败数量', evidence.failed],
    ['停止原因', evidence.stopReason], ['阻塞原因', evidence.reason], ['证据文件', evidence.reportPath],
  ]);
  const body = `<div class="scenario-inline-detail">${rows}</div>`;
  return renderScenarioStageRecord(stage, '3.4 Spec 自测记录', '该自测状态由本 Spec 下所有场景共享；没有真实执行 AutoTest 时不会用构建成功冒充自测通过。', body);
}

function renderScenarioLogicEvidence(logic, scene, sceneIndex) {
  if (!logic) return '<div class="stage-empty">尚未发现该 Spec 的步骤三产物。</div>';
  const stages = ['3.1', '3.2', '3.3', '3.4'].map((stageId) => logic.stages.find((stage) => stage.stage === stageId) || { stage: stageId, status: 'not_started', files: [] });
  return `<p class="scenario-note">3.1 只展示当前场景的编码记录；3.2～3.4 展示当前 Spec 的共享结果。</p>
    <div class="stage-strip">${stages.map((stage) => `<div><span>${stage.stage} · ${escapeHtml(LOGIC_STAGE_NAMES[stage.stage])}</span>${badge(stage.status)}</div>`).join('')}</div>
    <div class="scenario-evidence">${renderScenario31Evidence(logic, scene, sceneIndex, stages[0])}<div class="scenario-shared-divider"><strong>当前 Spec 共享结果</strong><span>以下构建、评审和自测记录属于当前 Spec，不是其他 Spec，也不是逐场景重复执行。</span></div>${renderScenario32Evidence(logic, stages[1])}${renderScenario33Evidence(logic, stages[2])}${renderScenario34Evidence(logic, stages[3])}</div>`;
}

function renderSpec(projects) {
  return `<section class="tab" id="spec"><h2>Spec / 场景</h2><p class="lead">先选 Spec，再展开步骤二生成的场景。本页只展示场景概述和场景逻辑步骤；步骤三的编码、构建、评审和自测记录统一放在“逻辑代码转换”页。</p>
    ${projects.map((project, projectIndex) => `<article class="scenario-graph" data-spec-board="${projectIndex}">${project.spec.specs.length ? `<svg class="graph-lines" aria-hidden="true"></svg>
      <div class="graph-col graph-col-spec">${project.spec.specs.map((spec, specIndex) => `<button type="button" class="drill-card graph-node spec-node ${specIndex === 0 ? 'is-active' : ''}" data-spec-index="${specIndex}"><span class="scenario-confirm">标记已人工确认</span><span class="drill-card-title">Spec：${escapeHtml(spec.title)}</span><span class="drill-card-sub">${spec.scenarios.length} 个场景</span><span class="mini-progress"><i style="width:${spec.scenarios.length ? Math.round(spec.scenarios.filter((x) => x.complete).length / spec.scenarios.length * 100) : 0}%"></i></span><span class="drill-card-count">${spec.scenarios.filter((x) => x.complete).length}/${spec.scenarios.length} 个场景已完整生成</span><span class="card-hint">点击展开/收起这个 Spec 的场景 →</span></button>`).join('')}</div>
      <div class="graph-col graph-col-scenario">${project.spec.specs.map((spec, specIndex) => `<div class="scenario-group" data-scenario-group="${specIndex}" ${specIndex ? 'hidden' : ''}><div class="scenario-group-label">${escapeHtml(spec.title)} · ${spec.scenarios.length} 个场景</div>${spec.scenarios.map((scene, sceneIndex) => `<button type="button" class="drill-card graph-node scenario-node ${!specIndex && sceneIndex === 0 ? 'is-active' : ''}" data-spec-index="${specIndex}" data-scene-index="${sceneIndex}"><span class="drill-card-title">${escapeHtml(scene.name)}</span><span class="drill-card-sub">${escapeHtml(scene.description || '场景概述尚未生成')}</span><span class="mini-progress"><i style="width:${scene.complete ? 100 : 35}%"></i></span><span class="drill-card-count">${scene.complete ? '1/1 已完整生成' : '0/1 未完整生成'}</span><span class="card-hint">点击查看/收起这个场景的内容 →</span></button>`).join('') || '<div class="graph-feature-empty">该 Spec 尚未生成场景。</div>'}</div>`).join('')}</div>
          <div class="graph-col graph-col-feature">${project.spec.specs.map((spec, specIndex) => spec.scenarios.map((scene, sceneIndex) => `<article class="graph-feature-panel" data-scene-detail="${specIndex}:${sceneIndex}" ${specIndex || sceneIndex ? 'hidden' : ''}><div class="graph-feature-heading"><h3 class="graph-feature-title">${escapeHtml(scene.name)}</h3><span class="scenario-confirm">标记已人工确认</span></div><section class="scenario-intro"><h4>场景内容</h4><strong>场景概述</strong><p>${escapeHtml(scene.description || '未生成')}</p><strong>场景逻辑步骤</strong><div class="scenario-steps">${escapeHtml(scene.steps || '未生成')}</div></section>${sourceLine('Spec 文件', spec.file)}</article>`).join('')).join('')}</div>` : '<div class="card empty">尚未发现 Spec 产物。</div>'}</article>`).join('')}
  </section>`;
}

function manifestDisplayId(id) {
  if (id === '3.1a') return '1';
  if (id === '3.1b') return '1a';
  return String(id ?? '').replace(/^3\./, '');
}

function renderLogicSubsteps(stage) {
  if (!stage.substeps?.length) return '<div class="logic-progress-substeps-empty">pipeline-manifest.md 尚未记录该阶段的小步骤</div>';
  return `<div class="logic-progress-substeps">${stage.substeps.map((step) => `<div class="logic-progress-substep"><i class="scenario-stage-dot ${escapeHtml(step.status)}"></i><strong>${escapeHtml(step.displayId || manifestDisplayId(step.id))} - ${escapeHtml(step.name)}</strong><span class="logic-progress-substep-status ${escapeHtml(step.status)}">${escapeHtml(step.effectiveStatus || step.rawStatus || statusLabel(step.status))}</span></div>`).join('')}</div>`;
}

function renderUtgStageEvidence(logic, stage) {
  if (stage.stage === '3.1') {
    const waves = logic.wavePlan ?? [];
    return `<div class="logic-stage-evidence" data-stage-evidence="3.1"><div class="logic-stage-evidence-title"><strong>Wave 拆分与逻辑开发产物</strong><span>wave-plan.jsonl 定义范围；round-notes.md 证明对应轮次已完成逻辑开发。</span></div>${waves.map((wave) => {
      const notes = stage.files.filter((file) => /round-notes\.md$/i.test(file) && file.includes(`${path.sep}wave-${wave.wave}${path.sep}`));
      return `<div class="utg-wave-card"><div class="utg-wave-head"><strong>Wave ${escapeHtml(wave.wave)} · ${escapeHtml(wave.name || '未命名 Wave')}</strong><span>${escapeHtml((wave.scenarios ?? []).join('、') || '尚未列出场景')}</span></div>${notes.length ? notes.map((file) => `<div class="scenario-build-artifact">${escapeHtml(evidencePath(logic, file))}</div>`).join('') : '<div class="stage-empty">该 Wave 尚未生成 round-notes.md。</div>'}</div>`;
    }).join('') || '<div class="stage-empty">尚未生成 logic/wave-plan.jsonl。</div>'}</div>`;
  }
  const latest = utgLatestRecords(stage.records ?? [], stage.stage === '3.2' ? ['build'] : stage.stage === '3.3' ? ['review'] : ['unit', 'uitest', 'integration']);
  const counts = { done: 0, in_progress: 0, blocked: 0, not_started: 0 };
  latest.forEach((row) => { counts[utgVerdictStatus(row.verdict)] += 1; });
  const title = ({ '3.2': '逐场景编译构建记录', '3.3': '逐场景代码评审记录', '3.4': '逐场景测试与验收记录' })[stage.stage];
  return `<div class="logic-stage-evidence" data-stage-evidence="${escapeHtml(stage.stage)}"><div class="logic-stage-evidence-title"><strong>${escapeHtml(title)}</strong><span>权威状态来自 convergence.jsonl；按 case_id 取最新非 fixer 记录，同时间按 integration &gt; uitest &gt; unit &gt; review 排序。</span></div><div class="utg-stage-metrics"><span>记录场景 <strong>${latest.length}</strong></span><span>PASS <strong>${counts.done}</strong></span><span>待继续/未验证 <strong>${counts.in_progress}</strong></span><span>失败/阻塞 <strong>${counts.blocked}</strong></span></div>${latest.map((row) => {
    const rowStatus = utgVerdictStatus(row.verdict);
    const detail = [row.failing_point, row.root_cause, row.notes].filter(Boolean).join(' · ');
    return `<details class="utg-ledger-row"><summary><span><strong>${escapeHtml(row.caseId)}</strong><small>Wave ${escapeHtml(row.wave)} · Round ${escapeHtml(row.round)} · ${escapeHtml(row.source)}</small></span>${badge(rowStatus, row.verdict)}</summary><div class="utg-ledger-body"><div><strong>分类：</strong>${escapeHtml(row.class || '未记录')}</div><div><strong>证据：</strong>${escapeHtml(detail || '该记录未附失败点、根因或备注')}</div><div><strong>时间：</strong>${escapeHtml(row.ts || '未记录')}</div><div><strong>提交：</strong>${escapeHtml(row.commit || 'none')}</div></div></details>`;
  }).join('') || '<div class="stage-empty">convergence.jsonl 尚未写入该阶段记录。</div>'}${stage.files.filter((file) => path.resolve(file) !== path.resolve(logic.coverageFile)).length ? `<div class="scenario-inline-evidence-title utg-files-title">阶段产物</div>${stage.files.filter((file) => path.resolve(file) !== path.resolve(logic.coverageFile)).map((file) => `<div class="scenario-build-artifact">${escapeHtml(evidencePath(logic, file))}</div>`).join('')}` : ''}</div>`;
}

function renderLogicStageEvidence(project, logic, stage) {
  if (logic.pipelineKind === 'utg-wave') return renderUtgStageEvidence(logic, stage);
  if (stage.stage === '3.1') {
    const spec = project.spec.specs.find((item) => item.id === logic.id);
    if (!spec?.scenarios.length) return '<div class="logic-stage-evidence"><div class="stage-empty">当前 Spec 尚未生成可关联的场景编码记录。</div></div>';
    return `<div class="logic-stage-evidence" data-stage-evidence="3.1"><div class="logic-stage-evidence-title"><strong>各场景编码记录</strong><span>每条记录只读取该场景自己的 coverage 证据。</span></div>${spec.scenarios.map((scene, sceneIndex) => {
      const coverage = scenarioCoverageRow(logic, scene, sceneIndex);
      const sceneStatus = coverage ? statusBucket(coverage.status) : stage.status;
      const sceneStage = { ...stage, status: sceneStatus };
      return `<details class="logic-scenario-record" data-logic-scene="${sceneIndex}" ><summary><span><strong>${escapeHtml(scene.name)}</strong><small>${escapeHtml(scene.description || '场景概述尚未生成')}</small></span>${badge(sceneStatus)}</summary><div class="logic-scenario-record-body">${renderScenario31Evidence(logic, scene, sceneIndex, sceneStage)}</div></details>`;
    }).join('')}</div>`;
  }
  const renderers = {
    '3.2': renderScenario32Evidence,
    '3.3': renderScenario33Evidence,
    '3.4': renderScenario34Evidence,
  };
  const render = renderers[stage.stage];
  return `<div class="logic-stage-evidence" data-stage-evidence="${escapeHtml(stage.stage)}">${render ? render(logic, stage) : '<div class="stage-empty">未发现该阶段证据。</div>'}</div>`;
}

function renderUtgLedgerRows(rows) {
  return rows.map((row) => {
    const rowStatus = utgVerdictStatus(row.verdict);
    const detail = [row.failing_point, row.root_cause, row.notes].filter(Boolean).join(' · ');
    return `<details class="utg-ledger-row"><summary><span><strong>${escapeHtml(row.case_id || '未记录 case_id')}</strong><small>${escapeHtml(row.source || 'unknown')} · ${escapeHtml(row.ts || '未记录时间')}</small></span>${badge(rowStatus, row.verdict || statusLabel(rowStatus))}</summary><div class="utg-ledger-body"><div><strong>分类：</strong>${escapeHtml(row.class || '未记录')}</div><div><strong>失败点 / 根因：</strong>${escapeHtml(detail || '无')}</div><div><strong>提交：</strong>${escapeHtml(row.commit || 'none')}</div><div><strong>Wave / Round：</strong>W${escapeHtml(row.wave)} / R${escapeHtml(row.round)}</div></div></details>`;
  }).join('');
}

function renderUtgRoundStep(logic, step, index) {
  const numeral = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'][index] ?? `${index + 1}.`;
  const files = (step.files ?? []).map((file) => `<div class="scenario-build-artifact">${escapeHtml(evidencePath(logic, file))}</div>`).join('');
  const terminal = step.id === 'terminal'
    ? `<div class="utg-terminal-grid"><span class="done">all_passed</span><span class="blocked">no_confirmed_defects</span><span class="blocked">no_progress</span><span class="blocked">max_rounds_reached</span></div>${step.stopReason ? `<div class="checkpoint-note">本轮已终止；结果为：<strong>${escapeHtml(step.stopReason)}</strong>${step.stopReason === 'no_confirmed_defects' ? '。仍有阻塞，但没有可交给修复路由的已确认代码缺陷。' : ''}</div>` : '<div class="stage-empty">尚未生成该 Wave 的终止判定。</div>'}`
    : '';
  const records = step.rows?.length ? renderUtgLedgerRows(step.rows) : '';
  const empty = !terminal && !records && !files ? '<div class="stage-empty">该环节尚未生成可读取产物。</div>' : '';
  return `<details class="utg-round-step" data-utg-round-step="${escapeHtml(step.id)}"><summary><span><strong>${numeral} ${escapeHtml(step.label)}</strong><small>${escapeHtml(step.detail)}</small></span><span>${badge(step.status)}<i class="logic-stage-chevron" aria-hidden="true">⌄</i></span></summary><div class="utg-round-step-body">${terminal}${records}${files}${empty}</div></details>`;
}

function renderUtgRound(logic, round, open = false) {
  const headline = round.stopReason ? `已终止 · ${round.stopReason} · ${round.pass}/${round.total} 个场景 PASS` : `${round.pass}/${round.total} 个场景当前 PASS`;
  return `<details class="utg-round" data-open-key="utg-round:${escapeHtml(logic.id)}:${round.round}" ><summary><span><strong>Round ${escapeHtml(round.round)}</strong><small>${escapeHtml(headline)}</small></span><span>${badge(round.status)}<i class="logic-stage-chevron" aria-hidden="true">⌄</i></span></summary><div class="utg-round-body">${round.steps.map((step, index) => renderUtgRoundStep(logic, step, index)).join('')}</div></details>`;
}

function renderUtgWave(logic, wave, waveIndex) {
  const dependencies = Array.isArray(wave.dependsOn) && wave.dependsOn.length ? `依赖 Wave ${wave.dependsOn.join('、')}` : '无前置 Wave';
  const stop = wave.stopReason ? ` · 终止判定 ${wave.stopReason}` : '';
  return `<details class="logic-progress-stage utg-wave" data-open-key="utg-wave:${escapeHtml(logic.id)}:${wave.wave}" ><summary class="logic-progress-stage-summary"><span><i class="scenario-stage-dot ${escapeHtml(wave.status)}"></i><strong>Wave ${escapeHtml(wave.wave)} · ${escapeHtml(wave.name)}</strong></span><span>${badge(wave.status)}<i class="logic-stage-chevron" aria-hidden="true">⌄</i></span></summary><div class="logic-progress-stage-body"><div class="logic-progress-card"><div class="logic-progress-card-head"><span><strong>场景切片：${escapeHtml(wave.cases.join('、') || '尚未规划')}</strong></span><span class="logic-progress-card-metrics"><small>${escapeHtml(dependencies)}${escapeHtml(stop)}</small><small>${wave.pass}/${wave.total} 个场景当前 PASS</small></span></div>${wave.notes ? `<div class="checkpoint-note">${escapeHtml(wave.notes)}</div>` : ''}<div class="utg-round-list">${wave.rounds.length ? wave.rounds.map((round, roundIndex) => renderUtgRound(logic, round, roundIndex === 0)).join('') : '<div class="stage-empty">该 Wave 已由 Phase 1 规划；Phase 2 尚未生成 Round 产物。</div>'}</div></div></div></details>`;
}

function renderUtgPhaseEvidence(logic, phase) {
  const files = (phase.files ?? []).map((file) => `<div class="scenario-build-artifact">${escapeHtml(evidencePath(logic, file))}</div>`).join('');
  if (phase.phase === '0') {
    const checks = Array.isArray(phase.preflight?.checks) ? phase.preflight.checks : [];
    return `<div class="utg-phase-copy">参数、工程结构、CLI、代码检查器和设备只做探测，不启动 Wave。</div>${checks.length ? `<div class="utg-preflight-grid">${checks.map((check) => `<div class="utg-preflight-row"><span><strong>${escapeHtml(check.name || check.id || '检查项')}</strong><small>${escapeHtml(check.detail || check.value || '')}</small></span>${badge(statusBucket(check.status ?? 'not_started'))}</div>`).join('')}</div>` : '<div class="stage-empty">尚未生成 preflight.json；Phase 0 没有可核对的预检记录。</div>'}${files}`;
  }
  if (phase.phase === '1') {
    const validity = phase.planValid ? '场景覆盖完整且无重复归属' : phase.waveCount ? 'Wave 计划存在，但场景覆盖或唯一归属尚未闭合' : '尚未生成 Wave 计划';
    return `<div class="utg-phase-metrics"><span>规划 Wave <strong>${phase.waveCount ?? 0}</strong></span><span>已分配场景 <strong>${phase.assignedCount ?? 0}/${phase.expectedCount ?? 0}</strong></span><span>重复归属 <strong>${phase.duplicateCases?.length ?? 0}</strong></span></div><div class="checkpoint-note">${escapeHtml(validity)}。Phase 1 完成后，Wave 数量即固定并显示在这里；此时尚未进入任何 Round。</div>${(logic.wavePlan ?? []).map((wave) => {
      const dependencies = Array.isArray(wave.depends_on) && wave.depends_on.length ? `依赖 Wave ${wave.depends_on.join('、')}` : '无前置 Wave';
      return `<div class="utg-wave-plan-row"><span><strong>Wave ${escapeHtml(wave.wave)} · ${escapeHtml(wave.name || '未命名 Wave')}</strong><small>${escapeHtml((wave.scenarios ?? []).join('、') || '尚未分配场景')}</small></span><small>${escapeHtml(dependencies)}</small></div>`;
    }).join('') || '<div class="stage-empty">logic/wave-plan.jsonl 尚未生成。</div>'}${files}`;
  }
  if (phase.phase === '2') {
    return `<div class="checkpoint-note">Phase 2 共接收 Phase 1 规划的 ${logic.waves?.length ?? 0} 个 Wave；每个 Wave 展开后才是 Round，Round 内再展示八个执行环节。</div>${(logic.waves ?? []).map((wave, waveIndex) => renderUtgWave(logic, wave, waveIndex)).join('') || '<div class="stage-empty">Phase 1 尚未规划 Wave，因此 Phase 2 还没有执行单元。</div>'}`;
  }
  return `<div class="utg-phase-copy">Phase 3 只汇总已经收敛的 Wave、最终交付物和全流水线终态，不以中间 Round 产物代替。</div>${files || '<div class="stage-empty">尚未生成 aggregates/pipeline-total.json；Phase 3 未开始。</div>'}`;
}

function renderUtgLogicSpec(logic, specIndex) {
  const phases = logic.phases ?? UTG_PHASES.map((phase) => ({ ...phase, status: 'not_started', files: [] }));
  const processed = phases.filter((phase) => ['done', 'skipped'].includes(phase.status)).length;
  const blocked = phases.some((phase) => phase.status === 'blocked');
  const phase1 = phases.find((phase) => phase.phase === '1');
  const headline = blocked ? '存在阻塞 Phase' : processed === phases.length ? 'Phase 0～3 已全部完成' : `${processed}/4 个 Phase 已完成`;
  const waveSummary = phase1?.waveCount ? `Phase 1 已规划 ${phase1.waveCount} 个 Wave` : '尚未确定 Wave 数量';
  const phase2 = phases.find((phase) => phase.phase === '2');
  const defaultOpenPhase = phase1?.status === 'done' && phase2?.status === 'not_started'
    ? '1'
    : phases.find((phase) => phase.status !== 'done')?.phase ?? '3';
  return `<details class="logic-progress-spec utg-logic-spec" data-open-key="logic-progress:${escapeHtml(logic.id)}" ><summary><span class="logic-progress-summary"><strong>Spec：${escapeHtml(logic.title)}</strong><span class="logic-progress-segments">${phases.map((phase) => `<i class="${escapeHtml(phase.status)}"></i>`).join('')}</span><span class="logic-progress-headline ${blocked ? 'blocked' : ''}">${escapeHtml(headline)}</span></span><small>${escapeHtml(waveSummary)}</small></summary><div class="logic-progress-body">${phases.map((phase) => `<details class="logic-progress-stage utg-phase" data-utg-phase="${escapeHtml(phase.phase)}" data-open-key="utg-phase:${escapeHtml(logic.id)}:${escapeHtml(phase.phase)}" ><summary class="logic-progress-stage-summary"><span><i class="scenario-stage-dot ${escapeHtml(phase.status)}"></i><strong>Phase ${escapeHtml(phase.phase)} · ${escapeHtml(phase.title)}</strong><small>${escapeHtml(phase.detail)}</small></span><span>${badge(phase.status)}<i class="logic-stage-chevron" aria-hidden="true">⌄</i></span></summary><div class="logic-progress-stage-body"><div class="logic-progress-card">${renderUtgPhaseEvidence(logic, phase)}</div></div></details>`).join('')}</div></details>`;
}

function renderLogic(projects) {
  const allSpecs = projects.flatMap((project) => project.spec.specs);
  const specRoot = projects.length ? projects[0].root : '';
  const allLogic = projects.flatMap((project) => project.logic);
  // A0 (test-case generation) belongs to the ui-spec pipeline, not the
  // spec-design-pipeline which drives spec_pipeline_state.json (A/B/B2/C).
  // Fold A0 out when no spec reports an A0 stage AND no testcase-output artifact
  // exists on disk — otherwise it renders as a perpetual empty "未开始" block.
  const a0HasSignal = allSpecs.some((spec) => {
    const stage = (spec.pipelineStages || []).find((item) => item.id === 'A0');
    return stage && (stage.status === 'done' || stage.status === 'skipped');
  });
  const a0HasArtifact = allSpecs.some((spec, index) => exists(path.join(specRoot || '', '.hometrans', 'spec_' + (index + 1), 'testcase-output', 'test_case.md')));
  const showA0 = a0HasSignal || a0HasArtifact;
  const stageMeta = [
    ...(showA0 ? [{ id: 'A0', label: '测试用例生成', desc: '从 spec 场景生成 test_case.md（PX 优先级 + SKIP 排除）' }] : []),
    { id: 'A', label: '生成设计文档', desc: '生成并校验 SPEC_DESIGN_N.md' },
    { id: 'B', label: '逻辑转换', desc: '按设计约束生成业务逻辑代码并构建（3.1 编码 → 3.2 构建 → 3.3 评审循环 → 3.4 自测循环）' },
    { id: 'B2', label: '语义文档', desc: '增量刷新 project/module semantic docs' },
    { id: 'C', label: 'Spec 提交', desc: '以 spec N 提交本 spec 剩余产物' },
  ];
  const isSpecStage = (id) => id === 'A0' || id === 'A' || id === 'B2' || id === 'C';
  const stageSections = stageMeta.map((meta) => {
    let stageStatus = 'not_started';
    let stageDetail = '';
    let rows = '';
    if (isSpecStage(meta.id)) {
      const doneCount = allSpecs.filter((spec) => {
        const stage = (spec.pipelineStages || []).find((item) => item.id === meta.id);
        return stage && (stage.status === 'done' || stage.status === 'skipped');
      }).length;
      const specTotal = allSpecs.length || 0;
      stageStatus = specTotal > 0 && doneCount >= specTotal ? 'done' : doneCount > 0 ? 'in_progress' : 'not_started';
      stageDetail = doneCount + '/' + specTotal + ' 个 Spec 完成';
      rows = allSpecs.length ? allSpecs.map((spec, specIndex) => {
        const specNum = specIndex + 1;
        const stage = (spec.pipelineStages || []).find((item) => item.id === meta.id);
        const status = stage ? (stage.status === 'done' || stage.status === 'skipped' ? 'done' : stage.status) : 'not_started';
        const note = stage && stage.note ? stage.note : (status === 'done' ? '已完成' : '未开始');
        let evidenceHtml = '';
        if (meta.id === 'A0') {
          const tcDir = path.join(specRoot || '', '.hometrans', 'spec_' + specNum, 'testcase-output');
          const tcFile = path.join(tcDir, 'test_case.md');
          const reviewFile = path.join(tcDir, 'review_notes.md');
          const casesReport = readJson(path.join(tcDir, 'testcase-output.work', 'cases-report.json'));
          const mdReport = readJson(path.join(tcDir, 'testcase-output.work', 'md-report.json'));
          const tcExists = exists(tcFile);
          const scenarioCount = casesReport?.scenario_count ?? 0;
          const s4Pass = casesReport ? (casesReport.checks_passed ?? 0) + '/' + (casesReport.checks_run ?? 0) : '';
          const s6Pass = mdReport ? (mdReport.checks_passed ?? 0) + '/' + (mdReport.checks_run ?? 0) : '';
          const reviewExists = exists(reviewFile);
          const evidenceLines = [];
          if (tcExists) evidenceLines.push('test_case.md（' + scenarioCount + ' 个用例）');
          if (s4Pass) evidenceLines.push('S4 cases ' + s4Pass);
          if (s6Pass) evidenceLines.push('S6 md ' + s6Pass);
          if (reviewExists) evidenceLines.push('review_notes.md');
          evidenceHtml = evidenceLines.length ? '<small>' + escapeHtml(evidenceLines.join(' · ')) + '</small>' : '<small>' + escapeHtml(note) + '</small>';
        } else if (meta.id === 'A') {
          const designDir = path.join(specRoot || '', 'spec_design');
          const designFile = path.join(designDir, 'SPEC_DESIGN_' + specNum + '.md');
          const designExists = exists(designFile);
          const designText = designExists ? (readText(designFile) ?? '') : '';
          const moduleRows = designText.match(/^\|[^|]+\|[^|]+\|[^|]+\|/gm);
          const moduleCount = moduleRows ? moduleRows.length - 1 : 0;
          const sections = [...designText.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].trim());
          const evidenceLines = [];
          if (designExists) {
            evidenceLines.push('SPEC_DESIGN_' + specNum + '.md');
            if (moduleCount) evidenceLines.push(moduleCount + ' 个设计约束行');
            if (sections.length) evidenceLines.push(sections.join('、'));
          }
          evidenceHtml = evidenceLines.length ? '<small>' + escapeHtml(evidenceLines.join(' · ')) + '</small>' : '<small>' + escapeHtml(note) + '</small>';
        }
        return '<div class="logic-spec-row"><div><strong>' + escapeHtml(spec.title) + '</strong>' + (evidenceHtml || '<small>' + escapeHtml(note) + '</small>') + '</div>' + badge(status) + '</div>';
      }).join('') : '<div class="logic-empty">尚未发现 Spec</div>';
    } else {
      const allLogic = projects.flatMap((project) => project.logic);
      // legacy-stage pipeline (e.g. hmos-arkts-convert-pipeline): no UTG waves,
      // but logic.stages carries the 3.1/3.2/3.3/3.4 breakdown per spec. Render
      // that so Stage B shows real content instead of "无 Wave 计划".
      const hasLegacyStages = allLogic.some((logic) => logic.pipelineKind !== 'utg-wave' && (logic.stages ?? []).length);
      if (hasLegacyStages) {
        const specRows = allLogic.map((logic) => {
          const stages = ['3.1', '3.2', '3.3', '3.4'].map((id) => logic.stages.find((s) => s.stage === id) || { stage: id, status: 'not_started', files: [], substeps: [] });
          const processed = stages.filter((s) => ['done', 'skipped'].includes(s.status)).length;
          const headline = processed === stages.length ? '3.1-3.4 已全部处理' : processed + '/' + stages.length + ' 个阶段已处理';
          const segments = stages.map((s) => '<i class="' + escapeHtml(s.status) + '"></i>').join('');
          const stageBlocks = stages.map((s) => {
            const fileList = (s.files ?? []).filter(exists).map((f) => path.basename(f)).join(' · ');
            const substepList = (s.substeps ?? []).map((step) => '<div class="logic-progress-substep"><i class="scenario-stage-dot ' + escapeHtml(step.status) + '"></i><strong>' + escapeHtml(manifestDisplayId(step.id)) + ' - ' + escapeHtml(step.name) + '</strong><span class="logic-progress-substep-status ' + escapeHtml(step.status) + '">' + escapeHtml(step.effectiveStatus || step.rawStatus || statusLabel(step.status)) + '</span></div>').join('');
            return '<div class="logic-progress-stage"><div class="logic-progress-stage-summary"><i class="scenario-stage-dot ' + escapeHtml(s.status) + '"></i><strong>' + escapeHtml(s.stage) + ' · ' + escapeHtml(LOGIC_STAGE_NAMES[s.stage] || s.stage) + '</strong>' + badge(s.status) + '</div>' + (substepList ? '<div class="logic-progress-substeps">' + substepList + '</div>' : '') + (fileList ? '<small>证据：' + escapeHtml(fileList) + '</small>' : '') + '</div>';
          }).join('');
          return '<div class="logic-progress-spec"><div class="logic-progress-summary"><strong>Spec：' + escapeHtml(logic.title) + '</strong><span class="logic-progress-segments">' + segments + '</span><span class="logic-progress-headline">' + escapeHtml(headline) + '</span></div><div class="logic-progress-body">' + stageBlocks + '</div></div>';
        });
        stageStatus = allLogic.every((logic) => ['3.1', '3.2', '3.3', '3.4'].every((id) => ['done', 'skipped'].includes((logic.stages.find((s) => s.stage === id) || {}).status || 'not_started'))) ? 'done' : 'in_progress';
        const totalProcessed = allLogic.reduce((sum, logic) => sum + (logic.stages || []).filter((s) => ['done', 'skipped'].includes(s.status)).length, 0);
        const totalStages = allLogic.reduce((sum, logic) => sum + (logic.stages || []).length, 0);
        stageDetail = totalProcessed + '/' + totalStages + ' 个阶段已处理';
        rows = specRows.join('');
      } else {
        let planned = 0;
        let completed = 0;
        const waveBlocks = [];
        for (const logic of allLogic) {
          const waves = logic.waves ?? [];
          for (const wave of waves) {
            planned += wave.total || 0;
            completed += wave.pass || 0;
            waveBlocks.push(renderUtgWave(logic, wave, waveBlocks.length));
          }
        }
        stageStatus = planned > 0 && completed >= planned ? 'done' : completed > 0 ? 'in_progress' : 'not_started';
        stageDetail = planned ? completed + '/' + planned + ' 个场景收敛' : '尚未启动，无 Wave 计划';
        rows = waveBlocks.length ? waveBlocks.join('') : '<div class="logic-empty">尚未启动，无 Wave 计划</div>';
      }
    }





    const stageDone = stageStatus === 'done' || stageStatus === 'skipped';
    const badgeClass = stageDone ? 'done' : stageStatus === 'blocked' ? 'blocked' : stageStatus === 'in_progress' ? 'in_progress' : 'not_started';
    return '<details class="logic-stage-section ' + escapeHtml(badgeClass) + '" ' + '' + '><summary class="logic-stage-header"><span class="logic-stage-badge">' + escapeHtml(meta.id) + '</span><span class="logic-stage-title"><strong>Stage ' + escapeHtml(meta.id) + ' · ' + escapeHtml(meta.label) + '</strong><small>' + escapeHtml(meta.desc) + '</small></span><span class="logic-stage-meta"><strong>' + escapeHtml(stageDetail) + '</strong>' + badge(stageStatus) + '</span></summary><div class="logic-stage-body">' + rows + '</div></details>';
  }).join('');
  const intro = '逻辑代码转换按 Stage A → B → B2 → C 四阶段推进（spec_pipeline_state.json 权威记录这四个值）。当 spec 产出测试用例（.hometrans/spec_N/testcase-output/test_case.md）时，额外显示前置 Stage A0 测试用例生成。Stage A 设计文档、Stage A0 测试用例、Stage B2 语义文档、Stage C 提交均按 Spec 维度展开；Stage B 逻辑转换即 hmos-arkts-convert-pipeline，按 Spec 维度展开（3.1 逻辑编码 → 3.2 编译构建 → 3.3 代码评审(3→3a→3b 循环) → 3.4 自测(4→4a→4b 循环)）。';
  return '<section class="tab" id="logic"><h2>逻辑代码转换</h2><p class="lead">' + escapeHtml(intro) + '</p><div class="logic-progress-list">' + (stageSections || '<div class="card empty">尚未发现逻辑转换阶段产物。</div>') + '</div></section>';
}
function renderHtml(projects, usages = [], architecture = null) {
  const arch = architecture || architectureModel();
  const generated = new Date().toLocaleString('zh-CN', { hour12: false });
  const contractNotes = [
    projects.some((project) => project.ui?.pipeline?.authoritative)
      ? '页面流水线：UI Design → 页面迁移 → 合规检查 → 语义文档 → 提交；当前显示权威状态。'
      : '',
    projects.some((project) => project.spec?.authoritative)
      ? 'Spec 流水线：Spec 设计 → 逻辑转换 → 语义文档 → 提交；当前显示权威状态。'
      : '',
  ].filter(Boolean);
  const contractHtml = contractNotes.length
    ? `<div class="checkpoint-note"><p>${contractNotes.map(escapeHtml).join('<br>')}</p></div>`
    : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HomeTrans 转换看板</title>
  <style>
  :root{--bg:#fbfaf7;--panel:#fff;--line:#e7ded1;--text:#211f1c;--muted:#958879;--accent:#db7658;--green:#6f925d;--amber:#c9943c;--red:#a75a51;--gray:#a59c8e}*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--bg);color:var(--text);font-family:Inter,"Segoe UI","Microsoft YaHei",sans-serif}.layout{display:grid;grid-template-columns:286px minmax(0,1fr);min-height:100vh}aside{position:sticky;top:0;height:100vh;padding:30px 24px;background:#f5f0e7;border-right:1px solid var(--line)}.brand{display:flex;gap:10px;align-items:center;font-weight:800;font-size:20px;padding-bottom:24px;border-bottom:1px solid var(--line);margin-bottom:18px}.logo{display:grid;place-items:center;width:38px;height:38px;border-radius:10px;background:#d77b5c;color:#fff}.brand span{display:block;color:var(--muted);font-size:13px;font-weight:400}nav button{width:100%;border:0;background:transparent;text-align:left;padding:15px 17px;margin:5px 0;border-radius:10px;font-size:16px;color:#776e63;cursor:pointer}nav button.active{color:var(--accent);background:#eee7dc;box-shadow:inset 3px 0 var(--accent)}main{padding:34px 38px;max-width:1800px;width:100%;margin:auto}.top h1{font-size:40px;font-weight:330;margin:0}.top p,.lead,.source,small{color:var(--muted)}.live{display:inline-block;color:#557744;background:#edf4e8;border:1px solid #cbdcbe;border-radius:999px;padding:4px 10px;font-size:13px;font-weight:700;margin-right:10px}.tab{display:none}.tab.active{display:block}h2{font-family:Georgia,"Songti SC",serif;font-size:26px;border-bottom:1px solid var(--line);padding-bottom:9px;margin:24px 0 8px}h3{margin:8px 0 10px}.card{background:var(--panel);border:1px solid var(--line);border-radius:13px;padding:22px;margin:16px 0;box-shadow:0 2px 4px #00000008}.overall{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:40px;padding:28px 34px}.overall .ring{width:128px;height:128px}.overall-copy{display:flex;flex-direction:column;gap:10px}.overall-copy strong{color:var(--green);font-size:22px}.step-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.progress-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}.step-grid article{text-align:center;min-height:280px}.step-grid p{min-height:48px;color:#72685d}.outline{border:1px solid var(--accent);background:#fff;color:var(--accent);border-radius:7px;padding:8px 16px;margin:9px;cursor:pointer;font-weight:600}.ring{width:94px;height:94px;margin:0 auto 16px;border-radius:50%;display:grid;place-items:center;background:conic-gradient(var(--green) var(--p),#e9e0d0 0);position:relative}.ring.zero{background:#e9e0d0}.ring:before{content:"";position:absolute;inset:10px;background:white;border-radius:50%}.ring span{position:relative;font-weight:800;font-size:17px}.badge{display:inline-block;border-radius:999px;padding:3px 10px;font-size:13px;background:#eee9df;color:#6d665c;white-space:nowrap}.badge.done{background:#e7f0e1;color:#557744}.badge.in_progress{background:#f7e9c9;color:#946516}.badge.blocked{background:#f3deda;color:#93483f}.badge.skipped,.badge.not_started{background:#eeeae3;color:#847c70}.compact{min-width:0}.compact h2,.consumption h2{font-size:24px;margin-top:0}.scroll-list{max-height:310px;overflow:auto}.row{display:flex;justify-content:space-between;gap:18px;padding:13px 2px;border-top:1px solid var(--line)}.row:first-child{border-top:0}.row small{display:block;margin-top:6px}.consumption{margin-top:22px}.usage-agent{border:1px solid var(--line);background:#fdfbf8;border-radius:10px;padding:17px;margin-top:14px}.usage-head,.section-head,.page-title{display:flex;justify-content:space-between;align-items:center;gap:20px}.usage-head h3{margin:0}.metric-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-top:14px}.metric-grid.bottom{grid-template-columns:repeat(2,minmax(0,1fr));margin-top:18px}.metric{border:1px solid var(--line);background:#fff;border-radius:9px;padding:16px;min-height:118px}.metric span,.metric small{display:block}.metric strong{display:block;font-size:24px;margin:11px 0}.unavailable,.checkpoint-note{background:#f4efe7;border-left:4px solid #b9ae9f;border-radius:8px;padding:13px;color:#766d62}.ui-project{background:#f4eddf}.ui-slide{background:#fff;border-radius:12px;padding:18px;margin-top:15px}.capture-grid{display:grid;grid-template-columns:1fr auto 1fr;gap:22px;align-items:center;margin-top:16px}.capture{text-align:center}.phone{margin:auto;width:min(390px,100%);height:690px;background:#191919;border:10px solid #191919;border-radius:40px;overflow:auto;box-shadow:0 4px 14px #0002}.phone img{width:100%;height:auto;display:block}.capture-empty{height:300px;display:grid;place-items:center;border:1px dashed var(--line);border-radius:18px;color:var(--muted);background:#faf8f3}.arrow{font-size:36px;color:#9b8f7e}.pager{display:flex;align-items:center}.spec-board,.logic-project{margin-top:18px}.spec-detail,.logic-spec{border:1px solid var(--line);background:#fff;border-radius:12px;padding:15px 18px;margin:14px 0}.spec-detail>summary,.logic-spec>summary,.scenario-card>summary,.stage-report>summary{display:flex;justify-content:space-between;gap:18px;cursor:pointer;list-style:none}.spec-detail>summary small{display:block;margin-top:7px}.scenario-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin:16px 0}.scenario-card{border:1px solid var(--line);border-radius:10px;padding:14px;background:#fbfaf7}.scenario-card summary p{color:var(--muted);margin:6px 0}.scenario-content{grid-column:1/-1;padding-top:14px}.scenario-content section{border:1px solid var(--line);border-radius:9px;padding:14px;margin-top:10px;background:#fff}.scenario-content pre,.evidence pre{white-space:pre-wrap;word-break:break-word;font-family:inherit;line-height:1.7}.stage-strip{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin:15px 0}.stage-strip>div{display:flex;justify-content:space-between;align-items:center;border:1px solid var(--line);border-radius:8px;padding:10px;background:#faf8f3}.stage-report{border-top:1px solid var(--line);padding:14px 0}.evidence{background:#faf8f3;border:1px solid var(--line);border-radius:8px;padding:13px;margin-top:10px}.evidence pre{max-height:460px;overflow:auto;font-family:Consolas,monospace;font-size:13px}.dot{display:inline-block;width:25px;height:8px;border-radius:8px;background:var(--gray);margin-left:5px}.dot.done{background:var(--green)}.dot.in_progress{background:var(--amber)}.dot.blocked{background:var(--red)}.empty{padding:32px;color:var(--muted);text-align:center}.footer{color:var(--muted);margin-top:32px;font-size:13px;padding-bottom:30px}@media(max-width:1100px){.progress-grid,.metric-grid{grid-template-columns:repeat(2,1fr)}.capture-grid{grid-template-columns:1fr}.arrow{transform:rotate(90deg)}}@media(max-width:820px){.layout{grid-template-columns:1fr}aside{position:static;height:auto}nav{display:flex;overflow:auto}.step-grid{grid-template-columns:repeat(2,1fr)}.progress-grid,.metric-grid,.metric-grid.bottom,.scenario-grid,.stage-strip{grid-template-columns:1fr}main{padding:20px}.overall{grid-template-columns:1fr;text-align:center}.top h1{font-size:32px}}
  .scenario-check{background:#faf8f3;border:1px solid var(--line);border-radius:8px;padding:10px 14px;margin-top:10px}.scenario-check p{margin:6px 0;line-height:1.6}
  .scenario-stage3-head{display:flex;align-items:baseline;gap:8px;min-width:0}.scenario-stage3-caption{font-weight:400;color:#74695e}
  .scenario-summary-lines{padding:4px 4px 7px}.scenario-summary-lines p{margin:7px 0;line-height:1.55}
  .scenario-inline-spec,.scenario-inline-detail{background:#faf8f3;border:1px solid var(--line);border-radius:8px;padding:12px 15px;margin-top:11px}
  .scenario-inline-row{font-size:13px;line-height:1.55;color:#62574c;margin:5px 0}
  .scenario-inline-evidence-title{margin:0 0 8px;padding-top:2px;font-size:12px;font-weight:700;color:#8a7d70;text-transform:uppercase}
  .scenario-inline-completion{border-top:1px solid #e6dfd8;margin-top:8px;padding-top:7px;font-family:Consolas,monospace;font-size:12px;line-height:1.5;color:#4d463f}
  .scenario-inline-completion p{margin:3px 0}.scenario-evidence-file{border-top:1px solid #e6dfd8;margin-top:8px;padding-top:8px}
  .arch-overview{display:grid;grid-template-columns:auto 1fr auto;gap:24px;align-items:center;padding:24px}
  .arch-ring-col{display:grid;place-items:center;min-width:120px}
  .arch-info-col{min-width:0}
  .arch-info-col h3{margin:0 0 8px;font-size:22px}
  .arch-info-col p{margin:0 0 12px;color:var(--muted);font-size:15px}
  .arch-overview-tags{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .arch-overview-tags span{font-size:14px;color:#776e63}
  .arch-stats-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;min-width:200px}
  .arch-stat-card{display:flex;flex-direction:column;align-items:center;justify-content:center;border:1px solid var(--line);border-radius:10px;padding:14px 18px;background:#fdfbf8;text-align:center}
  .arch-stat-card strong{font-size:32px;color:var(--accent)}
  .arch-stat-card span{font-size:14px;color:var(--muted);margin-top:4px}
  .arch-subtitle{margin:28px 0 12px;font-size:24px}
  .arch-stage-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
  .arch-stage-card{margin:0}
  .arch-stage-card summary{display:flex;align-items:center;gap:14px;cursor:pointer;list-style:none}
  .arch-stage-card summary::-webkit-details-marker{display:none}
  .arch-stage-index{display:grid;place-items:center;width:36px;height:36px;border-radius:9px;background:#f0e9dd;color:#7a6f62;font-weight:700;font-size:18px;flex:none}
  .arch-stage-card summary span:nth-child(2){flex:1;min-width:0}
  .arch-stage-card summary strong{display:block;font-size:17px}
  .arch-stage-card summary small{display:block;color:var(--muted);font-size:13px;margin-top:3px}
  .arch-stage-body{padding:16px 20px;border-top:1px solid var(--line);font-size:14px}
  .arch-evidence{display:flex;flex-direction:column;gap:8px}
  .arch-evidence-file{background:#faf8f3;border:1px solid var(--line);border-radius:7px;padding:10px 14px;font-size:14px}
  .arch-evidence-file small{display:block;color:var(--muted);font-size:12px;margin-top:3px;word-break:break-all}
  .arch-evidence-empty,.arch-stage-body .arch-evidence-empty{color:var(--muted);font-size:14px;padding:10px 0}
  .arch-stage-card.done .arch-stage-index{background:#e7f0e1;color:#557744}
  .arch-stage-card.blocked .arch-stage-index{background:#f3deda;color:#93483f}
  .arch-stage-card.in_progress .arch-stage-index{background:#f7e9c9;color:#946516}
  .logic-stage-section{border:1px solid var(--line);border-radius:12px;background:#fff;margin:18px 0;overflow:hidden}
  .logic-stage-header{display:flex;align-items:center;gap:14px;padding:16px 20px;cursor:pointer;background:#fdfbf8;border-bottom:1px solid var(--line)}
  .logic-stage-header:hover{background:#f9f5ee}
  .logic-stage-badge{display:grid;place-items:center;width:34px;height:34px;border-radius:9px;background:#f0e9dd;color:#7a6f62;font-weight:800;font-size:14px;flex:none}
  .logic-stage-header .logic-stage-title{flex:1;min-width:0}
  .logic-stage-header .logic-stage-title strong{font-size:17px;display:block}
  .logic-stage-header .logic-stage-title small{color:var(--muted);font-size:13px}
  .logic-stage-meta{display:flex;gap:18px;align-items:center;font-size:13px;color:#776e63}
  .logic-stage-meta strong{color:var(--text)}
  .logic-stage-body{padding:16px 20px}
  .logic-spec-row,.logic-wave-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:11px 14px;border:1px solid var(--line);border-radius:9px;margin:8px 0;background:#fdfbf8}
  .logic-spec-row strong,.logic-wave-row strong{font-size:14px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .logic-spec-row small,.logic-wave-row small{display:block;color:var(--muted);font-size:12px;margin-top:3px}
  .logic-empty{padding:24px;color:var(--muted);text-align:center}
  .arch-doc-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-bottom:18px}
  .arch-doc-card{border:1px solid var(--line);border-radius:12px;background:#fff;padding:18px 20px;display:flex;flex-direction:column;gap:8px}
  .arch-doc-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
  .arch-doc-head strong{font-size:16px;font-family:Consolas,monospace}
  .arch-doc-desc{font-size:14px;font-weight:600;color:var(--text);margin:0}
  .arch-doc-detail{font-size:13px;color:var(--muted);line-height:1.6;margin:0}
  .arch-doc-file{font-size:12px;color:var(--muted);word-break:break-all;background:#faf8f3;border:1px solid var(--line);border-radius:7px;padding:8px 11px;margin-top:4px}
  .arch-scope-card{padding:20px 24px}
  .arch-scope-card p{font-size:14px;line-height:1.7;color:#5d5349;margin:0 0 14px}
  .arch-scope-modules{font-size:15px;display:flex;gap:8px;align-items:center}
  .arch-scope-modules span{font-weight:700;color:var(--accent)}
  </style>
  <style>
  /* Keep the Node renderer visually compatible with the original dashboard. */
  :root{--bg:#faf9f5;--panel:#fff;--line:#e6dfd8;--text:#141413;--muted:#948879;--accent:#cc785c;--green:#6f925d}
  body{background:var(--bg);font-family:"Segoe UI","Microsoft YaHei",Arial,sans-serif;font-size:15px;line-height:1.45}
  .layout{grid-template-columns:320px minmax(0,1fr)}
  aside{padding:24px 20px;background:#f5f0e8}
  .brand{padding:0 6px 22px;margin-bottom:14px;font-size:19px}.logo{width:36px;height:36px;border-radius:9px}
  nav button{display:flex;align-items:center;gap:13px;height:50px;padding:0 16px;margin:3px 0;border-radius:9px;font-size:16px}
  nav button>span{display:inline-flex;align-items:center;line-height:1.2}
  nav button svg{position:relative;top:-1px;width:17px;height:17px;stroke:currentColor;fill:none;stroke-width:1.8;flex:none}
  nav button.active{background:#efe9de;box-shadow:inset 3px 0 var(--accent)}
  main{max-width:none;padding:24px 32px;margin:0}.top h1{font-size:36px;line-height:1.2}.top p{margin:10px 0 22px}
  h2{font-size:24px;margin:22px 0 8px}h3{font-size:18px}.lead{margin:7px 0 17px}
  .card{border-radius:10px;padding:24px 26px;margin:14px 0;box-shadow:0 2px 5px #392e2510}
  .overall{min-height:190px;grid-template-columns:1fr auto 1fr;gap:34px;padding:26px 30px}.overall h2{margin-top:0}.overall .ring{width:116px;height:116px}.overall-copy strong{font-size:21px}
  .step-grid{gap:12px}.progress-grid{gap:18px}.step-grid article{min-height:238px;padding:18px 14px}.step-grid h3{margin:6px 0;font-size:16px}.step-grid p{min-height:40px;margin:6px 0;color:#756a5f;font-size:13px}.step-grid .ring{width:66px;height:66px;margin-bottom:10px}.step-grid .ring:before{inset:7px}.step-grid .ring span{font-size:14px}.step-grid .outline{font-size:13px;padding:6px 12px;margin:6px}
  .outline{border-radius:6px;padding:7px 15px;margin:8px}.progress-grid>.compact{height:350px;min-height:0;display:flex;flex-direction:column;overflow:hidden;padding:22px 24px}.compact h2{font-size:22px}.progress-grid>.compact>h2,.progress-grid>.compact>.lead{flex:0 0 auto}.progress-grid>.compact>.scroll-list{flex:1 1 auto;min-height:0;max-height:none;overflow-x:hidden;overflow-y:auto;padding-right:8px;scrollbar-gutter:stable;overscroll-behavior:contain}
  .row{align-items:center;padding:11px 1px}.row>div{min-width:0}.row strong{display:block;font-size:15px}.row small{line-height:1.35;overflow-wrap:anywhere}
  .badge{display:inline-flex!important;align-items:center;justify-content:center;flex:0 0 auto!important;align-self:center;width:auto!important;height:auto!important;min-width:0!important;min-height:0!important;border-radius:4px!important;padding:2px 8px!important;font-size:12px!important;line-height:1.35!important;font-weight:600!important}
  .usage-agent{padding:16px 18px}.metric{min-height:108px}.metric strong{font-size:22px}
  .ui-project{background:#f3ecde;padding:18px;overflow:hidden}.ui-toolbar{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:12px}.ui-toolbar-main{display:flex;align-items:center;gap:14px;flex-wrap:wrap}.ui-task-select{min-width:260px;max-width:520px;border:1px solid #d8ccbc;background:#fff;color:var(--text);border-radius:7px;padding:8px 11px;font:inherit}.ui-switch-hint{color:var(--muted);font-size:13px}.device-capture-bar{display:flex;gap:10px;flex-wrap:wrap;margin:10px 0 7px}.device-capture-state{display:flex;align-items:center;gap:7px;min-width:260px;padding:8px 11px;border:1px solid #dfd5c8;border-radius:8px;background:#fff}.device-capture-state small{color:var(--muted);overflow-wrap:anywhere}.device-capture-state.done{border-color:#c6d9bb;background:#f8fcf6}.device-capture-state.blocked{border-color:#e4c8a1;background:#fffaf1}.ui-project-meta{padding:0 4px 5px}.ui-project-meta h2{margin:7px 0 5px}.pager{gap:7px}.page-counter{font-family:Consolas,monospace;font-weight:700;background:#fff;border:1px solid #ded3c4;border-radius:999px;padding:5px 11px;white-space:nowrap}.ui-stack{position:relative;isolation:isolate;padding:0 10px 12px 0}.ui-stack:before,.ui-stack:after{content:"";position:absolute;inset:12px 0 0 12px;background:#fff9;border:1px solid #e6dccd;border-radius:12px;z-index:-2;box-shadow:0 4px 10px #392e2510}.ui-stack:after{inset:6px 6px 6px 6px;background:#fff;z-index:-1}.ui-slide{position:relative;background:#fff;border:1px solid var(--line);border-radius:12px;padding:20px;margin-top:15px;box-shadow:0 5px 15px #392e2512;cursor:pointer;transform-origin:center top}.ui-slide.ui-enter-next{animation:hmUiNext .34s cubic-bezier(.22,.75,.32,1) both}.ui-slide.ui-enter-prev{animation:hmUiPrev .34s cubic-bezier(.22,.75,.32,1) both}.ui-slide .page-title h2{margin:0 0 4px;border:0;padding:0}.ui-filter-empty{margin-top:15px;padding:34px;border:1px dashed #d8ccbc;border-radius:12px;background:#fff;color:var(--muted);text-align:center}.checkpoint-note{margin:14px 0 18px;border-left-color:#c6b7a4}.checkpoint-note p{margin:8px 0}.capture-grid{display:grid;grid-template-columns:minmax(300px,1fr) auto minmax(300px,1fr);gap:22px;align-items:start;background:#f4eddf;border-radius:13px;padding:16px}.phone-card{min-width:0;background:#fff;border:1px solid var(--line);border-radius:13px;padding:14px;box-shadow:0 2px 7px #392e2512}.phone-card-head{text-align:left;margin-bottom:10px}.phone-card-head h3{font-family:Georgia,"Songti SC",serif;font-size:19px;margin:0}.phone-card-head p{color:var(--muted);font-size:13px;margin:3px 0}.compare-tag{text-align:center;color:#74695e;font-weight:700;font-size:13px;margin-bottom:8px}.compare-tag-after{color:var(--accent)}.phone-shell{position:relative;width:min(370px,100%);height:680px;margin:auto;border:8px solid #1b1b1b;border-radius:34px;background:#1b1b1b;overflow:hidden;box-shadow:0 4px 12px #0002}.phone-notch{position:absolute;z-index:2;left:50%;top:-1px;transform:translateX(-50%);width:112px;height:21px;background:#1b1b1b;border-radius:0 0 12px 12px}.phone-screen{height:100%;overflow:auto;background:#fff;border-radius:25px}.phone-screen img{display:block;width:100%;height:auto;min-height:100%;object-fit:cover;object-position:top}.capture-empty{height:100%;min-height:100%;display:grid;align-content:center;justify-items:center;gap:8px;padding:28px;text-align:center;color:var(--muted);background:linear-gradient(180deg,#fbfaf7,#f5f0e8)}.capture-empty strong{color:#776d62;font-size:16px}.capture-empty span{max-width:240px;font-size:13px;line-height:1.6}.capture-grid>.arrow{align-self:center;font-size:34px;color:#9b8f7e}.ui-slide:focus-visible{outline:3px solid #cc785c66;outline-offset:3px}
  .phone-notch{z-index:9}.phone-image-layer{position:relative;width:100%;min-height:100%}.phone-image-layer img,.capture-stitch canvas{display:block;width:100%;height:auto;min-height:0;object-fit:contain;object-position:top}.capture-stitch{min-height:0}.capture-marker{position:absolute;z-index:8;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:#fff;cursor:crosshair;transition:opacity .14s ease,filter .14s ease,background .14s ease,border-color .14s ease,box-shadow .14s ease}.capture-marker-badge{position:absolute;right:-8px;top:-8px;display:grid;place-items:center;width:22px;height:22px;border:2px solid #fff;border-radius:50%;background:#ad5b49;color:#fff;font:700 11px/18px "Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 1px 5px #0009;transition:transform .16s ease,background .16s ease,box-shadow .16s ease}.capture-marker:hover,.capture-marker:focus-visible,.capture-marker.marker-peer-active{background:#cc785c33;border-color:transparent;box-shadow:inset 0 0 0 2px var(--accent),0 8px 22px #a9583e38;outline:0}.capture-marker:hover .capture-marker-badge,.capture-marker:focus-visible .capture-marker-badge,.capture-marker.marker-peer-active .capture-marker-badge{transform:scale(1.18);background:#ef7956;box-shadow:0 0 0 4px #ef795655,0 2px 7px #0008}.ui-slide.marker-linking [data-marker]{transition:opacity .14s ease,filter .14s ease,background .14s ease,border-color .14s ease,box-shadow .14s ease}.ui-slide.marker-linking [data-marker]:not(.marker-peer-active){opacity:.34;filter:grayscale(.45)}.capture-legend-row{cursor:default}.capture-legend-row.marker-peer-active,.capture-legend-row:focus-visible{opacity:1!important;filter:none!important;border-color:var(--accent);background:#fff8f3;box-shadow:0 0 0 3px #cc785c29,0 6px 16px #a9583e1f;outline:0}.capture-legend-row.marker-peer-active .capture-legend-no,.capture-legend-row:focus-visible .capture-legend-no{background:#ef7956;transform:scale(1.08)}
  .scenario-graph{position:relative;display:flex;align-items:flex-start;gap:44px;margin:16px 0 28px;padding:6px 0 28px;min-height:430px}
  .graph-lines{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0}
  .graph-col{position:relative;z-index:1}.graph-col-spec,.graph-col-scenario{width:250px;flex:0 0 250px}.graph-col-feature{flex:1;min-width:360px}
  .scenario-group{display:flex;flex-direction:column;gap:12px}.scenario-group[hidden],.graph-feature-panel[hidden],.graph-col[hidden]{display:none!important}
  .drill-card{display:block;width:100%;border:2px solid transparent;background:#fff;color:var(--text);border-radius:10px;padding:15px 17px;margin:0 0 12px;text-align:left;font:inherit;cursor:pointer;box-shadow:0 2px 6px #30271f12;transition:border-color .15s,transform .15s,box-shadow .15s}
  .drill-card:hover{transform:translateY(-1px);box-shadow:0 5px 14px #30271f18}.drill-card.is-active{border-color:var(--accent);box-shadow:0 4px 12px #cc785c24}
  .drill-card span{display:block}.drill-card-title{font-family:Georgia,"Songti SC",serif;font-size:17px;font-weight:700;line-height:1.25}.drill-card-sub,.drill-card-count{color:var(--muted);font-size:13px;line-height:1.45;margin-top:6px}.mini-progress{height:5px;border-radius:5px;background:#eee8dd;margin-top:10px;overflow:hidden}.mini-progress i{display:block;height:100%;background:var(--green);border-radius:inherit}
  .graph-feature-panel{background:#fff;border:1px solid var(--line);border-radius:10px;padding:18px 20px;box-shadow:0 2px 6px #30271f12}.graph-feature-title{font-family:Georgia,"Songti SC",serif;font-size:21px;margin:0 0 13px}.scenario-intro,.scenario-logic{border:1px solid var(--line);border-radius:9px;background:#fcfaf6;padding:15px 17px;margin-top:13px}.scenario-intro h4,.scenario-logic h4{font-size:17px;margin:0 0 12px}.scenario-intro strong{display:block;margin-top:10px;color:#766b60}.scenario-intro p{margin:5px 0}.scenario-steps{white-space:pre-line;line-height:1.7}.scenario-note{color:var(--muted)}.graph-feature-empty,.stage-empty{padding:18px;color:var(--muted);background:#f4efe7;border-left:4px solid #b9ae9f;border-radius:8px}
  .logic-project{margin-top:18px}.logic-spec{padding:0;background:transparent;border:0;border-bottom:1px solid var(--line);border-radius:0;margin:0}.logic-spec>summary{align-items:center;padding:17px 8px;font-size:18px}.logic-spec[open]>summary{border-bottom:1px solid var(--line)}.logic-headline{display:flex;align-items:center;gap:2px;color:var(--green);font-size:13px}.logic-headline b{margin-left:10px}.stage-strip{margin:16px 8px}.stage-strip>div{padding:8px 11px}
  .stage-report{padding:15px 8px}.stage-report>summary{align-items:center}.stage-report>summary strong{font-size:16px}.report-card{margin-top:12px;border:1px solid var(--line);border-radius:9px;background:#fcfaf6;padding:16px 18px}.report-card h4{margin:0 0 13px;font-size:17px}.report-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 24px}.report-row{display:grid;grid-template-columns:110px minmax(0,1fr);gap:12px;padding:8px 0;border-bottom:1px solid #eee7dc}.report-row span{color:var(--muted)}.report-row strong{font-weight:500;overflow-wrap:anywhere}.report-source{display:flex;gap:12px;margin-top:14px;padding-top:12px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);overflow-wrap:anywhere}.report-source strong{color:#766b60;flex:none}.report-prose p{margin:6px 0}
  .footer{border-top:1px solid var(--line);padding-top:18px}

  /* Python dashboard parity: preserve the original information density and
     visual hierarchy while keeping all values generated by the Node reader. */
  .overall{grid-template-columns:minmax(420px,1fr) 150px;justify-content:start;max-width:none;min-height:178px}.overall>div:first-child{max-width:650px}.overall>div:first-child p{max-width:560px;color:#786e63;line-height:1.75}.overall .ring{justify-self:start}
  .section-heading{margin-top:26px}.section-heading h2{margin-bottom:0}.section-heading p{margin:8px 0 17px;color:var(--muted)}
  .step-grid article{display:flex;flex-direction:column;align-items:center;min-height:300px}.step-grid article>p{min-height:64px;max-width:94%;line-height:1.6}.step-grid .outline{margin-top:auto}
  .step-ledger{width:100%;margin:4px 0 7px;text-align:left;border-top:1px solid var(--line)}.step-ledger:empty{display:none}.step-ledger-row{display:flex;justify-content:space-between;gap:12px;padding:7px 2px;border-bottom:1px solid #eee8df;font-size:12px}.step-ledger-row strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.step-ledger-row span{color:var(--muted);text-align:right;white-space:nowrap}
  .badge.done{background:var(--green)!important;color:#fff!important}.badge.in_progress{background:var(--amber)!important;color:#fff!important}.badge.blocked{background:var(--red)!important;color:#fff!important}.badge.skipped,.badge.not_started{background:#eee9df!important;color:#746c61!important}
  .scenario-confirm{float:right!important;display:inline-flex!important;width:auto!important;margin:-5px -7px 7px 8px!important;padding:3px 9px!important;border:1px solid #e5dacb;border-radius:999px;color:#8e806e!important;background:#f6f1e9;font-size:11px!important;font-family:"Segoe UI","Microsoft YaHei",sans-serif!important;font-weight:600!important}.graph-feature-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:14px}.graph-feature-heading .scenario-confirm{float:none!important;flex:none;margin:0!important}.scenario-evidence{margin-top:12px}.scenario-evidence .stage-report{padding:11px 0}.scenario-evidence .report-card{max-height:440px;overflow:auto}
  .scenario-build-record{border-top:1px solid var(--line);padding:15px 0}.scenario-build-record:first-child{border-top:0}.scenario-build-head{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:baseline;gap:9px;padding:0 2px}.scenario-stage-heading{display:flex;align-items:baseline;gap:8px;min-width:0;flex-wrap:wrap}.scenario-stage-dot{align-self:center;width:10px;height:10px;border-radius:50%;background:var(--gray)}.scenario-stage-dot.done{background:var(--green)}.scenario-stage-dot.in_progress{background:var(--amber)}.scenario-stage-dot.blocked{background:var(--red)}.scenario-stage-status{font-size:13px;white-space:nowrap;color:var(--gray)}.scenario-stage-status.done{color:var(--green)}.scenario-stage-status.in_progress{color:var(--amber)}.scenario-stage-status.blocked{color:var(--red)}.scenario-substage-note{margin:3px 0 10px;padding-left:21px;color:var(--muted);font-size:13px;line-height:1.5}.scenario-build-artifact{font-family:Consolas,"SFMono-Regular",monospace;font-size:12px;line-height:1.55;color:#4d463f;margin:4px 0;overflow-wrap:anywhere}.scenario-stage3-empty{margin-top:10px;padding:13px 15px;border-left:4px solid #b9ae9f;border-radius:8px;background:#f4efe7;color:#81776b}.scenario-build-record .scenario-inline-detail,.scenario-build-record .scenario-inline-spec{max-height:none;overflow:visible}.scenario-build-record .scenario-inline-row{overflow-wrap:anywhere}.scenario-build-record .scenario-inline-evidence-title:not(:first-child){border-top:1px solid var(--line);margin-top:11px;padding-top:10px}
  .logic-progress-list{margin-top:22px;border-top:1px solid #d9c7aa}.logic-progress-spec{border-bottom:1px solid #d9c7aa;padding:0 8px}.logic-progress-spec>summary{display:flex;align-items:center;justify-content:space-between;gap:18px;list-style:none;cursor:pointer;padding:22px 2px}.logic-progress-spec>summary::-webkit-details-marker{display:none}.logic-progress-summary{display:flex;align-items:center;gap:14px;min-width:0;flex-wrap:wrap}.logic-progress-summary>strong{font-family:Georgia,"Songti SC",serif;font-size:19px}.logic-progress-segments{display:flex;gap:4px}.logic-progress-segments i{display:block;width:28px;height:8px;border-radius:999px;background:var(--gray)}.logic-progress-segments i.done{background:var(--green)}.logic-progress-segments i.in_progress{background:var(--amber)}.logic-progress-segments i.blocked{background:var(--red)}.logic-progress-headline{font-size:13px;font-weight:700;color:var(--green)}.logic-progress-headline.blocked{color:var(--red)}.logic-progress-body{padding:0 0 20px}.logic-progress-stage{padding:0;border-top:1px solid var(--line)}.logic-progress-stage>summary{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:15px 2px;list-style:none;cursor:pointer}.logic-progress-stage>summary::-webkit-details-marker{display:none}.logic-progress-stage>summary>span{display:flex;align-items:center;gap:9px}.logic-progress-stage>summary strong{font-size:16px}.logic-stage-chevron{display:inline-block;color:#9a8e80;font-style:normal;transition:transform .16s ease}.logic-progress-stage[open] .logic-stage-chevron{transform:rotate(180deg)}.logic-progress-stage-body{padding:0 0 18px}.logic-progress-card{border:1px solid var(--line);border-radius:9px;background:#faf7f1;padding:16px 18px}.logic-progress-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px}.logic-progress-card-head>span{display:flex;align-items:center;gap:9px}.logic-progress-card-metrics{display:grid!important;justify-items:end;gap:5px!important}.logic-progress-card-metrics>span{display:flex;align-items:center;gap:7px}.logic-progress-substeps{margin-top:13px;padding-top:4px;border-top:1px dashed #ddd2c4}.logic-progress-substep{display:flex;align-items:center;gap:9px;padding:10px 2px;border-top:1px solid #e9e1d6;color:#514940}.logic-progress-substep:first-child{border-top:0}.logic-progress-substep strong{font-size:14px}.logic-progress-substep-status{font-size:13px;font-weight:700;color:var(--gray)}.logic-progress-substep-status.done{color:var(--green)}.logic-progress-substep-status.in_progress{color:var(--amber)}.logic-progress-substep-status.blocked{color:var(--red)}.logic-progress-substep-status.skipped{color:#8c8174}.logic-progress-substeps-empty{margin-top:13px;padding:12px 2px 1px;border-top:1px dashed #ddd2c4;color:var(--muted);font-size:13px}.logic-stage-evidence{margin-top:15px;padding-top:15px;border-top:1px dashed #d8ccbc}.logic-stage-evidence-title{display:flex;align-items:baseline;justify-content:space-between;gap:14px;margin-bottom:10px}.logic-stage-evidence-title span{color:var(--muted);font-size:12px}.logic-scenario-record{border:1px solid var(--line);border-radius:8px;background:#fff;margin-top:8px;overflow:hidden}.logic-scenario-record>summary{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:11px 13px;cursor:pointer;list-style:none}.logic-scenario-record>summary::-webkit-details-marker{display:none}.logic-scenario-record>summary>span:first-child{min-width:0}.logic-scenario-record>summary strong,.logic-scenario-record>summary small{display:block}.logic-scenario-record>summary small{margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.logic-scenario-record-body{padding:0 13px 7px;border-top:1px solid var(--line)}.logic-scenario-record-body .scenario-build-record{padding-bottom:8px}
  .logic-review-overview{margin-bottom:14px}.logic-review-round{margin-top:14px;border:1px solid #ded3c5;border-radius:9px;background:#fff;padding:15px}.logic-review-round-head{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;padding-bottom:12px;border-bottom:1px solid var(--line)}.logic-review-round-head>div{display:flex;align-items:baseline;gap:11px;flex-wrap:wrap}.logic-review-round-head>div>strong{font-size:15px}.logic-review-round-head>div>span{color:#776c60;font-size:13px}.logic-review-round-head>small{max-width:48%;text-align:right;overflow-wrap:anywhere}.logic-review-metrics{display:grid;grid-template-columns:repeat(6,minmax(88px,1fr));gap:8px;margin:12px 0}.logic-review-metric{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;border:1px solid var(--line);border-left:4px solid var(--gray);border-radius:7px;background:#faf8f3;padding:8px 10px}.logic-review-metric span{color:#766b60;font-size:11px;overflow-wrap:anywhere}.logic-review-metric strong{font-size:16px}.logic-review-metric.done{border-left-color:var(--green)}.logic-review-metric.in_progress{border-left-color:var(--amber)}.logic-review-metric.runtime{border-left-color:#5f82a8}.logic-review-metric.blocked{border-left-color:var(--red)}.logic-review-scenarios{margin-top:13px}.logic-review-scenarios-title{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:7px}.logic-review-scenarios-title strong{font-size:13px}.logic-review-scenarios-title span{color:var(--muted);font-size:11px}.logic-review-scenario{border:1px solid var(--line);border-radius:8px;background:#fcfaf6;margin-top:7px;overflow:hidden}.logic-review-scenario>summary{display:grid;grid-template-columns:28px minmax(0,1fr) auto 14px;align-items:center;gap:10px;padding:11px 12px;list-style:none;cursor:pointer}.logic-review-scenario>summary::-webkit-details-marker{display:none}.logic-review-scenario-index{display:grid;place-items:center;width:25px;height:25px;border-radius:50%;background:#eee7dc;color:#6d6257;font-size:11px;font-weight:800}.logic-review-scenario[data-review-status="done"] .logic-review-scenario-index{background:#e7f0e1;color:#557744}.logic-review-scenario[data-review-status="in_progress"] .logic-review-scenario-index{background:#f7e9c9;color:#946516}.logic-review-scenario[data-review-status="blocked"] .logic-review-scenario-index{background:#f3deda;color:#93483f}.logic-review-scenario-copy{min-width:0}.logic-review-scenario-copy strong,.logic-review-scenario-copy small{display:block}.logic-review-scenario-copy strong{font-size:13px}.logic-review-scenario-copy small{margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px}.logic-review-scenario-chevron{color:#9a8e80;font-style:normal;transition:transform .16s ease}.logic-review-scenario[open] .logic-review-scenario-chevron{transform:rotate(180deg)}.logic-review-scenario-body,.logic-review-scenario-empty{padding:12px 14px 14px;border-top:1px solid var(--line)}.logic-review-scenario-empty{color:var(--muted);font-size:12px}.logic-review-summary-rows{padding:9px 11px;border:1px solid #e7ded1;border-radius:7px;background:#fff}.logic-review-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:10px}.logic-review-field{display:grid;grid-template-columns:92px minmax(0,1fr);gap:9px;padding:9px 10px;border:1px solid var(--line);border-radius:7px;background:#fff;font-size:12px}.logic-review-field strong{color:#776b60}.logic-review-field span{overflow-wrap:anywhere}.logic-review-detail-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;margin-top:10px}.logic-review-detail-section{min-width:0;border:1px solid var(--line);border-radius:7px;background:#fff;padding:11px 12px}.logic-review-detail-section h5{margin:0 0 7px;color:#6e6257;font-size:12px}.logic-review-detail-section ul{margin:0;padding-left:17px}.logic-review-detail-section li{margin:4px 0;color:#514940;font-size:12px;line-height:1.55;overflow-wrap:anywhere}

  .utg-wave-card{margin-top:9px;border:1px solid var(--line);border-radius:8px;background:#fff;padding:12px 14px}.utg-wave-head{display:flex;justify-content:space-between;gap:16px;align-items:baseline;padding-bottom:8px;border-bottom:1px dashed #e4dace}.utg-wave-head span{color:var(--muted);font-size:12px;text-align:right}.utg-stage-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:11px}.utg-stage-metrics span{display:flex;justify-content:space-between;gap:8px;border:1px solid var(--line);border-radius:7px;background:#fff;padding:9px 10px;color:#776c60;font-size:12px}.utg-stage-metrics strong{color:var(--text);font-size:15px}.utg-ledger-row{margin-top:7px;border:1px solid var(--line);border-radius:8px;background:#fff;overflow:hidden}.utg-ledger-row>summary{display:flex;justify-content:space-between;gap:14px;align-items:center;padding:10px 12px;cursor:pointer;list-style:none}.utg-ledger-row>summary::-webkit-details-marker{display:none}.utg-ledger-row>summary strong,.utg-ledger-row>summary small{display:block}.utg-ledger-row>summary small{margin-top:3px}.utg-ledger-body{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px 18px;padding:11px 13px;border-top:1px solid var(--line);font-size:12px;overflow-wrap:anywhere}.utg-files-title{margin-top:13px!important}
  .utg-round-list{margin-top:15px}.utg-round{margin-top:10px;border:1px solid #d9cdbd;border-radius:9px;background:#fff;overflow:hidden}.utg-round>summary,.utg-round-step>summary{display:flex;align-items:center;justify-content:space-between;gap:16px;cursor:pointer;list-style:none}.utg-round>summary::-webkit-details-marker,.utg-round-step>summary::-webkit-details-marker{display:none}.utg-round>summary{padding:13px 15px;background:#f9f5ef}.utg-round>summary>span:first-child strong,.utg-round>summary>span:first-child small,.utg-round-step>summary>span:first-child strong,.utg-round-step>summary>span:first-child small{display:block}.utg-round>summary small,.utg-round-step>summary small{margin-top:3px}.utg-round-body{padding:10px 13px 14px;border-top:1px solid var(--line)}.utg-round-step{margin-top:8px;border:1px solid var(--line);border-radius:8px;background:#fcfaf6;overflow:hidden}.utg-round-step>summary{padding:11px 13px}.utg-round-step-body{padding:11px 13px 13px;border-top:1px solid var(--line)}.utg-terminal-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin-bottom:10px}.utg-terminal-grid span{padding:8px;border:1px solid var(--line);border-radius:7px;background:#fff;color:#817568;text-align:center;font:700 11px Consolas,monospace}.utg-terminal-grid span.done{color:var(--green);border-color:#cbdcbe}.utg-terminal-grid span.blocked{color:var(--red);border-color:#e4bcb5}.utg-wave .logic-progress-card-head>span:first-child{max-width:68%;overflow-wrap:anywhere}
  .utg-phase>summary>span:first-child{min-width:0;flex-wrap:wrap}.utg-phase>summary>span:first-child small{flex-basis:100%;margin-left:17px;color:var(--muted)}.utg-phase-copy{color:#655b50;line-height:1.65;margin-bottom:10px}.utg-phase-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;margin-bottom:11px}.utg-phase-metrics span{display:flex;justify-content:space-between;gap:8px;border:1px solid var(--line);border-radius:8px;background:#fff;padding:10px 12px;color:#776c60}.utg-phase-metrics strong{color:var(--text);font-size:17px}.utg-wave-plan-row,.utg-preflight-row{display:flex;align-items:center;justify-content:space-between;gap:18px;border-top:1px solid var(--line);padding:11px 2px}.utg-wave-plan-row:first-of-type,.utg-preflight-row:first-child{margin-top:12px}.utg-wave-plan-row span strong,.utg-wave-plan-row span small,.utg-preflight-row span strong,.utg-preflight-row span small{display:block}.utg-wave-plan-row span small,.utg-preflight-row span small{margin-top:4px}.utg-wave-plan-row>small{max-width:36%;text-align:right}.utg-phase .scenario-build-artifact{margin-top:8px}

  /* UI migration parity: one page per stack card, with source-backed diff,
     interaction legend and Spec association next to the phone previews. */
  .ui-title-jump{display:flex;align-items:center;gap:6px}.ui-title-jump input{width:250px;border:1px solid #d8ccbc;background:#fff;color:var(--text);border-radius:7px;padding:8px 11px;font:inherit}.ui-title-jump .outline{margin:0}.ui-title-jump input.is-invalid{border-color:var(--red);animation:hmShake .28s ease}.ui-pending-filter{display:inline-flex;align-items:center;gap:5px;color:#62584e;font-size:13px;white-space:nowrap}.ui-pending-filter input{accent-color:var(--accent)}
  .ui-page-summary{display:grid;grid-template-columns:1.05fr 1.35fr 1fr;gap:12px;margin:14px 0 18px}.ui-summary-block{min-width:0;border:1px solid var(--line);background:#faf8f3;border-radius:9px;padding:13px 14px}.ui-summary-block>strong,.ui-summary-block>small{display:block;overflow-wrap:anywhere}.ui-summary-block>strong{margin:5px 0}.ui-summary-label{display:block;color:#8a7d70;font-size:12px;font-weight:800;letter-spacing:.05em}.ui-summary-block .badge{margin-top:8px}.ui-spec-chips{display:flex;flex-wrap:wrap;gap:7px;margin-top:7px}.ui-spec-chip{display:block;border:1px solid #dfd3c4;background:#fff;border-radius:7px;padding:7px 9px}.ui-spec-chip b,.ui-spec-chip small{display:block}.ui-spec-chip small{margin-top:3px}
  .capture-grid{grid-template-columns:minmax(500px,1fr) auto minmax(500px,1fr)}.phone-body-row{display:grid;grid-template-columns:minmax(250px,320px) minmax(165px,1fr);gap:14px;align-items:start}.phone-body-row .phone-shell{width:100%}.capture-legend{text-align:left;position:static;height:680px;padding:1px 0 0 14px;border-left:1px dashed #d8ccbc;background:transparent;overflow:auto}.capture-legend h4{margin:0 0 4px;font:700 15px Georgia,"Songti SC",serif}.capture-legend>p{margin:0 0 10px;color:var(--muted);font-size:12px;line-height:1.5}.capture-legend-list{display:flex;flex-direction:column;gap:7px}.capture-legend-row{display:grid;grid-template-columns:24px minmax(0,1fr);gap:3px 7px;align-items:start;padding:8px;border:1px solid var(--line);border-radius:7px;background:#faf8f3}.capture-legend-no{grid-row:1/3;display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:#ad5b49;color:#fff;font-size:11px;font-weight:800}.capture-legend-label{font-size:12px;line-height:1.4;overflow-wrap:anywhere}.capture-legend-state{font-size:11px;font-weight:700}.capture-legend-state.matched{color:#557744}.capture-legend-state.missing{color:#946516}.capture-legend-empty{padding:18px 8px;color:var(--muted);font-size:12px;text-align:center;border:1px dashed var(--line);border-radius:7px}
  .page-features{margin-top:14px;padding-top:12px;border-top:1px dashed #d8ccbc}.page-features-label,.page-features-empty{display:block;color:#7e7266;font-size:12px;line-height:1.55}.page-feature-chip{display:grid;grid-template-columns:9px minmax(0,1fr);gap:7px;align-items:start;margin-top:7px;padding:8px;border:1px solid var(--line);border-radius:7px;background:#fff}.page-feature-chip .dot{width:8px;height:8px;margin:5px 0 0}.page-feature-chip b,.page-feature-chip small{display:block}.page-feature-chip b{font-size:12px;line-height:1.45}.page-feature-chip small{margin-top:2px;font-size:11px}.page-feature-chip.done{border-color:#cbdcbe}.page-feature-chip.in_progress{border-color:#ead19c}.page-feature-chip.blocked{border-color:#e4bcb5}

  /* Spec graph parity: exactly one Spec owns the visible scenario list and
     detail panel, so scenarios from different Specs can never be mixed. */
  .scenario-group{margin-bottom:18px}.scenario-group-label{margin:0 0 8px;padding:0 4px;color:#8a7d70;font-size:12px;font-weight:800;line-height:1.45}.card-hint{margin-top:8px;color:#a19384;font-size:11px;line-height:1.4}
  .scenario-shared-divider{display:flex;align-items:baseline;gap:10px;margin:7px 0 0;padding:11px 2px 8px;border-top:1px dashed #d8ccbc;color:#786d61}.scenario-shared-divider strong{flex:none;font-size:13px;color:#665b50}.scenario-shared-divider span{font-size:12px;color:var(--muted);line-height:1.5}

  /* Motion system carried over from the original dashboard.  Keep it subtle:
     motion explains state changes, while the evidence and progress values stay
     entirely source-backed. */
  @property --p{syntax:"<angle>";inherits:false;initial-value:0deg}
  @keyframes hmPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.42;transform:scale(.72)}}
  @keyframes hmShellEnter{from{opacity:0;transform:translateY(14px) scale(.988)}to{opacity:1;transform:none}}
  @keyframes hmTabIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  @keyframes hmStepPanelIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
  @keyframes hmEnter{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  @keyframes hmRingFill{from{--p:0deg}}
  @keyframes hmLineDraw{from{stroke-dashoffset:1;opacity:.18}to{stroke-dashoffset:0;opacity:1}}
  @keyframes hmDetailsReveal{from{opacity:0;transform:translateY(-5px)}to{opacity:1;transform:none}}
  @keyframes hmProgressGrow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
  @keyframes hmUiNext{from{opacity:0;transform:translateX(42px) rotate(.35deg) scale(.992)}to{opacity:1;transform:none}}
  @keyframes hmUiPrev{from{opacity:0;transform:translateX(-42px) rotate(-.35deg) scale(.992)}to{opacity:1;transform:none}}
  @keyframes hmShake{0%,100%{transform:translateX(0)}30%{transform:translateX(-5px)}70%{transform:translateX(5px)}}
  .layout{animation:hmShellEnter .55s cubic-bezier(.22,.75,.32,1) both}
  .live{display:inline-flex;align-items:center;gap:6px}.live-dot{width:6px;height:6px;border-radius:50%;background:var(--green);animation:hmPulse 1.8s ease-in-out infinite}
  .tab.active{animation:hmTabIn .28s ease both}
  .step-grid>.card{animation:hmStepPanelIn .42s cubic-bezier(.2,.7,.3,1) both;transition:transform .18s ease,box-shadow .18s ease,border-color .18s ease}
  .step-grid>.card:nth-child(2){animation-delay:.055s}.step-grid>.card:nth-child(3){animation-delay:.11s}
  .step-grid>.card:hover{transform:translateY(-3px);box-shadow:0 8px 22px #392e2516;border-color:#ded2c5}
  .progress-grid>.card,.consumption{animation:hmEnter .36s ease both}
  .progress-grid>.card:nth-child(2){animation-delay:.045s}.progress-grid>.card:nth-child(3){animation-delay:.09s}
  .ring{animation:hmRingFill .8s cubic-bezier(.22,.75,.32,1) both}
  .mini-progress i{transform-origin:left center;animation:hmProgressGrow .55s cubic-bezier(.22,.75,.32,1) both}
  nav button{transition:background .18s ease,color .18s ease,box-shadow .18s ease,transform .18s ease}
  nav button:hover{transform:translateX(3px)}nav button svg{transition:transform .22s ease}nav button:hover svg{transform:scale(1.08)}
  .outline{transition:background .16s ease,color .16s ease,transform .16s ease,box-shadow .16s ease}.outline:hover{background:var(--accent);color:#fff;transform:translateY(-1px);box-shadow:0 4px 10px #cc785c22}.outline:active{transform:translateY(0) scale(.98)}
  .scenario-node:not([hidden]),.graph-feature-panel:not([hidden]),.ui-slide:not([hidden]){animation:hmEnter .3s ease both}
  .graph-line{fill:none;stroke-dasharray:1;stroke-dashoffset:0;animation:hmLineDraw .5s cubic-bezier(.22,.75,.32,1) both}
  details[open]>*:not(summary){animation:hmDetailsReveal .24s ease both}
  summary{transition:background .15s ease,color .15s ease}summary:hover{background:#f7f2eb}
  .kinetic-text{display:inline-flex;flex-wrap:wrap}.kinetic-text>span{display:inline-block;transition:font-weight .3s ease,color .3s ease,transform .3s ease,-webkit-text-stroke-color .3s ease;-webkit-text-stroke-width:.015em;-webkit-text-stroke-color:transparent}.kinetic-text>span:hover{font-weight:900;color:var(--accent);transform:translateY(-1px);-webkit-text-stroke-color:var(--accent)}.kinetic-text>span.is-near{font-weight:600;color:#9c6958}
  .hm-reenter{animation:hmEnter .3s ease both!important}
  @media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.layout,.tab.active,.step-grid>.card,.progress-grid>.card,.consumption,.ring,.mini-progress i,.scenario-node,.graph-feature-panel,.ui-slide,.graph-line,details[open]>*:not(summary),.live-dot,.hm-reenter{animation:none!important}*,*::before,*::after{transition-duration:.01ms!important;animation-duration:.01ms!important;animation-iteration-count:1!important}}
  @media(max-width:1250px){.scenario-graph{gap:18px}.graph-col-spec,.graph-col-scenario{width:220px;flex-basis:220px}.report-grid{grid-template-columns:1fr}.logic-review-metrics{grid-template-columns:repeat(3,minmax(88px,1fr))}}
  @media(max-width:1450px){.capture-grid{grid-template-columns:1fr}.capture-grid>.arrow{transform:rotate(90deg);justify-self:center}.phone-card{max-width:760px;width:100%;justify-self:center}}
  @media(max-width:1250px){.phone-shell,.capture-legend{height:640px}.ui-page-summary{grid-template-columns:1fr 1fr}.ui-summary-block:last-child{grid-column:1/-1}}
  @media(max-width:900px){.layout{grid-template-columns:1fr}.scenario-graph{display:grid;grid-template-columns:1fr}.graph-col-spec,.graph-col-scenario,.graph-col-feature{width:auto;min-width:0}.overall{grid-template-columns:1fr;text-align:center}.overall .ring{justify-self:center}.ui-task-select,.ui-title-jump,.ui-title-jump input{min-width:0;width:100%}.ui-toolbar-main{width:100%}.ui-page-summary{grid-template-columns:1fr}.ui-summary-block:last-child{grid-column:auto}.phone-body-row{grid-template-columns:1fr}.capture-legend{height:auto;max-height:320px;border-left:0;border-top:1px dashed #d8ccbc;padding:12px 0 0}.step-ledger-row{display:block}.step-ledger-row span{display:block;text-align:left;margin-top:3px;white-space:normal}.logic-review-round-head{display:block}.logic-review-round-head>small{display:block;max-width:none;text-align:left;margin-top:5px}.logic-review-metrics{grid-template-columns:repeat(2,minmax(88px,1fr))}.logic-review-fields,.logic-review-detail-grid{grid-template-columns:1fr}.logic-review-scenario>summary{grid-template-columns:28px minmax(0,1fr) 14px}.logic-review-scenario>summary>.badge{grid-column:2;justify-self:start}.logic-review-scenario-chevron{grid-column:3;grid-row:1}}
  </style></head><body><div class="layout"><aside><div class="brand"><b class="logo">HT</b><div>HomeTrans<span>转换看板</span></div></div><nav><button data-tab="overview"><svg viewBox="0 0 24 24"><rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><rect x="14" y="14" width="6" height="6"/></svg><span>总览</span></button><button data-tab="architecture"><svg viewBox="0 0 24 24"><path d="m12 3 8 4-8 4-8-4 8-4Z"/><path d="m4 12 8 4 8-4M4 17l8 4 8-4"/></svg><span>架构生成</span></button><button data-tab="ui"><svg viewBox="0 0 24 24"><rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M10 18.5h4"/></svg><span>UI界面迁移</span></button><button data-tab="spec"><svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 12h4c3 0 3-6 6-6M11 12c3 0 3 6 6 6"/></svg><span>需求规格生成</span></button><button data-tab="logic"><svg viewBox="0 0 24 24"><path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 4l-4 16"/></svg><span>逻辑代码转换</span></button></nav></aside><main><header class="top"><h1>HomeTrans 转换看板</h1><p><span class="live"><i class="live-dot"></i>实时 · 30 秒自动刷新</span>生成时间：${escapeHtml(generated)}（自动刷新只重新扫描磁盘产物；设备截图只在启动看板命令时采集一次）</p>${contractHtml}</header>${renderOverview(projects, usages, arch)}${renderArchitecture(arch)}${renderUi(projects)}${renderSpec(projects)}${renderLogic(projects)}<div class="footer">所有状态均来自当前磁盘产物；缺少权威字段时显示未记录及原因，不使用文件时间或相邻指标补值。</div></main></div>
  <script>
  const tabKey='hmos-dashboard-node-tab', scrollKey='hmos-dashboard-scroll', openKey='hmos-dashboard-open', sceneKey='hmos-dashboard-scene', uiPageKey='hmos-dashboard-ui-page';
  function replay(node){if(!node)return;node.classList.remove('hm-reenter');void node.offsetWidth;node.classList.add('hm-reenter')}
  function kinetic(node){if(!node||node.dataset.kinetic)return;const label=node.textContent;node.dataset.kinetic='1';node.classList.add('kinetic-text');node.setAttribute('aria-label',label);node.innerHTML=[...label].map((char)=>'<span aria-hidden="true">'+(char===' '?'&nbsp;':char)+'</span>').join('');const chars=[...node.children];chars.forEach((char,index)=>{char.addEventListener('mouseenter',()=>{chars[index-1]?.classList.add('is-near');chars[index+1]?.classList.add('is-near')});char.addEventListener('mouseleave',()=>chars.forEach((item)=>item.classList.remove('is-near')))})}
  document.querySelectorAll('.top h1,nav button>span').forEach(kinetic);
  function framePixels(img,width,height){const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(img,0,0,width,height);return {canvas,ctx,data:ctx.getImageData(0,0,width,height).data}}
  function clampRegion(region,width,height){const left=Math.max(0,Math.min(width,Number(region?.left)||0)),top=Math.max(0,Math.min(height,Number(region?.top)||0)),right=Math.max(left,Math.min(width,Number(region?.right)||width)),bottom=Math.max(top,Math.min(height,Number(region?.bottom)||height));return {left,top,right,bottom,area:(right-left)*(bottom-top)}}
  function regionDifference(a,b,region,width){const xs=Math.max(2,Math.floor((region.right-region.left)/48)),ys=Math.max(2,Math.floor((region.bottom-region.top)/90));let error=0,count=0;for(let y=region.top;y<region.bottom;y+=ys){for(let x=region.left;x<region.right;x+=xs){const p=(Math.floor(y)*width+Math.floor(x))*4;error+=Math.abs(a.data[p]-b.data[p])+Math.abs(a.data[p+1]-b.data[p+1])+Math.abs(a.data[p+2]-b.data[p+2]);count+=3}}return error/Math.max(1,count)}
  function sameRegion(a,b){return Math.abs(a.left-b.left)<12&&Math.abs(a.top-b.top)<12&&Math.abs(a.right-b.right)<12&&Math.abs(a.bottom-b.bottom)<12}
  function activeScrollRegion(prev,next,prevRegions,nextRegions,width,height){const fallback={left:0,top:0,right:width,bottom:height,area:width*height};const stable=nextRegions.map((item)=>clampRegion(item,width,height)).filter((item)=>prevRegions.map((old)=>clampRegion(old,width,height)).some((old)=>sameRegion(old,item))).map((item)=>({item,diff:regionDifference(prev,next,item,width)})).filter((row)=>row.diff>2.2).sort((a,b)=>a.item.area-b.item.area);if(stable.length)return stable[0].item;const outer=nextRegions.map((item)=>clampRegion(item,width,height)).sort((a,b)=>b.area-a.area)[0];return outer||fallback}
  function regionOverlap(prev,next,region,width){const h=Math.floor(region.bottom-region.top),w=Math.floor(region.right-region.left),lo=Math.max(8,Math.floor(h*.08)),hi=Math.max(lo+1,Math.floor(h*.94)),candidateStep=Math.max(1,Math.floor(h/260)),xStep=Math.max(3,Math.floor(w/52));let best=0,bestScore=Infinity;for(let overlap=lo;overlap<=hi;overlap+=candidateStep){const yStep=Math.max(2,Math.floor(overlap/42));let error=0,count=0;for(let y=0;y<overlap;y+=yStep){const py=Math.floor(region.bottom-overlap+y),ny=Math.floor(region.top+y);for(let x=Math.floor(region.left);x<region.right;x+=xStep){const p=(py*width+x)*4,n=(ny*width+x)*4;error+=Math.abs(prev.data[p]-next.data[n])+Math.abs(prev.data[p+1]-next.data[n+1])+Math.abs(prev.data[p+2]-next.data[n+2]);count+=3}}const score=error/Math.max(1,count);if(score<bestScore){bestScore=score;best=overlap}}return bestScore<38?best:0}
  ${stitchOverlapDecision.toString()}
  ${nestedStitchBoundary.toString()}
  async function stitchCapture(box){
    const imgs=[...box.querySelectorAll('[data-stitch-frame]')];
    await Promise.all(imgs.map((img)=>img.complete&&img.naturalWidth?Promise.resolve():img.decode().catch(()=>{})));
    const valid=imgs.filter((img)=>img.naturalWidth&&img.naturalHeight);
    if(valid.length<2)return;
    const width=Math.min(...valid.map((img)=>img.naturalWidth)),height=Math.min(...valid.map((img)=>img.naturalHeight));
    const frames=valid.map((img)=>framePixels(img,width,height));
    let regions=[],offsets=[];
    try{regions=JSON.parse(box.dataset.scrollRegions||'[]')}catch{}
    try{offsets=JSON.parse(box.dataset.scrollOffsets||'[]')}catch{}
    while(regions.length<frames.length)regions.push([]);

    const fallback={left:0,top:0,right:width,bottom:height,area:width*height};
    const firstOuter=(regions[0]||[]).map((item)=>clampRegion(item,width,height)).sort((a,b)=>b.area-a.area)[0]||fallback;
    const transitions=[];
    for(let i=1;i<frames.length;i++){
      const region=activeScrollRegion(frames[i-1],frames[i],regions[i-1]||[],regions[i]||[],width,height);
      const diff=regionDifference(frames[i-1],frames[i],region,width);
      if(diff<1.2)continue;
      const regionHeight=region.bottom-region.top;
      const hintedOffset=Number(offsets[i]);
      const hasStructuredRegion=(regions[i]||[]).length>0;
      const overlap=stitchOverlapDecision(hintedOffset,regionHeight,hasStructuredRegion,regionOverlap(frames[i-1],frames[i],region,width));
      const cropTop=Math.min(region.bottom,region.top+overlap);
      const cropHeight=Math.max(0,region.bottom-cropTop);
      if(cropHeight>3)transitions.push({frame:frames[i],top:cropTop,height:cropHeight,region,frameIndex:i});
    }

    const phaseRegions=[firstOuter,...transitions.map((item)=>item.region)];
    const nestedBoundary=nestedStitchBoundary(phaseRegions);
    let segments=transitions.map((item,index)=>({...item,transitionIndex:index}));
    const possibleOuterFooter=height-firstOuter.bottom;
    const useOuterFooter=possibleOuterFooter>2&&possibleOuterFooter<height*.15;
    let baseHeight=useOuterFooter?firstOuter.bottom:height;
    let trailingFooter=useOuterFooter?{frame:frames.at(-1),top:height-possibleOuterFooter,height:possibleOuterFooter}:null;

    if(nestedBoundary){
      const footerTop=Math.max(0,Math.min(height,nestedBoundary.footerTop));
      const previousTransitionIndex=nestedBoundary.previousRegionIndex-1;
      if(previousTransitionIndex<0){
        baseHeight=Math.min(baseHeight,footerTop);
      }else{
        const previous=segments.find((item)=>item.transitionIndex===previousTransitionIndex);
        if(previous){
          const trimmedBottom=Math.min(previous.top+previous.height,footerTop);
          previous.height=Math.max(0,trimmedBottom-previous.top);
        }
      }
      segments=segments.filter((item)=>item.height>3);
      if(footerTop<height-2)trailingFooter={frame:frames.at(-1),top:footerTop,height:height-footerTop};
      else trailingFooter=null;
    }

    const total=baseHeight+segments.reduce((sum,item)=>sum+item.height,0)+(trailingFooter?trailingFooter.height:0);
    const canvas=box.querySelector('canvas');
    canvas.width=width;
    canvas.height=Math.max(1,total);
    const ctx=canvas.getContext('2d');
    let y=0;
    ctx.drawImage(frames[0].canvas,0,0,width,baseHeight,0,y,width,baseHeight);
    y+=baseHeight;
    for(const item of segments){
      ctx.drawImage(item.frame.canvas,0,item.top,width,item.height,0,y,width,item.height);
      y+=item.height;
    }
    if(trailingFooter)ctx.drawImage(trailingFooter.frame.canvas,0,trailingFooter.top,width,trailingFooter.height,0,y,width,trailingFooter.height);
    box.querySelectorAll('.capture-marker').forEach((marker)=>{const ratio=height/Math.max(1,total);marker.style.top=(parseFloat(marker.style.top||'0')*ratio)+'%';marker.style.height=(parseFloat(marker.style.height||'0')*ratio)+'%'});
    box.dataset.stitched='true';
  }
  document.querySelectorAll('[data-capture-stitch]').forEach((box)=>stitchCapture(box));
  function show(id){document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x.id===id));document.querySelectorAll('nav button').forEach(x=>x.classList.toggle('active',x.dataset.tab===id));localStorage.setItem(tabKey,id);window.scrollTo({top:0,left:0,behavior:'auto'})}
  window.show=show;document.querySelectorAll('nav button').forEach(x=>x.onclick=()=>show(x.dataset.tab));show(location.hash.slice(1)||localStorage.getItem(tabKey)||'overview');
  function storedObject(key){try{const value=JSON.parse(localStorage.getItem(key)||'{}');return value&&typeof value==='object'?value:{}}catch{return {}}}
  function detailOpenId(detail,index){const summary=(detail.querySelector(':scope > summary')?.textContent||'').trim();const stage=(detail.closest('.logic-stage-section')?.querySelector(':scope > .logic-stage-title')?.textContent||'').trim();const scene=detail.closest('[data-scene-detail]')?.dataset.sceneDetail||'';return detail.dataset.openKey||detail.id||[detail.closest('.tab')?.id||'page',stage,scene,summary||index].join(':')}
  const savedOpen=storedObject(openKey);document.querySelectorAll('details').forEach((d,i)=>{const id=detailOpenId(d,i);if(Object.prototype.hasOwnProperty.call(savedOpen,id))d.open=Boolean(savedOpen[id]);d.addEventListener('toggle',()=>{const now=storedObject(openKey);now[id]=d.open;localStorage.setItem(openKey,JSON.stringify(now))})});
  const uiSaved=storedObject(uiPageKey),uiControllers=[];let activeUiController=null;
  document.querySelectorAll('.ui-project').forEach(box=>{const slides=[...box.querySelectorAll('[data-ui-slide]')],projectId=box.dataset.uiProject||String(uiControllers.length),specSelect=box.querySelector('[data-ui-spec-select]'),pendingOnlyInput=box.querySelector('[data-ui-pending-only]'),titleSearch=box.querySelector('[data-ui-title-search]'),titleJump=box.querySelector('[data-ui-title-jump]'),count=box.querySelector('[data-ui-count]'),stack=box.querySelector('[data-ui-stack]'),empty=box.querySelector('[data-ui-filter-empty]');const saved=uiSaved[projectId];let selectedSpec=typeof saved==='object'&&saved?String(saved.spec||''):'';let pendingOnly=Boolean(typeof saved==='object'&&saved?.pendingOnly);let i=Math.max(0,Math.min(slides.length-1,Number(typeof saved==='object'&&saved?saved.index:saved)||0));
    function inScope(slide){const ids=(slide.dataset.uiSpecs||'').split(/\s+/).filter(Boolean);const specMatch=!selectedSpec||(selectedSpec==='__unassigned__'?ids.length===0:ids.includes(selectedSpec));const statusMatch=!pendingOnly||slide.dataset.uiStatus!=='done';return specMatch&&statusMatch}
    function visible(){return slides.filter(inScope)}
    function persist(){uiSaved[projectId]={index:i,spec:selectedSpec,pendingOnly};localStorage.setItem(uiPageKey,JSON.stringify(uiSaved))}
    function paint(direction=0){const scoped=visible();if(!scoped.some((slide)=>Number(slide.dataset.uiSlide)===i)&&scoped.length)i=Number(scoped[0].dataset.uiSlide);slides.forEach((slide)=>{const active=Number(slide.dataset.uiSlide)===i&&inScope(slide);slide.hidden=!active;slide.classList.remove('ui-enter-next','ui-enter-prev');slide.tabIndex=active?0:-1});const current=slides.find((slide)=>Number(slide.dataset.uiSlide)===i&&inScope(slide));if(current&&direction){void current.offsetWidth;current.classList.add(direction>0?'ui-enter-next':'ui-enter-prev')}const rank=current?scoped.indexOf(current)+1:0;if(count)count.textContent=rank+' / '+scoped.length;current?.querySelector('[data-ui-position]')?.replaceChildren(document.createTextNode('当前筛选范围内任务 '+rank+' / '+scoped.length));if(empty)empty.hidden=scoped.length>0;if(specSelect)specSelect.value=selectedSpec;if(pendingOnlyInput)pendingOnlyInput.checked=pendingOnly;persist()}
    function go(delta){const scoped=visible();if(!scoped.length)return;const current=scoped.findIndex((slide)=>Number(slide.dataset.uiSlide)===i);const next=(Math.max(0,current)+delta+scoped.length)%scoped.length;i=Number(scoped[next].dataset.uiSlide);paint(delta)}
    function jumpToTitle(){const query=String(titleSearch?.value||'').toLowerCase().replace(/\s+/g,'');const match=query?visible().find((slide)=>(slide.dataset.uiTitle||'').includes(query)):null;if(!match){titleSearch?.classList.remove('is-invalid');void titleSearch?.offsetWidth;titleSearch?.classList.add('is-invalid');setTimeout(()=>titleSearch?.classList.remove('is-invalid'),420);return}i=Number(match.dataset.uiSlide);paint(1)}
    const controller={box,go};uiControllers.push(controller);activeUiController??=controller;box.addEventListener('pointerenter',()=>{activeUiController=controller});box.addEventListener('focusin',()=>{activeUiController=controller});box.querySelector('[data-ui-prev]')?.addEventListener('click',(event)=>{event.stopPropagation();go(-1)});box.querySelector('[data-ui-next]')?.addEventListener('click',(event)=>{event.stopPropagation();go(1)});specSelect?.addEventListener('click',(event)=>event.stopPropagation());specSelect?.addEventListener('change',()=>{selectedSpec=specSelect.value;i=Number(visible()[0]?.dataset.uiSlide||0);paint(1)});pendingOnlyInput?.addEventListener('change',()=>{pendingOnly=pendingOnlyInput.checked;i=Number(visible()[0]?.dataset.uiSlide||0);paint(1)});titleJump?.addEventListener('click',(event)=>{event.stopPropagation();jumpToTitle()});titleSearch?.addEventListener('keydown',(event)=>{if(event.key==='Enter'){event.preventDefault();jumpToTitle()}});stack?.addEventListener('click',(event)=>{if(event.target.closest('button,a,input,select,textarea,[data-marker]'))return;go(1)});stack?.addEventListener('contextmenu',(event)=>{if(event.target.closest('button,a,input,select,textarea,[data-marker]'))return;event.preventDefault();go(-1)});paint()});
  function markerLinkTarget(node){return node?.closest?.('[data-marker]')||null}
  function setMarkerLink(target){const keyed=markerLinkTarget(target);if(!keyed)return;const scope=keyed.closest('.ui-slide');if(!scope)return;const key=keyed.dataset.marker;scope.classList.add('marker-linking');scope.querySelectorAll('[data-marker]').forEach((peer)=>peer.classList.toggle('marker-peer-active',peer.dataset.marker===key))}
  function clearMarkerLink(scope){if(!scope)return;scope.classList.remove('marker-linking');scope.querySelectorAll('.marker-peer-active').forEach((peer)=>peer.classList.remove('marker-peer-active'))}
  document.addEventListener('pointerover',(event)=>{if(markerLinkTarget(event.target))setMarkerLink(event.target)});
  document.addEventListener('pointerout',(event)=>{const from=markerLinkTarget(event.target);if(!from)return;const to=markerLinkTarget(event.relatedTarget);if(to&&to.dataset.marker===from.dataset.marker)return;clearMarkerLink(from.closest('.ui-slide'))});
  document.addEventListener('focusin',(event)=>{if(markerLinkTarget(event.target))setMarkerLink(event.target)});
  document.addEventListener('focusout',(event)=>{const from=markerLinkTarget(event.target);if(!from)return;const to=markerLinkTarget(event.relatedTarget);if(to&&to.dataset.marker===from.dataset.marker)return;clearMarkerLink(from.closest('.ui-slide'))});
  addEventListener('keydown',(event)=>{if(!document.getElementById('ui')?.classList.contains('active'))return;if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;const target=event.target;if(target?.matches?.('input,textarea,select,[contenteditable="true"]'))return;if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();(activeUiController||uiControllers[0])?.go(event.key==='ArrowLeft'?-1:1)}});
  const sceneState=storedObject(sceneKey);
  document.querySelectorAll('[data-spec-board]').forEach((board)=>{const boardId=board.dataset.specBoard;const specs=[...board.querySelectorAll('.spec-node')];const scenes=[...board.querySelectorAll('.scenario-node')];const groups=[...board.querySelectorAll('[data-scenario-group]')];const details=[...board.querySelectorAll('[data-scene-detail]')];const scenarioColumn=board.querySelector('.graph-col-scenario'),detailColumn=board.querySelector('.graph-col-feature'),lines=board.querySelector('.graph-lines');const saved=sceneState[boardId]||{};const savedExpanded=Array.isArray(saved.expandedSpecs)?saved.expandedSpecs.map(Number).filter((value)=>specs[value]):[Number(saved.spec)||0];const savedActive=Number(saved.activeSpec??saved.spec);const initialSpec=specs[savedActive]?savedActive:(savedExpanded.at(-1)??(specs.length?0:null));const initialScene=Number(saved.activeScene??saved.scene)||0;let current={expandedSpecs:new Set(initialSpec==null?[]:[initialSpec]),activeSpec:initialSpec??0,activeScene:scenes.some((scene)=>Number(scene.dataset.specIndex)===initialSpec&&Number(scene.dataset.sceneIndex)===initialScene)?initialScene:0,detailOpen:saved.detailOpen!==false};
    function curve(from,to,color,width,active){const x1=from.right-rootBox.left,y1=from.top+from.height/2-rootBox.top,x2=to.left-rootBox.left,y2=to.top+to.height/2-rootBox.top,mid=(x1+x2)/2;return '<path class="graph-line'+(active?' graph-line-active':'')+'" pathLength="1" d="M '+x1+' '+y1+' C '+mid+' '+y1+', '+mid+' '+y2+', '+x2+' '+y2+'" fill="none" stroke="'+color+'" stroke-width="'+width+'"/>'}
    let rootBox;
    function draw(){if(!lines||innerWidth<901)return;rootBox=board.getBoundingClientRect();lines.setAttribute('viewBox','0 0 '+rootBox.width+' '+rootBox.height);let paths='';for(const specIndex of current.expandedSpecs){const from=specs[specIndex]?.getBoundingClientRect();if(!from)continue;const owned=scenes.filter((node)=>Number(node.dataset.specIndex)===specIndex&&!node.closest('[hidden]'));paths+=owned.map((node)=>curve(from,node.getBoundingClientRect(),'#d9c8aa','1.6',false)).join('')}const selected=scenes.find((node)=>Number(node.dataset.specIndex)===current.activeSpec&&Number(node.dataset.sceneIndex)===current.activeScene&&!node.closest('[hidden]'));const detail=current.detailOpen?details.find((node)=>!node.hidden)?.getBoundingClientRect():null;if(selected&&detail)paths+=curve(selected.getBoundingClientRect(),detail,'#cc785c','2.2',true);lines.innerHTML=paths}
    function serializable(){return {expandedSpecs:[...current.expandedSpecs],activeSpec:current.activeSpec,activeScene:current.activeScene,detailOpen:current.detailOpen}}
    function paint(){sceneState[boardId]=serializable();localStorage.setItem(sceneKey,JSON.stringify(sceneState));const anyOpen=current.expandedSpecs.size>0;if(scenarioColumn)scenarioColumn.hidden=!anyOpen;if(detailColumn)detailColumn.hidden=!anyOpen||!current.detailOpen;specs.forEach((x)=>{const active=current.expandedSpecs.has(Number(x.dataset.specIndex));x.classList.toggle('is-active',active);x.setAttribute('aria-expanded',String(active))});groups.forEach((x)=>x.hidden=!current.expandedSpecs.has(Number(x.dataset.scenarioGroup)));scenes.forEach((x)=>{const active=current.expandedSpecs.has(Number(x.dataset.specIndex))&&Number(x.dataset.specIndex)===current.activeSpec&&Number(x.dataset.sceneIndex)===current.activeScene;x.classList.toggle('is-active',active);x.setAttribute('aria-expanded',String(active&&current.detailOpen))});details.forEach((x)=>x.hidden=!anyOpen||!current.detailOpen||x.dataset.sceneDetail!==current.activeSpec+':'+current.activeScene);groups.filter((x)=>!x.hidden).forEach(replay);replay(details.find((x)=>!x.hidden));requestAnimationFrame(draw)}
    function selectFirstExpanded(){const nextSpec=[...current.expandedSpecs][0];const first=scenes.find((scene)=>Number(scene.dataset.specIndex)===nextSpec);current.activeSpec=nextSpec??0;current.activeScene=first?Number(first.dataset.sceneIndex):0;current.detailOpen=Boolean(first)}
    function toggleSpec(specIndex){if(current.expandedSpecs.has(specIndex)){current.expandedSpecs.clear();selectFirstExpanded()}else{current.expandedSpecs=new Set([specIndex]);const first=scenes.find((scene)=>Number(scene.dataset.specIndex)===specIndex);current.activeSpec=specIndex;current.activeScene=first?Number(first.dataset.sceneIndex):0;current.detailOpen=Boolean(first)}paint()}
    function toggleScene(specIndex,sceneIndex){if(current.activeSpec===specIndex&&current.activeScene===sceneIndex&&current.detailOpen){current.detailOpen=false}else{current.expandedSpecs=new Set([specIndex]);current.activeSpec=specIndex;current.activeScene=sceneIndex;current.detailOpen=true}paint()}
    specs.forEach((x)=>x.addEventListener('click',()=>toggleSpec(Number(x.dataset.specIndex))));scenes.forEach((x)=>x.addEventListener('click',()=>toggleScene(Number(x.dataset.specIndex),Number(x.dataset.sceneIndex))));paint();addEventListener('resize',draw)});
  function snapshotState(){const now={};document.querySelectorAll('details').forEach((d,i)=>{now[detailOpenId(d,i)]=d.open});localStorage.setItem(openKey,JSON.stringify(now));localStorage.setItem(scrollKey,JSON.stringify({tab:document.querySelector('.tab.active')?.id||'overview',y:scrollY}))}
  let savedScroll={};try{const parsed=JSON.parse(localStorage.getItem(scrollKey)||'{}');savedScroll=typeof parsed==='number'?{y:parsed}:parsed||{}}catch{savedScroll={y:Number(localStorage.getItem(scrollKey))||0}}requestAnimationFrame(()=>scrollTo(0,Number(savedScroll.y)||0));addEventListener('pagehide',snapshotState);addEventListener('beforeunload',snapshotState);
  // Probe before reloading: a healthy server picks up new artifacts every 30
  // seconds; a stopped server leaves the current rendered dashboard visible.
  // Reloading only rebuilds HTML and never starts another device capture.
  setTimeout(async()=>{try{const response=await fetch(location.href,{cache:'no-store',headers:{'x-hmos-dashboard-probe':'1'}});if(!response.ok)return;snapshotState();location.reload()}catch{/* Keep the current dashboard visible while the server is unavailable. */}},30000);
  </script></body></html>`;
}

function build(config, captureState = null) {
  return config.entries.map((entry) => projectModel(entry, config.specNames, captureState));
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

async function main() {
  try {
    if (!supportsNodeVersion()) {
      throw new Error(`Node.js 版本过低：当前 ${process.versions.node}，要求 >=22.18.0`);
    }
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { console.log(helpText()); return; }
    const config = loadEntries(args);
    const captureManager = new DeviceCaptureManager(config.entries);
    if (args.once) {
      const out = path.resolve(args.out || 'dashboard-node.html');
      console.log('[hmos-dashboard] 正在优先从当前 Android/HarmonyOS 设备采集截图；失败时保留并回退本地缓存...');
      await captureManager.refresh({ force: true });
      const projects = build(config, captureManager.snapshot());
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, renderHtml(projects, collectUsage(projects, config.usageSources), architectureModel(config)), 'utf8');
      console.log(`[hmos-dashboard] Node 静态看板：${out}`);
      return;
    }
    captureManager.start();
    let usageCache = { updatedAt: 0, value: [] };
    const server = http.createServer((request, response) => {
      if (request.url === '/favicon.ico') { response.writeHead(204); response.end(); return; }
      try {
        const projects = build(config, captureManager.snapshot());
        if (Date.now() - usageCache.updatedAt >= 30000) usageCache = { updatedAt: Date.now(), value: collectUsage(projects, config.usageSources) };
        const body = renderHtml(projects, usageCache.value, architectureModel(config));
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end(body);
      } catch (error) {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        response.end(`看板生成失败：${error.stack || error}`);
      }
    });
    server.on('error', (error) => {
      console.error(`[hmos-dashboard] HTTP 服务错误：${error.stack || error}`);
    });
    server.listen(args.port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${args.port}/`;
      console.log(`[hmos-dashboard] Node.js ${process.version}`);
      console.log(`[hmos-dashboard] 跟踪 ${config.entries.length} 个工程`);
      console.log(`[hmos-dashboard] 打开 ${url}（Ctrl+C 停止）`);
      if (args.open) openBrowser(url);
    });
    // Keep one explicit referenced handle for the dashboard lifetime. The
    // service may only shut itself down after a foreground Ctrl+C (SIGINT);
    // capture completion, an empty event loop, or a recoverable error must not
    // make the PowerShell prompt return by itself.
    const keepAlive = setInterval(() => {}, 60_000);
    const stop = () => {
      console.error('[hmos-dashboard] 收到 Ctrl+C，正在停止看板服务。');
      clearInterval(keepAlive);
      captureManager.stop();
      server.close(() => console.error('[hmos-dashboard] 看板服务已停止。'));
    };
    process.once('SIGINT', stop);
    process.on('SIGTERM', () => {
      console.error('[hmos-dashboard] 收到 SIGTERM，但按运行规则继续服务；请在前台按 Ctrl+C 停止。');
    });
    process.on('uncaughtException', (error, origin) => {
      console.error(`[hmos-dashboard] 未捕获异常（${origin}），看板服务继续运行：${error.stack || error}`);
    });
    process.on('unhandledRejection', (reason) => {
      console.error(`[hmos-dashboard] 未处理的异步异常，看板服务继续运行：${reason?.stack || reason}`);
    });
    process.once('beforeExit', (code) => {
      console.error(`[hmos-dashboard] Node 事件循环意外结束（exitCode=${code}）。`);
    });
    process.once('exit', (code) => {
      console.error(`[hmos-dashboard] Node 进程退出（exitCode=${code}）。`);
    });
  } catch (error) {
    console.error(`[hmos-dashboard] ${error.message}`);
    process.exitCode = 1;
  }
}

export {
  architectureModel,
  build,
  captureFrameOffsets,
  captureFrames,
  collectUsage,
  findSpecs,
  findUiProgress,
  loadEntries,
  logicForSpec,
  manifestStageRows,
  manifestTableStatuses,
  overview,
  parseArgs,
  parseScenarios,
  projectModel,
  renderArchitecture,
  renderHtml,
  resolveUsageSources,
  specPipelineModel,
  statusBucket,
  supportsNodeVersion,
  uiPipelineModel,
  nestedStitchBoundary,
  stitchOverlapDecision,
};

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) await main();
