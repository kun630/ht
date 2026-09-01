'use strict';

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ASSETS_DIR = path.join(__dirname, '..', '..', 'assets');

function findWheel(prefix) {
  if (!fs.existsSync(ASSETS_DIR)) return null;
  const files = fs.readdirSync(ASSETS_DIR);
  for (const f of files) {
    if (f.startsWith(prefix) && f.endsWith('.whl')) {
      return path.join(ASSETS_DIR, f);
    }
  }
  return null;
}

const INSTALL_ORDER = [
  'xdevice-',
  'xdevice_ohos-',
  'xdevice_devicetest-',
  'hypium-',
  'hypium_mcp-',
];

function checkPython() {
  try {
    const version = execSync('python --version 2>&1', { timeout: 10000 }).toString().trim();
    console.log(`[postinstall] Python found: ${version}`);
    return true;
  } catch {
    try {
      const version = execSync('python3 --version 2>&1', { timeout: 10000 }).toString().trim();
      console.log(`[postinstall] Python3 found: ${version}`);
      return true;
    } catch {
      console.warn('[postinstall] Python not found. Please install Python >= 3.10');
      console.warn('[postinstall] HarmonyOS testing requires Python + hypium_mcp');
      return false;
    }
  }
}

function checkHypiumMcp() {
  try {
    execSync('python -m hypium_mcp --help', { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

function installFromWheels() {
  for (const prefix of INSTALL_ORDER) {
    const wheelPath = findWheel(prefix);
    if (!wheelPath) {
      console.warn(`[postinstall] Wheel not found for: ${prefix}*`);
      continue;
    }
    const name = path.basename(wheelPath);
    console.log(`[postinstall] Installing: ${name}`);
    try {
      execSync(`python -m pip install "${wheelPath}"`, {
        timeout: 120000,
        stdio: 'inherit',
      });
    } catch (e) {
      console.error(`[postinstall] Failed to install ${name}: ${e.message}`);
    }
  }
  return true;
}

console.log('[postinstall] Checking Python environment for HarmonyOS support...');

if (!checkPython()) {
  console.log('[postinstall] Non-Python platforms (Android/iOS) do not require this step.');
  process.exit(0);
}

if (checkHypiumMcp()) {
  console.log('[postinstall] hypium_mcp already installed. All Python dependencies satisfied.');
  process.exit(0);
}

console.log('[postinstall] hypium_mcp not found, installing from bundled wheels...');
if (installFromWheels()) {
  console.log('[postinstall] Verifying installation...');
  try {
    execSync('python -m hypium_mcp --help', { timeout: 15000 });
    console.log('[postinstall] Verification passed. hypium_mcp is ready.');
  } catch {
    console.warn('[postinstall] Installation completed but verification failed.');
    console.warn('[postinstall] You may need to restart your terminal or check Python PATH.');
  }
} else {
  console.warn('[postinstall] Automatic installation failed.');
  console.warn('[postinstall] Manual install: pip install xdevice xdevice_ohos xdevice_devicetest hypium hypium_mcp');
}
