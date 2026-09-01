/**
 * Self-test input validation gates — TS ports of the `uv run python -c "..."`
 * one-liners that previously lived inline in `agents/self-tester.md`.
 *
 * Folding them here removes a cold Python+uv start per check (5 per run) and
 * gives the logic a single, typed, testable home. Each function is pure and
 * returns `{ ok, message }`; the CLI layer prints `message` to stdout on
 * success or stderr+exit(1) on failure, matching the prompt's `… && echo OK`
 * expectation. No stdout-JSON contract applies to these gates (unlike
 * run/status/kill) — they are simple human-readable pass/fail checks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { autotestDir } from './paths.js';
import { loadAutotestConfig, AutotestConfigError } from './config.js';

export interface CheckResult {
  ok: boolean;
  message: string;
}

/**
 * `hap_path` is a comma-separated list of files/dirs — each entry a
 * `.hap`/`.hsp` file or a directory. Every entry must exist and, across all
 * entries, at least one `.hap` (the entry package) must be present.
 * (Replaces self-tester.md T1's hap validation one-liner.)
 */
export function checkHap(hapArg: string): CheckResult {
  const parts = hapArg
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return { ok: false, message: 'hap_path empty' };

  for (const p of parts) {
    if (!fs.existsSync(p)) return { ok: false, message: `path not found: ${p}` };
  }

  const haps: string[] = [];
  for (const p of parts) {
    const names = fs.statSync(p).isDirectory() ? fs.readdirSync(p) : [path.basename(p)];
    for (const n of names) {
      if (n.toLowerCase().endsWith('.hap')) haps.push(n);
    }
  }
  if (haps.length === 0) {
    return { ok: false, message: 'no entry .hap found across hap_path entries' };
  }
  return { ok: true, message: 'OK' };
}

/**
 * `setup=false` precondition: both JSONs must parse, `testcases.json` must be a
 * non-empty array, and `app-metadata.json` must carry the required keys.
 * (Replaces self-tester.md T1's setup=false JSON check one-liner.)
 */
export function checkInputs(testcasesPath: string, metadataPath: string): CheckResult {
  let t: unknown;
  try {
    t = JSON.parse(fs.readFileSync(testcasesPath, 'utf-8'));
  } catch (e) {
    return { ok: false, message: `testcases.json failed to parse: ${(e as Error).message}` };
  }
  if (!Array.isArray(t) || t.length === 0) {
    return { ok: false, message: 'testcases.json empty or not a list' };
  }

  let m: unknown;
  try {
    m = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
  } catch (e) {
    return { ok: false, message: `app-metadata.json failed to parse: ${(e as Error).message}` };
  }
  // A JSON primitive/array has no keys → treat as missing fields (avoids the
  // `in` operator throwing a TypeError on a non-object).
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    return { ok: false, message: 'app-metadata.json missing required fields' };
  }
  const mo = m as Record<string, unknown>;
  for (const k of ['bundle_name', 'app_name', 'project_root']) {
    if (!(k in mo)) return { ok: false, message: 'app-metadata.json missing required fields' };
  }
  return { ok: true, message: 'OK' };
}

/**
 * `[PRE]` cases must occupy a contiguous block starting at index 0 in
 * `testcases.json`. Run only when pre-cases were extracted.
 * (Replaces self-tester.md S5's `[PRE]` ordering one-liner.)
 */
export function checkPre(testcasesPath: string): CheckResult {
  let d: unknown;
  try {
    d = JSON.parse(fs.readFileSync(testcasesPath, 'utf-8'));
  } catch (e) {
    return { ok: false, message: `testcases.json failed to parse: ${(e as Error).message}` };
  }
  if (!Array.isArray(d)) return { ok: false, message: 'testcases.json not a list' };

  const pre: number[] = [];
  for (let i = 0; i < d.length; i++) {
    const name = (d[i] as { case_name?: unknown })?.case_name;
    // Parity with the original: a case lacking a string `case_name` is a
    // malformed testcases.json and must fail hard (Python raised KeyError).
    if (typeof name !== 'string') {
      return { ok: false, message: `testcases.json entry at index ${i} missing string case_name` };
    }
    if (name.startsWith('[PRE] ')) pre.push(i);
  }
  const contiguous = pre.every((v, idx) => v === idx);
  if (!contiguous) {
    return {
      ok: false,
      message: `[PRE] entries must be contiguous from index 0, got ${JSON.stringify(pre)}`,
    };
  }
  return { ok: true, message: `OK: ${pre.length} [PRE] entries at front` };
}

/**
 * The multimodal model api_key must be resolvable along the standard chain
 * (env `HOMETRANS_MODEL_API_KEY` → `~/.hometrans/config.json` autotest block).
 * Delegates entirely to `loadAutotestConfig`, which applies the same env overlay
 * + placeholder validation the runner uses at run time.
 * (Replaces self-tester.md T4's api_key config one-liner.)
 */
export function checkConfig(): CheckResult {
  try {
    loadAutotestConfig();
    return { ok: true, message: 'OK' };
  } catch (e) {
    const msg = e instanceof AutotestConfigError ? e.message : (e as Error).message;
    return { ok: false, message: msg };
  }
}

/**
 * Resolve the `test-tools/autotest` directory via the canonical `autotestDir()`
 * chain (env `HOMETRANS_TOOL_PATH` → config.json → tools dir → source-tree
 * walk-up). If that path does not exist, optionally walk up from `fromDir`
 * (the sub-agent's `<output_path>`) for a sibling `test-tools/autotest` (or the
 * legacy `agents/test-tools/autotest`). Prints the resolved dir on success.
 * (Replaces self-tester.md's AutoTest Directory Locator bash tiers.)
 */
export function resolveDir(fromDir?: string): CheckResult {
  const dir = autotestDir();
  if (fs.existsSync(dir)) return { ok: true, message: dir };

  if (fromDir) {
    let d = path.resolve(fromDir);
    for (let i = 0; i < 20 && d; i++) {
      for (const probe of [
        path.join(d, 'test-tools', 'autotest'),
        path.join(d, 'agents', 'test-tools', 'autotest'),
      ]) {
        if (fs.existsSync(probe)) return { ok: true, message: probe };
      }
      const parent = path.dirname(d);
      if (parent === d) break;
      d = parent;
    }
  }
  return {
    ok: false,
    message: `AutoTest directory not found from HOMETRANS_TOOL_PATH env var or output_path (resolved ${dir})`,
  };
}
