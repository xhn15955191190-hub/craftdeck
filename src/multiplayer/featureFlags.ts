/**
 * Shared multiplayer feature flags (main + renderer).
 * Keep MULTIPLAYER_ENABLED=false until WinTun / real-kernel acceptance is scheduled.
 */
export const MULTIPLAYER_ENABLED = false;

export function isMultiplayerEnabled(): boolean {
  return MULTIPLAYER_ENABLED;
}
