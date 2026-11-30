/**
 * Track-B kernel: Terracotta as unmodified subprocess + HTTP API only.
 * Swappable via MultiplayerKernel; no Terracotta source edits.
 */

import path from 'node:path';
import { parseInviteCode } from '../inviteCode.js';
import { inviteParseReasonToError, MultiplayerError } from '../errors.js';
import { resolveHostPlatformPin, type TerracottaAssetIdentity } from '../downloadConfig.js';
import { downloadTerracottaBinary } from './terracottaDownloader.js';
import { extractTerracottaPackage } from './terracottaPackage.js';
import {
  extractHostLanPort,
  extractJoinAddress,
  extractRoomCode,
  isExceptionState,
  isHostOkState,
  TerracottaHttpClient
} from './terracottaHttpClient.js';
import {
  startTerracottaHmclProcess,
  stopTerracottaProcess,
  type TerracottaSpawnResult
} from './terracottaProcess.js';
import type { KernelHostResult, KernelJoinResult, KernelStatus, MultiplayerKernel } from './types.js';
import type { ChildProcess } from 'node:child_process';

export type TerracottaKernelOptions = {
  cacheDir: string;
  pin?: TerracottaAssetIdentity | null;
  assetUrl?: string;
  /** Inject ready binary path (tests / offline). Skips download+extract when set. */
  executablePath?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  /** Injected extract helper for tests. */
  extractPackageFn?: typeof extractTerracottaPackage;
  /** Injected process starter for tests. */
  startProcessFn?: typeof startTerracottaHmclProcess;
  /** Injected process stopper for tests (must not hit real OS when mocked). */
  stopProcessFn?: typeof stopTerracottaProcess;
};

export class TerracottaKernel implements MultiplayerKernel {
  readonly id = 'terracotta';
  private readonly options: TerracottaKernelOptions;
  private executablePath?: string;
  private spawnResult?: TerracottaSpawnResult;
  private client?: TerracottaHttpClient;
  private child?: ChildProcess;
  /** Bumped by stop() so in-flight ensureReady/start cannot install a late spawn. */
  private startEpoch = 0;
  /** Coalesces concurrent ensureReady calls in the same epoch. */
  private readyInFlight: Promise<void> | null = null;
  /** In-flight process start; stop() awaits so deferred spawn cleanup runs before dispose returns. */
  private startInFlight: Promise<void> | null = null;
  /** Aborts active download attempts when stop() is called. */
  private downloadAbort: AbortController | null = null;

  constructor(options: TerracottaKernelOptions) {
    this.options = options;
    this.executablePath = options.executablePath;
  }

  async ensureReady(): Promise<void> {
    const epoch = this.startEpoch;
    if (this.client) return;
    if (this.readyInFlight) {
      await this.readyInFlight;
      this.assertEpoch(epoch);
      return;
    }

    const readyRun = this.performEnsureReady(epoch);
    this.readyInFlight = readyRun;
    try {
      await readyRun;
    } finally {
      if (this.readyInFlight === readyRun) this.readyInFlight = null;
    }
  }

  private async performEnsureReady(epoch: number): Promise<void> {
    if (!this.executablePath) {
      const pin = this.options.pin === undefined ? resolveHostPlatformPin() : this.options.pin;
      if (!pin) {
        if (this.options.pin === undefined) {
          throw new MultiplayerError('UNSUPPORTED_PLATFORM', `${process.platform}-${process.arch}`);
        }
        throw new MultiplayerError('KERNEL_DOWNLOAD_FAILED', '尚未钉扎陶瓦版本与 SHA-256');
      }
      const downloadCtrl = new AbortController();
      this.downloadAbort = downloadCtrl;
      let downloaded;
      try {
        downloaded = await downloadTerracottaBinary({
          cacheDir: this.options.cacheDir,
          pin,
          assetUrl: this.options.assetUrl,
          fetchImpl: this.options.fetchImpl,
          signal: downloadCtrl.signal
        });
      } finally {
        if (this.downloadAbort === downloadCtrl) this.downloadAbort = null;
      }
      this.assertEpoch(epoch);
      const extractFn = this.options.extractPackageFn ?? extractTerracottaPackage;
      const extracted = await extractFn({
        packagePath: downloaded.filePath,
        extractDir: path.join(this.options.cacheDir, 'extracted', pin.version),
        pin
      });
      this.assertEpoch(epoch);
      this.executablePath = extracted.executablePath;
    }
    if (!this.client) {
      const startFn = this.options.startProcessFn ?? startTerracottaHmclProcess;
      const run = (async () => {
        try {
          const spawned = await startFn({
            executablePath: this.executablePath!,
            cwd: this.options.cacheDir
          });
          if (epoch !== this.startEpoch) {
            await this.shutdownSpawned(spawned);
            throw new MultiplayerError('SESSION_IDLE', '联机会话已取消');
          }
          this.spawnResult = spawned;
          this.child = spawned.process;
          this.client = new TerracottaHttpClient({
            baseUrl: spawned.apiBaseUrl,
            fetchImpl: this.options.fetchImpl
              ? async (url, init) => {
                  const res = await this.options.fetchImpl!(url, init);
                  return {
                    ok: res.ok,
                    status: res.status,
                    json: () => res.json(),
                    text: () => res.text()
                  };
                }
              : undefined
          });
        } catch (error) {
          if (error instanceof MultiplayerError) throw error;
          const detail = error instanceof Error ? error.message : String(error);
          throw new MultiplayerError('KERNEL_SPAWN_FAILED', detail);
        }
      })();
      this.startInFlight = run;
      try {
        await run;
      } finally {
        if (this.startInFlight === run) this.startInFlight = null;
      }
    }
  }

  async getStatus(): Promise<KernelStatus> {
    if (!this.client) {
      return { id: this.id, ready: Boolean(this.executablePath), phase: 'stopped' };
    }
    try {
      const state = await this.client.getState();
      return {
        id: this.id,
        ready: true,
        phase: 'running',
        apiBaseUrl: this.spawnResult?.apiBaseUrl,
        detail: typeof state === 'object' ? JSON.stringify(state).slice(0, 200) : String(state)
      };
    } catch {
      return {
        id: this.id,
        ready: false,
        phase: 'error',
        apiBaseUrl: this.spawnResult?.apiBaseUrl
      };
    }
  }

  async startHost(input: { lanPort: number; hostPlayerName: string }): Promise<KernelHostResult> {
    const epoch = this.startEpoch;
    await this.ensureReady();
    this.assertEpoch(epoch);
    if (!this.client) throw new MultiplayerError('KERNEL_NOT_READY');
    // v0.4.2 scanning has no port pin — pass player only; enforce port after host-ok.
    await this.client.startScanning({ player: input.hostPlayerName });
    this.assertEpoch(epoch);
    const room = await this.pollForHostOkRoom(input.lanPort, epoch);
    return { inviteCode: room.invite, inviteDisplay: room.invite, lanPort: room.lanPort };
  }

  async startGuest(input: { inviteCode: string }): Promise<KernelJoinResult> {
    const parsed = parseInviteCode(input.inviteCode);
    if (!parsed.ok) throw inviteParseReasonToError(parsed.reason);
    const epoch = this.startEpoch;
    await this.ensureReady();
    this.assertEpoch(epoch);
    if (!this.client) throw new MultiplayerError('KERNEL_NOT_READY');
    await this.client.startGuesting(parsed.value.display);
    this.assertEpoch(epoch);
    const addr = await this.pollForJoinAddress(epoch);
    return { host: addr.host, port: addr.port, invite: parsed.value };
  }

  async stop(): Promise<void> {
    // Invalidate any in-flight ensureReady / startHost / startGuest.
    this.startEpoch += 1;
    this.downloadAbort?.abort();
    const pendingReady = this.readyInFlight;
    const pendingStart = this.startInFlight;
    const spawned = this.spawnResult;
    const child = this.child;
    const client = this.client;
    this.child = undefined;
    this.client = undefined;
    this.spawnResult = undefined;
    try {
      if (client) await client.goIdle(1_500);
    } catch {
      /* ignore */
    }
    // Peaceful panic + port kill covers detached Windows --hmcl2 after bootstrap exit 0.
    // Only suppress stopTerracottaProcess's own /panic when the client call actually succeeded;
    // otherwise leave shutdownWorkerFn unset so failure still triggers owned killPort.
    let peacefulOk = false;
    if (client) {
      try {
        peacefulOk = await client.shutdownPeaceful(1_500);
      } catch {
        peacefulOk = false;
      }
    }
    if (child || spawned?.portFile || spawned?.apiBaseUrl) {
      await (this.options.stopProcessFn ?? stopTerracottaProcess)(child, {
        portFile: spawned?.portFile,
        apiBaseUrl: spawned?.apiBaseUrl,
        apiPort: spawned?.apiPort,
        bootstrapExitedCleanly: spawned?.bootstrapExitedCleanly,
        fetchImpl: this.options.fetchImpl
          ? async (url, init) => {
              const res = await this.options.fetchImpl!(url, init);
              return { ok: res.ok, status: res.status, text: () => res.text() };
            }
          : undefined,
        ...(peacefulOk ? { shutdownWorkerFn: async () => undefined } : {})
      });
    }
    if (pendingStart) {
      try {
        await pendingStart;
      } catch {
        /* cancelled start / spawn failure */
      }
    }
    if (pendingReady) {
      try {
        await pendingReady;
      } catch {
        /* cancelled ensureReady / download abort */
      }
    }
  }

  private async shutdownSpawned(spawned: TerracottaSpawnResult): Promise<void> {
    await (this.options.stopProcessFn ?? stopTerracottaProcess)(spawned.process, {
      portFile: spawned.portFile,
      apiBaseUrl: spawned.apiBaseUrl,
      apiPort: spawned.apiPort,
      bootstrapExitedCleanly: spawned.bootstrapExitedCleanly,
      fetchImpl: this.options.fetchImpl
        ? async (url, init) => {
            const res = await this.options.fetchImpl!(url, init);
            return { ok: res.ok, status: res.status, text: () => res.text() };
          }
        : undefined
    });
  }

  private assertEpoch(epoch: number): void {
    if (epoch !== this.startEpoch) {
      throw new MultiplayerError('SESSION_IDLE', '联机会话已取消');
    }
  }

  private async pollForHostOkRoom(
    requestedLanPort: number,
    epoch: number
  ): Promise<{ invite: string; lanPort: number }> {
    const timeout = this.options.pollTimeoutMs ?? 60_000;
    const interval = this.options.pollIntervalMs ?? 500;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      this.assertEpoch(epoch);
      const state = await this.client!.getState();
      if (isExceptionState(state)) {
        throw new MultiplayerError('JOIN_FAILED', '开房过程中联机内核报错');
      }
      // host-starting may already include a room code; only accept host-ok.
      if (isHostOkState(state)) {
        const code = extractRoomCode(state);
        if (code) {
          const actualPort = extractHostLanPort(state);
          // Canonical v0.4.2 host-ok omits port (null). If a port IS present and differs, reject.
          if (actualPort != null && actualPort !== requestedLanPort) {
            try {
              await this.client!.goIdle();
            } catch {
              /* ignore */
            }
            try {
              await this.client!.shutdownPeaceful();
            } catch {
              /* ignore */
            }
            throw new MultiplayerError(
              'PORT_FORBIDDEN',
              `联机内核选中的端口是 ${actualPort}，与所选 ${requestedLanPort} 不一致，已停止内核`
            );
          }
          // Upstream v0.4.2 cannot report the hosted LAN port over HTTP; we return the
          // caller-requested port and note the verification gap in gates docs.
          const parsed = parseInviteCode(code);
          const invite = parsed.ok ? parsed.value.display : code;
          return { invite, lanPort: actualPort ?? requestedLanPort };
        }
      }
      await delay(interval);
    }
    throw new MultiplayerError('KERNEL_API_TIMEOUT', '等待开房邀请码超时');
  }

  private async pollForJoinAddress(epoch: number): Promise<{ host: string; port: number }> {
    const timeout = this.options.pollTimeoutMs ?? 60_000;
    const interval = this.options.pollIntervalMs ?? 500;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      this.assertEpoch(epoch);
      const state = await this.client!.getState();
      if (isExceptionState(state)) {
        throw new MultiplayerError('JOIN_FAILED', '加入过程中联机内核报错');
      }
      const addr = extractJoinAddress(state);
      if (addr) return addr;
      await delay(interval);
    }
    throw new MultiplayerError('JOIN_FAILED', '等待对方地址超时');
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
