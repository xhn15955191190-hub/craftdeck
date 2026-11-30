import { randomUUID } from 'node:crypto';
import { assertUsableLanPort, parseLanPortFromLogLine } from './lanPortDetector.js';
import { MultiplayerError } from './errors.js';
import { toStartMinecraftServerAddressArg, type ServerAddress } from './launchAddressAdapter.js';
import {
  clearRoomMeta,
  createHostRoomMeta,
  localAiConnectAddress,
  type RoomMeta
} from './roomMeta.js';
import {
  createInitialSnapshot,
  reduceMultiplayer,
  type MultiplayerEvent,
  type MultiplayerSnapshot
} from './stateMachine.js';
import type { MultiplayerKernel } from './kernel/types.js';

export type MultiplayerSessionOptions = {
  kernel: MultiplayerKernel;
  defaultHostPlayerName?: string;
  onChange?: (snapshot: MultiplayerSnapshot, roomMeta: RoomMeta) => void;
};

/**
 * Orchestrates kernel + state machine + room meta + launch serverAddress adapter.
 */
export class MultiplayerSession {
  private snapshot: MultiplayerSnapshot;
  private roomMeta: RoomMeta = clearRoomMeta();
  private readonly kernel: MultiplayerKernel;
  private readonly defaultHostPlayerName: string;
  private readonly onChange?: MultiplayerSessionOptions['onChange'];
  /** Bumps on stop / new top-level ops so stale awaits cannot restart the kernel. */
  private opGeneration = 0;
  /** Synchronous lock held across async top-level ops so concurrent retries fail fast with BUSY. */
  private busyGen: number | null = null;
  /** True while stop()/dispose() kernel cleanup is in flight (incl. idle prepared). */
  private stopping = false;
  /** Shared in-flight stop so overlapping stop/dispose cannot clear busy state early. */
  private stopInFlight: Promise<MultiplayerSnapshot> | null = null;

  constructor(options: MultiplayerSessionOptions) {
    this.kernel = options.kernel;
    this.defaultHostPlayerName = options.defaultHostPlayerName?.trim() || 'Player';
    this.onChange = options.onChange;
    this.snapshot = createInitialSnapshot(options.kernel.id);
  }

  getSnapshot(): MultiplayerSnapshot {
    return this.snapshot;
  }

  getRoomMeta(): RoomMeta {
    return this.roomMeta;
  }

  /**
   * Guest auto-join payload for launcher:start (home-p0 shape).
   * Undefined while not joined.
   */
  getServerAddressForLaunch(): ServerAddress | undefined {
    if (this.snapshot.phase !== 'joined' || !this.snapshot.remoteAddress) return undefined;
    return toStartMinecraftServerAddressArg(this.snapshot.remoteAddress);
  }

  /** Host-side AI always uses loopback. */
  getLocalAiAddress(): { host: '127.0.0.1'; port: number } | undefined {
    if (!this.roomMeta.isMultiplayerRoom) return undefined;
    return localAiConnectAddress(this.roomMeta.lanPort);
  }

  async prepareKernel(): Promise<MultiplayerSnapshot> {
    if (
      this.stopping ||
      this.busyGen !== null ||
      (this.snapshot.phase !== 'idle' && this.snapshot.phase !== 'error')
    ) {
      throw new MultiplayerError('HOST_BUSY');
    }
    const gen = this.beginOperation();
    this.busyGen = gen;
    this.dispatch({ type: 'PREPARE_KERNEL' });
    try {
      await this.kernel.ensureReady();
      this.assertGeneration(gen);
      this.dispatch({ type: 'KERNEL_READY' });
      return this.snapshot;
    } catch (error) {
      if (!this.isCurrentGeneration(gen)) throw error;
      await this.resetKernelQuietly();
      if (!this.isCurrentGeneration(gen)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.dispatch({ type: 'KERNEL_FAILED', code: 'KERNEL_NOT_READY', message });
      throw error;
    } finally {
      this.releaseBusy(gen);
    }
  }

  async startHost(input: { lanPort?: number; hostPlayerName?: string } = {}): Promise<MultiplayerSnapshot> {
    if (
      this.stopping ||
      this.busyGen !== null ||
      (this.snapshot.phase !== 'idle' && this.snapshot.phase !== 'error')
    ) {
      throw new MultiplayerError('HOST_BUSY');
    }
    // Reserve generation & synchronous busy lock before any await so concurrent retries fail with HOST_BUSY.
    const gen = this.beginOperation();
    this.busyGen = gen;
    try {
      // Retry from error must start from a clean kernel.
      if (this.snapshot.phase === 'error') {
        await this.resetKernelQuietly();
        this.assertGeneration(gen);
      }
      const lanPort = input.lanPort;
      if (lanPort == null) {
        // Waiting for LAN port — UI / feedLogLine / hostContinue will advance.
        this.dispatch({ type: 'HOST_REQUEST' });
        return this.snapshot;
      }
      try {
        assertUsableLanPort(lanPort);
      } catch {
        throw new MultiplayerError('PORT_FORBIDDEN');
      }

      this.dispatch({ type: 'HOST_REQUEST', lanPort });
      try {
        await this.kernel.ensureReady();
        this.assertGeneration(gen);
        const hostPlayerName = input.hostPlayerName?.trim() || this.defaultHostPlayerName;
        const result = await this.kernel.startHost({ lanPort, hostPlayerName });
        this.assertGeneration(gen);
        const sessionId = randomUUID();
        this.dispatch({
          type: 'HOST_STARTED',
          inviteCode: result.inviteDisplay,
          lanPort: result.lanPort,
          sessionId
        });
        this.roomMeta = createHostRoomMeta({
          hostPlayerName,
          lanPort: result.lanPort,
          inviteCode: result.inviteDisplay,
          sessionId
        });
        this.emit();
        return this.snapshot;
      } catch (error) {
        if (!this.isCurrentGeneration(gen)) throw error;
        await this.failHost(error, gen);
        throw error;
      }
    } finally {
      this.releaseBusy(gen);
    }
  }

  /** Call when LanPortDetector finds a port while in host_waiting_lan. */
  async continueHostWithLanPort(lanPort: number, hostPlayerName?: string): Promise<MultiplayerSnapshot> {
    if (this.stopping || this.busyGen !== null || this.snapshot.phase !== 'host_waiting_lan') {
      throw new MultiplayerError('HOST_BUSY');
    }
    try {
      assertUsableLanPort(lanPort);
    } catch {
      throw new MultiplayerError('PORT_FORBIDDEN');
    }

    const gen = this.beginOperation();
    this.busyGen = gen;
    this.dispatch({ type: 'LAN_PORT_FOUND', lanPort });
    try {
      await this.kernel.ensureReady();
      this.assertGeneration(gen);
      const name = hostPlayerName?.trim() || this.defaultHostPlayerName;
      const result = await this.kernel.startHost({ lanPort, hostPlayerName: name });
      this.assertGeneration(gen);
      const sessionId = randomUUID();
      this.dispatch({
        type: 'HOST_STARTED',
        inviteCode: result.inviteDisplay,
        lanPort: result.lanPort,
        sessionId
      });
      this.roomMeta = createHostRoomMeta({
        hostPlayerName: name,
        lanPort: result.lanPort,
        inviteCode: result.inviteDisplay,
        sessionId
      });
      this.emit();
      return this.snapshot;
    } catch (error) {
      if (!this.isCurrentGeneration(gen)) throw error;
      await this.failHost(error, gen);
      throw error;
    } finally {
      this.releaseBusy(gen);
    }
  }

  /**
   * Optional hook for launcher log lines. When phase is host_waiting_lan and a LAN
   * port is detected, continues hosting. Does not touch launcher:start itself.
   */
  async feedLogLine(line: string, hostPlayerName?: string): Promise<MultiplayerSnapshot | null> {
    if (this.snapshot.phase !== 'host_waiting_lan') return null;
    const detected = parseLanPortFromLogLine(line);
    if (!detected) return null;
    return this.continueHostWithLanPort(detected.port, hostPlayerName);
  }

  async startJoin(inviteCode: string): Promise<MultiplayerSnapshot> {
    if (
      this.stopping ||
      this.busyGen !== null ||
      (this.snapshot.phase !== 'idle' && this.snapshot.phase !== 'error')
    ) {
      throw new MultiplayerError('JOIN_BUSY');
    }
    // Reserve generation & synchronous busy lock before any await so concurrent retries fail with JOIN_BUSY.
    const gen = this.beginOperation();
    this.busyGen = gen;
    try {
      if (this.snapshot.phase === 'error') {
        await this.resetKernelQuietly();
        this.assertGeneration(gen);
      }
      this.dispatch({ type: 'JOIN_REQUEST', inviteCode });
      try {
        await this.kernel.ensureReady();
        this.assertGeneration(gen);
        const sessionId = randomUUID();
        this.dispatch({ type: 'JOIN_STARTED', inviteCode, sessionId });
        const result = await this.kernel.startGuest({ inviteCode });
        this.assertGeneration(gen);
        this.dispatch({ type: 'JOINED', host: result.host, port: result.port });
        this.roomMeta = clearRoomMeta();
        this.emit();
        return this.snapshot;
      } catch (error) {
        if (!this.isCurrentGeneration(gen)) throw error;
        await this.resetKernelQuietly();
        if (!this.isCurrentGeneration(gen)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof MultiplayerError ? error.code : 'JOIN_FAILED';
        this.dispatch({ type: 'FAIL', code, message });
        throw error;
      }
    } finally {
      this.releaseBusy(gen);
    }
  }

  async stop(): Promise<MultiplayerSnapshot> {
    if (this.stopInFlight) return this.stopInFlight;
    this.stopInFlight = this.runStop().finally(() => {
      this.stopInFlight = null;
    });
    return this.stopInFlight;
  }

  private async runStop(): Promise<MultiplayerSnapshot> {
    // Invalidate any in-flight ensureReady / startHost / startGuest.
    this.opGeneration += 1;
    this.busyGen = null;
    this.stopping = true;
    try {
      if (this.snapshot.phase === 'idle') {
        await this.resetKernelQuietly();
        return this.snapshot;
      }
      this.dispatch({ type: 'STOP' });
      try {
        await this.kernel.stop();
      } finally {
        this.roomMeta = clearRoomMeta();
        this.dispatch({ type: 'STOPPED' });
      }
      return this.snapshot;
    } finally {
      this.stopping = false;
    }
  }

  /** App-quit / window-close cleanup: stop kernel and clear session state. */
  async dispose(): Promise<void> {
    await this.stop();
  }

  getInviteCode(): string | undefined {
    return this.snapshot.inviteCode;
  }

  private async failHost(error: unknown, gen?: number): Promise<void> {
    await this.resetKernelQuietly();
    if (gen != null && !this.isCurrentGeneration(gen)) return;
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof MultiplayerError ? error.code : 'KERNEL_SPAWN_FAILED';
    this.dispatch({ type: 'FAIL', code, message });
  }

  private async resetKernelQuietly(): Promise<void> {
    try {
      await this.kernel.stop();
    } catch {
      /* ignore cleanup failures */
    }
  }

  private beginOperation(): number {
    this.opGeneration += 1;
    return this.opGeneration;
  }

  private isCurrentGeneration(gen: number): boolean {
    return gen === this.opGeneration;
  }

  private assertGeneration(gen: number): void {
    if (!this.isCurrentGeneration(gen)) {
      throw new MultiplayerError('SESSION_IDLE', '联机会话已取消');
    }
  }

  private releaseBusy(gen: number): void {
    if (this.busyGen === gen) {
      this.busyGen = null;
    }
  }

  private dispatch(event: MultiplayerEvent): void {
    this.snapshot = reduceMultiplayer(this.snapshot, event);
    this.emit();
  }

  private emit(): void {
    this.onChange?.(this.snapshot, this.roomMeta);
  }
}
