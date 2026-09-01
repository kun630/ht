/**
 * AutoTest config loader — TS port of `self_test_runner.py:load_autotest_config`
 * and `materialize_config` (lines 408–538).
 *
 * Resolution chain (matches Python exactly):
 *   1. Explicit `--config <path>` (caller passes through)
 *   2. `HOMETRANS_CONFIG` env var
 *   3. `HOMETRANS_TOOL_PATH` reversed into `<toolPath>/../config.json`
 *      (i.e. `<parent of test-tools>/config.json` — kept for parity, though
 *      in practice this rarely matches the real `~/.hometrans/config.json`)
 *   4. Default `~/.hometrans/config.json`
 *
 * Then applies the standard model-key overlay:
 *   - `HOMETRANS_MODEL_API_KEY` overrides
 *     `unified_model.api_key` and any `execute_model`/`decision_model` api_key
 *     in layered mode.
 *   - `HOMETRANS_MODEL_NAME` / `HOMETRANS_MODEL_BASE_URL` override the same
 *     fields on `unified_model` only (matches Python).
 *   - `provider` is never taken from env (always config.json, default openai).
 *
 * Validates every model endpoint has a real api_key (placeholder = missing).
 * Defaults `agent_mode` to "single" when absent.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  expandHome,
  getConfigPath,
  isPlaceholderApiKey,
} from '../../cli/config-store.js';

export const API_KEY_PLACEHOLDER = 'YOUR_API_KEY_HERE';
export const DEFAULT_AGENT_MODE = 'single';

const MODEL_KEYS = ['unified_model', 'execute_model', 'decision_model'] as const;

/** A model endpoint block (one of unified/execute/decision). */
export interface AutotestModel {
  name?: string;
  base_url?: string;
  api_key?: string;
  provider?: string;
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
  [k: string]: unknown;
}

/** Shape of the `autotest` block inside `~/.hometrans/config.json`. */
export interface AutotestConfigBlock {
  unified_model?: AutotestModel;
  execute_model?: AutotestModel;
  decision_model?: AutotestModel;
  device?: Record<string, unknown>;
  agent?: Record<string, unknown>;
  agent_mode?: string;
  [k: string]: unknown;
}

export class AutotestConfigError extends Error {}

/**
 * Locate the config file path following the documented precedence chain.
 * `explicit` (from `--config`) wins; then env; then default.
 */
export function findHometransConfig(explicit?: string): string {
  if (explicit) return path.resolve(expandHome(explicit));
  const envCfg = process.env.HOMETRANS_CONFIG;
  if (envCfg) return path.resolve(expandHome(envCfg));
  const toolPath = process.env.HOMETRANS_TOOL_PATH;
  if (toolPath) {
    const cand = path.resolve(expandHome(toolPath), '..', 'config.json');
    if (fs.existsSync(cand)) return cand;
  }
  return getConfigPath();
}

/** Iterate over the model endpoints that actually exist in the block. */
function* modelDicts(block: AutotestConfigBlock): Generator<[string, AutotestModel]> {
  for (const key of MODEL_KEYS) {
    const m = block[key];
    if (m && typeof m === 'object') yield [key, m];
  }
}

/**
 * Load + validate the autotest block. Throws `AutotestConfigError` with a
 * human-readable message on any failure (file missing / block missing /
 * api_key still placeholder). The returned block has `agent_mode` defaulted
 * to "single" and env-var overlays applied.
 */
export function loadAutotestConfig(explicit?: string): AutotestConfigBlock {
  const configPath = findHometransConfig(explicit);
  if (!fs.existsSync(configPath)) {
    throw new AutotestConfigError(
      `未找到 HomeTrans 配置文件: ${configPath}\n` +
        `请先运行 \`ht init\` 生成 ~/.hometrans/config.json（其中包含 autotest 配置）。`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (e) {
    throw new AutotestConfigError(
      `无法解析配置文件 ${configPath}: ${(e as Error).message}`,
    );
  }

  const autotest = (parsed as { autotest?: AutotestConfigBlock })?.autotest;
  if (!autotest || typeof autotest !== 'object') {
    throw new AutotestConfigError(
      `配置文件 ${configPath} 缺少 \`autotest\` 配置。请运行 \`ht init\` 重新生成。`,
    );
  }

  // Deep copy so we never mutate the in-memory parsed object.
  const block: AutotestConfigBlock = JSON.parse(JSON.stringify(autotest));

  // --- Env var overlay (env wins over config.json) -----------------------
  const envApiKey = process.env.HOMETRANS_MODEL_API_KEY?.trim() || '';
  const envName = process.env.HOMETRANS_MODEL_NAME?.trim() || '';
  const envBaseUrl = process.env.HOMETRANS_MODEL_BASE_URL?.trim() || '';

  if (block.unified_model) {
    if (envApiKey) block.unified_model.api_key = envApiKey;
    if (envName) block.unified_model.name = envName;
    if (envBaseUrl) block.unified_model.base_url = envBaseUrl;
  }
  // api_key is shared across all endpoints when env provides it.
  if (envApiKey) {
    for (const [, m] of modelDicts(block)) m.api_key = envApiKey;
  }

  // --- Validate: every endpoint must have a real api_key -----------------
  const missing: string[] = [];
  const endpoints = [...modelDicts(block)];
  if (endpoints.length === 0) {
    throw new AutotestConfigError(
      `配置文件 ${configPath} 的 autotest 未定义任何模型端点` +
        `（unified_model / execute_model / decision_model）。`,
    );
  }
  for (const [name, m] of endpoints) {
    const cur = (m.api_key ?? '').trim();
    if (!cur || cur === API_KEY_PLACEHOLDER || isPlaceholderApiKey(cur)) {
      missing.push(`${name}.api_key`);
    }
  }
  if (missing.length > 0) {
    throw new AutotestConfigError(
      `autotest 配置中以下 api_key 仍为占位符/空：${missing.join(', ')}。\n` +
        `请在 ${configPath} 的 autotest 配置里填入真实 api_key，` +
        `或设置 OS 环境变量 HOMETRANS_MODEL_API_KEY 后重试（可运行 \`ht init\` 一并配置）。`,
    );
  }

  // Default agent_mode = single (matches Python `setdefault`).
  if (!block.agent_mode) block.agent_mode = DEFAULT_AGENT_MODE;

  return block;
}
