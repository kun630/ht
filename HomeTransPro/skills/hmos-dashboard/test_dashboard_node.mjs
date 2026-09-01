import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  captureFrameOffsets,
  captureFrames,
  collectUsage,
  findSpecs,
  findUiProgress,
  logicForSpec,
  loadEntries,
  nestedStitchBoundary,
  overview,
  parseArgs,
  parseScenarios,
  projectModel,
  renderHtml,
  resolveUsageSources,
  supportsNodeVersion,
  stitchOverlapDecision,
} from './dashboard.mjs';
import {
  androidPackage,
  DeviceCaptureManager,
  atomicPromoteCapture,
  arktsCapturePlan,
  captureStateChanged,
  clickCoordinate,
  clickableElementsFromXml,
  captureAndroidEntry,
  copyAndroidCaptures,
  enrichCaptureMeta,
  hmosIdentity,
  hmosSdkFromEntry,
  latestAndroidApk,
  latestSignedHap,
  launchHmosAbility,
  permissionAllowCoordinate,
  selectTarget,
  sourceUiCapturePlan,
  validateHmosCapture,
  validateAndroidCapture,
  syncAndroidUiInfo,
} from './device_capture.mjs';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-node-'));
  fs.mkdirSync(path.join(root, 'ui_info'), { recursive: true });
  fs.mkdirSync(path.join(root, 'specs'), { recursive: true });
  fs.mkdirSync(path.join(root, '.hometrans', 'S1', 'logic'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ui_info', 'batch_progress.json'), JSON.stringify({ pages: {
    page_0001_MainActivity: { status: 'done', output: 'entry/src/main/ets/pages/Index.ets', summary: '天气主页' },
    page_0002_MainActivity: { status: 'running', output: 'entry/src/main/ets/pages/Settings.ets' },
  }}));
  fs.writeFileSync(path.join(root, 'ui_info', 'index.json'), JSON.stringify([
    { page_id: 'page_0001_MainActivity', label: '初始页面' },
    { page_id: 'page_0002_MainActivity', label: '设置页' },
  ]));
  fs.writeFileSync(path.join(root, 'specs', 'weather.md'), '# 天气详情 SPEC\n\n## 场景一\n\n### 场景概述\n展示天气。\n\n### 场景逻辑步骤\n- 1. 加载天气\n');
  return root;
}

test('CLI parses config and static options', () => {
  assert.deepEqual(parseArgs(['--config', 'x.json', '--port', '9000', '--once', '--out', 'x.html', '--no-open']), {
    projects: [], requirements: [], usageSources: [], port: 9000, once: true, out: 'x.html', open: false, config: 'x.json', hmosHap: '',
  });
  assert.equal(parseArgs(['demo', '--hmos-hap', 'outside/entry-signed.hap']).hmosHap, 'outside/entry-signed.hap');
  assert.deepEqual(parseArgs(['demo', '--codex']).usageSources, ['codex']);
  assert.deepEqual(
    parseArgs(['demo', '--claude-code', '--opencode', '--deveco-code']).usageSources,
    ['claude', 'opencode', 'deveco'],
  );
});

test('Agent usage sources preserve Python auto, explicit, and none semantics', () => {
  assert.deepEqual(resolveUsageSources([]), ['claude', 'codex', 'opencode', 'deveco']);
  assert.deepEqual(resolveUsageSources(['auto']), ['claude', 'codex', 'opencode', 'deveco']);
  assert.deepEqual(resolveUsageSources(['codex', 'claude', 'codex']), ['codex', 'claude']);
  assert.deepEqual(resolveUsageSources(['auto', 'none']), []);
  assert.throws(() => resolveUsageSources(['unknown-agent']), /unknown-agent/);
});

test('explicit unavailable Agent sources stay visible while auto hides unavailable adapters', () => {
  assert.equal(collectUsage([], ['claude'])[0]?.label, 'Claude Code');
  assert.equal(collectUsage([], ['claude'])[0]?.available, false);
  assert.deepEqual(collectUsage([], ['none']), []);
});

test('Node runtime gate requires 22.18.0 or newer', () => {
  assert.equal(supportsNodeVersion('22.17.9'), false);
  assert.equal(supportsNodeVersion('22.18.0'), true);
  assert.equal(supportsNodeVersion('24.18.0'), true);
});

test('config resolves every UI tool and artifact path relative to the config file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-config-'));
  try {
    fs.mkdirSync(path.join(root, 'target'));
    const configFile = path.join(root, 'portable.json');
    fs.writeFileSync(configFile, JSON.stringify({
      projects: [{
        path: 'target', ui_info_root: 'source/ui_info', ui_capture_dir: 'cache',
        android_project_dir: 'source', android_apk: 'artifacts/app.apk', android_adb: 'sdk/adb',
        hmos_capture_project_dir: 'target', hmos_hap: 'artifacts/app-signed.hap', hmos_hdc: 'sdk/hdc',
      }],
      requirements: ['requirements/app.txt'],
      specs_json: 'inputs/specs.json',
      pages_json: 'inputs/pages.json',
      architecture_output_dir: 'architecture/output',
      architecture_artifacts_dir: 'architecture/artifacts',
      spec_design_dir: 'design/specs',
      page_design_dir: 'design/pages',
    }));
    const config = loadEntries({ projects: [], requirements: [], usageSources: [], config: configFile });
    const entry = config.entries[0];
    for (const [key, relative] of Object.entries({
      path: 'target', ui_info_root: 'source/ui_info', ui_capture_dir: 'cache', android_project_dir: 'source',
      android_apk: 'artifacts/app.apk', android_adb: 'sdk/adb', hmos_capture_project_dir: 'target',
      hmos_hap: 'artifacts/app-signed.hap', hmos_hdc: 'sdk/hdc',
    })) assert.equal(entry[key], path.resolve(root, relative));
    assert.deepEqual(config.requirements, [path.resolve(root, 'requirements/app.txt')]);
    for (const [key, relative] of Object.entries({
      specs_json: 'inputs/specs.json', pages_json: 'inputs/pages.json',
      architecture_output_dir: 'architecture/output', architecture_artifacts_dir: 'architecture/artifacts',
      spec_design_dir: 'design/specs', page_design_dir: 'design/pages',
    })) assert.equal(config[key], path.resolve(root, relative));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('extended config paths reject non-string values without requiring artifacts to exist yet', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-extended-config-'));
  try {
    const configFile = path.join(root, 'invalid.json');
    fs.writeFileSync(configFile, JSON.stringify({ projects: [{ path: '.' }], specs_json: ['specs.json'] }));
    assert.throws(
      () => loadEntries({ projects: [], requirements: [], usageSources: [], config: configFile }),
      /specs_json.*路径字符串/,
    );
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a project directory infers source UI paths from its pipeline checkpoint without JSON config', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-folder-mode-'));
  try {
    const source = path.join(base, 'Android Source');
    const target = path.join(base, 'Harmony Target');
    const output = path.join(target, '.hometrans');
    fs.mkdirSync(path.join(source, 'ui_info'), { recursive: true });
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, 'pipeline-checkpoint.md'), [
      '# Pipeline Checkpoint',
      '',
      '## Run Context',
      `- arguments: SRC=${source} HMOS=${target} SPEC=${path.join(target, 'specs')} OUTPUT=${output} SKIP_TEST=false`,
    ].join('\n'));
    const config = loadEntries(parseArgs([target]));
    assert.equal(config.entries[0].path, path.resolve(target));
    assert.equal(config.entries[0].android_project_dir, path.resolve(source));
    assert.equal(config.entries[0].ui_info_root, path.resolve(source, 'ui_info'));
    assert.equal(config.entries[0].hmos_capture_project_dir, path.resolve(target));
    assert.equal(config.entries[0].pipeline_checkpoint_path, path.resolve(output, 'pipeline-checkpoint.md'));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});


test('portable discovery handles custom Android and HarmonyOS module names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-modules-'));
  try {
    const android = path.join(root, 'android');
    const hmos = path.join(root, 'hmos');
    fs.mkdirSync(path.join(android, 'mobile', 'build', 'outputs', 'apk', 'debug'), { recursive: true });
    fs.writeFileSync(path.join(android, 'mobile', 'build.gradle.kts'), 'android { defaultConfig { applicationId = "org.example.portable" } }');
    fs.writeFileSync(path.join(android, 'mobile', 'build', 'outputs', 'apk', 'debug', 'mobile-debug.apk'), 'apk');
    fs.mkdirSync(path.join(hmos, 'AppScope'), { recursive: true });
    fs.mkdirSync(path.join(hmos, 'weatherFeature', 'src', 'main'), { recursive: true });
    fs.mkdirSync(path.join(hmos, 'weatherFeature', 'build', 'default', 'outputs', 'default'), { recursive: true });
    fs.writeFileSync(path.join(hmos, 'AppScope', 'app.json5'), '{ bundleName: "org.example.hmos" }');
    fs.writeFileSync(path.join(hmos, 'weatherFeature', 'src', 'main', 'module.json5'), '{ module: { type: "entry", mainElement: "WeatherAbility" } }');
    fs.writeFileSync(path.join(hmos, 'weatherFeature', 'build', 'default', 'outputs', 'default', 'weather-signed.hap'), 'hap');
    fs.writeFileSync(path.join(hmos, 'local.properties'), 'hwsdk.dir=C\\:\\Portable\\HarmonySdk\n');
    assert.equal(androidPackage({ path: hmos, android_project_dir: android }), 'org.example.portable');
    assert.match(latestAndroidApk({ path: hmos, android_project_dir: android }), /mobile-debug\.apk$/);
    assert.equal(hmosIdentity(hmos).ability, 'WeatherAbility');
    assert.match(hmosIdentity(hmos).moduleRoot, /weatherFeature$/);
    assert.match(latestSignedHap(hmos), /weather-signed\.hap$/);
    assert.equal(hmosSdkFromEntry({ path: hmos }), 'C:\\Portable\\HarmonySdk');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Cangjie entry pages are discovered and produce a base live-capture plan without project-specific bindings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-cangjie-'));
  try {
    fs.mkdirSync(path.join(root, 'AppScope'), { recursive: true });
    fs.mkdirSync(path.join(root, 'feature', 'src', 'main', 'cangjie', 'pages'), { recursive: true });
    fs.mkdirSync(path.join(root, 'feature', 'src', 'main', 'cangjie', 'components'), { recursive: true });
    fs.writeFileSync(path.join(root, 'AppScope', 'app.json5'), '{ bundleName: "org.example.cangjie" }');
    fs.writeFileSync(path.join(root, 'feature', 'src', 'main', 'module.json5'), '{ module: { type: "entry", mainElement: "MainAbility" } }');
    fs.writeFileSync(path.join(root, 'feature', 'src', 'main', 'cangjie', 'pages', 'HomePage.cj'), '@Entry\n@Component\npublic class HomePage { public func build() { Column {}.width(100.percent).height(100.percent) } }');
    fs.writeFileSync(path.join(root, 'feature', 'src', 'main', 'cangjie', 'components', 'FullScreenPanel.cj'), '@Component\npublic class FullScreenPanel { public func build() { Stack {}.width(100.percent).height(100.percent) } }');
    const plan = arktsCapturePlan({ path: root });
    assert.deepEqual(plan.map((row) => row.name), ['HomePage']);
    const project = projectModel({ name: 'cangjie', path: root }, {});
    assert.deepEqual(project.ui.displayPages.map((row) => row.component).sort(), ['FullScreenPanel', 'HomePage']);
    assert.match(project.ui.displayPageSource, /ArkTS\/Cangjie/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('bare project capture plan follows migrated Android task states and click paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-source-plan-'));
  const source = path.join(root, 'android-ui');
  const target = path.join(root, 'target');
  fs.mkdirSync(path.join(source), { recursive: true });
  fs.mkdirSync(path.join(target, 'AppScope'), { recursive: true });
  fs.mkdirSync(path.join(target, 'entry', 'src', 'main', 'ets', 'pages'), { recursive: true });
  fs.mkdirSync(path.join(target, 'ui_info'), { recursive: true });
  fs.writeFileSync(path.join(target, 'AppScope', 'app.json5'), '{ app: { bundleName: "example.app" } }', 'utf8');
  fs.writeFileSync(path.join(target, 'entry', 'src', 'main', 'module.json5'), '{ module: { type: "entry", mainElement: "EntryAbility" } }', 'utf8');
  fs.writeFileSync(path.join(target, 'entry', 'src', 'main', 'ets', 'pages', 'Index.ets'), '@Entry @Component struct Index { build() {} }', 'utf8');
  const pages = ['page_0001_MainActivity', 'page_0002_MainActivity', 'page_0003_MainActivity', 'page_0006_MainActivity', 'page_0007_MainActivity'];
  fs.writeFileSync(path.join(target, 'ui_info', 'batch_progress.json'), JSON.stringify({ pages: Object.fromEntries(pages.map((id) => [id, { status: 'done' }])) }), 'utf8');
  const rootClickable = [
    { 'resource-id': 'app:id/searchBtn', 'content-desc': 'button searchable' },
    { 'resource-id': 'app:id/settingsBtn', 'content-desc': 'button settings' },
  ];
  const settingsPath = [{ element: 'button settings', 'resource-id': 'app:id/settingsBtn', 'content-desc': 'button settings' }];
  fs.writeFileSync(path.join(source, 'index.json'), JSON.stringify([
    { page_id: pages[0], label: 'root', click_path: [], clickable_elements: rootClickable, screenshots: ['screenshot.png', 'screenshot_scroll_1.png'] },
    { page_id: pages[1], label: 'search', click_path: [{ element: 'button searchable', 'resource-id': 'app:id/searchBtn', 'content-desc': 'button searchable' }], clickable_elements: [], screenshots: ['screenshot.png'] },
    { page_id: pages[2], label: 'settings', click_path: settingsPath, clickable_elements: [{ text: 'Select language' }, { text: 'Wind' }], screenshots: ['screenshot.png'] },
    { page_id: pages[3], label: 'language', click_path: [...settingsPath, { element: 'Select language', text: 'Select language' }], clickable_elements: [{ text: 'English' }, { text: 'Cancel' }], screenshots: ['screenshot.png'] },
    { page_id: pages[4], label: 'wind', click_path: [...settingsPath, { element: 'Wind', text: 'Wind' }], clickable_elements: [{ text: 'Kilometers per hour' }, { text: 'Cancel' }], screenshots: ['screenshot.png'] },
  ]), 'utf8');
  const plan = arktsCapturePlan({ path: target, ui_info_root: source });
  assert.equal(plan.length, 5);
  assert.equal(plan[0].taskId, pages[0]);
  assert.equal(plan[0].captureScroll, true);
  assert.deepEqual(plan[1].clickPath, [{ text: 'button searchable', texts: ['button searchable', 'search'], ordinal: 1 }]);
  assert.deepEqual(plan[3].clickPath, [
    { text: 'button settings', texts: ['button settings', 'settings'], ordinal: 2 },
    { text: 'Select language', texts: ['Select language'], ordinal: 1 },
  ]);
  assert.deepEqual(plan[4].expectedVisible, ['Kilometers per hour', 'Cancel']);
});

test('device selection is deterministic and configurable on multi-device hosts', () => {
  assert.equal(selectTarget('android', ['R58M123', 'emulator-5554'], {}), 'emulator-5554');
  assert.equal(selectTarget('android', ['R58M123', 'emulator-5554'], { android_device: 'R58M123' }), 'R58M123');
  assert.equal(selectTarget('hmos', ['phone-a', 'phone-b'], { hmos_device: 'phone-b' }), 'phone-b');
  assert.throws(() => selectTarget('hmos', ['phone-a'], { hmos_device: 'missing' }), /not connected/);
});

test('batch_progress drives live UI task progress', () => {
  const root = fixture();
  try {
    const result = findUiProgress(root);
    assert.equal(result.total, 2);
    assert.equal(result.done, 1);
    assert.equal(result.taskTotal, 2);
    assert.equal(result.taskDone, 1);
    assert.equal(result.tasks[1].status, 'in_progress');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Step 1 denominator comes only from batch_progress task groups, not every source screenshot state', () => {
  const root = fixture();
  const infoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-ui-info-'));
  try {
    const pages = [1, 2, 3].map((number) => `page_${String(number).padStart(4, '0')}_MainActivity`);
    fs.writeFileSync(path.join(infoRoot, 'index.json'), JSON.stringify(pages.map((pageId) => ({ page_id: pageId }))));
    for (const pageId of pages) {
      fs.mkdirSync(path.join(infoRoot, pageId), { recursive: true });
      fs.writeFileSync(path.join(infoRoot, pageId, 'screenshot.png'), 'base');
      fs.writeFileSync(path.join(infoRoot, pageId, 'screenshot_scroll_1.png'), 'scroll supplement');
    }
    fs.writeFileSync(path.join(infoRoot, 'batch_progress.json'), JSON.stringify({ pages: {
      [pages[0]]: { status: 'done' }, [pages[1]]: { status: 'done' },
    } }));
    const project = projectModel({ name: 'external-ui-info', path: root, ui_info_root: infoRoot }, {});
    assert.equal(project.ui.total, 2);
    assert.equal(project.ui.done, 2);
    assert.equal(project.ui.sourceScreenshots.length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(infoRoot, { recursive: true, force: true });
  }
});

test('UTG without batch_progress uses base source screenshots as the safe Step 1 denominator', () => {
  const root = fixture();
  try {
    fs.rmSync(path.join(root, 'ui_info', 'batch_progress.json'));
    for (const id of ['page_0001_MainActivity', 'page_0002_MainActivity']) {
      fs.mkdirSync(path.join(root, 'ui_info', id), { recursive: true });
      fs.writeFileSync(path.join(root, 'ui_info', id, 'screenshot.png'), 'png');
    }
    const ui = findUiProgress(root);
    assert.equal(ui.file, null);
    assert.equal(ui.inferredFromInventory, true);
    assert.equal(ui.total, 2);
    assert.equal(ui.done, 0);
    assert.deepEqual(ui.tasks.map((task) => task.id), ['page_0001_MainActivity', 'page_0002_MainActivity']);
    assert.ok(ui.tasks.every((task) => task.inventoryOnly && task.status === 'not_started'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Android package falls back to generic ui_info runtime evidence', () => {
  const root = fixture();
  try {
    const pageId = 'page_0001_MainActivity';
    fs.mkdirSync(path.join(root, 'ui_info', pageId), { recursive: true });
    fs.writeFileSync(path.join(root, 'ui_info', pageId, 'meta.json'), JSON.stringify({
      activity_info: { resumed_activity: 'topResumedActivity=ActivityRecord{1 u0 org.example.portable/.MainActivity t1}' },
    }));
    assert.equal(androidPackage({ path: root, ui_info_root: path.join(root, 'ui_info') }), 'org.example.portable');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('refreshing source screenshots preserves non-capture ui_info artifacts', () => {
  const pending = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-pending-ui-'));
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-destination-ui-'));
  try {
    fs.writeFileSync(path.join(destination, 'batch_progress.json'), '{"keep":true}');
    fs.writeFileSync(path.join(destination, 'custom-evidence.md'), 'keep me');
    fs.mkdirSync(path.join(destination, 'page_0001_Old'), { recursive: true });
    fs.writeFileSync(path.join(destination, 'page_0001_Old', 'screenshot.png'), 'old');
    fs.writeFileSync(path.join(pending, 'index.json'), '[]');
    fs.mkdirSync(path.join(pending, 'page_0001_New'), { recursive: true });
    fs.writeFileSync(path.join(pending, 'page_0001_New', 'screenshot.png'), 'new');
    syncAndroidUiInfo(pending, destination);
    assert.equal(fs.readFileSync(path.join(destination, 'batch_progress.json'), 'utf8'), '{"keep":true}');
    assert.equal(fs.readFileSync(path.join(destination, 'custom-evidence.md'), 'utf8'), 'keep me');
    assert.equal(fs.existsSync(path.join(destination, 'page_0001_Old')), false);
    assert.equal(fs.readFileSync(path.join(destination, 'page_0001_New', 'screenshot.png'), 'utf8'), 'new');
  } finally {
    fs.rmSync(pending, { recursive: true, force: true });
    fs.rmSync(destination, { recursive: true, force: true });
  }
});

test('ui_info/index.json interaction states are not counted as real display pages', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'ui_info', 'index.json'), JSON.stringify([
      { page_id: 'page_0001_MainActivity' },
      { page_id: 'page_0002_MainActivity' },
      { page_id: 'page_0003_MainActivity' },
    ]));
    const progress = JSON.parse(fs.readFileSync(path.join(root, 'ui_info', 'batch_progress.json')));
    progress.pages.page_0002_MainActivity.status = 'done';
    fs.writeFileSync(path.join(root, 'ui_info', 'batch_progress.json'), JSON.stringify(progress));
    const project = projectModel({
      name: 'display-page-demo',
      path: root,
      ui_page_bindings: {
        Index: { title: '主页', task_id: 'page_0001_MainActivity' },
        SettingsPanel: { title: '设置页', task_id: 'page_0002_MainActivity' },
      },
    }, {});
    assert.equal(project.ui.taskDone, 2);
    assert.equal(project.ui.taskTotal, 2);
    assert.equal(project.ui.done, 2);
    assert.equal(project.ui.total, 2);
    assert.deepEqual(project.ui.displayPages.map((page) => page.component), ['Index', 'SettingsPanel']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ArkTS page discovery matches Python: pages plus full-screen components only', () => {
  const root = fixture();
  try {
    const pagesDir = path.join(root, 'entry', 'src', 'main', 'ets', 'pages');
    const componentsDir = path.join(root, 'entry', 'src', 'main', 'ets', 'components');
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.mkdirSync(componentsDir, { recursive: true });
    fs.writeFileSync(path.join(pagesDir, 'Index.ets'), `@Entry\n@Component\nstruct Index {\n  build() { Column() { Text('主页') }.width('100%').height('100%') }\n}`);
    fs.writeFileSync(path.join(componentsDir, 'Surfaces.ets'), [
      `@Component\nstruct SettingsPanel {\n  build() { Column() { Text('设置') }.width('100%').height('100%') }\n}`,
      `@Component\nstruct TinyMetricCard {\n  build() { Row() { Text('卡片') }.width('50%') }\n}`,
    ].join('\n'));
    const project = projectModel({ name: 'arkts-pages', path: root }, {});
    assert.deepEqual(project.ui.displayPages.map((page) => page.component).sort(), ['Index', 'SettingsPanel']);
    assert.equal(project.ui.total, 2);
    assert.equal(project.ui.done, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Python dashboard real-device cache renders in a self-contained Node static board without batch_progress', () => {
  const root = fixture();
  try {
    fs.rmSync(path.join(root, 'ui_info', 'batch_progress.json'));
    const captureRoot = path.join(root, '.hometrans', 'dashboard-ui-capture');
    const sourceDir = path.join(captureRoot, 'android_page_1_Index');
    const hmosDir = path.join(captureRoot, 'hmos_page_1_Index');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(hmosDir, { recursive: true });
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL6WQAAAABJRU5ErkJggg==', 'base64');
    const jpeg = Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03, 0x03,
      0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
      0xff, 0xd9,
    ]);
    fs.writeFileSync(path.join(sourceDir, 'screenshot.png'), pixel);
    fs.writeFileSync(path.join(hmosDir, 'screenshot.jpeg'), jpeg);
    fs.writeFileSync(path.join(hmosDir, 'long_screenshot.jpeg'), jpeg);
    fs.writeFileSync(path.join(sourceDir, 'meta.json'), JSON.stringify({ clickable_elements: [
      { scroll_index: 0, bounds: '[0,0][1,1]', text: 'Search' },
      { scroll_index: 0, bounds: '[0,0][1,1]', text: 'Search duplicate' },
    ] }));
    fs.writeFileSync(path.join(hmosDir, 'meta.json'), JSON.stringify({ clickable_elements: [
      { scroll_index: 0, bounds: '[0,0][3,2]', text: 'Settings' },
      { scroll_index: 0, bounds: '[0,0][3,2]', text: 'Settings duplicate' },
    ] }));
    const project = projectModel({ name: 'capture-demo', path: root }, {});
    assert.equal(project.ui.captureOnly, true);
    assert.equal(project.ui.tasks.length, 1);
    assert.equal(project.ui.done, 0);
    assert.equal(project.ui.total, 0);
    assert.match(project.captures[0].hmos, /long_screenshot\.jpeg$/);
    assert.equal(project.captures[0].sourceMarkers.length, 1);
    assert.equal(project.captures[0].hmosMarkers.length, 1);
    const html = renderHtml([project]);
    const uiTab = html.slice(html.indexOf('<section class="tab" id="ui">'), html.indexOf('<section class="tab" id="spec">'));
    assert.match(uiTab, /1 张鸿蒙真机截图/);
    assert.match(uiTab, /鸿蒙真机截图已缓存/);
    assert.match(uiTab, /已缓存真机截图/);
    assert.match(uiTab, /真实采集缓存/);
    assert.match(uiTab, /<img src="data:image\/png;base64,/);
    assert.match(uiTab, /class="capture-marker"[^>]+style="left:0\.000%;top:0\.000%;width:100\.000%;height:100\.000%" data-marker="1"/);
    assert.match(uiTab, /class="capture-legend-row" data-marker="1" tabindex="0"/);
    assert.match(html, /function markerLinkTarget\(node\)/);
    assert.match(html, /classList\.add\('marker-linking'\)/);
    assert.doesNotMatch(uiTab, /页面任务已完成/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('explicit UI capture mapping keeps each task source image and attaches the mapped Python HarmonyOS cache', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'ui_info', 'batch_progress.json'), JSON.stringify({ pages: {
      page_0006_MainActivity: { status: 'done', output: 'entry/src/main/ets/pages/Index.ets', summary: '语言选择弹窗' },
    }}));
    const sourceDir = path.join(root, 'ui_info', 'page_0006_MainActivity');
    const captureRoot = path.join(root, 'python-captures');
    const hmosDir = path.join(captureRoot, 'hmos_page_4_SelectionDialog_Language');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(hmosDir, { recursive: true });
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL6WQAAAABJRU5ErkJggg==', 'base64');
    fs.writeFileSync(path.join(sourceDir, 'screenshot.png'), pixel);
    fs.writeFileSync(path.join(hmosDir, 'screenshot.png'), pixel);
    const project = projectModel({
      name: 'mapped-capture-demo',
      path: root,
      ui_capture_dir: captureRoot,
      ui_capture_map: { page_0006_MainActivity: 4 },
    }, {});
    renderHtml([project]);
    assert.match(project.captures[0].source, /page_0006_MainActivity[\\/]screenshot\.png$/);
    assert.match(project.captures[0].hmos, /hmos_page_4_SelectionDialog_Language[\\/]screenshot\.png$/);
    assert.equal(project.captures[0].hmosCaptureSeq, 4);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('capture name selects the exact same-sequence cache and non-scroll pages keep one frame', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'ui_info', 'batch_progress.json'), JSON.stringify({ pages: {
      page_0002_MainActivity: { status: 'done', output: 'SearchMenuView.ets', summary: 'Search' },
    }}));
    const sourceDir = path.join(root, 'ui_info', 'page_0002_MainActivity');
    const captureRoot = path.join(root, 'captures');
    const wrong = path.join(captureRoot, 'hmos_page_2_SearchMenu');
    const right = path.join(captureRoot, 'hmos_page_2_SearchMenuView');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(wrong, { recursive: true });
    fs.mkdirSync(right, { recursive: true });
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL6WQAAAABJRU5ErkJggg==', 'base64');
    fs.writeFileSync(path.join(sourceDir, 'screenshot.png'), pixel);
    fs.writeFileSync(path.join(wrong, 'screenshot.png'), pixel);
    fs.writeFileSync(path.join(right, 'screenshot.png'), pixel);
    fs.writeFileSync(path.join(right, 'screenshot_scroll_1.png'), pixel);
    fs.writeFileSync(path.join(right, 'long_screenshot.png'), pixel);
    const project = projectModel({
      name: 'exact-capture', path: root, ui_capture_dir: captureRoot,
      ui_capture_map: { page_0002_MainActivity: 2 },
      ui_page_bindings: { SearchPanel: {
        task_id: 'page_0002_MainActivity', capture_seq: 2,
        capture_name: 'SearchMenuView', capture_scroll: false,
      } },
    }, {});
    renderHtml([project]);
    assert.equal(project.captures[0].hmosCaptureName, 'SearchMenuView');
    assert.match(project.captures[0].hmos, /hmos_page_2_SearchMenuView/);
    assert.match(project.captures[0].hmos, /screenshot\.png$/);
    assert.doesNotMatch(project.captures[0].hmos, /long_screenshot/);
    assert.equal(project.captures[0].hmosUris.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UI capture matching never falls back to an unrelated screenshot at the same array position', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'ui_info', 'batch_progress.json'), JSON.stringify({ pages: {
      page_0007_MainActivity: { status: 'done', output: 'entry/src/main/ets/pages/Index.ets', summary: '风速选择弹窗' },
    }}));
    const sourceDir = path.join(root, 'ui_info', 'page_0007_MainActivity');
    const captureRoot = path.join(root, 'python-captures');
    const unrelatedHmosDir = path.join(captureRoot, 'hmos_page_5_SelectionDialog_Temperature');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(unrelatedHmosDir, { recursive: true });
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL6WQAAAABJRU5ErkJggg==', 'base64');
    fs.writeFileSync(path.join(sourceDir, 'screenshot.png'), pixel);
    fs.writeFileSync(path.join(unrelatedHmosDir, 'screenshot.png'), pixel);
    const project = projectModel({ name: 'no-positional-fallback', path: root, ui_capture_dir: captureRoot }, {});
    const html = renderHtml([project]);
    assert.match(project.captures[0].source, /page_0007_MainActivity[\\/]screenshot\.png$/);
    assert.equal(project.captures[0].hmosUri, '');
    assert.match(html, /首轮未生成有效截图/);
    assert.doesNotMatch(html, /需要连接设备才能显示/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('HDC view.xml is converted into real interactive markers for the Node board', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-hdc-meta-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.png'), Buffer.from('image'));
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ page_name: 'Index' }));
    fs.writeFileSync(path.join(root, 'view.xml'), [
      '<hierarchy>',
      '<node class="Button" text="Search" clickable="true" enabled="true" bounds="[10,20][110,80]"/>',
      '<node class="Text" text="Ignored" clickable="false" enabled="true" bounds="[0,0][20,20]"/>',
      '<node class="Button" text="Duplicate" clickable="true" enabled="true" bounds="[10,20][110,80]"/>',
      '</hierarchy>',
    ].join(''));
    const parsed = clickableElementsFromXml(fs.readFileSync(path.join(root, 'view.xml'), 'utf8'));
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0].center, [60, 50]);
    const meta = enrichCaptureMeta(root);
    assert.equal(meta.clickable_elements.length, 1);
    assert.equal(meta.capture_origin, 'node-dashboard-live');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('modal capture markers exclude background controls and deduplicate nested radios', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-modal-markers-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.png'), Buffer.from('image'));
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ page_name: 'Index' }));
    fs.writeFileSync(path.join(root, 'view.xml'), `
      <node class="Stack" bounds="[0,0][1000,2000]" clickable="false">
        <node class="Column" bounds="[0,0][1000,2000]" clickable="false">
          <node class="Column" bounds="[0,100][1000,300]" clickable="true"><node class="Text" text="Select language" bounds="[10,120][300,180]" clickable="false"/></node>
          <node class="Column" bounds="[0,300][1000,500]" clickable="true"><node class="Text" text="Wind" bounds="[10,320][200,380]" clickable="false"/></node>
        </node>
        <node class="Stack" bounds="[0,0][1000,2000]" clickable="false">
          <node class="Column" bounds="[100,600][900,1400]" clickable="false">
            <node class="Text" text="Wind" bounds="[150,620][300,680]" clickable="false"/>
            <node class="Row" bounds="[150,700][850,850]" clickable="true"><node class="Radio" text="kmh" bounds="[170,730][230,790]" clickable="true"/><node class="Text" text="Kilometers per hour (km/h)" bounds="[260,720][800,820]" clickable="false"/></node>
            <node class="Row" bounds="[150,850][850,1000]" clickable="true"><node class="Radio" text="ms" bounds="[170,880][230,940]" clickable="true"/><node class="Text" text="Meters per second (m/s)" bounds="[260,870][800,970]" clickable="false"/></node>
            <node class="Row" bounds="[150,1000][850,1150]" clickable="true"><node class="Radio" text="mph" bounds="[170,1030][230,1090]" clickable="true"/><node class="Text" text="Miles per hour (mph)" bounds="[260,1020][800,1120]" clickable="false"/></node>
            <node class="Text" text="Cancel" bounds="[650,1150][850,1250]" clickable="true"/>
          </node>
        </node>
      </node>`);
    const meta = enrichCaptureMeta(root, { expectedVisible: [
      'Kilometers per hour (km/h)', 'Meters per second (m/s)', 'Miles per hour (mph)', 'Cancel',
    ] });
    assert.equal(meta.clickable_elements.length, 4);
    assert.deepEqual(meta.clickable_elements.map((item) => item.text), [
      'Kilometers per hour (km/h)', 'Meters per second (m/s)', 'Miles per hour (mph)', 'Cancel',
    ]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wrong HDC page identity is rejected before it can replace a correct cached screenshot', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-page-gate-'));
  try {
    const finalDir = path.join(root, 'hmos_page_7_SelectionDialog_Wind');
    const pendingDir = path.join(root, '.pending_hmos_7_SelectionDialog_Wind');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'screenshot.png'), 'correct-wind');
    fs.writeFileSync(path.join(finalDir, 'meta.json'), JSON.stringify({ page_name: 'SelectionDialog_Wind' }));
    fs.writeFileSync(path.join(pendingDir, 'screenshot.png'), 'wrong-temperature');
    fs.writeFileSync(path.join(pendingDir, 'meta.json'), JSON.stringify({ page_name: 'SelectionDialog_Temperature' }));
    const result = validateHmosCapture(pendingDir, ['SelectionDialog_Wind']);
    assert.equal(result.ok, false);
    assert.match(result.reason, /Temperature/);
    assert.equal(fs.readFileSync(path.join(finalDir, 'screenshot.png'), 'utf8'), 'correct-wind');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('unknown HDC page identity needs an explicit independent navigation fingerprint', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-unknown-page-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.png'), 'capture');
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ page_name: 'unknown' }));
    assert.equal(validateHmosCapture(root, ['Index']).ok, false);
    assert.equal(validateHmosCapture(root, ['Index'], { allowUnknown: true }).ok, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('post-click state gate rejects an unchanged home page and accepts a real target state', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-state-change-'));
  try {
    const before = path.join(root, 'before');
    const unchanged = path.join(root, 'unchanged');
    const changed = path.join(root, 'changed');
    for (const dir of [before, unchanged, changed]) fs.mkdirSync(dir, { recursive: true });
    const homeXml = '<node class="Stack" bounds="[0,0][100,200]" clickable="false"><node class="Image" bounds="[70,10][80,20]" clickable="true"/></node>';
    const searchXml = '<node class="Stack" bounds="[0,0][100,200]" clickable="false"><node class="TextInput" bounds="[5,10][95,25]" clickable="true" focusable="true"/></node>';
    for (const dir of [before, unchanged, changed]) {
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ page_name: 'Index' }));
      fs.writeFileSync(path.join(dir, 'screenshot.png'), 'capture');
    }
    fs.writeFileSync(path.join(before, 'view.xml'), homeXml);
    fs.writeFileSync(path.join(unchanged, 'view.xml'), homeXml);
    fs.writeFileSync(path.join(changed, 'view.xml'), searchXml);
    assert.equal(captureStateChanged(path.join(before, 'meta.json'), path.join(unchanged, 'meta.json')), false);
    assert.equal(captureStateChanged(path.join(before, 'meta.json'), path.join(changed, 'meta.json')), true);
    assert.equal(validateHmosCapture(unchanged, ['Index'], { mustDifferFromMeta: path.join(before, 'meta.json') }).ok, false);
    assert.equal(validateHmosCapture(changed, ['Index'], { mustDifferFromMeta: path.join(before, 'meta.json') }).ok, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('configured overlay states become separate HDC click-path captures instead of sharing Index', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-state-plan-'));
  try {
    const pages = path.join(root, 'entry', 'src', 'main', 'ets', 'pages');
    fs.mkdirSync(pages, { recursive: true });
    fs.writeFileSync(path.join(pages, 'Index.ets'), '@Entry\n@Component\nstruct Index { build() { Stack() {} } }');
    const plan = arktsCapturePlan({
      path: root,
      ui_page_bindings: {
        Index: { capture_seq: 1, capture_name: 'MainPage' },
        SettingsPanel: { capture_seq: 3, capture_name: 'SettingsPage', capture_click_path: [{ ordinal: 2 }] },
        WindSpeedSelectionDialog: {
          capture_seq: 7,
          capture_name: 'SelectionDialog_Wind',
          capture_click_path: [{ ordinal: 2 }, { text: 'Wind' }],
          capture_expect_text: ['Kilometers per hour', 'Meters per second'],
          capture_forbid_text: ['Degrees Celsius'],
        },
      },
    });
    const settings = plan.find((row) => row.name === 'SettingsPanel');
    const wind = plan.find((row) => row.name === 'WindSpeedSelectionDialog');
    assert.equal(settings.sequence, 3);
    assert.deepEqual(settings.clickPath, [{ ordinal: 2 }]);
    assert.equal(wind.sequence, 7);
    assert.deepEqual(wind.clickPath, [{ ordinal: 2 }, { text: 'Wind' }]);
    assert.deepEqual(wind.expectedVisible, ['Kilometers per hour', 'Meters per second']);
    assert.deepEqual(wind.forbiddenVisible, ['Degrees Celsius']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('same Index page still rejects a temperature dialog when the target is wind units', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-visible-fingerprint-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.png'), 'dialog');
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ page_name: 'Index' }));
    fs.writeFileSync(path.join(root, 'view.xml'), '<node text="Degrees Celsius" clickable="true" enabled="true" bounds="[0,0][10,10]"/>');
    const result = validateHmosCapture(root, ['Index'], {
      expectedVisible: ['Kilometers per hour', 'Meters per second', 'Miles per hour'],
      forbiddenVisible: ['Degrees Celsius', 'Degrees Fahrenheit'],
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /缺少可见内容|Degrees Celsius/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('overlay validation ignores forbidden labels that only belong to the page underneath', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-overlay-scope-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.png'), 'dialog');
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ page_name: 'Index' }));
    fs.writeFileSync(path.join(root, 'view.xml'), `<node package="com.example.weather">
      <node class="Settings"><node text="English"/><node text="Kilometers per hour"/></node>
      <node class="Dialog"><node text="English"/><node text="Русский"/><node text="Cancel"/></node>
    </node>`);
    const result = validateHmosCapture(root, ['Index'], {
      allowUnknown: true,
      expectedVisible: ['English', 'Cancel'],
      forbiddenVisible: ['Kilometers per hour'],
    });
    assert.equal(result.ok, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('overlay validation still rejects a wrong dialog when required and forbidden labels only meet at the root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-overlay-wrong-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.png'), 'dialog');
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ page_name: 'Index' }));
    fs.writeFileSync(path.join(root, 'view.xml'), `<node package="com.example.weather">
      <node class="Settings"><node text="English"/><node text="Kilometers per hour"/></node>
      <node class="Dialog"><node text="Meters per second"/><node text="Cancel"/></node>
    </node>`);
    const result = validateHmosCapture(root, ['Index'], {
      allowUnknown: true,
      expectedVisible: ['English', 'Cancel'],
      forbiddenVisible: ['Kilometers per hour'],
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /Kilometers per hour/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('HDC ability launch requires the standard success receipt', async () => {
  const calls = [];
  const context = {
    executable: 'hdc',
    env: {},
    runner: async (_command, args) => {
      calls.push(args);
      if (args.includes('force-stop')) return { code: 0, stdout: '' };
      return { code: 0, stdout: 'silent non-standard output' };
    },
  };
  await assert.rejects(
    launchHmosAbility({ path: 'D:/project' }, { bundle: 'com.example.app', ability: 'EntryAbility' }, context),
    /未返回标准成功回执/,
  );
  assert.equal(calls.length, 2);
});

test('HDC ability launch ignores force-stop failure when the cold start receipt succeeds', async () => {
  const calls = [];
  const context = {
    executable: 'hdc',
    env: {},
    runner: async (_command, args) => {
      calls.push(args);
      if (args.includes('force-stop')) return { code: 1, stderr: 'process was not running' };
      return { code: 0, stdout: 'start ability successfully.' };
    },
  };
  await launchHmosAbility({ path: 'D:/project' }, { bundle: 'com.example.app', ability: 'EntryAbility' }, context);
  assert.equal(calls.length, 2);
});

test('HDC capture rejects a screenshot owned by another foreground bundle', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-bundle-gate-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.jpeg'), 'launcher');
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ page_name: 'unknown' }));
    fs.writeFileSync(path.join(root, 'view.xml'), '<node package="com.ohos.launcher" text="Desktop"/>');
    const result = validateHmosCapture(root, ['Index'], {
      allowUnknown: true,
      expectedBundle: 'com.example.weather',
      requireBundle: true,
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /不属于 com\.example\.weather/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('HDC text navigation uses exact labels first and supports a contained keyword fallback', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-click-text-'));
  try {
    const metaFile = path.join(root, 'meta.json');
    fs.writeFileSync(metaFile, JSON.stringify({ clickable_elements: [
      { text: 'Wind speed preference', center: [10, 20] },
      { text: 'Wind', center: [30, 40] },
    ] }));
    assert.deepEqual(clickCoordinate(metaFile, { text: 'Wind' }), [30, 40]);
    assert.deepEqual(clickCoordinate(metaFile, { text: 'speed preference' }), [10, 20]);
    assert.deepEqual(clickCoordinate(metaFile, { text: 'Select language', ordinal: 4, center: [540, 492] }), [540, 492]);
    assert.equal(clickCoordinate(metaFile, { text: 'Select language', ordinal: 4, center: [540, 492] }, { requireLiveLabel: true }), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('HDC text navigation clicks the nearest clickable parent of a visible child label', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-click-parent-'));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ clickable_elements: [] }));
  fs.writeFileSync(path.join(root, 'view.xml'), '<node clickable="false" bounds="[0,0][100,100]"><node class="Row" clickable="true" bounds="[0,20][100,80]"><node class="Text" text="Select language" clickable="false" bounds="[10,30][70,50]" /></node></node>');
  assert.deepEqual(clickCoordinate(path.join(root, 'meta.json'), { text: 'Select language' }), [50, 50]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('permission navigation clicks the nearest clickable parent of a localized allow label', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-permission-label-'));
  fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ clickable_elements: [] }), 'utf8');
  fs.writeFileSync(path.join(root, 'view.xml'), `
    <node bounds="[0,0][1080,2412]">
      <node clickable="true" bounds="[110,1800][970,1940]">
        <node text="仅在使用时允许" bounds="[300,1830][780,1910]" />
      </node>
    </node>
  `, 'utf8');
  assert.deepEqual(permissionAllowCoordinate(path.join(root, 'meta.json')), [540, 1870]);
});

test('Android capture batch rejects foreign foreground pages before replacing cache', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-android-gate-'));
  const pending = path.join(root, '.pending');
  try {
    const good = path.join(pending, 'page_0001_MainActivity');
    const foreign = path.join(pending, 'page_0002_Launcher');
    fs.mkdirSync(good, { recursive: true });
    fs.mkdirSync(foreign, { recursive: true });
    fs.writeFileSync(path.join(pending, 'index.json'), JSON.stringify([
      { page_id: 'page_0001_MainActivity' }, { page_id: 'page_0002_Launcher' },
    ]));
    fs.writeFileSync(path.join(good, 'screenshot.png'), 'good');
    fs.writeFileSync(path.join(good, 'view.xml'), '<hierarchy><node package="com.example.weather" /></hierarchy>');
    fs.writeFileSync(path.join(good, 'meta.json'), JSON.stringify({ activity_info: { resumed_activity: 'com.example.weather/.MainActivity' } }));
    fs.writeFileSync(path.join(foreign, 'screenshot.png'), 'bad');
    fs.writeFileSync(path.join(foreign, 'view.xml'), '<hierarchy><node package="com.android.launcher" /></hierarchy>');
    fs.writeFileSync(path.join(foreign, 'meta.json'), JSON.stringify({ activity_info: { resumed_activity: 'com.android.launcher/.Launcher' } }));
    assert.throws(() => copyAndroidCaptures(pending, root, 'com.example.weather'), /1\/2 个页面未通过/);
    assert.equal(fs.existsSync(path.join(root, 'android_page_1_MainActivity')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Android capture plan follows ui_info paths and batch_progress page ids instead of a fixed page count', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-android-plan-'));
  const info = path.join(root, 'ui_info');
  fs.mkdirSync(info, { recursive: true });
  try {
    fs.writeFileSync(path.join(info, 'index.json'), JSON.stringify([
      { page_id: 'page_0001_MainActivity', click_path: [], screenshots: ['screenshot.png'] },
      { page_id: 'page_0002_MainActivity', click_path: [{ element: 'Settings', text: 'Settings', center: [80, 90] }], screenshots: ['screenshot.png'] },
      { page_id: 'page_0003_MainActivity', click_path: [{ element: 'Ignored' }], screenshots: ['screenshot.png'] },
    ]));
    fs.writeFileSync(path.join(info, 'batch_progress.json'), JSON.stringify({ pages: {
      page_0001_MainActivity: { status: 'done' },
      page_0002_MainActivity: { status: 'done' },
    } }));
    const plan = sourceUiCapturePlan({ path: root, ui_info_root: info }, 'MainPage');
    assert.equal(plan.length, 2);
    assert.deepEqual(plan.map((page) => page.taskId), ['page_0001_MainActivity', 'page_0002_MainActivity']);
    assert.deepEqual(plan[1].clickPath[0].center, [80, 90]);
    assert.ok(!JSON.stringify(plan).includes('50'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Android capture plan recovers click paths from per-page meta when index.json is incomplete', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-android-meta-plan-'));
  const info = path.join(root, 'ui_info');
  const page = path.join(info, 'page_0007_MainActivity');
  fs.mkdirSync(page, { recursive: true });
  try {
    fs.writeFileSync(path.join(info, 'index.json'), '{incomplete');
    fs.writeFileSync(path.join(page, 'meta.json'), JSON.stringify({
      label: 'Wind',
      click_path: [{ text: 'Wind', center: [50, 60] }],
      screenshots: ['screenshot.png'],
    }));
    fs.writeFileSync(path.join(info, 'batch_progress.json'), JSON.stringify({ pages: {
      page_0007_MainActivity: { status: 'done' },
    } }));
    const plan = sourceUiCapturePlan({ path: root, ui_info_root: info }, 'MainPage');
    assert.equal(plan.length, 1);
    assert.equal(plan[0].taskId, 'page_0007_MainActivity');
    assert.equal(plan[0].clickPath[0].text, 'Wind');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Android dashboard capture replays the finite plan, promotes each page, and never invokes BFS', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-android-targeted-'));
  const info = path.join(root, 'ui_info');
  fs.mkdirSync(info, { recursive: true });
  fs.writeFileSync(path.join(info, 'index.json'), JSON.stringify([
    { page_id: 'page_0001_MainActivity', click_path: [], screenshots: ['screenshot.png'] },
  ]));
  fs.writeFileSync(path.join(info, 'batch_progress.json'), JSON.stringify({ pages: {
    page_0001_MainActivity: { status: 'done' },
  } }));
  const calls = [];
  const runner = async (command, args) => {
    calls.push([command, args]);
    if (args.includes('path') && args.includes('com.example.weather')) return { code: 0, stdout: 'package:/data/app/weather.apk' };
    if (command === process.execPath && args.includes('--device') && args.includes('adb')) {
      const output = args[args.indexOf('-o') + 1];
      fs.mkdirSync(output, { recursive: true });
      fs.writeFileSync(path.join(output, 'screenshot.png'), 'image');
      fs.writeFileSync(path.join(output, 'view.xml'), '<hierarchy><node package="com.example.weather" clickable="true" bounds="[0,0][100,100]" /></hierarchy>');
      fs.writeFileSync(path.join(output, 'meta.json'), JSON.stringify({ activity_info: { resumed_activity: 'com.example.weather/.MainActivity' } }));
    }
    return { code: 0, stdout: args.includes('monkey') ? 'Events injected: 1' : '' };
  };
  try {
    const result = await captureAndroidEntry({
      path: root,
      ui_info_root: info,
      android_package: 'com.example.weather',
      android_capture_settle_ms: 1,
    }, 'emulator-5554', { runner, executable: 'adb-test', env: { PATH: '' } });
    assert.deepEqual(result, { captured: 1, planned: 1, errors: [] });
    assert.equal(fs.existsSync(path.join(root, '.hometrans', 'dashboard-ui-capture', 'android_page_1_page_0001_MainActivity', 'screenshot.png')), true);
    assert.equal(calls.some(([, args]) => args.includes('--max-pages')), false);
    assert.equal(calls.some(([, args]) => args[0]?.endsWith('android_parse_fast.ts')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Android capture validation rejects a foreign foreground package', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-android-page-gate-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.png'), 'image');
    fs.writeFileSync(path.join(root, 'view.xml'), '<hierarchy><node package="com.android.launcher" /></hierarchy>');
    fs.writeFileSync(path.join(root, 'meta.json'), JSON.stringify({ activity_info: { resumed_activity: 'com.android.launcher/.Launcher' } }));
    assert.equal(validateAndroidCapture(root, 'com.example.weather').ok, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scroll capture frames remain visible when no stitched long screenshot exists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-scroll-frames-'));
  try {
    fs.writeFileSync(path.join(root, 'screenshot.jpeg'), 'frame-0');
    fs.writeFileSync(path.join(root, 'screenshot_scroll_2.jpeg'), 'frame-2');
    fs.writeFileSync(path.join(root, 'screenshot_scroll_1.jpeg'), 'frame-1');
    assert.deepEqual(captureFrames(root, true).map((file) => path.basename(file)), [
      'screenshot.jpeg', 'screenshot_scroll_1.jpeg', 'screenshot_scroll_2.jpeg',
    ]);
    fs.writeFileSync(path.join(root, 'long_screenshot.jpeg'), 'stitched');
    assert.deepEqual(captureFrames(root, true).map((file) => path.basename(file)), ['long_screenshot.jpeg']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scroll frame offsets use repeated XML geometry instead of ambiguous pixel rows', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-scroll-offsets-'));
  try {
    const imageHeader = () => {
      const buffer = Buffer.alloc(24);
      buffer.write('PNG', 1, 'ascii');
      buffer.writeUInt32BE(100, 16);
      buffer.writeUInt32BE(200, 20);
      return buffer;
    };
    const frame0 = path.join(root, 'screenshot.png');
    const frame1 = path.join(root, 'screenshot_scroll_1.png');
    fs.writeFileSync(frame0, imageHeader());
    fs.writeFileSync(frame1, imageHeader());
    fs.writeFileSync(path.join(root, 'view.xml'), '<node class="Scroll" scrollable="true" bounds="[0,50][100,200]"><node class="Text" text="Alpha" bounds="[5,100][50,120]"/><node class="Text" text="Beta" bounds="[5,150][50,170]"/></node>');
    fs.writeFileSync(path.join(root, 'view_scroll_1.xml'), '<node class="Scroll" scrollable="true" bounds="[0,50][100,200]"><node class="Text" text="Alpha" bounds="[5,70][50,90]"/><node class="Text" text="Beta" bounds="[5,120][50,140]"/></node>');
    assert.deepEqual(captureFrameOffsets(root, [frame0, frame1]), [0, 30]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('structured scroll stitching never guesses a false pixel overlap', () => {
  assert.equal(stitchOverlapDecision(30, 150, true, 91), 120);
  assert.equal(stitchOverlapDecision(0, 150, true, 91), 0);
  assert.equal(stitchOverlapDecision(0, 150, false, 91), 91);
});

test('nested scroll stitching defers content below the inner viewport', () => {
  const outer = { left: 0, top: 370, right: 1080, bottom: 2361 };
  const outerScrolled = { left: 0, top: 370, right: 1080, bottom: 2361 };
  const inner = { left: 95, top: 1290, right: 985, bottom: 2273 };
  assert.deepEqual(nestedStitchBoundary([outer, outerScrolled, inner]), {
    regionIndex: 2,
    previousRegionIndex: 1,
    footerTop: 2273,
  });
});

test('same outer scroll region is not mistaken for a nested phase', () => {
  const outer = { left: 0, top: 370, right: 1080, bottom: 2361 };
  const jittered = { left: 2, top: 372, right: 1078, bottom: 2359 };
  assert.equal(nestedStitchBoundary([outer, jittered]), null);
});

test('validated capture promotion is atomic and replaces the cache only after validation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-promote-'));
  try {
    const finalDir = path.join(root, 'hmos_page_1_Index');
    const pendingDir = path.join(root, '.pending_hmos_1_Index');
    fs.mkdirSync(finalDir, { recursive: true });
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.writeFileSync(path.join(finalDir, 'screenshot.png'), 'old-cache');
    fs.writeFileSync(path.join(pendingDir, 'screenshot.png'), 'live-device');
    fs.writeFileSync(path.join(pendingDir, 'meta.json'), JSON.stringify({ page_name: 'Index' }));
    assert.equal(validateHmosCapture(pendingDir, ['Index']).ok, true);
    atomicPromoteCapture(root, pendingDir, finalDir);
    assert.equal(fs.readFileSync(path.join(finalDir, 'screenshot.png'), 'utf8'), 'live-device');
    assert.equal(fs.existsSync(`${finalDir}.previous`), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('no connected device reports cache fallback without invoking either capture pipeline', async () => {
  const calls = [];
  const manager = new DeviceCaptureManager([{ name: 'demo', path: fixture() }], {
    env: { PATH: '' },
    runner: async (...args) => { calls.push(args); return { code: 0, stdout: '' }; },
  });
  const projectRoot = manager.entries[0].path;
  try {
    const state = await manager.refresh({ force: true });
    assert.equal(state.android.status, 'disconnected');
    assert.equal(state.hmos.status, 'disconnected');
    assert.equal(state.android.usingCache, true);
    assert.equal(state.hmos.usingCache, true);
    assert.ok(calls.length <= 2, 'only ADB/HDC detection may run; no capture tool should be invoked');
    assert.ok(calls.every(([, args]) => args[0] === 'devices' || (args[0] === 'list' && args[1] === 'targets')));
    const html = renderHtml([projectModel({ name: 'demo', path: projectRoot }, {}, state)]);
    assert.match(html, /Android 截图/);
    assert.match(html, /鸿蒙截图/);
    assert.match(html, /本地缓存回退/);
  } finally { fs.rmSync(projectRoot, { recursive: true, force: true }); }
});

test('an unexpected device refresh rejection is contained and does not become unhandled', async () => {
  const manager = new DeviceCaptureManager([], {
    runner: async () => { throw new Error('synthetic capture failure'); },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    manager.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const state = manager.snapshot();
    assert.equal(state.android.status, 'error');
    assert.equal(state.hmos.status, 'error');
    assert.match(state.android.detail, /synthetic capture failure/);
  } finally {
    manager.stop();
    console.error = originalError;
  }
});

test('startup performs one detection round and leaves a booting emulator disconnected', async () => {
  let adbChecks = 0;
  const manager = new DeviceCaptureManager([], {
    env: { HOMETRANS_ADB: 'adb-test', HOMETRANS_HDC: 'hdc-test', PATH: '' },
    pollMs: 5,
    startupDeviceWaitMs: 35,
    runner: async (command, args) => {
      if (command === 'adb-test' && args[0] === 'devices') {
        adbChecks += 1;
        return { code: 0, stdout: adbChecks === 1 ? 'List of devices attached\nemulator-5554\toffline\n' : 'List of devices attached\nemulator-5554\tdevice\n' };
      }
      if (args[0] === 'list' && args[1] === 'targets') return { code: 0, stdout: '[Empty]' };
      throw new Error(`unexpected command ${command} ${args.join(' ')}`);
    },
  });
  manager.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  const state = manager.snapshot();
  manager.stop();
  assert.equal(adbChecks, 1);
  assert.equal(state.android.status, 'disconnected');
  assert.deepEqual(state.android.targets, []);
});

test('UI migration tasks can be filtered by source-backed Spec association', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'logic', 'plan.md'), '- Verify `entry/src/main/ets/pages/Index.ets`.');
    const project = projectModel({
      name: 'demo',
      path: root,
      ui_page_bindings: {
        Index: { task_id: 'page_0001_MainActivity' },
        SettingsPanel: { task_id: 'page_0002_MainActivity' },
      },
    }, {});
    assert.deepEqual(project.ui.tasks[0].specIds, ['S1']);
    assert.deepEqual(project.ui.tasks[1].specIds, []);
    const html = renderHtml([project]);
    assert.match(html, /data-ui-spec-select/);
    assert.match(html, /全部 Spec（2 个任务）/);
    assert.match(html, /天气详情（1 个任务）/);
    assert.match(html, /未关联 Spec（1 个任务）/);
    assert.match(html, /data-ui-specs="S1"/);
    assert.match(html, /function inScope/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Spec completeness is based on scenario content', () => {
  const root = fixture();
  try {
    const result = findSpecs(root);
    assert.equal(result.total, 1);
    assert.equal(result.done, 1);
    assert.equal(result.specs[0].scenarios.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('logic stages update independently from their own artifacts', () => {
  const root = fixture();
  try {
    const spec = findSpecs(root).specs[0];
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'logic', 'plan.md'), '- Verify `entry/src/main/ets/pages/Index.ets`.');
    let result = logicForSpec(root, spec, 0);
    assert.equal(result.stages[0].status, 'in_progress');
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'logic', 'coverage-ledger.md'), 'ledger');
    result = logicForSpec(root, spec, 0);
    assert.equal(result.stages[0].status, 'done');
    assert.equal(result.stages[1].status, 'not_started');
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'build-fix-report.md'), 'build');
    result = logicForSpec(root, spec, 0);
    assert.equal(result.stages[1].status, 'done');
    assert.equal(result.stages[2].status, 'not_started');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('logic progress cards list every real manifest substep and its status', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'pipeline-manifest.md'), [
      '| 编号 | 阶段 | 状态 |',
      '|---|---|---|',
      '| 3.1a | 逻辑开发（Context Builder） | 已完成 |',
      '| 3.1b | 逻辑编码 | 已完成（无需代码修改） |',
      '| 3.2 | 编译构建 | 已完成（unsigned） |',
      '| 3.3 | 代码评审与修复 | 进行中（第 2 轮） |',
      '| 3.4 | 自测循环 | 已跳过（用户要求） |',
    ].join('\n'));
    const project = projectModel({ name: 'demo', path: root }, {});
    assert.equal(project.logic[0].stages[0].substeps.length, 2);
    assert.equal(project.logic[0].stages[0].status, 'done');
    assert.equal(project.logic[0].stages[2].status, 'in_progress');
    assert.equal(project.logic[0].stages[3].status, 'skipped');
    const html = renderHtml([project]);
    const logicTab = html.slice(html.indexOf('<section class="tab" id="logic">'));
    assert.match(logicTab, /1 - 逻辑开发（Context Builder）/);
    assert.match(logicTab, /1a - 逻辑编码/);
    assert.match(logicTab, /已完成（无需代码修改）/);
    assert.match(logicTab, /2 - 编译构建/);
    assert.match(logicTab, /3 - 代码评审与修复/);
    assert.match(logicTab, /进行中（第 2 轮）/);
    assert.match(logicTab, /4 - 自测循环/);
    assert.match(logicTab, /已跳过（用户要求）/);
    assert.equal((logicTab.match(/class="logic-progress-substep"/g) ?? []).length, 5);
    assert.equal((logicTab.match(/<details class="logic-progress-stage"/g) ?? []).length, 4);
    assert.match(logicTab, /data-logic-stage="3\.1" data-open-key="logic-stage:[^"]+:3\.1" open/);
    assert.match(logicTab, /data-logic-stage="3\.2" data-open-key="logic-stage:[^"]+:3\.2"/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a generic SKIPPED record is not accepted without an explicit user skip command', () => {
  const root = fixture();
  try {
    const manifest = path.join(root, '.hometrans', 'S1', 'pipeline-manifest.md');
    fs.writeFileSync(manifest, [
      '| 编号 | 阶段 | 状态 |',
      '|---|---|---|',
      '| 3.4 | 自测循环 | SKIPPED |',
    ].join('\n'));
    const spec = findSpecs(root).specs[0];
    let result = logicForSpec(root, spec, 0);
    assert.equal(result.stages[3].status, 'not_started');
    assert.match(result.stages[3].substeps[0].effectiveStatus, /未发现用户跳过指令/);

    fs.appendFileSync(manifest, '\n- Stage 4 skipped by user configuration (`skip_test=true`).\n');
    result = logicForSpec(root, spec, 0);
    assert.equal(result.stages[3].status, 'skipped');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('step-three inline records live only in the logic tab and are split by 3.x stage', () => {
  const root = fixture();
  try {
    const stageRoot = path.join(root, '.hometrans', 'S1');
    fs.writeFileSync(path.join(stageRoot, 'logic', 'plan.md'), [
      '## Decision Contract',
      'Goal: 完成天气页面逻辑',
      'Target surface: `pages/Index`',
      'Owner/source: `MainWeatherViewModel`',
      'Access path: `Index.aboutToAppear` → `loadWeather`',
      '',
      '## Completion Evidence',
      '- `loadWeather` 已连接页面状态。',
    ].join('\n'));
    fs.writeFileSync(path.join(stageRoot, 'logic', 'coverage-ledger.md'), '| 场景 | 功能 | 源入口 | 目标符号 | 状态 |\n|---|---|---|---|---|\n| 场景一 | 展示天气 | Index.aboutToAppear | MainWeatherViewModel.loadWeather | 已编码 |');
    fs.writeFileSync(path.join(stageRoot, 'build-fix-report.md'), [
      '# Build Fix Report', '- **Build Status:** SUCCESS', '- **Build Type:** Unsigned HAP',
      '- **Signing:** `No signingConfig found for product default`', '- **Start:** `2026-07-29T23:38:00Z`',
      '- **End:** `2026-07-29T23:38:08Z`', '- **Measured Duration:** `8 seconds`', '- **Hvigor Duration:** `5 seconds`',
      '- **Build Command:** `hvigorw.js assembleHap`', '- **Output HAP:** `entry-default-unsigned.hap`',
      '## Build-task note', '`CompileArkTS` and `PackageHap` were reported as `UP-TO-DATE`.',
      '## Remaining errors', 'None.',
    ].join('\n'));
    fs.mkdirSync(path.join(stageRoot, 'review-round-1'), { recursive: true });
    fs.writeFileSync(path.join(stageRoot, 'review-round-1', 'code-review-report.md'), [
      '# Code Review Report', '- **PASS:** 8', '- **PARTIAL:** 1', '- **FAIL:** 0', '- **Overall result:** **PARTIAL**',
    ].join('\n'));
    fs.writeFileSync(path.join(stageRoot, 'self-test-blocker.md'), [
      '# Self Test Blocker', '- 状态：阻塞', '- HAP：entry-default-unsigned.hap', '', '当前不能用构建成功冒充真机自测通过。',
    ].join('\n'));
    const project = projectModel({ name: 'demo', path: root }, {});
    assert.equal(project.logic[0].stages[2].status, 'done');
    const html = renderHtml([project]);
    const specStart = html.indexOf('<section class="tab" id="spec">');
    const logicStart = html.indexOf('<section class="tab" id="logic">');
    const specTab = html.slice(specStart, logicStart);
    const logicTab = html.slice(logicStart);
    assert.match(specTab, /<h4>场景内容<\/h4>/);
    assert.doesNotMatch(specTab, /<h4>步骤二 · 场景内容<\/h4>/);
    assert.doesNotMatch(specTab, /步骤三 · 逻辑代码转换|scenario-build-record|3\.2 Spec 编译构建记录/);
    assert.match(logicTab, /class="logic-progress-spec"/);
    for (const stage of ['3.1', '3.2', '3.3', '3.4']) assert.match(logicTab, new RegExp(`data-logic-stage="${stage.replace('.', '\\.')}"`));
    assert.match(logicTab, /各场景编码记录/);
    assert.match(logicTab, /3\.2 Spec 编译构建记录/);
    assert.match(logicTab, /该构建结果由本 Spec 下所有场景共享/);
    assert.match(logicTab, /Hvigor 耗时/);
    assert.match(logicTab, /构建产物/);
    assert.match(logicTab, /3\.3 Spec 代码评审记录/);
    assert.match(logicTab, /第 1 轮/);
    assert.match(logicTab, /logic-review-metric done"><span>PASS<\/span><strong>8/);
    assert.match(logicTab, /logic-review-metric in_progress"><span>PARTIAL<\/span><strong>1/);
    assert.match(logicTab, /logic-review-metric blocked"><span>FAIL<\/span><strong>0/);
    assert.match(logicTab, /PARTIAL/);
    assert.match(logicTab, /3\.4 Spec 自测记录/);
    assert.match(logicTab, /自测阻塞记录/);
    assert.doesNotMatch(logicTab, /\*\* SUCCESS/);
    assert.ok((logicTab.match(/class="scenario-build-record/g) ?? []).length >= 4);
    assert.doesNotMatch(logicTab, /class="report-card"/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('logic-tab 3.3 expands review rounds into source-backed per-scenario evidence', () => {
  const root = fixture();
  try {
    const reviewDir = path.join(root, '.hometrans', 'S1', 'review-round-1');
    fs.mkdirSync(reviewDir, { recursive: true });
    fs.writeFileSync(path.join(reviewDir, 'code-review-report.md'), [
      '# Code Review Report',
      '## Overview',
      '- **Reviewed scenarios:** 2',
      '- **PASS:** 1',
      '- **PARTIAL:** 1',
      '- **FAIL:** 0',
      '- **Overall result:** **PARTIAL**',
      '',
      '## Scenario Coverage Summary',
      '| # | Scenario | Result | Conclusion |',
      '|---|---|---|---|',
      '| 1 | 首页天气加载 | PARTIAL / UNABLE TO VERIFY | 静态链路完整，真机定位未验证 |',
      '| 2 | 风速趋势卡片 | PASS | 数据映射和 UI 消费链路完整 |',
      '',
      '## Detailed Review',
      '### 1. 首页天气加载',
      '**Result: PARTIAL / UNABLE TO VERIFY**',
      '**Spec expectation**',
      '- 页面启动后获取当前位置。',
      '**Implementation evidence**',
      '- Index.aboutToAppear 调用 loadWeatherForAvailableLocation。',
      '**Why this is not marked PASS**',
      '- 未连接真机验证权限弹窗。',
      '',
      '### 2. 风速趋势卡片',
      '**Result: PASS**',
      '- applyForecast 写入 windSpeed 和 windDifference。',
    ].join('\n'));
    const html = renderHtml([projectModel({ name: 'demo', path: root }, {})]);
    const logicTab = html.slice(html.indexOf('<section class="tab" id="logic">'));
    assert.match(logicTab, /逐场景评审明细/);
    assert.match(logicTab, /data-review-scenario="1"/);
    assert.match(logicTab, /data-review-scenario="2"/);
    assert.match(logicTab, /首页天气加载/);
    assert.match(logicTab, /风速趋势卡片/);
    assert.match(logicTab, /Spec 期望/);
    assert.match(logicTab, /页面启动后获取当前位置/);
    assert.match(logicTab, /实现证据/);
    assert.match(logicTab, /Index\.aboutToAppear 调用 loadWeatherForAvailableLocation/);
    assert.match(logicTab, /未判定通过原因/);
    assert.match(logicTab, /未连接真机验证权限弹窗/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('logic-tab 3.1 records keep each scenario coverage evidence isolated', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'specs', 'weather.md'), [
      '# 天气 SPEC',
      '## 场景一', '### 场景概述', '加载首页天气', '### 场景逻辑步骤', '1. 打开首页', '### 预期结果', '显示首页天气',
      '## 场景二', '### 场景概述', '刷新降雨概率', '### 场景逻辑步骤', '1. 下拉刷新', '### 预期结果', '更新降雨概率',
    ].join('\n'));
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'logic', 'plan.md'), 'Goal: Spec-wide repeated goal');
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'logic', 'coverage-ledger.md'), [
      '| 场景 | 功能 | 源入口 | 目标符号 | 状态 |', '|---|---|---|---|---|',
      '| 场景一 | 加载首页天气 | EntryA | TargetA | 已编码 |',
      '| 场景二 | 刷新降雨概率 | EntryB | TargetB | 已编码 |',
    ].join('\n'));
    const html = renderHtml([projectModel({ name: 'demo', path: root }, {})]);
    const specStart = html.indexOf('<section class="tab" id="spec">');
    const logicStart = html.indexOf('<section class="tab" id="logic">');
    const specTab = html.slice(specStart, logicStart);
    const logicTab = html.slice(logicStart);
    assert.doesNotMatch(specTab, /EntryA|TargetA|EntryB|TargetB/);
    const firstStart = logicTab.indexOf('data-logic-scene="0"');
    const secondStart = logicTab.indexOf('data-logic-scene="1"');
    const stage32Start = logicTab.indexOf('data-logic-stage="3.2"', secondStart);
    assert.ok(firstStart >= 0 && secondStart > firstStart);
    const first = logicTab.slice(firstStart, secondStart);
    const second = logicTab.slice(secondStart, stage32Start > secondStart ? stage32Start : undefined);
    assert.match(first, /EntryA/);
    assert.match(first, /TargetA/);
    assert.doesNotMatch(first, /EntryB|TargetB|Spec-wide repeated goal/);
    assert.match(second, /EntryB/);
    assert.match(second, /TargetB/);
    assert.doesNotMatch(second, /EntryA|TargetA|Spec-wide repeated goal/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Spec scenario groups keep strict ownership and the browser state is single-select', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'specs', 'alpha.md'), '# Alpha SPEC\n\n## 场景一\n### 场景概述\nOnly Alpha Scene\n### 场景逻辑步骤\n1. Alpha');
    fs.mkdirSync(path.join(root, '.hometrans', 'S2', 'logic'), { recursive: true });
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'pipeline-manifest.md'), '| SPEC | `specs/weather.md` |\n');
    fs.writeFileSync(path.join(root, '.hometrans', 'S2', 'pipeline-manifest.md'), '| SPEC | `specs/alpha.md` |\n');
    const project = projectModel({ name: 'demo', path: root }, {});
    const html = renderHtml([project]);
    const weatherIndex = project.spec.specs.findIndex((spec) => path.basename(spec.file) === 'weather.md');
    const alphaIndex = project.spec.specs.findIndex((spec) => path.basename(spec.file) === 'alpha.md');
    const groupSlice = (index) => {
      const start = html.indexOf(`data-scenario-group="${index}"`);
      const next = html.indexOf('data-scenario-group="', start + 1);
      const feature = html.indexOf('<div class="graph-col graph-col-feature">', start);
      return html.slice(start, next >= 0 && next < feature ? next : feature);
    };
    const weatherGroup = groupSlice(weatherIndex);
    const alphaGroup = groupSlice(alphaIndex);
    assert.match(weatherGroup, /展示天气/);
    assert.doesNotMatch(weatherGroup, /Only Alpha Scene/);
    assert.match(alphaGroup, /Only Alpha Scene/);
    assert.doesNotMatch(alphaGroup, /展示天气/);
    assert.match(html, /current\.expandedSpecs=new Set\(\[specIndex\]\)/);
    assert.doesNotMatch(html, /current\.expandedSpecs\.add\(specIndex\)/);
    assert.match(html, /\.scenario-group\[hidden\],\.graph-feature-panel\[hidden\],\.graph-col\[hidden\]\{display:none!important\}/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('pipeline manifest maps a Spec file to its S directory', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'specs', 'alpha.md'), '# Alpha\n\n## 场景一\n### 场景概述\nA\n### 场景逻辑步骤\n1. A');
    fs.mkdirSync(path.join(root, '.hometrans', 'S2'), { recursive: true });
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'pipeline-manifest.md'), '| SPEC | `specs/weather.md` |\n');
    fs.writeFileSync(path.join(root, '.hometrans', 'S2', 'pipeline-manifest.md'), '| SPEC | `specs/alpha.md` |\n');
    const specs = findSpecs(root).specs;
    assert.equal(specs.find((row) => path.basename(row.file) === 'weather.md').id, 'S1');
    assert.equal(specs.find((row) => path.basename(row.file) === 'alpha.md').id, 'S2');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Spec discovery ignores ordinary project-root Markdown', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'resource_mapping.md'), '# Resource mapping\n\n## 场景一\n### 场景概述\nThis is not a Spec.\n### 场景逻辑步骤\n1. map');
    fs.writeFileSync(path.join(root, 'source_constants_mapping.md'), '# Source constants mapping');
    const specs = findSpecs(root).specs;
    assert.deepEqual(specs.map((row) => path.basename(row.file)), ['weather.md']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UTG conversion-order discovers only listed nested Specs and parses atomic scenarios', () => {
  const root = fixture();
  try {
    fs.rmSync(path.join(root, 'specs', 'weather.md'));
    const group = path.join(root, 'specs', 'binder');
    fs.mkdirSync(path.join(group, '.trace'), { recursive: true });
    fs.writeFileSync(path.join(root, 'specs', 'conversion-order.md'), '| 顺序 | 场景 | SPEC |\n|---|---|---|\n| 1 | 获取服务 | `binder/get-service-SPEC.md` |');
    fs.writeFileSync(path.join(group, 'get-service-SPEC.md'), [
      '# 获取服务',
      '',
      '## 原子场景',
      '',
      '### 场景 1：获取服务实例',
      '',
      '签名：`getService()`',
      '',
      '语义：返回可用的服务实例。',
      '',
      '触发与流程：',
      '',
      '1. 调用接口。',
      '2. 返回实例。',
      '',
      '## 偏差与边界',
    ].join('\n'));
    fs.writeFileSync(path.join(group, '.trace', 'get-service.md'), '# trace');
    fs.writeFileSync(path.join(root, 'resource_mapping.md'), '# ordinary markdown');
    const specs = findSpecs(root).specs;
    assert.equal(specs.length, 1);
    assert.equal(path.basename(specs[0].file), 'get-service-SPEC.md');
    assert.equal(specs[0].scenarios.length, 1);
    assert.equal(specs[0].scenarios[0].name, '场景 1：获取服务实例');
    assert.equal(specs[0].complete, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UTG artifacts render as Spec to Phase to Wave to Round without legacy 3.1-3.4 labels', () => {
  const root = fixture();
  try {
    fs.rmSync(path.join(root, 'specs', 'weather.md'));
    fs.rmSync(path.join(root, '.hometrans'), { recursive: true, force: true });
    const specDir = path.join(root, 'specs', 'service');
    const output = path.join(root, '.hometrans');
    fs.mkdirSync(specDir, { recursive: true });
    fs.mkdirSync(path.join(output, 'logic'), { recursive: true });
    fs.mkdirSync(path.join(output, 'wave-1', 'round-1', 'package-set'), { recursive: true });
    fs.mkdirSync(path.join(output, 'aggregates'), { recursive: true });
    const specFile = path.join(specDir, 'get-service-SPEC.md');
    fs.writeFileSync(path.join(root, 'specs', 'conversion-order.md'), '| # | spec | specFilePath | UI 可见验收动作 |\n|---|---|---|---|\n| 1 | 获取服务 | `service/get-service-SPEC.md` | 返回服务实例 |');
    fs.writeFileSync(specFile, [
      '# 获取服务', '', '## 原子场景', '',
      '### 场景 1：首次获取', '', '语义：返回服务实例。', '', '触发与流程：', '', '1. 调用接口。',
      '', '### 场景 2：重复获取', '', '语义：重复调用返回同一实例。', '', '触发与流程：', '', '1. 再次调用接口。',
      '', '## 偏差与边界',
    ].join('\n'));
    fs.writeFileSync(path.join(output, 'pipeline-manifest.md'), [
      '| Input | Path |', '|---|---|', '| SPEC | `specs/service/get-service-SPEC.md` |',
      '', '## Phase Status', '| Phase | Status | Evidence |', '|---|---|---|',
      '| Phase 0 | COMPLETED | `preflight.json` |',
      '| Phase 1 | COMPLETED | `logic/plan.md`, `logic/wave-plan.jsonl` |',
      '| Phase 2 | COMPLETED | `convergence.jsonl` |',
      '| Phase 3 | COMPLETED | `aggregates/pipeline-total.json` |',
      '', '## Duration Summary', '| Phase / Wave | Status | Start | End | Duration (H:MM:SS) |',
      '|---|---|---|---|---|', '| Wave 1 — Round 1 | completed | now | now | 0:00:01 |',
    ].join('\n'));
    fs.writeFileSync(path.join(output, 'preflight.json'), JSON.stringify({ status: 'completed', checks: [{ id: 'spec', name: 'SPEC', status: 'done', detail: specFile }] }));
    fs.writeFileSync(path.join(output, 'logic', 'plan.md'), '# Logic plan\n');
    fs.writeFileSync(path.join(output, 'logic', 'wave-plan.jsonl'), `${JSON.stringify({ wave: 1, name: '服务实例逻辑', scenarios: ['scenario_1_1', 'scenario_1_2'], depends_on: [], notes: '' })}\n`);
    fs.writeFileSync(path.join(output, 'wave-1', 'round-1', 'round-notes.md'), '# Round 1\n逻辑开发完成。');
    fs.writeFileSync(path.join(output, 'wave-1', 'round-1', 'code-review-report.md'), '# Review\nPASS');
    fs.writeFileSync(path.join(output, 'wave-1', 'round-1', 'self-test-report.md'), '# Self test\nPASS');
    fs.writeFileSync(path.join(output, 'wave-1', 'round-1', 'package-set', 'entry-signed.hap'), 'hap');
    const rows = [
      ['scenario_1_1', 'build', 'PASS'], ['scenario_1_2', 'build', 'PASS'],
      ['scenario_1_1', 'review', 'PASS'], ['scenario_1_2', 'review', 'PASS'],
      ['scenario_1_1', 'unit', 'PASS'], ['scenario_1_2', 'integration', 'PASS'],
    ].map(([caseId, source, verdict], index) => ({ ts: `2026-08-14T00:00:0${index}Z`, wave: 1, round: 1, case_id: caseId, source, verdict, failing_point: '', root_cause: '', class: 'code', commit: 'abc', notes: '' }));
    fs.writeFileSync(path.join(output, 'convergence.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    fs.writeFileSync(path.join(output, 'aggregates', 'wave-1.json'), JSON.stringify({ defect_row: { wave: 1, rounds: 1, terminal_passed: '2/2', stop_reason: 'all_passed' }, per_case: [] }));
    fs.writeFileSync(path.join(output, 'aggregates', 'pipeline-total.json'), JSON.stringify({ status: 'completed', waves: 1 }));

    const project = projectModel({ name: 'UTG demo', path: root }, {});
    assert.equal(project.spec.specs.length, 1);
    assert.equal(project.logic[0].pipelineKind, 'utg-wave');
    assert.equal(project.logic[0].dir, output);
    assert.deepEqual(project.logic[0].phases.map((phase) => phase.status), ['done', 'done', 'done', 'done']);
    assert.deepEqual(project.logic[0].stages.map((stage) => stage.status), ['done', 'done', 'done', 'done']);
    assert.deepEqual(project.logic[0].waves.map((wave) => wave.status), ['done']);
    assert.equal(project.logic[0].waves[0].rounds.length, 1);
    assert.match(project.logic[0].stages[0].substeps[0].displayId, /W1\.R1/);
    assert.equal(project.logic[0].coverage.length, 2);
    const html = renderHtml([project]);
    const logicTab = html.slice(html.indexOf('<section class="tab" id="logic">'));
    assert.match(logicTab, /Phase 0 · Preflight/);
    assert.match(logicTab, /Phase 1 · 逻辑规划 \+ Wave 分解/);
    assert.match(logicTab, /Phase 2 · Wave 执行/);
    assert.match(logicTab, /Phase 3 · Finalization/);
    assert.match(logicTab, /规划 Wave <strong>1<\/strong>/);
    assert.match(logicTab, /Wave 1 · 服务实例逻辑/);
    assert.match(logicTab, /Round 1/);
    assert.match(logicTab, /① Code/);
    assert.match(logicTab, /② Build \+ Lint 门/);
    assert.match(logicTab, /④ Code Review \+ Fix/);
    assert.match(logicTab, /⑧ 终止判定/);
    assert.doesNotMatch(logicTab, /3\.1 · 逻辑开发|3\.2 · 编译构建|3\.3 · 代码评审循环|3\.4 · 自测循环/);
    assert.match(logicTab, /scenario_1_2/);
    assert.match(logicTab, /2\/2 个场景当前 PASS/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UTG Phase 0 and Phase 1 expose the planned Wave count without starting Phase 2', () => {
  const root = fixture();
  try {
    fs.rmSync(path.join(root, 'specs', 'weather.md'));
    fs.rmSync(path.join(root, '.hometrans'), { recursive: true, force: true });
    const specDir = path.join(root, 'specs', 'service');
    const output = path.join(root, '.hometrans');
    fs.mkdirSync(specDir, { recursive: true });
    fs.mkdirSync(path.join(output, 'logic'), { recursive: true });
    const specFile = path.join(specDir, 'get-service-SPEC.md');
    fs.writeFileSync(path.join(root, 'specs', 'conversion-order.md'), '| # | spec | specFilePath | UI 可见验收动作 |\n|---|---|---|---|\n| 1 | 获取服务 | `service/get-service-SPEC.md` | 返回服务实例 |');
    fs.writeFileSync(specFile, [
      '# 获取服务', '', '## 原子场景', '',
      '### 场景 1：首次获取', '', '语义：返回服务实例。', '', '触发与流程：', '', '1. 调用接口。',
      '', '### 场景 2：重复获取', '', '语义：重复调用返回同一实例。', '', '触发与流程：', '', '1. 再次调用接口。',
      '', '## 偏差与边界',
    ].join('\n'));
    fs.writeFileSync(path.join(output, 'preflight.json'), JSON.stringify({ status: 'completed', checks: [{ id: 'spec', name: 'SPEC', status: 'done' }] }));
    fs.writeFileSync(path.join(output, 'pipeline-manifest.md'), [
      '| Input | Path |', '|---|---|', '| SPEC | `specs/service/get-service-SPEC.md` |',
      '', '## Phase Status', '| Phase | Status | Evidence |', '|---|---|---|',
      '| Phase 0 | COMPLETED | `preflight.json` |',
      '| Phase 1 | COMPLETED | `logic/plan.md`, `logic/wave-plan.jsonl` |',
      '| Phase 2 | NOT STARTED | no Round artifacts |',
      '| Phase 3 | NOT STARTED | waits for Phase 2 |',
    ].join('\n'));
    fs.writeFileSync(path.join(output, 'logic', 'plan.md'), '# Logic plan\n');
    const waves = [
      { wave: 1, name: '首次获取', scenarios: ['scenario_1_1'], depends_on: [], notes: '' },
      { wave: 2, name: '重复获取', scenarios: ['scenario_1_2'], depends_on: [1], notes: '' },
    ];
    fs.writeFileSync(path.join(output, 'logic', 'wave-plan.jsonl'), `${waves.map((wave) => JSON.stringify(wave)).join('\n')}\n`);

    const project = projectModel({ name: 'UTG Phase 1', path: root }, {});
    const logic = project.logic[0];
    assert.deepEqual(logic.phases.map((phase) => phase.status), ['done', 'done', 'not_started', 'not_started']);
    assert.equal(logic.phases[1].waveCount, 2);
    assert.deepEqual(logic.waves.map((wave) => wave.status), ['not_started', 'not_started']);
    assert.deepEqual(logic.waves.map((wave) => wave.rounds.length), [0, 0]);
    const html = renderHtml([project]);
    const logicTab = html.slice(html.indexOf('<section class="tab" id="logic">'));
    assert.match(logicTab, /Phase 1 已规划 2 个 Wave/);
    assert.match(logicTab, /已分配场景 <strong>2\/2<\/strong>/);
    assert.match(logicTab, /Phase 2 尚未生成 Round 产物/);
    assert.doesNotMatch(logicTab, /Round 1/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UTG history archive never overrides the active Phase 0 and Phase 1 run', () => {
  const root = fixture();
  try {
    const spec = findSpecs(root).specs[0];
    fs.rmSync(path.join(root, '.hometrans'), { recursive: true, force: true });
    const active = path.join(root, '.hometrans', 'spec-runs', 'active');
    const archived = path.join(root, '.hometrans', 'history', 'old-run', 'spec-runs', 'active');
    for (const output of [active, archived]) fs.mkdirSync(path.join(output, 'logic'), { recursive: true });
    const cases = spec.scenarios.map((_, index) => `scenario_${index + 1}`);
    const identity = `| SPEC | \`${spec.file}\` |`;
    fs.writeFileSync(path.join(active, 'pipeline-manifest.md'), `${identity}\n| Phase 0 | COMPLETED | preflight.json |\n| Phase 1 | COMPLETED | wave-plan.jsonl |\n| Phase 2 | NOT STARTED | none |\n| Phase 3 | NOT STARTED | none |`);
    fs.writeFileSync(path.join(active, 'preflight.json'), JSON.stringify({ status: 'completed', checks: [] }));
    fs.writeFileSync(path.join(active, 'logic', 'plan.md'), '# plan');
    fs.writeFileSync(path.join(active, 'logic', 'wave-plan.jsonl'), `${JSON.stringify({ wave: 1, name: 'active plan', scenarios: cases, depends_on: [] })}\n`);
    fs.writeFileSync(path.join(archived, 'pipeline-manifest.md'), `${identity}\n| Phase 0 | COMPLETED | old |\n| Phase 1 | COMPLETED | old |\n| Phase 2 | BLOCKED | old round |`);
    fs.writeFileSync(path.join(archived, 'logic', 'wave-plan.jsonl'), `${JSON.stringify({ wave: 1, name: 'archived plan', scenarios: cases, depends_on: [] })}\n`);
    fs.mkdirSync(path.join(archived, 'wave-1', 'round-1'), { recursive: true });
    fs.writeFileSync(path.join(archived, 'wave-1', 'round-1', 'round-notes.md'), '# BLOCKED CHECKPOINT');

    const project = projectModel({ name: 'UTG active run', path: root }, {});
    const logic = project.logic[0];
    assert.equal(logic.dir, active);
    assert.equal(logic.wavePlan[0].name, 'active plan');
    assert.deepEqual(logic.phases.map((phase) => phase.status), ['done', 'done', 'not_started', 'not_started']);
    assert.equal(logic.waves[0].rounds.length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UTG round notes alone never mark 3.1 complete without terminal PASS', () => {
  const root = fixture();
  try {
    const spec = findSpecs(root).specs[0];
    const output = path.join(root, '.hometrans', 'S1');
    fs.writeFileSync(path.join(output, 'logic', 'wave-plan.jsonl'), `${JSON.stringify({ wave: 1, name: 'location checkpoint', scenarios: ['scene-1', 'scene-2'] })}\n`);
    fs.mkdirSync(path.join(output, 'wave-1', 'round-1'), { recursive: true });
    fs.writeFileSync(path.join(output, 'wave-1', 'round-1', 'round-notes.md'), '# Round 1\n\n## Blocked checkpoint\nNo verified platform API.');
    fs.writeFileSync(path.join(output, 'pipeline-manifest.md'), '| SPEC | `specs/weather.md` |\n| 3.1 Logic development | BLOCKED CHECKPOINT | `round-notes.md` |');
    const logic = logicForSpec(root, spec, 0);
    assert.equal(logic.pipelineKind, 'utg-wave');
    assert.equal(logic.stages[0].status, 'blocked');
    assert.equal(logic.waves[0].status, 'blocked');
    assert.equal(logic.waves[0].rounds[0].status, 'blocked');
    assert.equal(logic.stages[0].substeps[0].status, 'blocked');
    assert.match(logic.stages[0].substeps[0].effectiveStatus, /PASS 0\/2/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UTG Wave keeps failed and converged rounds as separate collapsible records', () => {
  const root = fixture();
  try {
    const spec = findSpecs(root).specs[0];
    const output = path.join(root, '.hometrans', 'S1');
    fs.writeFileSync(path.join(output, 'logic', 'wave-plan.jsonl'), `${JSON.stringify({ wave: 1, name: 'weather wave', scenarios: ['scene-1'] })}\n`);
    for (const round of [1, 2]) {
      fs.mkdirSync(path.join(output, 'wave-1', `round-${round}`), { recursive: true });
      fs.writeFileSync(path.join(output, 'wave-1', `round-${round}`, 'round-notes.md'), `# Round ${round}\ncode delivered`);
    }
    const rows = [
      { ts: '2026-08-14T00:00:01Z', wave: 1, round: 1, case_id: 'scene-1', source: 'review', verdict: 'FAIL', failing_point: 'review issue', class: 'code' },
      { ts: '2026-08-14T00:00:02Z', wave: 1, round: 2, case_id: 'scene-1', source: 'integration', verdict: 'PASS', class: 'code' },
    ];
    fs.writeFileSync(path.join(output, 'convergence.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    fs.mkdirSync(path.join(output, 'aggregates'), { recursive: true });
    fs.writeFileSync(path.join(output, 'aggregates', 'wave-1.json'), JSON.stringify({ defect_row: { rounds: 2, stop_reason: 'all_passed' } }));
    const logic = logicForSpec(root, spec, 0);
    assert.equal(logic.waves[0].status, 'done');
    assert.deepEqual(logic.waves[0].rounds.map((round) => round.status), ['blocked', 'done']);
    const project = projectModel({ name: 'UTG rounds', path: root }, {});
    const html = renderHtml([project]);
    assert.match(html, /Round 1/);
    assert.match(html, /Round 2/);
    assert.match(html, /review issue/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('UTG device-unverified test rows remain in progress unless the user explicitly requested skip', () => {
  const root = fixture();
  try {
    const spec = findSpecs(root).specs[0];
    const output = path.join(root, '.hometrans', 'S1');
    fs.writeFileSync(path.join(output, 'logic', 'wave-plan.jsonl'), `${JSON.stringify({ wave: 1, name: '天气', scenarios: ['scenario_1_1'] })}\n`);
    fs.writeFileSync(path.join(output, 'convergence.jsonl'), `${JSON.stringify({ ts: '2026-08-14T00:00:00Z', wave: 1, round: 1, case_id: 'scenario_1_1', source: 'integration', verdict: 'UNABLE_TO_VERIFY', failing_point: 'SKIP:no_device', class: 'environment', notes: 'device missing' })}\n`);
    fs.writeFileSync(path.join(output, 'pipeline-manifest.md'), '| SPEC | `specs/weather.md` |\n设备缺失: 全流程降级为跳过设备测试 —— 需人工复核');
    const logic = logicForSpec(root, spec, 0);
    assert.equal(logic.pipelineKind, 'utg-wave');
    assert.equal(logic.stages[0].status, 'in_progress');
    assert.match(logic.stages[0].substeps[0].effectiveStatus, /(?:wave-plan\.jsonl 已规划|已进入轮次)/);
    assert.equal(logic.stages[3].status, 'in_progress');
    assert.notEqual(logic.stages[3].status, 'skipped');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an identity-less UTG run is never duplicated across ambiguous Specs', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, 'specs', 'alpha.md'), '# Alpha\n\n## 场景一\n### 场景概述\nA\n### 场景逻辑步骤\n1. A');
    fs.rmSync(path.join(root, '.hometrans'), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, '.hometrans', 'logic'), { recursive: true });
    fs.writeFileSync(path.join(root, '.hometrans', 'logic', 'wave-plan.jsonl'), `${JSON.stringify({ wave: 1, name: 'shared', scenarios: ['scenario_1_1'] })}\n`);
    fs.writeFileSync(path.join(root, '.hometrans', 'convergence.jsonl'), `${JSON.stringify({ ts: '2026-08-14T00:00:00Z', wave: 1, round: 1, case_id: 'scenario_1_1', source: 'review', verdict: 'PASS', class: 'code' })}\n`);
    const project = projectModel({ name: 'ambiguous', path: root }, {});
    assert.equal(project.spec.specs.length, 2);
    assert.equal(project.logic.filter((logic) => logic.pipelineKind === 'utg-wave').length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('origin loop hometrans_output Spec artifact is discovered', () => {
  const root = fixture();
  try {
    fs.rmSync(path.join(root, 'specs', 'weather.md'));
    const dir = path.join(root, 'hometrans_output', 'weather', 'spec');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'weather-SPEC.md'), '# Weather\n\n## Scenario 1\n### Scenario Overview\nWeather\n### Scenario Steps\n1. Load');
    fs.writeFileSync(path.join(root, 'hometrans_output', 'weather', 'resource_mapping.md'), '# Not a Spec');
    const specs = findSpecs(root).specs;
    assert.deepEqual(specs.map((row) => path.basename(row.file)), ['weather-SPEC.md']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('weighted overview is 20 + 10 + staged 70', () => {
  const root = fixture();
  try {
    const progress = JSON.parse(fs.readFileSync(path.join(root, 'ui_info', 'batch_progress.json')));
    progress.pages.page_0002_MainActivity.status = 'done';
    fs.writeFileSync(path.join(root, 'ui_info', 'batch_progress.json'), JSON.stringify(progress));
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'logic', 'plan.md'), 'plan');
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'logic', 'coverage-ledger.md'), 'ledger');
    const project = projectModel({
      name: 'demo',
      path: root,
      ui_page_bindings: {
        Index: { task_id: 'page_0001_MainActivity' },
        SettingsPanel: { task_id: 'page_0002_MainActivity' },
      },
    }, {});
    assert.equal(overview([project]).percentage, 48); // 20 + 10 + one of four logic stages (17.5 rounded)
    const html = renderHtml([project]);
    assert.match(html, /生成时间：/);
    assert.doesNotMatch(html, /Node\.js 原生运行/);
    assert.match(html, /按全局阶段加权/);
    assert.match(html, /1\/1 个场景完整生成/);
    assert.match(html, /1\/1 个场景已编码/);
    assert.match(html, /1\/4 个阶段已处理/);
    assert.match(html, /数据消耗统计/);
    assert.match(html, /场景生成进度/);
    assert.match(html, /上一页/);
    assert.match(html, /按 Spec 筛选/);
    assert.match(html, /键盘 ← 上一页 · → 下一页/);
    assert.match(html, /event\.key==='ArrowLeft'/);
    assert.match(html, /hmos-dashboard-ui-page/);
    assert.match(html, /class="ui-stack"/);
    assert.match(html, /class="phone-shell"/);
    assert.match(html, /class="scenario-graph"/);
    assert.match(html, /class="graph-feature-panel"/);
    assert.match(html, /标记已人工确认/);
    assert.match(html, /class="logic-progress-spec"/);
    assert.match(html, /1\/1 已编码/);
    assert.match(html, /current\.expandedSpecs\.has\(specIndex\)/);
    assert.match(html, /current\.expandedSpecs=new Set\(\[specIndex\]\)/);
    assert.match(html, /expandedSpecs:\[\.\.\.current\.expandedSpecs\]/);
    assert.match(html, /current\.detailOpen=false/);
    assert.match(html, /页面迁移结论/);
    assert.match(html, /关联功能点/);
    assert.match(html, /点击展开\/收起这个 Spec 的场景/);
    assert.match(html, /点击查看\/收起这个场景的内容/);
    assert.match(html, /setAttribute\('aria-expanded'/);
    assert.doesNotMatch(html, /class="report-card"/);
    assert.match(html, /<svg viewBox="0 0 24 24">/);
    assert.match(html, /@keyframes hmShellEnter/);
    assert.match(html, /@keyframes hmRingFill/);
    assert.match(html, /@keyframes hmLineDraw/);
    assert.match(html, /prefers-reduced-motion:reduce/);
    assert.match(html, /class="graph-line/);
    assert.match(html, /class="live-dot"/);
    assert.doesNotMatch(html, /<div class="evidence"><pre>/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('overview progress lists keep their scrollbars inside fixed-height cards', () => {
  const html = renderHtml([]);
  assert.match(html, /\.progress-grid>\.compact\{height:350px;min-height:0;display:flex;flex-direction:column;overflow:hidden/);
  assert.match(html, /\.progress-grid>\.compact>\.scroll-list\{flex:1 1 auto;min-height:0;max-height:none;overflow-x:hidden;overflow-y:auto/);
  assert.match(html, /scrollbar-gutter:stable/);
});

test('rendered dashboard refreshes every 30 seconds only after a healthy server probe', () => {
  const html = renderHtml([]);
  assert.match(html, /30 秒自动刷新/);
  assert.match(html, /fetch\(location\.href/);
  assert.match(html, /if\(!response\.ok\)return;.*location\.reload/);
  assert.match(html, /设备截图只在启动看板命令时采集一次/);
});

test('overview apportions the 20/10/70 weights by actual completion ratios', () => {
  const stages = (statuses) => statuses.map((status, index) => ({ stage: `3.${index + 1}`, status }));
  const project = ({ uiDone = 0, uiTotal = 2, specDone = 0, specTotal = 2, logic = [] } = {}) => ({
    ui: { done: uiDone, total: uiTotal },
    spec: { done: specDone, total: specTotal },
    logic,
  });

  assert.equal(overview([project()]).percentage, 0);
  assert.equal(overview([project({ uiDone: 1 })]).percentage, 10, '步骤一完成 1/2 时贡献 20% 的一半');
  assert.equal(overview([project({ uiDone: 2 })]).percentage, 20, '步骤一完成 2/2 时贡献完整 20%');
  assert.equal(overview([project({ uiDone: 2, specDone: 1 })]).percentage, 25, '步骤二完成 1/2 时贡献 10% 的一半');
  assert.equal(overview([project({ uiDone: 2, specDone: 2, logic: [{ stages: stages(['done', 'not_started', 'not_started', 'not_started']) }] })]).percentage, 48, '步骤三每个 Spec 的四个阶段均分 70%');
  assert.equal(overview([project({ uiDone: 2, specDone: 2, logic: [{ stages: stages(['done', 'done', 'done', 'skipped']) }] })]).percentage, 100, '有明确用户指令的 skipped 按已处理计入步骤三');
  assert.equal(overview([project({ uiDone: 1, specDone: 2, logic: [{ stages: stages(['done', 'done', 'done', 'skipped']) }] })]).percentage, 10, '步骤一未完成时，下游现有产物不计入当前流水线进度');
  assert.equal(overview([project({ uiDone: 2, specDone: 1, logic: [{ stages: stages(['done', 'done', 'done', 'skipped']) }] })]).percentage, 25, '步骤二未完成时，步骤三现有产物不计入当前流水线进度');
});

test('scenario parser does not invent a complete scenario', () => {
  assert.equal(parseScenarios('## 场景一\n### 场景概述\n只有概述')[0].complete, false);
});

test('consumption never infers duration from TOTAL Start and End', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, '.hometrans', 'S1', 'pipeline-manifest.md'), [
      '| Stage | Start | End | Duration | Status |',
      '|---|---|---|---|---|',
      '| TOTAL | `2026-08-01T10:00:00Z` | `2026-08-01T11:00:00Z` | 未单独记录 | completed |',
    ].join('\n'));
    const project = projectModel({ name: 'demo', path: root }, {});
    assert.equal(project.consumption.duration.available, false);
    assert.match(project.consumption.duration.reason, /不能用 Start\/End 差值代替/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('platform trace is shown only when its artifact exists', () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, '.hometrans', 'platform-context-trace.json'), JSON.stringify({ query_count: 3, elapsed_ms: 4200 }));
    const project = projectModel({ name: 'demo', path: root }, {});
    assert.equal(project.consumption.platform.queries, 3);
    assert.equal(project.consumption.platform.elapsedMs, 4200);
    assert.match(renderHtml([project]), /3 次，累计 4\.2 秒/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
