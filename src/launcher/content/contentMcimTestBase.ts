import { createRequire } from 'node:module';
import { ContentError } from './contentHttp.js';

export const MCIM_TEST_BASE_ENV = 'MCL_TEST_MCIM_BASE';
export const MCIM_TEST_ALLOW_ENV = 'MCL_ALLOW_TEST_FAULTS';

export type McimTestBaseOptions = {
  /** Packaged Electron builds must always ignore the override. */
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
};

function envRecord(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env ?? process.env;
}

/**
 * Best-effort packaged detection for content-layer code that must not import Electron
 * at module load. Unit tests pass `isPackaged` explicitly.
 */
export function readElectronIsPackaged(): boolean {
  try {
    // ESM/NodeNext build has no free `require`; createRequire works in Electron main.
    const require = createRequire(import.meta.url);
    const electron = require('electron') as { app?: { isPackaged?: boolean } };
    return Boolean(electron?.app?.isPackaged);
  } catch {
    return false;
  }
}

/**
 * Accept only loopback http(s) bases so a mistaken env cannot redirect production
 * traffic to an arbitrary host. Trailing slash is stripped.
 */
export function parseMcimTestBase(raw: string | undefined | null): string | undefined {
  const value = String(raw ?? '').trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const host = url.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  url.hash = '';
  url.search = '';
  let href = url.toString();
  if (href.endsWith('/')) href = href.slice(0, -1);
  return href;
}

/**
 * Dev-only MCIM origin override. Inert unless ALL of:
 * - not packaged
 * - MCL_ALLOW_TEST_FAULTS=1
 * - MCL_TEST_MCIM_BASE is a valid loopback http(s) origin
 */
export function resolveMcimTestBase(options?: Partial<McimTestBaseOptions>): string | undefined {
  const isPackaged = options?.isPackaged ?? readElectronIsPackaged();
  if (isPackaged) return undefined;
  const env = envRecord(options?.env);
  if (String(env[MCIM_TEST_ALLOW_ENV] ?? '').trim() !== '1') return undefined;
  return parseMcimTestBase(env[MCIM_TEST_BASE_ENV]);
}

/** Effective MCIM origin for API + file mirrors (test override or production). */
export function resolveMcimOrigin(options?: Partial<McimTestBaseOptions>): string {
  return resolveMcimTestBase(options) ?? 'https://mod.mcimirror.top';
}

export function assertMcimTestBaseConfiguredOrThrow(options?: Partial<McimTestBaseOptions>): string {
  const base = resolveMcimTestBase(options);
  if (!base) {
    throw new ContentError(
      'content_url_invalid',
      'MCIM 测试基址未启用：需要非打包进程、MCL_ALLOW_TEST_FAULTS=1，以及合法的 MCL_TEST_MCIM_BASE（仅限 127.0.0.1/localhost）。'
    );
  }
  return base;
}
