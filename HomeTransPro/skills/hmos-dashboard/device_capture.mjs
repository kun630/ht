/**
 * Live device capture for the dependency-free Node dashboard.
 *
 * Source-side Android screenshots are immutable pipeline inputs: when every
 * page declared by ui_info already has meta.json, view.xml and a screenshot,
 * the dashboard reuses them and never contacts ADB. HarmonyOS capture is a
 * single startup snapshot. Browser reloads only rebuild HTML from artifacts;
 * they never trigger another device capture.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
// page_capture is a Python script (stdlib-only). It lives in a2h-utg-crawler,
// not the old hmos-incremental-ui-align/scripts/page_capture.ts (which never
// shipped). Its CLI (--device/--serial/-o/--max-scrolls) matches the calls
// below, so only the interpreter changed from node to python.
const PAGE_CAPTURE_SCRIPT = path.resolve(MODULE_DIR, '..', 'a2h-utg-crawler', 'scripts', 'page_capture.py');

function resolvePython(env = process.env) {
  const configured = (env.HOMETRANS_PYTHON || '').trim();
  if (configured) return configured;
  const exe = process.platform === 'win32' ? 'python.exe' : 'python3';
  const fromPath = String(env.PATH || '').split(path.delimiter).filter(Boolean)
    .map((dir) => path.join(dir, exe));
  return fromPath.find((candidate) => exists(candidate)) || exe;
}
const STARTUP_DEVICE_WAIT_MS = 60_000;

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return '';
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function exists(file) {
  try { return fs.existsSync(file); } catch { return false; }
}

function safeName(value) {
  return String(value || 'Page').replace(/[^\p{L}\p{N}_.-]+/gu, '_').replace(/^_+|_+$/g, '') || 'Page';
}

function normalizedPage(value) {
  return safeName(String(value || '').split(/[\\/]/).at(-1).replace(/\.(ets|cj)$/i, '')).toLowerCase();
}

function decodeXml(value) {
  return String(value || '').replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (match, entity) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (!entity.startsWith('#')) return named[entity.toLowerCase()] ?? match;
    const code = entity[1]?.toLowerCase() === 'x'
      ? Number.parseInt(entity.slice(2), 16)
      : Number.parseInt(entity.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : match;
  });
}

function xmlAttributes(raw) {
  const attrs = {};
  const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = pattern.exec(raw))) attrs[match[1]] = decodeXml(match[2] ?? match[3] ?? '');
  return attrs;
}

function truthyXml(value) {
  return /^(1|true|yes)$/i.test(String(value || ''));
}

function clickableElementsFromXml(xml, scrollIndex = 0) {
  const rows = [];
  const seen = new Set();
  const pattern = /<node\b([^>]*)>/gi;
  let match;
  while ((match = pattern.exec(String(xml || '')))) {
    const attrs = xmlAttributes(match[1]);
    if (attrs.enabled && !truthyXml(attrs.enabled)) continue;
    if (![attrs.clickable, attrs['long-clickable'], attrs.checkable].some(truthyXml)) continue;
    const bounds = String(attrs.bounds || '').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!bounds) continue;
    const [, x1, y1, x2, y2] = bounds.map(Number);
    if (x2 <= x1 || y2 <= y1) continue;
    const key = `${x1},${y1},${x2},${y2}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      class: attrs.class || attrs.type || '',
      'resource-id': attrs['resource-id'] || attrs.id || '',
      text: attrs.text || '',
      'content-desc': attrs['content-desc'] || attrs.description || '',
      bounds: `[${x1},${y1}][${x2},${y2}]`,
      center: [Math.trunc((x1 + x2) / 2), Math.trunc((y1 + y2) / 2)],
      scroll_index: scrollIndex,
    });
  }
  return rows;
}

function parsedBounds(value) {
  const match = String(value || '').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
  return match ? match.slice(1).map(Number) : null;
}

function boundsContain(outerValue, innerValue) {
  const outer = parsedBounds(outerValue);
  const inner = parsedBounds(innerValue);
  if (!outer || !inner) return false;
  // ArkUI can report a Text child a few pixels wider than its clickable Row
  // because glyph/layout bounds are not clipped to the hit-test rectangle.
  // The child's centre is the stable ownership signal in that case.
  const centerX = (inner[0] + inner[2]) / 2;
  const centerY = (inner[1] + inner[3]) / 2;
  return outer[0] <= centerX && centerX <= outer[2]
    && outer[1] <= centerY && centerY <= outer[3];
}

function scopedClickableElementsFromXml(xml, expectedVisible = [], scrollIndex = 0) {
  const scope = expectedVisible.length ? smallestExpectedScope(xml, expectedVisible, true) : String(xml || '');
  const rows = clickableElementsFromXml(scope, scrollIndex);
  const nodes = [];
  const stack = [];
  const pattern = /<node\b([^>]*?)(\/?)>|<\/node\s*>/gi;
  let match;
  while ((match = pattern.exec(scope))) {
    if (match[0].startsWith('</')) {
      const node = stack.pop();
      if (node) node.end = pattern.lastIndex;
      continue;
    }
    const node = { attrs: xmlAttributes(match[1]), start: match.index, end: pattern.lastIndex };
    nodes.push(node);
    if (match[2] !== '/') stack.push(node);
  }
  while (stack.length) stack.pop().end = scope.length;
  const labelled = rows.map((row) => {
    const owner = nodes.find((node) => {
      const attrs = node.attrs;
      return String(attrs.bounds || '') === String(row.bounds || '')
        && String(attrs.class || attrs.type || '') === String(row.class || '')
        && [attrs.clickable, attrs['long-clickable'], attrs.checkable].some(truthyXml);
    });
    const ownerXml = owner ? scope.slice(owner.start, owner.end) : '';
    const labels = [...ownerXml.matchAll(/<node\b([^>]*)>/gi)]
      .flatMap((item) => {
        const attrs = xmlAttributes(item[1]);
        return [attrs.text, attrs['content-desc']];
      })
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .sort((left, right) => right.length - left.length);
    return labels[0] ? { ...row, text: labels[0] } : row;
  });
  return labelled.filter((row, index) => {
    // ArkUI selection rows commonly expose both the whole Row and its nested
    // Radio/Checkbox/Toggle as clickable. They are one user action, so keep
    // the larger semantic row and discard only the nested selection control.
    if (/^(?:Radio|Checkbox|Toggle)$/i.test(String(row.class || ''))) {
      const owner = labelled.find((candidate, candidateIndex) => candidateIndex !== index
        && !/^(?:Radio|Checkbox|Toggle)$/i.test(String(candidate.class || ''))
        && boundsContain(candidate.bounds, row.bounds)
        && candidate.bounds !== row.bounds);
      if (owner) return false;
    }
    return !labelled.slice(0, index).some((candidate) => (
      candidate.bounds === row.bounds && candidate.class === row.class && candidate.text === row.text
    ));
  });
}

function enrichCaptureMeta(dir, options = {}) {
  const metaFile = path.join(dir, 'meta.json');
  const meta = readJson(metaFile) ?? {};
  const xmlFiles = fs.readdirSync(dir, { withFileTypes: true })
    .filter((item) => item.isFile() && /^view(?:_scroll_\d+)?\.xml$/i.test(item.name))
    .map((item) => item.name)
    .sort((left, right) => {
      const a = Number(left.match(/(\d+)/)?.[1] ?? 0);
      const b = Number(right.match(/(\d+)/)?.[1] ?? 0);
      return a - b;
    });
  const clickable = [];
  xmlFiles.forEach((name, index) => clickable.push(...scopedClickableElementsFromXml(
    readText(path.join(dir, name)),
    Array.isArray(options.expectedVisible) ? options.expectedVisible : [],
    index,
  )));
  if (clickable.length) meta.clickable_elements = clickable;
  meta.capture_origin = 'node-dashboard-live';
  meta.captured_at = meta.timestamp || new Date().toISOString();
  writeJson(metaFile, meta);
  return meta;
}

function captureStructureSignature(metaFile) {
  const xml = readText(path.join(path.dirname(metaFile), 'view.xml'));
  const nodes = [];
  const pattern = /<node\b([^>]*)>/gi;
  let match;
  while ((match = pattern.exec(xml))) {
    const attrs = xmlAttributes(match[1]);
    nodes.push([
      attrs.class || attrs.type || '',
      attrs.bounds || '',
      String(attrs.clickable || '').toLowerCase(),
      String(attrs['long-clickable'] || '').toLowerCase(),
      String(attrs.checkable || '').toLowerCase(),
      String(attrs.scrollable || '').toLowerCase(),
      String(attrs.focusable || '').toLowerCase(),
    ].join('|'));
  }
  if (nodes.length) return nodes.join('\n');
  const clickable = readJson(metaFile)?.clickable_elements || [];
  return clickable.map((item) => [
    item.class || '',
    item.bounds || '',
    Array.isArray(item.center) ? item.center.join(',') : '',
  ].join('|')).join('\n');
}

function captureStateChanged(beforeMetaFile, afterMetaFile) {
  if (!beforeMetaFile || !afterMetaFile || !exists(beforeMetaFile) || !exists(afterMetaFile)) return false;
  const before = captureStructureSignature(beforeMetaFile);
  const after = captureStructureSignature(afterMetaFile);
  return Boolean(before && after && before !== after);
}

function screenshotIn(dir, hmos = false) {
  const names = hmos
    ? ['long_screenshot.jpeg', 'long_screenshot.jpg', 'long_screenshot.png', 'screenshot.jpeg', 'screenshot.jpg', 'screenshot.png']
    : ['long_screenshot.png', 'long_screenshot.jpeg', 'long_screenshot.jpg', 'screenshot.png', 'screenshot.jpeg', 'screenshot.jpg'];
  return names.map((name) => path.join(dir, name)).find((file) => {
    try { return fs.statSync(file).isFile() && fs.statSync(file).size > 0; } catch { return false; }
  }) || '';
}

function smallestExpectedScope(xml, expectedVisible, preserveCase = false) {
  const expected = expectedVisible.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean);
  if (!expected.length) return String(xml || '').toLowerCase();
  const roots = [];
  const stack = [];
  const tagPattern = /<node\b([^>]*?)(\/?)>|<\/node\s*>/gi;
  let tag;
  while ((tag = tagPattern.exec(String(xml || '')))) {
    if (tag[0].startsWith('</')) {
      const node = stack.pop();
      if (node) node.end = tagPattern.lastIndex;
      continue;
    }
    const node = {
      attrs: xmlAttributes(tag[1]),
      start: tag.index,
      end: tagPattern.lastIndex,
      depth: stack.length,
      children: [],
    };
    if (stack.length) stack.at(-1).children.push(node);
    else roots.push(node);
    if (tag[2] === '/') node.end = tagPattern.lastIndex;
    else stack.push(node);
  }
  while (stack.length) {
    const node = stack.pop();
    node.end = String(xml || '').length;
  }
  const matches = [];
  const visit = (node) => {
    const raw = String(xml || '').slice(node.start, node.end);
    const blob = raw.toLowerCase();
    if (expected.every((value) => blob.includes(value))) matches.push({ node, blob, raw });
    node.children.forEach(visit);
  };
  roots.forEach(visit);
  // An overlay/dialog is normally the deepest and smallest subtree containing
  // every required label.  Scoping forbidden-label checks to that subtree
  // prevents the still-rendered page underneath the overlay from being
  // mistaken for a different dialog state.
  matches.sort((left, right) => right.node.depth - left.node.depth || left.blob.length - right.blob.length);
  if (!matches[0]) return preserveCase ? String(xml || '') : String(xml || '').toLowerCase();
  return preserveCase ? matches[0].raw : matches[0].blob;
}

function validateHmosCapture(dir, expectedNames = [], options = {}) {
  const meta = readJson(path.join(dir, 'meta.json'));
  const screenshot = screenshotIn(dir, true);
  if (!meta || !screenshot) return { ok: false, reason: '缺少 meta.json 或截图文件', actualPage: '' };
  const actualPage = String(meta.page_name || '');
  const expected = expectedNames.map(normalizedPage).filter(Boolean);
  const actualIdentity = normalizedPage(actualPage);
  // Some HDC/uitest versions omit pagePath and report "unknown".  In that
  // case the caller must provide an independent runtime fingerprint (for
  // example the navigation click that was just executed).  Never treat an
  // unknown identity as a successful match by itself.
  if ((!actualIdentity || actualIdentity === 'unknown') && !options.allowUnknown) {
    return { ok: false, reason: 'HDC 未返回可校验的 page_name', actualPage };
  }
  if (actualIdentity && actualIdentity !== 'unknown' && expected.length && !expected.includes(actualIdentity)) {
    return { ok: false, reason: `实际页面为 ${actualPage || '未知页面'}，与目标 ${expectedNames.join('/')} 不一致`, actualPage };
  }
  const pageXml = readText(path.join(dir, 'view.xml'));
  const expectedBundle = String(options.expectedBundle || '').trim().toLowerCase();
  const observedBundles = [...pageXml.matchAll(/\bpackage="([^"]+)"/gi)]
    .map((match) => String(match[1] || '').trim().toLowerCase())
    .filter(Boolean);
  if (expectedBundle && options.requireBundle && !observedBundles.length) {
    return { ok: false, reason: 'HDC 页面树未返回前台应用 bundle，无法确认截图归属', actualPage };
  }
  if (expectedBundle && observedBundles.length && !observedBundles.includes(expectedBundle)) {
    return { ok: false, reason: `前台页面不属于 ${options.expectedBundle}（实际为 ${[...new Set(observedBundles)].join('、')}）`, actualPage };
  }
  const visibleText = `${pageXml}\n${(meta.clickable_elements || [])
    .flatMap((item) => [item.text, item['content-desc'], item['resource-id']])
    .filter(Boolean)
    .join('\n')}`.toLowerCase();
  const expectedVisible = Array.isArray(options.expectedVisible) ? options.expectedVisible : [];
  const forbiddenVisible = Array.isArray(options.forbiddenVisible) ? options.forbiddenVisible : [];
  const missing = expectedVisible.filter((value) => !visibleText.includes(String(value).toLowerCase()));
  if (missing.length) return { ok: false, reason: `目标状态缺少可见内容：${missing.join('、')}`, actualPage };
  const expectedScope = smallestExpectedScope(pageXml, expectedVisible);
  const forbidden = forbiddenVisible.find((value) => expectedScope.includes(String(value).toLowerCase()));
  if (forbidden) return { ok: false, reason: `截图出现了其他状态的内容：${forbidden}`, actualPage };
  if (options.mustDifferFromMeta && !captureStateChanged(options.mustDifferFromMeta, path.join(dir, 'meta.json'))) {
    return { ok: false, reason: '点击后页面结构没有变化，目标页面或弹窗实际未打开', actualPage };
  }
  return { ok: true, actualPage, screenshot };
}

function assertWithin(root, target) {
  const base = path.resolve(root);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    if (resolved !== base) throw new Error(`拒绝操作采集目录之外的路径：${resolved}`);
  }
}

function removeGeneratedDir(root, target) {
  assertWithin(root, target);
  fs.rmSync(target, { recursive: true, force: true });
}

function atomicPromoteCapture(captureRoot, pendingDir, finalDir) {
  assertWithin(captureRoot, pendingDir);
  assertWithin(captureRoot, finalDir);
  const backup = `${finalDir}.previous`;
  assertWithin(captureRoot, backup);
  if (exists(backup)) removeGeneratedDir(captureRoot, backup);
  if (exists(finalDir)) fs.renameSync(finalDir, backup);
  try {
    fs.renameSync(pendingDir, finalDir);
    if (exists(backup)) removeGeneratedDir(captureRoot, backup);
  } catch (error) {
    if (exists(finalDir)) removeGeneratedDir(captureRoot, finalDir);
    if (exists(backup)) fs.renameSync(backup, finalDir);
    throw error;
  }
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr, ...result });
    };
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ code: null, error });
      return;
    }
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => finish({ code: null, error }));
    child.on('close', (code, signal) => finish({ code, signal }));
    timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ code: null, timedOut: true, error: new Error(`命令超时（${options.timeoutMs || 10_000}ms）`) });
    }, options.timeoutMs || 10_000);
  });
}

function executableCandidates(name, env = process.env) {
  const executable = process.platform === 'win32' && !name.endsWith('.exe') ? `${name}.exe` : name;
  const fromPath = String(env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, executable));
  const home = env.USERPROFILE || env.HOME || '';
  const extra = name.startsWith('hdc') ? [
    env.HOMETRANS_HDC,
    env.HDC_PATH,
    env.DEVECO_SDK_HOME && path.join(env.DEVECO_SDK_HOME, 'default', 'openharmony', 'toolchains', executable),
    env.DEVECO_SDK_HOME && path.join(env.DEVECO_SDK_HOME, 'openharmony', 'toolchains', executable),
    env.HARMONYOS_SDK_HOME && path.join(env.HARMONYOS_SDK_HOME, 'default', 'openharmony', 'toolchains', executable),
    env.HARMONYOS_SDK_HOME && path.join(env.HARMONYOS_SDK_HOME, 'openharmony', 'toolchains', executable),
    env.OHOS_SDK_HOME && path.join(env.OHOS_SDK_HOME, 'default', 'openharmony', 'toolchains', executable),
    env.OHOS_SDK_HOME && path.join(env.OHOS_SDK_HOME, 'openharmony', 'toolchains', executable),
    env.DEVECO_HOME && path.join(env.DEVECO_HOME, 'sdk', 'default', 'openharmony', 'toolchains', executable),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Huawei', 'Sdk', 'default', 'openharmony', 'toolchains', executable),
    home && path.join(home, 'AppData', 'Local', 'OpenHarmony', 'Sdk', 'default', 'openharmony', 'toolchains', executable),
    home && path.join(home, 'AppData', 'Local', 'Huawei', 'Sdk', 'default', 'openharmony', 'toolchains', executable),
    home && path.join(home, 'Library', 'Huawei', 'Sdk', 'default', 'openharmony', 'toolchains', executable),
    home && path.join(home, 'Library', 'OpenHarmony', 'Sdk', 'default', 'openharmony', 'toolchains', executable),
    home && path.join(home, 'Huawei', 'Sdk', 'default', 'openharmony', 'toolchains', executable),
    home && path.join(home, 'OpenHarmony', 'Sdk', 'default', 'openharmony', 'toolchains', executable),
  ] : [
    env.HOMETRANS_ADB,
    env.ANDROID_HOME && path.join(env.ANDROID_HOME, 'platform-tools', executable),
    env.ANDROID_SDK_ROOT && path.join(env.ANDROID_SDK_ROOT, 'platform-tools', executable),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', executable),
    home && path.join(home, 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', executable),
    home && path.join(home, 'Library', 'Android', 'sdk', 'platform-tools', executable),
    home && path.join(home, 'Android', 'Sdk', 'platform-tools', executable),
  ];
  return [...extra, ...fromPath].filter(Boolean);
}

function findExecutable(name, env = process.env) {
  const candidates = executableCandidates(name, env);
  const visible = candidates.find((candidate) => exists(candidate));
  if (visible) return visible;
  // A managed/sandboxed process may be denied even for a valid SDK path.
  // Preserve an explicitly configured SDK location so the runner reports the
  // real launch error and the dashboard can visibly fall back to its cache.
  if (name.startsWith('adb')) {
    if (env.HOMETRANS_ADB) return env.HOMETRANS_ADB;
    const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
    if (sdk) return path.join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
  }
  if (name.startsWith('hdc')) {
    if (env.HOMETRANS_HDC) return env.HOMETRANS_HDC;
    const sdk = env.DEVECO_SDK_HOME || env.HARMONYOS_SDK_HOME || env.OHOS_SDK_HOME;
    if (sdk) return path.join(sdk, 'default', 'openharmony', 'toolchains', process.platform === 'win32' ? 'hdc.exe' : 'hdc');
    if (env.DEVECO_HOME) return path.join(env.DEVECO_HOME, 'sdk', 'default', 'openharmony', 'toolchains', process.platform === 'win32' ? 'hdc.exe' : 'hdc');
  }
  return '';
}

function commandFailure(result, fallback) {
  if (result.timedOut) return result.error?.message || fallback;
  if (result.error) return result.error.message;
  const detail = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  return detail.slice(-600) || fallback;
}

async function detectAdb(runner = runCommand, env = process.env) {
  const executable = findExecutable('adb', env);
  if (!executable) return { connected: false, executable: '', targets: [], detail: '未找到 adb；正在使用本地缓存' };
  const result = await runner(executable, ['devices'], { timeoutMs: 5_000, env });
  if (result.code !== 0) return { connected: false, executable, targets: [], detail: `adb 检查失败：${commandFailure(result, '未知错误')}` };
  const targets = String(result.stdout || '').split(/\r?\n/)
    .map((line) => line.trim().match(/^(\S+)\s+device$/)?.[1])
    .filter(Boolean);
  return { connected: targets.length > 0, executable, targets, detail: targets.length ? `已连接：${targets.join(', ')}` : '未检测到 Android 模拟器/真机；正在使用本地缓存' };
}

async function detectHdc(runner = runCommand, env = process.env) {
  const executable = findExecutable('hdc', env);
  if (!executable) return { connected: false, executable: '', targets: [], detail: '未找到 hdc；正在使用本地缓存' };
  const result = await runner(executable, ['list', 'targets'], { timeoutMs: 5_000, env });
  if (result.code !== 0) return { connected: false, executable, targets: [], detail: `hdc 检查失败：${commandFailure(result, '未知错误')}` };
  const targets = String(result.stdout || '').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/\[Empty\]/i.test(line));
  return { connected: targets.length > 0, executable, targets, detail: targets.length ? `已连接：${targets.join(', ')}` : '未检测到 HarmonyOS 真机；正在使用本地缓存' };
}

function captureRootFor(entry) {
  return path.resolve(entry.ui_capture_dir || path.join(entry.path, '.hometrans', 'dashboard-ui-capture'));
}

function uiInfoRootFor(entry) {
  const candidates = [
    entry.ui_info_root,
    entry.android_project_dir ? path.join(entry.android_project_dir, 'ui_info') : '',
    path.join(entry.path, 'ui_info'),
    path.join(entry.path, '.hometrans', 'ui_info'),
  ].filter(Boolean).map((candidate) => path.resolve(candidate));
  return candidates.find((candidate) => exists(path.join(candidate, 'index.json')))
    || candidates.find((candidate) => exists(candidate))
    || candidates[0]
    || path.join(entry.path, 'ui_info');
}

function hmosCaptureProjectRoot(entry) {
  return path.resolve(entry.hmos_capture_project_dir || entry.path);
}

function localProperty(root, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const raw = readText(path.join(root, 'local.properties')).match(new RegExp(`^${escaped}=(.+)$`, 'mi'))?.[1]?.trim();
  return raw ? raw.replace(/\\:/g, ':').replace(/\\+/g, '\\') : '';
}

function listRecursively(root, predicate, maxDepth = 8, depth = 0, rows = []) {
  if (!root || !exists(root) || depth > maxDepth) return rows;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return rows; }
  for (const entry of entries) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) listRecursively(file, predicate, maxDepth, depth + 1, rows);
    else if (entry.isFile() && predicate(file)) rows.push(file);
  }
  return rows;
}

function latestSignedHap(root, explicit = '') {
  if (explicit) {
    const selected = path.resolve(explicit);
    if (!exists(selected)) throw new Error(`显式指定的 HAP 不存在：${selected}`);
    if (!/\.hap$/i.test(selected)) throw new Error(`显式指定的文件不是 HAP：${selected}`);
    if (/unsigned/i.test(path.basename(selected))) throw new Error(`显式指定的是 unsigned HAP，不能用于真机采集：${selected}`);
    return selected;
  }
  const candidates = listRecursively(root, (file) => (
    /signed\.hap$/i.test(path.basename(file))
    && !/unsigned/i.test(path.basename(file))
    && (file.split(path.sep).some((part) => part.toLowerCase() === 'build') || file.includes(`${path.sep}.hometrans${path.sep}`))
  ), 10);
  return candidates.sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0] || '';
}

function json5String(file, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return readText(file).match(new RegExp(`(?:["']?${escaped}["']?)\\s*:\\s*["']([^"']+)["']`, 'i'))?.[1] || '';
}

function hmosIdentity(root) {
  const app = path.join(root, 'AppScope', 'app.json5');
  const modules = listRecursively(root, (file) => path.basename(file).toLowerCase() === 'module.json5' && file.includes(`${path.sep}src${path.sep}main${path.sep}`), 6);
  const entryModule = modules.find((file) => /(?:["']?type["']?\s*:\s*["']entry["'])/i.test(readText(file)))
    || modules.find((file) => json5String(file, 'mainElement'))
    || modules[0]
    || '';
  return {
    bundle: json5String(app, 'bundleName'),
    ability: json5String(entryModule, 'mainElement') || json5String(entryModule, 'name'),
    moduleFile: entryModule,
    moduleRoot: entryModule ? path.resolve(entryModule, '..', '..', '..') : '',
  };
}

function androidPackage(entry) {
  if (entry.android_package) return String(entry.android_package);
  const roots = [entry.android_project_dir, entry.path].filter(Boolean);
  for (const root of roots) {
    const gradleFiles = listRecursively(root, (file) => /build\.gradle(?:\.kts)?$/i.test(file), 4);
    for (const file of gradleFiles) {
      const value = readText(file).match(/\bapplicationId\s*(?:=\s*)?["']([^"']+)["']/)?.[1];
      if (value) return value;
    }
    const manifests = listRecursively(root, (file) => path.basename(file) === 'AndroidManifest.xml' && (
      file.includes(`${path.sep}src${path.sep}main${path.sep}`) || file.includes(`${path.sep}.hometrans${path.sep}decoded_apk${path.sep}`)
    ), 6);
    for (const manifest of manifests) {
      const value = readText(manifest).match(/\bpackage\s*=\s*["']([^"']+)["']/)?.[1];
      if (value) return value;
    }
  }
  const infoRoot = uiInfoRootFor(entry);
  const index = readJson(path.join(infoRoot, 'index.json'));
  const rows = Array.isArray(index) ? index : (Array.isArray(index?.pages) ? index.pages : []);
  const evidence = [
    ...rows.map((row) => JSON.stringify(row?.activity_info || {})),
    ...rows.map((row) => readText(path.join(infoRoot, String(row?.page_id || ''), 'meta.json'))),
    ...rows.map((row) => readText(path.join(infoRoot, String(row?.page_id || ''), 'view.xml'))),
  ].join('\n');
  const resumed = evidence.match(/(?:topResumedActivity|mResumedActivity|resumed_activity)[^\n]*?\s([a-zA-Z][\w.]*)\/[.\w$]+/i)?.[1];
  if (resumed) return resumed;
  const xmlPackage = evidence.match(/\bpackage=["']([a-zA-Z][\w.]*)["']/i)?.[1];
  if (xmlPackage && !/^(?:android|com\.android)(?:\.|$)/i.test(xmlPackage)) return xmlPackage;
  return '';
}

function androidSdkFromEntry(entry) {
  for (const root of [entry.android_project_dir, entry.path].filter(Boolean)) {
    const decoded = localProperty(root, 'sdk.dir');
    // local.properties is the Android build's authoritative SDK location.
    // Return it even when the dashboard process is currently sandboxed and
    // cannot stat that external directory; the normal user-launched process
    // can still resolve platform-tools/adb from it.
    if (decoded) return decoded;
  }
  return '';
}

function hmosSdkFromEntry(entry) {
  for (const root of [entry.hmos_capture_project_dir, entry.path].filter(Boolean)) {
    const sdk = localProperty(root, 'hwsdk.dir') || localProperty(root, 'sdk.dir');
    if (sdk) return sdk;
  }
  return '';
}

function latestAndroidApk(entry) {
  const explicit = entry.android_apk ? path.resolve(entry.android_apk) : '';
  if (explicit && exists(explicit)) return explicit;
  const roots = [entry.android_project_dir, entry.ui_info_root ? path.dirname(entry.ui_info_root) : '', entry.path]
    .filter(Boolean);
  const candidates = roots.flatMap((root) => listRecursively(root, (file) => (
    /\.apk$/i.test(file)
    && !/androidtest|unaligned/i.test(path.basename(file))
    && file.split(path.sep).some((part) => part.toLowerCase() === 'build')
  ), 10));
  return candidates.sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs)[0] || '';
}

function balancedBlockEnd(text, start) {
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if (char === '{') depth += 1;
    if (char === '}' && --depth === 0) return index;
  }
  return text.length - 1;
}

function etsMethods(text) {
  const methods = new Map();
  const pattern = /(?:private\s+|public\s+|protected\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^\{]+)?\{/g;
  let match;
  while ((match = pattern.exec(text))) {
    const open = text.indexOf('{', match.index + match[0].length - 1);
    const end = balancedBlockEnd(text, open);
    methods.set(match[1], { body: text.slice(open + 1, end), start: match.index, end });
    pattern.lastIndex = end + 1;
  }
  return methods;
}

function hmosPageFiles(root) {
  const identity = hmosIdentity(root);
  const moduleRoot = identity.moduleRoot || root;
  return [
    ...listRecursively(path.join(moduleRoot, 'src', 'main', 'ets', 'pages'), (file) => /\.ets$/i.test(file), 6),
    ...listRecursively(path.join(moduleRoot, 'src', 'main', 'cangjie', 'pages'), (file) => /\.cj$/i.test(file), 6),
  ].sort();
}

function entryPageName(root) {
  const pages = hmosPageFiles(root);
  const entry = pages.find((file) => /@Entry\b/.test(readText(file)) && /\bbuild\s*\(/.test(readText(file)))
    || pages.find((file) => /\bbuild\s*\(/.test(readText(file)));
  return entry ? path.basename(entry, path.extname(entry)) : '';
}

function captureBinding(entry, pageName, fallbackSequence) {
  const bindings = entry.ui_page_bindings || {};
  const pair = Object.entries(bindings).find(([key, value]) => (
    normalizedPage(key) === normalizedPage(pageName)
    || normalizedPage(value?.component) === normalizedPage(pageName)
    || normalizedPage(value?.capture_name) === normalizedPage(pageName)
  ));
  const value = pair?.[1] || {};
  return {
    sequence: Number(value.capture_seq) || fallbackSequence,
    cacheName: value.capture_name || pageName,
    clickPath: Array.isArray(value.capture_click_path) ? value.capture_click_path : null,
    expectedVisible: Array.isArray(value.capture_expect_text) ? value.capture_expect_text : [],
    forbiddenVisible: Array.isArray(value.capture_forbid_text) ? value.capture_forbid_text : [],
    captureScroll: value.capture_scroll !== false,
  };
}

function sourceStepKey(step) {
  return String(step?.resource_id || step?.['resource-id'] || step?.text || step?.['content-desc'] || step?.element || '').trim().toLowerCase();
}

function sameSourcePath(left, right) {
  if (left.length !== right.length) return false;
  return left.every((step, index) => sourceStepKey(step) === sourceStepKey(right[index]));
}

function sourceStepSelector(step, parentState) {
  const clickables = Array.isArray(parentState?.clickable_elements) ? parentState.clickable_elements : [];
  const resourceId = String(step?.resource_id || step?.['resource-id'] || '').trim();
  const text = String(step?.text || '').trim();
  const description = String(step?.content_desc || step?.['content-desc'] || '').trim();
  const element = String(step?.element || '').trim();
  let index = clickables.findIndex((candidate) => resourceId && String(candidate?.['resource-id'] || candidate?.resource_id || '').trim() === resourceId);
  if (index < 0) index = clickables.findIndex((candidate) => text && String(candidate?.text || '').trim() === text);
  if (index < 0) index = clickables.findIndex((candidate) => description && String(candidate?.['content-desc'] || candidate?.content_desc || '').trim() === description);
  const resourceLabel = resourceId.split('/').pop()?.replace(/(?:button|btn)$/i, '').trim() || '';
  // Prefer the semantic label before a shared resource id (for example every
  // option in an Android single-choice dialog uses android:id/text1).
  const texts = [...new Set([text, description, element, resourceLabel].filter(Boolean))];
  return {
    ...(texts[0] ? { text: texts[0], texts } : {}),
    ...(index >= 0 ? { ordinal: index + 1 } : {}),
    ...(Array.isArray(step?.center) && step.center.length === 2 ? { center: step.center.map(Number) } : {}),
    ...(step?.scroll_info ? { scrollInfo: step.scroll_info } : {}),
    ...((step?.['long-clickable'] || step?.long_clickable) ? { longClickable: true } : {}),
  };
}

function sourceUiCapturePlan(entry, entryName) {
  const targetRoot = path.resolve(entry.path);
  const progress = [
    path.join(targetRoot, 'ui_info', 'batch_progress.json'),
    path.join(targetRoot, '.hometrans', 'ui_info', 'batch_progress.json'),
  ].map(readJson).find((value) => value?.pages && typeof value.pages === 'object');
  const infoRoot = uiInfoRootFor(entry);
  let sourceIndex = readJson(path.join(infoRoot, 'index.json'));
  // a2h-utg-crawler writes pages.json (topological page list), not the legacy
  // index.json. Its folders are named by slug(node_id) — activity_*, fragment_*,
  // overlay_*, mode_*, route_*, dyn_NNN — not page_NNN_*, so accept any folder
  // carrying a meta.json and use pages.json's order as the sequence source.
  const crawlerPages = readJson(path.join(infoRoot, 'pages.json'));
  if (!Array.isArray(sourceIndex)) {
    sourceIndex = [];
    let items = [];
    try { items = fs.readdirSync(infoRoot, { withFileTypes: true }); } catch { items = []; }
    // Crawler's pages.json (if present) is the authoritative topo order; when
    // absent, fall back to the legacy page_NNN_* convention below.
    const orderedDirs = (Array.isArray(crawlerPages?.pages) ? crawlerPages.pages : [])
      .map((row) => path.basename(String(row?.page_dir || '')))
      .filter(Boolean);
    const dirSet = new Set(items.filter((item) => item.isDirectory()).map((item) => item.name));
    // Skip crawler internal dirs (_attempts, _dyn_tmp_*); only keep folders that
    // actually hold a meta.json.
    const seen = new Set();
    const collect = (dirName) => {
      if (!dirName || seen.has(dirName) || !dirSet.has(dirName)) return;
      seen.add(dirName);
      const meta = readJson(path.join(infoRoot, dirName, 'meta.json'));
      if (meta && typeof meta === 'object') sourceIndex.push({ page_id: dirName, ...meta });
    };
    orderedDirs.forEach(collect);
    if (!sourceIndex.length) {
      for (const item of items) {
        if (!item.isDirectory() || /^page_\d+_/i.test(item.name)) collect(item.name);
        else if (/^(?:activity|fragment|overlay|mode|route|dyn)_/i.test(item.name)) collect(item.name);
      }
    }
    // Sort by pages.json topo order when available; otherwise leave dir order.
    if (orderedDirs.length) {
      const rank = new Map(orderedDirs.map((dir, index) => [dir, index]));
      sourceIndex.sort((left, right) =>
        (rank.get(String(left?.page_id || '')) ?? Number.POSITIVE_INFINITY)
        - (rank.get(String(right?.page_id || '')) ?? Number.POSITIVE_INFINITY));
    }
  }
  if (!sourceIndex.length) return [];
  const byId = new Map(sourceIndex.map((page) => [String(page?.page_id || '').toLowerCase(), page]));
  const taskIds = progress
    ? Object.keys(progress.pages).filter((id) => byId.has(id.toLowerCase()))
    : sourceIndex.map((page) => String(page?.page_id || '')).filter(Boolean);
  if (!taskIds.length) return [];
  // Preserve sourceIndex order (pages.json topo order when present). Fall back
  // to a numeric prefix only for legacy page_NNN_* names.
  const orderRank = new Map(sourceIndex.map((page, index) => [String(page?.page_id || '').toLowerCase(), index]));
  taskIds.sort((left, right) =>
    (orderRank.get(left.toLowerCase()) ?? Number.POSITIVE_INFINITY)
    - (orderRank.get(right.toLowerCase()) ?? Number.POSITIVE_INFINITY)
    || Number(left.match(/(\d+)/)?.[1] || 0) - Number(right.match(/(\d+)/)?.[1] || 0));
  const plan = [];
  for (const taskId of taskIds) {
    const sourcePage = byId.get(taskId.toLowerCase());
    const sourcePath = Array.isArray(sourcePage?.click_path) ? sourcePage.click_path : [];
    const clickPath = sourcePath.map((step, stepIndex) => {
      const prefix = sourcePath.slice(0, stepIndex);
      const parentState = sourceIndex.find((page) => sameSourcePath(Array.isArray(page?.click_path) ? page.click_path : [], prefix));
      return sourceStepSelector(step, parentState);
    });
    const expectedVisible = sourcePath.length
      ? [...new Set((sourcePage?.clickable_elements || []).map((item) => String(item?.text || '').trim()).filter(Boolean))].slice(0, 6)
      : [];
    const sequence = Number(taskId.match(/page_(\d+)/i)?.[1])
      || (orderRank.has(taskId.toLowerCase()) ? orderRank.get(taskId.toLowerCase()) + 1 : 0)
      || plan.length + 1;
    plan.push({
      name: taskId,
      stateLabel: sourcePage?.label || sourcePage?.page_name || taskId,
      expectedNames: [entryName],
      sequence,
      cacheName: taskId,
      clickPath,
      expectedVisible,
      forbiddenVisible: [],
      captureScroll: Array.isArray(sourcePage?.screenshots) && sourcePage.screenshots.length > 1,
      taskId,
    });
  }
  return plan;
}

function localAndroidScreenshots(entry) {
  const infoRoot = uiInfoRootFor(entry);
  const plan = sourceUiCapturePlan(entry, path.basename(entry.path));
  if (!plan.length) return { complete: false, found: 0, planned: 0, root: infoRoot, missing: [] };
  const missing = [];
  let found = 0;
  for (const page of plan) {
    const pageDir = path.join(infoRoot, page.taskId || page.name);
    const validation = validateAndroidCapture(pageDir);
    if (validation.ok) found += 1;
    else missing.push({ page: page.taskId || page.name, reason: validation.reason });
  }
  return { complete: missing.length === 0, found, planned: plan.length, root: infoRoot, missing };
}

function arktsCapturePlan(entry) {
  const root = hmosCaptureProjectRoot(entry);
  const pageFiles = hmosPageFiles(root);
  const entryName = entryPageName(root);
  if (!Object.keys(entry.ui_page_bindings || {}).length) {
    const sourcePlan = sourceUiCapturePlan(entry, entryName);
    if (sourcePlan.length) return sourcePlan;
  }
  if (!entryName && !Object.keys(entry.ui_page_bindings || {}).length) return [];
  const entryFile = pageFiles.find((file) => path.basename(file, path.extname(file)) === entryName);
  const firstName = entryName || Object.keys(entry.ui_page_bindings || {})[0];
  const first = captureBinding(entry, firstName, 1);
  const plan = [{ name: firstName, expectedNames: [firstName], clickOrdinal: null, ...first }];
  if (entryFile && /\.cj$/i.test(entryFile)) {
    const planned = new Set(plan.map((item) => normalizedPage(item.name)));
    for (const [component, binding] of Object.entries(entry.ui_page_bindings || {})) {
      if (planned.has(normalizedPage(component)) || !Array.isArray(binding?.capture_click_path) || !binding.capture_click_path.length) continue;
      const bound = captureBinding(entry, component, plan.length + 1);
      plan.push({ name: component, stateLabel: binding.title || component, expectedNames: [binding.expected_page || firstName], ...bound });
    }
    return plan;
  }
  if (!entryFile) {
    const planned = new Set(plan.map((item) => normalizedPage(item.name)));
    for (const [component, binding] of Object.entries(entry.ui_page_bindings || {})) {
      if (planned.has(normalizedPage(component)) || !Array.isArray(binding?.capture_click_path) || !binding.capture_click_path.length) continue;
      const bound = captureBinding(entry, component, plan.length + 1);
      plan.push({ name: component, stateLabel: binding.title || component, expectedNames: [binding.expected_page || firstName], ...bound });
    }
    return plan;
  }
  const methods = etsMethods(readText(entryFile));
  const build = methods.get('build')?.body || '';
  for (const file of pageFiles) {
    const name = path.basename(file, path.extname(file));
    if (name === entryName || !/\bbuild\s*\(/.test(readText(file))) continue;
    let handler = '';
    for (const [methodName, method] of methods) {
      const routes = [...method.body.matchAll(/router\.(?:pushUrl|replaceUrl)\s*\([\s\S]*?url\s*:\s*["']pages\/([^"']+)["']/g)];
      if (routes.some((route) => normalizedPage(route[1]) === normalizedPage(name))) { handler = methodName; break; }
    }
    if (!handler) {
      plan.push({ name, error: `入口页没有找到跳转到 pages/${name} 的 router 路径`, ...captureBinding(entry, name, plan.length + 1) });
      continue;
    }
    const call = new RegExp(`\\bthis\\.${handler.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).exec(build);
    const clickOrdinal = call ? [...build.slice(0, call.index).matchAll(/\.onClick\s*\(/g)].length : 0;
    plan.push({
      name,
      handler,
      clickOrdinal,
      error: clickOrdinal > 0 ? '' : `无法确定 ${handler} 对应的入口点击位置`,
      expectedNames: [name],
      ...captureBinding(entry, name, plan.length + 1),
    });
  }
  const planned = new Set(plan.map((item) => normalizedPage(item.name)));
  for (const [component, binding] of Object.entries(entry.ui_page_bindings || {})) {
    if (planned.has(normalizedPage(component)) || !Array.isArray(binding?.capture_click_path) || !binding.capture_click_path.length) continue;
    const bound = captureBinding(entry, component, plan.length + 1);
    plan.push({
      name: component,
      stateLabel: binding.title || component,
      expectedNames: [binding.expected_page || entryName],
      clickPath: bound.clickPath,
      sequence: bound.sequence,
      cacheName: bound.cacheName,
      expectedVisible: bound.expectedVisible,
      forbiddenVisible: bound.forbiddenVisible,
      captureScroll: bound.captureScroll,
    });
    planned.add(normalizedPage(component));
  }
  return plan;
}

function clickCoordinate(metaFile, step, options = {}) {
  const clickable = readJson(metaFile)?.clickable_elements || [];
  if (step && typeof step === 'object') {
    const requestedValues = [...new Set([
      step.text,
      step.label,
      ...(Array.isArray(step.texts) ? step.texts : []),
    ].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean))];
    for (const requested of requestedValues) {
      const values = (candidate) => [candidate.text, candidate['content-desc'], candidate['resource-id']]
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean);
      // Match an exact label first.  Python's quick-capture helper also
      // accepts a contained keyword (for translated/annotated labels), so use
      // that only when no exact live-tree label exists.
      const item = clickable.find((candidate) => values(candidate).includes(requested))
        || clickable.find((candidate) => values(candidate).some((value) => value.includes(requested)));
      if (Array.isArray(item?.center) && item.center.length === 2) return item.center.map(Number);
      // HDC frequently puts the visible label on a non-clickable Text child
      // while the surrounding Row owns the click action. Resolve that label
      // back to its nearest clickable ancestor, matching the Python navigator.
      const xml = readText(path.join(path.dirname(metaFile), 'view.xml'));
      const stack = [];
      const tagPattern = /<node\b([^>]*?)(\/?)>|<\/node\s*>/gi;
      let tag;
      while ((tag = tagPattern.exec(xml))) {
        if (tag[0].startsWith('</')) { stack.pop(); continue; }
        const attrs = xmlAttributes(tag[1]);
        const labels = [attrs.text, attrs['content-desc'], attrs['resource-id']]
          .map((value) => String(value || '').trim().toLowerCase()).filter(Boolean);
        const current = { attrs };
        stack.push(current);
        if (labels.includes(requested) || labels.some((value) => value.includes(requested))) {
          const owner = [...stack].reverse().find((node) => (
            [node.attrs.clickable, node.attrs['long-clickable'], node.attrs.checkable].some(truthyXml)
          ));
          const bounds = String(owner?.attrs.bounds || '').match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
          if (bounds) {
            const [, x1, y1, x2, y2] = bounds.map(Number);
            return [Math.trunc((x1 + x2) / 2), Math.trunc((y1 + y2) / 2)];
          }
        }
        if (tag[2] === '/') stack.pop();
      }
    }
    if (options.requireLiveLabel) return null;
    const fallback = Array.isArray(step.center) && step.center.length === 2 ? step.center.map(Number) : null;
    step = Number(step.ordinal);
    if ((!Number.isInteger(step) || step < 1 || step > clickable.length) && fallback) return fallback;
  }
  const ordinal = Number(step);
  if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > clickable.length) return null;
  const center = clickable[ordinal - 1]?.center;
  return Array.isArray(center) && center.length === 2 ? center.map(Number) : null;
}

function permissionAllowCoordinate(metaFile) {
  const labels = [
    '本次使用时允许',
    '仅在使用时允许',
    '使用应用时允许',
    '本次使用允许',
    '使用时允许',
    '始终允许',
    '允许',
    'while using the app',
    'allow only while using the app',
    'only this time',
    'allow',
  ];
  for (const text of labels) {
    const coordinate = clickCoordinate(metaFile, { text });
    if (coordinate) return coordinate;
  }
  return null;
}

function isPermissionCapture(dir) {
  const meta = readJson(path.join(dir, 'meta.json')) || {};
  const xml = readText(path.join(dir, 'view.xml'));
  return normalizedPage(meta.page_name) === 'permissiongrantdialog'
    || /permission_dialog_vertical_button/i.test(xml)
    || /while using the app|allow only while using the app|only this time|allow(?: access)?/i.test(xml);
}

function toolEnvironment(executable, env = process.env) {
  const folder = path.dirname(executable);
  return { ...env, PATH: `${folder}${path.delimiter}${env.PATH || ''}` };
}

function hdcTargetArgs(target) {
  return target ? ['-t', target] : [];
}

function selectTarget(platform, targets, entry = {}) {
  const configured = String(platform === 'android' ? (entry.android_device || '') : (entry.hmos_device || '')).trim();
  if (configured) {
    if (!targets.includes(configured)) throw new Error(`Configured ${platform} device ${configured} is not connected; available: ${targets.join(', ') || 'none'}`);
    return configured;
  }
  if (platform === 'android') return targets.find((target) => /^emulator-/i.test(target)) || targets[0] || '';
  return targets[0] || '';
}

function copyAndroidCaptures(pendingRoot, captureRoot, expectedPackage = '') {
  const rows = readJson(path.join(pendingRoot, 'index.json'));
  if (!Array.isArray(rows) || !rows.length) throw new Error('Android 采集没有生成 index.json 页面记录');
  const verified = [];
  const rejected = [];
  for (const row of rows) {
    const pageId = String(row.page_id || '');
    const match = pageId.match(/^page_(\d+)_(.+)$/i);
    const sourceDir = path.join(pendingRoot, pageId);
    if (!match || !exists(path.join(sourceDir, 'meta.json')) || !exists(path.join(sourceDir, 'view.xml')) || !screenshotIn(sourceDir, false)) {
      rejected.push(pageId || '未知页面');
      continue;
    }
    if (expectedPackage) {
      const meta = readJson(path.join(sourceDir, 'meta.json')) || {};
      const foregroundEvidence = `${JSON.stringify(meta.activity_info || {})}\n${readText(path.join(sourceDir, 'view.xml'))}`.toLowerCase();
      if (!foregroundEvidence.includes(String(expectedPackage).toLowerCase())) {
        rejected.push(`${pageId}(非 ${expectedPackage} 前台)`);
        continue;
      }
    }
    verified.push({ sourceDir, finalDir: path.join(captureRoot, `android_page_${Number(match[1])}_${safeName(match[2])}`) });
  }
  // Validate the complete batch before replacing even one cached page.  A
  // permission sheet or launcher page discovered mid-crawl must not leave a
  // half-old/half-new cache that looks like a successful current-device run.
  if (rejected.length) throw new Error(`Android 采集有 ${rejected.length}/${rows.length} 个页面未通过前台应用/截图校验：${rejected.join('、')}`);
  if (!verified.length) throw new Error('Android 采集结果没有通过截图/meta 校验');
  for (const item of verified) {
    enrichCaptureMeta(item.sourceDir);
    atomicPromoteCapture(captureRoot, item.sourceDir, item.finalDir);
  }
  return verified.length;
}

function validateAndroidCapture(dir, expectedPackage = '', options = {}) {
  const metaFile = path.join(dir, 'meta.json');
  const meta = readJson(metaFile);
  const screenshot = screenshotIn(dir, false);
  const xmlFile = path.join(dir, 'view.xml');
  if (!meta || !exists(xmlFile) || !screenshot) return { ok: false, reason: '缺少 meta.json、view.xml 或截图文件' };
  if (expectedPackage) {
    const evidence = `${JSON.stringify(meta.activity_info || {})}\n${readText(xmlFile)}`.toLowerCase();
    if (!evidence.includes(String(expectedPackage).toLowerCase())) {
      return { ok: false, reason: `前台页面不属于 ${expectedPackage}` };
    }
  }
  if (options.mustDifferFromMeta && !captureStateChanged(options.mustDifferFromMeta, metaFile)) {
    return { ok: false, reason: '点击后页面结构没有变化，目标页面或弹窗实际未打开' };
  }
  return { ok: true, screenshot };
}

async function resetAndroidApp(packageName, device, context, cwd) {
  await context.runner(context.executable, ['-s', device, 'shell', 'am', 'force-stop', packageName], {
    cwd, timeoutMs: 15_000, env: context.env,
  });
  const launch = await context.runner(context.executable, ['-s', device, 'shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1'], {
    cwd, timeoutMs: 20_000, env: context.env,
  });
  if (launch.code !== 0) throw new Error(commandFailure(launch, 'Android 应用冷启动失败'));
  await new Promise((resolve) => setTimeout(resolve, Number(context.entry?.android_capture_settle_ms) || 4_000));
}

async function replayAndroidScroll(step, device, context, cwd) {
  const scroll = step?.scrollInfo;
  const count = Number(scroll?.scroll_index) || 0;
  const bounds = Array.isArray(scroll?.container_bounds) ? scroll.container_bounds.map(Number) : [];
  if (count < 1 || bounds.length !== 4 || bounds.some((value) => !Number.isFinite(value))) return;
  const [x1, y1, x2, y2] = bounds;
  const x = Math.trunc((x1 + x2) / 2);
  const fromY = Math.trunc(y1 + ((y2 - y1) * 0.7));
  const toY = Math.trunc(y1 + ((y2 - y1) * 0.3));
  for (let index = 0; index < count; index += 1) {
    const result = await context.runner(context.executable, ['-s', device, 'shell', 'input', 'swipe', String(x), String(fromY), String(x), String(toY), '300'], {
      cwd, timeoutMs: 15_000, env: context.env,
    });
    if (result.code !== 0) throw new Error(commandFailure(result, 'Android 导航滚动失败'));
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

async function captureAndroidPage(dir, device, context, cwd, maxScrolls) {
  const result = await context.runner(resolvePython(toolEnvironment(context.executable, context.env)), [
    PAGE_CAPTURE_SCRIPT, '--device', 'adb', '--serial', device, '-o', dir,
    '--max-scrolls', String(maxScrolls),
  ], {
    cwd,
    timeoutMs: Number(context.entry?.android_page_capture_timeout_ms) || 90_000,
    env: toolEnvironment(context.executable, context.env),
  });
  if (result.code !== 0) throw new Error(commandFailure(result, 'Android 当前页面截图失败'));
  if (!exists(path.join(dir, 'meta.json'))) throw new Error('Android 当前页面截图没有生成 meta.json');
  enrichCaptureMeta(dir);
  return path.join(dir, 'meta.json');
}

async function captureAndroidPlan(entry, plan, packageName, device, context, cwd, captureRoot) {
  const errors = [];
  let captured = 0;
  for (const page of plan) {
    const pendingDir = path.join(captureRoot, `.pending_android_${process.pid}_${page.sequence}_${safeName(page.cacheName)}`);
    const finalDir = path.join(captureRoot, `android_page_${page.sequence}_${safeName(page.cacheName)}`);
    if (exists(pendingDir)) removeGeneratedDir(captureRoot, pendingDir);
    const navigationDirs = [];
    try {
      await resetAndroidApp(packageName, device, { ...context, entry }, cwd);
      const clickPath = Array.isArray(page.clickPath) ? page.clickPath : [];
      let beforeFinalClick = '';
      for (let stepIndex = 0; stepIndex < clickPath.length; stepIndex += 1) {
        const step = clickPath[stepIndex];
        await replayAndroidScroll(step, device, context, cwd);
        const navigationDir = path.join(captureRoot, `.pending_android_navigation_${process.pid}_${page.sequence}_${stepIndex}`);
        navigationDirs.push(navigationDir);
        if (exists(navigationDir)) removeGeneratedDir(captureRoot, navigationDir);
        const metaFile = await captureAndroidPage(navigationDir, device, { ...context, entry }, cwd, 0);
        const click = clickCoordinate(metaFile, step);
        if (!click) throw new Error(`导航第 ${stepIndex + 1} 步没有找到目标交互点`);
        beforeFinalClick = metaFile;
        const inputArgs = step.longClickable
          ? ['-s', device, 'shell', 'input', 'swipe', String(click[0]), String(click[1]), String(click[0]), String(click[1]), '800']
          : ['-s', device, 'shell', 'input', 'tap', String(click[0]), String(click[1])];
        const clickResult = await context.runner(context.executable, inputArgs, { cwd, timeoutMs: 15_000, env: context.env });
        if (clickResult.code !== 0) throw new Error(commandFailure(clickResult, `Android 导航第 ${stepIndex + 1} 步点击失败`));
        await new Promise((resolve) => setTimeout(resolve, Number(entry.capture_navigation_wait_ms) || 1_200));
      }
      const maxScrolls = page.captureScroll === false ? 0 : (Number(entry.capture_max_scrolls) || 10);
      await captureAndroidPage(pendingDir, device, { ...context, entry }, cwd, maxScrolls);
      const validation = validateAndroidCapture(pendingDir, packageName, {
        mustDifferFromMeta: clickPath.length ? beforeFinalClick : '',
      });
      if (!validation.ok) throw new Error(validation.reason);
      atomicPromoteCapture(captureRoot, pendingDir, finalDir);
      captured += 1;
    } catch (error) {
      if (exists(pendingDir)) removeGeneratedDir(captureRoot, pendingDir);
      errors.push(`${page.name}: ${error.message || error}`);
    } finally {
      for (const dir of navigationDirs) if (exists(dir)) removeGeneratedDir(captureRoot, dir);
    }
  }
  return { captured, planned: plan.length, errors };
}

function syncAndroidUiInfo(pendingRoot, destinationRoot) {
  if (!destinationRoot || !exists(path.join(pendingRoot, 'index.json'))) return;
  const destination = path.resolve(destinationRoot);
  const stage = `${destination}.dashboard-pending-${process.pid}`;
  const previous = `${destination}.dashboard-previous`;
  fs.rmSync(stage, { recursive: true, force: true });
  if (exists(destination)) fs.cpSync(destination, stage, { recursive: true });
  else fs.mkdirSync(stage, { recursive: true });
  for (const item of fs.readdirSync(stage, { withFileTypes: true })) {
    if (item.isDirectory() && /^page_\d+_/i.test(item.name)) fs.rmSync(path.join(stage, item.name), { recursive: true, force: true });
    else if (item.isFile() && ['index.json', 'report.html'].includes(item.name)) fs.rmSync(path.join(stage, item.name), { force: true });
  }
  for (const item of fs.readdirSync(pendingRoot, { withFileTypes: true })) {
    if (!(item.isDirectory() && /^page_\d+_/i.test(item.name)) && !['index.json', 'report.html'].includes(item.name)) continue;
    fs.cpSync(path.join(pendingRoot, item.name), path.join(stage, item.name), { recursive: true });
  }
  fs.rmSync(previous, { recursive: true, force: true });
  if (exists(destination)) fs.renameSync(destination, previous);
  try {
    fs.renameSync(stage, destination);
    fs.rmSync(previous, { recursive: true, force: true });
  } catch (error) {
    if (exists(destination)) fs.rmSync(destination, { recursive: true, force: true });
    if (exists(previous)) fs.renameSync(previous, destination);
    throw error;
  }
}

async function captureAndroidEntry(entry, device, context) {
  const packageName = androidPackage(entry);
  if (!packageName) throw new Error('无法从 AndroidManifest.xml 或 build.gradle 确定 Android 包名');
  if (!exists(PAGE_CAPTURE_SCRIPT)) throw new Error(`找不到 Android 当前页面采集器：${PAGE_CAPTURE_SCRIPT}`);
  const captureRoot = captureRootFor(entry);
  fs.mkdirSync(captureRoot, { recursive: true });
  const androidWorkingRoot = entry.android_project_dir && exists(entry.android_project_dir)
    ? entry.android_project_dir
    : entry.path;
  const plan = sourceUiCapturePlan(entry, path.basename(entry.path));
  if (!plan.length) throw new Error('ui_info/index.json 与 batch_progress.json 中没有可重放的页面路径；看板不会猜测固定页面数量');
  const apk = latestAndroidApk(entry);
  if (apk) {
    const install = await context.runner(context.executable, ['-s', device, 'install', '-r', apk], {
      cwd: androidWorkingRoot, timeoutMs: Number(entry.android_install_timeout_ms) || 90_000, env: context.env,
    });
    if (install.code !== 0 || !/success/i.test(`${install.stdout || ''}\n${install.stderr || ''}`)) {
      throw new Error(commandFailure(install, `Android APK 安装失败：${apk}`));
    }
  } else {
    const installed = await context.runner(context.executable, ['-s', device, 'shell', 'pm', 'path', packageName], {
      cwd: androidWorkingRoot, timeoutMs: 15_000, env: context.env,
    });
    if (installed.code !== 0 || !/package:/i.test(`${installed.stdout || ''}\n${installed.stderr || ''}`)) {
      throw new Error(`模拟器中未安装 ${packageName}，且未在 Android 工程 build/outputs/apk 下找到可安装 APK`);
    }
  }
  // ui_info is the finite capture contract. Each listed page is reached by
  // replaying its click_path, captured, validated and promoted immediately.
  // No arbitrary page count participates in this normal dashboard path.
  return captureAndroidPlan(entry, plan, packageName, device, context, androidWorkingRoot, captureRoot);
}

async function runHdc(executable, args, context, timeoutMs = 30_000) {
  const result = await context.runner(executable, [...hdcTargetArgs(context.device), ...args], { cwd: context.cwd, timeoutMs, env: context.env });
  if (result.code !== 0) throw new Error(commandFailure(result, `hdc ${args.join(' ')} 失败`));
  return result;
}

async function launchHmosAbility(entry, identity, context) {
  const projectRoot = hmosCaptureProjectRoot(entry);
  // `aa force-stop` is best-effort: a first install or platform version can
  // report a non-zero code even though the following cold start is valid.
  // The start command itself remains a strict, receipt-validated gate.
  await context.runner(context.executable, [...hdcTargetArgs(context.device), 'shell', 'aa', 'force-stop', identity.bundle], {
    cwd: projectRoot, timeoutMs: 15_000, env: context.env,
  });
  const result = await runHdc(context.executable, ['shell', 'aa', 'start', '-a', identity.ability, '-b', identity.bundle], { ...context, cwd: projectRoot });
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (!/start ability successfully/i.test(output)) {
    throw new Error(`aa start 未返回标准成功回执：${output.trim().slice(-400) || '无输出'}`);
  }
}

async function captureHdcState(captureRoot, outputDir, projectRoot, context, maxScrolls = 0, attempts = 3) {
  const limit = Math.max(1, Number(attempts) || 1);
  let result = { code: null, stdout: '', stderr: '' };
  for (let attempt = 1; attempt <= limit; attempt += 1) {
    if (exists(outputDir)) removeGeneratedDir(captureRoot, outputDir);
    result = await context.runner(resolvePython(context.env), [
      PAGE_CAPTURE_SCRIPT, '--device', 'hdc', '--serial', context.device,
      '-o', outputDir, '--max-scrolls', String(maxScrolls),
    ], { cwd: projectRoot, timeoutMs: context.timeoutMs || 90_000, env: context.env });
    if (result.code === 0 && exists(path.join(outputDir, 'meta.json'))) {
      return { ok: true, result, attempts: attempt };
    }
    if (exists(outputDir)) removeGeneratedDir(captureRoot, outputDir);
    if (attempt < limit) await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
  }
  return { ok: false, result, attempts: limit };
}

async function captureHmosEntry(entry, context) {
  const projectRoot = hmosCaptureProjectRoot(entry);
  const hap = latestSignedHap(projectRoot, entry.hmos_hap);
  if (!hap) throw new Error('没有找到可安装的 *-signed.hap（unsigned HAP 不用于真机采集）');
  const identity = hmosIdentity(projectRoot);
  if (!identity.bundle || !identity.ability) throw new Error('无法从 app.json5/module.json5 确定 bundleName 或 mainElement');
  if (!exists(PAGE_CAPTURE_SCRIPT)) throw new Error(`找不到 HDC 页面采集器：${PAGE_CAPTURE_SCRIPT}`);
  const captureRoot = captureRootFor(entry);
  fs.mkdirSync(captureRoot, { recursive: true });
  const fullPlan = arktsCapturePlan(entry);
  const requestedSequences = new Set((Array.isArray(entry.hmos_capture_sequences) ? entry.hmos_capture_sequences : [])
    .map(Number).filter((value) => Number.isInteger(value) && value > 0));
  const plan = requestedSequences.size
    ? fullPlan.filter((page) => requestedSequences.has(Number(page.sequence)))
    : fullPlan;
  if (!plan.length) throw new Error('No ArkTS page was discovered in the entry module; configure ui_page_bindings for explicit capture navigation');
  // Match the Python quick-capture lifecycle: reset any DevEco-controlled or
  // stale installed copy once at the start of the batch, then install once.
  // Each planned screenshot below only cold-starts and navigates the app.
  await context.runner(context.executable, [...hdcTargetArgs(context.device), 'uninstall', identity.bundle], {
    cwd: projectRoot, timeoutMs: 30_000, env: context.env,
  });
  const install = await context.runner(context.executable, [...hdcTargetArgs(context.device), 'install', '-r', hap], { cwd: projectRoot, timeoutMs: 90_000, env: context.env });
  const installOutput = `${install.stdout || ''}\n${install.stderr || ''}`;
  if (install.code !== 0 && !/successfully/i.test(installOutput)) throw new Error(`HAP 安装失败：${commandFailure(install, '未知错误')}`);
  let captured = 0;
  let entryMeta = '';
  const errors = [];
  const captureAttempts = Math.max(1, Number(entry.hmos_capture_attempts) || 3);
  const captureTimeoutMs = Number(entry.hmos_capture_timeout_ms) || 90_000;
  const stateRetryLimit = Math.max(0, Number(entry.hmos_state_retry_limit) || 2);
  const captureContext = { ...context, timeoutMs: captureTimeoutMs };
  for (const page of plan) {
    if (page.error) { errors.push(`${page.name}: ${page.error}`); continue; }
    const pendingDir = path.join(captureRoot, `.pending_hmos_${page.sequence}_${safeName(page.cacheName)}_${process.pid}`);
    const finalDir = path.join(captureRoot, `hmos_page_${page.sequence}_${safeName(page.cacheName)}`);
    const cachedMeta = path.join(finalDir, 'meta.json');
    if (exists(pendingDir)) removeGeneratedDir(captureRoot, pendingDir);
    await launchHmosAbility(entry, identity, context);
    // A live weather page can still be replacing its startup/loading layer at
    // 1.5s. Clicking during that transition is accepted by `uiInput` but is
    // discarded by ArkUI, which previously saved the unchanged home page as a
    // secondary state. Match the stable manual/Android capture settle window.
    await new Promise((resolve) => setTimeout(resolve, Number(entry.capture_launch_wait_ms) || 4_000));
    const clickPath = page.clickPath || (page.clickOrdinal ? [page.clickOrdinal] : []);
    let currentMeta = entryMeta;
    let navigationFailed = false;
    const traversed = [];
    if (clickPath.length) {
      const rootStateDir = path.join(captureRoot, `.pending_navigation_${process.pid}_${page.sequence}_root`);
      if (exists(rootStateDir)) removeGeneratedDir(captureRoot, rootStateDir);
      let rootCapture = await captureHdcState(captureRoot, rootStateDir, projectRoot, captureContext, 0, captureAttempts);
      let rootState = rootCapture.result;
      if (!rootCapture.ok) {
        errors.push(`${page.name}: 首轮内重试 ${rootCapture.attempts} 次后仍无法采集导航起点页面`);
        navigationFailed = true;
      } else {
        enrichCaptureMeta(rootStateDir);
        currentMeta = path.join(rootStateDir, 'meta.json');
      }
      // A newly installed app can present multiple permission sheets one
      // after another. Drain every sheet before resolving an ordinal click;
      // otherwise "first clickable" refers to the system dialog instead of
      // the app's search/settings button and the exposed home page is falsely
      // recorded as the requested secondary state.
      let rootPermissionAttempts = 0;
      while (!navigationFailed && isPermissionCapture(rootStateDir) && rootPermissionAttempts < 4) {
        const permissionCenter = permissionAllowCoordinate(currentMeta);
        if (!permissionCenter) {
          errors.push(`${page.name}: 导航前检测到系统权限弹窗，但没有找到允许按钮`);
          navigationFailed = true;
          break;
        }
        await runHdc(context.executable, ['shell', 'uitest', 'uiInput', 'click', String(permissionCenter[0]), String(permissionCenter[1])], { ...context, cwd: projectRoot });
        removeGeneratedDir(captureRoot, rootStateDir);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        rootCapture = await captureHdcState(captureRoot, rootStateDir, projectRoot, captureContext, 0, captureAttempts);
        rootState = rootCapture.result;
        if (!rootCapture.ok) {
          errors.push(`${page.name}: 处理系统权限弹窗后首轮内重试 ${rootCapture.attempts} 次仍无法重新采集导航起点`);
          navigationFailed = true;
          break;
        }
        enrichCaptureMeta(rootStateDir);
        currentMeta = path.join(rootStateDir, 'meta.json');
        rootPermissionAttempts += 1;
      }
      if (!navigationFailed && isPermissionCapture(rootStateDir)) {
        errors.push(`${page.name}: 连续处理 ${rootPermissionAttempts} 次后仍是系统权限弹窗`);
        navigationFailed = true;
      }
    }
    if (navigationFailed) continue;
    for (let stepIndex = 0; stepIndex < clickPath.length; stepIndex += 1) {
      const step = clickPath[stepIndex];
      const click = clickCoordinate(currentMeta, step);
      if (!click) {
        const stepLabel = typeof step === 'object' ? (step.text || step.label || step.ordinal) : step;
        errors.push(`${page.name}: 当前状态没有找到点击项 ${stepLabel}`);
        navigationFailed = true;
        break;
      }
      await runHdc(context.executable, ['shell', 'uitest', 'uiInput', 'click', String(click[0]), String(click[1])], { ...context, cwd: projectRoot });
      await new Promise((resolve) => setTimeout(resolve, Number(entry.capture_navigation_wait_ms) || 1_200));
      traversed.push(step);
      if (stepIndex < clickPath.length - 1) {
        const navigationDir = path.join(captureRoot, `.pending_navigation_${process.pid}_${page.sequence}_${stepIndex}`);
        if (exists(navigationDir)) removeGeneratedDir(captureRoot, navigationDir);
        let navigationCapture = await captureHdcState(captureRoot, navigationDir, projectRoot, captureContext, 0, captureAttempts);
        if (!navigationCapture.ok) {
          errors.push(`${page.name}: 中间导航状态首轮内重试 ${navigationCapture.attempts} 次后仍采集失败`);
          navigationFailed = true;
          break;
        }
        enrichCaptureMeta(navigationDir);
        const nextStep = clickPath[stepIndex + 1];
        let nextMeta = path.join(navigationDir, 'meta.json');
        let transitionRetries = 0;
        // A successful dump only proves that *some* state was captured. It
        // does not prove the preceding click opened the requested layer. Do
        // not advance to Android fallback coordinates until the next live
        // HarmonyOS click target is actually visible.
        while (!clickCoordinate(nextMeta, nextStep, { requireLiveLabel: true }) && transitionRetries < stateRetryLimit) {
          transitionRetries += 1;
          await runHdc(context.executable, ['shell', 'uitest', 'uiInput', 'click', String(click[0]), String(click[1])], { ...context, cwd: projectRoot });
          await new Promise((resolve) => setTimeout(resolve, (Number(entry.capture_navigation_wait_ms) || 1_200) + transitionRetries * 600));
          navigationCapture = await captureHdcState(captureRoot, navigationDir, projectRoot, captureContext, 0, captureAttempts);
          if (!navigationCapture.ok) break;
          enrichCaptureMeta(navigationDir);
          nextMeta = path.join(navigationDir, 'meta.json');
        }
        if (!navigationCapture.ok) {
          const nextLabel = typeof nextStep === 'object' ? (nextStep.text || nextStep.label || nextStep.ordinal) : nextStep;
          errors.push(`${page.name}: 点击第 ${stepIndex + 1} 步后的中间状态采集失败，下一目标为 ${nextLabel}`);
          navigationFailed = true;
          break;
        }
        currentMeta = nextMeta;
      }
    }
    if (navigationFailed) continue;
    const maxScrolls = page.captureScroll === false ? 0 : (Number(entry.capture_max_scrolls) || 10);
    let pageCapture = await captureHdcState(captureRoot, pendingDir, projectRoot, captureContext, maxScrolls, captureAttempts);
    let result = pageCapture.result;
    if (!pageCapture.ok) {
      errors.push(`${page.name}: 首轮内重试 ${pageCapture.attempts} 次后截图仍失败：${commandFailure(result, '截图命令失败')}`);
      // A long-scroll frame can fail after a valid entry capture was already
      // promoted by a previous attempt. Keep navigation independent: reuse
      // that validated entry geometry so one flaky frame does not suppress
      // every secondary page in the same freshly installed app.
      if (!clickPath.length && exists(cachedMeta)) entryMeta = cachedMeta;
      continue;
    }
    let meta = enrichCaptureMeta(pendingDir, { expectedVisible: page.expectedVisible });
    let pageXml = readText(path.join(pendingDir, 'view.xml'));
    let permissionDialog = normalizedPage(meta.page_name) === 'permissiongrantdialog'
      || /本次使用允许|使用时允许|允许访问|while using the app|only this time|allow(?: access)?/i.test(pageXml);
    let permissionFailed = false;
    let permissionAttempts = 0;
    while (permissionDialog && permissionAttempts < 3) {
      const permissionCenter = permissionAllowCoordinate(path.join(pendingDir, 'meta.json'));
      if (!permissionCenter) {
        removeGeneratedDir(captureRoot, pendingDir);
        errors.push(`${page.name}: 检测到系统权限弹窗，但没有找到“允许”按钮，已保留旧缓存`);
        permissionFailed = true;
        break;
      }
      await runHdc(context.executable, ['shell', 'uitest', 'uiInput', 'click', String(permissionCenter[0]), String(permissionCenter[1])], { ...context, cwd: projectRoot });
      removeGeneratedDir(captureRoot, pendingDir);
      await new Promise((resolve) => setTimeout(resolve, 800));
      pageCapture = await captureHdcState(captureRoot, pendingDir, projectRoot, captureContext, maxScrolls, captureAttempts);
      result = pageCapture.result;
      if (!pageCapture.ok) {
        errors.push(`${page.name}: 权限弹窗处理后首轮内重试 ${pageCapture.attempts} 次仍截图失败，已保留旧缓存`);
        permissionFailed = true;
        break;
      }
      meta = enrichCaptureMeta(pendingDir, { expectedVisible: page.expectedVisible });
      pageXml = readText(path.join(pendingDir, 'view.xml'));
      permissionDialog = normalizedPage(meta.page_name) === 'permissiongrantdialog'
        || /本次使用允许|使用时允许|允许访问|while using the app|only this time|allow(?: access)?/i.test(pageXml);
      permissionAttempts += 1;
    }
    if (permissionFailed) continue;
    if (permissionDialog) {
      removeGeneratedDir(captureRoot, pendingDir);
      errors.push(`${page.name}: 连续处理 ${permissionAttempts} 次后仍是系统权限弹窗，拒绝把它保存为应用页面`);
      continue;
    }
    let validationBaselineMeta = currentMeta;
    const validatePending = () => validateHmosCapture(pendingDir, page.expectedNames || [page.name], {
      // A cold Ability launch (and, for secondary pages, a just-validated
      // entry click path) is an independent runtime fingerprint. Some HDC
      // versions still omit pagePath and report "unknown"; allow that narrow
      // case while continuing to reject every explicit mismatched page name.
      allowUnknown: true,
      expectedBundle: identity.bundle,
      requireBundle: true,
      expectedVisible: page.expectedVisible,
      forbiddenVisible: page.forbiddenVisible,
      mustDifferFromMeta: clickPath.length ? validationBaselineMeta : '',
    });
    let validation = validatePending();
    let stateRetries = 0;
    let stateRetryFailure = '';
    // A page click can be accepted by uitest while ArkUI is still replacing
    // the previous layer. Recover inside this one startup batch: inspect the
    // rejected state, resume from the latest click-path step still visible,
    // replay the remaining suffix, and recapture. This is finite work in the
    // first round; it does not restore background polling or browser-triggered
    // screenshots.
    while (!validation.ok
      && clickPath.length
      && stateRetries < stateRetryLimit
      && /目标状态缺少可见内容|点击后页面结构没有变化/.test(validation.reason)) {
      stateRetries += 1;
      // Validation scopes markers to the expected *final* page. When the
      // rejected state is still a modal, that intentionally hides the modal
      // controls from meta.clickable_elements. Re-enrich without final-page
      // scoping before recovery so English/Русский (or another top overlay
      // action) remains clickable.
      enrichCaptureMeta(pendingDir);
      let replayMeta = path.join(pendingDir, 'meta.json');
      let resumeAt = -1;
      for (let index = clickPath.length - 1; index >= 0; index -= 1) {
        if (clickCoordinate(replayMeta, clickPath[index], { requireLiveLabel: true })) {
          resumeAt = index;
          break;
        }
      }
      if (resumeAt >= 0) {
        for (let index = resumeAt; index < clickPath.length; index += 1) {
          const retryClick = clickCoordinate(replayMeta, clickPath[index]);
          if (!retryClick) {
            stateRetryFailure = `首轮状态重试 ${stateRetries} 无法继续点击第 ${index + 1} 步`;
            break;
          }
          if (index === clickPath.length - 1) {
            if (path.resolve(path.dirname(replayMeta)) === path.resolve(pendingDir)) {
              const retryBaselineDir = path.join(captureRoot, `.pending_navigation_${process.pid}_${page.sequence}_retry_${stateRetries}_baseline`);
              if (exists(retryBaselineDir)) removeGeneratedDir(captureRoot, retryBaselineDir);
              fs.cpSync(pendingDir, retryBaselineDir, { recursive: true });
              validationBaselineMeta = path.join(retryBaselineDir, 'meta.json');
            } else {
              validationBaselineMeta = replayMeta;
            }
          }
          await runHdc(context.executable, ['shell', 'uitest', 'uiInput', 'click', String(retryClick[0]), String(retryClick[1])], { ...context, cwd: projectRoot });
          await new Promise((resolve) => setTimeout(resolve, (Number(entry.capture_navigation_wait_ms) || 1_200) + stateRetries * 600));
          if (index < clickPath.length - 1) {
            const retryNavigationDir = path.join(captureRoot, `.pending_navigation_${process.pid}_${page.sequence}_retry_${stateRetries}_${index}`);
            const retryNavigation = await captureHdcState(captureRoot, retryNavigationDir, projectRoot, captureContext, 0, captureAttempts);
            if (!retryNavigation.ok) {
              stateRetryFailure = `首轮状态重试 ${stateRetries} 的中间导航采集失败`;
              break;
            }
            enrichCaptureMeta(retryNavigationDir);
            replayMeta = path.join(retryNavigationDir, 'meta.json');
          }
        }
      } else {
        await new Promise((resolve) => setTimeout(resolve, 1_200 + stateRetries * 600));
      }
      if (stateRetryFailure) break;
      pageCapture = await captureHdcState(captureRoot, pendingDir, projectRoot, captureContext, maxScrolls, captureAttempts);
      if (!pageCapture.ok) {
        stateRetryFailure = `首轮状态重试 ${stateRetries} 后截图命令仍失败`;
        break;
      }
      meta = enrichCaptureMeta(pendingDir, { expectedVisible: page.expectedVisible });
      pageXml = readText(path.join(pendingDir, 'view.xml'));
      validation = validatePending();
    }
    if (!validation.ok) {
      const retryNote = stateRetries ? `；首轮内部已重试 ${stateRetries} 次${stateRetryFailure ? `（${stateRetryFailure}）` : ''}` : '';
      const rejectedDir = path.join(captureRoot, `.rejected_hmos_${page.sequence}_${safeName(page.cacheName)}`);
      if (exists(rejectedDir)) removeGeneratedDir(captureRoot, rejectedDir);
      if (exists(pendingDir)) {
        fs.renameSync(pendingDir, rejectedDir);
        writeJson(path.join(rejectedDir, 'rejection.json'), {
          page: page.name,
          reason: validation.reason,
          state_retries: stateRetries,
          captured_at: new Date().toISOString(),
        });
      }
      errors.push(`${page.name}: ${validation.reason}${retryNote}，失败证据已保留，旧缓存未覆盖`);
      if (!clickPath.length && exists(cachedMeta)) entryMeta = cachedMeta;
      continue;
    }
    atomicPromoteCapture(captureRoot, pendingDir, finalDir);
    const promotedMeta = path.join(finalDir, 'meta.json');
    if (!clickPath.length) entryMeta = promotedMeta;
    captured += 1;
  }
  for (const item of fs.readdirSync(captureRoot, { withFileTypes: true })) {
    if (!item.isDirectory() || !item.name.startsWith(`.pending_navigation_${process.pid}_`)) continue;
    removeGeneratedDir(captureRoot, path.join(captureRoot, item.name));
  }
  if (!captured) throw new Error(errors.join('；') || '没有页面通过 HDC 采集校验');
  return { captured, planned: plan.length, errors };
}

function platformState(status, detail = '', extra = {}) {
  return { status, detail, usingCache: status !== 'ready', updatedAt: new Date().toISOString(), ...extra };
}

class DeviceCaptureManager {
  constructor(entries, options = {}) {
    this.entries = entries;
    this.runner = options.runner || runCommand;
    this.env = { ...process.env, ...(options.env || {}) };
    if (!this.env.HOMETRANS_ADB) this.env.HOMETRANS_ADB = entries.map((entry) => entry.android_adb).find(Boolean) || '';
    if (!this.env.HOMETRANS_HDC) this.env.HOMETRANS_HDC = entries.map((entry) => entry.hmos_hdc).find(Boolean) || '';
    if (!this.env.ANDROID_HOME && !this.env.ANDROID_SDK_ROOT) {
      const sdk = entries.map(androidSdkFromEntry).find(Boolean);
      if (sdk) this.env.ANDROID_SDK_ROOT = sdk;
    }
    if (!this.env.DEVECO_SDK_HOME && !this.env.HARMONYOS_SDK_HOME && !this.env.OHOS_SDK_HOME) {
      const sdk = entries.map(hmosSdkFromEntry).find(Boolean);
      if (sdk) this.env.DEVECO_SDK_HOME = sdk;
    }
    this.pollMs = options.pollMs || 2_000;
    this.startupDeviceWaitMs = options.startupDeviceWaitMs ?? STARTUP_DEVICE_WAIT_MS;
    this.retryAfterMs = options.retryAfterMs ?? Number.POSITIVE_INFINITY;
    this.timer = null;
    this.started = false;
    this.refreshing = false;
    this.attempts = { android: { signature: '', at: 0, failed: false }, hmos: { signature: '', at: 0, failed: false } };
    this.state = {
      android: platformState('checking', '正在检查 ADB 设备'),
      hmos: platformState('checking', '正在检查 HDC 设备'),
    };
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  async refresh(options = {}) {
    if (this.refreshing) return this.snapshot();
    this.refreshing = true;
    try {
      const localAndroid = this.entries.map(localAndroidScreenshots);
      const reuseAndroid = localAndroid.length > 0 && localAndroid.every((item) => item.complete);
      const [adb, hdc] = await Promise.all([
        reuseAndroid ? Promise.resolve(null) : detectAdb(this.runner, this.env),
        detectHdc(this.runner, this.env),
      ]);
      // Detection and capture are independent per platform. Starting the
      // dashboard launches one Android crawl and one HarmonyOS capture batch
      // concurrently; a slow source crawl must not delay the target device.
      await Promise.all([
        reuseAndroid
          ? Promise.resolve(this.#useLocalAndroidScreenshots(localAndroid))
          : this.#refreshPlatform('android', adb, options.force),
        this.#refreshPlatform('hmos', hdc, options.force),
      ]);
      return this.snapshot();
    } finally {
      this.refreshing = false;
    }
  }

  #useLocalAndroidScreenshots(evidence) {
    const captured = evidence.reduce((total, item) => total + item.found, 0);
    const roots = evidence.map((item) => item.root);
    this.attempts.android = { signature: `local:${roots.join('|')}`, at: Date.now(), failed: false };
    this.state.android = platformState(
      'ready',
      `已复用本地 Android UI 快照 ${captured} 个（缓存完整，跳过重新采集）`,
      { captured, roots, targets: [], usingCache: true, source: 'local-ui-info' },
    );
  }

  async #refreshPlatform(platform, connection, force = false) {
    if (!connection.connected) {
      this.attempts[platform] = { signature: '', at: 0, failed: false };
      this.state[platform] = platformState('disconnected', connection.detail, { targets: [] });
      return;
    }
    const signature = connection.targets.join('|');
    const prior = this.attempts[platform];
    const retryDue = prior.failed && Date.now() - prior.at >= this.retryAfterMs;
    if (!force && prior.signature === signature && !retryDue) return;
    this.attempts[platform] = { signature, at: Date.now(), failed: false };
    this.state[platform] = platformState('capturing', `${connection.detail}，正在主动采集`, { targets: connection.targets, usingCache: true });
    const errors = [];
    let captured = 0;
    for (const entry of this.entries) {
      try {
        entry.ui_capture_dir = captureRootFor(entry);
        const device = selectTarget(platform, connection.targets, entry);
        if (platform === 'android') {
          const result = await captureAndroidEntry(entry, device, { runner: this.runner, executable: connection.executable, env: this.env });
          captured += result.captured;
          errors.push(...result.errors.map((error) => `${entry.name}/${error}`));
        } else {
          const result = await captureHmosEntry(entry, { runner: this.runner, executable: connection.executable, device, env: toolEnvironment(connection.executable, this.env) });
          captured += result.captured;
          errors.push(...result.errors.map((error) => `${entry.name}/${error}`));
        }
      } catch (error) {
        errors.push(`${entry.name}: ${error.message || error}`);
      }
    }
    if (errors.length) {
      this.attempts[platform].failed = true;
      // Keep the status bar readable: the per-page failure details (often long,
      // e.g. "activity_MainActivity: 首轮内重试 3 次后截图仍失败：…") are kept
      // on `errors` for debugging, NOT dumped into the one-line caption. The
      // renderLiveCaptureState bar already prefixes "本地缓存回退 · " when
      // status==='error', so detail here only states the success/failure tally.
      const label = platform === 'android' ? 'Android' : 'HarmonyOS';
      this.state[platform] = platformState(
        'error',
        `${label} 主动采集 ${captured}/${captured + errors.length} 页成功，其余已用缓存`,
        { targets: connection.targets, captured, errors, errorCount: errors.length },
      );
    } else {
      this.state[platform] = platformState('ready', `已从当前${platform === 'android' ? ' Android 模拟器/真机' : ' HarmonyOS 真机'}主动采集 ${captured} 个页面`, { targets: connection.targets, captured, usingCache: false });
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    // One command invocation means one capture round. Browser reloads and
    // long-running server lifetime only rescan artifacts; they never recapture
    // a page or reinstall an app behind the user's back.
    const startedAt = Date.now();
    const tick = () => void this.refresh({ force: false }).then(() => {
      const androidAttempted = Boolean(this.attempts.android.signature);
      const hmosAttempted = Boolean(this.attempts.hmos.signature);
      if (androidAttempted && hmosAttempted) this.stop();
      else if (Date.now() - startedAt >= this.startupDeviceWaitMs) this.stop();
    }).catch((error) => {
      const detail = error?.stack || error?.message || String(error);
      // Device capture is auxiliary. A failure must remain visible in the
      // dashboard and fall back to cache, never terminate the HTTP service.
      this.state.android = platformState('error', `设备采集异常，正在使用本地缓存：${detail}`, { errors: [detail] });
      this.state.hmos = platformState('error', `设备采集异常，正在使用本地缓存：${detail}`, { errors: [detail] });
      console.error(`[hmos-dashboard] 设备采集异常（看板服务继续运行）：${detail}`);
    });
    // No capture timer: one dashboard process performs exactly one startup
    // round. Browser refreshes only reread artifacts.
    tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export {
  DeviceCaptureManager,
  androidPackage,
  androidSdkFromEntry,
  arktsCapturePlan,
  atomicPromoteCapture,
  captureStateChanged,
  clickCoordinate,
  clickableElementsFromXml,
  captureAndroidEntry,
  captureHdcState,
  copyAndroidCaptures,
  detectAdb,
  detectHdc,
  enrichCaptureMeta,
  entryPageName,
  findExecutable,
  hmosIdentity,
  hmosSdkFromEntry,
  hmosCaptureProjectRoot,
  latestSignedHap,
  latestAndroidApk,
  launchHmosAbility,
  localAndroidScreenshots,
  permissionAllowCoordinate,
  selectTarget,
  sourceUiCapturePlan,
  syncAndroidUiInfo,
  uiInfoRootFor,
  validateAndroidCapture,
  validateHmosCapture,
};
