/**
 * Real packaged Electron E2E smoke test for CraftDeck.
 *
 * Launches the actual packaged CraftDeck.exe (or built main.js fallback) in a completely
 * isolated temporary user-data directory so it never touches real user settings or any
 * already-running CraftDeck instance.
 *
 * Verifies:
 *  1. Window opens & renders [data-testid="craftdeck-app"] with 0 pageerrors & 0 CSP errors
 *  2. Core tab navigation (Home -> Instances -> Download -> Settings -> Home)
 *  3. Opt-in Multiplayer toggle in Settings shows/hides nav-multiplayer & MultiplayerView
 *  4. Built-in Voice Room drawer opens, renders controls & advanced relay panel, and closes
 *  5. Command Palette (Ctrl+K) opens and closes on Escape
 *  6. Closing the main window terminates the Electron process cleanly (no zombie overlay lock)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveLaunchConfig(tempUserDataDir) {
  const candidates = [
    path.join(repoRoot, 'release', 'dist', 'win-unpacked', 'CraftDeck.exe'),
    path.join(repoRoot, 'release', 'win-unpacked', 'CraftDeck.exe')
  ];
  const ciFlags = process.env.CI ? ['--disable-gpu', '--no-sandbox'] : [];
  for (const exe of candidates) {
    if (await exists(exe)) {
      return {
        label: path.relative(repoRoot, exe),
        executablePath: exe,
        args: [`--user-data-dir=${tempUserDataDir}`, ...ciFlags]
      };
    }
  }
  const mainJs = path.join(repoRoot, 'dist-desktop', 'apps', 'desktop', 'main', 'main.js');
  if (await exists(mainJs)) {
    return {
      label: 'electron dist-desktop/apps/desktop/main/main.js',
      args: [mainJs, `--user-data-dir=${tempUserDataDir}`, ...ciFlags]
    };
  }
  throw new Error('No packaged CraftDeck.exe or built dist-desktop main.js found. Run npm run desktop:build first.');
}

async function main() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'craftdeck-e2e-'));
  const tempAppData = path.join(tempRoot, 'AppData');
  const tempLocalAppData = path.join(tempRoot, 'LocalAppData');
  const tempUserData = path.join(tempRoot, 'UserData');
  await fs.mkdir(tempAppData, { recursive: true });
  await fs.mkdir(tempLocalAppData, { recursive: true });
  await fs.mkdir(tempUserData, { recursive: true });

  const launchCfg = await resolveLaunchConfig(tempUserData);
  console.log(`[E2E] Launching ${launchCfg.label} ...`);

  let electronApp;
  try {
    electronApp = await electron.launch({
      ...(launchCfg.executablePath ? { executablePath: launchCfg.executablePath } : {}),
      args: launchCfg.args,
      env: {
        ...process.env,
        APPDATA: tempAppData,
        LOCALAPPDATA: tempLocalAppData
      },
      timeout: 30_000
    });

    const page = await electronApp.firstWindow({ timeout: 25_000 });
    const pageErrors = [];
    const consoleErrors = [];
    const cspErrors = [];

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        consoleErrors.push(text);
        if (/content security policy|refused to/i.test(text)) {
          cspErrors.push(text);
        }
      }
    });

    // 1. Wait for app shell to hydrate
    await page.waitForSelector('[data-testid="craftdeck-app"]', { timeout: 20_000 });
    await page.waitForSelector('[data-testid="view-home"]', { timeout: 15_000 });
    console.log('[E2E] ✓ Main window hydrated & Home view rendered');

    // Verify multiplayer is hidden by default
    assert.equal(await page.locator('[data-testid="nav-multiplayer"]').count(), 0, 'nav-multiplayer should be hidden by default');

    // 2. Navigate across main tabs
    await page.click('[data-testid="nav-instances"]');
    await page.waitForSelector('[data-testid="view-instances"]', { timeout: 10_000 });
    await page.click('[data-testid="nav-download"]');
    await page.waitForSelector('[data-testid="view-download"]', { timeout: 10_000 });
    await page.click('[data-testid="nav-settings"]');
    await page.waitForSelector('[data-testid="view-settings"]', { timeout: 10_000 });
    console.log('[E2E] ✓ Instances, Download & Settings views rendered cleanly');

    // 3. Toggle opt-in Multiplayer on -> open view -> toggle back off
    const mpSwitch = page.getByRole('switch', { name: '一键联机' });
    await mpSwitch.click();
    await page.waitForSelector('[data-testid="nav-multiplayer"]', { timeout: 10_000 });
    await page.click('[data-testid="nav-multiplayer"]');
    await page.waitForSelector('[data-testid="view-multiplayer"]', { timeout: 10_000 });
    await page.getByText('开黑语音频道').waitFor({ state: 'visible', timeout: 5_000 });

    await page.click('[data-testid="nav-settings"]');
    await page.waitForSelector('[data-testid="view-settings"]', { timeout: 10_000 });
    await page.getByRole('switch', { name: '一键联机' }).click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="nav-multiplayer"]'), { timeout: 10_000 });
    console.log('[E2E] ✓ Multiplayer opt-in toggle & view verified');

    // 4. Open Built-in Voice Room Drawer & inspect controls
    await page.click('[data-testid="sidebar-voice-button"]');
    const voiceDialog = page.getByRole('dialog', { name: '开黑语音频道' });
    await voiceDialog.waitFor({ state: 'visible', timeout: 10_000 });
    await voiceDialog.getByText('高级网络设置（自建 Cloudflare 免费信令 / TURN 穿透）').click();
    await voiceDialog.getByPlaceholder('留空用内置默认，或填 wss://xxx.workers.dev/room').waitFor({ state: 'visible', timeout: 5_000 });
    await voiceDialog.getByRole('button', { name: '关闭' }).click();
    await voiceDialog.waitFor({ state: 'hidden', timeout: 5_000 });
    console.log('[E2E] ✓ Built-in Voice Room drawer & advanced relay panel verified');

    // 5. Command Palette (Ctrl+K) open & close
    await page.keyboard.press('Control+k');
    const cmdDialog = page.locator('[data-testid="command-palette"]');
    await cmdDialog.waitFor({ state: 'visible', timeout: 5_000 });
    await page.keyboard.press('Escape');
    await cmdDialog.waitFor({ state: 'hidden', timeout: 5_000 });
    console.log('[E2E] ✓ Command Palette (Ctrl+K) verified');

    // Check zero fatal errors / zero CSP violations
    assert.deepEqual(pageErrors, [], `Uncaught pageerrors detected: ${pageErrors.join('; ')}`);
    assert.deepEqual(cspErrors, [], `CSP violations detected: ${cspErrors.join('; ')}`);
    if (consoleErrors.length > 0) {
      // Allow benign offline network fetch warnings only; fail on any JS/React/Electron error
      const fatalConsole = consoleErrors.filter((msg) => !/ERR_INTERNET_DISCONNECTED|Failed to fetch|net::ERR_/i.test(msg));
      assert.deepEqual(fatalConsole, [], `Unexpected console errors: ${fatalConsole.join('; ')}`);
    }
    console.log('[E2E] ✓ Zero pageerrors & zero CSP violations');

    // 6. Close main window and verify Electron process terminates cleanly (no zombie overlay lock)
    const proc = electronApp.process();
    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Electron process did not exit within 8s after closing main window (zombie process detected!)')), 8_000);
      proc.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    await electronApp.evaluate(({ BrowserWindow }) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.close();
      }
    });
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0, `Expected clean exit code 0, got ${exitCode}`);
    electronApp = null;
    console.log('[E2E] ✓ Main window closed & Electron exited cleanly with code 0 (zero zombie process)');
  } finally {
    if (electronApp) {
      await electronApp.close().catch(() => undefined);
    }
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('[E2E] FAILED:', err);
  process.exit(1);
});
