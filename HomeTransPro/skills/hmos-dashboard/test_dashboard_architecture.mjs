import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { architectureModel, loadEntries, renderArchitecture, renderHtml } from './dashboard.mjs';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function architectureFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-architecture-'));
  const output = path.join(root, 'output');
  const artifacts = path.join(root, 'artifacts');
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(path.join(artifacts, 'codewiki', 'docs'), { recursive: true });
  const formalDocuments = {
    project_design: path.join(output, 'PROJECT_DESIGN.md'),
    database_design: path.join(output, 'database_design.md'),
    preferences_design: path.join(output, 'preferences_design.md'),
  };
  writeJson(path.join(artifacts, 'scope.json'), {
    output_dir: output,
    artifacts_dir: artifacts,
    formal_documents: formalDocuments,
    selected_modules: [':app'],
    conversion_mode: 'logical',
    packaging_mode: 'layered',
    codewiki_required: true,
  });
  writeJson(path.join(artifacts, 'android_inspection.json'), {
    summary: { entry_points: 3, system_integrations: 2, databases: 1, preference_stores: 1 },
  });
  writeJson(path.join(artifacts, 'codewiki', 'status.json'), {
    status: 'generated', docs_root: path.join(artifacts, 'codewiki', 'docs'),
  });
  fs.writeFileSync(path.join(artifacts, 'codewiki', 'docs', 'architecture.md'), '# Android architecture\n');
  for (const file of Object.values(formalDocuments)) fs.writeFileSync(file, `# ${path.basename(file)}\n`);
  for (const name of ['codewiki_validation_report.json', 'architecture_validation_report.json', 'data_validation_report.json']) {
    writeJson(path.join(artifacts, name), { validation_status: 'complete', blocking_errors: [], warnings: [] });
  }
  writeJson(path.join(artifacts, 'structure_generation_report.json'), {
    operation: 'structure_generation', status: 'complete', validation_status: 'complete',
    document: formalDocuments.project_design, target_root: output,
    planned_directories: 3, verified_directories: 3, blocking_errors: [], warnings: [],
  });
  return { root, output, artifacts };
}

function findBoard(model, id) {
  return model.stages.find((stage) => stage.id === id);
}

test('architecture adapter maps four product boards from persisted reports', () => {
  const fixture = architectureFixture();
  try {
    const model = architectureModel({
      architectureOutputDir: fixture.output,
      architectureArtifactsDir: fixture.artifacts,
    });
    assert.equal(model.configured, true);
    assert.equal(model.overallStatus, 'done');
    assert.equal(model.completed, 4);
    assert.equal(model.total, 4);
    assert.equal(findBoard(model, 'project_design').status, 'done');
    assert.equal(findBoard(model, 'database_design').status, 'done');
    assert.equal(findBoard(model, 'preferences_design').status, 'done');
    assert.equal(findBoard(model, 'analysis_artifacts').status, 'done');
    assert.ok(findBoard(model, 'project_design').evidence.some((file) => file.endsWith('PROJECT_DESIGN.md')));
    assert.ok(findBoard(model, 'database_design').evidence.some((file) => file.endsWith('database_design.md')));
    assert.ok(findBoard(model, 'preferences_design').evidence.some((file) => file.endsWith('preferences_design.md')));
    assert.ok(findBoard(model, 'analysis_artifacts').evidence.some((file) => file.endsWith('scope.json')));
    assert.ok(findBoard(model, 'analysis_artifacts').evidence.some((file) => file.endsWith('structure_generation_report.json')));
    const html = renderArchitecture(model);
    assert.match(html, /PROJECT_DESIGN\.md/);
    assert.match(html, /database_design\.md/);
    assert.match(html, /preferences_design\.md/);
    assert.match(html, /android_inspection\.json/);
    const dashboardHtml = renderHtml([], [], model);
    assert.match(dashboardHtml, /data-tab="architecture"/);
    assert.ok(dashboardHtml.indexOf('data-tab="architecture"') < dashboardHtml.indexOf('data-tab="ui"'));
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('architecture adapter does not infer analysis completion when structure report is absent', () => {
  const fixture = architectureFixture();
  try {
    fs.rmSync(path.join(fixture.artifacts, 'structure_generation_report.json'));
    const model = architectureModel({
      architectureOutputDir: fixture.output,
      architectureArtifactsDir: fixture.artifacts,
    });
    assert.equal(model.total, 4);
    assert.equal(model.completed, 3);
    assert.equal(model.overallStatus, 'in_progress');
    assert.equal(findBoard(model, 'project_design').status, 'done');
    assert.equal(findBoard(model, 'database_design').status, 'done');
    assert.equal(findBoard(model, 'preferences_design').status, 'done');
    assert.equal(findBoard(model, 'analysis_artifacts').status, 'in_progress');
    assert.ok(!findBoard(model, 'analysis_artifacts').evidence.some((file) => file.endsWith('structure_generation_report.json')));
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('blocking architecture validation marks project_design and analysis_artifacts blocked', () => {
  const fixture = architectureFixture();
  try {
    writeJson(path.join(fixture.artifacts, 'architecture_validation_report.json'), {
      validation_status: 'incomplete', blocking_errors: [{ code: 'tree_invalid' }], warnings: [],
    });
    const model = architectureModel({
      architectureOutputDir: fixture.output,
      architectureArtifactsDir: fixture.artifacts,
    });
    assert.equal(findBoard(model, 'project_design').status, 'blocked');
    assert.equal(model.overallStatus, 'blocked');
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('validated local semantic fallback completes analysis_artifacts without pretending to be CodeWiki', () => {
  const fixture = architectureFixture();
  try {
    const scopeFile = path.join(fixture.artifacts, 'scope.json');
    const scope = JSON.parse(fs.readFileSync(scopeFile, 'utf8'));
    scope.codewiki_required = false;
    writeJson(scopeFile, scope);
    writeJson(path.join(fixture.artifacts, 'codewiki', 'status.json'), {
      status: 'unavailable', required: false,
      effective_android_repo: path.join(fixture.root, 'android'),
      docs_root: path.join(fixture.artifacts, 'codewiki', 'docs'),
      reason: 'CodeWiki is unavailable in this fixture.',
    });
    fs.rmSync(path.join(fixture.artifacts, 'codewiki', 'docs', 'architecture.md'));
    const fallbackDocs = path.join(fixture.artifacts, 'source_architecture', 'docs');
    writeJson(path.join(fixture.artifacts, 'source_architecture', 'status.json'), {
      status: 'generated', provider: 'homegraph',
      effective_android_repo: path.join(fixture.root, 'android'), docs_root: fallbackDocs,
    });
    fs.mkdirSync(fallbackDocs, { recursive: true });
    fs.writeFileSync(path.join(fallbackDocs, 'architecture.md'), '# Local source architecture\n');
    writeJson(path.join(fixture.artifacts, 'codewiki_validation_report.json'), {
      validation_status: 'complete', semantic_source: 'local_fallback',
      blocking_errors: [], warnings: [],
    });
    const model = architectureModel({
      architectureOutputDir: fixture.output,
      architectureArtifactsDir: fixture.artifacts,
    });
    assert.equal(findBoard(model, 'analysis_artifacts').status, 'done');
    assert.ok(findBoard(model, 'analysis_artifacts').evidence.some((file) => file.includes('source_architecture')));
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('unconfigured architecture tab remains explanatory and does not infer project paths', () => {
  const model = architectureModel({});
  assert.equal(model.configured, false);
  assert.equal(model.overallStatus, 'not_started');
  assert.match(renderArchitecture(model), /architecture_output_dir|architecture_artifacts_dir/);
});

test('relative architecture directories resolve from dashboard config before scanning', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hmos-dashboard-architecture-config-'));
  try {
    const configFile = path.join(root, 'dashboard.config.json');
    writeJson(configFile, { projects: [{ path: '.' }], architecture_output_dir: 'generated/architecture', architecture_artifacts_dir: 'generated/artifacts' });
    const config = loadEntries({ projects: [], requirements: [], usageSources: [], config: configFile });
    assert.equal(config.architectureOutputDir, path.join(root, 'generated', 'architecture'));
    assert.equal(config.architectureArtifactsDir, path.join(root, 'generated', 'artifacts'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
