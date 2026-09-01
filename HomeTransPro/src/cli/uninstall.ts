/**
 * `ht uninstall` — remove all skills and agents that `ht init` installed into
 * the configured editors.
 *
 * Determines what to remove by matching bundled skill/agent names against
 * each editor's target directories.
 *
 * Shows a plan and prompts for confirmation before proceeding.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import chalk from 'chalk';
import inquirer from 'inquirer';
import {
  EditorTarget,
  HomeTransConfig,
  expandHome,
  getConfigDir,
  loadHomeTransConfig,
} from './config-store.js';
import { dirExists, isPromptAbort, prettyHome, MACHINE_ENV_KEYS } from './init.js';
import { removeEnvVars } from './env-vars.js';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface PlannedDeletion {
  display: string;
  absPath: string;
}

interface PlannedModification {
  display: string;
  absPath: string;
  reason: string;
  oldContent: string;
  newContent: string;
}

interface UninstallPlan {
  deletions: PlannedDeletion[];
  modifications: PlannedModification[];
  /**
   * Global npm packages to remove (mirror of init's `npm install -g homegraph
   * arkanalyzer`). Empty when none are detected on the machine.
   */
  npmDeps: string[];
  /** Machine environment variable names to remove (from config.json env). */
  envVars: string[];
  /** ~/.hometrans directory to delete, or null if it doesn't exist. */
  configDir: string | null;
}

/**
 * Global Node CLIs that `ht init` installs as a pair (`npm install -g homegraph
 * arkanalyzer`). `ht uninstall` removes the same pair so the two commands stay
 * symmetric.
 */
const NODE_DEPS = ['homegraph', 'arkanalyzer'];

/**
 * Machine env var names that `ht init` may have set and that have a non-empty
 * value in config.env: the SDK paths / tool dir plus the mirrored unified model
 * fields (HOMETRANS_MODEL_*, kept in sync with autotest.unified_model on load).
 */
function plannedEnvVarNames(config: HomeTransConfig): string[] {
  return MACHINE_ENV_KEYS.filter((k) => (config.env[k] ?? '').trim().length > 0);
}

/* ------------------------------------------------------------------ */
/*  Bundled content discovery                                          */
/* ------------------------------------------------------------------ */

function resolveSkillsRoot(): string {
  return path.resolve(__dirname, '..', '..', 'skills');
}

function resolveAgentsRoot(): string {
  return path.resolve(__dirname, '..', '..', 'agents');
}

async function listBundledSkillNames(skillsRoot: string): Promise<string[]> {
  const names: string[] = [];
  try {
    const entries = await fs.readdir(skillsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const hasSkill = await fs
        .access(path.join(skillsRoot, entry.name, 'SKILL.md'))
        .then(() => true)
        .catch(() => false);
      if (hasSkill) names.push(entry.name);
    }
  } catch {
    // dir doesn't exist
  }
  return names;
}

async function listBundledAgentEntries(
  agentsRoot: string,
): Promise<{ dirs: string[]; files: string[] }> {
  try {
    const entries = await fs.readdir(agentsRoot, { withFileTypes: true });
    return {
      dirs: entries.filter((e) => e.isDirectory()).map((e) => e.name),
      files: entries.filter((e) => e.isFile()).map((e) => e.name),
    };
  } catch {
    return { dirs: [], files: [] };
  }
}

/* ------------------------------------------------------------------ */
/*  Global npm dependency removal                                      */
/* ------------------------------------------------------------------ */

/**
 * Is `npm` runnable? On Windows the global npm bin is a `.cmd` shim, so the
 * command must run through the shell there (same as init's homegraphVersion()).
 */
async function npmAvailable(): Promise<boolean> {
  try {
    await execFileAsync('npm', ['--version'], {
      timeout: 15000,
      shell: process.platform === 'win32',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Does `homegraph --version` return normally (exit 0)? Used as the presence
 * probe for the homegraph/arkanalyzer pair — the symmetric counterpart to
 * init's idempotency check, which skips the install when homegraph is already
 * present.
 */
async function homegraphInstalled(): Promise<boolean> {
  try {
    await execFileAsync('homegraph', ['--version'], {
      timeout: 15000,
      shell: process.platform === 'win32',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Decide which global npm packages to remove. Returns the homegraph/arkanalyzer
 * pair when homegraph is detected on the machine (mirroring init, which installs
 * them together), or an empty list when npm is unavailable or homegraph is not
 * present — so a machine that never ran `ht init`'s dependency install shows
 * nothing to remove here.
 */
async function detectNodeDepsToRemove(): Promise<string[]> {
  if (!(await npmAvailable())) return [];
  if (!(await homegraphInstalled())) return [];
  return [...NODE_DEPS];
}

/* ------------------------------------------------------------------ */
/*  Plan building                                                      */
/* ------------------------------------------------------------------ */

async function buildPlanForEditor(
  editor: EditorTarget,
  skillNames: string[],
  agentEntries: { dirs: string[]; files: string[] },
  plan: UninstallPlan,
): Promise<void> {
  const marker = expandHome(editor.markerDir);
  if (marker && !(await dirExists(marker))) return;

  const skillsDir = expandHome(editor.skillsDir);
  const agentsDir = expandHome(editor.agentsDir);

  for (const name of skillNames) {
    const p = path.join(skillsDir, name);
    if (await dirExists(p)) {
      plan.deletions.push({
        display: `${editor.name}: ${prettyHome(p)}/`,
        absPath: p,
      });
    }
  }

  for (const fileName of agentEntries.files) {
    const p = path.join(agentsDir, fileName);
    const exists = await fs
      .access(p)
      .then(() => true)
      .catch(() => false);
    if (exists) {
      plan.deletions.push({
        display: `${editor.name}: ${prettyHome(p)}`,
        absPath: p,
      });
    }
  }

  for (const dirName of agentEntries.dirs) {
    const p = path.join(agentsDir, dirName);
    if (await dirExists(p)) {
      plan.deletions.push({
        display: `${editor.name}: ${prettyHome(p)}/`,
        absPath: p,
      });
    }
  }
}

/* ------------------------------------------------------------------ */
/*  Diff rendering                                                     */
/* ------------------------------------------------------------------ */

type DiffLine = { type: '-' | '+' | ' '; text: string };

/** Line-based diff via an LCS table. Files here are small config files. */
function diffLines(oldLines: string[], newLines: string[]): DiffLine[] {
  const n = oldLines.length;
  const m = newLines.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        oldLines[i] === newLines[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      out.push({ type: ' ', text: oldLines[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: '-', text: oldLines[i] });
      i++;
    } else {
      out.push({ type: '+', text: newLines[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: '-', text: oldLines[i++] });
  while (j < m) out.push({ type: '+', text: newLines[j++] });
  return out;
}

/**
 * Render a unified, git-style diff with `context` unchanged lines around each
 * change; long unchanged runs collapse to a `⋮` marker. Returns coloured,
 * pre-indented lines ready to print.
 */
function renderDiff(
  oldContent: string,
  newContent: string,
  context = 3,
): string[] {
  const diff = diffLines(oldContent.split('\n'), newContent.split('\n'));
  const keep = new Array<boolean>(diff.length).fill(false);
  for (let k = 0; k < diff.length; k++) {
    if (diff[k].type === ' ') continue;
    const from = Math.max(0, k - context);
    const to = Math.min(diff.length - 1, k + context);
    for (let c = from; c <= to; c++) keep[c] = true;
  }

  const lines: string[] = [];
  let gapOpen = false;
  for (let k = 0; k < diff.length; k++) {
    if (!keep[k]) {
      if (!gapOpen) {
        lines.push(chalk.gray('        ⋮'));
        gapOpen = true;
      }
      continue;
    }
    gapOpen = false;
    const { type, text } = diff[k];
    if (type === '-') lines.push(chalk.red(`      - ${text}`));
    else if (type === '+') lines.push(chalk.green(`      + ${text}`));
    else lines.push(chalk.gray(`        ${text}`));
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/*  Render                                                             */
/* ------------------------------------------------------------------ */

function isPlanEmpty(plan: UninstallPlan): boolean {
  return (
    plan.deletions.length === 0 &&
    plan.modifications.length === 0 &&
    plan.npmDeps.length === 0 &&
    plan.envVars.length === 0 &&
    plan.configDir === null
  );
}

function renderPlan(plan: UninstallPlan): void {
  console.log(chalk.bold('\nHomeTrans uninstall plan\n'));

  if (isPlanEmpty(plan)) {
    console.log(
      chalk.gray(
        '  Nothing to uninstall — no hometrans files found in configured editors.\n',
      ),
    );
    return;
  }

  if (plan.deletions.length > 0) {
    console.log(
      chalk.red.bold(
        `  Will be deleted (${plan.deletions.length} entries):`,
      ),
    );
    for (const d of plan.deletions) {
      console.log(`    ${chalk.red('-')} ${d.display}`);
    }
    console.log('');
  }

  if (plan.modifications.length > 0) {
    console.log(
      chalk.yellow.bold(
        `  Will be modified (${plan.modifications.length} files):`,
      ),
    );
    for (const m of plan.modifications) {
      console.log(
        `    ${chalk.yellow('~')} ${m.display}  ${chalk.gray(`(${m.reason})`)}`,
      );
      for (const line of renderDiff(m.oldContent, m.newContent)) {
        console.log(line);
      }
      console.log('');
    }
  }

  if (plan.npmDeps.length > 0) {
    console.log(
      chalk.red.bold(
        `  Global npm packages to remove (${plan.npmDeps.length}):`,
      ),
    );
    console.log(
      chalk.gray(`    (will run: npm uninstall -g ${plan.npmDeps.join(' ')})`),
    );
    for (const dep of plan.npmDeps) {
      console.log(`    ${chalk.red('-')} ${dep}`);
    }
    console.log('');
  }

  if (plan.envVars.length > 0) {
    console.log(
      chalk.red.bold(
        `  Environment variables to remove (${plan.envVars.length}):`,
      ),
    );
    console.log(
      chalk.gray(
        process.platform === 'win32'
          ? '    (Windows: deleted from the per-user environment)'
          : '    (macOS/Linux: the hometrans export block is removed from your shell profile)',
      ),
    );
    for (const name of plan.envVars) {
      console.log(`    ${chalk.red('-')} ${name}`);
    }
    console.log('');
  }

  if (plan.configDir) {
    console.log(chalk.red.bold('  Config directory to delete:'));
    console.log(`    ${chalk.red('-')} ${prettyHome(plan.configDir)}/`);
    console.log('');
  }
}

/* ------------------------------------------------------------------ */
/*  Execute                                                            */
/* ------------------------------------------------------------------ */

async function executePlan(
  plan: UninstallPlan,
): Promise<{
  deleted: number;
  modified: number;
  npmNote: string | null;
  envNote: string | null;
}> {
  let deleted = 0;
  let modified = 0;
  let npmNote: string | null = null;
  let envNote: string | null = null;

  for (const mod of plan.modifications) {
    await fs.writeFile(mod.absPath, mod.newContent, 'utf-8');
    modified++;
  }

  // Remove the global npm CLIs installed by `ht init` (homegraph + arkanalyzer).
  // Best-effort: a failure is reported in the note but never aborts the rest of
  // the uninstall.
  if (plan.npmDeps.length > 0) {
    console.log(
      chalk.gray(`  Running: npm uninstall -g ${plan.npmDeps.join(' ')} ...`),
    );
    try {
      await execFileAsync('npm', ['uninstall', '-g', ...plan.npmDeps], {
        timeout: 5 * 60 * 1000,
        shell: process.platform === 'win32',
      });
      npmNote = `removed ${plan.npmDeps.join(', ')}`;
    } catch (err) {
      npmNote = `failed (${(err as Error).message}) — remove manually: npm uninstall -g ${plan.npmDeps.join(' ')}`;
    }
  }

  for (const del of plan.deletions) {
    try {
      await fs.rm(del.absPath, { recursive: true, force: true });
      deleted++;
    } catch {
      // best-effort
    }
  }

  // Remove machine environment variables (names captured from config.json env)
  // before deleting the config directory that holds config.json.
  if (plan.envVars.length > 0) {
    envNote = await removeEnvVars(plan.envVars);
  }

  if (plan.configDir) {
    try {
      await fs.rm(plan.configDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  }

  return { deleted, modified, npmNote, envNote };
}

/* ------------------------------------------------------------------ */
/*  Entry point                                                        */
/* ------------------------------------------------------------------ */

export async function uninstallCommand(): Promise<void> {
  const skillNames = await listBundledSkillNames(resolveSkillsRoot());
  const agentEntries = await listBundledAgentEntries(resolveAgentsRoot());

  const totalBundled =
    skillNames.length + agentEntries.dirs.length + agentEntries.files.length;

  if (totalBundled === 0) {
    console.log(
      chalk.yellow(
        '\n  No bundled skills or agents found — cannot determine what to uninstall.',
      ),
    );
    console.log(
      chalk.gray(
        '  Reinstall hometrans or manually remove skill/agent directories from your editors.\n',
      ),
    );
    return;
  }

  const config = await loadHomeTransConfig();
  const { editors } = config;
  const plan: UninstallPlan = {
    deletions: [],
    modifications: [],
    npmDeps: [],
    envVars: [],
    configDir: null,
  };

  for (const editor of editors) {
    await buildPlanForEditor(editor, skillNames, agentEntries, plan);
  }

  // Global npm CLIs installed by `ht init` (homegraph + arkanalyzer) — detected
  // the same way init decides whether to (re)install them.
  plan.npmDeps = await detectNodeDepsToRemove();

  // Env vars to remove come from config.json (`env` + the unified model
  // fields); the ~/.hometrans dir (which holds config.json) is deleted last.
  plan.envVars = plannedEnvVarNames(config);
  const configDir = getConfigDir();
  if (await dirExists(configDir)) {
    plan.configDir = configDir;
  }

  renderPlan(plan);

  if (isPlanEmpty(plan)) {
    return;
  }

  let proceed: boolean;
  try {
    ({ proceed } = await inquirer.prompt<{ proceed: boolean }>([
      {
        type: 'confirm',
        name: 'proceed',
        message: 'Continue?',
        default: false,
      },
    ]));
  } catch (err) {
    // Ctrl-C / Esc at the confirm prompt — cancel cleanly, no stack trace.
    if (isPromptAbort(err)) {
      console.log(chalk.yellow('\n  Uninstall cancelled. No files modified.\n'));
      process.exit(130);
    }
    throw err;
  }

  if (!proceed) {
    console.log(chalk.yellow('\n  Uninstall cancelled. No files modified.\n'));
    return;
  }

  const summary = await executePlan(plan);

  console.log('');
  console.log(
    chalk.green(
      `  Uninstalled: ${summary.deleted} entries deleted, ${summary.modified} files modified.`,
    ),
  );
  if (summary.npmNote) {
    console.log(chalk.green(`  Global npm packages: ${summary.npmNote}`));
  }
  if (summary.envNote) {
    console.log(chalk.green(`  Environment variables: ${summary.envNote}`));
  }
  if (plan.configDir) {
    console.log(
      chalk.green(`  Removed config directory: ${prettyHome(plan.configDir)}/`),
    );
  }
  console.log('');
}
