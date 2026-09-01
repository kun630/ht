#!/usr/bin/env node

/**
 * Independent screenshot regression lab for hmos-dashboard.
 *
 * It never reads WeatherApp.  The offline part exercises foreground modal
 * scoping and long-page classification with synthetic runtime trees.  When a
 * HarmonyOS device is connected, the live part launches the built-in
 * Calculator, captures it through page_capture.ts, and verifies that its
 * scrollable expression TextInput is not mistaken for a long page.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { captureFrameOffsets, captureFrames } from './dashboard.mjs';
import { detectHdc, enrichCaptureMeta } from './device_capture.mjs';
import { findScrollableContainers } from '../hmos-incremental-ui-align/scripts/page_capture.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAPTURE_SCRIPT = path.resolve(HERE, '..', 'hmos-incremental-ui-align', 'scripts', 'page_capture.ts');

function safeStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, 'utf8');
}

function check(name, ok, detail) {
  return { name, status: ok ? 'PASS' : 'FAIL', detail };
}

function offlineLab(root) {
  const modalDir = path.join(root, 'offline-modal');
  fs.mkdirSync(modalDir, { recursive: true });
  write(path.join(modalDir, 'meta.json'), JSON.stringify({ page_name: 'CaptureLabDialog' }));
  write(path.join(modalDir, 'view.xml'), `<?xml version="1.0"?>
<node class="Stack" bounds="[0,0][1080,2400]">
  <node class="Column" bounds="[0,0][1080,2400]">
    <node class="Button" text="Background Settings" clickable="true" bounds="[40,180][1040,340]" />
    <node class="Button" text="Background Language" clickable="true" bounds="[40,360][1040,520]" />
  </node>
  <node class="Stack" bounds="[0,0][1080,2400]">
    <node class="Column" bounds="[90,720][990,1580]">
      <node class="Text" text="Capture Lab Dialog" bounds="[130,760][950,850]" />
      <node class="Row" clickable="true" bounds="[130,900][950,1080]">
        <node class="Text" text="Option Alpha" bounds="[220,920][900,1060]" />
        <node class="Radio" checkable="true" clickable="true" bounds="[140,930][220,1050]" />
      </node>
      <node class="Row" clickable="true" bounds="[130,1080][950,1260]">
        <node class="Text" text="Option Beta" bounds="[220,1100][900,1240]" />
        <node class="Radio" checkable="true" clickable="true" bounds="[140,1110][220,1230]" />
      </node>
      <node class="Text" text="Cancel" clickable="true" bounds="[720,1320][950,1480]" />
    </node>
  </node>
</node>`);
  const modal = enrichCaptureMeta(modalDir, {
    expectedVisible: ['Capture Lab Dialog', 'Option Alpha', 'Option Beta', 'Cancel'],
  });
  const modalLabels = (modal.clickable_elements || []).map((row) => row.text);

  const nonPageXml = `<node class="Root" bounds="[0,0][1080,2400]">
    <node class="TextInput" resource-id="expression" scrollable="true" bounds="[20,200][1060,1000]" />
  </node>`;
  const longPageXml = `<node class="Root" bounds="[0,0][1080,2400]">
    <node class="Scroll" resource-id="content" scrollable="true" bounds="[0,200][1080,2200]" />
  </node>`;
  const inputContainers = findScrollableContainers(nonPageXml);
  const pageContainers = findScrollableContainers(longPageXml);

  return [
    check('前景弹窗排除背景交互', JSON.stringify(modalLabels) === JSON.stringify(['Option Alpha', 'Option Beta', 'Cancel']), modalLabels),
    check('Row + Radio 合并为一个交互', (modal.clickable_elements || []).length === 3, `${(modal.clickable_elements || []).length} 个交互点`),
    check('TextInput 不触发长页采集', inputContainers.length === 0, `${inputContainers.length} 个长页容器`),
    check('真实纵向 Scroll 触发长页采集', pageContainers.length === 1, `${pageContainers.length} 个长页容器`),
  ];
}

function run(executable, args, options = {}) {
  return spawnSync(executable, args, {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout || 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function wait(milliseconds) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

function captureLivePage(root, hdc, page) {
  const serial = hdc.targets[0];
  const out = path.join(root, page.output);
  fs.mkdirSync(out, { recursive: true });
  const target = serial ? ['-t', serial] : [];
  const start = run(hdc.executable, [...target, 'shell', 'aa', 'start', '-a', page.ability, '-b', page.bundle]);
  if (start.status !== 0 || !/start ability successfully/i.test(`${start.stdout}\n${start.stderr}`)) {
    return { error: `${start.stdout || ''}${start.stderr || ''}`.trim() || `exit ${start.status}`, out };
  }
  wait(1_500);
  const env = { ...process.env, HOMETRANS_HDC: hdc.executable };
  const capture = run(process.execPath, [CAPTURE_SCRIPT, '--device', 'hdc', '--serial', serial, '-o', out, '--max-scrolls', String(page.maxScrolls)], {
    cwd: HERE,
    env,
    timeout: 120_000,
  });
  if (capture.status !== 0) return { error: `${capture.stdout || ''}\n${capture.stderr || ''}`.trim(), out };
  const meta = enrichCaptureMeta(out);
  const frames = captureFrames(out, true);
  return { out, meta, frames, offsets: captureFrameOffsets(out, frames) };
}

function liveCalculatorLab(root, hdc) {
  const capture = captureLivePage(root, hdc, {
    output: 'live-hmos-calculator',
    bundle: 'com.huawei.hmos.calculator',
    ability: 'CalculatorAbility',
    maxScrolls: 3,
  });
  if (capture.error) return [check('真机系统计算器截图', false, capture.error)];
  return [
    check('真机系统计算器截图', fs.existsSync(path.join(capture.out, 'screenshot.jpeg')), path.join(capture.out, 'screenshot.jpeg')),
    check('真机交互树识别', (capture.meta.clickable_elements || []).length > 0, `${(capture.meta.clickable_elements || []).length} 个交互点`),
    check('输入框页面不生成假长图', capture.frames.length === 1, capture.frames.map((file) => path.basename(file))),
  ];
}

function liveSettingsLongPageLab(root, hdc) {
  const capture = captureLivePage(root, hdc, {
    output: 'live-hmos-settings-long-page',
    bundle: 'com.huawei.hmos.settings',
    ability: 'com.huawei.hmos.settings.MainAbility',
    maxScrolls: 3,
  });
  if (capture.error) return [check('真机系统设置长页截图', false, capture.error)];
  const positiveOffsets = capture.offsets.slice(1).filter((value) => value > 0);
  return [
    check('真机系统设置识别纵向长页', capture.frames.length > 1, capture.frames.map((file) => path.basename(file))),
    check('长页每段存在可验证滚动位移', positiveOffsets.length === capture.frames.length - 1, capture.offsets),
  ];
}

async function main() {
  const rootArg = process.argv.find((value) => value.startsWith('--out='))?.slice('--out='.length);
  const root = path.resolve(rootArg || path.join(process.cwd(), '.tmp-dashboard-capture-lab', `run-${safeStamp()}`));
  fs.mkdirSync(root, { recursive: true });
  const results = offlineLab(root);
  const hdc = await detectHdc();
  if (hdc.connected) {
    results.push(...liveCalculatorLab(root, hdc));
    results.push(...liveSettingsLongPageLab(root, hdc));
  }
  else results.push({ name: '真机实验', status: 'SKIP', detail: hdc.detail });
  const report = {
    generated_at: new Date().toISOString(),
    weatherapp_used: false,
    output: root,
    summary: {
      pass: results.filter((row) => row.status === 'PASS').length,
      fail: results.filter((row) => row.status === 'FAIL').length,
      skip: results.filter((row) => row.status === 'SKIP').length,
    },
    results,
  };
  write(path.join(root, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (report.summary.fail) process.exitCode = 1;
}

await main();
