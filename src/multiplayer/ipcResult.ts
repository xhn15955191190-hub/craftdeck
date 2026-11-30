import type { MultiplayerIpcResult } from './multiplayerSchemas.js';

/** Decode a Multiplayer IPC envelope into data or a coded Error for the renderer. */
export function unwrapMultiplayerIpcResult<T extends object>(
  result: MultiplayerIpcResult<T>
): T {
  if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
    const error = new Error(result.message) as Error & { code: string };
    error.code = result.code;
    error.name = result.code;
    throw error;
  }
  if (!result || typeof result !== 'object' || (result as { ok?: boolean }).ok !== true) {
    const error = new Error('联机操作失败') as Error & { code: string };
    error.code = 'INVALID_REQUEST';
    error.name = 'INVALID_REQUEST';
    throw error;
  }
  const { ok: _ok, ...rest } = result as { ok: true } & T;
  void _ok;
  return rest as T;
}

