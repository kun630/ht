import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findUiProgress, projectModel, renderHtml, uiPipelineModel } from './dashboard.mjs';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-ui-pipeline-'));
  const source = path.join(root, 'android');
  const info = path.join(source, 'ui_info');
  const pagesFile = path.join(root, 'inputs', 'pages.json');
  const designDir = path.join(root, '.hometrans_output', 'page_design');
  const ids = ['page_0001_MainActivity', 'page_0002_SettingsActivity'];
  for (const id of ids) {
    fs.mkdirSync(path.join(info, id), { recursive: true });
    fs.writeFileSync(path.join(info, id, 'screenshot.png'), 'fixture');
  }
  writeJson(path.join(info, 'index.json'), ids.map((page_id) => ({ page_id })));
  writeJson(pagesFile, { pages: ids.map((id, index) => ({ page_dir: path.join(info, id), ui_sequence: index ? '首页 → 设置' : '根页面' })) });
  return { root, source, info, pagesFile, designDir, ids };
}

function stage(status, evidence = []) {
  return { status, evidence, started_at: '2026-08-17T10:00:00', ended_at: status === 'in_progress' ? '' : '2026-08-17T10:01:00' };
}

test('dev-design UI adapter reads authoritative A/B/B1/B2/C state per page', () => {
  const value = fixture();
  try {
    const stateFile = path.join(value.root, '.hometrans_output', 'ui_pipeline_state.json');
    writeJson(stateFile, {
      schema_version: 1,
      operation: 'ui_design_pipeline',
      status: 'in_progress',
      updated_at: '2026-08-17T10:02:00',
      pages: [
        {
          index: 1, page_id: value.ids[0], page_dir: path.join(value.info, value.ids[0]), status: 'done', current_stage: 'complete',
          design_file: path.join(value.designDir, 'UI_DESIGN_1.md'), aligned_files: ['entry/src/main/ets/pages/MainPage.ets'], commit: 'abc123',
          stages: { A: stage('done'), B: stage('done'), B1: stage('done'), B2: stage('done'), C: stage('done', ['abc123']) },
        },
        {
          index: 2, page_id: value.ids[1], page_dir: path.join(value.info, value.ids[1]), status: 'in_progress', current_stage: 'B1',
          design_file: path.join(value.designDir, 'UI_DESIGN_2.md'), aligned_files: ['entry/src/main/ets/pages/SettingsPage.ets'],
          stages: { A: stage('done'), B: stage('done'), B1: stage('in_progress'), B2: stage('not_started'), C: stage('not_started') },
        },
      ],
    });
    const config = { pages_json: value.pagesFile, page_design_dir: value.designDir, ui_pipeline_state: stateFile };
    const model = uiPipelineModel(value.root, { android_project_dir: value.source }, config);
    assert.equal(model.authoritative, true);
    assert.equal(model.done, 1);
    assert.equal(model.total, 2);
    assert.equal(model.pages[1].stages[2].id, 'B1');
    assert.equal(model.pages[1].stages[2].status, 'in_progress');

    const project = projectModel({ name: 'fixture', path: value.root, android_project_dir: value.source }, {}, null, config);
    assert.equal(project.ui.tasks[0].status, 'done');
    assert.equal(project.ui.tasks[1].pipelineStages[2].status, 'in_progress');
    const html = renderHtml([project]);
    assert.match(html, /dev-design 页面流水线/);
    assert.match(html, /UI Design/);
    assert.match(html, /合规检查/);
    assert.match(html, /权威状态/);
  } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
});

test('without ui_pipeline_state only design and legacy page output are inferred', () => {
  const value = fixture();
  try {
    fs.mkdirSync(value.designDir, { recursive: true });
    fs.writeFileSync(path.join(value.designDir, 'UI_DESIGN_1.md'), '# UI design\n');
    fs.writeFileSync(path.join(value.designDir, 'design_map.md'), `| # | UI Page (capture dir) | Activity | Design File | UI Sequence | Start | End |\n|---|---|---|---|---|---|---|\n| 1 | ${path.join(value.info, value.ids[0])} | MainActivity | UI_DESIGN_1.md | 根页面 | start | 进行中 |\n`);
    writeJson(path.join(value.info, 'batch_progress.json'), { pages: { [value.ids[0]]: { status: 'done', output: 'entry/src/main/ets/pages/MainPage.ets' } } });
    const config = { pages_json: value.pagesFile, page_design_dir: value.designDir };
    const ui = findUiProgress(value.root, { android_project_dir: value.source, ui_info_root: value.info }, config);
    assert.equal(ui.pipeline.authoritative, false);
    assert.equal(ui.tasks[0].status, 'in_progress');
    assert.equal(ui.tasks[0].pipelineStages[0].status, 'done');
    assert.equal(ui.tasks[0].pipelineStages[0].inferred, true);
    assert.equal(ui.tasks[0].pipelineStages[1].status, 'done');
    assert.equal(ui.tasks[0].pipelineStages[2].status, 'not_started');
    assert.equal(ui.tasks[0].pipelineStages[4].status, 'not_started');
  } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
});
