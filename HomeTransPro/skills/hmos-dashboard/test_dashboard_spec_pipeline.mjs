import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findSpecs, projectModel, renderHtml, specPipelineModel } from './dashboard.mjs';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-spec-pipeline-'));
  const source = path.join(root, 'android');
  const specsDir = path.join(root, 'specs');
  const designDir = path.join(root, '.hometrans_output', 'spec_design');
  fs.mkdirSync(specsDir, { recursive: true });
  const specFile = path.join(specsDir, 'spec_0001_MainActivity.md');
  fs.writeFileSync(specFile, '# 天气详情 SPEC\n\n## 场景一\n\n### 场景概述\n展示天气。\n\n### 场景逻辑步骤\n- 1. 加载天气\n');
  const specsJson = path.join(root, 'inputs', 'specs.json');
  writeJson(specsJson, { specs: [{ path: specFile, ui_sequence: '根页面' }] });
  return { root, source, specsDir, designDir, specFile, specsJson };
}

function stage(status, evidence = []) {
  return { status, evidence, started_at: '2026-08-17T10:00:00', ended_at: status === 'in_progress' ? '' : '2026-08-17T10:01:00', note: '' };
}

test('spec pipeline adapter reads authoritative A/B/B2/C state per spec', () => {
  const value = fixture();
  try {
    const stateFile = path.join(value.root, '.hometrans', 'spec_pipeline_state.json');
    writeJson(stateFile, {
      schema: 'spec_pipeline_state/v1',
      updated_at: '2026-08-17T10:02:00',
      status: 'in_progress',
      config: { specs_json: value.specsJson, design_dir: value.designDir },
      specs: [
        {
          index: 1, spec_file: value.specFile, spec_stem: 'spec_0001_MainActivity',
          ui_sequence: '根页面', status: 'done', stage: 'C', design_file: path.join(value.designDir, 'SPEC_DESIGN_1.md'),
          manifest: '.hometrans/spec_1/pipeline-manifest.md', modules_updated: ['Main/module_design.md'],
          commit: 'abc123', issue_file: false,
          start_ts: '2026-08-17T10:00:00', end_ts: '2026-08-17T10:05:00', note: '',
          stages: { A: stage('done'), B: stage('done'), B2: stage('done'), C: stage('done', ['abc123']) },
        },
        {
          index: 2, spec_file: 'D:/missing.md', spec_stem: 'spec_0002_SettingsActivity',
          ui_sequence: '根页面 → 设置', status: 'in_progress', stage: 'B', design_file: '',
          manifest: '', modules_updated: [], commit: '', issue_file: false,
          start_ts: '2026-08-17T10:06:00', end_ts: null, note: '',
          stages: { A: stage('done'), B: stage('in_progress'), B2: stage('not_started'), C: stage('not_started') },
        },
      ],
    });
    const config = { specs_json: value.specsJson, spec_design_dir: value.designDir, spec_pipeline_state: stateFile };
    const model = specPipelineModel(value.root, {}, config);
    assert.equal(model.authoritative, true);
    assert.equal(model.total, 2);
    assert.equal(model.done, 1);
    assert.equal(model.specs[0].status, 'done');
    assert.equal(model.specs[0].stages[0].id, 'A');
    assert.equal(model.specs[0].stages[0].status, 'done');
    assert.equal(model.specs[1].status, 'in_progress');
    assert.equal(model.specs[1].stages[1].id, 'B');
    assert.equal(model.specs[1].stages[1].status, 'in_progress');
    assert.equal(model.specs[1].stages[2].status, 'not_started');

    const project = projectModel({ name: 'fixture', path: value.root }, {}, null, config);
    assert.equal(project.spec.specs[0].status, 'done');
    assert.equal(project.spec.specs[0].pipelineStages[3].status, 'done');
    assert.equal(project.spec.specs[1].pipelineStages[1].status, 'in_progress');
    const html = renderHtml([project]);
    assert.match(html, /dev-design Spec 流水线/);
    assert.match(html, /Spec 设计/);
    assert.match(html, /逻辑转换/);
    assert.match(html, /权威状态/);
  } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
});

test('without spec_pipeline_state only specs.json and design map are inferred', () => {
  const value = fixture();
  try {
    fs.mkdirSync(value.designDir, { recursive: true });
    fs.writeFileSync(path.join(value.designDir, 'SPEC_DESIGN_1.md'), '# Spec design\n');
    fs.writeFileSync(path.join(value.designDir, 'design_map.md'),
      `# Design Map — Spec ↔ Design File\n\n| N | Spec (path) | Spec Name | Design File | UI Sequence | Start | End |\n|---|---|---|---|---|---|---|\n| 1 | ${value.specFile} | spec_0001_MainActivity | SPEC_DESIGN_1.md | 根页面 | start | 进行中 |\n`);
    const config = { specs_json: value.specsJson, spec_design_dir: value.designDir };
    const legacy = findSpecs(value.root);
    const model = specPipelineModel(value.root, {}, config, legacy);
    assert.equal(model.authoritative, false);
    assert.equal(model.specs[0].status, 'in_progress');
    assert.equal(model.specs[0].stages[0].status, 'done');
    assert.equal(model.specs[0].stages[0].inferred, true);
    assert.equal(model.specs[0].stages[1].status, 'not_started');
    assert.equal(model.specs[0].stages[3].status, 'not_started');
  } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
});

test('spec pipeline adapter falls back to legacy findSpecs when unconfigured', () => {
  const value = fixture();
  try {
    const project = projectModel({ name: 'fixture', path: value.root }, {}, null, {});
    assert.ok(project.spec.specs.length >= 1);
    assert.equal(project.spec.specs[0].title, '天气详情');
  } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
});

test('specs.json paths resolve relative to the manifest and completed scenarios count as generated Specs', () => {
  const value = fixture();
  try {
    const nestedDir = path.join(value.root, 'inputs', 'nested');
    const nestedSpec = path.join(nestedDir, 'relative-SPEC.md');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(nestedSpec, '# 相对路径 SPEC\n\n## 场景一\n\n### 场景概述\n展示天气。\n\n### 场景逻辑步骤\n- 1. 加载天气\n');
    writeJson(value.specsJson, { specs: [{ path: './nested/relative-SPEC.md', ui_sequence: '根页面' }] });

    const model = specPipelineModel(value.root, {}, { specs_json: value.specsJson });

    assert.equal(model.total, 1);
    assert.equal(model.done, 1);
    assert.equal(model.specs[0].file, nestedSpec);
    assert.equal(model.specs[0].scenarios.length, 1);
    assert.equal(model.specs[0].complete, true);
    assert.equal(model.specs[0].pipelineStages[0].status, 'not_started');
  } finally { fs.rmSync(value.root, { recursive: true, force: true }); }
});
