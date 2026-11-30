import './undiciPausedGuard.js';
import { Dispatcher } from 'undici';
import { BMCLAPI_ORIGIN } from './downloadSourcePolicy.js';
import { noteHttpFailureMeta, sanitizeHostname } from './sourceEventMeta.js';
import { parseRetryAfterMs, readRetryAfterFromRawHeaders } from './mirrorRateLimit.js';

type DispatchHandler = Dispatcher.DispatchHandler;

interface PendingDispatch {
  options: Dispatcher.DispatchOptions;
  handler: DispatchHandler;
  signal?: AbortSignal;
  onAbort?: () => void;
  enqueuedAt?: number;
  /**
   * Higher runs sooner when the concurrency queue is saturated.
   * 2 = recovery fallback (other origin recently failing)
   * 1 = non-mirror / official (beats a cold mirror-first backlog)
   * 0 = default (typically first-attempt mirror)
   */
  priority: number;
  originKey: string;
}

/**
 * Like XMCL ConcurrencyDispatcher, with two anti-starvation rules:
 * 1) Official/non-mirror dispatches jump a cold mirror-first backlog (bmclapi mode).
 * 2) After an origin starts failing, the other origin's dispatches get an even
 *    higher priority so official→mirror recovery is not starved by the remaining
 *    official-first queue (auto mode / Codex P1).
 *
 * Per-origin caps: official may use the full getConcurrency() budget (128) while
 * BMCLAPI is limited by getMirrorConcurrency() (default 16). A flaky mirror under
 * a shared 128-wide pool self-DoSes (acceptance timing-retest: socket closes +
 * HTTP storms → breaker). Queue wait happens *before* inner dispatch, so XMCL
 * TTFB/stall timers (started on the live connection) do not include pool queue
 * time; enqueuedAt is diagnostic only (see known TTFB-includes-queue P2 if
 * ttfbDeadline is ever re-enabled without an on-admit reset).
 */
/** Pull HTTP status / Retry-After out of undici RequestRetryError (and friends). */
function readHeaderValue(
  headers: Record<string, string | string[] | undefined> | Buffer[] | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  if (Array.isArray(headers)) return readRetryAfterFromRawHeaders(name === 'retry-after' ? headers : undefined);
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === 'string' ? raw : undefined;
}

function noteFailureMetaFromError(originKey: string, error: unknown): void {
  if (!error || typeof error !== 'object') return;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode !== 'number' || !Number.isFinite(statusCode) || statusCode < 400) return;
  const headers = (error as { headers?: Record<string, string | string[] | undefined> | Buffer[] }).headers;
  const host =
    sanitizeHostname(typeof (error as { origin?: unknown }).origin === 'string'
      ? String((error as { origin: string }).origin)
      : originKey) ?? '';
  let retryAfterMs: number | undefined;
  let retryAfterPresent: boolean | undefined;
  if (statusCode === 429) {
    const retryAfterRaw = Array.isArray(headers)
      ? readRetryAfterFromRawHeaders(headers)
      : readHeaderValue(headers, 'retry-after');
    retryAfterPresent = Boolean(retryAfterRaw);
    retryAfterMs = parseRetryAfterMs(retryAfterRaw);
  }
  noteHttpFailureMeta(originKey, statusCode, host, retryAfterMs, retryAfterPresent);
}

export class OfficialFirstConcurrencyDispatcher extends Dispatcher {
  #active = 0;
  #activeByOrigin = new Map<string, number>();
  #queue: PendingDispatch[] = [];
  #closing?: Promise<void>;
  #closed = false;
  #idleResolvers: Array<() => void> = [];
  /** Recent failure counts keyed by origin string (empty string = unknown). */
  #failureScore = new Map<string, number>();
  #cooldownTimer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly dispatcher: Dispatcher,
    private readonly getConcurrency: () => number,
    private readonly mirrorOrigin: string = BMCLAPI_ORIGIN,
    private readonly getMirrorConcurrency: () => number = () => 16,
    private readonly getMirrorCooldownRemainingMs: () => number = () => 0
  ) {
    super();
  }

  get active() { return this.#active; }
  get pending() { return this.#queue.length; }
  /** Official / non-mirror slot budget. */
  get limit() { return this.#officialConcurrency; }
  /** BMCLAPI slot budget. */
  get mirrorLimit() { return this.#mirrorConcurrency; }

  /** Test/diag: currently in-flight count for an origin. */
  activeFor(origin: string): number {
    return this.#activeByOrigin.get(origin) ?? 0;
  }

  /** Test/diag: origins currently scored as failing. */
  get failingOrigins(): string[] {
    return [...this.#failureScore.entries()].filter(([, n]) => n > 0).map(([o]) => o);
  }

  /**
   * Fail every queued dispatch without destroying the shared Agent.
   * Used when the install stall watchdog fires so thousands of openFd waiters
   * are not left behind an abort-ignored active transfer (acceptance P1).
   */
  abortQueued(error: Error = new Error('The operation was aborted')): number {
    const pending = this.#queue.splice(0);
    for (const request of pending) {
      this.#removeAbortListener(request);
      try { request.handler.onError?.(error); } catch { /* ignore handler throw */ }
    }
    if (this.#queue.length === 0) this.#clearCooldownTimer();
    this.#resolveIdle();
    return pending.length;
  }

  dispatch(options: Dispatcher.DispatchOptions, handler: DispatchHandler): boolean {
    if (this.#closed) throw new Error('Dispatcher is closed');
    const origin = typeof options.origin === 'string' ? options.origin : '';
    const priority = this.#priorityFor(origin);
    const request: PendingDispatch = { options, handler, priority, originKey: origin };
    if (this.#canDispatch(origin)) {
      this.#dispatch(request);
    } else {
      this.#enqueue(request);
      if (origin === this.mirrorOrigin && this.#mirrorConcurrency === 0) {
        this.#scheduleCooldownWakeup();
      }
    }
    return true;
  }

  close(callback: () => void): void;
  close(): Promise<void>;
  close(callback?: () => void): void | Promise<void> {
    const closing = this.#close();
    if (callback) { closing.then(callback, callback); return; }
    return closing;
  }

  destroy(err: Error | null, callback: () => void): void;
  destroy(callback: () => void): void;
  destroy(err: Error | null): Promise<void>;
  destroy(): Promise<void>;
  destroy(errorOrCallback?: Error | null | (() => void), callback?: () => void): void | Promise<void> {
    this.#clearCooldownTimer();
    if (typeof errorOrCallback === 'function') return this.dispatcher.destroy(errorOrCallback);
    if (callback) return this.dispatcher.destroy(errorOrCallback ?? null, callback);
    if (errorOrCallback) return this.dispatcher.destroy(errorOrCallback);
    return this.dispatcher.destroy();
  }

  get #officialConcurrency() {
    return Math.max(1, Math.floor(this.getConcurrency()));
  }

  get #mirrorConcurrency() {
    return Math.max(0, Math.floor(this.getMirrorConcurrency()));
  }

  #limitFor(origin: string): number {
    if (origin && origin === this.mirrorOrigin) return this.#mirrorConcurrency;
    return this.#officialConcurrency;
  }

  #canDispatch(origin: string): boolean {
    return (this.#activeByOrigin.get(origin) ?? 0) < this.#limitFor(origin);
  }

  #priorityFor(origin: string): number {
    // Recovery: if a *different* origin has recent failures, boost this one so
    // fallbacks are not stuck behind the remaining first-attempt backlog.
    for (const [failedOrigin, score] of this.#failureScore) {
      if (score > 0 && failedOrigin !== origin) return 2;
    }
    // Cold start / bmclapi: prefer official ahead of a mirror-first flood.
    if (origin && origin !== this.mirrorOrigin) return 1;
    return 0;
  }

  #noteFailure(origin: string) {
    const key = origin || '';
    this.#failureScore.set(key, (this.#failureScore.get(key) ?? 0) + 1);
  }

  #noteSuccess(origin: string) {
    const key = origin || '';
    if (this.#failureScore.has(key)) this.#failureScore.set(key, 0);
  }

  #enqueue(request: PendingDispatch) {
    const signal = (request.options as Dispatcher.DispatchOptions & { signal?: AbortSignal }).signal;
    request.signal = signal;
    if (signal?.aborted) {
      request.handler.onError?.(this.#abortError(signal));
      return;
    }
    if (signal) {
      request.onAbort = () => {
        const index = this.#queue.indexOf(request);
        if (index === -1) return;
        this.#queue.splice(index, 1);
        this.#removeAbortListener(request);
        request.handler.onError?.(this.#abortError(signal));
        this.#resolveIdle();
      };
      signal.addEventListener('abort', request.onAbort, { once: true });
    }
    // Diagnostic only — TTFB/stall must not include this queue wait. Timers start
    // when #dispatch admits the request to the inner agent (not at enqueue).
    request.enqueuedAt = Date.now();
    if (request.priority > 0) {
      // Insert after other equal-or-higher priority items, before lower-priority backlog.
      let i = 0;
      while (i < this.#queue.length && this.#queue[i]!.priority >= request.priority) i += 1;
      this.#queue.splice(i, 0, request);
    } else {
      this.#queue.push(request);
    }
  }

  #dispatch(request: PendingDispatch) {
    this.#removeAbortListener(request);
    this.#active += 1;
    this.#activeByOrigin.set(request.originKey, (this.#activeByOrigin.get(request.originKey) ?? 0) + 1);
    (request.handler as DispatchHandler & { onDispatch?: () => void }).onDispatch?.();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      const next = (this.#activeByOrigin.get(request.originKey) ?? 1) - 1;
      if (next <= 0) this.#activeByOrigin.delete(request.originKey);
      else this.#activeByOrigin.set(request.originKey, next);
      this.#drain();
      this.#resolveIdle();
    };
    const self = this;
    const originKey = request.originKey;
    // Headers-ok is NOT success yet: a 200 that later body-timeouts must still
    // noteFailure so mirror recovery gets priority 2 (Codex P1).
    // Once the full body is received (onData reaches Content-Length) OR
    // onComplete fires, mark success — XMCL completeEarly aborts afterward
    // and must not re-score a healthy origin as failing (Codex P2).
    let outcome: 'unknown' | 'headers-ok' | 'success' | 'failure' = 'unknown';
    let metaNoted = false;
    let expectedLength = 0;
    let receivedBytes = 0;
    const markSuccess = () => {
      if (outcome === 'failure') return;
      outcome = 'success';
      self.#noteSuccess(originKey);
    };
    const parseContentLength = (rawHeaders: Buffer[]): number => {
      for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
        const name = rawHeaders[i]!.toString('latin1').toLowerCase();
        if (name === 'content-length') {
          const n = Number(rawHeaders[i + 1]!.toString('latin1'));
          return Number.isFinite(n) && n >= 0 ? n : 0;
        }
      }
      return 0;
    };
    const handler = new Proxy(request.handler, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property === 'onHeaders' && typeof value === 'function') {
          return (statusCode: number, rawHeaders: Buffer[], ...rest: unknown[]) => {
            if (statusCode >= 400) {
              outcome = 'failure';
              self.#noteFailure(originKey);
              const host =
                sanitizeHostname(typeof request.options.origin === 'string' ? request.options.origin : undefined) ??
                '';
              const retryAfterRaw = statusCode === 429 ? readRetryAfterFromRawHeaders(rawHeaders) : undefined;
              const retryAfterPresent = statusCode === 429 ? Boolean(retryAfterRaw) : undefined;
              const retryAfterMs = statusCode === 429
                ? parseRetryAfterMs(retryAfterRaw)
                : undefined;
              noteHttpFailureMeta(originKey, statusCode, host, retryAfterMs, retryAfterPresent);
              metaNoted = true;
            } else if (statusCode >= 200 && statusCode < 400) {
              outcome = 'headers-ok';
              expectedLength = parseContentLength(rawHeaders ?? []);
              receivedBytes = 0;
            }
            return value.call(target, statusCode, rawHeaders, ...rest);
          };
        }
        if (property === 'onData' && typeof value === 'function') {
          return (chunk: Buffer, ...rest: unknown[]) => {
            if (chunk?.length) {
              receivedBytes += chunk.length;
              if (expectedLength > 0 && receivedBytes >= expectedLength) {
                markSuccess();
              }
            }
            return value.call(target, chunk, ...rest);
          };
        }
        if (
          (property === 'onComplete' ||
            property === 'onError' ||
            property === 'onUpgrade' ||
            property === 'onResponseEnd' ||
            property === 'onResponseError' ||
            property === 'onRequestUpgrade') &&
          typeof value === 'function'
        ) {
          return (...args: unknown[]) => {
            try {
              if (property === 'onError' || property === 'onResponseError') {
                // Full body already received (completeEarly abort) → success, not failure.
                if (outcome === 'success' || (expectedLength > 0 && receivedBytes >= expectedLength)) {
                  markSuccess();
                } else {
                  outcome = 'failure';
                  self.#noteFailure(originKey);
                  // Undici retry may convert 429 responses into UND_ERR_REQ_RETRY
                  // without ever invoking onHeaders — recover status/Retry-After here.
                  // Skip if onHeaders already recorded meta for this attempt.
                  if (!metaNoted) {
                    noteFailureMetaFromError(originKey, args[0]);
                    metaNoted = true;
                  }
                }
              } else if (property === 'onComplete' || property === 'onResponseEnd') {
                if (outcome !== 'failure') {
                  markSuccess();
                }
              }
              return value.apply(target, args);
            } finally {
              release();
            }
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    try {
      this.dispatcher.dispatch(request.options, handler);
    } catch (error) {
      this.#noteFailure(originKey);
      noteFailureMetaFromError(originKey, error);
      release();
      throw error;
    }
  }

  /**
   * Admit any queued request whose origin still has free slots.
   * Skips origins at their per-origin cap so a saturated mirror queue cannot
   * block official fallbacks (and vice versa).
   */
  #drain() {
    let i = 0;
    let blockedMirror = false;
    while (i < this.#queue.length) {
      const request = this.#queue[i]!;
      if (!this.#canDispatch(request.originKey)) {
        if (request.originKey === this.mirrorOrigin && this.#mirrorConcurrency === 0) {
          blockedMirror = true;
        }
        i += 1;
        continue;
      }
      this.#queue.splice(i, 1);
      this.#dispatch(request);
      // After splice, continue from same index; newly freed slots may admit more.
    }
    if (blockedMirror) this.#scheduleCooldownWakeup();
  }

  #clearCooldownTimer() {
    if (this.#cooldownTimer) {
      clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = undefined;
    }
  }

  #scheduleCooldownWakeup() {
    if (this.#closed || this.#cooldownTimer) return;
    const remaining = this.getMirrorCooldownRemainingMs();
    const delayMs = Math.max(10, Math.min(remaining > 0 ? remaining : 250, 5_000));
    this.#cooldownTimer = setTimeout(() => {
      this.#cooldownTimer = undefined;
      if (!this.#closed) this.#drain();
    }, delayMs);
    this.#cooldownTimer.unref?.();
  }

  #removeAbortListener(request: PendingDispatch) {
    if (request.signal && request.onAbort) {
      request.signal.removeEventListener('abort', request.onAbort);
      request.onAbort = undefined;
    }
  }

  #abortError(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
  }

  #close() {
    this.#clearCooldownTimer();
    if (!this.#closing) {
      this.#closed = true;
      this.#closing = this.#waitForIdle().then(() => this.dispatcher.close());
    }
    return this.#closing;
  }

  #waitForIdle() {
    if (this.#active === 0 && this.#queue.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => { this.#idleResolvers.push(resolve); });
  }

  #resolveIdle() {
    if (this.#active !== 0 || this.#queue.length !== 0) return;
    const resolvers = this.#idleResolvers.splice(0);
    for (const resolve of resolvers) resolve();
  }
}
