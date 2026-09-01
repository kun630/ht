/**
 * 全局配置存储：~/.hometrans/config.json
 *
 * 当前包含 editors 配置（Claude Code / Cursor / OpenCode / DevEco Code / Codex / CodeBuddy），后续可扩展
 * 其它顶层字段。首次 setup 时若文件不存在则写入默认值；之后用户可手动编辑。
 * `ht config` 只读不改。
 */
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export interface EditorTarget {
  name: string;
  /** editor 是否已安装的判定目录。空字符串表示跳过检测，永远安装。 */
  markerDir: string;
  skillsDir: string;
  agentsDir: string;
  /**
   * OpenCode 系编辑器（OpenCode / DevEco Code）的 agent frontmatter 只接受
   * 十六进制 `color:`，安装 agent 时需要把颜色名映射成 hex。其余编辑器为 false。
   */
  hexAgentColor?: boolean;
}

export interface EnvParams {
  /**
   * SDK 路径单一输入源：DevEco 的 sdk 目录，如 "D:/DevEco Studio/sdk"。
   * `ht init` 只询问这一个，其余三个（DEVECO_HOME / OHOS_SDK_PATH /
   * HMS_SDK_PATH）由它派生：
   *   DEVECO_HOME   = <DEVECO_SDK_HOME 的父目录>
   *   OHOS_SDK_PATH = <DEVECO_SDK_HOME>/default/openharmony/ets
   *   HMS_SDK_PATH  = <DEVECO_SDK_HOME>/default/hms/ets
   */
  DEVECO_SDK_HOME: string;
  /** DevEco Studio 安装根目录（含 tools/node、tools/hvigor、tools/ohpm）。 */
  DEVECO_HOME: string;
  OHOS_SDK_PATH: string;
  HMS_SDK_PATH: string;
  /** 拷贝到 ~/.hometrans/tools 后的绝对路径，由 `ht init` 写入。 */
  HOMETRANS_TOOL_PATH: string;
  /**
   * 统一多模态模型字段，从 `autotest.unified_model` 派生镜像而来（事实来源仍是
   * unified_model）。存进 env 是为了让 config.json 的 `env` 块与 `ht init` 实际写入
   * 机器环境变量的集合一致；由 syncModelEnvIntoConfig 维护，请勿手改。
   * provider 不导出为环境变量（默认 openai，仅存于 unified_model）。
   */
  HOMETRANS_MODEL_API_KEY: string;
  HOMETRANS_MODEL_NAME: string;
  HOMETRANS_MODEL_BASE_URL: string;
}

/** 由 DEVECO_SDK_HOME 派生其余三个 SDK 相关路径。输入为空时全部返回空串。 */
export function deriveSdkPaths(devecoSdkHome: string): {
  DEVECO_SDK_HOME: string;
  DEVECO_HOME: string;
  OHOS_SDK_PATH: string;
  HMS_SDK_PATH: string;
} {
  const home = devecoSdkHome.trim().replace(/[\\/]+$/, '');
  if (!home) {
    return { DEVECO_SDK_HOME: '', DEVECO_HOME: '', OHOS_SDK_PATH: '', HMS_SDK_PATH: '' };
  }
  return {
    DEVECO_SDK_HOME: home,
    DEVECO_HOME: path.dirname(home),
    OHOS_SDK_PATH: path.join(home, 'default', 'openharmony', 'ets'),
    HMS_SDK_PATH: path.join(home, 'default', 'hms', 'ets'),
  };
}

/**
 * 旧配置迁移：从 OHOS_SDK_PATH（…/sdk/default/openharmony/ets）反推
 * DEVECO_SDK_HOME（…/sdk）。HMS 同理。匹配不上返回 ''。
 */
export function sdkHomeFromLegacyPaths(env: Partial<EnvParams>): string {
  const tryStrip = (p: string | undefined, suffix: string[]): string => {
    if (!p) return '';
    const norm = p.replace(/[\\/]+$/, '').split(/[\\/]/);
    if (norm.length <= suffix.length) return '';
    const tail = norm.slice(-suffix.length).map((s) => s.toLowerCase());
    if (tail.join('/') !== suffix.join('/')) return '';
    return norm.slice(0, -suffix.length).join(path.sep);
  };
  return (
    tryStrip(env.OHOS_SDK_PATH, ['default', 'openharmony', 'ets']) ||
    tryStrip(env.HMS_SDK_PATH, ['default', 'hms', 'ets'])
  );
}

/** 一个模型端点配置（单层模式的 unified_model，或双层模式的 execute/decision_model）。 */
export interface AutotestModel {
  name: string;
  base_url: string;
  api_key: string;
  provider: string;
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
}

/**
 * AutoTest 自测配置：从 ~/.hometrans/config.json 的 `autotest` 字段读取，由
 * self-test-runner.js 在运行时映射成 AUTOTEST_* 环境变量传给 batch-launcher.js
 * （new AutoTestAgent 构造器）。默认单层模式（仅 unified_model）。
 */
export interface AutotestConfig {
  unified_model: AutotestModel;
  device: {
    device_sn: string | null;
    ip: string;
    port: number;
    device_log_level: string;
  };
  agent: {
    max_steps: number;
    verbose: boolean;
    lang: string;
    enable_preprocess: boolean;
    debug_mode: string | null;
  };
}

export interface HomeTransConfig {
  editors: EditorTarget[];
  env: EnvParams;
  autotest: AutotestConfig;
}

export function getConfigDir(): string {
  return path.join(os.homedir(), '.hometrans');
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), 'config.json');
}

/** 工具目录：~/.hometrans/tools，`ht init` 把打包的 tools/ 拷贝到此。 */
export function getToolsDir(): string {
  return path.join(getConfigDir(), 'tools');
}

/**
 * 最佳努力地「同步」读取 ~/.hometrans/config.json 中某个 `env.*` 字段，供运行时按
 * 统一链路「环境变量 → config.json → 询问用户」做中间一层回落。
 * 读不到 / 解析失败 / 字段不是字符串时返回 ''（绝不抛错，调用方继续走下一层）。
 */
export function readConfigEnvFieldSync(key: keyof EnvParams): string {
  try {
    const raw = readFileSync(getConfigPath(), 'utf-8');
    const parsed = JSON.parse(raw) as { env?: Record<string, unknown> };
    const v = parsed?.env?.[key];
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/**
 * 最佳努力地「同步」读取统一多模态模型字段（autotest.unified_model.*）。
 * 字段名取 'api_key' | 'name' | 'base_url' | 'provider'。读不到返回 ''。
 */
export function readConfigModelFieldSync(
  field: 'api_key' | 'name' | 'base_url' | 'provider',
): string {
  try {
    const raw = readFileSync(getConfigPath(), 'utf-8');
    const parsed = JSON.parse(raw) as {
      autotest?: { unified_model?: Record<string, unknown> };
    };
    const v = parsed?.autotest?.unified_model?.[field];
    if (typeof v !== 'string') return '';
    // A placeholder api_key counts as "not set" so callers fall through to ask.
    if (field === 'api_key' && isPlaceholderApiKey(v)) return '';
    return v;
  } catch {
    return '';
  }
}

/** 把 ~/foo 展开为 $HOME/foo；非 ~ 开头原样返回。 */
export function expandHome(p: string): string {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function defaultEditors(): EditorTarget[] {
  return [
    {
      name: 'Claude Code',
      markerDir: '~/.claude',
      skillsDir: '~/.claude/skills',
      agentsDir: '~/.claude/agents',
    },
    {
      name: 'Cursor',
      markerDir: '~/.cursor',
      skillsDir: '~/.cursor/skills',
      agentsDir: '~/.cursor/agents',
    },
    {
      name: 'OpenCode',
      markerDir: '~/.config/opencode',
      skillsDir: '~/.config/opencode/skills',
      agentsDir: '~/.config/opencode/agents',
      hexAgentColor: true,
    },
    {
      // DevEco Code 基于 OpenCode 构建，沿用同一套部署方式：~/.config/deveco/
      // 下的 skills / agents 目录。
      name: 'DevEco Code',
      markerDir: '~/.config/deveco',
      skillsDir: '~/.config/deveco/skills',
      agentsDir: '~/.config/deveco/agents',
      hexAgentColor: true,
    },
    {
      // Codex（OpenAI）：与其余 editor 同构，skills / agents 统一放在
      // ~/.codex/ 根目录下。
      name: 'Codex',
      markerDir: '~/.codex',
      skillsDir: '~/.codex/skills',
      agentsDir: '~/.codex/agents',
    },
    {
      // CodeBuddy（腾讯）：与 Claude Code 同构的 .codebuddy/ 目录，
      // 全局安装映射到 ~/.codebuddy/{skills,agents}。
      name: 'CodeBuddy',
      markerDir: '~/.codebuddy',
      skillsDir: '~/.codebuddy/skills',
      agentsDir: '~/.codebuddy/agents',
    },
  ];
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 加载 editors 配置。文件不存在时写入默认值再返回。
 * 解析失败时抛错，避免静默覆盖用户手动修改。
 */
export function defaultEnv(): EnvParams {
  return {
    DEVECO_SDK_HOME: '',
    DEVECO_HOME: '',
    OHOS_SDK_PATH: '',
    HMS_SDK_PATH: '',
    HOMETRANS_TOOL_PATH: '',
    HOMETRANS_MODEL_API_KEY: '',
    HOMETRANS_MODEL_NAME: '',
    HOMETRANS_MODEL_BASE_URL: '',
  };
}

/**
 * 占位/未设置的 api_key 判定：空串或历史占位符 'YOUR_API_KEY_HERE'。
 */
export function isPlaceholderApiKey(key: string | undefined): boolean {
  const k = (key ?? '').trim();
  return !k || k === 'YOUR_API_KEY_HERE';
}

/**
 * 统一多模态模型的机器环境变量名。UI 对齐（phone-agent）与自测（self-test）
 * 共用同一套配置：`ht init` 把 `autotest.unified_model` 的核心字段写成这些 OS
 * 环境变量，运行时各脚本直接从环境变量读取。provider 不导出（默认 openai）。
 */
export const MODEL_ENV_KEYS = [
  'HOMETRANS_MODEL_API_KEY',
  'HOMETRANS_MODEL_NAME',
  'HOMETRANS_MODEL_BASE_URL',
] as const;

/**
 * 由 `autotest.unified_model` 生成 (name, value) 环境变量对（顺序与 MODEL_ENV_KEYS
 * 一致）。api_key 仍是占位符/空时取空串（不写入环境变量）。provider 不导出为环境
 * 变量（默认 openai，仅存于 unified_model）。
 */
export function modelEnvPairs(autotest: AutotestConfig): Array<[string, string]> {
  const um = autotest?.unified_model ?? defaultAutotest().unified_model;
  return [
    ['HOMETRANS_MODEL_API_KEY', isPlaceholderApiKey(um.api_key) ? '' : um.api_key.trim()],
    ['HOMETRANS_MODEL_NAME', (um.name ?? '').trim()],
    ['HOMETRANS_MODEL_BASE_URL', (um.base_url ?? '').trim()],
  ];
}

/**
 * 把 `autotest.unified_model` 镜像进 `config.env` 的 HOMETRANS_MODEL_* 四项，让
 * config.json 的 `env` 块与 `ht init` 实际写入机器环境变量的集合保持一致。
 * `autotest.unified_model` 是唯一事实来源，这里只做单向派生（env 侧的手改会被覆盖）。
 * 返回是否有字段发生变化（供调用方决定是否落盘）。
 */
export function syncModelEnvIntoConfig(config: HomeTransConfig): boolean {
  let changed = false;
  const envRec = config.env as unknown as Record<string, string>;
  for (const [key, value] of modelEnvPairs(config.autotest)) {
    if (envRec[key] !== value) {
      envRec[key] = value;
      changed = true;
    }
  }
  return changed;
}

/** AutoTest 自测默认配置（单层模式）。`ht init` 的「测试配置」环节会填充 api_key。 */
export function defaultAutotest(): AutotestConfig {
  return {
    unified_model: {
      name: '',
      base_url: '',
      api_key: '',
      // provider 不在 `ht init` 中询问，默认 openai（OpenAI 兼容协议）。
      provider: 'openai',
      temperature: 0.1,
      top_p: 0.9,
      frequency_penalty: 0.5,
    },
    device: {
      device_sn: null,
      ip: '127.0.0.1',
      port: 8710,
      device_log_level: 'debug',
    },
    agent: {
      max_steps: 50,
      verbose: true,
      lang: 'zh',
      enable_preprocess: false,
      debug_mode: null,
    },
  };
}

export async function loadHomeTransConfig(): Promise<HomeTransConfig> {
  const configPath = getConfigPath();
  if (!(await fileExists(configPath))) {
    const config: HomeTransConfig = {
      editors: defaultEditors(),
      env: defaultEnv(),
      autotest: defaultAutotest(),
    };
    await fs.mkdir(getConfigDir(), { recursive: true });
    await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
    return config;
  }
  const raw = await fs.readFile(configPath, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse ${configPath}: ${(err as Error).message}. Fix the JSON or delete the file to restore defaults.`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as any).editors)) {
    throw new Error(
      `Invalid config.json shape at ${configPath}: top-level must be { "editors": [...] }.`,
    );
  }
  const config = parsed as HomeTransConfig;
  const anyParsed = parsed as any;
  // Migrate legacy fields into `env`:
  //   - `sdkPaths` / `params` held OHOS_SDK_PATH / HMS_SDK_PATH (+ now-removed keys).
  //   - `tool_path` held the tools dir, now env.HOMETRANS_TOOL_PATH.
  const legacyParams = (anyParsed.params ?? anyParsed.sdkPaths) as
    | Partial<EnvParams>
    | undefined;
  const legacyToolPath =
    typeof anyParsed.tool_path === 'string' ? anyParsed.tool_path : undefined;
  config.env = {
    ...defaultEnv(),
    ...(legacyParams ?? {}),
    ...(config.env ?? {}),
  };
  if (legacyToolPath && !config.env.HOMETRANS_TOOL_PATH) {
    config.env.HOMETRANS_TOOL_PATH = legacyToolPath;
  }
  delete anyParsed.sdkPaths;
  delete anyParsed.params;
  delete anyParsed.tool_path;

  // SDK 路径统一迁移：老配置只有 OHOS_SDK_PATH/HMS_SDK_PATH 时反推
  // DEVECO_SDK_HOME，再用它补齐缺失的派生路径（不覆盖已有非空值）。
  let envDirty = false;
  const envRecord = config.env as unknown as Record<string, unknown>;
  // 旧字段重命名：env.DEVECO_PATH（DevEco 安装根目录）-> env.DEVECO_HOME。
  // 保留旧值（DEVECO_HOME 为空时），并删除遗留键。
  if ('DEVECO_PATH' in envRecord) {
    const legacy = envRecord.DEVECO_PATH;
    if (!config.env.DEVECO_HOME && typeof legacy === 'string') {
      config.env.DEVECO_HOME = legacy;
    }
    delete envRecord.DEVECO_PATH;
    envDirty = true;
  }
  // 移除已废弃的派生字段：JAVA_HOME / NODE_HOME 不再写入 env（构建时由 build agent
  // 从 DEVECO_HOME 推导）；HOMETRANS_MODEL_PROVIDER 不再导出为环境变量（provider 默认
  // openai，仅存于 unified_model）。清理老配置里残留的同名键。
  for (const legacyKey of ['JAVA_HOME', 'NODE_HOME', 'HOMETRANS_MODEL_PROVIDER']) {
    if (legacyKey in envRecord) {
      delete envRecord[legacyKey];
      envDirty = true;
    }
  }
  // 旧字段重命名：env.TOOL_PATH（HomeTrans 工具目录）-> env.HOMETRANS_TOOL_PATH。
  if ('TOOL_PATH' in envRecord) {
    const legacy = envRecord.TOOL_PATH;
    if (!config.env.HOMETRANS_TOOL_PATH && typeof legacy === 'string') {
      config.env.HOMETRANS_TOOL_PATH = legacy;
    }
    delete envRecord.TOOL_PATH;
    envDirty = true;
  }
  if (!config.env.DEVECO_SDK_HOME) {
    const migrated = sdkHomeFromLegacyPaths(config.env);
    if (migrated) {
      config.env.DEVECO_SDK_HOME = migrated;
      envDirty = true;
    }
  }
  if (config.env.DEVECO_SDK_HOME) {
    const derived = deriveSdkPaths(config.env.DEVECO_SDK_HOME);
    for (const key of ['DEVECO_HOME', 'OHOS_SDK_PATH', 'HMS_SDK_PATH'] as const) {
      if (!config.env[key]) {
        config.env[key] = derived[key];
        envDirty = true;
      }
    }
  }
  if (envDirty) {
    await saveHomeTransConfig(config);
  }

  // Seed the `autotest` block for configs created before it existed (it
  // replaced test-tools/autotest/config.yaml). Only added when absent, so
  // manual edits to an existing block are preserved.
  if (!config.autotest || typeof config.autotest !== 'object') {
    config.autotest = defaultAutotest();
    await saveHomeTransConfig(config);
  }

  // Mirror the unified model into config.env.HOMETRANS_MODEL_* so the `env` block
  // in config.json matches exactly the machine env vars `ht init` persists.
  if (syncModelEnvIntoConfig(config)) {
    await saveHomeTransConfig(config);
  }

  // Append any default editors that this (older) config predates, matched by
  // name. Existing entries are never modified, so manual edits are preserved;
  // we only add editors the user's file is missing (e.g. CodeBuddy shipped
  // after they first ran `ht init`). Persist so the new editor shows up.
  const existingNames = new Set(config.editors.map((e) => e.name));
  const missingEditors = defaultEditors().filter(
    (e) => !existingNames.has(e.name),
  );
  if (missingEditors.length > 0) {
    config.editors.push(...missingEditors);
    await saveHomeTransConfig(config);
  }

  // Drop the obsolete `stripAgentColors` flag from configs written by older
  // versions. Agent colors are now normalized to hex at install time based on
  // the editor's MCP format (see needsHexAgentColor in init.ts), so the flag is
  // no longer read — strip it so config.json stays clean.
  let editorsDirty = false;
  for (const ed of config.editors as Array<EditorTarget & { stripAgentColors?: boolean }>) {
    if ('stripAgentColors' in ed) {
      delete ed.stripAgentColors;
      editorsDirty = true;
    }
    // Codex 的 skills 目录从旧的共享路径 ~/.agents/skills 迁移到 ~/.codex/skills，
    // 使 skills / agents 统一在 ~/.codex/ 根目录下（与其余 editor 一致）。只在仍是
    // 旧值时改写，用户手动改成别的路径则不动。
    if (ed.name === 'Codex' && ed.skillsDir === '~/.agents/skills') {
      ed.skillsDir = '~/.codex/skills';
      editorsDirty = true;
    }
  }
  if (editorsDirty) {
    await saveHomeTransConfig(config);
  }
  return config;
}

export async function saveHomeTransConfig(config: HomeTransConfig): Promise<void> {
  const configPath = getConfigPath();
  await fs.mkdir(getConfigDir(), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
}
