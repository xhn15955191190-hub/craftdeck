import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type LiveProcessMetrics = {
  pid: number;
  alive: boolean;
  memoryMb?: number;
  uptimeSeconds?: number;
};

/**
 * Parses Windows `tasklist /FI "PID eq <pid>" /FO CSV /NH` output like:
 * `"javaw.exe","12345","Console","1","2,458,120 K"` -> 2401 MB
 */
export function parseWindowsTasklistMemoryMb(csvLine: string): number | undefined {
  const line = csvLine.trim();
  if (!line || !line.startsWith('"')) return undefined;
  const cols = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1)) ?? [];
  const memCol = cols[4];
  if (!memCol) return undefined;
  const digits = memCol.replace(/[^0-9]/g, '');
  if (!digits) return undefined;
  const kb = Number(digits);
  if (!Number.isFinite(kb) || kb <= 0) return undefined;
  return Math.max(1, Math.round(kb / 1024));
}

export async function getProcessMetrics(
  pid: number | undefined,
  startedAt?: string
): Promise<LiveProcessMetrics | null> {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;

  const uptimeSeconds = startedAt
    ? Math.max(0, Math.round((Date.now() - Date.parse(startedAt)) / 1000))
    : undefined;

  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'tasklist.exe',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { timeout: 2_500, windowsHide: true }
      );
      const memoryMb = parseWindowsTasklistMemoryMb(stdout);
      return {
        pid,
        alive: memoryMb !== undefined,
        ...(memoryMb !== undefined ? { memoryMb } : {}),
        ...(uptimeSeconds !== undefined && Number.isFinite(uptimeSeconds) ? { uptimeSeconds } : {})
      };
    }

    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], { timeout: 2_000 });
    const kb = Number(stdout.trim());
    const alive = Number.isFinite(kb) && kb > 0;
    return {
      pid,
      alive,
      ...(alive ? { memoryMb: Math.max(1, Math.round(kb / 1024)) } : {}),
      ...(uptimeSeconds !== undefined && Number.isFinite(uptimeSeconds) ? { uptimeSeconds } : {})
    };
  } catch {
    return {
      pid,
      alive: false,
      ...(uptimeSeconds !== undefined && Number.isFinite(uptimeSeconds) ? { uptimeSeconds } : {})
    };
  }
}
