/**
 * Production kernel factory.
 * When MULTIPLAYER_ENABLED is true → TerracottaKernel (unmodified binary + HTTP API).
 * When false (default) → MockMultiplayerKernel so we never download/spawn.
 * Tests always inject Mock via MultiplayerIpcDeps.createKernel.
 */

import path from 'node:path';
import { MULTIPLAYER_ENABLED } from '../featureFlags.js';
import { MockMultiplayerKernel } from './mockKernel.js';
import { TerracottaKernel } from './terracottaKernel.js';
import type { MultiplayerKernel } from './types.js';

export type CreateDefaultKernelOptions = {
  /** Electron userData (or any writable cache root). */
  userDataPath: string;
  /** Runtime opt-in toggle from user settings. */
  enabled?: boolean;
  /** Force mock regardless of feature flag (tests / ops). */
  forceMock?: boolean;
};

export function createDefaultMultiplayerKernel(
  options: CreateDefaultKernelOptions
): MultiplayerKernel {
  const active = options.enabled ?? MULTIPLAYER_ENABLED;
  if (options.forceMock || !active) {
    return new MockMultiplayerKernel();
  }
  if (process.env.MULTIPLAYER_USE_MOCK_KERNEL === '1') {
    return new MockMultiplayerKernel();
  }
  return new TerracottaKernel({
    cacheDir: path.join(options.userDataPath, 'multiplayer', 'terracotta')
  });
}
