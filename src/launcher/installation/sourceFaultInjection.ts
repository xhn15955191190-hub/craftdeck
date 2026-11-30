import { createHash } from 'node:crypto';
import type { Dispatcher } from 'undici';

export const SOURCE_FAULT_ENV = 'MCL_TEST_SOURCE_FAULT';
export const SOURCE_FAULT_ALLOW_ENV = 'MCL_ALLOW_TEST_FAULTS';
export const SOURCE_FAULT_RATIO_ENV = 'MCL_TEST_FAULT_RATIO';
export const SOURCE_FAULT_SEED_ENV = 'MCL_TEST_FAULT_SEED';

export const sourceFaultModes = [
  'official:timeout',
  'official:dns',
  'official:refused',
  'official:5xx',
  'all:down',
  'java-manifest:tamper',
  'mirror:flaky',
  /** Always 429 + Retry-After on BMCLAPI hosts (acceptance / UI rate-limit copy). */
  'mirror:429'
] as const;

export type SourceFaultMode = (typeof sourceFaultModes)[number];

export type SourceFaultFlakyOptions = {
  /** Fraction of mirror URLs that fail, in [0, 1]. */
  ratio: number;
  /** Stable seed string; same seed+URL always yields the same fail/pass. */
  seed: string;
};

export const DEFAULT_FLAKY_RATIO = 0.3;
export const DEFAULT_FLAKY_SEED = '0';

const OFFICIAL_HOST_SUFFIXES = [
  'mojang.com',
  'minecraft.net',
  'minecraftservices.com'
] as const;

function envRecord(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env ?? process.env;
}

/** Parse fault mode; unknown/empty → null (inert). */
export function parseSourceFaultMode(raw: string | undefined | null): SourceFaultMode | null {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return null;
  return (sourceFaultModes as readonly string[]).includes(value) ? value as SourceFaultMode : null;
}

export function parseSourceFaultRatio(raw: string | undefined | null): number {
  if (raw == null || String(raw).trim() === '') return DEFAULT_FLAKY_RATIO;
  const value = Number(String(raw).trim());
  if (!Number.isFinite(value)) return DEFAULT_FLAKY_RATIO;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export function parseSourceFaultSeed(raw: string | undefined | null): string {
  const value = String(raw ?? '').trim();
  return value || DEFAULT_FLAKY_SEED;
}

export function resolveSourceFaultFlakyOptions(env?: NodeJS.ProcessEnv): SourceFaultFlakyOptions {
  const record = envRecord(env);
  return {
    ratio: parseSourceFaultRatio(record[SOURCE_FAULT_RATIO_ENV]),
    seed: parseSourceFaultSeed(record[SOURCE_FAULT_SEED_ENV])
  };
}

/**
 * Deterministic flaky decision: hash(seed + identity) → unit float in [0, 1).
 * Same seed+identity always fails or passes together (not call-order based).
 */
export function flakyMirrorShouldFail(seed: string, identity: string, ratio: number): boolean {
  if (ratio <= 0) return false;
  if (ratio >= 1) return true;
  const digest = createHash('sha256').update(`${seed}\0${identity}`, 'utf8').digest();
  const unit = digest.readUInt32BE(0) / 0x1_0000_0000;
  return unit < ratio;
}

/**
 * Fault injection is allowed ONLY for unpackaged/dev Electron runs (`isPackaged === false`).
 * Packaged builds are always inert: MCL_TEST_SOURCE_FAULT and MCL_ALLOW_TEST_FAULTS are ignored.
 */
export function isSourceFaultInjectionAllowed(options: {
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  void envRecord(options.env); // env retained for API symmetry; never overrides packaged inertness
  return !options.isPackaged;
}

export function resolveActiveSourceFault(options: {
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
}): SourceFaultMode | null {
  const env = envRecord(options.env);
  const mode = parseSourceFaultMode(env[SOURCE_FAULT_ENV]);
  if (!mode) return null;
  if (!isSourceFaultInjectionAllowed({ isPackaged: options.isPackaged, env })) return null;
  return mode;
}

export function isOfficialDownloadHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return OFFICIAL_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export function isMirrorDownloadHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'bmclapi2.bangbang93.com'
    || host.endsWith('.bangbang93.com')
    || host.includes('bmclapi')
    || host === 'sakura.sld.tw'
    || host === 'hurtmc.com';
}

/** Heuristic: Mojang/BMCLAPI java runtime package JSON (not the all.json catalog). */
export function isJavaRuntimePackageManifestUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!/\/v1\/packages\//i.test(parsed.pathname)) return false;
    // all.json catalog is not a package manifest
    if (/all\.json$/i.test(parsed.pathname)) return false;
    return isOfficialDownloadHost(parsed.hostname) || isMirrorDownloadHost(parsed.hostname);
  } catch {
    return false;
  }
}

function officialFaultError(mode: SourceFaultMode): Error {
  if (mode === 'official:timeout') {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    return err;
  }
  if (mode === 'official:dns') {
    return Object.assign(new Error('getaddrinfo ENOTFOUND piston-meta.mojang.com'), { code: 'ENOTFOUND' });
  }
  if (mode === 'official:refused') {
    return Object.assign(new Error('connect ECONNREFUSED 198.51.100.1:443'), { code: 'ECONNREFUSED' });
  }
  // official:5xx / all:down handled as Response, not throw
  return Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
}

export type SourceFaultSession = {
  mode: SourceFaultMode;
  /** Counts successful (non-faulted) fetches per URL for java-manifest:tamper. */
  javaManifestHits: Map<string, number>;
  /** mirror:flaky options (ignored for other modes). */
  flaky: SourceFaultFlakyOptions;
};

export function createSourceFaultSession(
  mode: SourceFaultMode,
  flaky: SourceFaultFlakyOptions = { ratio: DEFAULT_FLAKY_RATIO, seed: DEFAULT_FLAKY_SEED }
): SourceFaultSession {
  return {
    mode,
    javaManifestHits: new Map(),
    flaky: {
      ratio: parseSourceFaultRatio(String(flaky.ratio)),
      seed: parseSourceFaultSeed(flaky.seed)
    }
  };
}

function tamperedJavaManifestBody(): string {
  // Deliberately unsafe path; must not pass ensureJava preflight if used as first body,
  // and must not match a pinned SHA when substituted on the second download.
  return JSON.stringify({
    files: {
      '../tampered-outside.txt': {
        type: 'file',
        downloads: {
          raw: {
            sha1: 'f'.repeat(40),
            size: 4,
            url: 'https://piston-data.mojang.com/v1/objects/ffffffff/tampered.bin'
          }
        }
      }
    }
  });
}

export type SourceFaultDecision =
  | { action: 'pass' }
  | { action: 'throw'; error: Error }
  | { action: 'response'; status: number; body: string; headers?: Record<string, string> };

export function decideSourceFault(url: string, session: SourceFaultSession): SourceFaultDecision {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { action: 'pass' };
  }
  const { mode } = session;
  const official = isOfficialDownloadHost(parsed.hostname);
  const mirror = isMirrorDownloadHost(parsed.hostname);

  if (mode === 'all:down') {
    if (official || mirror) {
      return { action: 'response', status: 503, body: 'MCL_TEST_SOURCE_FAULT all:down' };
    }
    return { action: 'pass' };
  }

  if (mode === 'mirror:flaky') {
    if (!mirror) return { action: 'pass' };
    if (!flakyMirrorShouldFail(session.flaky.seed, url, session.flaky.ratio)) {
      return { action: 'pass' };
    }
    return { action: 'response', status: 503, body: 'MCL_TEST_SOURCE_FAULT mirror:flaky' };
  }

  if (mode === 'mirror:429') {
    if (!mirror) return { action: 'pass' };
    return {
      action: 'response',
      status: 429,
      body: 'MCL_TEST_SOURCE_FAULT mirror:429',
      headers: { 'retry-after': '1', 'content-type': 'text/plain' }
    };
  }

  if (mode === 'java-manifest:tamper') {
    if (!isJavaRuntimePackageManifestUrl(url)) return { action: 'pass' };
    const hits = session.javaManifestHits.get(url) ?? 0;
    session.javaManifestHits.set(url, hits + 1);
    // First hit: pass through so ensureJava can validate + pin. Later hits: tamper.
    if (hits === 0) return { action: 'pass' };
    return {
      action: 'response',
      status: 200,
      body: tamperedJavaManifestBody(),
      headers: { 'content-type': 'application/json' }
    };
  }

  // official:* modes
  if (!official) return { action: 'pass' };
  if (mode === 'official:5xx') {
    return { action: 'response', status: 503, body: 'MCL_TEST_SOURCE_FAULT official:5xx' };
  }
  return { action: 'throw', error: officialFaultError(mode) };
}

export function wrapFetchWithSourceFault(
  baseFetch: typeof fetch,
  session: SourceFaultSession
): typeof fetch {
  return async (input, init) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : (input as Request).url);
    const decision = decideSourceFault(url, session);
    if (decision.action === 'throw') throw decision.error;
    if (decision.action === 'response') {
      return new Response(decision.body, {
        status: decision.status,
        headers: decision.headers
      });
    }
    return baseFetch(input, init);
  };
}

/** undici compose interceptor for XMCL artifact downloads (official/all/flaky faults).
 * java-manifest:tamper is applied on the fetch() path (ensureJava second read) so the
 * pinned SHA-1 check fails with a clear Chinese error before the XMCL workflow runs.
 */
export function createSourceFaultDispatcherInterceptor(
  session: SourceFaultSession
): Dispatcher.DispatcherComposeInterceptor {
  return (dispatch) => (options, handler) => {
    try {
      const origin = typeof options.origin === 'string' ? options.origin : String(options.origin ?? '');
      const pathPart = options.path ?? '/';
      const url = new URL(pathPart, origin).href;
      const decision = decideSourceFault(url, session);
      if (decision.action === 'throw') {
        void Promise.resolve().then(() => { handler.onError?.(decision.error); });
        return true;
      }
      if (decision.action === 'response' && decision.status >= 400) {
        const err = Object.assign(new Error(`MCL_TEST_SOURCE_FAULT HTTP ${decision.status}`), {
          statusCode: decision.status,
          headers: decision.headers
        });
        void Promise.resolve().then(() => { handler.onError?.(err); });
        return true;
      }
      // 200 tamper responses are for fetch(); let undici pass through for artifacts.
    } catch {
      // fall through
    }
    return dispatch(options, handler);
  };
}

export function logSourceFaultActivation(
  mode: SourceFaultMode,
  log: (message: string) => void = console.warn,
  flaky?: SourceFaultFlakyOptions
): void {
  if (mode === 'mirror:flaky') {
    const options = flaky ?? { ratio: DEFAULT_FLAKY_RATIO, seed: DEFAULT_FLAKY_SEED };
    log(
      `[MCL_TEST_SOURCE_FAULT] active mode=${mode} ratio=${options.ratio} seed=${options.seed} (test-only; inert whenever app.isPackaged === true)`
    );
    return;
  }
  log(`[MCL_TEST_SOURCE_FAULT] active mode=${mode} (test-only; inert whenever app.isPackaged === true)`);
}
