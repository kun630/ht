#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (!value.startsWith('--')) out._.push(value);
    else out[value.slice(2)] = argv[++i];
  }
  return out;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const pending = `${file}.pending-${process.pid}`;
  fs.writeFileSync(pending, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(pending, file);
}

function stage(status = 'not_started', evidence = []) {
  return { status, evidence, started_at: '', ended_at: '' };
}

function initialize(options) {
  const pages = readJson(path.resolve(options.pages)).pages || [];
  const designDir = path.resolve(options['design-dir']);
  const state = {
    schema_version: 1,
    operation: 'ui_design_pipeline',
    status: 'in_progress',
    updated_at: new Date().toISOString(),
    pages: pages.map((page, offset) => ({
      index: offset + 1,
      page_id: path.basename(page.page_dir),
      page_dir: path.resolve(page.page_dir),
      status: 'not_started',
      current_stage: 'A',
      design_file: path.join(designDir, `UI_DESIGN_${offset + 1}.md`),
      aligned_files: [],
      stages: { A: stage(), B: stage(), B1: stage(), B2: stage(), C: stage() },
    })),
  };
  writeAtomic(path.resolve(options.state), state);
}

function update(options) {
  const file = path.resolve(options.state);
  const state = readJson(file);
  const page = state.pages.find((item) => item.index === Number(options.index));
  if (!page) throw new Error(`Unknown page index: ${options.index}`);
  const now = new Date().toISOString();
  const status = options.status;
  const stageId = options.stage;
  const evidence = options.evidence ? options.evidence.split('|').filter(Boolean) : [];
  if (stageId) {
    const current = page.stages[stageId] || stage();
    page.stages[stageId] = {
      ...current,
      status,
      evidence: evidence.length ? evidence : current.evidence,
      started_at: status === 'in_progress' ? (current.started_at || now) : current.started_at,
      ended_at: ['done', 'skipped', 'blocked'].includes(status) ? now : '',
    };
    page.current_stage = stageId;
  }
  if (options.files) page.aligned_files = options.files.split('|').filter(Boolean);
  page.status = options['page-status'] || (
    Object.values(page.stages).every((item) => ['done', 'skipped'].includes(item.status))
      ? 'done'
      : status === 'blocked' ? 'blocked' : 'in_progress'
  );
  if (page.status === 'done') page.current_stage = 'complete';
  state.status = state.pages.every((item) => item.status === 'done') ? 'done'
    : state.pages.some((item) => item.status === 'blocked') ? 'blocked' : 'in_progress';
  state.updated_at = now;
  writeAtomic(file, state);
}

const options = args(process.argv.slice(2));
const command = options._[0];
if (command === 'init') initialize(options);
else if (command === 'set') update(options);
else throw new Error('Usage: ui_pipeline_state_cli.mjs init|set --state <file> ...');
