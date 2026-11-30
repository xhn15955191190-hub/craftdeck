import React, { useEffect, useRef, useState } from 'react';
import type { GameInstallationSnapshot } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type { ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { DownloadQueueSnapshot } from '../../../../../src/launcher/downloadSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { formatBytes } from '../format.js';

const STEP_LABELS: Record<string, string> = {
  java: '准备 Java',
  minecraft: '下载游戏本体',
  loader: '安装加载器',
  dependencies: '下载依赖库',
  natives: '解压本地库',
  commit: '写入实例'
};

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bytesPerSec >= 1024) return `${Math.round(bytesPerSec / 1024)} KB/s`;
  return `${Math.round(bytesPerSec)} B/s`;
}

/** The one running (or failed/retryable) task, shown inline in the top bar. Renders nothing when idle. */
export function DownloadCapsule({
  api,
  gameInstall,
  contentInstall,
  packInstall,
  repairInstall,
  onRetryGame,
  onRetryContent,
  onRetryPack,
  onRetryRepair,
  onDismissFailed
}: {
  api: CraftDeckApi;
  gameInstall: GameInstallationSnapshot | null;
  contentInstall: ContentTaskSnapshot | null;
  packInstall?: ContentTaskSnapshot | null;
  repairInstall: DownloadQueueSnapshot | null;
  onRetryGame?: (runId: string) => void;
  onRetryContent?: (runId: string) => void;
  onRetryPack?: (runId: string) => void;
  onRetryRepair?: (runId: string) => void;
  onDismissFailed?: () => void;
}) {
  const activeGame = gameInstall && ['queued', 'running', 'canceling'].includes(gameInstall.status) ? gameInstall : null;
  const activeRepair = repairInstall && ['pending', 'downloading', 'verifying', 'paused'].includes(repairInstall.status) ? repairInstall : null;
  const activePack = packInstall && ['running', 'canceling'].includes(packInstall.status) ? packInstall : null;
  const activeContent = contentInstall && ['running', 'canceling'].includes(contentInstall.status) ? contentInstall : null;

  const taskKey = activeGame
    ? `game:${activeGame.runId}`
    : activeRepair
      ? `repair:${activeRepair.run?.runId ?? 'r'}`
      : activePack
        ? `pack:${activePack.runId ?? 'p'}`
        : activeContent
          ? `content:${activeContent.runId ?? 'c'}`
          : '';
  const currentBytes = activeGame
    ? activeGame.progress.bytes
    : activeRepair
      ? activeRepair.downloadedBytes
      : activePack
        ? activePack.downloadedBytes
        : activeContent
          ? activeContent.downloadedBytes
          : 0;
  const totalBytes = activeGame
    ? activeGame.progress.totalBytes
    : activeRepair
      ? activeRepair.totalBytes
      : 0;

  const sampleRef = useRef<{ key: string; bytes: number; at: number } | null>(null);
  const [speedBps, setSpeedBps] = useState(0);

  useEffect(() => {
    if (!taskKey) {
      sampleRef.current = null;
      setSpeedBps(0);
      return;
    }
    const now = Date.now();
    const prev = sampleRef.current;
    if (!prev || prev.key !== taskKey || currentBytes < prev.bytes) {
      sampleRef.current = { key: taskKey, bytes: currentBytes, at: now };
      setSpeedBps(0);
      return;
    }
    const dt = (now - prev.at) / 1000;
    if (dt >= 0.4) {
      const delta = currentBytes - prev.bytes;
      setSpeedBps(delta > 0 ? delta / dt : 0);
      sampleRef.current = { key: taskKey, bytes: currentBytes, at: now };
    }
  }, [taskKey, currentBytes]);

  if (!activeGame && !activeRepair && !activePack && !activeContent) {
    const failedGame = gameInstall?.status === 'failed' ? gameInstall : null;
    const failedPack = packInstall?.status === 'failed' ? packInstall : null;
    const failedContent = contentInstall?.status === 'failed' ? contentInstall : null;
    const failedRepair = repairInstall?.status === 'failed' ? repairInstall : null;
    if (!failedGame && !failedPack && !failedContent && !failedRepair) return null;

    let failLabel = '下载失败';
    let onRetry: (() => void) | undefined;
    if (failedGame) {
      failLabel = `${failedGame.request.instanceId} 安装失败`;
      onRetry = onRetryGame ? () => onRetryGame(failedGame.runId) : undefined;
    } else if (failedPack) {
      failLabel = '整合包导入失败';
      onRetry = failedPack.runId && onRetryPack ? () => onRetryPack(failedPack.runId!) : undefined;
    } else if (failedContent) {
      failLabel = '资源下载失败';
      onRetry = failedContent.runId && onRetryContent ? () => onRetryContent(failedContent.runId!) : undefined;
    } else if (failedRepair) {
      failLabel = '文件补全失败';
      onRetry = failedRepair.run?.runId && onRetryRepair ? () => onRetryRepair(failedRepair.run!.runId) : undefined;
    }

    return (
      <div className="cd-task" style={{ gridTemplateColumns: 'auto auto auto' }} role="status" data-testid="download-capsule">
        <span className="truncate" style={{ maxWidth: 220, color: 'var(--negative)' }}>{failLabel}</span>
        {onRetry ? (
          <button type="button" className="cd-btn cd-btn--ghost cd-btn--sm" onClick={onRetry}>重试</button>
        ) : <span />}
        {onDismissFailed ? (
          <button type="button" className="cd-btn cd-btn--ghost cd-btn--sm" onClick={onDismissFailed}>关闭</button>
        ) : <span />}
      </div>
    );
  }

  let label = '下载中';
  let percent = 0;
  let onCancel: (() => void) | undefined;

  if (activeGame) {
    label = `${activeGame.request.instanceId} · ${STEP_LABELS[activeGame.currentStep ?? ''] ?? '排队中'}`;
    percent = totalBytes > 0 ? Math.min(100, Math.round((currentBytes / totalBytes) * 100)) : 0;
    onCancel = () => void api.games.cancel({ runId: activeGame.runId });
  } else if (activeRepair) {
    label = activeRepair.status === 'paused' ? '补全已暂停' : '补全游戏文件';
    percent = totalBytes > 0 ? Math.min(100, Math.round((currentBytes / totalBytes) * 100)) : 0;
    const runId = activeRepair.run?.runId;
    onCancel = runId ? () => void api.repair.cancelNow({ runId }) : undefined;
  } else if (activePack) {
    label = activePack.total > 0 ? `导入整合包 ${activePack.completed}/${activePack.total}` : '导入整合包';
    percent = activePack.total > 0 ? Math.round((activePack.completed / activePack.total) * 100) : 0;
    const runId = activePack.runId;
    onCancel = runId ? () => void api.content.cancelPack({ runId }) : undefined;
  } else if (activeContent) {
    label = `下载资源 ${activeContent.completed}/${activeContent.total}`;
    percent = activeContent.total > 0 ? Math.round((activeContent.completed / activeContent.total) * 100) : 0;
    const runId = activeContent.runId;
    onCancel = runId ? () => void api.content.cancel({ runId }) : undefined;
  }

  const speedText = formatSpeed(speedBps);
  const sizeText = totalBytes > 0
    ? `${formatBytes(currentBytes)} / ${formatBytes(totalBytes)}`
    : currentBytes > 0
      ? formatBytes(currentBytes)
      : '';
  const detailText = [speedText, sizeText, `${percent}%`].filter(Boolean).join(' · ');

  return (
    <div className="cd-task" role="status" data-testid="download-capsule">
      <span className="truncate" style={{ maxWidth: 180 }}>{label}</span>
      <span className="cd-task-track" aria-hidden="true">
        <span className="cd-task-fill" style={{ display: 'block', width: `${percent}%` }} />
      </span>
      <span className="num muted" style={{ whiteSpace: 'nowrap' }}>{detailText}</span>
      {onCancel ? (
        <button type="button" className="cd-btn cd-btn--ghost cd-btn--sm" onClick={onCancel}>取消</button>
      ) : <span />}
    </div>
  );
}
