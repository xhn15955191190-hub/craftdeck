import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  defaultDownloadSourceSettings,
  downloadSourceSettingsSchema,
  type DownloadSourceSettings
} from './downloadSchemas.js';
import { BMCLAPI_ORIGIN } from './installation/downloadSourcePolicy.js';

export const defaultDownloadSourcesPath = './data/download-sources.json';
const officialAssetsBaseUrl = 'https://resources.download.minecraft.net/';
const officialDownloadHosts = new Set([
  'launcher.mojang.com',
  'launchermeta.mojang.com',
  'libraries.minecraft.net',
  'maven.creeperhost.net',
  'maven.fabricmc.net',
  'maven.minecraftforge.net',
  'maven.neoforged.net',
  'maven.quiltmc.org',
  'piston-data.mojang.com',
  'piston-meta.mojang.com',
  'repo1.maven.org',
  'resources.download.minecraft.net'
]);

const bmclapiMavenHosts = new Set([
  'libraries.minecraft.net',
  'maven.creeperhost.net',
  'maven.fabricmc.net',
  'maven.minecraftforge.net',
  'maven.neoforged.net',
  'maven.quiltmc.org',
  'repo1.maven.org'
]);

export async function readDownloadSourceSettings(filePath = defaultDownloadSourcesPath): Promise<DownloadSourceSettings> {
  try {
    return downloadSourceSettingsSchema.parse(JSON.parse(await fs.readFile(filePath, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...defaultDownloadSourceSettings };
    throw error;
  }
}

export async function saveDownloadSourceSettings(
  settings: DownloadSourceSettings,
  filePath = defaultDownloadSourcesPath
): Promise<DownloadSourceSettings> {
  const parsed = downloadSourceSettingsSchema.parse(settings);
  if (parsed.selectedSource === 'customMirror') validateDownloadUrl(parsed.customMirrorBaseUrl, true);
  await fs.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  return parsed;
}

export function resolveDownloadUrl(options: {
  metadataUrl?: string;
  assetHash?: string;
  settings: DownloadSourceSettings;
}): { url?: string; source: DownloadSourceSettings['selectedSource']; reason?: string } {
  const source = options.settings.selectedSource;
  let officialUrl = options.metadataUrl;
  if (!officialUrl && options.assetHash && /^[a-f0-9]{40}$/i.test(options.assetHash)) {
    officialUrl = new URL(`${options.assetHash.slice(0, 2)}/${options.assetHash}`, officialAssetsBaseUrl).toString();
  }
  if (!officialUrl) return { source, reason: '版本元数据没有提供 URL。' };

  try {
    const parsedOfficial = validateSourceDownloadUrl(officialUrl, 'official');
    if (source === 'official') return { source, url: parsedOfficial.toString() };
    if (source === 'bmclapi') {
      return { source, url: rewriteUrlForBmclapi(parsedOfficial) };
    }
    const mirror = validateDownloadUrl(options.settings.customMirrorBaseUrl, true);
    const relative = `${parsedOfficial.pathname.replace(/^\/+/, '')}${parsedOfficial.search}`;
    return { source, url: new URL(relative, ensureTrailingSlash(mirror.toString())).toString() };
  } catch (error) {
    return { source, reason: error instanceof Error ? error.message : String(error) };
  }
}

export function validateDownloadUrl(value: string, allowHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('下载 URL 无效。');
  }
  if (parsed.username || parsed.password) throw new Error('下载 URL 不能包含账号信息。');
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error('下载 URL 必须使用 HTTPS；自定义镜像可显式使用 HTTP。');
  }
  return parsed;
}

export function validateSourceDownloadUrl(
  value: string,
  source: DownloadSourceSettings['selectedSource']
): URL {
  const parsed = validateDownloadUrl(value, source === 'customMirror');
  if (source === 'official' && !officialDownloadHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error('official 下载只允许 Minecraft/Mojang 官方下载域名。');
  }
  if (source === 'bmclapi' && isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error('BMCLAPI 下载不允许重定向到本地或内网地址。');
  }
  return parsed;
}

function rewriteUrlForBmclapi(parsed: URL): string {
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/^\/+/, '');
  const search = parsed.search;
  if (host === 'resources.download.minecraft.net') {
    return `${BMCLAPI_ORIGIN}/assets/${pathname}${search}`;
  }
  if (bmclapiMavenHosts.has(host)) {
    let mavenPath = pathname;
    if (host === 'maven.neoforged.net' && mavenPath.startsWith('releases/')) {
      mavenPath = mavenPath.slice('releases/'.length);
    } else if (host === 'maven.quiltmc.org' && mavenPath.startsWith('repository/release/')) {
      mavenPath = mavenPath.slice('repository/release/'.length);
    } else if (host === 'repo1.maven.org' && mavenPath.startsWith('maven2/')) {
      mavenPath = mavenPath.slice('maven2/'.length);
    }
    return `${BMCLAPI_ORIGIN}/maven/${mavenPath}${search}`;
  }
  return `${BMCLAPI_ORIGIN}/${pathname}${search}`;
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (ipVersion === 6) {
    return host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:');
  }
  return false;
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}
