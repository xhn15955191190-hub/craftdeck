import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { redactSensitiveText } from '../desktop/appConfig.js';
import { getInstanceGameDirectory } from './instanceManager.js';
import { formatTimestamp, sanitizeFilePart } from './resourcePackManager.js';
import { truncateMiddle } from './logManager.js';

export type ConfigFileInfo = {
  relativePath: string;
  filePath: string;
  extension: string;
  sizeBytes: number;
  modifiedAt: string;
  hasSensitiveFields: boolean;
};

export type ConfigPreview = ConfigFileInfo & {
  content: string;
  truncated: boolean;
};

export type ConfigBackupResult = {
  relativePath: string;
  backupPath: string;
};

export type ConfigEditData = ConfigFileInfo & {
  content: string;
};

export type ConfigSaveResult = {
  relativePath: string;
  backupPath: string;
  sizeBytes: number;
  modifiedAt: string;
};

export type ConfigExplainInput = {
  relativePath: string;
  prompt: string;
  truncated: boolean;
};

const allowedConfigRoots = ['config', 'defaultconfigs', 'kubejs/config'] as const;
const allowedConfigExtensions = new Set(['.toml', '.json', '.cfg', '.properties', '.txt', '.yml', '.yaml']);
const sensitiveKeyPattern = /\b(password|token|secret|api[_-]?key|key|cookie|bearer|server[_-]?(address|host|ip))\b/i;
const sensitiveAssignmentPattern = /\b(password|token|secret|api[_-]?key|key|cookie|bearer|server[_-]?(address|host|ip))\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,#]+)/gi;
const bearerPattern = /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

export async function listConfigFiles(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
}): Promise<ConfigFileInfo[]> {
  const versionPath = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const files: ConfigFileInfo[] = [];
  for (const root of allowedConfigRoots) {
    await collectConfigFiles(versionPath, root, files);
  }
  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function resolveAndVerifyRegularConfigFile(versionPath: string, relativePath: string): Promise<{ filePath: string; stat: import('node:fs').Stats }> {
  const filePath = resolveConfigFilePath(versionPath, relativePath);
  const lstat = await fs.lstat(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('config path must point to a regular non-symlink file');
  }
  const canonicalRoot = await fs.realpath(versionPath);
  const canonicalTarget = await fs.realpath(filePath);
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normTarget = process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget;
  if (normTarget !== normRoot && !normTarget.startsWith(`${normRoot}${path.sep}`)) {
    throw new Error('config path resolves outside the instance directory');
  }
  return { filePath, stat: lstat };
}

export async function previewConfigFile(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  relativePath: string;
  maxChars?: number;
}): Promise<ConfigPreview> {
  const versionPath = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const relativePath = validateConfigRelativePath(options.relativePath);
  const { filePath, stat } = await resolveAndVerifyRegularConfigFile(versionPath, relativePath);
  const raw = await fs.readFile(filePath, 'utf8');
  const redacted = redactConfigText(raw);
  const maxChars = options.maxChars ?? 40_000;
  return {
    relativePath,
    filePath,
    extension: path.extname(relativePath).toLowerCase(),
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    hasSensitiveFields: hasSensitiveFields(raw),
    content: truncateMiddle(redacted, maxChars),
    truncated: redacted.length > maxChars
  };
}

export async function backupConfigFile(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  relativePath: string;
  backupDir: string;
  now?: () => string;
}): Promise<ConfigBackupResult> {
  const versionPath = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const relativePath = validateConfigRelativePath(options.relativePath);
  const { filePath } = await resolveAndVerifyRegularConfigFile(versionPath, relativePath);
  const createdAt = options.now?.() ?? new Date().toISOString();
  const backupName = `config-${sanitizeFilePart(options.versionId)}-${sanitizeFilePart(relativePath.replace(/[\\/]+/g, '_'))}-${formatTimestamp(createdAt)}${path.extname(relativePath)}`;
  const backupPath = path.join(options.backupDir, backupName);
  await fs.mkdir(options.backupDir, { recursive: true });
  await fs.copyFile(filePath, backupPath);
  return { relativePath, backupPath };
}

const MAX_EDIT_CONFIG_BYTES = 512 * 1024;

export async function readConfigFileForEdit(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  relativePath: string;
}): Promise<ConfigEditData> {
  const versionPath = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const relativePath = validateConfigRelativePath(options.relativePath);
  const { filePath, stat } = await resolveAndVerifyRegularConfigFile(versionPath, relativePath);
  if (stat.size > MAX_EDIT_CONFIG_BYTES) {
    throw new Error('该配置文件超过 512 KB，请使用外部编辑器打开修改。');
  }
  const raw = await fs.readFile(filePath, 'utf8');
  return {
    relativePath,
    filePath,
    extension: path.extname(relativePath).toLowerCase(),
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    hasSensitiveFields: hasSensitiveFields(raw),
    content: raw
  };
}

export async function saveConfigFile(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  relativePath: string;
  content: string;
  backupDir: string;
  now?: () => string;
}): Promise<ConfigSaveResult> {
  if (Buffer.byteLength(options.content, 'utf8') > MAX_EDIT_CONFIG_BYTES) {
    throw new Error('配置文件内容超过 512 KB 限制，已阻止写入。');
  }
  const versionPath = getInstanceGameDirectory(options.minecraftRoot, options.versionId, options.gameDirectory);
  const relativePath = validateConfigRelativePath(options.relativePath);
  const { filePath } = await resolveAndVerifyRegularConfigFile(versionPath, relativePath);
  const backup = await backupConfigFile({
    minecraftRoot: options.minecraftRoot,
    versionId: options.versionId,
    gameDirectory: options.gameDirectory,
    relativePath,
    backupDir: options.backupDir,
    now: options.now
  });
  const tmpPath = `${filePath}.craftdeck-tmp-${randomUUID()}`;
  try {
    await fs.writeFile(tmpPath, options.content, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  const nextStat = await fs.stat(filePath);
  return {
    relativePath,
    backupPath: backup.backupPath,
    sizeBytes: nextStat.size,
    modifiedAt: nextStat.mtime.toISOString()
  };
}

export function redactConfigText(text: string): string {
  let redacted = redactSensitiveText(text);
  redacted = redacted.replace(sensitiveAssignmentPattern, (_match, key: string, _serverSuffix: string, separator: string) => `${key}${separator}[REDACTED]`);
  return redacted.replace(bearerPattern, 'Authorization: Bearer [REDACTED]');
}

export function validateConfigRelativePath(value: string): string {
  const normalized = value.trim().replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('config path must be relative');
  }
  const clean = path.posix.normalize(normalized);
  if (clean === '..' || clean.startsWith('../') || clean.includes('/../')) {
    throw new Error('config path must stay inside allowed config directories');
  }
  if (!allowedConfigRoots.some((root) => clean === root || clean.startsWith(`${root}/`))) {
    throw new Error('config path must be inside config, defaultconfigs or kubejs/config');
  }
  const extension = path.extname(clean).toLowerCase();
  if (!allowedConfigExtensions.has(extension)) {
    throw new Error('config extension is not supported for preview');
  }
  return clean;
}

function resolveConfigFilePath(versionPath: string, relativePath: string): string {
  const root = path.resolve(versionPath);
  const target = path.resolve(versionPath, relativePath.replace(/\//g, path.sep));
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error('config path must stay inside the instance directory');
  }
  return target;
}

async function collectConfigFiles(versionPath: string, root: string, files: ConfigFileInfo[]): Promise<void> {
  const sourceDir = path.join(versionPath, root.replace(/\//g, path.sep));
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(sourceDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const dirent of dirents) {
    const fullPath = path.join(sourceDir, dirent.name);
    const relativePath = path.posix.join(root, dirent.name);
    if (dirent.isDirectory()) {
      await collectConfigFiles(versionPath, relativePath, files);
    } else if (dirent.isFile()) {
      const extension = path.extname(dirent.name).toLowerCase();
      if (!allowedConfigExtensions.has(extension)) continue;
      const stat = await fs.stat(fullPath);
      const sample = await readTextPrefix(fullPath, 16_000);
      files.push({
        relativePath,
        filePath: fullPath,
        extension,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        hasSensitiveFields: hasSensitiveFields(sample)
      });
    }
  }
}

async function readTextPrefix(filePath: string, maxChars: number): Promise<string> {
  const raw = await fs.readFile(filePath, 'utf8');
  return raw.slice(0, maxChars);
}

function hasSensitiveFields(text: string): boolean {
  return sensitiveKeyPattern.test(text) || /OPENAI_API_KEY|Authorization\s*:\s*Bearer/i.test(text);
}
