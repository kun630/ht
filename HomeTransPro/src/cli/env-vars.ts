/**
 * Persist HomeTrans config values as real OS environment variables, so tools,
 * shells and skills can read them straight from the environment (not only from
 * ~/.hometrans/config.json).
 *
 * Cross-platform:
 *   - Windows: `setx NAME "VALUE"` — writes to the per-user environment (HKCU);
 *     visible in newly opened terminals.
 *   - macOS / Linux: a marked, idempotent block of `export NAME="VALUE"` lines
 *     appended to the user's shell rc file (~/.zshrc / ~/.bashrc / ~/.profile).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { escapeRegExp } from '../utils/regex.js';

const BLOCK_BEGIN = '# >>> hometrans env >>>';
const BLOCK_END = '# <<< hometrans env <<<';

/** Ordered (name, value) pairs to persist. */
export type EnvVarList = Array<[string, string]>;

/** Pick the shell rc file to write exports into, based on $SHELL. */
export function unixProfilePath(homeDir: string, shell: string): string {
  if (shell.includes('zsh')) return path.join(homeDir, '.zshrc');
  if (shell.includes('bash')) return path.join(homeDir, '.bashrc');
  return path.join(homeDir, '.profile');
}

/** Build the managed export block for POSIX shells. */
export function buildUnixBlock(vars: EnvVarList): string {
  const lines = vars.map(
    ([name, value]) => `export ${name}="${value.replace(/(["\\$`])/g, '\\$1')}"`,
  );
  return [BLOCK_BEGIN, ...lines, BLOCK_END].join('\n');
}

/** Insert or replace the marked block in `content`, returning the new content. */
export function upsertBlock(content: string, block: string): string {
  const re = new RegExp(
    `${escapeRegExp(BLOCK_BEGIN)}[\\s\\S]*?${escapeRegExp(BLOCK_END)}`,
  );
  if (re.test(content)) return content.replace(re, block);
  const trimmed = content.replace(/\s*$/, '');
  return (trimmed ? `${trimmed}\n\n` : '') + `${block}\n`;
}

/**
 * Strip the managed hometrans block (including surrounding blank lines) from
 * `content`. Returns the new content and whether anything was removed.
 */
export function stripBlock(content: string): { content: string; changed: boolean } {
  const re = new RegExp(
    `\\n*${escapeRegExp(BLOCK_BEGIN)}[\\s\\S]*?${escapeRegExp(BLOCK_END)}\\n*`,
  );
  if (!re.test(content)) return { content, changed: false };
  const next = content.replace(re, '\n').replace(/\n{3,}/g, '\n\n');
  return { content: next, changed: true };
}

async function persistUnix(vars: EnvVarList): Promise<string> {
  const profile = unixProfilePath(os.homedir(), process.env.SHELL ?? '');
  let content = '';
  try {
    content = await fs.readFile(profile, 'utf-8');
  } catch {
    content = '';
  }
  await fs.writeFile(profile, upsertBlock(content, buildUnixBlock(vars)), 'utf-8');
  return profile;
}

function persistWindows(vars: EnvVarList): void {
  for (const [name, value] of vars) {
    // No shell: each value is passed as a single argv, so spaces are safe.
    execFileSync('setx', [name, value], { stdio: ['ignore', 'ignore', 'ignore'] });
  }
}

/**
 * Persist `vars` to the machine's per-user environment. Returns a short note
 * describing where they were written and how to activate them.
 */
export async function persistEnvVars(vars: EnvVarList): Promise<string> {
  if (vars.length === 0) return 'no values to set';
  if (process.platform === 'win32') {
    persistWindows(vars);
    return 'written to the Windows user environment (setx) — open a new terminal to use them';
  }
  const profile = await persistUnix(vars);
  return `written to ${profile} — run \`source ${profile}\` or open a new terminal to use them`;
}

function removeWindows(names: string[]): number {
  let removed = 0;
  for (const name of names) {
    try {
      // Delete the value from the per-user environment (HKCU\Environment),
      // mirroring how `setx` writes it. Missing values throw — ignore those.
      execFileSync('reg', ['delete', 'HKCU\\Environment', '/v', name, '/f'], {
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      removed++;
    } catch {
      // value wasn't present — nothing to remove
    }
  }
  return removed;
}

/**
 * Remove previously persisted HomeTrans env vars from the machine.
 *   - Windows: `reg delete HKCU\Environment /v NAME /f` for each name.
 *   - macOS / Linux: strip the marked export block from the shell rc file
 *     (the `names` are ignored — the whole managed block is removed).
 * Returns a short note describing what happened.
 */
export async function removeEnvVars(names: string[]): Promise<string> {
  if (process.platform === 'win32') {
    const removed = removeWindows(names);
    return removed > 0
      ? `removed ${removed} variable(s) from the Windows user environment — open a new terminal to refresh`
      : 'no HomeTrans variables found in the Windows user environment';
  }
  const profile = unixProfilePath(os.homedir(), process.env.SHELL ?? '');
  let content: string;
  try {
    content = await fs.readFile(profile, 'utf-8');
  } catch {
    return 'no shell profile found — nothing to remove';
  }
  const { content: next, changed } = stripBlock(content);
  if (!changed) return `no HomeTrans export block found in ${profile}`;
  await fs.writeFile(profile, next, 'utf-8');
  return `removed the HomeTrans export block from ${profile} — open a new terminal to refresh`;
}
