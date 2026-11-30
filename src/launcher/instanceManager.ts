import fs from 'node:fs/promises';
import path from 'node:path';
import type { LauncherSettings } from './launcherSchemas.js';
import { validateMinecraftRoot } from './launcherSettings.js';
import {
  deleteInstanceMetadata,
  getInstanceMetadata,
  type InstanceMetadata,
  updateInstanceMetadata,
  validateInstanceVersionId
} from './instanceMetadata.js';
import { INSTALLATION_RECORD_NAME } from './installation/gameInstallationService.js';

export type CopyInstanceResult = {
  sourceVersionId: string;
  newVersionId: string;
  sourceVersionPath: string;
  targetVersionPath: string;
  metadata: InstanceMetadata;
};

export type MoveInstanceToTrashResult = {
  versionId: string;
  sourceVersionPath: string;
  trashPath: string;
};

export function getInstanceVersionPath(minecraftRoot: string, versionId: string): string {
  const root = validateMinecraftRoot(minecraftRoot);
  const safeVersionId = validateInstanceVersionId(versionId);
  return path.join(root, 'versions', safeVersionId);
}

/** Metadata stays in versions/id; runtime resources may live in an explicitly resolved shared game directory. */
export function getInstanceGameDirectory(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  const versionPath = getInstanceVersionPath(minecraftRoot, versionId);
  if (gameDirectory === undefined) return versionPath;
  if (!path.isAbsolute(gameDirectory)) throw new Error('gameDirectory must be an absolute directory');
  return validateMinecraftRoot(gameDirectory);
}

export function mergeInstanceLaunchSettings(
  settings: LauncherSettings,
  metadata: InstanceMetadata | undefined
): LauncherSettings {
  if (!metadata) return settings;
  let minMemoryMb = metadata.customMinMemoryMb ?? settings.minMemoryMb;
  let maxMemoryMb = metadata.customMaxMemoryMb ?? settings.maxMemoryMb;
  if (minMemoryMb > maxMemoryMb) {
    if (metadata.customMinMemoryMb !== undefined && metadata.customMaxMemoryMb === undefined) {
      maxMemoryMb = minMemoryMb;
    } else {
      minMemoryMb = maxMemoryMb;
    }
  }
  return {
    ...settings,
    javaPath: metadata.customJavaPath || settings.javaPath,
    minMemoryMb,
    maxMemoryMb,
    extraJvmArgs: metadata.customJvmArgs || settings.extraJvmArgs,
    gameWindowWidth: metadata.customWindowWidth ?? settings.gameWindowWidth,
    gameWindowHeight: metadata.customWindowHeight ?? settings.gameWindowHeight
  };
}

export async function copyInstance(options: {
  minecraftRoot: string;
  sourceVersionId: string;
  newVersionId: string;
  metadataPath?: string;
  displayName?: string;
  now?: () => string;
}): Promise<CopyInstanceResult> {
  const root = validateMinecraftRoot(options.minecraftRoot);
  const sourceVersionId = validateInstanceVersionId(options.sourceVersionId);
  const newVersionId = validateInstanceVersionId(options.newVersionId);
  if (sourceVersionId === newVersionId) throw new Error('newVersionId must be different from sourceVersionId');

  const sourceVersionPath = path.join(root, 'versions', sourceVersionId);
  const targetVersionPath = path.join(root, 'versions', newVersionId);
  await assertDirectory(sourceVersionPath, 'source instance');
  if (await exists(targetVersionPath)) {
    throw new Error(`Target instance already exists: ${newVersionId}`);
  }

  await fs.cp(sourceVersionPath, targetVersionPath, { recursive: true, force: false, errorOnExist: true });
  await renameVersionNamedFileIfPresent(targetVersionPath, sourceVersionId, newVersionId, '.json');
  await renameVersionNamedFileIfPresent(targetVersionPath, sourceVersionId, newVersionId, '.jar');
  await rewriteCopiedInstallationRecord(targetVersionPath, newVersionId);
  const sourceMetadata = await getInstanceMetadata({
    metadataPath: options.metadataPath,
    versionId: sourceVersionId
  });
  const metadata = await updateInstanceMetadata({
    metadataPath: options.metadataPath,
    versionId: newVersionId,
    patch: {
      ...(sourceMetadata ? {
        iconPath: sourceMetadata.iconPath,
        tags: [...sourceMetadata.tags],
        favorite: sourceMetadata.favorite,
        customJavaPath: sourceMetadata.customJavaPath,
        customMinMemoryMb: sourceMetadata.customMinMemoryMb,
        customMaxMemoryMb: sourceMetadata.customMaxMemoryMb,
        customJvmArgs: sourceMetadata.customJvmArgs,
        customWindowWidth: sourceMetadata.customWindowWidth,
        customWindowHeight: sourceMetadata.customWindowHeight,
        linkedModpackKnowledgeId: sourceMetadata.linkedModpackKnowledgeId
      } : {}),
      displayName: options.displayName || `${sourceVersionId} copy`,
      notes: `Copied from ${sourceVersionId}`
    },
    now: options.now
  });

  return {
    sourceVersionId,
    newVersionId,
    sourceVersionPath,
    targetVersionPath,
    metadata
  };
}

export async function moveInstanceToTrash(options: {
  minecraftRoot: string;
  versionId: string;
  confirm: boolean;
  metadataPath?: string;
  now?: () => string;
}): Promise<MoveInstanceToTrashResult> {
  if (!options.confirm) {
    throw new Error('confirm must be true before moving an instance to trash');
  }
  const root = validateMinecraftRoot(options.minecraftRoot);
  const versionId = validateInstanceVersionId(options.versionId);
  const sourceVersionPath = path.join(root, 'versions', versionId);
  await assertDirectory(sourceVersionPath, 'instance');

  const trashRoot = path.join(root, '.companion-trash');
  await fs.mkdir(trashRoot, { recursive: true });
  const timestamp = formatFileTimestamp(options.now?.() ?? new Date().toISOString());
  let trashPath = path.join(trashRoot, `${versionId}-${timestamp}`);
  let suffix = 1;
  while (await exists(trashPath)) {
    trashPath = path.join(trashRoot, `${versionId}-${timestamp}-${suffix}`);
    suffix += 1;
  }
  await fs.rename(sourceVersionPath, trashPath);
  await deleteInstanceMetadata({ metadataPath: options.metadataPath, versionId });
  return { versionId, sourceVersionPath, trashPath };
}

async function renameVersionNamedFileIfPresent(
  targetVersionPath: string,
  sourceVersionId: string,
  newVersionId: string,
  extension: '.json' | '.jar'
): Promise<void> {
  const source = path.join(targetVersionPath, `${sourceVersionId}${extension}`);
  const target = path.join(targetVersionPath, `${newVersionId}${extension}`);
  if (!(await exists(source))) return;
  if (!(await exists(target))) {
    await fs.rename(source, target);
  }
  if (extension === '.json' && await exists(target)) {
    try {
      const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.id === 'string') {
        parsed.id = newVersionId;
        await fs.writeFile(target, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
      }
    } catch {
      // Leave non-standard JSON untouched.
    }
  }
}

async function rewriteCopiedInstallationRecord(
  targetVersionPath: string,
  newVersionId: string
): Promise<void> {
  const recordPath = path.join(targetVersionPath, INSTALLATION_RECORD_NAME);
  if (!(await exists(recordPath))) return;
  try {
    const parsed = JSON.parse(await fs.readFile(recordPath, 'utf8')) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsed.instanceId = newVersionId;
      parsed.gameDir = targetVersionPath;
      await fs.writeFile(recordPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    }
  } catch {
    // Do not block plain instance copies if an invalid optional marker exists.
  }
}

async function assertDirectory(value: string, label: string): Promise<void> {
  const stat = await fs.stat(value);
  if (!stat.isDirectory()) throw new Error(`${label} must be a directory`);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function formatFileTimestamp(value: string): string {
  const date = new Date(value);
  const pad = (input: number) => String(input).padStart(2, '0');
  if (Number.isNaN(date.getTime())) {
    return value.replace(/[^0-9A-Za-z]/g, '').slice(0, 15).padEnd(15, '0');
  }
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds())
  ].join('');
}
