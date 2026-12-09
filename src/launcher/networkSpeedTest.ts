export type DownloadSourceProbeResult = {
  id: 'bmclapi' | 'mojang' | 'modrinth' | 'mcim';
  label: string;
  role: 'game' | 'content';
  ok: boolean;
  latencyMs?: number;
  statusCode?: number;
  error?: string;
};

type ProbeTarget = {
  id: DownloadSourceProbeResult['id'];
  label: string;
  role: 'game' | 'content';
  url: string;
  method: 'HEAD' | 'GET';
};

const DEFAULT_PROBE_TARGETS: readonly ProbeTarget[] = [
  {
    id: 'bmclapi',
    label: 'BMCLAPI 镜像',
    role: 'game',
    url: 'https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json',
    method: 'HEAD'
  },
  {
    id: 'mojang',
    label: 'Mojang 官方',
    role: 'game',
    url: 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',
    method: 'HEAD'
  },
  {
    id: 'mcim',
    label: 'MCIM 模组镜像',
    role: 'content',
    url: 'https://mod.mcimirror.top/modrinth/v2/tag/loader',
    method: 'GET'
  },
  {
    id: 'modrinth',
    label: 'Modrinth 官方',
    role: 'content',
    url: 'https://api.modrinth.com/v2/tag/loader',
    method: 'GET'
  }
];

export async function testDownloadSourcesLatency(options?: {
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<DownloadSourceProbeResult[]> {
  const fetcher = options?.fetcher ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 5_000;

  return Promise.all(
    DEFAULT_PROBE_TARGETS.map(async (target): Promise<DownloadSourceProbeResult> => {
      const start = Date.now();
      try {
        const res = await fetcher(target.url, {
          method: target.method,
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'User-Agent': 'CraftDeck/0.1.1' }
        });
        const latencyMs = Math.max(1, Date.now() - start);
        await res.body?.cancel?.().catch(() => undefined);
        if (res.ok || res.status === 405) {
          return {
            id: target.id,
            label: target.label,
            role: target.role,
            ok: true,
            latencyMs,
            statusCode: res.status
          };
        }
        return {
          id: target.id,
          label: target.label,
          role: target.role,
          ok: false,
          latencyMs,
          statusCode: res.status,
          error: `HTTP ${res.status}`
        };
      } catch (error) {
        return {
          id: target.id,
          label: target.label,
          role: target.role,
          ok: false,
          error: error instanceof Error && error.name === 'TimeoutError' ? '连接超时' : '无法连接'
        };
      }
    })
  );
}
