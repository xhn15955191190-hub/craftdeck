import { app, net, session } from 'electron';

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Configure Electron Chromium's defaultSession network stack proxy.
 * Empty string restores `{ mode: 'system' }` so Windows system proxy, PAC, and game accelerators work automatically.
 */
export async function applyElectronProxyConfig(proxyUrl?: string): Promise<void> {
  if (!app.isReady()) return;
  const trimmed = proxyUrl?.trim() ?? '';
  if (!trimmed) {
    await session.defaultSession.setProxy({ mode: 'system' });
    return;
  }
  const parsed = new URL(trimmed);
  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'socks5') {
    throw new Error('仅支持 http://、https:// 或 socks5:// 代理协议。');
  }
  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const proxyRules = `${scheme}://${hostPort}`;
  await session.defaultSession.setProxy({
    mode: 'fixed_servers',
    proxyRules,
    proxyBypassRules: '<local>'
  });
}

function normalizeRequestHeaders(initHeaders?: RequestInit['headers']): Array<[string, string]> {
  if (!initHeaders) return [];
  const entries: Array<[string, string]> = [];
  if (initHeaders instanceof Headers) {
    initHeaders.forEach((value, key) => entries.push([key, value]));
  } else if (Array.isArray(initHeaders)) {
    for (const [key, value] of initHeaders) {
      if (key && value !== undefined) entries.push([key, String(value)]);
    }
  } else {
    for (const [key, value] of Object.entries(initHeaders)) {
      if (key && value !== undefined) entries.push([key, String(value)]);
    }
  }
  return entries;
}

function toWebHeaders(raw: Record<string, string | string[]> | undefined): Headers {
  const headers = new Headers();
  if (!raw) return headers;
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  }
  return headers;
}

/**
 * Electron `net.request` adapter for `redirect: 'manual'`.
 *
 * Unlike Web Fetch, Electron's `net.fetch(..., { redirect: 'manual' })` rejects with
 * `Error: Redirect was cancelled` instead of returning a 3xx Response with a Location header.
 * `net.request` gives us Chromium's HTTP/2 + HTTP/3 QUIC + system/custom proxy stack while
 * cleanly surfacing 3xx responses so our strict URL-validation redirect loop works seamlessly.
 */
function electronNetRequestManual(url: string, init?: RequestInit): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }

    const method = (init?.method ?? 'GET').toUpperCase();
    const req = net.request({
      url,
      method,
      redirect: 'manual',
      useSessionCookies: false
    });

    for (const [key, value] of normalizeRequestHeaders(init?.headers)) {
      req.setHeader(key, value);
    }

    let settled = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let streamClosed = false;

    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      const abortErr = signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      try { req.abort(); } catch { /* ignore */ }
      if (!settled) {
        settled = true;
        cleanupSignal();
        reject(abortErr);
      } else if (streamController && !streamClosed) {
        streamClosed = true;
        try { streamController.error(abortErr); } catch { /* ignore */ }
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      const headers = toWebHeaders(responseHeaders);
      if (redirectUrl) headers.set('location', redirectUrl);
      try { req.abort(); } catch { /* ignore */ }
      resolve(new Response(null, { status: statusCode, headers }));
    });

    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      const headers = toWebHeaders(res.headers);
      const status = res.statusCode || 200;
      const statusText = res.statusMessage || '';

      if (NULL_BODY_STATUSES.has(status) || method === 'HEAD') {
        cleanupSignal();
        res.on('data', () => undefined);
        resolve(new Response(null, { status, statusText, headers }));
        return;
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          res.on('data', (chunk: Buffer) => {
            if (streamClosed) return;
            try {
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            } catch {
              streamClosed = true;
            }
          });
          res.on('end', () => {
            cleanupSignal();
            if (!streamClosed) {
              streamClosed = true;
              try { controller.close(); } catch { /* ignore */ }
            }
          });
          res.on('error', (err: Error) => {
            cleanupSignal();
            if (!streamClosed) {
              streamClosed = true;
              try { controller.error(err); } catch { /* ignore */ }
            }
          });
          res.on('aborted', () => {
            cleanupSignal();
            if (!streamClosed) {
              streamClosed = true;
              const err = signal?.aborted
                ? (signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
                : new Error('Electron net response aborted');
              try { controller.error(err); } catch { /* ignore */ }
            }
          });
        },
        cancel() {
          streamClosed = true;
          cleanupSignal();
          try { req.abort(); } catch { /* ignore */ }
        }
      });

      resolve(new Response(body, { status, statusText, headers }));
    });

    req.on('error', (err) => {
      if (settled) {
        if (streamController && !streamClosed) {
          streamClosed = true;
          cleanupSignal();
          try { streamController.error(err); } catch { /* ignore */ }
        }
        return;
      }
      settled = true;
      cleanupSignal();
      reject(err);
    });

    if (init?.body !== undefined && init?.body !== null) {
      if (typeof init.body === 'string') {
        req.write(init.body);
      } else if (init.body instanceof Uint8Array) {
        req.write(Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength));
      } else if (init.body instanceof ArrayBuffer) {
        req.write(Buffer.from(init.body));
      }
    }
    req.end();
  });
}

/**
 * Fetch implementation powered by Electron Chromium's network stack (HTTP/2 + HTTP/3 QUIC,
 * resilient TLS, Windows system proxy / PAC / game accelerator & custom proxy support).
 */
export function createElectronNetFetch(): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!app.isReady()) {
      return fetch(input, init);
    }
    if (init?.redirect === 'manual') {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      return electronNetRequestManual(url, init);
    }
    return net.fetch(input as Parameters<typeof net.fetch>[0], init as Parameters<typeof net.fetch>[1]);
  }) as typeof fetch;
}
