import fs from 'node:fs/promises';
import path from 'node:path';
import type { LauncherSettings, ParsedMinecraftVersion } from './launcherSchemas.js';
import { buildLaunchCommand } from './launchCommandBuilder.js';
import { offlineLaunchIdentity } from './launchIdentity.js';

function assertSafeBatToken(value: string, label: string): void {
  if (/[\r\n\u0000]/.test(value)) {
    throw new Error(`Unsafe control character in ${label}`);
  }
  if (value.includes('"')) {
    throw new Error(`Unsafe double-quote in ${label}`);
  }
}

function sanitizeBatLabel(label: string): string {
  return label
    .replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
    .replace(/[&|<>^%"!()]/g, ' ')
    .trim()
    .slice(0, 120) || 'Minecraft';
}

function quoteBatArg(arg: string, label = 'argument'): string {
  assertSafeBatToken(arg, label);
  // Escape percent signs so Windows cmd doesn't expand env vars unintentionally
  const safe = arg.replace(/%/g, '%%');
  if (/[\s&|<>^()=;!~`]/.test(safe)) {
    // Double any trailing backslashes so the closing quote isn't escaped in CommandLineToArgvW
    const escapedTrailing = safe.replace(/(\\+)$/, '$1$1');
    return `"${escapedTrailing}"`;
  }
  return safe;
}

export function renderWindowsLaunchBat(options: {
  instanceLabel: string;
  cwd: string;
  command: string;
  args: readonly string[];
}): string {
  const safeLabel = sanitizeBatLabel(options.instanceLabel);
  const cmdLine = [quoteBatArg(options.command, 'command'), ...options.args.map((a) => quoteBatArg(a, 'arg'))].join(' ');
  const lines = [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'chcp 65001 >nul',
    `title CraftDeck - ${safeLabel}`,
    'echo ======================================================',
    `echo  CraftDeck 独立启动脚本: ${safeLabel}`,
    'echo  提示: 本脚本仅含离线占位身份，不包含正版或外置登录凭据',
    'echo ======================================================',
    `cd /d ${quoteBatArg(options.cwd, 'cwd')}`,
    cmdLine,
    'if errorlevel 1 (',
    '  echo.',
    '  echo [CraftDeck] Minecraft 异常退出，错误码 %errorlevel%',
    '  pause',
    ')',
    ''
  ];
  return lines.join('\r\n');
}

export async function exportLaunchBatScript(options: {
  minecraftRoot: string;
  version: ParsedMinecraftVersion;
  settings: LauncherSettings;
  gameDirectory: string;
  outputPath: string;
  instanceLabel?: string;
}): Promise<{ outputPath: string; missingCount: number }> {
  const nativesDirectory = path.join(options.version.versionPath, 'natives');
  const identity = offlineLaunchIdentity(options.settings.playerName || 'Player');
  const built = buildLaunchCommand({
    minecraftRoot: options.minecraftRoot,
    version: options.version,
    settings: { ...options.settings, authMode: 'offline' },
    nativesDirectory,
    identity,
    gameDirectory: options.gameDirectory
  });

  const script = renderWindowsLaunchBat({
    instanceLabel: options.instanceLabel || options.version.id,
    cwd: built.cwd,
    command: built.command,
    args: built.args
  });

  await fs.mkdir(path.dirname(path.resolve(options.outputPath)), { recursive: true });
  await fs.writeFile(options.outputPath, script, 'utf8');
  return {
    outputPath: options.outputPath,
    missingCount: built.missing.length
  };
}
