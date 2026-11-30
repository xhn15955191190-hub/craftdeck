/** In-memory kernel for unit tests — no network, no child process. */

import { generateInviteCode, parseInviteCode } from '../inviteCode.js';
import { inviteParseReasonToError, MultiplayerError } from '../errors.js';
import type { KernelHostResult, KernelJoinResult, KernelStatus, MultiplayerKernel } from './types.js';

export type MockKernelOptions = {
  id?: string;
  /** Guest join target returned after startGuest. */
  joinTarget?: { host: string; port: number };
  failEnsure?: boolean;
  /**
   * When set, ensureReady waits until the promise resolves.
   * Used to test stop() invalidating in-flight startups.
   */
  deferEnsure?: Promise<void>;
};

export class MockMultiplayerKernel implements MultiplayerKernel {
  readonly id: string;
  private ready = false;
  private hosting = false;
  private guesting = false;
  private lastInvite?: string;
  private readonly joinTarget: { host: string; port: number };
  private readonly failEnsure: boolean;
  private readonly deferEnsure?: Promise<void>;

  constructor(options: MockKernelOptions = {}) {
    this.id = options.id ?? 'mock';
    this.joinTarget = options.joinTarget ?? { host: '10.144.144.1', port: 25565 };
    this.failEnsure = options.failEnsure ?? false;
    this.deferEnsure = options.deferEnsure;
  }

  async ensureReady(): Promise<void> {
    if (this.deferEnsure) await this.deferEnsure;
    if (this.failEnsure) throw new MultiplayerError('KERNEL_NOT_READY');
    this.ready = true;
  }

  async getStatus(): Promise<KernelStatus> {
    return {
      id: this.id,
      ready: this.ready,
      phase: this.hosting ? 'hosting' : this.guesting ? 'guesting' : this.ready ? 'idle' : 'uninitialized'
    };
  }

  async startHost(input: { lanPort: number; hostPlayerName: string }): Promise<KernelHostResult> {
    if (!this.ready) throw new MultiplayerError('KERNEL_NOT_READY');
    if (this.hosting || this.guesting) throw new MultiplayerError('HOST_BUSY');
    void input.hostPlayerName;
    const invite = generateInviteCode();
    this.hosting = true;
    this.lastInvite = invite.display;
    return { inviteCode: invite.display, inviteDisplay: invite.display, lanPort: input.lanPort };
  }

  async startGuest(input: { inviteCode: string }): Promise<KernelJoinResult> {
    if (!this.ready) throw new MultiplayerError('KERNEL_NOT_READY');
    if (this.hosting || this.guesting) throw new MultiplayerError('JOIN_BUSY');
    const parsed = parseInviteCode(input.inviteCode);
    if (!parsed.ok) throw inviteParseReasonToError(parsed.reason);
    this.guesting = true;
    this.lastInvite = parsed.value.display;
    return {
      host: this.joinTarget.host,
      port: this.joinTarget.port,
      invite: parsed.value
    };
  }

  async stop(): Promise<void> {
    this.hosting = false;
    this.guesting = false;
    this.lastInvite = undefined;
  }

  /** Test helper */
  isHosting(): boolean {
    return this.hosting;
  }
}
