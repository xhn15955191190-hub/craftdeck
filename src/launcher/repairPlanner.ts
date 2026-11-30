import fs from 'node:fs/promises';
import path from 'node:path';
import {
  defaultDownloadSourceSettings,
  repairPlanSchema,
  type DownloadSourceSettings,
  type RepairItem,
  type RepairItemType,
  type RepairPlan
} from './downloadSchemas.js';
import { resolveDownloadUrl } from './downloadSources.js';
import { verifyFileIntegrity } from './hashVerifier.js';
import type { MinecraftDownloadDescriptor, ParsedMinecraftVersion } from './launcherSchemas.js';
import { validateMinecraftRoot } from './launcherSettings.js';
import { parseInstalledVersion } from './versionParser.js';
import {
  minecraftNativeArch,
  minecraftOsName,
  resolveLauncherPlatformContext,
  type LauncherPlatformContext
} from './platform.js';

type AssetIndex = { objects?: Record<string, { hash?: string; size?: number }> };

export async function createRepairPlan(options: {
  minecraftRoot: string;
  versionId: string;
  sourceSettings?: DownloadSourceSettings;
  now?: () => string;
  environment?: Partial<LauncherPlatformContext>;
}): Promise<RepairPlan> {
  const minecraftRoot = validateMinecraftRoot(options.minecraftRoot);
  const versionId = validateVersionId(options.versionId);
  const sourceSettings = options.sourceSettings ?? defaultDownloadSourceSettings;
  const categories = {
    missingVersionJar: [] as RepairItem[],
    missingLibraries: [] as RepairItem[],
    missingAssetsIndex: [] as RepairItem[],
    missingAssetsObjects: [] as RepairItem[],
    missingNatives: [] as RepairItem[]
  };
  const warnings: string[] = [];

  let version: ParsedMinecraftVersion;
  try {
    version = await parseInstalledVersion(minecraftRoot, versionId, options.environment);
  } catch (error) {
    const targetPath = path.join(minecraftRoot, 'versions', versionId, `${versionId}.json`);
    const item = manualItem({
      type: 'version_json',
      label: `${versionId}.json`,
      targetPath,
      minecraftRoot,
      sourceSettings,
      reason: `版本 JSON 缺失或无法读取，只能手动处理：${error instanceof Error ? error.message : String(error)}`
    });
    return finalizePlan({ minecraftRoot, versionId, categories, warnings, extraUnsupported: [item], now: options.now });
  }

  const versionJarPath = version.clientJarPath ?? path.join(minecraftRoot, 'versions', versionId, `${versionId}.jar`);
  if (!(await isFile(versionJarPath))) {
    categories.missingVersionJar.push(buildItem({
      type: 'version_jar',
      label: `${versionId}.jar`,
      targetPath: versionJarPath,
      minecraftRoot,
      descriptor: version.clientDownload,
      sourceSettings
    }));
  } else if (hasIntegrityMetadata(version.clientDownload)) {
    const integrity = await verifyFileIntegrity(versionJarPath, {
      sha1: version.clientDownload.sha1!,
      size: version.clientDownload.size!
    });
    if (!integrity.ok) {
      categories.missingVersionJar.push(manualItem({
        type: 'version_jar',
        label: `${versionId}.jar`,
        targetPath: versionJarPath,
        minecraftRoot,
        descriptor: version.clientDownload,
        sourceSettings,
        reason: `现有 version jar 疑似损坏，默认不覆盖，只能手动备份或移除后重新扫描：${integrity.reason}`
      }));
    }
  }

  for (const library of version.libraries) {
    if (library.classpath !== false) {
      const target = safeMetadataTarget(minecraftRoot, path.join('libraries', library.path));
      if (!target.ok) {
        categories.missingLibraries.push(manualItem({
          type: 'library',
          label: library.name,
          targetPath: path.join(minecraftRoot, 'libraries'),
          minecraftRoot,
          sourceSettings,
          reason: target.reason
        }));
      } else if (!(await isFile(target.path))) {
        categories.missingLibraries.push(buildItem({
          type: 'library',
          label: library.name,
          targetPath: target.path,
          minecraftRoot,
          descriptor: library.download,
          sourceSettings
        }));
      } else if (hasIntegrityMetadata(library.download)) {
        const integrity = await verifyFileIntegrity(target.path, {
          sha1: library.download.sha1,
          size: library.download.size
        });
        if (!integrity.ok) {
          categories.missingLibraries.push(manualItem({
            type: 'library',
            label: library.name,
            targetPath: target.path,
            minecraftRoot,
            descriptor: library.download,
            sourceSettings,
            reason: `现有 library 文件疑似损坏，默认不覆盖，只能手动备份或移除后重新扫描：${integrity.reason}`
          }));
        }
      }
    }
    const native = selectNativeDownload(
      library.natives,
      library.classifiers,
      resolveLauncherPlatformContext(options.environment)
    );
    if (native) {
      if (!native.descriptor) {
        categories.missingNatives.push(manualItem({
          type: 'native',
          label: `${library.name} (${native.classifier})`,
          targetPath: path.join(minecraftRoot, 'libraries'),
          minecraftRoot,
          sourceSettings,
          reason: `native classifier ${native.classifier} 缺少下载元数据，只能手动处理。`
        }));
      } else {
        const nativeTarget = safeMetadataTarget(
          minecraftRoot,
          path.join('libraries', native.descriptor.path || 'invalid-native-path')
        );
        if (!nativeTarget.ok || !(await isFile(nativeTarget.path))) {
          categories.missingNatives.push(manualItem({
            type: 'native',
            label: `${library.name} (${native.classifier})`,
            targetPath: nativeTarget.ok ? nativeTarget.path : path.join(minecraftRoot, 'libraries'),
            minecraftRoot,
            sourceSettings,
            descriptor: native.descriptor,
            reason: nativeTarget.ok
              ? '第一阶段只检测 native archive，不自动下载或解压 native 文件。'
              : nativeTarget.reason
          }));
        } else if (hasIntegrityMetadata(native.descriptor)) {
          const integrity = await verifyFileIntegrity(nativeTarget.path, {
            sha1: native.descriptor.sha1,
            size: native.descriptor.size
          });
          if (!integrity.ok) {
            categories.missingNatives.push(manualItem({
              type: 'native',
              label: `${library.name} (${native.classifier})`,
              targetPath: nativeTarget.path,
              minecraftRoot,
              sourceSettings,
              descriptor: native.descriptor,
              reason: `现有 native archive 疑似损坏，只能手动备份或移除后重新扫描：${integrity.reason}`
            }));
          }
        }
      }
    }
  }

  if (version.assetIndexId) {
    const assetIndexTarget = safeMetadataTarget(
      minecraftRoot,
      path.join('assets', 'indexes', `${version.assetIndexId}.json`)
    );
    if (!assetIndexTarget.ok) {
      categories.missingAssetsIndex.push(manualItem({
        type: 'assets_index',
        label: `${version.assetIndexId}.json`,
        targetPath: path.join(minecraftRoot, 'assets', 'indexes'),
        minecraftRoot,
        descriptor: version.assetIndex,
        sourceSettings,
        reason: assetIndexTarget.reason
      }));
    } else if (!(await isFile(assetIndexTarget.path))) {
      categories.missingAssetsIndex.push(buildItem({
        type: 'assets_index',
        label: `${version.assetIndexId}.json`,
        targetPath: assetIndexTarget.path,
        minecraftRoot,
        descriptor: version.assetIndex,
        sourceSettings
      }));
      warnings.push('assets index 修复完成后需要重新扫描，才能检测缺失的 assets objects。');
    } else {
      if (hasIntegrityMetadata(version.assetIndex)) {
        const integrity = await verifyFileIntegrity(assetIndexTarget.path, {
          sha1: version.assetIndex.sha1,
          size: version.assetIndex.size
        });
        if (!integrity.ok) {
          categories.missingAssetsIndex.push(manualItem({
            type: 'assets_index',
            label: `${version.assetIndexId}.json`,
            targetPath: assetIndexTarget.path,
            minecraftRoot,
            descriptor: version.assetIndex,
            sourceSettings,
            reason: `现有 assets index 疑似损坏，默认不覆盖，只能手动备份或移除后重新扫描：${integrity.reason}`
          }));
        }
      }
      await planAssetObjects(
        assetIndexTarget.path,
        minecraftRoot,
        sourceSettings,
        categories.missingAssetsObjects,
        warnings
      );
    }
  }

  return finalizePlan({ minecraftRoot, versionId, categories, warnings, now: options.now });
}

async function planAssetObjects(
  assetIndexPath: string,
  minecraftRoot: string,
  sourceSettings: DownloadSourceSettings,
  output: RepairItem[],
  warnings: string[]
): Promise<void> {
  let index: AssetIndex;
  try {
    index = JSON.parse(await fs.readFile(assetIndexPath, 'utf8')) as AssetIndex;
  } catch (error) {
    warnings.push(`assets index 无法解析：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const [name, object] of Object.entries(index.objects ?? {})) {
    const hash = typeof object.hash === 'string' ? object.hash.toLowerCase() : '';
    const size = typeof object.size === 'number' ? object.size : undefined;
    if (!/^[a-f0-9]{40}$/.test(hash)) {
      warnings.push(`assets object ${name} 缺少有效 SHA-1，已跳过自动修复。`);
      continue;
    }
    const targetPath = path.join(minecraftRoot, 'assets', 'objects', hash.slice(0, 2), hash);
    if (!(await isFile(targetPath))) {
      output.push(buildItem({
        type: 'assets_object',
        label: name,
        targetPath,
        minecraftRoot,
        descriptor: { sha1: hash, size },
        assetHash: hash,
        sourceSettings
      }));
      continue;
    }
    if (hasIntegrityMetadata({ sha1: hash, size })) {
      const integrity = await verifyFileIntegrity(targetPath, {
        sha1: hash,
        size: size!
      });
      if (!integrity.ok) {
        output.push(manualItem({
          type: 'assets_object',
          label: name,
          targetPath,
          minecraftRoot,
          descriptor: { sha1: hash, size },
          assetHash: hash,
          sourceSettings,
          reason: `现有 assets object 疑似损坏，默认不覆盖，只能手动备份或移除后重新扫描：${integrity.reason}`
        }));
      }
    }
  }
}

function buildItem(options: {
  type: RepairItemType;
  label: string;
  targetPath: string;
  minecraftRoot: string;
  descriptor?: MinecraftDownloadDescriptor;
  assetHash?: string;
  sourceSettings: DownloadSourceSettings;
}): RepairItem {
  const descriptor = options.descriptor;
  const resolved = resolveDownloadUrl({
    metadataUrl: descriptor?.url,
    assetHash: options.assetHash,
    settings: options.sourceSettings
  });
  const metadataComplete = Boolean(resolved.url && hasIntegrityMetadata(descriptor));
  const reason = metadataComplete
    ? '版本元数据完整，可在用户确认后下载并校验。'
    : `自动修复需要有效的 URL、SHA-1 和 size。${resolved.reason ? ` ${resolved.reason}` : ''}`;
  return {
    id: `${options.type}:${relativePath(options.minecraftRoot, options.targetPath)}`,
    type: options.type,
    label: options.label,
    targetPath: path.resolve(options.targetPath),
    relativePath: relativePath(options.minecraftRoot, options.targetPath),
    url: resolved.url,
    sha1: descriptor?.sha1?.toLowerCase(),
    size: descriptor?.size,
    source: resolved.source,
    canAutoRepair: metadataComplete,
    reason
  };
}

function manualItem(options: {
  type: RepairItemType;
  label: string;
  targetPath: string;
  minecraftRoot: string;
  sourceSettings: DownloadSourceSettings;
  descriptor?: MinecraftDownloadDescriptor;
  assetHash?: string;
  reason: string;
}): RepairItem {
  return { ...buildItem(options), canAutoRepair: false, reason: options.reason };
}

function finalizePlan(options: {
  minecraftRoot: string;
  versionId: string;
  categories: {
    missingVersionJar: RepairItem[];
    missingLibraries: RepairItem[];
    missingAssetsIndex: RepairItem[];
    missingAssetsObjects: RepairItem[];
    missingNatives: RepairItem[];
  };
  warnings: string[];
  extraUnsupported?: RepairItem[];
  now?: () => string;
}): RepairPlan {
  const allItems = Object.values(options.categories).flat();
  const unsupportedItems = [
    ...allItems.filter((item) => !item.canAutoRepair),
    ...(options.extraUnsupported ?? [])
  ];
  return repairPlanSchema.parse({
    versionId: options.versionId,
    minecraftRoot: options.minecraftRoot,
    generatedAt: options.now?.() ?? new Date().toISOString(),
    ...options.categories,
    unsupportedItems,
    warnings: options.warnings,
    summary: {
      autoRepairCount: allItems.filter((item) => item.canAutoRepair).length,
      manualCount: unsupportedItems.length,
      totalDownloadBytes: allItems
        .filter((item) => item.canAutoRepair)
        .reduce((total, item) => total + (item.size ?? 0), 0)
    }
  });
}

function safeMetadataTarget(root: string, relative: string): { ok: true; path: string } | { ok: false; reason: string } {
  if (path.isAbsolute(relative)) return { ok: false, reason: '目标路径越界：元数据包含绝对路径。' };
  const target = path.resolve(root, relative);
  if (!isPathInsideRoot(root, target)) return { ok: false, reason: '目标路径越界，不在 minecraftRoot 内。' };
  return { ok: true, path: target };
}

export function isPathInsideRoot(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function relativePath(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

function validateVersionId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || path.basename(trimmed) !== trimmed) {
    throw new Error('Minecraft versionId 无效。');
  }
  return trimmed;
}

function selectNativeDownload(
  natives: Record<string, string> | undefined,
  classifiers: Record<string, MinecraftDownloadDescriptor> | undefined,
  environment: LauncherPlatformContext
): { classifier: string; descriptor?: MinecraftDownloadDescriptor } | undefined {
  if (!natives) return undefined;
  const osName = minecraftOsName(environment.platform);
  const template = natives[osName];
  if (!template) return undefined;
  const arch = minecraftNativeArch(environment.arch);
  const classifier = template.replace('${arch}', arch);
  return { classifier, descriptor: classifiers?.[classifier] };
}

function hasIntegrityMetadata(
  descriptor: MinecraftDownloadDescriptor | undefined
): descriptor is MinecraftDownloadDescriptor & { sha1: string; size: number } {
  return Boolean(
    descriptor?.sha1
    && /^[a-f0-9]{40}$/i.test(descriptor.sha1)
    && Number.isInteger(descriptor.size)
    && (descriptor.size ?? -1) >= 0
  );
}

async function isFile(value: string): Promise<boolean> {
  try {
    return (await fs.stat(value)).isFile();
  } catch {
    return false;
  }
}
