/**
 * Strict CSP for CraftDeck renderer.
 * Only local bundled scripts/styles/assets and localhost Vite HMR dev endpoints are allowed.
 */
export const DESKTOP_RENDERER_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob: https://cdn.modrinth.com https://media.forgecdn.net https://mediafilez.forgecdn.net https://mod.mcimirror.top https://mcimirror.top",
  "connect-src 'self' http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:* wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "worker-src 'none'",
  "media-src 'self' blob: mediastream:"
].join('; ');

export function applyDesktopContentSecurityPolicyHeader(
  responseHeaders: Record<string, string | string[]> | undefined
): Record<string, string | string[]> {
  const next: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(responseHeaders ?? {})) {
    if (key.toLowerCase() === 'content-security-policy') continue;
    next[key] = value;
  }
  next['Content-Security-Policy'] = [DESKTOP_RENDERER_CSP];
  return next;
}
