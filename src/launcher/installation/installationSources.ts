import { createHash } from 'node:crypto';
import {
  BMCLAPI_ORIGIN,
  downloadIdentityHasMirrorCandidate,
  isMirrorEnabled,
  orderSourceUrls,
  type DownloadSourceMode,
  type PreferredSource
} from './downloadSourcePolicy.js';
import { officialSourceUnavailableError, sourcesUnavailableError } from './installationFiles.js';
import {
  MirrorRateLimiter,
  mirrorRateLimitedError,
  type MirrorRateLimiterOptions,
} from './mirrorRateLimit.js';
export { BMCLAPI_ORIGIN };
export { MirrorRateLimiter, mirrorRateLimitedError, parseRetryAfterMs } from './mirrorRateLimit.js';

/** Distinct mirror-file failures before opening the circuit (was 3 — too eager on flaky mirrors). */
export const MIRROR_FAILURE_THRESHOLD = 8;
/** After opening, allow a half-open probe once this many ms have elapsed. */
export const MIRROR_CIRCUIT_COOLDOWN_MS = 30_000;

export type DownloadCategory = 'manifest' | 'version' | 'client' | 'asset-index' | 'assets' | 'libraries' | 'maven' | 'java' | 'fabric' | 'quilt' | 'other';
export type SourceEventMeta = {
  /** HTTP status when known (no response body/headers). */
  status?: number;
  /** Hostname only — never a full URL, query string, or token. */
  host?: string;
  cooldownMs?: number;
  concurrency?: number;
  rateLimitCount?: number;
  reroutedToOfficial?: number;
  retryAfterMs?: number;
  retryAfter?: string | number;
  retryAfterPresent?: boolean;
  /** Safe machine code only (e.g. invalid_runtime) — never paths/URLs. */
  errorCode?: string;
  /** Short sanitized detail for Temurin fallback diagnostics. */
  detail?: string;
};

export type SourceEvent = {
  at: string; file: string; category: DownloadCategory; source: 'bmclapi' | 'official';
  event: 'attempt' | 'verified' | 'fallback' | 'circuit-open' | 'circuit-half-open' | 'official-only' | 'probe' | 'rate-limit' | 'status';
  reason?: 'http' | 'transport' | 'checksum' | 'auto-official' | 'auto-bmclapi' | 'http-429' | 'temurin-download' | 'temurin-verify' | 'temurin-extract' | 'temurin-fallback';
  cooldownMs?: number;
  concurrency?: number;
  rateLimitCount?: number;
  reroutedToOfficial?: number;
} & SourceEventMeta;

export function metadataCategory(value: string): DownloadCategory {
  const url = new URL(value);
  if (url.hostname === 'meta.fabricmc.net') return 'fabric';
  if (url.hostname === 'meta.quiltmc.org') return 'quilt';
  if (url.hostname.includes('maven') || url.hostname === 'files.minecraftforge.net') return 'maven';
  if (url.pathname.includes('java-runtime')) return 'java';
  if (url.pathname.endsWith('/all.json')) return 'java';
  if (url.pathname.includes('/packages/')) return 'version';
  return 'manifest';
}

/** Only documented mappings. Unknown third-party repositories remain untouched. */
export function mirrorUrl(value: string): string | undefined {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined;
  const suffix = url.pathname;
  // Logging XML on piston-data is mirrored as /v1/objects/... and 404s on BMCLAPI
  // (official 200). Skip so we do not burn a failed attempt per install.
  if (url.hostname === 'piston-data.mojang.com' && suffix.endsWith('.xml')) return undefined;
  if (['piston-meta.mojang.com', 'piston-data.mojang.com', 'launchermeta.mojang.com', 'launcher.mojang.com'].includes(url.hostname)) return BMCLAPI_ORIGIN + suffix;
  if (url.hostname === 'resources.download.minecraft.net') return `${BMCLAPI_ORIGIN}/assets${suffix}`;
  // libraries.minecraft.net via BMCLAPI /maven consistently returned HTTP 403 under
  // install load (56× per Fabric/Java install, 2026-11-04 evidence). Official is
  // reliable; skip the mirror to avoid wasted RTT, fallback storms, and breaker trips.
  // Keep BMCLAPI for Fabric/Forge/NeoForge maven hosts below.
  if (['maven.minecraftforge.net', 'maven.fabricmc.net'].includes(url.hostname)) return `${BMCLAPI_ORIGIN}/maven${suffix}`;
  if (url.hostname === 'maven.neoforged.net' && /^\/releases\/net\/neoforged\/(forge|neoforge)\//.test(suffix)) return `${BMCLAPI_ORIGIN}/maven${suffix.slice('/releases'.length)}`;
  if (url.hostname === 'files.minecraftforge.net') return `${BMCLAPI_ORIGIN}${suffix.startsWith('/maven/') ? suffix : `/maven${suffix}`}`;
  if (url.hostname === 'meta.fabricmc.net') return `${BMCLAPI_ORIGIN}/fabric-meta${suffix}`;
  // BMCLAPI documents quilt-meta; per-version paths may 404 and fall back to official.
  if (url.hostname === 'meta.quiltmc.org') return `${BMCLAPI_ORIGIN}/quilt-meta${suffix}`;
  // maven.quiltmc.org is not reliably mirrored on BMCLAPI — keep official-only.
  // libraries.minecraft.net is intentionally official-only (see comment above).
  return undefined;
}

export type SourceFile = {
  official: string; category: DownloadCategory; mirror?: string;
  attempted?: 'bmclapi' | 'official'; failed?: boolean; identity?: string;
};

function normalizeMode(mode: DownloadSourceMode | boolean | undefined): DownloadSourceMode {
  if (mode === true || mode === undefined) return 'auto';
  if (mode === false) return 'official';
  return mode;
}

/** One instance per installation attempt (never shared between runs). */
export class InstallationSources {
  private consecutiveFailures = 0;
  private opened = false;
  private openedAt = 0;
  private halfOpenEmitted = false;
  /** True after a BMCLAPI→official fallback in this run; blocks a later official→BMCLAPI notice. */
  private hadMirrorFallback = false;
  private readonly failedFiles = new Set<string>();
  readonly mode: DownloadSourceMode;
  private preferred: PreferredSource;
  readonly rateLimiter: MirrorRateLimiter;
  constructor(
    mode: DownloadSourceMode | boolean = 'auto',
    private readonly log: (event: SourceEvent) => void = () => {},
    private readonly signal?: AbortSignal,
    preferred: PreferredSource = 'official',
    private readonly now: () => number = () => Date.now(),
    rateLimiterOptions?: MirrorRateLimiterOptions
  ) {
    this.mode = normalizeMode(mode);
    this.preferred = preferred;
    this.rateLimiter = new MirrorRateLimiter({ now: this.now, ...rateLimiterOptions });
  }
  get enabled() { return isMirrorEnabled(this.mode); }
  /** Mirror may be tried: closed, or half-open after cooldown. */
  get mirrorAvailable() {
    if (!this.enabled) return false;
    this.rateLimiter.maybeRampUp();
    if (this.rateLimiter.isTemporarilyUnavailable()) return false;
    if (this.mode !== 'bmclapi' && this.rateLimiter.isCoolingDown()) return false;
    if (!this.opened) return true;
    if (this.now() - this.openedAt >= MIRROR_CIRCUIT_COOLDOWN_MS) {
      if (!this.halfOpenEmitted) {
        this.halfOpenEmitted = true;
        this.emit({ official: 'probe', category: 'manifest' }, 'circuit-half-open', 'bmclapi');
      }
      return true;
    }
    return false;
  }
  get preferredSource() { return this.preferred; }
  get circuitOpened() { return this.opened; }
  get mirrorCoolingDown() { return this.rateLimiter.isCoolingDown(); }
  get mirrorDispatchConcurrency() { return this.rateLimiter.dispatchConcurrency; }
  setPreferred(preferred: PreferredSource) {
    this.preferred = preferred;
    this.emit({ official: 'probe', category: 'manifest' }, 'probe', preferred, preferred === 'official' ? 'auto-official' : 'auto-bmclapi');
  }
  emit(
    file: SourceFile,
    event: SourceEvent['event'],
    source = file.attempted ?? 'official',
    reason?: SourceEvent['reason'],
    meta?: SourceEventMeta
  ) {
    // No paths, URLs, query strings, redirect targets, headers or error messages.
    // status = numeric HTTP code only; host = hostname only.
    const status = typeof meta?.status === 'number' && Number.isFinite(meta.status)
      ? Math.floor(meta.status)
      : undefined;
    let host: string | undefined;
    if (typeof meta?.host === 'string' && meta.host.trim()) {
      try {
        host = meta.host.includes('://') ? new URL(meta.host).hostname : meta.host.split('/')[0]!.split('?')[0]!.split(':')[0];
      } catch { host = undefined; }
      if (!host) host = undefined;
    }
    try {
      this.log({
        at: new Date().toISOString(),
        file: createHash('sha256').update(file.official).digest('hex').slice(0, 16),
        category: file.category,
        source,
        event,
        ...(reason ? { reason } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(host ? { host } : {}),
        ...(typeof meta?.cooldownMs === 'number' ? { cooldownMs: Math.floor(meta.cooldownMs) } : {}),
        ...(typeof meta?.concurrency === 'number' ? { concurrency: Math.floor(meta.concurrency) } : {}),
        ...(typeof meta?.rateLimitCount === 'number' ? { rateLimitCount: Math.floor(meta.rateLimitCount) } : {}),
        ...(typeof meta?.reroutedToOfficial === 'number' ? { reroutedToOfficial: Math.floor(meta.reroutedToOfficial) } : {})
      });
    } catch { /* Logging cannot break lifecycle cleanup. */ }
  }
  urls(officials: string[], category: DownloadCategory, verified = true): string[] {
    const official = officials[0]!;
    const mirror = verified && this.enabled ? mirrorUrl(official) : undefined;
    return orderSourceUrls({
      officials,
      mirror: mirror && this.mirrorAvailable ? mirror : undefined,
      mode: this.mode,
      preferred: this.preferred
    });
  }
  begin(file: SourceFile, url: string): boolean {
    this.signal?.throwIfAborted();
    const source = url === file.mirror ? 'bmclapi' : 'official';
    if (source === 'bmclapi' && !this.mirrorAvailable) return false;
    file.attempted = source;
    file.failed = false;
    this.emit(file, 'attempt');
    return true;
  }
  failure(file: SourceFile, reason: SourceEvent['reason'] = 'transport', meta?: SourceEventMeta) {
    if (file.failed || this.signal?.aborted) return;
    if (meta?.status === 429 && file.attempted === 'bmclapi') {
      this.recordMirrorRateLimit(file.identity ?? file.official, meta);
      file.failed = true;
      return;
    }
    file.failed = true;
    if (file.attempted === 'official') {
      // Official failed first; if a mirror URL is still available the caller will try BMCLAPI next.
      // Skip when we already fell FROM the mirror — otherwise a dead-both-ends install would claim we switched to BMCLAPI.
      if (!this.hadMirrorFallback && this.mirrorAvailable && file.mirror) {
        this.emit(file, 'fallback', 'official', reason, meta);
      }
      return;
    }
    if (file.attempted !== 'bmclapi') return;
    const identity = file.identity ?? file.official;
    if (this.failedFiles.has(identity)) {
      // Same file already counted; still refresh half-open timer if circuit is open.
      if (this.opened) this.openedAt = this.now();
      return;
    }
    this.failedFiles.add(identity);
    this.hadMirrorFallback = true;
    this.emit(file, 'fallback', 'bmclapi', reason, meta);
    if (this.opened) {
      // Failed during half-open probe — keep open and refresh cooldown.
      this.openedAt = this.now();
      this.halfOpenEmitted = false;
      this.consecutiveFailures = MIRROR_FAILURE_THRESHOLD;
      return;
    }
    if (++this.consecutiveFailures >= MIRROR_FAILURE_THRESHOLD) {
      this.opened = true;
      this.openedAt = this.now();
      this.halfOpenEmitted = false;
      this.emit(file, 'circuit-open');
    }
  }
  success(file: SourceFile) {
    if (file.attempted === 'bmclapi') {
      this.consecutiveFailures = 0;
      if (this.opened) {
        this.opened = false;
        this.openedAt = 0;
        this.halfOpenEmitted = false;
      }
    }
    this.emit(file, 'verified');
    file.attempted = undefined;
  }
  /** Artifact/HTTP 429 path: cooldown + concurrency backoff; does not feed the circuit breaker. */
  recordMirrorRateLimit(identity: string, meta?: SourceEventMeta) {
    const hasRaw = meta?.retryAfter !== undefined && meta?.retryAfter !== null && meta?.retryAfter !== '';
    const retryAfterPresent = meta?.retryAfterPresent === true
      || (meta?.retryAfterPresent !== false && hasRaw);
    const note = hasRaw
      ? this.rateLimiter.note429(meta!.retryAfter, this.mode, { retryAfterPresent })
      : this.rateLimiter.note429(meta?.retryAfterMs, this.mode, {
          alreadyMs: true,
          retryAfterPresent
        });
    if (this.mode === 'auto') this.rateLimiter.noteReroutedToOfficial();
    this.emit(
      { official: identity, category: 'other', attempted: 'bmclapi', identity },
      'rate-limit',
      'bmclapi',
      'http-429',
      {
        status: 429,
        host: meta?.host,
        cooldownMs: note.cooldownMs,
        concurrency: note.concurrency,
        rateLimitCount: this.rateLimiter.rateLimitEventCount,
        reroutedToOfficial: this.rateLimiter.reroutedToOfficialCount
      }
    );
    if (note.failMirrorOnly) throw mirrorRateLimitedError();
    return note;
  }
  /** Artifact download path: count a distinct mirror URL/file toward the circuit breaker. */
  recordMirrorDownloadFailure(identity: string, reason: SourceEvent['reason'] = 'transport', meta?: SourceEventMeta) {
    if (meta?.status === 429) {
      this.recordMirrorRateLimit(identity, meta);
      return;
    }
    this.failure({ official: identity, category: 'other', attempted: 'bmclapi', identity }, reason, meta);
  }
  recordMirrorDownloadSuccess() {
    this.consecutiveFailures = 0;
    if (this.opened) {
      this.opened = false;
      this.openedAt = 0;
      this.halfOpenEmitted = false;
    }
  }
  /**
   * Artifact download path: official URL failed.
   * Only emit BMCLAPI fallback when the artifact actually listed a mirror candidate.
   * Official-only / no-SHA1 must not invent a mirror from hostname alone.
   */
  recordOfficialDownloadFailure(
    identity: string,
    reason: SourceEvent['reason'] = 'transport',
    options?: { hasMirrorCandidate?: boolean } & SourceEventMeta
  ) {
    let mirror: string | undefined;
    // Explicit false wins; otherwise honor explicit true or ALS hasMirrorCandidate.
    const allowMirror = options?.hasMirrorCandidate === true
      || (options?.hasMirrorCandidate === undefined && downloadIdentityHasMirrorCandidate());
    if (allowMirror && this.enabled && /^https?:\/\//i.test(identity)) {
      try { mirror = mirrorUrl(identity); } catch { mirror = undefined; }
    }
    this.failure({
      official: identity,
      category: 'other',
      attempted: 'official',
      mirror,
      identity
    }, reason, { status: options?.status, host: options?.host });
  }
  async read<T>(official: string, category: DownloadCategory, action: (url: string) => Promise<T>, signal?: AbortSignal, verified = true): Promise<T> {
    const urls = this.urls([official], category, verified);
    const file: SourceFile = { official, category, mirror: this.enabled ? mirrorUrl(official) : undefined };
    let lastError: unknown;
    let urlIndex = 0;
    while (urlIndex < urls.length) {
      const url = urls[urlIndex]!;
      signal?.throwIfAborted();
      if (!this.begin(file, url)) {
        urlIndex += 1;
        continue;
      }
      try {
        const result = await action(url);
        signal?.throwIfAborted();
        this.success(file);
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
        let status: number | undefined;
        if (error && typeof error === 'object') {
          const code = (error as { statusCode?: unknown; status?: unknown }).statusCode
            ?? (error as { status?: unknown }).status;
          if (typeof code === 'number' && Number.isFinite(code)) status = Math.floor(code);
        }
        let host: string | undefined;
        try { host = new URL(url).hostname; } catch { host = undefined; }
        if (status === 429 && file.attempted === 'bmclapi') {
          let retryAfter: string | number | undefined;
          if (error && typeof error === 'object') {
            const ra = (error as { retryAfter?: unknown }).retryAfter
              ?? (error as { headers?: { 'retry-after'?: unknown } }).headers?.['retry-after'];
            if (typeof ra === 'string' || typeof ra === 'number') retryAfter = ra;
          }
          const note = this.recordMirrorRateLimit(file.identity ?? file.official, { status: 429, host, retryAfter });
          file.failed = false;
          if (this.mode === 'bmclapi') {
            // Stay on the mirror URL after cooldown — do not advance to official (Codex P2).
            await this.rateLimiter.waitCooldown(note.cooldownMs);
            signal?.throwIfAborted();
            continue;
          }
          // auto: advance to the next candidate (usually official).
          if (urlIndex >= urls.length - 1) break;
          urlIndex += 1;
          continue;
        }
        const reason = status !== undefined && status >= 400 ? 'http' as const : 'transport' as const;
        this.failure(file, reason, { status, host });
        if (urlIndex >= urls.length - 1) break;
        urlIndex += 1;
      }
    }
    // Preserve only data-validity codes from the load callback. HTTP/catalog
    // transport failures (catalog_unavailable), Node DNS/connect codes, and
    // plain Errors mean every attempted source failed. Pick official-only vs
    // dual-source Chinese from whether a mirror URL was a real candidate.
    if (lastError && typeof lastError === 'object' && lastError && 'code' in lastError) {
      const code = String((lastError as { code: unknown }).code ?? '');
      const preserve = new Set([
        'invalid_catalog',
        'invalid_metadata',
        'invalid_version_metadata',
        'invalid_runtime',
        'metadata_too_large',
        'version_unavailable',
      ]);
      if (preserve.has(code)) throw lastError;
    }
    // file.mirror is set whenever mode enables mirroring for this host, even if
    // the circuit skipped it this round — then both sources were candidates.
    throw file.mirror ? sourcesUnavailableError() : officialSourceUnavailableError();
  }
}
