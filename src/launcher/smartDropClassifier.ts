import fs from 'node:fs/promises';
import path from 'node:path';
import { ZipReader } from '@zip.js/zip.js/index-native.js';
import { NodeRandomAccessReader } from '../localization/nodeRandomAccessReader.js';

export type SmartDropKind =
  | 'modpack'
  | 'mod'
  | 'world'
  | 'shaderpack'
  | 'resourcepack'
  | 'datapack'
  | 'skin_or_cover'
  | 'cover'
  | 'config_backup'
  | 'unknown';

export type ClassifiedDropFile = {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  kind: SmartDropKind;
  detail: string;
  suggestedName?: string;
};

const MODPACK_MARKERS = new Set([
  'modrinth.index.json',
  'mcbbs.packmeta',
  'mmc-pack.json',
  'instance.cfg'
]);

async function inspectZipFileEntries(filePath: string): Promise<string[]> {
  const reader = new NodeRandomAccessReader(filePath);
  const zip = new ZipReader(reader, {
    useWebWorkers: false,
    checkSignature: false,
    checkOverlappingEntry: false
  });
  const names: string[] = [];
  try {
    await reader.init();
    for await (const entry of zip.getEntriesGenerator()) {
      names.push(entry.filename.replace(/\\/g, '/'));
      if (names.length >= 4_000) break;
    }
    return names;
  } finally {
    try {
      await zip.close();
    } finally {
      await reader.close();
    }
  }
}

export async function classifyDropFile(filePath: string): Promise<ClassifiedDropFile> {
  const cleanPath = filePath.trim();
  const fileName = path.basename(cleanPath);
  const stat = await fs.stat(cleanPath).catch(() => undefined);
  if (!stat?.isFile()) {
    return { filePath: cleanPath, fileName, sizeBytes: 0, kind: 'unknown', detail: '文件不存在或不是普通文件' };
  }
  const ext = path.extname(fileName).toLowerCase();
  const baseName = fileName.slice(0, fileName.length - ext.length) || fileName;

  if (ext === '.mrpack') {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'modpack',
      detail: 'Modrinth 整合包 (.mrpack)',
      suggestedName: baseName
    };
  }

  if (ext === '.jar') {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'mod',
      detail: 'Minecraft 模组 (.jar)'
    };
  }

  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
    if (ext === '.png') {
      try {
        const fh = await fs.open(cleanPath, 'r');
        try {
          const head = Buffer.alloc(24);
          const { bytesRead } = await fh.read(head, 0, 24, 0);
          if (
            bytesRead >= 24
            && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
          ) {
            const width = head.readUInt32BE(16);
            const height = head.readUInt32BE(20);
            if ((width === 64 && (height === 64 || height === 32)) || (width === 128 && height === 128)) {
              return {
                filePath: cleanPath,
                fileName,
                sizeBytes: stat.size,
                kind: 'skin_or_cover',
                detail: `Minecraft 皮肤规格图片（${width}×${height} PNG），可设为离线皮肤或实例封面`
              };
            }
          }
        } finally {
          await fh.close();
        }
      } catch {
        /* fall through to cover */
      }
    }
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'cover',
      detail: '图片文件（可设为当前实例封面）'
    };
  }

  if (ext !== '.zip') {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'unknown',
      detail: `不支持的文件格式（${ext || '无扩展名'}）`
    };
  }

  let entries: string[];
  try {
    entries = await inspectZipFileEntries(cleanPath);
  } catch {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'unknown',
      detail: '无法读取压缩包内容'
    };
  }

  const lowerEntries = entries.map((e) => e.toLowerCase());
  const topLevelFiles = new Set(
    lowerEntries
      .map((e) => e.replace(/^\/+/, ''))
      .filter((e) => !e.includes('/'))
  );

  // 0. CraftDeck launcher config backup bundle
  if (topLevelFiles.has('craftdeck-config-manifest.json')) {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'config_backup',
      detail: 'CraftDeck 启动器配置备份包（一键恢复设置、服务器与实例标签）'
    };
  }

  // 1. Modpack detection (Modrinth / CurseForge / MCBBS / HMCL / MultiMC)
  for (const marker of MODPACK_MARKERS) {
    if (topLevelFiles.has(marker) || lowerEntries.some((e) => e.endsWith(`/${marker}`) && e.split('/').length <= 2)) {
      return {
        filePath: cleanPath,
        fileName,
        sizeBytes: stat.size,
        kind: 'modpack',
        detail: '整合包压缩包（自动导入为新实例）',
        suggestedName: baseName
      };
    }
  }
  // CurseForge manifest.json (distinguish from CraftDeck save backup by checking if save/level.dat exists)
  const hasManifestJson = topLevelFiles.has('manifest.json')
    || lowerEntries.some((e) => e.endsWith('/manifest.json') && e.split('/').length <= 2);
  const levelDatEntry = entries.find((e) => {
    const clean = e.replace(/^\/+/, '');
    const lower = clean.toLowerCase();
    return lower === 'level.dat' || (lower.endsWith('/level.dat') && clean.split('/').length <= 3);
  });

  if (hasManifestJson && !levelDatEntry) {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'modpack',
      detail: 'CurseForge / 通用整合包 (.zip)',
      suggestedName: baseName
    };
  }

  // 2. Minecraft World / Map archive (contains level.dat)
  if (levelDatEntry) {
    const clean = levelDatEntry.replace(/^\/+/, '');
    const parts = clean.split('/');
    const suggestedName = parts.length >= 2 && parts[0] && parts[0].toLowerCase() !== 'save'
      ? parts[parts.length - 2]!
      : baseName;
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'world',
      detail: 'Minecraft 世界地图存档（含 level.dat）',
      suggestedName
    };
  }

  // 3. Shader pack (contains shaders/ directory or shaders.properties)
  const hasShaders = lowerEntries.some(
    (e) =>
      e.startsWith('shaders/')
      || e.includes('/shaders/')
      || e.endsWith('shaders.properties')
      || e.endsWith('.fsh')
      || e.endsWith('.vsh')
  );
  if (hasShaders) {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'shaderpack',
      detail: '光影包（将安装到 shaderpacks）'
    };
  }

  // 4. Resource pack vs Datapack (both have pack.mcmeta)
  const hasPackMcmeta = topLevelFiles.has('pack.mcmeta')
    || lowerEntries.some((e) => e.endsWith('/pack.mcmeta') && e.split('/').length <= 2);
  if (hasPackMcmeta) {
    const hasData = lowerEntries.some((e) => e.startsWith('data/') || e.includes('/data/'));
    const hasAssets = lowerEntries.some((e) => e.startsWith('assets/') || e.includes('/assets/'));
    if (hasData && !hasAssets) {
      return {
        filePath: cleanPath,
        fileName,
        sizeBytes: stat.size,
        kind: 'datapack',
        detail: '世界数据包（含 pack.mcmeta 与 data/）'
      };
    }
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'resourcepack',
      detail: '材质资源包（将安装到 resourcepacks）'
    };
  }

  return {
    filePath: cleanPath,
    fileName,
    sizeBytes: stat.size,
    kind: 'unknown',
    detail: '未能识别该压缩包类型'
  };
}

export async function classifyDropFiles(filePaths: readonly string[]): Promise<ClassifiedDropFile[]> {
  const unique = Array.from(new Set(filePaths.map((p) => p.trim()).filter(Boolean))).slice(0, 40);
  return Promise.all(unique.map((filePath) => classifyDropFile(filePath)));
}
