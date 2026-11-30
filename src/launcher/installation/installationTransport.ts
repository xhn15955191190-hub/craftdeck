import './undiciPausedGuard.js';
import { Agent, interceptors, type Dispatcher } from 'undici';
import type { DownloadController } from '@xmcl/file-transfer';

/** TCP connect bound only — must not truncate healthy large-file body transfer. */
export const INSTALLATION_CONNECT_TIMEOUT_MS = 10_000;

const RETRY_ERROR_CODES = [
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ENETDOWN', 'ENETUNREACH',
  'EHOSTDOWN', 'EHOSTUNREACH', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
] as const;

/** One bounded connection pool for all artifacts in an engine, including retries. */
export function createInstallationDownloadOptions(
  timeoutMs = 30_000,
  controller?: DownloadController,
  dispatcherInterceptors: Dispatcher.DispatcherComposeInterceptor[] = [],
  connectTimeoutMs = INSTALLATION_CONNECT_TIMEOUT_MS
) {
  // Build Agent ourselves so connectTimeout is explicit and independent of headers/body timeouts.
  // Match INSTALL_DOWNLOAD_PARALLELISM: undici's default 16 left most of a 128-wide
  // download queue idle behind a tiny connection pool (f6aedea timing P1).
  let dispatcher: Dispatcher = new Agent({
    connections: 64,
    connectTimeout: connectTimeoutMs
  }).compose(
    // Transient UND_ERR_SOCKET / connect resets: retry here BEFORE the download
    // fails into InstallationSources (so the breaker sees post-retry outcomes only).
    // Do not add a second soft "ignore first failure" at the breaker — that would
    // mask real outages past MIRROR_FAILURE_THRESHOLD.
    interceptors.retry({
      maxRetries: 2, minTimeout: 500, maxTimeout: 1_500,
      errorCodes: [...RETRY_ERROR_CODES],
      // 429 is handled by MirrorRateLimiter (cooldown + concurrency), not as a
      // transient transport blip. Leaving it in undici's default statusCodes
      // swallowed onHeaders so noteHttpFailureMeta never saw Retry-After.
      statusCodes: [500, 502, 503, 504]
    }),
    interceptors.redirect({ maxRedirections: 5 }),
    (dispatch) => (options, handler) => dispatch({
      ...options, headersTimeout: timeoutMs, bodyTimeout: timeoutMs
    }, handler)
  );
  if (dispatcherInterceptors.length) {
    dispatcher = dispatcher.compose(...dispatcherInterceptors);
  }
  return {
    dispatcher,
    // XMCL's default range downloader aborts its initial full response after
    // the first range. Some CDNs then leave that response pending for minutes.
    // Assets/libraries retain parallelism between different files.
    // file-transfer 2.1.x renamed computeRanges -> computeRangesInRange.
    rangePolicy: {
      rangeThreshold: Number.POSITIVE_INFINITY,
      computeRangesInRange: (_start: number, _end: number) => [] as Array<{ start: number; end: number }>
    },
    ...(controller ? { controller } : {}),
    /** Exposed for tests / diagnostics — TCP connect only. */
    connectTimeoutMs
  };
}
