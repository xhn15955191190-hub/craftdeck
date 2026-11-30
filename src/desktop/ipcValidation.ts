import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { redactSensitiveText } from './appConfig.js';
import { validateJavaPath, validateMinecraftRoot } from '../launcher/launcherSettings.js';
import { validateInstanceVersionId } from '../launcher/instanceMetadata.js';
import { launcherInstanceIdSchema } from '../launcher/launcherInstanceSchemas.js';
import { downloadSourceSettingsSchema } from '../launcher/downloadSchemas.js';
import { validateDownloadUrl } from '../launcher/downloadSources.js';
import {
  launchProfileInputSchema,
  launchProfilePatchSchema,
  validateLaunchProfileId,
  validateLaunchProfileVersionId,
  type LaunchProfileInput,
  type LaunchProfilePatch
} from '../launcher/launchProfileManager.js';
import { validatePackFileName } from '../launcher/resourcePackManager.js';

export type LauncherIpcError = {
  code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'OPERATION_FAILED';
  message: string;
};

export type LauncherIpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: LauncherIpcError };

const launcherStartRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  javaPath: z.string().min(1),
  versionId: z.string().min(1)
});

const launcherRuntimeCheckRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  javaPath: z.string(),
  versionId: z.string().min(1)
});

const launcherJavaPathRequestSchema = z.object({
  javaPath: z.string().min(1)
});

const launcherManagedPathRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  targetPath: z.string().min(1)
});

const launcherRepairPlanRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1)
});

const launcherRepairStartRequestSchema = launcherRepairPlanRequestSchema.extend({
  confirm: z.boolean()
});

const launcherRepairOpenTargetRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  targetPath: z.string().min(1)
});

const launchProfileCreateRequestSchema = launchProfileInputSchema.strict();
const launchProfileUpdateRequestSchema = z.object({
  id: z.string().min(1),
  patch: launchProfilePatchSchema.strict()
}).strict();
const launchProfileCopyRequestSchema = z.object({
  sourceId: z.string().min(1),
  id: z.string().min(1),
  name: z.string().min(1).max(120)
}).strict();
const launchProfileDeleteRequestSchema = z.object({
  id: z.string().min(1),
  confirm: z.literal(true)
}).strict();
const launchProfileIdRequestSchema = z.object({
  id: z.string().min(1)
}).strict();

const instanceMetadataPatchSchema = z.object({
  displayName: z.string().max(120).optional(),
  notes: z.string().max(2000).optional(),
  iconPath: z.string().max(1000).optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  favorite: z.boolean().optional(),
  customJavaPath: z.string().max(1000).optional(),
  customMinMemoryMb: z.union([z.null(), z.coerce.number().int().min(256).max(65536)]).optional(),
  customMaxMemoryMb: z.union([z.null(), z.coerce.number().int().min(512).max(65536)]).optional(),
  customJvmArgs: z.string().max(2000).optional(),
  customWindowWidth: z.union([z.null(), z.coerce.number().int().min(320).max(7680)]).optional(),
  customWindowHeight: z.union([z.null(), z.coerce.number().int().min(240).max(4320)]).optional()
});

const launcherInstanceMetadataRequestSchema = z.object({
  versionId: z.string().min(1),
  patch: instanceMetadataPatchSchema
});

const launcherCopyInstanceRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  sourceVersionId: z.string().min(1),
  newVersionId: z.string().min(1),
  displayName: z.string().max(120).optional()
});

const launcherTrashInstanceRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  confirm: z.boolean()
});

const launcherInstanceBackupRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1)
});

const launcherInstanceRestoreRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  backupPath: z.string().min(1),
  restoreVersionId: z.string().min(1).optional(),
  overwrite: z.boolean().optional()
});

const launcherModListRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1)
});

const launcherProbePathsRequestSchema = z.object({
  minecraftRoot: z.string().max(2048),
  javaPath: z.string().max(2048)
});

const launcherInstanceExportRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  outputPath: z.string().min(1),
  name: z.string().min(1).max(128).optional(),
  version: z.string().min(1).max(64).optional()
});

const launcherModToggleRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  fileName: z.string().min(1),
  enabled: z.boolean()
});

const launcherModTrashRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  fileName: z.string().min(1)
});

const launcherModRestoreRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  trashFileName: z.string().min(1),
  fileName: z.string().min(1)
});

const launcherPackToggleRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  fileName: z.string().min(1),
  enabled: z.boolean()
});

const launcherConfigFileRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  relativePath: z.string().min(1)
});

const launcherSaveBaseRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  saveName: z.string().min(1)
});

const launcherSaveCopyRequestSchema = launcherSaveBaseRequestSchema.extend({
  newSaveName: z.string().min(1)
});

const launcherSaveDeleteRequestSchema = launcherSaveBaseRequestSchema.extend({
  confirm: z.boolean()
});

const launcherSaveRestoreRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  backupPath: z.string().min(1),
  restoreSaveName: z.string().min(1).optional(),
  overwrite: z.boolean().optional()
});

const launcherCrashReportRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  fileName: z.string().min(1)
});

const launcherLogSearchRequestSchema = z.object({
  minecraftRoot: z.string().min(1),
  versionId: z.string().min(1),
  query: z.string().min(1)
});

export function validateLauncherStartRequest(payload: unknown): {
  minecraftRoot: string;
  javaPath: string;
  versionId: string;
} {
  const parsed = launcherStartRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    javaPath: validateJavaPath(parsed.javaPath),
    versionId: validateInstanceVersionId(parsed.versionId)
  };
}

export function validateLauncherRuntimeCheckRequest(payload: unknown): {
  minecraftRoot: string;
  javaPath: string;
  versionId: string;
} {
  const parsed = launcherRuntimeCheckRequestSchema.parse(payload);
  const trimmedJavaPath = parsed.javaPath.trim();
  const javaPath = trimmedJavaPath ? path.resolve(trimmedJavaPath) : '';
  const javaExecutableName = javaPath ? path.basename(javaPath).toLowerCase() : '';
  if (javaPath && !['java.exe', 'javaw.exe', 'java', 'javaw'].includes(javaExecutableName)) {
    throw new Error('javaPath must point to java.exe or javaw.exe');
  }
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    javaPath,
    versionId: validateInstanceVersionId(parsed.versionId)
  };
}

export function validateLauncherJavaPathRequest(payload: unknown): { javaPath: string } {
  const parsed = launcherJavaPathRequestSchema.parse(payload);
  return { javaPath: validateJavaPath(parsed.javaPath) };
}

export function validateLauncherManagedPathRequest(payload: unknown): {
  minecraftRoot: string;
  targetPath: string;
} {
  const parsed = launcherManagedPathRequestSchema.parse(payload);
  const minecraftRoot = validateMinecraftRoot(parsed.minecraftRoot);
  const targetPath = path.resolve(parsed.targetPath);
  if (targetPath !== minecraftRoot && !targetPath.startsWith(`${minecraftRoot}${path.sep}`)) {
    throw new Error('targetPath must be inside launcher minecraftRoot');
  }
  fs.statSync(targetPath);
  return { minecraftRoot, targetPath };
}

export function validateLauncherRepairPlanRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
} {
  const parsed = launcherRepairPlanRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId)
  };
}

export function validateLauncherRepairStartRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  confirm: boolean;
} {
  const parsed = launcherRepairStartRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    confirm: parsed.confirm
  };
}

export function validateLauncherRepairOpenTargetRequest(payload: unknown): {
  minecraftRoot: string;
  targetPath: string;
} {
  const parsed = launcherRepairOpenTargetRequestSchema.parse(payload);
  const minecraftRoot = validateMinecraftRoot(parsed.minecraftRoot);
  const targetPath = path.resolve(parsed.targetPath);
  const relative = path.relative(minecraftRoot, targetPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('targetPath must be inside minecraftRoot');
  }
  return { minecraftRoot, targetPath };
}

export function validateDownloadSourceSettingsRequest(payload: unknown) {
  const parsed = downloadSourceSettingsSchema.parse(payload);
  if (parsed.selectedSource === 'customMirror') {
    validateDownloadUrl(parsed.customMirrorBaseUrl, true);
  }
  return parsed;
}

export function validateLaunchProfileCreateRequest(payload: unknown): LaunchProfileInput {
  return normalizeLaunchProfileInput(launchProfileCreateRequestSchema.parse(payload));
}

export function validateLaunchProfileUpdateRequest(payload: unknown): {
  id: string;
  patch: LaunchProfilePatch;
} {
  const parsed = launchProfileUpdateRequestSchema.parse(payload);
  return {
    id: validateLaunchProfileId(parsed.id),
    patch: normalizeLaunchProfilePatch(parsed.patch)
  };
}

export function validateLaunchProfileCopyRequest(payload: unknown): {
  sourceId: string;
  id: string;
  name: string;
} {
  const parsed = launchProfileCopyRequestSchema.parse(payload);
  return {
    sourceId: validateLaunchProfileId(parsed.sourceId),
    id: validateLaunchProfileId(parsed.id),
    name: parsed.name
  };
}

export function validateLaunchProfileDeleteRequest(payload: unknown): {
  id: string;
  confirm: true;
} {
  const parsed = launchProfileDeleteRequestSchema.parse(payload);
  return { id: validateLaunchProfileId(parsed.id), confirm: parsed.confirm };
}

export function validateLaunchProfileIdRequest(payload: unknown): { id: string } {
  const parsed = launchProfileIdRequestSchema.parse(payload);
  return { id: validateLaunchProfileId(parsed.id) };
}

export function toLauncherIpcError(error: unknown): LauncherIpcError {
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const location = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    return {
      code: 'INVALID_REQUEST',
      message: `请求参数无效：${location}${issue?.message ?? '格式错误'}`
    };
  }
  const original = error instanceof Error ? error.message : String(error);
  const message = redactLocalPaths(redactSensitiveText(original)).slice(0, 500).trim();
  const code = /not found/i.test(original)
    ? 'NOT_FOUND'
    : /already exists|requires confirmation|当前.*运行|already running/i.test(original)
      ? 'CONFLICT'
      : 'OPERATION_FAILED';
  return {
    code,
    message: message || '操作失败，请检查设置和日志。'
  };
}

export function validateLauncherInstanceMetadataRequest(payload: unknown): {
  versionId: string;
  patch: z.infer<typeof instanceMetadataPatchSchema>;
} {
  const parsed = launcherInstanceMetadataRequestSchema.parse(payload);
  return {
    versionId: validateInstanceVersionId(parsed.versionId),
    patch: parsed.patch
  };
}

export function validateLauncherCopyInstanceRequest(payload: unknown): {
  minecraftRoot: string;
  sourceVersionId: string;
  newVersionId: string;
  displayName?: string;
} {
  const parsed = launcherCopyInstanceRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    sourceVersionId: validateInstanceVersionId(parsed.sourceVersionId),
    newVersionId: validateInstanceVersionId(parsed.newVersionId),
    displayName: parsed.displayName
  };
}

export function validateLauncherTrashInstanceRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  confirm: boolean;
} {
  const parsed = launcherTrashInstanceRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    confirm: parsed.confirm
  };
}

export function validateLauncherInstanceBackupRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
} {
  const parsed = launcherInstanceBackupRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId)
  };
}

export function validateLauncherInstanceRestoreRequest(payload: unknown): {
  minecraftRoot: string;
  backupPath: string;
  restoreVersionId?: string;
  overwrite?: boolean;
} {
  const parsed = launcherInstanceRestoreRequestSchema.parse(payload);
  const backupPath = resolveExistingFile(parsed.backupPath, 'backupPath');
  if (path.extname(backupPath).toLowerCase() !== '.zip') {
    throw new Error('backupPath must be a zip file');
  }
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    backupPath,
    restoreVersionId: parsed.restoreVersionId ? validateInstanceVersionId(parsed.restoreVersionId) : undefined,
    overwrite: parsed.overwrite
  };
}

export function validateLauncherModListRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
} {
  const parsed = launcherModListRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: launcherInstanceIdSchema.parse(validateInstanceVersionId(parsed.versionId))
  };
}

export function validateLauncherProbePathsRequest(payload: unknown): {
  minecraftRoot: string;
  javaPath: string;
} {
  const parsed = launcherProbePathsRequestSchema.parse(payload);
  return { minecraftRoot: parsed.minecraftRoot.trim(), javaPath: parsed.javaPath.trim() };
}

export function validateLauncherInstanceExportRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  outputPath: string;
  name?: string;
  version?: string;
} {
  const parsed = launcherInstanceExportRequestSchema.parse(payload);
  if (!path.isAbsolute(parsed.outputPath) || parsed.outputPath.includes('\0')
    || path.extname(parsed.outputPath).toLowerCase() !== '.mrpack') {
    throw new Error('outputPath must be an absolute .mrpack path');
  }
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    outputPath: parsed.outputPath,
    name: parsed.name,
    version: parsed.version
  };
}

export function validateLauncherModToggleRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  fileName: string;
  enabled: boolean;
} {
  const parsed = launcherModToggleRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    fileName: validateModJarFileName(parsed.fileName),
    enabled: parsed.enabled
  };
}

export function validateLauncherModTrashRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  fileName: string;
} {
  const parsed = launcherModTrashRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    fileName: validateModJarFileName(parsed.fileName)
  };
}

export function validateLauncherModRestoreRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  trashFileName: string;
  fileName: string;
} {
  const parsed = launcherModRestoreRequestSchema.parse(payload);
  if (parsed.trashFileName !== path.basename(parsed.trashFileName) || parsed.trashFileName.includes('\0')) {
    throw new Error('trashFileName must be a file name, not a path');
  }
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    trashFileName: parsed.trashFileName,
    fileName: validateModJarFileName(parsed.fileName)
  };
}

export function validateLauncherPackToggleRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  fileName: string;
  enabled: boolean;
} {
  const parsed = launcherPackToggleRequestSchema.parse(payload);
  const fileName = parsed.fileName.trim();
  if (!fileName || fileName !== path.basename(fileName) || fileName.includes('\0')) {
    throw new Error('fileName must be a pack file name, not a path');
  }
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    fileName,
    enabled: parsed.enabled
  };
}

export function validateLauncherConfigFileRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  relativePath: string;
} {
  const parsed = launcherConfigFileRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    relativePath: validateConfigRelativePath(parsed.relativePath)
  };
}

export function validateLauncherSaveCopyRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  saveName: string;
  newSaveName: string;
} {
  const parsed = launcherSaveCopyRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    saveName: validateFolderName(parsed.saveName, 'saveName'),
    newSaveName: validateFolderName(parsed.newSaveName, 'newSaveName')
  };
}

export function validateLauncherSaveDeleteRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  saveName: string;
  confirm: boolean;
} {
  const parsed = launcherSaveDeleteRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    saveName: validateFolderName(parsed.saveName, 'saveName'),
    confirm: parsed.confirm
  };
}

export function validateLauncherSaveBackupRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  saveName: string;
} {
  const parsed = launcherSaveBaseRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    saveName: validateFolderName(parsed.saveName, 'saveName')
  };
}

export function validateLauncherSaveRestoreRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  backupPath: string;
  restoreSaveName?: string;
  overwrite?: boolean;
} {
  const parsed = launcherSaveRestoreRequestSchema.parse(payload);
  const backupPath = resolveExistingFile(parsed.backupPath, 'backupPath');
  if (path.extname(backupPath).toLowerCase() !== '.zip') throw new Error('backupPath must be a zip file');
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    backupPath,
    restoreSaveName: parsed.restoreSaveName ? validateFolderName(parsed.restoreSaveName, 'restoreSaveName') : undefined,
    overwrite: parsed.overwrite
  };
}

export function validateLauncherCrashReportRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  fileName: string;
} {
  const parsed = launcherCrashReportRequestSchema.parse(payload);
  const fileName = parsed.fileName.trim();
  if (!fileName || fileName !== path.basename(fileName) || fileName.includes('\0')) {
    throw new Error('fileName must be a crash report file name, not a path');
  }
  if (!fileName.toLowerCase().endsWith('.txt')) throw new Error('fileName must be a .txt crash report');
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    fileName
  };
}

export function validateLauncherLogSearchRequest(payload: unknown): {
  minecraftRoot: string;
  versionId: string;
  query: string;
} {
  const parsed = launcherLogSearchRequestSchema.parse(payload);
  return {
    minecraftRoot: validateMinecraftRoot(parsed.minecraftRoot),
    versionId: validateInstanceVersionId(parsed.versionId),
    query: parsed.query.trim()
  };
}

function validateModJarFileName(fileName: string): string {
  if (fileName !== path.basename(fileName) || fileName.includes('\0')) {
    throw new Error('fileName must be a mod file name, not a path');
  }
  if (!/\.jar(\.disabled)?$/i.test(fileName)) {
    throw new Error('fileName must be a .jar or .jar.disabled file');
  }
  return fileName;
}

function normalizeLaunchProfileInput(input: LaunchProfileInput): LaunchProfileInput {
  const normalized: LaunchProfileInput = {
    ...input,
    id: validateLaunchProfileId(input.id),
    versionId: validateLaunchProfileVersionId(input.versionId)
  };
  if (input.javaPath !== undefined) {
    normalized.javaPath = input.javaPath.trim() ? validateJavaPath(input.javaPath) : '';
  }
  if (input.resourcePacks !== undefined) {
    if (input.resourcePacks.length > 100) throw new Error('resourcePacks cannot contain more than 100 entries');
    normalized.resourcePacks = input.resourcePacks.map(validateIpcPackFileName);
  }
  if (input.shaderPack !== undefined) {
    normalized.shaderPack = input.shaderPack ? validateIpcPackFileName(input.shaderPack) : '';
  }
  return normalized;
}

function normalizeLaunchProfilePatch(patch: LaunchProfilePatch): LaunchProfilePatch {
  const normalized: LaunchProfilePatch = { ...patch };
  if (patch.versionId !== undefined) {
    normalized.versionId = validateLaunchProfileVersionId(patch.versionId);
  }
  if (patch.javaPath !== undefined) {
    normalized.javaPath = patch.javaPath.trim() ? validateJavaPath(patch.javaPath) : '';
  }
  if (patch.resourcePacks !== undefined) {
    if (patch.resourcePacks.length > 100) throw new Error('resourcePacks cannot contain more than 100 entries');
    normalized.resourcePacks = patch.resourcePacks.map(validateIpcPackFileName);
  }
  if (patch.shaderPack !== undefined) {
    normalized.shaderPack = patch.shaderPack ? validateIpcPackFileName(patch.shaderPack) : '';
  }
  return normalized;
}

function validateIpcPackFileName(value: string): string {
  const fileName = validatePackFileName(value);
  if (/^[A-Za-z]:/.test(fileName) || path.win32.isAbsolute(fileName) || path.posix.isAbsolute(fileName)) {
    throw new Error('pack file must be a file name, not a drive or absolute path');
  }
  return fileName;
}

function redactLocalPaths(value: string): string {
  return value
    .replace(/[A-Za-z]:[\\/][^\r\n]*/g, '[LOCAL_PATH]')
    .replace(/\\\\[^\\\r\n'"]+\\[^\\\r\n'"]+(?:\\[^\\\r\n'"]+)*/g, '[LOCAL_PATH]')
    .replace(/(['"])\/[^'"\r\n]+\1/g, '$1[LOCAL_PATH]$1')
    .replace(/(^|\s)\/(?:[^/\s]+\/)+[^\s]*/g, '$1[LOCAL_PATH]');
}

function resolveExistingFile(value: string, label: string): string {
  const absolutePath = path.resolve(value);
  const stat = fs.statSync(absolutePath);
  if (!stat.isFile()) {
    throw new Error(`${label} must be a file`);
  }
  return absolutePath;
}

function validateFolderName(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error(`${label} must be a folder name, not a path`);
  }
  return trimmed;
}

function validateConfigRelativePath(value: string): string {
  const normalized = value.trim().replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error('config path must be relative');
  }
  const clean = path.posix.normalize(normalized);
  if (clean === '..' || clean.startsWith('../') || clean.includes('/../')) {
    throw new Error('config path must stay inside allowed config directories');
  }
  if (!['config', 'defaultconfigs', 'kubejs/config'].some((root) => clean === root || clean.startsWith(`${root}/`))) {
    throw new Error('config path must be inside config, defaultconfigs or kubejs/config');
  }
  if (!['.toml', '.json', '.cfg', '.properties', '.txt', '.yml', '.yaml'].includes(path.extname(clean).toLowerCase())) {
    throw new Error('config extension is not supported for preview');
  }
  return clean;
}
