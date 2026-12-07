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

const MAX_INSPECT_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SCAN_ENTRIES = 25_000;

function sanitizeSuggestedName(raw: string, fallback: string): string {
  const clean = raw
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 64);
  if (!clean || clean === '.' || clean === '..') return fallback.slice(0, 64) || 'world';
  return clean;
}

async function hasZipMagic(filePath: string): Promise<boolean> {
  try {
    const fh = await fs.open(filePath, 'r');
    try {
      const head = Buffer.alloc(4);
      const { bytesRead } = await fh.read(head, 0, 4, 0);
      return bytesRead >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05) && (head[3] === 0x04 || head[3] === 0x06);
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

async function inspectZipFileEntries(filePath: string): Promise<string[]> {
  const reader = new NodeRandomAccessReader(filePath);
  const zip = new ZipReader(reader, {
    useWebWorkers: false,
    checkSignature: false,
    checkOverlappingEntry: false
  });
  const names: string[] = [];
  let scanned = 0;
  try {
    await reader.init();
    for await (const entry of zip.getEntriesGenerator()) {
      scanned += 1;
      const norm = entry.filename.replace(/\\/g, '/').replace(/^\/+/, '');
      if (norm && !norm.includes('\0') && !norm.split('/').some((seg) => seg === '..')) {
        // Always retain shallow markers (depth <= 3) even in massive packs/maps
        const depth = norm.split('/').length;
        if (names.length < 4_000 || depth <= 3) {
          names.push(norm);
        }
      }
      if (scanned >= MAX_SCAN_ENTRIES) break;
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
  if (!cleanPath || cleanPath.includes('\0') || /^(\\\\|\/\/)/.test(cleanPath)) {
    return { filePath: cleanPath, fileName, sizeBytes: 0, kind: 'unknown', detail: '仅支持本地文件路径' };
  }
  const stat = await fs.lstat(cleanPath).catch(() => undefined);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    return { filePath: cleanPath, fileName, sizeBytes: 0, kind: 'unknown', detail: '文件不存在或不是本地普通文件' };
  }
  const ext = path.extname(fileName).toLowerCase();
  const baseName = sanitizeSuggestedName(fileName.slice(0, fileName.length - ext.length) || fileName, 'item');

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
    if (stat.size < 22 || !(await hasZipMagic(cleanPath))) {
      return {
        filePath: cleanPath,
        fileName,
        sizeBytes: stat.size,
        kind: 'unknown',
        detail: '损坏或无效的 .jar 文件（非有效压缩格式）'
      };
    }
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

  if (stat.size > MAX_INSPECT_ZIP_BYTES) {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'unknown',
      detail: '压缩包超过 2 GB 上限，请手动导入'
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
    const rawSuggested = parts.length >= 2 && parts[0] && parts[0].toLowerCase() !== 'save'
      ? parts[parts.length - 2]!
      : baseName;
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'world',
      detail: 'Minecraft 世界地图存档（含 level.dat）',
      suggestedName: sanitizeSuggestedName(rawSuggested, baseName)
    };
  }

  // 3. Top-level OptiFine/Iris shader pack (shaders/ at root or single wrapper folder, NOT assets/minecraft/shaders/)
  const hasPackMcmeta = topLevelFiles.has('pack.mcmeta')
    || lowerEntries.some((e) => e.endsWith('/pack.mcmeta') && e.split('/').length <= 2);
  const hasAssets = lowerEntries.some((e) => e.startsWith('assets/') || /^[^/]+\/assets\//.test(e));
  const hasTopLevelShaderPack = lowerEntries.some(
    (e) =>
      e.startsWith('shaders/')
      || /^[^/]+\/shaders\//.test(e)
      || e === 'shaders.properties'
      || /^[^/]+\/shaders\.properties$/.test(e)
  );

  if (hasTopLevelShaderPack && !(hasPackMcmeta && hasAssets)) {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'shaderpack',
      detail: '光影包（将安装到 shaderpacks）'
    };
  }

  // 4. Resource pack vs Datapack (both have pack.mcmeta; supports 1.17+ resourcepacks containing assets/minecraft/shaders/*.fsh!)
  if (hasPackMcmeta) {
    const hasData = lowerEntries.some((e) => e.startsWith('data/') || /^[^/]+\/data\//.test(e));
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

  // Fallback for shaderpacks packaged with bare .fsh/.vsh and no pack.mcmeta
  if (lowerEntries.some((e) => e.endsWith('.fsh') || e.endsWith('.vsh'))) {
    return {
      filePath: cleanPath,
      fileName,
      sizeBytes: stat.size,
      kind: 'shaderpack',
      detail: '光影包（将安装到 shaderpacks）'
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
