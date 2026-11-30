import type { ContentProvider } from '../../desktop/launcherContentSchemas.js';
import { ContentError } from './contentHttp.js';
import { resolveMcimOrigin } from './contentMcimTestBase.js';

/** MCIM (mod.mcimirror.top) — China-oriented Modrinth/CurseForge metadata mirror. Swap-compatible paths. */
export const MCIM_HOST = 'mod.mcimirror.top';
export const MCIM_MODRINTH_API = `https://${MCIM_HOST}/modrinth`;
export const MCIM_CURSEFORGE_API = `https://${MCIM_HOST}/curseforge`;
export const OFFICIAL_MODRINTH_API = 'https://api.modrinth.com';
export const OFFICIAL_CURSEFORGE_API = 'https://api.curseforge.com';

export type ContentApiEndpoint = 'mirror' | 'official';

export function contentApiBases(provider: ContentProvider): { mirror: string; official: string } {
  // Dev-only: MCL_TEST_MCIM_BASE (with MCL_ALLOW_TEST_FAULTS=1, unpackaged) redirects MCIM API hosts.
  const origin = resolveMcimOrigin();
  const modrinthMirror = origin === `https://${MCIM_HOST}` ? MCIM_MODRINTH_API : `${origin}/modrinth`;
  const curseforgeMirror = origin === `https://${MCIM_HOST}` ? MCIM_CURSEFORGE_API : `${origin}/curseforge`;
  return provider === 'modrinth'
    ? { mirror: modrinthMirror, official: OFFICIAL_MODRINTH_API }
    : { mirror: curseforgeMirror, official: OFFICIAL_CURSEFORGE_API };
}

/** Relative API path must start with /v2/ (Modrinth) or /v1/ (CurseForge). */
export function contentApiUrl(provider: ContentProvider, endpoint: ContentApiEndpoint, apiPath: string): string {
  if (!apiPath.startsWith('/')) throw new ContentError('content_url_invalid', '资源地址无效。');
  const bases = contentApiBases(provider);
  return `${endpoint === 'mirror' ? bases.mirror : bases.official}${apiPath}`;
}

export const MIRROR_UNAVAILABLE_NO_KEY =
  '镜像源暂时不可用。可在「高级」设置中配置 CurseForge API 密钥后回退到官方接口，或稍后重试。';
export const MIRROR_AND_OFFICIAL_UNAVAILABLE =
  '镜像源与官方资源接口均暂时不可用，请稍后重试。';
export const OFFICIAL_KEY_REQUIRED_AFTER_MIRROR =
  '镜像源暂时不可用，且尚未配置 CurseForge API 密钥，无法回退到官方接口。请展开「高级」设置填写密钥，或稍后重试镜像。';