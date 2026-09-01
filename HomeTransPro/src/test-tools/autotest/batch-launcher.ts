/**
 * Batch launcher — the detached background process that runs the Node.js
 * `@autotest/agent` engine programmatically via `new AutoTestAgent({...})`.
 *
 * Spawned detached by `self-test-runner.ts` `cmdRun` (which writes `batch.pid` +
 * emits `{status:'RUNNING', pid}` then exits). This process:
 *
 *   1. constructs `new AutoTestAgent({ apiKey, modelName, baseUrl, provider,
 *      deviceSn, ip, port, agentMode })` from the `AUTOTEST_*` env vars that
 *      `cmdRun` derived from `~/.hometrans/config.json` — so the user's API_KEY
 *      / model / device flow in through the constructor, no config.yaml needed;
 *   2. reads the testcases (JSON array or JSONL — same input as the former
 *      Python `AutoTest.batch`);
 *   3. runs each case via `agent.runTask(test_steps, { reportDir, taskName })`;
 *   4. writes `task_results.jsonl` + `summary.json` in the SAME schema the
 *      Python `AutoTest.batch` produced, so the HomeTrans `status` /
 *      `report-tool` contract keeps working unchanged.
 *
 * STDOUT/STDERR are captured to `batch_stdout.log` by the spawner; this process
 * exits 0 on completion regardless of per-case pass/fail (a non-zero exit would
 * be interpreted as a launch failure by `spawnBatch`).
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AutoTestAgent,
  AutoTestAgentConfig,
  RunTaskOptions,
  TaskResult,
} from '@autotest/agent';

const require = createRequire(import.meta.url);
const { AutoTestAgent: AutoTestAgentCtor } = require('@autotest/agent') as {
  AutoTestAgent: new (config: AutoTestAgentConfig) => AutoTestAgent;
};

const UTF_8 = 'utf-8';
const CASE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_PROMPT_VERSION = 'v2.0';

interface CaseRow {
  uuid: string;
  spec: string;
  case_name: string;
  test_steps: string;
  execute_mode?: string;
  [k: string]: unknown;
}

interface ResultRow {
  exec_index: number;
  uuid: string;
  spec: string;
  case_name: string;
  category: string;
  test_steps: string;
  report_dir: string;
  start_time: string;
  end_time: string;
  duration_seconds: number;
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  return_code: number;
  reason: string;
}

interface LauncherArgs {
  taskDir: string;
  testcases: string;
  category: string;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_');
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function readTestCases(filePath: string): CaseRow[] {
  let content = fs.readFileSync(filePath, UTF_8);
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) return parsed as CaseRow[];
    throw new Error('not an array');
  } catch {
    // Fall back to JSONL.
    const cases: CaseRow[] = [];
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        cases.push(JSON.parse(trimmed) as CaseRow);
      } catch {
        // skip invalid lines
      }
    }
    return cases;
  }
}

// --- Storage management ---
const STORAGE_THRESHOLD_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_SCREENSHOTS_TO_KEEP = 10;

function getDirSize(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let size = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      size += getDirSize(full);
    } else {
      size += fs.statSync(full).size;
    }
  }
  return size;
}

function archiveAndTrimReport(reportDir: string): void {
  const size = getDirSize(reportDir);
  if (size <= STORAGE_THRESHOLD_BYTES) return;

  // Screenshot dirs: find all directories whose name starts with "screenshots" or ends with "_screenshots"
  let screenshotsDirs: string[] = [];
  try {
    for (const entry of fs.readdirSync(reportDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (/^(screenshots|_screenshots|screenshot|screenshot_\d+)$/.test(entry.name)) {
        screenshotsDirs.push(path.join(reportDir, entry.name));
      }
    }
  } catch {
    // ignore
  }

  for (const dir of screenshotsDirs) {
    try {
      const files = fs.readdirSync(dir)
        .filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .map(f => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtime.getTime() }))
        .sort((a, b) => b.mtime - a.mtime); // newest first

      const toDelete = files.slice(MAX_SCREENSHOTS_TO_KEEP);
      for (const { name } of toDelete) {
        fs.unlinkSync(path.join(dir, name));
      }
      const remaining = files.length - toDelete.length;
      if (remaining > 0) {
        console.log(`[trim] ${reportDir}: kept ${remaining}/${files.length} screenshots (${toDelete.length} deleted) to reduce storage`);
      }
    } catch {
      // ignore failures
    }
  }
}

function parseArgs(argv: string[]): LauncherArgs {
  const opts: LauncherArgs = { taskDir: '', testcases: '', category: 'self_test' };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--task-dir':
        opts.taskDir = argv[++i] ?? '';
        break;
      case '--testcases':
        opts.testcases = argv[++i] ?? '';
        break;
      case '--category':
        opts.category = argv[++i] ?? 'self_test';
        break;
    }
  }
  return opts;
}

/** Construct the agent from AUTOTEST_* env vars (set by `cmdRun` from config.json). */
const HARD_MAX_STEPS = 100;

function createAgent(): AutoTestAgent {
  const promptVersion = process.env.AUTOTEST_PROMPT_VERSION || DEFAULT_PROMPT_VERSION;
  const envPort = process.env.AUTOTEST_PORT;
  const envMaxSteps = process.env.AUTOTEST_MAX_STEPS;
  const numOrUndef = (raw: string | undefined): number | undefined => {
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  // Resolve the bundled config.yaml inside @autotest/agent so the agent loads
  // model/device/agent defaults (base_url, api_key, …) even when AUTOTEST_*
  // env vars are not set (e.g. running batch-launcher standalone without
  // HomeTrans's config.json → AUTOTEST_* mapping). The ConfigManager converts
  // snake_case YAML keys to camelCase before zod validation, so `base_url` in
  // the YAML becomes `baseUrl` as the schema expects.
  const agentMain = require.resolve('@autotest/agent');
  const configPath = path.join(path.dirname(agentMain), 'common', 'config', 'config.yaml');

  const rawMaxSteps = numOrUndef(envMaxSteps);
  // Apply hard upper bound: undefined is fine (agent uses its own default),
  // but anything above HARD_MAX_STEPS is clamped.
  const effectiveMaxSteps = rawMaxSteps !== undefined && rawMaxSteps > HARD_MAX_STEPS
    ? HARD_MAX_STEPS
    : rawMaxSteps;

  const config: AutoTestAgentConfig = {
    configPath,
    apiKey: process.env.AUTOTEST_API_KEY,
    modelName: process.env.AUTOTEST_MODEL,
    baseUrl: process.env.AUTOTEST_BASE_URL,
    provider: process.env.AUTOTEST_PROVIDER,
    deviceSn: process.env.AUTOTEST_DEVICE_SN || undefined,
    ip: process.env.AUTOTEST_IP,
    port: numOrUndef(envPort),
    agentMode: (process.env.AUTOTEST_MODE || undefined) as AutoTestAgentConfig['agentMode'],
    maxSteps: effectiveMaxSteps,
    // The SingleAgent resolves its prompt version from `model.unified.promptType`
    // (loadPrompt(SINGLE, config.model.unified.promptType)), whose zod default is
    // 'default' → 'vdefault' (not a real version). Inject the real version through
    // configOverrides — the constructor's route for any extra config the user
    // wants to set through `new`.
    configOverrides: { model: { unified: { promptType: promptVersion } } },
  };
  return new AutoTestAgentCtor(config);
}

/** Run one task with a hard timeout + stale-progress abort (mirrors batch_runner.runWithTimeout). */
const PROGRESS_STALE_MS = 3 * 60 * 1000; // 3 min — abort if no new screenshot
const MONITOR_INTERVAL_MS = 30 * 1000;     // check every 30 s
const STORAGE_WARN_RATIO = 0.8;             // warn at 80 % of threshold
const STORAGE_TRIM_RATIO = 1.0;            // trim at 100 % of threshold

async function runWithTimeout(
  agent: AutoTestAgent,
  task: string,
  options: RunTaskOptions,
  timeoutMs: number,
  reportDir: string,
): Promise<TaskResult> {
  // Deferred helper (avoids Promise.withResolvers which requires ES2024 lib)
  const deferred: {
    promise: Promise<TaskResult>;
    resolve: (v: TaskResult) => void;
    reject: (e: unknown) => void;
  } = { promise: undefined as unknown as Promise<TaskResult>, resolve: () => {}, reject: () => {} };
  deferred.promise = new Promise<TaskResult>((res, rej) => {
    deferred.resolve = res;
    deferred.reject = rej;
  });

  // --- hard timeout ---
  const timer = setTimeout(() => {
    deferred.resolve({
      taskId: '',
      status: 'failed',
      totalCases: 1,
      passed: 0,
      failed: 1,
      tip: '',
      errorMessage: `Execution timed out (exceeded ${timeoutMs / 1000} seconds)`,
    });
  }, timeoutMs);

  // --- stale-progress tracker ---
  let lastSize = getDirSize(reportDir);
  let lastMtime = Date.now();
  let stallCount = 0; // consecutive monitor ticks with no progress

  const monitor = setInterval(() => {
    const size = getDirSize(reportDir);
    const now = Date.now();

    // Storage: warn early, trim proactively
    if (size > STORAGE_THRESHOLD_BYTES * STORAGE_TRIM_RATIO) {
      console.log(`[monitor] storage ${(size / 1024 / 1024).toFixed(1)} MB exceeded threshold — trimming`);
      archiveAndTrimReport(reportDir);
    } else if (size > STORAGE_THRESHOLD_BYTES * STORAGE_WARN_RATIO) {
      console.log(`[monitor] storage ${(size / 1024 / 1024).toFixed(1)} MB approaching threshold (${(STORAGE_WARN_RATIO * 100).toFixed(0)}%)`);
    }

    // Progress: check whether any file's mtime has advanced since last check
    let newProgress = false;
    try {
      for (const entry of fs.readdirSync(reportDir, { withFileTypes: true })) {
        if (newProgress) break;
        const full = path.join(reportDir, entry.name);
        if (entry.isFile()) {
          if (fs.statSync(full).mtime.getTime() > lastMtime) { newProgress = true; break; }
        } else if (entry.isDirectory()) {
          try {
            for (const f of fs.readdirSync(full)) {
              const fpath = path.join(full, f);
              if (fs.statSync(fpath).mtime.getTime() > lastMtime) { newProgress = true; break; }
            }
          } catch { /* ignore */ }
        }
      }
    } catch { /* dir may not exist yet */ }

    if (newProgress || size > lastSize) {
      // Agent is still producing output — reset the clock
      lastSize = size;
      lastMtime = now;
      stallCount = 0;
    } else {
      stallCount += 1;
      const stalledMs = stallCount * MONITOR_INTERVAL_MS;
      console.log(`[monitor] no new output for ${(stalledMs / 1000).toFixed(0)} s (stallCount=${stallCount})`);
      if (stalledMs >= PROGRESS_STALE_MS) {
        console.log(`[monitor] stalled for ${PROGRESS_STALE_MS / 1000} s — aborting`);
        clearTimeout(timer);
        clearInterval(monitor);
        deferred.resolve({
          taskId: '',
          status: 'failed',
          totalCases: 1,
          passed: 0,
          failed: 1,
          tip: '',
          errorMessage: `Progress stalled: no new artifacts for ${PROGRESS_STALE_MS / 1000} seconds. Possible infinite retry loop or selector drift.`,
        });
      }
    }
  }, MONITOR_INTERVAL_MS);

  // Propagate runTask resolution/rejection to the deferred
  agent.runTask(task, options)
    .then((result) => {
      clearTimeout(timer);
      clearInterval(monitor);
      deferred.resolve(result);
    })
    .catch((err) => {
      clearTimeout(timer);
      clearInterval(monitor);
      deferred.reject(err);
    });

  return deferred.promise;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.taskDir || !opts.testcases) {
    console.error('用法: node batch-launcher.js --task-dir <dir> --testcases <path> [--category <name>]');
    process.exit(2);
  }

  const taskDir = path.resolve(opts.taskDir);
  fs.mkdirSync(taskDir, { recursive: true });
  const jsonlFile = path.join(taskDir, 'task_results.jsonl');

  const testCases = readTestCases(opts.testcases);
  const total = testCases.length;
  if (total === 0) {
    console.log('No test cases, exiting');
    return;
  }

  const indexWidth = String(total).length;

  console.log(`Total test cases to execute: ${total}`);
  console.log(`Test category: ${opts.category}`);
  console.log(`Task directory: ${taskDir}`);
  console.log('='.repeat(60));

  // promptVersion is injected via the constructor's configOverrides (see
  // createAgent) because AgentAPIImpl reads it from effectiveConfig, not the
  // per-call option.
  const agent = createAgent();

  let pass = 0;
  let fail = 0;
  let unknown = 0;
  const batchStart = new Date();

  for (let idx = 1; idx <= total; idx++) {
    const tc = testCases[idx - 1];
    const uuid = String(tc.uuid ?? '');
    const spec = String(tc.spec ?? '');
    const caseName = String(tc.case_name ?? '');
    const testSteps = String(tc.test_steps ?? '');
    const caseMode = String(tc.execute_mode ?? '');

    const dirname = uuid
      ? sanitizeFilename(`${uuid}_${caseName}`)
      : sanitizeFilename(`${String(idx).padStart(indexWidth, '0')}_${caseName}`);
    const reportDir = path.join(taskDir, dirname).replace(/\\/g, '/');
    fs.mkdirSync(reportDir, { recursive: true });

    console.log('\n' + '-'.repeat(60));
    console.log(`[${opts.category}][${String(idx).padStart(indexWidth, '0')}/${total}] Execute: ${caseName}`);
    console.log('-'.repeat(60));

    const start = new Date();
    const runOpts: RunTaskOptions = {
      reportDir,
      taskName: caseName,
      ...(caseMode ? { agentMode: caseMode as RunTaskOptions['agentMode'] } : {}),
    };

    let status: 'PASS' | 'FAIL' | 'UNKNOWN' = 'UNKNOWN';
    let reason = '';
    let returnCode = 0;

    try {
      const taskResult = await runWithTimeout(agent, testSteps, runOpts, CASE_TIMEOUT_MS, reportDir);
      returnCode = taskResult.status === 'failed' ? 1 : 0;
      if (taskResult.status === 'completed') {
        status = 'PASS';
        pass += 1;
      } else if (taskResult.status === 'failed') {
        status = 'FAIL';
        reason = taskResult.errorMessage ?? 'Execution failed';
        fail += 1;
      } else {
        status = 'UNKNOWN';
        reason = `agent status=${taskResult.status}`;
        unknown += 1;
      }
    } catch (e) {
      returnCode = -1;
      status = 'FAIL';
      reason = `Execution error: ${e instanceof Error ? e.message : String(e)}`;
      fail += 1;
    }

    const end = new Date();
    const duration = (end.getTime() - start.getTime()) / 1000;

    const row: ResultRow = {
      exec_index: idx,
      uuid,
      spec,
      case_name: caseName,
      category: opts.category,
      test_steps: testSteps,
      report_dir: reportDir,
      start_time: formatTimestamp(start),
      end_time: formatTimestamp(end),
      duration_seconds: Math.round(duration * 100) / 100,
      status,
      return_code: returnCode,
      reason,
    };
    fs.appendFileSync(jsonlFile, JSON.stringify(row) + '\n', UTF_8);

    const icon = status === 'PASS' ? 'OK' : status === 'FAIL' ? 'X' : '?';
    console.log(`Result: [${icon}] ${status} | Duration: ${duration.toFixed(2)}s`);
    if (reason && status === 'FAIL') console.log(`Reason: ${reason.slice(0, 100)}`);
    console.log(`Report: ${reportDir}`);

    // Trim screenshots if the per-case dir grew too large.
    archiveAndTrimReport(reportDir);
  }

  const summary = {
    total_cases: total,
    pass_count: pass,
    fail_count: fail,
    unknown_count: unknown,
    pass_rate: `${total ? ((pass / total) * 100).toFixed(2) : '0.00'}%`,
    category: opts.category,
    start_time: formatTimestamp(batchStart),
    end_time: formatTimestamp(new Date()),
    task_dir: taskDir.replace(/\\/g, '/'),
  };
  fs.writeFileSync(path.join(taskDir, 'summary.json'), JSON.stringify(summary, null, 4), UTF_8);

  console.log('\n' + '='.repeat(60));
  console.log('Execution complete!');
  console.log(`Total cases: ${total}`);
  console.log(`Pass: ${pass}`);
  console.log(`Fail: ${fail}`);
  console.log(`Unknown: ${unknown}`);
  console.log(`Pass rate: ${summary.pass_rate}`);
  console.log(`Results file: ${jsonlFile}`);
  console.log('='.repeat(60));
}

main().catch((err) => {
  console.error('batch-launcher fatal:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
