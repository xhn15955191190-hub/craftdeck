import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { launcherSettingsSchema, type LauncherSettings } from './launcherSchemas.js';

export const defaultLauncherSettingsPath = './data/launcher-settings.json';
export const defaultLauncherSettings: LauncherSettings = launcherSettingsSchema.parse({});

export async function readLauncherSettings(filePath = defaultLauncherSettingsPath): Promise<LauncherSettings> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return launcherSettingsSchema.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...defaultLauncherSettings };
    }
    throw error;
  }
}

export async function saveLauncherSettings(
  input: LauncherSettings,
  filePath = defaultLauncherSettingsPath
): Promise<LauncherSettings> {
  const parsed = normalizeMemoryBounds(launcherSettingsSchema.parse(input));
  if (await hasEquivalentLauncherSettings(filePath, parsed)) {
    return parsed;
  }
  await fsp.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await fsp.writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  return parsed;
}

export function validateMinecraftRoot(value: string): string {
  const absolutePath = path.resolve(value);
  const stat = fs.statSync(absolutePath);
  if (!stat.isDirectory()) {
    throw new Error('minecraftRoot must be an existing directory');
  }
  return absolutePath;
}

export function validateJavaPath(value: string): string {
  const absolutePath = path.resolve(value);
  const fileName = path.basename(absolutePath).toLowerCase();
  const allowed = process.platform === 'win32'
    ? ['java.exe', 'javaw.exe']
    : ['java', 'javaw', 'java.exe', 'javaw.exe'];
  if (!allowed.includes(fileName)) {
    throw new Error('javaPath must point to java.exe or javaw.exe');
  }
  const stat = fs.statSync(absolutePath);
  if (!stat.isFile()) {
    throw new Error('javaPath must point to an existing Java executable');
  }
  return absolutePath;
}

function normalizeMemoryBounds(settings: LauncherSettings): LauncherSettings {
  if (settings.minMemoryMb > settings.maxMemoryMb) {
    return {
      ...settings,
      minMemoryMb: settings.maxMemoryMb
    };
  }
  return settings;
}

async function hasEquivalentLauncherSettings(
  filePath: string,
  expected: LauncherSettings
): Promise<boolean> {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const existing = launcherSettingsSchema.safeParse(JSON.parse(raw));
    return existing.success && isDeepStrictEqual(existing.data, expected);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return false;
    }
    throw error;
  }
}
