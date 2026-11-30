import type { SourceEvent } from './installationSources.js';

/** Short Chinese install-progress notices for source switches (shown via snapshot.message). */
export const SOURCE_EVENT_NOTICES = {
  fallbackToBmclapi: '官方源连不上，已改用 BMCLAPI 镜像，仍在下载',
  fallbackToOfficial: '已自动切换官方源，仍在下载',
  circuitOpen: '镜像连续失败，已自动切换官方源，仍在下载',
  probeOfficial: '测速后选用官方源下载',
  probeBmclapi: '测速后选用 BMCLAPI 镜像下载',
  officialOnly: '部分文件只能从官方源下载',
  temurinDownload: '正在从 Eclipse Temurin 下载 Java 运行环境…',
  temurinVerify: '正在校验 Java 压缩包…',
  temurinExtract: '正在解压 Java 运行环境…',
  temurinFallback: 'Temurin 下载失败，已改用官方分片运行库，仍在下载'
} as const;

/** Map a SourceEvent to a user-visible notice, or undefined for noisy events (attempt/verified). */
export function sourceEventNotice(event: SourceEvent): string | undefined {
  switch (event.event) {
    case 'fallback':
      return event.source === 'official'
        ? SOURCE_EVENT_NOTICES.fallbackToBmclapi
        : SOURCE_EVENT_NOTICES.fallbackToOfficial;
    case 'circuit-open':
      return SOURCE_EVENT_NOTICES.circuitOpen;
    case 'probe':
      return event.reason === 'auto-bmclapi'
        ? SOURCE_EVENT_NOTICES.probeBmclapi
        : SOURCE_EVENT_NOTICES.probeOfficial;
    case 'official-only':
      return SOURCE_EVENT_NOTICES.officialOnly;
    case 'status':
      if (event.reason === 'temurin-download') return SOURCE_EVENT_NOTICES.temurinDownload;
      if (event.reason === 'temurin-verify') return SOURCE_EVENT_NOTICES.temurinVerify;
      if (event.reason === 'temurin-extract') return SOURCE_EVENT_NOTICES.temurinExtract;
      if (event.reason === 'temurin-fallback') return SOURCE_EVENT_NOTICES.temurinFallback;
      return undefined;
    default:
      return undefined;
  }
}

/** Dedupe key so one notice per reason/run, not one per file. */
export function sourceEventNoticeKey(event: SourceEvent): string | undefined {
  if (!sourceEventNotice(event)) return undefined;
  if (event.event === 'probe') return `probe:${event.reason ?? event.source}`;
  if (event.event === 'fallback') return `fallback:${event.source}`;
  if (event.event === 'status') return `status:${event.reason ?? 'status'}`;
  return event.event;
}
