/**
 * Spawn unmodified Terracotta with --hmcl <portFile> (HMCL-compatible bootstrap).
 * Reads JSON port file written by the child; does not modify Terracotta sources.
 *
 * Windows v0.4.2: `--hmcl` launches a detached `--hmcl2` worker (CREATE_NO_WINDOW)
 * and exits 0 once the port file exists. The port JSON is only `{"port":N}` — no pid.
 * Stopping must shut down the worker via HTTP `/panic?peaceful=true` (and/or kill the
 * listener on apiPort); killing the already-exited bootstrap alone leaves an orphan.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MultiplayerError } from '../errors.js';

export type TerracottaSpawnResult = {
  process: ChildProcess;
  apiPort: number;
  apiBaseUrl: string;
  portFile: string;
  /** True when the bootstrap process already exited with code 0 after writing the port file. */
  bootstrapExitedCleanly: boolean;
};

export type TerracottaProcessOptions = {
  executablePath: string;
  /** Working directory for the child (cache dir). */
  cwd?: string;
  /** How long to wait for the port JSON file. */
  readyTimeoutMs?: number;
  /** Injected for tests. */
  spawnFn?: typeof spawn;
  readFileFn?: (path: string, encoding: 'utf8') => Promise<string>;
  writeFileFn?: (path: string, data: string, encoding: 'utf8') => Promise<void>;
  unlinkFn?: (path: string) => Promise<void>;
  mkdtempFn?: (prefix: string) => Promise<string>;
};

export type StopTerracottaOptions = {
  portFile?: string;
  apiBaseUrl?: string;
  apiPort?: number;
  bootstrapExitedCleanly?: boolean;
  unlinkFn?: (path: string) => Promise<void>;
  /** Override HTTP shutdown (tests). */
  shutdownWorkerFn?: (apiBaseUrl: string) => Promise<void>;
  /** Override kill-by-port fallback (tests). */
  killPortListenerFn?: (apiPort: number) => Promise<void>;
  fetchImpl?: (
    url: string,
    init?: { method?: string; signal?: AbortSignal }
  ) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
};

type PortFileJson = {
  port?: number;
  apiPort?: number;
};

export async function startTerracottaHmclProcess(
  options: TerracottaProcessOptions
): Promise<TerracottaSpawnResult> {
  const spawnFn = options.spawnFn ?? spawn;
  const readFileFn =
    options.readFileFn ?? ((p: string, encoding: 'utf8') => fs.readFile(p, encoding));
  const writeFileFn =
    options.writeFileFn ??
    (async (p: string, data: string, encoding: 'utf8') => {
      await fs.writeFile(p, data, encoding);
    });
  const unlinkFn = options.unlinkFn ?? ((p: string) => fs.unlink(p));
  const mkdtempFn = options.mkdtempFn ?? ((prefix: string) => fs.mkdtemp(prefix));
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000;

  const dir = await mkdtempFn(path.join(os.tmpdir(), 'terracotta-hmcl-'));
  const portFile = path.join(dir, 'terracotta-port.json');
  // Ensure path exists as empty placeholder; Terracotta overwrites with JSON.
  await writeFileFn(portFile, '', 'utf8');

  let spawnError: Error | null = null;
  const child = spawnFn(options.executablePath, ['--hmcl', portFile], {
    cwd: options.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  }) as unknown as ChildProcess;

  child.stdout?.resume();
  child.stderr?.resume();

  child.once('error', (error) => {
    spawnError = error instanceof Error ? error : new Error(String(error));
  });

  try {
    const apiPort = await waitForPortFile(portFile, readFileFn, readyTimeoutMs, () => {
      if (spawnError) {
        throw new MultiplayerError('KERNEL_SPAWN_FAILED', spawnError.message);
      }
      if (child.exitCode == null) return;
      // Upstream Windows handoff: bootstrap exits 0 after writing the port file.
      if (child.exitCode === 0) return;
      throw new MultiplayerError('KERNEL_SPAWN_FAILED', `TERRACOTTA_EXIT_${child.exitCode}`);
    });

    return {
      process: child,
      apiPort,
      apiBaseUrl: `http://127.0.0.1:${apiPort}`,
      portFile,
      bootstrapExitedCleanly: child.exitCode === 0
    };
  } catch (error) {
    await stopTerracottaProcess(child, {
      portFile,
      unlinkFn
    });
    throw error;
  }
}

/**
 * Stop bootstrap child (if still running) and the handed-off --hmcl2 worker.
 * Prefer upstream GET /panic?peaceful=true; fall back to killing the API port listener.
 */
export async function stopTerracottaProcess(
  child: ChildProcess | null | undefined,
  portFileOrOptions?: string | StopTerracottaOptions,
  unlinkFnLegacy: (path: string) => Promise<void> = (p) => fs.unlink(p)
): Promise<void> {
  const options: StopTerracottaOptions =
    typeof portFileOrOptions === 'string' || portFileOrOptions == null
      ? { portFile: portFileOrOptions, unlinkFn: unlinkFnLegacy }
      : { unlinkFn: unlinkFnLegacy, ...portFileOrOptions };

  const unlinkFn = options.unlinkFn ?? ((p: string) => fs.unlink(p));

  // 1) Peaceful HTTP shutdown reaches the detached worker even when bootstrap already exited.
  let peacefulOk = false;
  if (options.apiBaseUrl) {
    const shutdown =
      options.shutdownWorkerFn ??
      ((base: string) => shutdownTerracottaWorkerHttp(base, options.fetchImpl));
    try {
      await shutdown(options.apiBaseUrl);
      peacefulOk = true;
    } catch {
      /* worker may already be gone; fall back to owned localhost listener kill */
    }
  }

  // 2) Kill bootstrap tree if it is still alive (non-handoff platforms / early cancel).
  if (child && child.exitCode == null) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    if (process.platform === 'win32' && child.pid) {
      await runTaskkillBounded(child.pid);
    }
  }

  // 3) If peaceful shutdown failed: kill localhost Terracotta listener (never other NICs).
  // Do not require bootstrapExitedCleanly — an early false (port file before bootstrap exit)
  // would otherwise skip killPort and leave a detached --hmcl2 worker listening.
  if (options.apiPort != null && !peacefulOk) {
    const killPort = options.killPortListenerFn ?? killListenerOnPort;
    try {
      await killPort(options.apiPort);
    } catch {
      /* ignore */
    }
  }

  if (options.portFile) {
    try {
      await unlinkFn(options.portFile);
    } catch {
      /* ignore */
    }
    const dir = path.dirname(options.portFile);
    if (path.basename(dir).startsWith('terracotta-hmcl-')) {
      await fs.rmdir(dir).catch(() => undefined);
    }
  }
}

export async function shutdownTerracottaWorkerHttp(
  apiBaseUrl: string,
  fetchImpl?: StopTerracottaOptions['fetchImpl']
): Promise<void> {
  const base = apiBaseUrl.replace(/\/$/, '');
  const doFetch =
    fetchImpl ??
    (async (url: string, init?: { method?: string; signal?: AbortSignal }) => {
      const res = await fetch(url, { method: init?.method ?? 'GET', signal: init?.signal });
      return { ok: res.ok, status: res.status, text: () => res.text() };
    });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2_000);
  try {
    const res = await doFetch(`${base}/panic?peaceful=true`, { method: 'GET', signal: ctrl.signal });
    if (!res.ok) {
      throw new Error(`TERRACOTTA_PANIC_HTTP_${res.status}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Best-effort: terminate a Terracotta worker still listening on 127.0.0.1/::1 only.
 * Never matches other NIC addresses (e.g. 192.168.x.x:port). Requires process name
 * to look like Terracotta before taskkill/SIGTERM.
 */
export async function killListenerOnPort(apiPort: number): Promise<void> {
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) return;
  if (process.platform === 'win32') {
    await killListenerOnPortWindows(apiPort);
    return;
  }
  await killListenerOnPortUnix(apiPort);
}

/** Exported for unit tests: parse netstat -ano lines for localhost listeners only. */
export function parseLocalhostListeningPids(netstatStdout: string, apiPort: number): number[] {
  const pids = new Set<number>();
  for (const line of netstatStdout.split(/\r?\n/)) {
    if (!/LISTENING/i.test(line)) continue;
    // Only loopback — never 192.168./10./NIC binds.
    const m = line.match(
      new RegExp(
        String.raw`(?:TCP\s+)(?:127\.0\.0\.1|\[::1\]):${apiPort}\s+\S+\s+LISTENING\s+(\d+)`,
        'i'
      )
    );
    if (!m) continue;
    const pid = Number(m[1]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

async function killListenerOnPortWindows(apiPort: number): Promise<void> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  let stdout = '';
  try {
    const result = await execFileAsync('netstat', ['-ano', '-p', 'tcp'], {
      windowsHide: true,
      encoding: 'utf8'
    });
    stdout = result.stdout;
  } catch {
    return;
  }
  for (const pid of parseLocalhostListeningPids(stdout, apiPort)) {
    if (!(await isLikelyTerracottaPidWindows(pid, execFileAsync))) continue;
    await runTaskkillBounded(pid);
  }
}

async function runTaskkillBounded(pid: number, timeoutMs = 2_000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.once('error', finish);
      killer.once('exit', finish);
    } catch {
      finish();
    }
  });
}

async function isLikelyTerracottaPidWindows(
  pid: number,
  execFileAsync: (file: string, args: string[], opts: object) => Promise<{ stdout: string }>
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { windowsHide: true, encoding: 'utf8' }
    );
    return /terracotta/i.test(stdout);
  } catch {
    return false;
  }
}

async function killListenerOnPortUnix(apiPort: number): Promise<void> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  try {
    // -iTCP@127.0.0.1:PORT limits to loopback; -F pc yields pid + command name records.
    const { stdout } = await execFileAsync(
      'lsof',
      ['-nP', `-iTCP@127.0.0.1:${apiPort}`, '-sTCP:LISTEN', '-Fpc'],
      { encoding: 'utf8' }
    );
    let pid: number | null = null;
    let cmd = '';
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith('p')) {
        if (pid != null && /terracotta/i.test(cmd)) {
          try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
        }
        pid = Number(line.slice(1));
        cmd = '';
      } else if (line.startsWith('c')) {
        cmd = line.slice(1);
      }
    }
    if (pid != null && /terracotta/i.test(cmd)) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    }
  } catch {
    /* lsof missing or nothing listening */
  }
}

async function waitForPortFile(
  portFile: string,
  readFileFn: (path: string, encoding: 'utf8') => Promise<string>,
  timeoutMs: number,
  onTick: () => void
): Promise<number> {
  const started = Date.now();
  let lastErr: unknown;
  while (Date.now() - started < timeoutMs) {
    onTick();
    try {
      const text = await readFileFn(portFile, 'utf8');
      if (text && text.trim()) {
        const json = JSON.parse(text) as PortFileJson;
        const port = Number(json.port ?? json.apiPort);
        if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
      }
    } catch (error) {
      lastErr = error;
    }
    await sleep(100);
  }
  throw new MultiplayerError(
    'KERNEL_API_TIMEOUT',
    `等待联机内核端口文件超时${lastErr instanceof Error ? `：${lastErr.message}` : ''}`
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
