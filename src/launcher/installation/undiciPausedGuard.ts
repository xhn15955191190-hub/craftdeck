import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { createRequire } from 'node:module';

const PATCH_MARKER = '/* undici-paused-guard */';

declare global {
  // eslint-disable-next-line no-var
  var __mcUndiciPausedGuardInstalled: boolean | undefined;
  // eslint-disable-next-line no-var
  var __mcUndiciClientH1Patched: boolean | undefined;
}

export function isUndiciPausedAssert(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; stack?: unknown };
  if (e.code !== 'ERR_ASSERTION') return false;
  const msg = String(e.message ?? '');
  const stack = String(e.stack ?? '');
  // Node may render assert(!this.paused) as "false == true"; identify via stack site.
  if (msg.includes('paused') || msg.includes('this.paused')) return true;
  return stack.includes('Parser.finish') && (stack.includes('client-h1') || stack.includes('undici'));
}

/**
 * Upstream undici#5360 (fixed in undici 8.4.1+): Parser.finish() asserts !paused when a
 * response body backpressures the H1 parser and the peer FINs. That throw is uncatchable
 * from application try/catch and kills the process.
 *
 * Real fix: load a patched client-h1 into require.cache before undici binds Parser
 * (resume+flush when paused — same approach as undici PR #5474). Last-resort: swallow
 * that specific AssertionError so a residual race cannot exit the launcher.
 */
function patchClientH1Finish(): boolean {
  const require = createRequire(import.meta.url);
  let clientH1Path: string;
  try {
    clientH1Path = require.resolve('undici/lib/dispatcher/client-h1.js');
  } catch {
    return false;
  }

  if (require.cache[clientH1Path]?.loaded) {
    return false;
  }

  const original = fs.readFileSync(clientH1Path, 'utf8');
  const source = original.includes(PATCH_MARKER)
    ? original
    : original.replace(
      /assert\(!this\.paused\)\r?\n\r?\n([ \t]*)const \{ llhttp \} = this/,
      `${PATCH_MARKER}\n    if (this.paused) {\n      this.llhttp.llhttp_resume(this.ptr)\n      this.paused = false\n      this.execute(this.socket.read() || EMPTY_BUF)\n    }\n\n$1const { llhttp } = this`
    );

  if (source === original && !original.includes(PATCH_MARKER)) {
    return false;
  }
  if (original.includes(PATCH_MARKER)) {
    globalThis.__mcUndiciClientH1Patched = true;
  }

  const mod = new (Module as unknown as new (id: string, parent?: NodeModule) => NodeModule)(clientH1Path);
  mod.filename = clientH1Path;
  mod.paths = (
    Module as unknown as { _nodeModulePaths(from: string): string[] }
  )._nodeModulePaths(path.dirname(clientH1Path));
  (mod as unknown as { _compile(src: string, filename: string): void })._compile(source, clientH1Path);
  mod.loaded = true;
  require.cache[clientH1Path] = mod;
  globalThis.__mcUndiciClientH1Patched = true;
  return true;
}

function installUncaughtFallback(): void {
  process.on('uncaughtException', (err) => {
    if (!isUndiciPausedAssert(err)) {
      if (process.listenerCount('uncaughtException') > 1) return;
      throw err;
    }
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    console.error('[undici-paused-guard] swallowed assert(!this.paused); process continues\n' + message);
  });
}

export function installUndiciPausedGuard(): void {
  if (globalThis.__mcUndiciPausedGuardInstalled) return;
  globalThis.__mcUndiciPausedGuardInstalled = true;
  const patched = patchClientH1Finish();
  installUncaughtFallback();
  if (!patched) {
    console.error('[undici-paused-guard] client-h1 already loaded or patch miss; relying on uncaught fallback');
  }
}

installUndiciPausedGuard();

export function isUndiciClientH1Patched(): boolean {
  return globalThis.__mcUndiciClientH1Patched === true;
}
