import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DeviceCaptureManager, captureHdcState, localAndroidScreenshots } from './device_capture.mjs';

function sourceFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-capture-policy-'));
  const source = path.join(root, 'android');
  const target = path.join(root, 'hmos');
  const uiInfo = path.join(source, 'ui_info');
  fs.mkdirSync(uiInfo, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  const rows = ['page_0001_MainActivity', 'page_0002_MainActivity'];
  fs.writeFileSync(path.join(uiInfo, 'index.json'), JSON.stringify(rows.map((page_id) => ({ page_id }))));
  for (const page of rows) {
    const dir = path.join(uiInfo, page);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ page_id: page }));
    fs.writeFileSync(path.join(dir, 'view.xml'), '<hierarchy/>');
    fs.writeFileSync(path.join(dir, 'screenshot.png'), 'existing-source-screenshot');
  }
  return { root, entry: { name: 'demo', path: target, android_project_dir: source, ui_info_root: uiInfo } };
}

test('complete local Android UI screenshots bypass ADB completely', async () => {
  const fixture = sourceFixture();
  const calls = [];
  try {
    assert.deepEqual(localAndroidScreenshots(fixture.entry), {
      complete: true,
      found: 2,
      planned: 2,
      root: fixture.entry.ui_info_root,
      missing: [],
    });
    const manager = new DeviceCaptureManager([fixture.entry], {
      env: { HOMETRANS_ADB: 'adb-test', HOMETRANS_HDC: 'hdc-test', PATH: '' },
      runner: async (command, args) => {
        calls.push([command, ...args]);
        if (args[0] === 'list' && args[1] === 'targets') return { code: 0, stdout: '[Empty]' };
        throw new Error(`ADB must not run when local screenshots are complete: ${command}`);
      },
    });
    const state = await manager.refresh({ force: true });
    assert.equal(state.android.status, 'ready');
    assert.equal(state.android.source, 'local-ui-info');
    assert.equal(state.android.captured, 2);
    assert.match(state.android.detail, /未连接 ADB、未重新截图/);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(1), ['list', 'targets']);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('dashboard start performs only one device-detection round', async () => {
  let adbChecks = 0;
  let hdcChecks = 0;
  const manager = new DeviceCaptureManager([], {
    env: { HOMETRANS_ADB: 'adb-test', HOMETRANS_HDC: 'hdc-test', PATH: '' },
    pollMs: 1,
    runner: async (_command, args) => {
      if (args[0] === 'devices') adbChecks += 1;
      if (args[0] === 'list' && args[1] === 'targets') hdcChecks += 1;
      return { code: 0, stdout: args[0] === 'devices' ? 'List of devices attached\n' : '[Empty]' };
    },
  });
  manager.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  manager.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  manager.stop();
  assert.equal(adbChecks, 1);
  assert.equal(hdcChecks, 1);
});

test('one startup batch retries a transient HDC page-state failure without polling later', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-hdc-retry-'));
  const output = path.join(root, 'pending');
  let calls = 0;
  try {
    const captured = await captureHdcState(root, output, root, {
      device: 'device-1',
      env: {},
      timeoutMs: 1_000,
      runner: async (_command, args) => {
        calls += 1;
        assert.deepEqual(args.slice(1, 5), ['--device', 'hdc', '--serial', 'device-1']);
        if (calls === 1) return { code: 1, stdout: '', stderr: 'transient' };
        fs.mkdirSync(output, { recursive: true });
        fs.writeFileSync(path.join(output, 'meta.json'), '{}');
        return { code: 0, stdout: '', stderr: '' };
      },
    }, 0, 3);
    assert.equal(captured.ok, true);
    assert.equal(captured.attempts, 2);
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
