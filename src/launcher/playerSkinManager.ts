import fs from 'node:fs/promises';
import path from 'node:path';
import { writeZipArchive } from '../desktop/backupService.js';

export type AccountSkinInfo = {
  accountId: string;
  source: 'offline-custom' | 'mojang' | 'authlib' | 'none';
  skinDataUrl?: string;
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SKIN_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function safeAccountFileKey(accountId: string): string {
  const clean = accountId.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80);
  if (!clean) throw new Error('账号 ID 无效');
  return clean;
}

function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

function isSafePublicSkinUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === 'localhost'
      || host === '::1'
      || host === '0.0.0.0'
      || host.endsWith('.local')
      || host.endsWith('.internal')
      || /^127\./.test(host)
      || /^10\./.test(host)
      || /^192\.168\./.test(host)
      || /^169\.254\./.test(host)
      || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
      || /^(fc|fd|fe80)/i.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readResponseWithCap(res: Response, maxBytes: number): Promise<Buffer | null> {
  const lenHeader = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) return null;
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return ab.byteLength <= maxBytes ? Buffer.from(ab) : null;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  }
}

export async function saveOfflineSkin(options: {
  skinsDir: string;
  accountId: string;
  sourcePngPath: string;
}): Promise<AccountSkinInfo> {
  if (!options.sourcePngPath || options.sourcePngPath.includes('\0') || /^(\\\\|\/\/)/.test(options.sourcePngPath)) {
    throw new Error('皮肤路径必须为本地 PNG 文件');
  }
  const stat = await fs.lstat(options.sourcePngPath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SKIN_BYTES) {
    throw new Error('皮肤文件必须为 2 MB 以内的本地 PNG 图片');
  }
  const buf = await fs.readFile(options.sourcePngPath);
  if (!isPngBuffer(buf)) {
    throw new Error('所选文件不是有效的 PNG 皮肤图片');
  }
  await fs.mkdir(options.skinsDir, { recursive: true });
  const dest = path.join(options.skinsDir, `${safeAccountFileKey(options.accountId)}.png`);
  await fs.writeFile(dest, buf);
  return {
    accountId: options.accountId,
    source: 'offline-custom',
    skinDataUrl: `data:image/png;base64,${buf.toString('base64')}`
  };
}

export async function clearOfflineSkin(options: { skinsDir: string; accountId: string }): Promise<void> {
  const dest = path.join(options.skinsDir, `${safeAccountFileKey(options.accountId)}.png`);
  await fs.rm(dest, { force: true }).catch(() => undefined);
}

async function fetchRemoteSkinPng(options: {
  provider: 'microsoft' | 'authlib';
  profileId: string;
  serverUrl?: string;
  fetcher?: typeof fetch;
}): Promise<Buffer | null> {
  const fetcher = options.fetcher ?? fetch;
  const cleanUuid = options.profileId.replace(/-/g, '').trim();
  if (!/^[a-f\d]{32}$/i.test(cleanUuid)) return null;

  let profileEndpoint = `https://sessionserver.mojang.com/session/minecraft/profile/${cleanUuid}`;
  if (options.provider === 'authlib') {
    if (!options.serverUrl) return null;
    const base = options.serverUrl.replace(/\/+$/, '');
    if (!/^https:\/\//i.test(base)) return null;
    profileEndpoint = `${base}/sessionserver/session/minecraft/profile/${cleanUuid}`;
  }

  try {
    const res = await fetcher(profileEndpoint, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      properties?: Array<{ name?: string; value?: string }>;
    };
    const texProp = json.properties?.find((p) => p.name === 'textures' && typeof p.value === 'string');
    if (!texProp?.value) return null;
    const decoded = JSON.parse(Buffer.from(texProp.value, 'base64').toString('utf8')) as {
      textures?: { SKIN?: { url?: string } };
    };
    const skinUrl = decoded.textures?.SKIN?.url;
    if (!skinUrl || !isSafePublicSkinUrl(skinUrl)) return null;
    const texRes = await fetcher(skinUrl, { signal: AbortSignal.timeout(5_000) });
    if (!texRes.ok) return null;
    const buf = await readResponseWithCap(texRes, MAX_SKIN_BYTES);
    if (!buf || !isPngBuffer(buf)) return null;
    return buf;
  } catch {
    return null;
  }
}

export async function getAccountSkin(options: {
  skinsDir: string;
  skinCacheDir: string;
  accountId: string;
  provider: 'offline' | 'microsoft' | 'authlib';
  profileId: string;
  serverUrl?: string;
  fetcher?: typeof fetch;
}): Promise<AccountSkinInfo> {
  const key = safeAccountFileKey(options.accountId);
  if (options.provider === 'offline') {
    const customPath = path.join(options.skinsDir, `${key}.png`);
    const buf = await fs.readFile(customPath).catch(() => null);
    if (buf && isPngBuffer(buf)) {
      return {
        accountId: options.accountId,
        source: 'offline-custom',
        skinDataUrl: `data:image/png;base64,${buf.toString('base64')}`
      };
    }
    return { accountId: options.accountId, source: 'none' };
  }

  const cachedPath = path.join(options.skinCacheDir, `${key}.png`);
  const stat = await fs.stat(cachedPath).catch(() => undefined);
  if (stat?.isFile() && Date.now() - stat.mtimeMs < CACHE_TTL_MS) {
    const buf = await fs.readFile(cachedPath).catch(() => null);
    if (buf && isPngBuffer(buf)) {
      return {
        accountId: options.accountId,
        source: options.provider === 'microsoft' ? 'mojang' : 'authlib',
        skinDataUrl: `data:image/png;base64,${buf.toString('base64')}`
      };
    }
  }

  const fetched = await fetchRemoteSkinPng({
    provider: options.provider,
    profileId: options.profileId,
    serverUrl: options.serverUrl,
    fetcher: options.fetcher
  });
  if (fetched) {
    await fs.mkdir(options.skinCacheDir, { recursive: true });
    await fs.writeFile(cachedPath, fetched).catch(() => undefined);
    return {
      accountId: options.accountId,
      source: options.provider === 'microsoft' ? 'mojang' : 'authlib',
      skinDataUrl: `data:image/png;base64,${fetched.toString('base64')}`
    };
  }
  return { accountId: options.accountId, source: 'none' };
}

/**
 * Package a user's offline PNG skin into a standard Minecraft resource pack inside the target instance
 * so the custom skin displays immediately in singleplayer/LAN without requiring extra skin mods.
 */
export async function applyOfflineSkinResourcePack(options: {
  skinsDir: string;
  accountId: string;
  gameDir: string;
  playerName: string;
}): Promise<{ packFileName: string; packPath: string }> {
  const skinPath = path.join(options.skinsDir, `${safeAccountFileKey(options.accountId)}.png`);
  const skinBuf = await fs.readFile(skinPath).catch(() => null);
  if (!skinBuf || !isPngBuffer(skinBuf)) {
    throw new Error('请先为当前离线账号选择一张本地 PNG 皮肤图片');
  }
  const packFileName = 'CraftDeck-OfflineSkin.zip';
  const packPath = path.join(options.gameDir, 'resourcepacks', packFileName);
  const mcmeta = JSON.stringify({
    pack: {
      pack_format: 15,
      supported_formats: { min_inclusive: 4, max_inclusive: 64 },
      description: `CraftDeck 离线皮肤 (${options.playerName})`
    }
  }, null, 2);

  // Cover both legacy (1.19.2-) and modern (1.19.3+) default player skins
  const skinTargets = [
    'assets/minecraft/textures/entity/steve.png',
    'assets/minecraft/textures/entity/alex.png',
    'assets/minecraft/textures/entity/player/wide/steve.png',
    'assets/minecraft/textures/entity/player/wide/alex.png',
    'assets/minecraft/textures/entity/player/slim/steve.png',
    'assets/minecraft/textures/entity/player/slim/alex.png'
  ];
  await fs.mkdir(path.dirname(packPath), { recursive: true });
  await writeZipArchive(packPath, [
    { name: 'pack.mcmeta', data: Buffer.from(`${mcmeta}\n`, 'utf8') },
    ...skinTargets.map((name) => ({ name, data: skinBuf }))
  ]);
  return { packFileName, packPath };
}
