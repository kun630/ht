/**
 * Shared path resolution for the AutoTest CLI tools
 * (testcases-tool / report-tool / self-test-runner TS ports).
 *
 * Replaces Python's `SCRIPT_DIR = Path(__file__).resolve().parent` and the
 * `~/.hometrans/config.json` + `HOMETRANS_TOOL_PATH` autotest-dir resolution
 * chain that lived at the top of `self_test_runner.py`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome, getToolsDir, readConfigEnvFieldSync } from '../../cli/config-store.js';
/**
 * Directory of the running JS file. Mirrors Python's `Path(__file__).parent`.
 * Resolves to the compiled `dist/test-tools/autotest/` at runtime; tests can
 * override via `HOMETRANS_AUTOTEST_DIR` env var to point at source tree.
 */
export function autotestDir() {
    const override = process.env.HOMETRANS_AUTOTEST_DIR;
    if (override)
        return path.resolve(expandHome(override));
    // `config-store.ts` exposes `getToolsDir()` = `~/.hometrans/tools` (where
    // `ht init` copies the shipped tools/ tree). The autotest subdir inside it
    // is the canonical runtime location matching `HOMETRANS_TOOL_PATH/test-tools/autotest`.
    const toolPath = process.env.HOMETRANS_TOOL_PATH ||
        // Read from config.json env field as a middle-tier fallback (matches the
        // Python `_find_hometrans_config` precedence: explicit > env > config > default).
        readConfigEnvFieldSync('HOMETRANS_TOOL_PATH') ||
        getToolsDir();
    const candidate = path.join(toolPath, 'test-tools', 'autotest');
    if (fs.existsSync(candidate))
        return candidate;
    // Fall back to the source-tree layout (dev mode): repo/tools/test-tools/autotest.
    // Walk up from this module's location until we find `tools/test-tools/autotest`.
    const here = path.dirname(fileURLToPath(import.meta.url));
    let dir = here;
    for (let i = 0; i < 10 && dir; i++) {
        const probe = path.join(dir, 'tools', 'test-tools', 'autotest');
        if (fs.existsSync(probe))
            return probe;
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return candidate; // return the canonical path even if absent; caller will error clearly
}
