/**
 * Replaceable multiplayer kernel adapter.
 * Track B: Terracotta unmodified subprocess + HTTP API.
 * Track A later: EasyTier + self-hosted Scaffolding — swap implementation only.
 */

import type { ParsedInviteCode } from '../inviteCode.js';

export type KernelHostResult = {
  inviteCode: string;
  /** Display / share form. */
  inviteDisplay: string;
  lanPort: number;
};

export type KernelJoinResult = {
  /** Address the guest Minecraft client should join (virtual LAN). */
  host: string;
  port: number;
  invite: ParsedInviteCode;
};

export type KernelStatus = {
  id: string;
  ready: boolean;
  phase: string;
  detail?: string;
  apiBaseUrl?: string;
};

export interface MultiplayerKernel {
  readonly id: string;
  ensureReady(): Promise<void>;
  getStatus(): Promise<KernelStatus>;
  startHost(input: { lanPort: number; hostPlayerName: string }): Promise<KernelHostResult>;
  startGuest(input: { inviteCode: string }): Promise<KernelJoinResult>;
  stop(): Promise<void>;
}

export type MultiplayerKernelFactory = () => MultiplayerKernel;
