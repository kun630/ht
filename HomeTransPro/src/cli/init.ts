/**
 * `ht init` — interactive initialization for HomeTrans.
 *
 * Displays the HomeTrans banner, lets the user select which editors to
 * configure, then copies bundled skills/agents into the chosen editors.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import figlet from 'figlet';
import inquirer from 'inquirer';
import {
  EditorTarget,
  deriveSdkPaths,
  expandHome,
  getConfigDir,
  getConfigPath,
  getToolsDir,
  isPlaceholderApiKey,
  loadHomeTransConfig,
  saveHomeTransConfig,
  syncModelEnvIntoConfig,
  type EnvParams,
  type HomeTransConfig,
} from './config-store.js';
import { persistEnvVars, type EnvVarList } from './env-vars.js';

function ensureChalkColor(): void {
  if (process.stdout.isTTY && chalk.level === 0) {
    chalk.level = 1;
  }
}

/**
 * Did the user abort an inquirer prompt with Ctrl-C / Esc?
 * inquirer v14 (@inquirer/core) rejects with an `ExitPromptError` in that case.
 * We must distinguish this from a genuine non-interactive failure (no TTY),
 * otherwise Ctrl-C silently gets swallowed and the install proceeds anyway.
 */
export function isPromptAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'ExitPromptError';
}

/** Print a cancellation notice and exit with the conventional SIGINT code. */
function abortInit(): never {
  console.log(chalk.yellow('\n  Cancelled. No changes were made beyond this point.\n'));
  process.exit(130);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface InitResult {
  configured: string[];
  skipped: string[];
  errors: string[];
}

export async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

function resolveSkillsRoot(): string {
  return path.resolve(__dirname, '..', '..', 'skills');
}

function resolveAgentsRoot(): string {
  return path.resolve(__dirname, '..', '..', 'agents');
}

function resolveToolsRoot(): string {
  return path.resolve(__dirname, '..', '..', 'tools');
}

/**
 * Copy the bundled `tools/` folder into ~/.hometrans/tools and record the
 * destination in config.env.HOMETRANS_TOOL_PATH. Returns the destination path, or null if
 * the package ships no tools/ folder.
 */
async function installTools(
  toolsRoot: string,
  config: HomeTransConfig,
): Promise<string | null> {
  if (!(await dirExists(toolsRoot))) return null;

  const toolsDest = getToolsDir();
  await copyDirRecursive(toolsRoot, toolsDest);
  config.env.HOMETRANS_TOOL_PATH = toolsDest;
  await saveHomeTransConfig(config);
  return toolsDest;
}

/** Mask an api_key for display; placeholders/empty shown as-is. */
function maskKey(key: string): string {
  if (!key || key === 'YOUR_API_KEY_HERE') return key || '';
  return key.length <= 8 ? '***' : `${key.slice(0, 4)}***${key.slice(-4)}`;
}

/**
 * Model Configuration step — configures the single multimodal (vision) LLM
 * shared by BOTH the on-device self-test agent AND the UI-alignment phone-agent.
 * Stored once in the `autotest.unified_model` block of ~/.hometrans/config.json
 * and additionally exported as the HOMETRANS_MODEL_* machine environment
 * variables (see maybePersistMachineEnv), so each runtime reads the same config:
 *   - self_test_runner.py reads autotest.unified_model from config.json;
 *   - app_feature_verify.py reads the HOMETRANS_MODEL_* env vars (falling back
 *     to config.json).
 * Prompts for the four essentials (api_key / name / base_url / provider);
 * all other parameters (device / agent, temperature, …) keep their defaults —
 * edit config.json to tune them.
 */
async function promptModelConfig(config: HomeTransConfig): Promise<void> {
  const um = config.autotest.unified_model;
  console.log('');
  console.log(
    chalk.blue('  MultiModel LLM Configuration') +
      chalk.gray(' (MultiModal LLM info for ui alignment + integration test)'),
  );
  try {
    const answers = await inquirer.prompt<{
      model_api_key: string;
      model_name: string;
      model_base_url: string;
    }>([
      { type: 'input', name: 'model_base_url', message: 'model_base_url:', default: um.base_url },
      { type: 'input', name: 'model_name', message: 'model_name:', default: um.name },
      {
        type: 'input',
        name: 'model_api_key',
        message: 'model_api_key:',
        default: isPlaceholderApiKey(um.api_key) ? undefined : um.api_key,
      },
    ]);
    if (answers.model_api_key.trim()) um.api_key = answers.model_api_key.trim();
    if (answers.model_name.trim()) um.name = answers.model_name.trim();
    if (answers.model_base_url.trim()) um.base_url = answers.model_base_url.trim();
    // provider is no longer prompted — default to openai when unset.
    if (!um.provider || !um.provider.trim()) um.provider = 'openai';
    // Mirror into config.env.HOMETRANS_MODEL_* so config.json stays consistent.
    syncModelEnvIntoConfig(config);
    await saveHomeTransConfig(config);
  } catch (err) {
    if (isPromptAbort(err)) abortInit();
    console.log(chalk.yellow('  Model configuration skipped (non-interactive mode).'));
  }
}

async function installSkillsTo(
  skillsRoot: string,
  targetDir: string,
  skipNames: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const installed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (skipNames.has(entry.name)) continue;
    const skillSrc = path.join(skillsRoot, entry.name);
    const hasSkillFile: boolean = await fs
      .access(path.join(skillSrc, 'SKILL.md'))
      .then<boolean>(() => true)
      .catch<boolean>(() => false);
    if (!hasSkillFile) continue;

    const skillDest = path.join(targetDir, entry.name);
    await copyDirRecursive(skillSrc, skillDest);
    installed.push(entry.name);
  }
  return installed;
}

/**
 * Named ANSI/agent colors → `#RRGGBB`. DevEco Code and opencode reject the named
 * form (`cyan`, `blue`, …) in agent frontmatter `color:` and only accept hex, so
 * for those editors we rewrite the named value to its hex equivalent instead of
 * dropping it — the agent keeps its color.
 */
const AGENT_COLOR_HEX: Record<string, string> = {
  black: '#000000',
  red: '#ff0000',
  green: '#008000',
  yellow: '#ffff00',
  blue: '#0000ff',
  magenta: '#ff00ff',
  purple: '#800080',
  cyan: '#00ffff',
  white: '#ffffff',
  gray: '#808080',
  grey: '#808080',
  orange: '#ffa500',
  pink: '#ffc0cb',
};

/**
 * Map a named `color:` in a markdown agent's YAML frontmatter to its `#RRGGBB`
 * hex form. Only the leading frontmatter block is touched; an already-hex or
 * unknown color is left untouched, as is a file without frontmatter.
 */
export function mapAgentMarkdownColorToHex(content: string): string {
  const fm = content.match(/^---\r?\n[\s\S]*?\r?\n---/);
  if (!fm) return content;
  const block = fm[0];
  const mapped = block.replace(
    /^(color:[ \t]*)(\S+)([ \t]*\r?\n)/m,
    (whole, prefix: string, value: string, suffix: string) => {
      const hex = AGENT_COLOR_HEX[value.trim().toLowerCase()];
      return hex ? `${prefix}"${hex}"${suffix}` : whole;
    },
  );
  return mapped === block ? content : content.replace(block, mapped);
}

/**
 * opencode-style editors (DevEco Code, OpenCode) only accept hex `color:` in
 * agent frontmatter. They are flagged with `hexAgentColor` in the editor list.
 */
function needsHexAgentColor(editor: EditorTarget): boolean {
  return editor.hexAgentColor === true;
}

/** Copy one agent file, mapping the frontmatter color to hex for `.md` when requested. */
async function copyAgentFile(
  src: string,
  dest: string,
  mapColorToHex: boolean,
): Promise<void> {
  if (mapColorToHex && src.endsWith('.md')) {
    const raw = await fs.readFile(src, 'utf-8');
    await fs.writeFile(dest, mapAgentMarkdownColorToHex(raw), 'utf-8');
  } else {
    await fs.copyFile(src, dest);
  }
}

/** Recursively copy an agent subdirectory, mapping colors to hex in `.md` files. */
async function copyAgentDirRecursive(
  src: string,
  dest: string,
  mapColorToHex: boolean,
): Promise<void> {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyAgentDirRecursive(srcPath, destPath, mapColorToHex);
    } else {
      await copyAgentFile(srcPath, destPath, mapColorToHex);
    }
  }
}

async function installAgentsTo(
  agentsRoot: string,
  targetDir: string,
  skipNames: ReadonlySet<string> = new Set(),
  mapColorToHex = false,
): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(agentsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  await fs.mkdir(targetDir, { recursive: true });

  const installed: string[] = [];
  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(agentsRoot, entry.name);
    const destPath = path.join(targetDir, entry.name);

    if (entry.isDirectory()) {
      await copyAgentDirRecursive(srcPath, destPath, mapColorToHex);
    } else if (entry.isFile()) {
      await copyAgentFile(srcPath, destPath, mapColorToHex);
      if (entry.name.endsWith('.md')) {
        installed.push(entry.name.slice(0, -3));
      }
    }
  }
  return installed;
}

/** Names of bundled skill folders (those containing a SKILL.md). */
async function listBundledSkillNames(skillsRoot: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(skillsRoot, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const hasSkillFile = await fs
        .access(path.join(skillsRoot, entry.name, 'SKILL.md'))
        .then(() => true)
        .catch(() => false);
      if (hasSkillFile) names.push(entry.name);
    }
    return names;
  } catch {
    return [];
  }
}

/** Top-level names (files and folders) under the bundled agents dir. */
async function listBundledAgentNames(agentsRoot: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(agentsRoot, { withFileTypes: true });
    return entries.map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ask whether same-name skills/agents already present in the editor's target
 * dirs may be overwritten. Returns true (overwrite) when the user confirms or
 * the shell is non-interactive (legacy behavior); false keeps existing files —
 * the caller then only refreshes the API-key config files. Ctrl-C aborts init.
 */
async function confirmOverwrite(
  editorName: string,
  skillConflicts: string[],
  agentConflicts: string[],
): Promise<boolean> {
  console.log(
    chalk.yellow(`  ! ${editorName}: the following already exist and would be overwritten:`),
  );
  if (skillConflicts.length > 0) {
    console.log(chalk.yellow(`      skills: ${skillConflicts.join(', ')}`));
  }
  if (agentConflicts.length > 0) {
    console.log(chalk.yellow(`      agents: ${agentConflicts.join(', ')}`));
  }
  try {
    const answers = await inquirer.prompt<{ overwrite: boolean }>([
      {
        type: 'confirm',
        name: 'overwrite',
        message: `Overwrite them in ${editorName}? (N = keep existing files; new items are still installed and API-key configs refreshed)`,
        default: true,
      },
    ]);
    return answers.overwrite;
  } catch (err) {
    if (isPromptAbort(err)) abortInit();
    console.log(chalk.yellow('    Non-interactive: overwriting by default.'));
    return true;
  }
}

async function installForEditor(
  editor: EditorTarget,
  skillsRoot: string,
  agentsRoot: string,
  result: InitResult,
): Promise<void> {
  const marker = expandHome(editor.markerDir);
  if (marker && !(await dirExists(marker))) {
    result.skipped.push(`${editor.name} (not installed)`);
    return;
  }

  const skillsDir = expandHome(editor.skillsDir);
  const agentsDir = expandHome(editor.agentsDir);

  // Same-name items already in the editor's dirs → ask before overwriting.
  const skillConflicts: string[] = [];
  for (const name of await listBundledSkillNames(skillsRoot)) {
    if (await pathExists(path.join(skillsDir, name))) skillConflicts.push(name);
  }
  const agentConflicts: string[] = [];
  for (const name of await listBundledAgentNames(agentsRoot)) {
    if (await pathExists(path.join(agentsDir, name))) agentConflicts.push(name);
  }

  let overwrite = true;
  if (skillConflicts.length > 0 || agentConflicts.length > 0) {
    overwrite = await confirmOverwrite(editor.name, skillConflicts, agentConflicts);
  }

  // N = incremental install: keep the conflicting items untouched, still copy
  // everything that doesn't exist in the target dirs yet.
  const skipSkills = overwrite ? new Set<string>() : new Set(skillConflicts);
  const skipAgents = overwrite ? new Set<string>() : new Set(agentConflicts);

  try {
    const skills = await installSkillsTo(skillsRoot, skillsDir, skipSkills);
    if (skills.length > 0) {
      result.configured.push(
        `${editor.name} skills (${skills.length} -> ${prettyHome(skillsDir)})`,
      );
    }
  } catch (err) {
    result.errors.push(`${editor.name} skills: ${(err as Error).message}`);
  }

  if (!overwrite) {
    result.skipped.push(
      `${editor.name} existing kept: ${skipSkills.size} skills, ${skipAgents.size} agents (new items installed)`,
    );
  }

  try {
    const agents = await installAgentsTo(
      agentsRoot,
      agentsDir,
      skipAgents,
      needsHexAgentColor(editor),
    );
    if (agents.length > 0) {
      result.configured.push(
        `${editor.name} agents (${agents.length} -> ${prettyHome(agentsDir)})`,
      );
    }
  } catch (err) {
    result.errors.push(`${editor.name} agents: ${(err as Error).message}`);
  }
}

/**
 * Display paths as full absolute OS-native paths (e.g. on Windows:
 * `C:\Users\<you>\.claude\skills`) — no `~` abbreviation, no separator
 * rewriting, so output matches what the user can copy into their shell.
 */
export function prettyHome(p: string): string {
  return p;
}

/* ────────────────────────────────────────────────────────────────────
 * Environment check: locate the external tools the skills/agents need,
 * then report which skills/agents are impacted by anything missing.
 * ──────────────────────────────────────────────────────────────────── */

/** A [min, max) version window; min inclusive, max exclusive. */
export interface VersionRange {
  min?: string | null;
  max?: string | null;
}

/** How to detect one external tool — loaded from env-requirements.json. */
interface ToolSpec {
  /** Display name in the Environment Check (falls back to the tool id). */
  label?: string;
  /** 'path' (locate a runnable command) or 'env-dir' (a directory check). */
  source?: 'path' | 'env-dir';
  /** For source 'env-dir': the ht-config env key holding the directory. */
  envVar?: string;
  /** Command names to try in order; first one on PATH wins (e.g. python, py). */
  aliases?: string[];
  /** argv that makes the command print its version and exit. */
  verify?: string[];
  /** Which stream the version prints to (java uses stderr). */
  versionStream?: 'stdout' | 'stderr';
  /** Regex with a capture group for the numeric version in the verify output. */
  versionRegex?: string;
  /** Default required range for this tool; a dependency may override it. */
  version?: VersionRange;
  /** When not on PATH, probe <base>/<segments>/<exe> (base = a config env key). */
  fallback?: { base: string; segments: string[]; exe: string };
  /** Shown when the tool is missing. */
  hint?: string;
}

interface Dependency {
  tool: string;
  level: 'required' | 'optional';
  version?: VersionRange;
}

interface Requirement {
  name: string;
  kind: 'skill' | 'agent';
  dependencies: Dependency[];
  note?: string;
}

export interface EnvRequirements {
  tools: Record<string, ToolSpec>;
  requirements: Requirement[];
}

interface ToolStatus {
  found: boolean;
  path?: string;
  /** Parsed numeric version, e.g. "3.11.4". */
  version?: string;
  /** First line of the verify output (shown as a note). */
  note?: string;
}

/** Bundled at the package root, alongside skills/ and agents/. */
function resolveEnvRequirementsPath(): string {
  return path.resolve(__dirname, '..', '..', 'env-requirements.json');
}

/**
 * Copy the bundled env-requirements.json into ~/.hometrans, alongside
 * config.json, so it sits next to the user's config. Returns the destination
 * path, or null if the package ships no env-requirements.json.
 */
async function installEnvRequirements(): Promise<string | null> {
  const src = resolveEnvRequirementsPath();
  if (!(await fileExists(src))) return null;
  const dest = path.join(getConfigDir(), 'env-requirements.json');
  await fs.mkdir(getConfigDir(), { recursive: true });
  await fs.copyFile(src, dest);
  return dest;
}

/**
 * Load env-requirements.json. The leading `$`-prefixed keys are documentation
 * and ignored. Returns null (with a warning) if the file is missing or invalid
 * so `ht init` degrades gracefully instead of crashing.
 */
export async function loadEnvRequirements(): Promise<EnvRequirements | null> {
  const p = resolveEnvRequirementsPath();
  let raw: string;
  try {
    raw = await fs.readFile(p, 'utf-8');
  } catch {
    console.log(chalk.yellow(`  ! env-requirements.json not found at ${p} — skipping impact check.`));
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<EnvRequirements>;
    if (!parsed.tools || !Array.isArray(parsed.requirements)) {
      throw new Error('expected { tools: {...}, requirements: [...] }');
    }
    return parsed as EnvRequirements;
  } catch (err) {
    console.log(chalk.yellow(`  ! env-requirements.json is invalid (${(err as Error).message}) — skipping impact check.`));
    return null;
  }
}

/** Locate a command on PATH (`where` on Windows, `which` elsewhere). */
function whichSync(cmd: string): string | null {
  const isWin = process.platform === 'win32';
  try {
    const out = execFileSync(isWin ? 'where' : 'which', [cmd], {
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines[0] || null;
  } catch {
    return null;
  }
}

/**
 * Run a tool's verify command and return its first non-empty output line.
 * Reads the configured stream first (stdout by default; stderr for `java
 * -version`), falling back to the combined output if that stream is empty.
 */
function captureVerify(
  cmd: string,
  args: string[],
  stream: 'stdout' | 'stderr',
): string | null {
  const r = spawnSync(cmd, args, { encoding: 'utf-8', timeout: 5000 });
  if (r.error) return null;
  const primary = stream === 'stderr' ? r.stderr : r.stdout;
  const text = primary && primary.trim() ? primary : `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  const line = (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean)[0];
  return line || null;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Parse the first dotted-number sequence into [major, minor, patch]. */
export function parseVersion(s: string): [number, number, number] | null {
  const m = s.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)];
}

function cmpVersion(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    const d = a[i] - b[i];
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Is `version` inside the [min, max) window? Unparseable versions or an absent
 * range are treated as satisfied (we never block on what we can't measure).
 */
export function versionInRange(version: string, range?: VersionRange | null): boolean {
  if (!range || (!range.min && !range.max)) return true;
  const pv = parseVersion(version);
  if (!pv) return true;
  if (range.min) {
    const pm = parseVersion(range.min);
    if (pm && cmpVersion(pv, pm) < 0) return false;
  }
  if (range.max) {
    const px = parseVersion(range.max);
    if (px && cmpVersion(pv, px) >= 0) return false;
  }
  return true;
}

/** Human-readable form of a range, e.g. ">= 3.10", "< 2.0", "[1.0, 2.0)". */
function describeRange(range?: VersionRange | null): string {
  if (!range) return '';
  if (range.min && range.max) return `[${range.min}, ${range.max})`;
  if (range.min) return `>= ${range.min}`;
  if (range.max) return `< ${range.max}`;
  return '';
}

/**
 * Detect every tool declared in env-requirements.json. `source: 'env-dir'`
 * tools are a directory check; `source: 'path'` tools are located by trying
 * each alias on PATH, then the optional DevEco fallback path. When a `verify`
 * command is present we also capture and parse the tool's version.
 */
async function detectEnvironment(
  spec: EnvRequirements,
  env: { DEVECO_SDK_HOME: string; DEVECO_HOME: string },
): Promise<Map<string, ToolStatus>> {
  const status = new Map<string, ToolStatus>();
  const isWin = process.platform === 'win32';
  const baseDir = (key: string): string =>
    key === 'DEVECO_SDK_HOME'
      ? env.DEVECO_SDK_HOME
      : key === 'DEVECO_HOME'
        ? env.DEVECO_HOME
        : '';

  for (const [id, tool] of Object.entries(spec.tools)) {
    if (tool.source === 'env-dir') {
      const dir = tool.envVar ? baseDir(tool.envVar) : '';
      const ok = dir ? await dirExists(dir) : false;
      status.set(id, { found: ok, path: ok ? dir : undefined });
      continue;
    }

    // source 'path': try each alias on PATH, then the fallback path.
    const aliases = tool.aliases?.length ? tool.aliases : [id];
    let resolvedPath: string | null = null;
    let cmdToRun: string | null = null;
    for (const alias of aliases) {
      const p = whichSync(alias);
      if (p) {
        resolvedPath = p;
        cmdToRun = alias;
        break;
      }
    }
    let viaFallback = false;
    if (!resolvedPath && tool.fallback) {
      const base = baseDir(tool.fallback.base);
      if (base) {
        const exe = isWin ? `${tool.fallback.exe}.exe` : tool.fallback.exe;
        const cand = path.join(base, ...tool.fallback.segments, exe);
        if (await fileExists(cand)) {
          resolvedPath = cand;
          cmdToRun = cand;
          viaFallback = true;
        }
      }
    }

    const st: ToolStatus = { found: !!resolvedPath, path: resolvedPath ?? undefined };
    if (resolvedPath && cmdToRun && tool.verify) {
      const raw = captureVerify(
        cmdToRun,
        tool.verify,
        tool.versionStream === 'stderr' ? 'stderr' : 'stdout',
      );
      if (raw) {
        st.note = viaFallback ? `${raw}  (via ${tool.fallback!.base} fallback)` : raw;
        if (tool.versionRegex) {
          const m = raw.match(new RegExp(tool.versionRegex));
          if (m && m[1]) st.version = m[1];
        }
      } else if (viaFallback) {
        st.note = `via ${tool.fallback!.base} fallback`;
      }
    } else if (viaFallback) {
      st.note = `via ${tool.fallback!.base} fallback`;
    }
    status.set(id, st);
  }

  return status;
}

/**
 * A dependency is satisfied when its tool is present AND its detected version
 * (if known) falls in the required range (dependency range overrides the tool
 * default). Returns the reason token shown in the impact table when not.
 */
function evaluateDependency(
  dep: Dependency,
  spec: EnvRequirements,
  tools: Map<string, ToolStatus>,
): { satisfied: boolean; reason: string } {
  const st = tools.get(dep.tool);
  const range = dep.version ?? spec.tools[dep.tool]?.version ?? null;
  if (!st || !st.found) {
    return { satisfied: false, reason: dep.tool };
  }
  if (st.version && !versionInRange(st.version, range)) {
    return {
      satisfied: false,
      reason: `${dep.tool} ${st.version} (need ${describeRange(range)})`,
    };
  }
  return { satisfied: true, reason: '' };
}

/** Print detected tools + the per-skill/agent impact table. */
export async function runEnvironmentCheck(
  env: { DEVECO_SDK_HOME: string; DEVECO_HOME: string },
): Promise<void> {
  console.log('');
  console.log(chalk.cyan('  Environment Check'));

  const spec = await loadEnvRequirements();
  if (!spec) return;

  const tools = await detectEnvironment(spec, env);
  const order = Object.keys(spec.tools);
  for (const name of order) {
    const st = tools.get(name)!;
    const tool = spec.tools[name];
    const label = (tool.label ?? name).padEnd(12);
    if (st.found) {
      let note = st.note ?? '';
      if (st.version && tool.version && !versionInRange(st.version, tool.version)) {
        note += `  (requires ${describeRange(tool.version)})`;
      }
      const noteStr = note ? chalk.gray(`  (${note})`) : '';
      console.log(`    ${chalk.green('+')} ${label} ${st.path ?? ''}${noteStr}`);
    } else {
      console.log(
        `    ${chalk.yellow('!')} ${label} ${chalk.yellow('not found')}  ${chalk.gray(tool.hint ?? '')}`,
      );
    }
  }

  console.log('');
  console.log(chalk.cyan('  Impact on skills/agents:'));
  const nameW = 28;
  console.log(
    chalk.gray(
      `    ${'Name'.padEnd(nameW)} ${'Kind'.padEnd(6)} ${'Status'.padEnd(8)} Missing`,
    ),
  );
  let allOk = true;
  for (const row of spec.requirements) {
    const unmetReq: string[] = [];
    const unmetOpt: string[] = [];
    for (const dep of row.dependencies) {
      const { satisfied, reason } = evaluateDependency(dep, spec, tools);
      if (satisfied) continue;
      if (dep.level === 'required') unmetReq.push(reason);
      else unmetOpt.push(`${reason}(optional)`);
    }
    let plain: string;
    let color: (s: string) => string;
    let parts: string[];
    if (unmetReq.length > 0) {
      plain = 'BLOCKED';
      color = chalk.red;
      parts = [...unmetReq, ...unmetOpt];
      allOk = false;
    } else if (unmetOpt.length > 0) {
      plain = 'LIMITED';
      color = chalk.yellow;
      parts = unmetOpt;
      allOk = false;
    } else {
      plain = 'OK';
      color = chalk.green;
      parts = [];
    }
    const noteStr = parts.length > 0 && row.note ? chalk.gray(`  — ${row.note}`) : '';
    console.log(
      `    ${row.name.padEnd(nameW)} ${row.kind.padEnd(6)} ${color(plain.padEnd(8))} ${parts.join(', ')}${noteStr}`,
    );
  }
  if (!allOk) {
    console.log('');
    console.log(
      chalk.gray('  Install the missing tools above and re-run `ht init` to clear the impact list.'),
    );
  }
}

async function detectInstalledEditors(
  editors: EditorTarget[],
): Promise<Map<string, boolean>> {
  const status = new Map<string, boolean>();
  for (const editor of editors) {
    const marker = expandHome(editor.markerDir);
    if (!marker) {
      status.set(editor.name, true);
    } else {
      status.set(editor.name, await dirExists(marker));
    }
  }
  return status;
}

/**
 * Config env keys that are useful as real OS environment variables (the SDK
 * paths + tool dir). PATH entries for node/java/hdc are not included here —
 * those are documented as manual PATH setup.
 *
 * The multimodal model config (HOMETRANS_MODEL_*) is included too: its canonical
 * store is the `autotest.unified_model` block, but those four fields are mirrored
 * into config.env by syncModelEnvIntoConfig so this one list is the single source
 * for both config.json's `env` block and the machine env vars. Shared by UI
 * alignment and self-test.
 */
export const MACHINE_ENV_KEYS: Array<keyof EnvParams> = [
  'DEVECO_SDK_HOME',
  'DEVECO_HOME',
  'OHOS_SDK_PATH',
  'HMS_SDK_PATH',
  'HOMETRANS_TOOL_PATH',
  'HOMETRANS_MODEL_API_KEY',
  'HOMETRANS_MODEL_NAME',
  'HOMETRANS_MODEL_BASE_URL',
];

/** Mask API-key values for display; show paths in full. */
function maskEnvValue(name: string, value: string): string {
  if (/_API_KEY$/.test(name) && value.length > 0) {
    return value.length <= 8 ? '***' : `${value.slice(0, 4)}***${value.slice(-4)}`;
  }
  return value;
}

/**
 * Show the resolved config values that would become machine environment
 * variables, then ask Y/N before writing them (Windows: setx; macOS/Linux:
 * shell rc block). Variables already present in the OS environment with the
 * exact same value are skipped — they are neither shown nor re-written, and if
 * nothing needs updating the prompt is skipped entirely. Non-interactive shells
 * skip without changing anything. Re-throws ExitPromptError so the caller can
 * abort init on Ctrl-C.
 */
async function maybePersistMachineEnv(config: HomeTransConfig): Promise<void> {
  // Refresh the mirrored HOMETRANS_MODEL_* in config.env from autotest.unified_model
  // (the Model Configuration step above just edited the latter), so config.env is
  // the single source for both config.json and the machine env vars below.
  syncModelEnvIntoConfig(config);
  const env = config.env;
  const allVars: EnvVarList = MACHINE_ENV_KEYS.map(
    (k) => [k, (env[k] ?? '').trim()] as [string, string],
  ).filter(([, value]) => value.length > 0);
  if (allVars.length === 0) return;

  // Skip variables already set in the OS environment with the same value — no
  // need to re-write them or re-ask. process.env reflects the environment this
  // process launched with, so a prior `ht init` (seen from a fresh terminal)
  // already shows up here.
  const sameValue = ([name, value]: [string, string]): boolean =>
    (process.env[name] ?? '').trim() === value;
  const alreadySet = allVars.filter(sameValue);
  const vars: EnvVarList = allVars.filter((v) => !sameValue(v));

  if (vars.length === 0) {
    console.log('');
    console.log(
      chalk.green(
        '  + Machine environment variables already set with the current values — nothing to add.',
      ),
    );
    return;
  }

  console.log('');
  console.log(chalk.blue('  Add these to your machine environment variables? Skills and MCP tools read these from the OS environment at runtime.'));
  for (const [name, value] of vars) {
    console.log(`    ${chalk.cyan(name)} = ${maskEnvValue(name, value)}`);
  }
  if (alreadySet.length > 0) {
    console.log(
      chalk.gray(
        `    (${alreadySet.length} already set with the same value — skipped: ${alreadySet
          .map(([name]) => name)
          .join(', ')})`,
      ),
    );
  }

  let confirmed: boolean;
  try {
    const answers = await inquirer.prompt<{ persist: boolean }>([
      {
        type: 'confirm',
        name: 'persist',
        message: 'Write these environment variables to this machine?',
        default: true,
      },
    ]);
    confirmed = answers.persist;
  } catch (err) {
    if (isPromptAbort(err)) throw err;
    console.log(chalk.yellow('    Non-interactive: skipped (set them manually if needed).'));
    return;
  }

  if (!confirmed) {
    console.log(
      chalk.yellow('    Skipped — no system environment variables were set.'),
    );
    console.log(
      chalk.gray(
        '    Skills/MCP tools that need these (e.g. SDK paths, API keys) will not find them\n' +
          '    automatically. Set them manually or re-run `ht init` to enable those features.',
      ),
    );
    return;
  }

  const note = await persistEnvVars(vars);
  console.log(chalk.green(`  + Environment variables ${note}`));
}

/**
 * Run `git --version`. Returns the trimmed first output line on success (exit 0),
 * or null when git is missing / exits non-zero. Used by `installGit` for
 * idempotent detection before and after auto-provisioning.
 */
function gitVersion(): string | null {
  try {
    const out = execFileSync('git', ['--version'], {
      encoding: 'utf-8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: process.platform === 'win32',
    });
    return (out ?? '').split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? '';
  } catch {
    return null;
  }
}

/**
 * Git part of the Dependency Installation step — git is required for the
 * diff-based agent precheck runs and generally assumed by npm and the skills.
 * Idempotent: `git --version` returning normally skips the install. Per-OS auto
 * provisioning:
 *   - Windows: `winget install --id Git.Git -e --source winget` when winget is
 *     on PATH; otherwise print the manual download URL.
 *   - macOS:   `brew install git` when Homebrew is on PATH; otherwise offer to
 *     install Homebrew first via its official installer, then `brew install git`.
 *     MacPorts / `xcode-select --install` are shown as fallbacks.
 *   - Linux:   print the common package-manager commands (apt / dnf / pacman)
 *     — auto-install would need sudo, which we don't want to grab silently.
 * Never throws — failures are reported and `ht init` continues. The
 * "Dependency Installation" section header is printed once by the caller.
 */
async function installGit(): Promise<void> {
  console.log(chalk.gray('  git'));

  const existing = gitVersion();
  if (existing !== null) {
    console.log(
      chalk.green(`  + git already installed (${existing || 'version unknown'}) — skipping.`),
    );
    return;
  }

  const platform = process.platform;

  if (platform === 'win32') {
    await installGitWindows();
    return;
  }
  if (platform === 'darwin') {
    await installGitMacOS();
    return;
  }
  // Linux / other Unix: print instructions only.
  console.log(chalk.yellow('  ! git not found. Install it with your distro package manager:'));
  console.log(chalk.gray('      Debian/Ubuntu:  sudo apt-get install -y git'));
  console.log(chalk.gray('      Fedora/RHEL:    sudo dnf install -y git'));
  console.log(chalk.gray('      Arch:           sudo pacman -S --noconfirm git'));
  console.log(chalk.gray('    Docs: https://git-scm.com/download/linux'));
}

/** Windows branch of installGit — uses winget when available, prints download URL otherwise. */
async function installGitWindows(): Promise<void> {
  if (!whichSync('winget')) {
    console.log(chalk.yellow('  ! git not found and winget is unavailable on this Windows host.'));
    console.log(chalk.gray('    Install Git for Windows manually: https://git-scm.com/download/win'));
    console.log(chalk.gray('    Then re-run `ht init`.'));
    return;
  }

  const cmdText = 'winget install --id Git.Git -e --source winget';
  let proceed = true;
  try {
    const answers = await inquirer.prompt<{ install: boolean }>([
      {
        type: 'confirm',
        name: 'install',
        message: `git not found. Install it now via winget?\n    ${cmdText}`,
        default: true,
      },
    ]);
    proceed = answers.install;
  } catch (err) {
    if (isPromptAbort(err)) abortInit();
    console.log(chalk.yellow('  Non-interactive: proceeding with install.'));
  }

  if (!proceed) {
    console.log(chalk.yellow('  Skipped — install later with:'));
    console.log(chalk.gray(`    ${cmdText}`));
    return;
  }

  console.log(chalk.gray(`  Running: ${cmdText} ...`));
  try {
    execFileSync(
      'winget',
      ['install', '--id', 'Git.Git', '-e', '--source', 'winget'],
      { stdio: 'inherit', timeout: 10 * 60 * 1000, shell: true },
    );
  } catch (err) {
    console.log(chalk.red(`  ! winget install failed: ${(err as Error).message}`));
    console.log(chalk.gray(`    Re-run manually: ${cmdText}`));
    console.log(chalk.gray('    Or download the installer: https://git-scm.com/download/win'));
    return;
  }

  const version = gitVersion();
  if (version !== null) {
    console.log(chalk.green(`  + git installed & verified (${version || 'version unknown'}).`));
  } else {
    console.log(chalk.yellow('  ! Installed, but `git --version` did not return successfully.'));
    console.log(chalk.gray('    Open a new terminal (PATH refresh), then verify: git --version'));
  }
}

/** macOS branch of installGit — prefers Homebrew, offers to install Homebrew first if missing. */
async function installGitMacOS(): Promise<void> {
  // Homebrew present → straight `brew install git`.
  if (whichSync('brew')) {
    await runBrewInstallGit();
    return;
  }

  // No Homebrew: offer to install it via the official installer, then brew install git.
  const brewInstallCmd =
    '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';

  console.log(
    chalk.yellow('  ! git not found and Homebrew is unavailable on this macOS host.'),
  );
  console.log(chalk.gray('    HomeTrans can install Homebrew via the official installer, then run `brew install git`.'));
  console.log(chalk.gray(`      ${brewInstallCmd}`));
  console.log(chalk.gray('    Alternatives:'));
  console.log(chalk.gray('      MacPorts:  sudo port install git   (requires MacPorts already installed)'));
  console.log(chalk.gray('      Xcode CLT: xcode-select --install  (ships Apple\'s git build)'));

  let proceed = true;
  try {
    const answers = await inquirer.prompt<{ install: boolean }>([
      {
        type: 'confirm',
        name: 'install',
        message: 'Install Homebrew now, then install git via brew?',
        default: true,
      },
    ]);
    proceed = answers.install;
  } catch (err) {
    if (isPromptAbort(err)) abortInit();
    console.log(chalk.yellow('  Non-interactive: proceeding with install.'));
  }

  if (!proceed) {
    console.log(chalk.yellow('  Skipped — install git later using one of the options above.'));
    return;
  }

  console.log(chalk.gray(`  Running: ${brewInstallCmd} ...`));
  try {
    execFileSync('/bin/bash', ['-c', `$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)`], {
      stdio: 'inherit',
      timeout: 15 * 60 * 1000,
    });
  } catch (err) {
    console.log(chalk.red(`  ! Homebrew install failed: ${(err as Error).message}`));
    console.log(chalk.gray('    Fallback: xcode-select --install   (ships Apple\'s git build)'));
    return;
  }

  if (!whichSync('brew')) {
    console.log(
      chalk.yellow('  ! Homebrew installed, but `brew` is not on PATH in this shell.'),
    );
    console.log(chalk.gray('    Open a new terminal and run: brew install git'));
    return;
  }
  await runBrewInstallGit();
}

/** `brew install git` + verification helper, shared by both Homebrew branches on macOS. */
async function runBrewInstallGit(): Promise<void> {
  const cmdText = 'brew install git';
  console.log(chalk.gray(`  Running: ${cmdText} ...`));
  try {
    execFileSync('brew', ['install', 'git'], {
      stdio: 'inherit',
      timeout: 15 * 60 * 1000,
    });
  } catch (err) {
    console.log(chalk.red(`  ! brew install git failed: ${(err as Error).message}`));
    console.log(chalk.gray('    Fallback: xcode-select --install   (ships Apple\'s git build)'));
    return;
  }

  const version = gitVersion();
  if (version !== null) {
    console.log(chalk.green(`  + git installed & verified (${version || 'version unknown'}).`));
  } else {
    console.log(chalk.yellow('  ! Installed, but `git --version` did not return successfully.'));
    console.log(chalk.gray('    Open a new terminal (PATH refresh), then verify: git --version'));
  }
}

export async function initCommand(options: { all?: boolean } = {}): Promise<void> {
  ensureChalkColor();

  const banner = figlet.textSync('HomeTrans', { font: 'Standard' });
  console.log(chalk.cyan(`\n${banner.trimEnd()}`));
  console.log(
    chalk.gray(
      '\n   Android-to-HarmonyOS skill & agent installer for AI editors\n',
    ),
  );

  const skillsRoot = resolveSkillsRoot();
  const agentsRoot = resolveAgentsRoot();
  const toolsRoot = resolveToolsRoot();

  const hasSkills = await dirExists(skillsRoot);
  const hasAgents = await dirExists(agentsRoot);

  if (!hasSkills && !hasAgents) {
    console.error(chalk.red(`  ! Neither skills/ nor agents/ found at package root.`));
    console.error(chalk.gray(`    Looked in: ${skillsRoot}`));
    console.error(chalk.gray(`               ${agentsRoot}`));
    console.error(
      chalk.gray('    Reinstall hometrans or run `npm run build` from the package root.'),
    );
    process.exitCode = 1;
    return;
  }

  // Generate an initial ~/.hometrans/config.json up front (first-use scenario):
  // loadHomeTransConfig writes a complete default file (editors + env + autotest)
  // when none exists, and saveHomeTransConfig flushes it again to be certain it is
  // on disk before any later step (e.g. Model Configuration) points the user at it.
  const configPath = getConfigPath();
  const configExisted = await pathExists(configPath);
  const config = await loadHomeTransConfig();
  await saveHomeTransConfig(config);
  console.log(
    chalk.green(
      `  ${configExisted ? 'Using' : 'Initialized'} config: ${configPath}`,
    ),
  );
  console.log('');

  const { editors } = config;
  const installedStatus = await detectInstalledEditors(editors);

  let selectedEditors: string[];

  if (options.all) {
    selectedEditors = editors.map((e) => e.name);
    console.log(chalk.blue('  --all: selecting all editors.\n'));
  } else {
    const choices = editors.map((editor) => {
      const installed = installedStatus.get(editor.name);
      const label = installed
        ? `${editor.name}  ${chalk.green('(detected)')}`
        : `${editor.name}  ${chalk.gray('(not detected)')}`;
      return {
        name: label,
        value: editor.name,
        checked: installed,
      };
    });

    try {
      const answers = await inquirer.prompt<{ selectedEditors: string[] }>([
        {
          type: 'checkbox',
          name: 'selectedEditors',
          message: 'Select editors to configure:',
          choices,
          // Append a "ctrl-c cancel" entry to the built-in key help line, reusing
          // @inquirer/checkbox's default formatting (bold key · dim action · dim
          // " • " separator):
          //   ↑↓ navigate • space select • a all • i invert • ⏎ submit • ctrl-c cancel
          theme: {
            style: {
              keysHelpTip: (keys: Array<[string, string]>) =>
                [...keys, ['ctrl-c', 'cancel'] as [string, string]]
                  .map(([key, action]) => `${chalk.bold(key)} ${chalk.dim(action)}`)
                  .join(chalk.dim(' • ')),
            },
          },
        },
      ]);
      selectedEditors = answers.selectedEditors;
    } catch (err) {
      if (isPromptAbort(err)) abortInit();
      console.log(chalk.yellow(
        '\n  Interactive selection failed. Auto-selecting all detected editors.',
      ));
      console.log(chalk.gray('  Tip: use --all to skip interactive selection.\n'));
      selectedEditors = editors
        .filter((e) => installedStatus.get(e.name))
        .map((e) => e.name);
    }
  }

  if (selectedEditors.length === 0) {
    console.log(chalk.yellow('\n  No editors selected. Nothing to do.\n'));
    return;
  }

  // --- User parameters (SDK paths) ---
  console.log('');
  console.log(chalk.blue('  Harmony SDK Configuration'));

  try {
    const answers = await inquirer.prompt<{
      DEVECO_SDK_HOME: string;
    }>([
      {
        type: 'input',
        name: 'DEVECO_SDK_HOME',
        message: 'DEVECO_SDK_HOME (DevEco Studio SDK dir):',
        default: config.env.DEVECO_SDK_HOME || undefined,
      },
    ]);
    const sdk = deriveSdkPaths(answers.DEVECO_SDK_HOME);
    config.env.DEVECO_SDK_HOME = sdk.DEVECO_SDK_HOME;
    config.env.DEVECO_HOME = sdk.DEVECO_HOME;
    config.env.OHOS_SDK_PATH = sdk.OHOS_SDK_PATH;
    config.env.HMS_SDK_PATH = sdk.HMS_SDK_PATH;
    await saveHomeTransConfig(config);

    // Echo the derived paths and validate each exists on disk; missing ones are
    // a strong signal of a typo'd DEVECO_SDK_HOME or a broken DevEco install.
    if (sdk.DEVECO_SDK_HOME) {
      const checks: Array<[string, string]> = [
        ['DEVECO_SDK_HOME', sdk.DEVECO_SDK_HOME],
        ['DEVECO_HOME', sdk.DEVECO_HOME],
        ['OHOS_SDK_PATH', sdk.OHOS_SDK_PATH],
        ['HMS_SDK_PATH', sdk.HMS_SDK_PATH],
      ];
      // Validate the derived paths on disk silently — the listing itself is not
      // printed; only a warning surfaces when one or more paths fail to resolve.
      let missingCount = 0;
      for (const [, p] of checks) {
        if (!(await dirExists(p))) missingCount++;
      }
      if (missingCount > 0) {
        console.log('');
        console.log(
          chalk.yellow(
            '  ! Check DEVECO_SDK_HOME (it should be the "sdk" folder inside your DevEco Studio install)',
          ),
        );
        console.log(
          chalk.yellow('    and re-run `ht init` after fixing it. Skills that build or'),
        );
        console.log(chalk.yellow('    review code will not work until these paths resolve.'));
      }
    }
  } catch (err) {
    if (isPromptAbort(err)) abortInit();
    console.log(chalk.yellow('  Parameter prompts skipped (non-interactive mode).'));
  }

  // Model Configuration — configure the single multimodal LLM shared by UI
  // alignment and self-test. Stored in autotest.unified_model (config.json) and
  // exported as HOMETRANS_MODEL_* env vars by maybePersistMachineEnv below.
  await promptModelConfig(config);

  // Dependency Installation — auto-provisionable dep: git (required by the
  // diff-based agent precheck). The global npm CLIs (homegraph, arkanalyzer)
  // are intentionally NOT installed here — skills resolve them on demand via
  // `npx` — and the Python hypium_mcp layer is expected to be present on the
  // user's machine. Runs before the Environment Check so the check reflects
  // anything freshly installed.
  console.log('');
  console.log(chalk.cyan('  Dependency Installation'));

  // git first — required by the diff-based agent precheck and by some npm-install-g flows.
  try {
    await installGit();
  } catch (err) {
    if (isPromptAbort(err)) abortInit();
    console.log(chalk.yellow(`  ! git install skipped: ${(err as Error).message}`));
  }

  // Detect external tools (adb / hdc / java + DevEco) and report
  // which skills/agents are impacted by anything missing.
  try {
    await runEnvironmentCheck(config.env);
  } catch (err) {
    console.log(chalk.yellow(`  ! environment check skipped: ${(err as Error).message}`));
  }

  // Copy bundled tools/ into ~/.hometrans/tools and record env.HOMETRANS_TOOL_PATH.
  // self_test_runner.py (under the installed tools dir) reads the autotest
  // config from ~/.hometrans/config.json at run time — see promptModelConfig.
  try {
    await installTools(toolsRoot, config);
  } catch (err) {
    console.log(chalk.red(`  ! tools copy: ${(err as Error).message}`));
  }

  // (The autotest.unified_model block in config.json was already configured by
  // the Model Configuration step above; self_test_runner.py reads it at run time
  // and the UI-alignment phone-agent reads the exported HOMETRANS_MODEL_* vars.)

  // Offer to persist the resolved config values as real OS environment
  // variables (Windows: setx; macOS/Linux: shell rc block). Shows what will be
  // written and asks Y/N first; runs after HOMETRANS_TOOL_PATH is finalized above.
  try {
    await maybePersistMachineEnv(config);
  } catch (err) {
    if (isPromptAbort(err)) abortInit();
    console.log(chalk.red(`  ! environment variables: ${(err as Error).message}`));
  }

  console.log('');

  const editorsToSetup = editors.filter((e) => selectedEditors.includes(e.name));
  const result: InitResult = { configured: [], skipped: [], errors: [] };

  for (const editor of editorsToSetup) {
    console.log(chalk.cyan(`  Configuring ${editor.name}...`));
    await installForEditor(editor, skillsRoot, agentsRoot, result);
  }

  console.log('');

  if (result.configured.length > 0) {
    console.log(chalk.green('  Configured:'));
    for (const name of result.configured) console.log(chalk.green(`    + ${name}`));
  }
  if (result.skipped.length > 0) {
    console.log('');
    console.log(chalk.yellow('  Skipped:'));
    for (const name of result.skipped) console.log(chalk.yellow(`    - ${name}`));
  }
  if (result.errors.length > 0) {
    console.log('');
    console.log(chalk.red('  Errors:'));
    for (const err of result.errors) console.log(chalk.red(`    ! ${err}`));
  }

  console.log('');
  console.log(chalk.gray(`  Source skills: ${skillsRoot}`));
  console.log(chalk.gray(`  Source agents: ${agentsRoot}`));
  console.log('');

  if (result.configured.length === 0 && result.errors.length === 0) {
    console.log(
      chalk.yellow(
        '  No editors were configured. Make sure the selected editors are installed,',
      ),
    );
    console.log(chalk.yellow('  then re-run `ht init`.'));
  } else {
    console.log(
      chalk.green('  Done. Re-open your editor for the new skills/agents to be picked up.'),
    );
  }
  console.log('');
}
