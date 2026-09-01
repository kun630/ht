#!/usr/bin/env node

import { Command } from 'commander';
import { createRequire } from 'node:module';
import chalk from 'chalk';
import { initCommand } from './init.js';
import { configCommand } from './config.js';
import { uninstallCommand } from './uninstall.js';
import { autotestCommand } from './autotest.js';

const _require = createRequire(import.meta.url);
const pkg = _require('../../package.json') as { version: string };

/**
 * Global Ctrl-C safety net.
 *
 * inquirer intercepts Ctrl-C as a keypress *inside* a prompt (raw mode) and the
 * per-command catches print a tailored "Cancelled" notice there. But Ctrl-C
 * pressed *outside* a prompt — e.g. while `init` is copying files or `uninstall`
 * is deleting — arrives as an OS SIGINT, which Node would otherwise terminate on
 * silently. This handler guarantees a cancel notice in that case too.
 *
 */
let interrupted = false;
function onSigint(): void {
  if (interrupted) process.exit(130);
  interrupted = true;
  console.log(chalk.yellow('\n  Cancelled by Ctrl-C. No further changes will be made.\n'));
  process.exit(130);
}
process.on('SIGINT', onSigint);

const program = new Command();

program
  .name('hometrans')
  .description(
    'HomeTrans installer — distribute Android-to-HarmonyOS skills and agents into AI editors',
  )
  .version(pkg.version)
  // Let `autotest` forward flags (e.g. --testcases) to the underlying tool
  // instead of parsing them here. Paired with passThroughOptions() below.
  .enablePositionalOptions();

program
  .command('init')
  .description(
    'Initialize HomeTrans — select editors and install skills and agents',
  )
  .option('-a, --all', 'Skip interactive selection and configure all editors')
  .action(async (opts: { all?: boolean }) => {
    await initCommand(opts);
  });

program
  .command('config')
  .description(
    'Show the editors.json path and content (~/.hometrans/editors.json). Edit the file directly to customize editors, then re-run `ht init`.',
  )
  .action(async () => {
    await configCommand();
  });

program
  .command('uninstall')
  .description(
    'Remove all hometrans skills and agents from configured editors',
  )
  .action(async () => {
    await uninstallCommand();
  });

program
  .command('autotest')
  .description(
    'Run a bundled AutoTest tool: testcases | report | selftest. All following ' +
      'arguments are forwarded verbatim (e.g. `ht autotest selftest run --testcases ...`).',
  )
  .argument('<tool>', 'which tool to run: testcases | report | selftest')
  .argument('[args...]', 'arguments forwarded verbatim to the tool')
  .allowUnknownOption()
  .passThroughOptions()
  .action((tool: string, args: string[]) => {
    autotestCommand(tool, args);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
