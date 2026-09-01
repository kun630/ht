#!/usr/bin/env node
/**
 * Build hometrans:
 *   1. Compile TypeScript (src/ → dist/)
 *   2. Make dist/cli/index.js executable
 *
 * Skills under `skills/` are NOT touched at build time — they ship as-is
 * via the `files` field in package.json (same pattern as gitnexus).
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const tscBin =
  process.platform === 'win32'
    ? path.join('node_modules', '.bin', 'tsc.cmd')
    : path.join('node_modules', '.bin', 'tsc');

const tscPath = path.join(ROOT, tscBin);
if (!fs.existsSync(tscPath)) {
  console.error(
    '[build] ERROR: tsc not found at ' +
      tscBin +
      '. Dev dependencies are not installed — run `npm install` before building or publishing.\n' +
      '[build] Aborting so we never publish a package without a compiled dist/.',
  );
  process.exit(1);
}

console.log('[build] compiling TypeScript…');
execSync(tscBin, { cwd: ROOT, stdio: 'inherit', timeout: 120_000 });

const cliEntry = path.join(ROOT, 'dist', 'cli', 'index.js');
if (!fs.existsSync(cliEntry)) {
  console.error(
    '[build] ERROR: expected output dist/cli/index.js was not produced. ' +
      'Refusing to continue — a package without dist/ would have a broken `ht`/`hometrans` bin.',
  );
  process.exit(1);
}
fs.chmodSync(cliEntry, 0o755);
console.log('[build] chmod +x dist/cli/index.js');

console.log('[build] done.');
