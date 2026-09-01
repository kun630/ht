/**
 * `ht config` — 打印 editors.json 路径与内容。
 *
 * 该命令只读：用户若要修改 editor 配置，直接编辑这个 JSON 文件即可。
 * 文件不存在时自动写入默认 6 个 editor。
 */
import fs from 'node:fs/promises';
import { getConfigPath, loadHomeTransConfig } from './config-store.js';

export async function configCommand(): Promise<void> {
  const configPath = getConfigPath();
  const config = await loadHomeTransConfig();
  const raw = await fs.readFile(configPath, 'utf-8');

  console.log('');
  console.log('  HomeTrans Config');
  console.log('  ================');
  console.log('');
  console.log(`  Path: ${configPath}`);
  console.log('');

  // User parameters
  const mask = (key: string): string =>
    key ? key.slice(0, 4) + '***' + key.slice(-4) : '(not set)';
  console.log('  Parameters:');
  console.log(`    DEVECO_SDK_HOME : ${config.env.DEVECO_SDK_HOME || '(not set)'}`);
  console.log(`    DEVECO_HOME     : ${config.env.DEVECO_HOME || '(not set)'} (derived)`);
  console.log(`    OHOS_SDK_PATH   : ${config.env.OHOS_SDK_PATH || '(not set)'} (derived)`);
  console.log(`    HMS_SDK_PATH    : ${config.env.HMS_SDK_PATH || '(not set)'} (derived)`);
  console.log(`    HOMETRANS_TOOL_PATH       : ${config.env.HOMETRANS_TOOL_PATH || '(not set)'}`);
  console.log('');
  // Unified multimodal model — shared by UI alignment + self-test. Stored in
  // autotest.unified_model and exported as HOMETRANS_MODEL_* env vars.
  const um = config.autotest?.unified_model;
  console.log('  Model (UI alignment + self-test, env: HOMETRANS_MODEL_*):');
  console.log(`    api_key  : ${mask(um?.api_key ?? '')}`);
  console.log(`    name     : ${um?.name || '(not set)'}`);
  console.log(`    base_url : ${um?.base_url || '(not set)'}`);
  console.log(`    provider : ${um?.provider || '(not set)'}`);
  console.log('');

  // Full config content
  console.log('  Full Content:');
  console.log('');
  for (const line of raw.replace(/\r?\n$/, '').split(/\r?\n/)) {
    console.log(`    ${line}`);
  }
  console.log('');
  console.log('  Edit this file to modify config, then re-run `ht init`.');
  console.log('');
}
