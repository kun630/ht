/**
 * `ht autotest <tool> [args...]` — thin passthrough to the compiled AutoTest
 * CLI tools that ship alongside this CLI under `dist/test-tools/autotest/`.
 *
 * Why this exists: the tools are plain `node <file>.js` commander CLIs, so a
 * caller must know the package install root to invoke them. Rather than have
 * each caller (the `self-tester` agent) re-derive that root by chasing the
 * global `ht` bin's symlink / Windows shim, we expose the tools through `ht`
 * itself — which npm already puts on PATH. The tool files sit at a fixed path
 * relative to THIS module, so resolution is a single `path.resolve`.
 *
 * The child runs as a separate `node` process with inherited stdio and its exit
 * code propagated, so each tool's own commander parsing + `process.exit`
 * contract (including the strict stdout-JSON protocol) is preserved exactly as
 * when the tool is invoked directly.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Public tool aliases → compiled file name under dist/test-tools/autotest/. */
const TOOLS: Record<string, string> = {
  testcases: 'testcases-tool.js',
  report: 'report-tool.js',
  selftest: 'self-test-runner.js',
};

export function autotestCommand(tool: string, args: string[]): void {
  const file = TOOLS[tool];
  if (!file) {
    console.error(
      `Unknown autotest tool '${tool}'. Expected one of: ${Object.keys(TOOLS).join(', ')}.`,
    );
    process.exit(2);
  }

  // This module compiles to dist/cli/autotest.js; the tools live at
  // dist/test-tools/autotest/<file>. Same relative layout in the source tree.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const toolPath = path.resolve(here, '..', 'test-tools', 'autotest', file);

  const child = spawn(process.execPath, [toolPath, ...args], { stdio: 'inherit' });
  child.on('error', (e: Error) => {
    console.error(`Failed to launch autotest tool ${file}: ${e.message}`);
    process.exit(1);
  });
  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    // Mirror the child's termination: forward a fatal signal, else its code.
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}
