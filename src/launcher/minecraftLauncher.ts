import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn as defaultSpawn } from 'node:child_process';
import type { LauncherSettings, MinecraftLauncherSnapshot, ParsedMinecraftVersion } from './launcherSchemas.js';
import { buildLaunchCommand, type LaunchServerAddress } from './launchCommandBuilder.js';
import { createGameEnvironment, redactLaunchArguments, redactLaunchText, type LaunchIdentity } from './launchIdentity.js';
import { extractVersionNatives } from './nativeExtractor.js';

type ChildLike = EventEmitter & {
  pid?: number; kill?: (signal?: NodeJS.Signals) => boolean;
  stdout?: EventEmitter; stderr?: EventEmitter;
};
type MinecraftSpawn = (command: string, args: string[], options: {
  cwd: string; shell: false; windowsHide: boolean; env: NodeJS.ProcessEnv;
}) => ChildLike;
export type MinecraftLauncherStartOptions = {
  minecraftRoot: string; version: ParsedMinecraftVersion; settings: LauncherSettings;
  identity?: LaunchIdentity; gameDirectory?: string; signal?: AbortSignal;
  serverAddress?: LaunchServerAddress;
  worldName?: string;
};
export type MinecraftLauncherStartResult =
  | { started: true; pid?: number; versionId: string; command: string; args: string[]; missing: string[]; persistenceWarning?: 'launcher_launch_metadata_not_saved' }
  | { started: false; reason: string; snapshot: MinecraftLauncherSnapshot };

export class MinecraftLauncher extends EventEmitter {
  private child?: ChildLike;
  private snapshot: MinecraftLauncherSnapshot = { status: 'stopped' };
  private readonly spawn: MinecraftSpawn;
  private readonly tmpDir: string;
  private readonly customSpawn: boolean;
  private preparing = false;
  private disposed = false;
  private controller?: AbortController;
  private pendingStart?: Promise<MinecraftLauncherStartResult>;
  private cleanupTasks = new Set<Promise<void>>();
  private activeClosed?: Promise<void>;

  constructor(options: { spawn?: MinecraftSpawn; tmpDir?: string } = {}) {
    super();
    this.customSpawn = Boolean(options.spawn);
    this.spawn = options.spawn ?? ((command, args, spawnOptions) => defaultSpawn(command, args, spawnOptions));
    this.tmpDir = options.tmpDir ?? os.tmpdir();
  }

  start(options: MinecraftLauncherStartOptions): Promise<MinecraftLauncherStartResult> {
    if (this.child || this.preparing || this.disposed) return Promise.resolve({ started: false,
      reason: this.disposed ? 'LAUNCHER_DISPOSED' : 'Minecraft is already running or preparing', snapshot: this.getSnapshot() });
    this.preparing = true;
    const task = this.startInternal(options);
    this.pendingStart = task;
    const settled = () => { if (this.pendingStart === task) this.pendingStart = undefined; };
    void task.then(settled, settled);
    return task;
  }

  private async startInternal(options: MinecraftLauncherStartOptions): Promise<MinecraftLauncherStartResult> {
    const controller = new AbortController();
    this.controller = controller;
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    let nativesDirectory: string | undefined;
    let childOwnsDirectory = false;
    try {
      controller.signal.throwIfAborted();
      nativesDirectory = await fs.mkdtemp(path.join(this.tmpDir, 'mc-ai-natives-'));
      const command = buildLaunchCommand({ ...options, nativesDirectory });
      if (command.missing.length) return this.failure('LAUNCH_FILES_MISSING', options.version.id);
      await extractVersionNatives({ minecraftRoot: options.minecraftRoot, version: options.version,
        destination: nativesDirectory, signal: controller.signal });
      controller.signal.throwIfAborted();
      const child = this.spawn(command.command, command.args, {
        cwd: command.cwd, shell: false, windowsHide: false, env: createGameEnvironment()
      });
      this.child = child;
      childOwnsDirectory = true;
      const directory = nativesDirectory;
      let finished = false;
      let failed = false;
      const flushLogs: Array<() => void> = [];
      let resolveClosed!: () => void;
      this.activeClosed = new Promise(resolve => { resolveClosed = resolve; });
      const finish = (code: number | null, error = false) => {
        if (finished) return;
        finished = true;
        for (const flush of flushLogs) flush();
        options.signal?.removeEventListener('abort', abort);
        if (this.controller === controller) this.controller = undefined;
        failed ||= error;
        if (this.child === child) {
          this.child = undefined;
          const intentionalStop = controller.signal.aborted && !failed;
          const status = intentionalStop ? 'stopped' : failed || (code !== null && code !== 0) ? 'error' : 'stopped';
          this.snapshot = { status,
            versionId: options.version.id, exitCode: code,
            ...(intentionalStop
              ? {}
              : failed
                ? { lastError: 'MINECRAFT_PROCESS_FAILED' }
                : code !== null && code !== 0
                  ? { lastError: `Minecraft exited with code ${code}` }
                  : {}) };
          this.emit('status', this.getSnapshot());
        }
        const cleanup = fs.rm(directory, { recursive: true, force: true }).catch(() => {
          this.emit('output', 'NATIVE_TEMP_CLEANUP_FAILED');
        }).finally(() => { this.cleanupTasks.delete(cleanup); resolveClosed(); });
        this.cleanupTasks.add(cleanup);
      };
      // Consume errors independently of close; a late close cannot turn a spawn error into success.
      child.once('error', () => finish(null, true));
      child.once('close', (code: number | null) => finish(code));
      // Injected process doubles need not implement stdio/close. Real Node children clean up on close.
      if (this.customSpawn) child.once('exit', (code: number | null) => finish(code));
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        // Tokens may cross arbitrary pipe chunks. Redact complete bounded lines, never raw chunks.
        const decoder = new StringDecoder('utf8');
        let pending = '';
        let discarding = false;
        stream.on('data', (chunk: unknown) => {
          const decoded = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
          const parts = decoded.split(/\r?\n/);
          for (let index = 0; index < parts.length; index++) {
            if (!discarding) pending += parts[index];
            if (pending.length > 65536) { pending = ''; discarding = true; }
            if (index + 1 < parts.length) {
              if (discarding) this.emit('output', 'MINECRAFT_LOG_LINE_TOO_LONG');
              else this.emit('output', redactLaunchText(pending, options.identity));
              pending = ''; discarding = false;
            }
          }
        });
        flushLogs.push(() => {
          const tail = decoder.end();
          if (tail && !discarding) pending += tail;
          if (pending && !discarding) this.emit('output', redactLaunchText(pending, options.identity));
          pending = '';
        });
      }
      controller.signal.addEventListener('abort', () => child.kill?.(), { once: true });
      if (!this.customSpawn) await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', () => reject(new Error('MINECRAFT_PROCESS_SPAWN_FAILED')));
      });
      if (failed || finished || controller.signal.aborted) {
        child.kill?.();
        return this.failure(controller.signal.aborted ? 'LAUNCH_CANCELLED' : 'MINECRAFT_PROCESS_SPAWN_FAILED', options.version.id);
      }
      this.snapshot = { status: 'running', pid: child.pid, versionId: options.version.id, startedAt: new Date().toISOString() };
      this.emit('status', this.getSnapshot());
      return { started: true, pid: child.pid, versionId: options.version.id,
        command: command.command, args: redactLaunchArguments(command.args, options.identity), missing: command.missing };
    } catch (error) {
      if (controller.signal.aborted) return this.failure('LAUNCH_CANCELLED', options.version.id);
      const rawReason = error instanceof Error ? error.message : '';
      const preserved = /^(MINECRAFT_PROCESS_SPAWN_FAILED|LAUNCH_[A-Z0-9_]+|AUTHLIB_[A-Z0-9_]+|NATIVE_[A-Z0-9_]+|LIBRARY_COORDINATE_INVALID|CLIENT_JAR_ID_INVALID|MINECRAFT_VERSION_CONFLICT|VERSION_INHERITANCE_TOO_DEEP)$/.test(rawReason)
        ? rawReason
        : 'LAUNCH_PREPARATION_FAILED';
      return this.failure(preserved, options.version.id);
    } finally {
      this.preparing = false;
      if (!childOwnsDirectory) {
        options.signal?.removeEventListener('abort', abort);
        if (this.controller === controller) this.controller = undefined;
      }
      if (nativesDirectory && !childOwnsDirectory) await fs.rm(nativesDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private failure(reason: string, versionId: string): MinecraftLauncherStartResult {
    this.snapshot = { status: reason === 'LAUNCH_CANCELLED' ? 'stopped' : 'error', versionId, lastError: reason };
    this.emit('status', this.getSnapshot());
    return { started: false, reason, snapshot: this.getSnapshot() };
  }

  stop(): { stopped: boolean; status: MinecraftLauncherSnapshot['status'] } {
    const child = this.child;
    this.controller?.abort();
    if (!child) { this.snapshot = { ...this.snapshot, status: 'stopped' }; return { stopped: false, status: 'stopped' }; }
    if (this.child === child) child.kill?.();
    // Keep process ownership until close, so a failed/delayed kill cannot permit a duplicate start.
    if (this.child === child) this.snapshot = { ...this.snapshot, status: 'stopped' };
    this.emit('status', this.getSnapshot());
    return { stopped: true, status: this.snapshot.status };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stop();
    await this.pendingStart;
    if (this.child) {
      this.child.kill?.('SIGKILL');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([this.activeClosed, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
      finally { if (timer) clearTimeout(timer); }
    }
    await Promise.all([...this.cleanupTasks]);
    if (this.child) throw new Error('MINECRAFT_PROCESS_DISPOSE_TIMEOUT');
  }

  getSnapshot(): MinecraftLauncherSnapshot { return { ...this.snapshot }; }
}
