import React from 'react';
import type { GameInstallationSnapshot } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type { ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { DownloadQueueSnapshot } from '../../../../../src/launcher/downloadSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';

const STEP_LABELS: Record<string, string> = {
  java: '准备 Java',
  minecraft: '下载游戏本体',
  loader: '安装加载器',
  dependencies: '下载依赖库',
  natives: '解压本地库',
  commit: '写入实例'
};

/** The one running task, shown inline in the top bar. Renders nothing when idle. */
export function DownloadCapsule({
  api,
  gameInstall,
  contentInstall,
  repairInstall
}: {
  api: CraftDeckApi;
  gameInstall: GameInstallationSnapshot | null;
  contentInstall: ContentTaskSnapshot | null;
  repairInstall: DownloadQueueSnapshot | null;
}) {
  const activeGame = gameInstall && ['queued', 'running', 'canceling'].includes(gameInstall.status) ? gameInstall : null;
  const activeRepair = repairInstall && ['pending', 'downloading', 'verifying', 'paused'].includes(repairInstall.status) ? repairInstall : null;
  const activeContent = contentInstall && ['running', 'canceling'].includes(contentInstall.status) ? contentInstall : null;

  if (!activeGame && !activeRepair && !activeContent) return null;

  let label = '下载中';
  let percent = 0;
  let onCancel: (() => void) | undefined;

  if (activeGame) {
    label = `${activeGame.request.instanceId} · ${STEP_LABELS[activeGame.currentStep ?? ''] ?? '排队中'}`;
    const total = activeGame.progress.totalBytes;
    percent = total > 0 ? Math.min(100, Math.round((activeGame.progress.bytes / total) * 100)) : 0;
    onCancel = () => void api.games.cancel({ runId: activeGame.runId });
  } else if (activeRepair) {
    label = '补全游戏文件';
    percent = activeRepair.totalBytes > 0
      ? Math.min(100, Math.round((activeRepair.downloadedBytes / activeRepair.totalBytes) * 100))
      : 0;
    const runId = activeRepair.run?.runId;
    onCancel = runId ? () => void api.repair.cancelNow({ runId }) : undefined;
  } else if (activeContent) {
    label = `下载资源 ${activeContent.completed}/${activeContent.total}`;
    percent = activeContent.total > 0 ? Math.round((activeContent.completed / activeContent.total) * 100) : 0;
    const runId = activeContent.runId;
    onCancel = runId ? () => void api.content.cancel({ runId }) : undefined;
  }

  return (
    <div className="cd-task" role="status" data-testid="download-capsule">
      <span className="truncate" style={{ maxWidth: 200 }}>{label}</span>
      <span className="cd-task-track" aria-hidden="true">
        <span className="cd-task-fill" style={{ display: 'block', width: `${percent}%` }} />
      </span>
      <span className="num muted">{percent}%</span>
      {onCancel ? (
        <button type="button" className="cd-btn cd-btn--ghost cd-btn--sm" onClick={onCancel}>取消</button>
      ) : <span />}
    </div>
  );
}
