import { AsyncLocalStorage } from 'node:async_hooks';
import {
  consumeHttpFailureMeta,
  sanitizeHostname
} from './sourceEventMeta.js';
export const BMCLAPI_ORIGIN = 'https://bmclapi2.bangbang93.com';

/** Per-download artifact context when XMCL omits finalUrl/host (pre-redirect failures). */
export type DownloadIdentityContext = {
  hint: string;
  mirrorCompleted: boolean;
  /** True only when this artifact's URL list actually includes a BMCLAPI candidate. */
  hasMirrorCandidate: boolean;
};
const downloadIdentityHint = new AsyncLocalStorage<DownloadIdentityContext>();
/** Per-file official fallback after BMCLAPI 429 budget: allow official origins even while mirror cools. */
const officialFallbackDespiteCooldown = new AsyncLocalStorage<boolean>();
export async function runOfficialFallbackDespiteCooldown<T>(action: () => Promise<T>): Promise<T> {
  return officialFallbackDespiteCooldown.run(true, action);
}
export function isOfficialFallbackDespiteCooldown(): boolean {
  return officialFallbackDespiteCooldown.getStore() === true;
}
export async function runWithDownloadIdentityHint<T>(
  hint: string,
  action: () => Promise<T>,
  options?: { hasMirrorCandidate?: boolean }
): Promise<{ result: T; mirrorCompleted: boolean; hasMirrorCandidate: boolean }> {
  const ctx: DownloadIdentityContext = {
    hint,
    mirrorCompleted: false,
    hasMirrorCandidate: Boolean(options?.hasMirrorCandidate)
  };
  const result = await downloadIdentityHint.run(ctx, action);
  return { result, mirrorCompleted: ctx.mirrorCompleted, hasMirrorCandidate: ctx.hasMirrorCandidate };
}
export function markDownloadIdentityMirrorCompleted(): void {
  const ctx = downloadIdentityHint.getStore();
  if (ctx) ctx.mirrorCompleted = true;
}
export function getDownloadIdentityHint(): string | undefined {
  return downloadIdentityHint.getStore()?.hint;
}
/** Whether the active download listed a BMCLAPI URL (official-only / no-SHA1 -> false). */
export function downloadIdentityHasMirrorCandidate(): boolean {
  return Boolean(downloadIdentityHint.getStore()?.hasMirrorCandidate);
}

export const downloadSourceModes = ['auto', 'bmclapi', 'official'] as const;
export type DownloadSourceMode = (typeof downloadSourceModes)[number];
export type PreferredSource = 'bmclapi' | 'official';

/** Legacy boolean mirrorAcceleration → mode. Missing/true → auto; false → official.
 *  If downloadSourceMode is already present (even invalid), pass it through for schema validation.
 */
export function migrateDownloadSourceMode(input: {
  downloadSourceMode?: unknown;
  mirrorAcceleration?: unknown;
}): unknown {
  if (Object.prototype.hasOwnProperty.call(input, 'downloadSourceMode') && input.downloadSourceMode !== undefined) {
    return input.downloadSourceMode;
  }
  if (input.mirrorAcceleration === false) return 'official';
  return 'auto';
}

export function isMirrorEnabled(mode: DownloadSourceMode): boolean {
  return mode !== 'official';
}

/**
 * Prefer BMCLAPI only when it is clearly faster than official by more than marginMs.
 * If official probe fails/times out but mirror responds, pick BMCLAPI (do not apply
 * "uncertain → official" when official itself is unreachable).
 * Only when both probes are missing (ambiguous) keep official as the first try;
 * auto URL lists still keep BMCLAPI as fallback so installs are not stuck.
 */
export function pickPreferredSource(
  officialMs: number | null,
  mirrorMs: number | null,
  marginMs = 100
): PreferredSource {
  if (mirrorMs == null && officialMs == null) return 'official';
  if (mirrorMs == null) return 'official';
  if (officialMs == null) return 'bmclapi';
  if (mirrorMs + marginMs < officialMs) return 'bmclapi';
  return 'official';
}

export function orderSourceUrls(options: {
  officials: string[];
  mirror?: string;
  mode: DownloadSourceMode;
  preferred: PreferredSource;
}): string[] {
  const officials = [...new Set(options.officials.filter(Boolean))];
  if (!officials.length) return [];
  if (options.mode === 'official' || !options.mirror) return officials;
  if (options.mode === 'bmclapi') return [...new Set([options.mirror, ...officials])];
  // auto
  return options.preferred === 'official'
    ? [...new Set([...officials, options.mirror])]
    : [...new Set([options.mirror, ...officials])];
}

export type ThroughputSample = {
  origin: string;
  speed: number;
  elapsed: number;
  received: number;
};

/** Abort slow mirror transfers so the downloader advances to the next URL. Official uses TTFB/stall only (auto). */
export function shouldAbortSlowSample(
  sample: ThroughputSample,
  options: { mirrorOrigin?: string; minBytesPerSec?: number; minElapsedMs?: number } = {}
): 'continue' | 'abort' {
  const mirrorOrigin = options.mirrorOrigin ?? BMCLAPI_ORIGIN;
  const minBytesPerSec = options.minBytesPerSec ?? 32 * 1024;
  const minElapsedMs = options.minElapsedMs ?? 2000;
  if (sample.origin !== mirrorOrigin) return 'continue';
  if (sample.elapsed < minElapsedMs) return 'continue';
  if (sample.speed > 0 && sample.speed < minBytesPerSec) return 'abort';
  return 'continue';
}

export const DEFAULT_PROBE_OFFICIAL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
export const DEFAULT_PROBE_MIRROR = `${BMCLAPI_ORIGIN}/mc/game/version_manifest_v2.json`;
/** Small blob probe — BMCLAPI CDN hop cost shows up here even when metadata looks fine. */
export const DEFAULT_PROBE_OFFICIAL_OBJECT = 'https://libraries.minecraft.net/com/mojang/logging/1.1.1/logging-1.1.1.jar';
export const DEFAULT_PROBE_MIRROR_OBJECT = `${BMCLAPI_ORIGIN}/maven/com/mojang/logging/1.1.1/logging-1.1.1.jar`;

export async function probeLatency(
  url: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = 4000
): Promise<number | null> {
  const started = Date.now();
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetcher(url, {
      method: 'GET',
      redirect: 'follow',
      signal,
      headers: { 'User-Agent': 'MinecraftAICompanion/probe' }
    });
    if (!response.ok) return null;
    const reader = response.body?.getReader();
    if (reader) {
      let bytes = 0;
      try {
        while (bytes < 65_536) {
          const next = await reader.read();
          if (next.done) break;
          bytes += next.value.length;
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
        reader.releaseLock();
      }
    }
    return Date.now() - started;
  } catch {
    return null;
  }
}

/** Worst-case (max) of successful samples so mirror must win across categories. */
export function combineProbeMs(...samples: Array<number | null>): number | null {
  const nums = samples.filter((value): value is number => value != null && Number.isFinite(value));
  if (!nums.length) return null;
  return Math.max(...nums);
}

export async function resolvePreferredSource(
  fetcher: typeof fetch = fetch,
  options?: {
    officialUrl?: string;
    mirrorUrl?: string;
    officialObjectUrl?: string;
    mirrorObjectUrl?: string;
    timeoutMs?: number;
    marginMs?: number;
  }
): Promise<PreferredSource> {
  const officialUrl = options?.officialUrl ?? DEFAULT_PROBE_OFFICIAL;
  const mirrorUrl = options?.mirrorUrl ?? DEFAULT_PROBE_MIRROR;
  const officialObjectUrl = options?.officialObjectUrl ?? DEFAULT_PROBE_OFFICIAL_OBJECT;
  const mirrorObjectUrl = options?.mirrorObjectUrl ?? DEFAULT_PROBE_MIRROR_OBJECT;
  const timeoutMs = options?.timeoutMs ?? 4000;
  const [officialMeta, mirrorMeta, officialObj, mirrorObj] = await Promise.all([
    probeLatency(officialUrl, fetcher, timeoutMs),
    probeLatency(mirrorUrl, fetcher, timeoutMs),
    probeLatency(officialObjectUrl, fetcher, timeoutMs),
    probeLatency(mirrorObjectUrl, fetcher, timeoutMs)
  ]);
  const officialMs = combineProbeMs(officialMeta, officialObj);
  const mirrorMs = combineProbeMs(mirrorMeta, mirrorObj);
  return pickPreferredSource(officialMs, mirrorMs, options?.marginMs ?? 100);
}

export type SourceFailureMeta = {
  status?: number;
  host?: string;
  retryAfterMs?: number;
  retryAfter?: string | number;
  /** False when the 429 response omitted Retry-After (drives exp backoff + jitter). */
  retryAfterPresent?: boolean;
};

export type MirrorDownloadFeedback = {
  mirrorAvailable: boolean;
  mirrorCoolingDown?: boolean;
  recordMirrorFailure: (
    identity: string,
    reason?: 'http' | 'transport' | 'checksum',
    meta?: SourceFailureMeta
  ) => void;
  recordMirrorSuccess: () => void;
  recordMirrorRateLimit?: (
    identity: string,
    meta?: SourceFailureMeta
  ) => void;
  /** Official artifact URL failed; mirror may still be tried. */
  recordOfficialFailure?: (
    identity: string,
    reason?: 'http' | 'transport' | 'checksum',
    meta?: SourceFailureMeta
  ) => void;
};

/**
 * Artifact downloads in bmclapi mode must not share a [mirror, official] URL list with XMCL:
 * shouldSkip is ignored for the last candidate, so a 429 on mirror would silently succeed via official.
 * Try mirror-only with cooldown retries; only after a non-429 mirror failure fall through to official.
 * Auto/official modes call download(urls) once unchanged.
 */
export async function downloadWithBmclapiRateLimitRetry<T>(options: {
  mode: DownloadSourceMode;
  mirrorOrigin: string;
  urls: string[];
  mirrorCoolingDown: () => boolean;
  cooldownRemainingMs: () => number;
  waitCooldown: (ms: number) => Promise<void>;
  isMirrorRateLimitedError?: (error: unknown) => boolean;
  download: (urls: string[]) => Promise<T>;
}): Promise<T> {
  if (options.mode !== 'bmclapi') {
    return options.download(options.urls);
  }
  const mirrorOrigin = options.mirrorOrigin;
  const mirrorUrls = options.urls.filter((url) => {
    try { return new URL(url).origin === mirrorOrigin; } catch { return false; }
  });
  const officialUrls = options.urls.filter((url) => !mirrorUrls.includes(url));
  if (mirrorUrls.length === 0) {
    return options.download(options.urls);
  }

  const isRateLimited = options.isMirrorRateLimitedError
    ?? ((error: unknown) => Boolean(
      error
      && typeof error === 'object'
      && 'code' in error
      && (error as { code?: unknown }).code === 'mirror_rate_limited'
    ));

  // Bound retries so a stuck cooler cannot loop forever (budget throw should exit earlier).
  // Acceptance P2 ②: after bounded 429 handling, fall back to official for THIS file only.
  const maxAttempts = 8;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await options.download(mirrorUrls);
    } catch (error) {
      if (isRateLimited(error)) {
        if (officialUrls.length > 0) {
          return runOfficialFallbackDespiteCooldown(() => options.download(officialUrls));
        }
        throw error;
      }
      if (!options.mirrorCoolingDown()) {
        // Non-429 mirror failure → optional official fallback (flaky / circuit path).
        break;
      }
      const waitMs = options.cooldownRemainingMs();
      if (waitMs > 0) await options.waitCooldown(waitMs);
      else await options.waitCooldown(0);
    }
  }
  if (officialUrls.length > 0) {
    return runOfficialFallbackDespiteCooldown(() => options.download(officialUrls));
  }
  // Last mirror attempt already threw; re-run once so the caller sees the error.
  return options.download(mirrorUrls);
}

export type DownloadControllerLike = {
  sampleInterval: number;
  warmup: number;
  maxSlowRerolls: number;
  maxNoProgressRerolls?: number;
  ttfbDeadline: number;
  stallTimeout: number;
  rangeSplitThreshold: number;
  rangeConcurrency: number;
  isAbortable: (origin: string) => boolean;
  onSample: (sample: ThroughputSample) => 'continue' | 'abort';
  shouldSkip?: (origin: string) => boolean;
  report?: (result: {
    origin: string;
    finalUrl?: string;
    host?: string;
    outcome: 'completed' | 'aborted' | 'failed';
    abortReason?: 'ttfb' | 'stall' | 'slow' | 'skip';
    failureReason?: 'range-not-supported' | 'cancelled' | 'request';
  }) => void;
};

export function createMirrorAwareDownloadController(options: {
  mode: DownloadSourceMode;
  mirrorOrigin?: string;
  minBytesPerSec?: number;
  sources?: MirrorDownloadFeedback;
}): DownloadControllerLike {
  const mirrorOrigin = options.mirrorOrigin ?? BMCLAPI_ORIGIN;
  const minBytesPerSec = options.minBytesPerSec ?? 32 * 1024;
  return {
    sampleInterval: 1000,
    warmup: 2000,
    maxSlowRerolls: 1,
    maxNoProgressRerolls: 0,
    ttfbDeadline: 0,
    // 15s was enough to kill hung official after circuit-open, but also cut into
    // slow-yet-progressing Mojang CDN transfers under a saturated 32-wide pool
    // (acceptance timing P1). 45s still beats the 180s setInterval backstop while
    // mirrors keep failing fast via onSample throughput abort + shouldSkip.
    stallTimeout: 45_000,
    // Keep the existing single-stream policy; do not re-enable ranged splits.
    rangeSplitThreshold: 0,
    rangeConcurrency: 1,
    // Abortable on every origin so XMCL stallTimeout can kill hung official
    // bodies after mirror quarantine. Previously only BMCLAPI was abortable, so a
    // wedged official asset download ignored controller stall and relied solely on
    // the 180s setInterval backstop — which cannot fire if the main loop is starved
    // by thousands of concurrent openFd/download tasks (flaky0.3 / true-down P1).
    // ttfbDeadline stays 0: connect/headers timeouts cover handshake; an 8s TTFB
    // kill on official falsely failed slow-but-live networks (aa58f60).
    isAbortable: () => true,
    onSample: (sample) => {
      if (options.mode === 'official') return 'continue';
      // Throughput-based abort remains mirror-only; official uses TTFB/stall deadlines only.
      return shouldAbortSlowSample(sample, { mirrorOrigin, minBytesPerSec, minElapsedMs: 2000 });
    },
    shouldSkip: (origin) => {
      // Official-only mode never skips. auto + bmclapi both honor the circuit:
      // while the breaker is open, skip the dead mirror and advance to official;
      // half-open (mirrorAvailable true after cooldown) retries the mirror.
      if (options.mode === 'official') return false;
      if (!options.sources) return false;
      if (origin === mirrorOrigin) return !options.sources.mirrorAvailable;
      // Mirror-only: while cooling after 429, do not fall through to official —
      // unless this is an explicit per-file official fallback after the 429 budget.
      if (options.mode === 'bmclapi' && options.sources.mirrorCoolingDown) {
        return !isOfficialFallbackDespiteCooldown();
      }
      return false;
    },

    report: (result) => {
      if (!options.sources) return;
      if (result.outcome === 'completed') return;
      if (result.failureReason === 'cancelled') return;
      if (result.outcome === 'aborted' && result.abortReason === 'skip') return;
      if (result.outcome !== 'failed' && result.outcome !== 'aborted') return;
      // Prefer ALS requested-artifact hint (stable across CDN redirects); else finalUrl/host; else origin+reason.
      const identity = downloadIdentityHint.getStore()?.hint
        ?? result.finalUrl
        ?? (result.host ? `${result.origin}|host:${result.host}` : undefined)
        ?? `${result.origin}|${result.abortReason ?? result.failureReason ?? 'x'}`;
      // XMCL labels almost every non-managed failure as failureReason=request, including
      // UND_ERR_SOCKET before headers. Prefer HTTP only when we observed status >= 400.
      const httpMeta = consumeHttpFailureMeta(result.origin);
      const host = sanitizeHostname(result.host)
        ?? httpMeta.host
        ?? sanitizeHostname(result.origin);
      const status = httpMeta.status;
      const reason = typeof status === 'number' && status >= 400
        ? 'http' as const
        : result.failureReason === 'request' && status !== undefined
          ? 'http' as const
          : result.failureReason === 'request' && status === undefined
            ? 'transport' as const
            : 'transport' as const;
      const meta = { status, host };
      if (result.origin === mirrorOrigin) {
        if (status === 429) {
          const rateMeta = {
            ...meta,
            retryAfterMs: httpMeta.retryAfterMs,
            retryAfterPresent: httpMeta.retryAfterPresent
          };
          if (options.sources.recordMirrorRateLimit) {
            options.sources.recordMirrorRateLimit(identity, rateMeta);
          } else {
            options.sources.recordMirrorFailure(identity, 'http', rateMeta);
          }
          return;
        }
        // Do NOT treat download "completed" as success — checksum verification happens later.
        // Callers must invoke recordMirrorSuccess only after SHA-1 (or equivalent) passes.
        options.sources.recordMirrorFailure(identity, reason, meta);
        return;
      }
      // Official (or other non-mirror) failure: if BMCLAPI is still available, surface the switch.
      options.sources.recordOfficialFailure?.(identity, reason, meta);
    }
  };
}
