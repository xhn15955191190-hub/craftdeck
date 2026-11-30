import { installationError } from './installationFiles.js';
import type { DownloadSourceMode } from './downloadSourcePolicy.js';

/** Keep in sync with INSTALL_MIRROR_DOWNLOAD_PARALLELISM in xmclInstallationEngine. */
/**
 * Client-side BMCLAPI concurrent download slots.
 * BMCLAPI/OpenBMCLAPI does not publish a public client QPS doc. Community go-openbmclapi
 * node configs commonly set download_max_conn: 16 for *node sync* (GitHub Discussion
 * LiterMC/go-openbmclapi config.yaml download-max-conn:16; bmclapidoc publishes no client QPS). Cap the launcher client at 8
 * (≤ node sync) so a full Java/Fabric install does not stampede the CDN into 429 storms
 * (acceptance 1b6cd66 java probe: 480 rate-limit events under ceiling 16).
 */
export const MIRROR_RATE_LIMIT_CONCURRENCY_CEILING = 8;
/** Default cooldown when Retry-After is missing/unparseable. */
export const MIRROR_RATE_LIMIT_DEFAULT_COOLDOWN_MS = 30_000;
/** Cumulative cooldown across episodes → treat mirror like a tripped breaker. */
export const MIRROR_RATE_LIMIT_CUMULATIVE_CAP_MS = 120_000;
/** Mirror-only mode: total wait budget before Chinese fail. */
export const MIRROR_RATE_LIMIT_MIRROR_ONLY_BUDGET_MS = 30_000;
export const MIRROR_RATE_LIMIT_CONCURRENCY_FLOOR = 2;

export function mirrorRateLimitedError() {
  return installationError(
    'mirror_rate_limited',
    '镜像限流，稍后自动重试'
  );
}

function clampRetryMs(ms: number, defaultMs: number): number {
  if (!Number.isFinite(ms)) return defaultMs;
  if (ms <= 0) return defaultMs;
  return Math.min(ms, 24 * 60 * 60 * 1000);
}

/** Parse Retry-After as delta-seconds or HTTP-date. */
export function parseRetryAfterMs(
  value: string | number | undefined | null,
  nowMs: number = Date.now(),
  defaultMs: number = MIRROR_RATE_LIMIT_DEFAULT_COOLDOWN_MS
): number {
  if (value === undefined || value === null || value === '') return defaultMs;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Heuristic: small integers are seconds; large values already ms.
    return clampRetryMs(value > 0 && value <= 24 * 60 * 60 ? value * 1000 : value, defaultMs);
  }
  const raw = String(value).trim();
  if (!raw) return defaultMs;
  if (/^\d+$/.test(raw)) return clampRetryMs(Number(raw) * 1000, defaultMs);
  const dateMs = Date.parse(raw);
  if (!Number.isFinite(dateMs)) return defaultMs;
  return clampRetryMs(dateMs - nowMs, defaultMs);
}

/** Extract Retry-After from undici-style raw header Buffer pairs. */
export function readRetryAfterFromRawHeaders(rawHeaders: Buffer[] | undefined): string | undefined {
  if (!rawHeaders?.length) return undefined;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toString('latin1').toLowerCase();
    if (name === 'retry-after') return rawHeaders[i + 1]!.toString('latin1').trim();
  }
  return undefined;
}

export type MirrorRateLimitNote = {
  cooldownMs: number;
  concurrency: number;
  cumulativeCooldownMs: number;
  temporarilyUnavailable: boolean;
  failMirrorOnly: boolean;
  episode: number;
};

export type MirrorRateLimiterOptions = {
  ceiling?: number;
  floor?: number;
  defaultCooldownMs?: number;
  cumulativeCapMs?: number;
  mirrorOnlyBudgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export class MirrorRateLimiter {
  readonly ceiling: number;
  readonly floor: number;
  readonly defaultCooldownMs: number;
  readonly cumulativeCapMs: number;
  readonly mirrorOnlyBudgetMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private _concurrency: number;
  private cooldownUntil = 0;
  private lastCooldownMs = 0;
  private cumulativeCooldownMs = 0;
  private cooldownEndedAt = 0;
  private episode = 0;
  private mirrorOnlyWaitedMs = 0;
  private temporarilyUnavailable = false;
  private unavailableSince = 0;
  private rateLimitCount = 0;
  private reroutedToOfficial = 0;
  private nextMirrorOnlyBackoffMs = 1_000;

  constructor(options: MirrorRateLimiterOptions = {}) {
    this.ceiling = Math.max(1, options.ceiling ?? MIRROR_RATE_LIMIT_CONCURRENCY_CEILING);
    this.floor = Math.max(1, Math.min(options.floor ?? MIRROR_RATE_LIMIT_CONCURRENCY_FLOOR, this.ceiling));
    this.defaultCooldownMs = options.defaultCooldownMs ?? MIRROR_RATE_LIMIT_DEFAULT_COOLDOWN_MS;
    this.cumulativeCapMs = options.cumulativeCapMs ?? MIRROR_RATE_LIMIT_CUMULATIVE_CAP_MS;
    this.mirrorOnlyBudgetMs = options.mirrorOnlyBudgetMs ?? MIRROR_RATE_LIMIT_MIRROR_ONLY_BUDGET_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._concurrency = this.ceiling;
  }

  get concurrency() { return this._concurrency; }
  get cumulativeCooldownMsValue() { return this.cumulativeCooldownMs; }
  get rateLimitEventCount() { return this.rateLimitCount; }
  get reroutedToOfficialCount() { return this.reroutedToOfficial; }

  get dispatchConcurrency(): number {
    this.maybeRampUp();
    if (this.isTemporarilyUnavailable() || this.isCoolingDown()) return 0;
    return this._concurrency;
  }

  isCoolingDown(at = this.now()): boolean { return at < this.cooldownUntil; }
  cooldownRemainingMs(at = this.now()): number { return Math.max(0, this.cooldownUntil - at); }

  isTemporarilyUnavailable(at = this.now()): boolean {
    if (!this.temporarilyUnavailable) return false;
    if (at - this.unavailableSince >= this.defaultCooldownMs) return false;
    return true;
  }

  noteReroutedToOfficial(): void { this.reroutedToOfficial += 1; }

  note429(
    retryAfter: string | number | undefined | null,
    mode: DownloadSourceMode = 'auto',
    options?: { alreadyMs?: boolean; retryAfterPresent?: boolean; random?: () => number }
  ): MirrorRateLimitNote {
    const at = this.now();
    this.maybeRampUp(at);
    const present = options?.retryAfterPresent === true
      || (options?.retryAfterPresent !== false
        && retryAfter !== undefined
        && retryAfter !== null
        && retryAfter !== '');
    let parsed = options?.alreadyMs && typeof retryAfter === 'number'
      ? clampRetryMs(retryAfter, this.defaultCooldownMs)
      : parseRetryAfterMs(retryAfter, at, this.defaultCooldownMs);
    // No Retry-After: exponential backoff with jitter (1s, 2s, 4s… capped), not a flat 30s.
    // Cap AFTER jitter — clampRetryMs only uses defaultMs as a fallback, not an upper bound.
    if (!present) {
      const rnd = options?.random ?? Math.random;
      const exp = Math.min(5, Math.max(0, this.episode));
      const base = Math.min(this.defaultCooldownMs, 1_000 * (2 ** exp));
      const jitter = Math.floor(rnd() * base * 0.25);
      parsed = Math.min(this.defaultCooldownMs, clampRetryMs(base + jitter, this.defaultCooldownMs));
    }
    let cooldownMs = parsed;
    let failMirrorOnly = false;

    if (mode === 'bmclapi') {
      const backoff = this.nextMirrorOnlyBackoffMs;
      cooldownMs = Math.max(parsed, backoff);
      const remaining = Math.max(0, this.mirrorOnlyBudgetMs - this.mirrorOnlyWaitedMs);
      if (remaining <= 0 || cooldownMs >= remaining) {
        cooldownMs = remaining > 0 ? remaining : 0;
        this.mirrorOnlyWaitedMs = this.mirrorOnlyBudgetMs;
        failMirrorOnly = true;
      } else {
        this.mirrorOnlyWaitedMs += cooldownMs;
        this.nextMirrorOnlyBackoffMs = Math.min(this.nextMirrorOnlyBackoffMs * 2, this.mirrorOnlyBudgetMs);
        if (this.mirrorOnlyWaitedMs >= this.mirrorOnlyBudgetMs) failMirrorOnly = true;
      }
    }

    this.episode += 1;
    this.rateLimitCount += 1;
    this.lastCooldownMs = cooldownMs;
    this.cooldownUntil = Math.max(this.cooldownUntil, at + cooldownMs);
    this.cumulativeCooldownMs += cooldownMs;
    this.cooldownEndedAt = 0;
    this._concurrency = Math.max(this.floor, Math.floor(this._concurrency / 2));

    if (this.cumulativeCooldownMs >= this.cumulativeCapMs) {
      this.temporarilyUnavailable = true;
      this.unavailableSince = at;
    }

    return {
      cooldownMs,
      concurrency: this._concurrency,
      cumulativeCooldownMs: this.cumulativeCooldownMs,
      temporarilyUnavailable: this.temporarilyUnavailable,
      failMirrorOnly,
      episode: this.episode
    };
  }

  maybeRampUp(at = this.now()): void {
    if (this.isCoolingDown(at)) return;
    if (this.temporarilyUnavailable) {
      if (at - this.unavailableSince >= this.defaultCooldownMs) {
        this.temporarilyUnavailable = false;
        this.unavailableSince = 0;
        this.cooldownEndedAt = at;
      } else {
        return;
      }
    }
    if (this._concurrency >= this.ceiling) return;
    if (!this.cooldownEndedAt) {
      if (this.lastCooldownMs > 0 && at >= this.cooldownUntil) this.cooldownEndedAt = Math.max(this.cooldownUntil, at - this.lastCooldownMs);
      else return;
    }
    const windowMs = Math.max(1_000, this.lastCooldownMs || this.defaultCooldownMs);
    while (this._concurrency < this.ceiling && at - this.cooldownEndedAt >= windowMs) {
      this._concurrency = Math.min(this.ceiling, Math.max(this.floor, this._concurrency * 2));
      this.cooldownEndedAt += windowMs;
    }
  }

  async waitCooldown(cooldownMs: number): Promise<void> {
    if (cooldownMs > 0) await this.sleep(cooldownMs);
  }
}
