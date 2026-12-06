import React, { useMemo, useState } from 'react';
import { CaretRight, FolderOpen, MagnifyingGlass, Play, SlidersHorizontal, Star, Stop } from '@phosphor-icons/react';
import type { ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type {
  LauncherSettings,
  LauncherVersionInfo,
  MinecraftLauncherSnapshot
} from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi, NavTabId } from '../api/launcherApi.js';
import { Badge, Button, EmptyState, Segment, Tabs } from '../components/UiPrimitives.js';
import { formatErrorMessage } from '../errors.js';
import { formatLastPlayed, formatPlaytime, loaderLabel, sanitizeInstanceId } from '../format.js';
import { InstanceDetailView, type DetailTab } from './InstanceDetailView.js';

type Filter = 'all' | 'modded' | 'vanilla';
type LayoutMode = 'cards' | 'list';

export function InstancesView({
  api,
  settings,
  instances,
  metadata,
  covers = {},
  onCoverChanged,
  javaRuntimes = [],
  detailId,
  detailInitialTab = 'overview',
  onSelectDetailId,
  onActivateInstance,
  onLaunchInstance,
  launchStatus,
  launching = false,
  onContentInstallStarted,
  onPackInstallStarted,
  onOpenLiveLogs,
  onNavigate,
  onRefresh,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  metadata: Record<string, InstanceMetadata>;
  covers?: Record<string, string>;
  onCoverChanged?: () => Promise<void>;
  javaRuntimes?: JavaRuntimeInfo[];
  detailId: string | null;
  detailInitialTab?: DetailTab;
  onSelectDetailId: (id: string | null) => void;
  onActivateInstance: (versionId: string) => Promise<void>;
  onLaunchInstance?: (versionId: string) => void;
  launchStatus?: MinecraftLauncherSnapshot;
  launching?: boolean;
  onContentInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onPackInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onOpenLiveLogs?: () => void;
  onNavigate: (tab: NavTabId) => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [layout, setLayout] = useState<LayoutMode>('cards');
  const [dropActive, setDropActive] = useState(false);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const inst of instances) {
      for (const t of metadata[inst.versionId]?.tags ?? []) {
        if (t.trim()) set.add(t.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [instances, metadata]);

  const counts = useMemo(() => ({
    all: instances.length,
    modded: instances.filter((i) => i.loaderType !== 'vanilla').length,
    vanilla: instances.filter((i) => i.loaderType === 'vanilla').length
  }), [instances]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return instances
      .filter((i) => filter === 'all' || (filter === 'vanilla' ? i.loaderType === 'vanilla' : i.loaderType !== 'vanilla'))
      .filter((i) => !selectedTag || (metadata[i.versionId]?.tags ?? []).includes(selectedTag))
      .filter((i) => {
        if (!q) return true;
        const customName = metadata[i.versionId]?.displayName ?? '';
        const notes = metadata[i.versionId]?.notes ?? '';
        const tagsText = (metadata[i.versionId]?.tags ?? []).join(' ');
        return `${customName} ${notes} ${tagsText} ${i.versionId} ${i.versionName} ${i.minecraftVersion} ${i.loaderType}`.toLowerCase().includes(q);
      })
      .sort((a, b) => {
        const favDiff = Number(Boolean(metadata[b.versionId]?.favorite)) - Number(Boolean(metadata[a.versionId]?.favorite));
        if (favDiff !== 0) return favDiff;
        if (a.versionId === settings.selectedVersionId) return -1;
        if (b.versionId === settings.selectedVersionId) return 1;
        return (metadata[b.versionId]?.lastPlayedAt ?? '').localeCompare(metadata[a.versionId]?.lastPlayedAt ?? '');
      });
  }, [instances, filter, selectedTag, query, metadata, settings.selectedVersionId]);

  const activeDetail = detailId ? instances.find((i) => i.versionId === detailId) : undefined;
  if (activeDetail) {
    return (
      <InstanceDetailView
        api={api}
        settings={settings}
        instance={activeDetail}
        allInstances={instances}
        allMetadata={metadata}
        metadata={metadata[activeDetail.versionId]}
        coverDataUrl={covers[activeDetail.versionId]}
        onCoverChanged={onCoverChanged}
        javaRuntimes={javaRuntimes}
        isCurrent={activeDetail.versionId === settings.selectedVersionId}
        initialTab={detailInitialTab}
        onActivate={() => onActivateInstance(activeDetail.versionId)}
        onLaunch={onLaunchInstance ? () => onLaunchInstance(activeDetail.versionId) : undefined}
        onOpenLiveLogs={onOpenLiveLogs}
        onContentInstallStarted={onContentInstallStarted}
        onBack={() => onSelectDetailId(null)}
        onRefresh={onRefresh}
        onNotify={onNotify}
      />
    );
  }

  async function importPackFromPath(archivePath: string) {
    if (!settings.minecraftRoot) {
      onNotify('请先在设置中选择游戏目录');
      return;
    }
    try {
      const inspected = await api.content.inspectPack({ archivePath });
      const task = await api.content.importPack({
        archivePath,
        minecraftRoot: settings.minecraftRoot,
        instanceId: sanitizeInstanceId(inspected.name, `modpack-${Date.now().toString(36).slice(-4)}`)
      });
      onPackInstallStarted?.(task);
      onNotify(`已开始导入 ${inspected.name}（${inspected.files} 个文件），进度显示在顶部`);
      await onRefresh();
    } catch (error) {
      onNotify(formatErrorMessage(error, '导入整合包失败'));
    }
  }

  async function importPack() {
    if (!settings.minecraftRoot) {
      onNotify('请先在设置中选择游戏目录');
      return;
    }
    const archivePath = await api.dialogs.selectFile([{ name: '整合包 (.mrpack / .zip)', extensions: ['mrpack', 'zip'] }]);
    if (!archivePath) return;
    await importPackFromPath(archivePath);
  }

  async function handlePackDrop(e: React.DragEvent) {
    e.preventDefault();
    setDropActive(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    const candidate = files.find((f) => /\.(mrpack|zip)$/i.test(f.name));
    if (!candidate) {
      if (files.length > 0) onNotify('仅支持拖入 .mrpack 或 .zip 整合包文件');
      return;
    }
    const filePath = api.getPathForFile?.(candidate) || (candidate as File & { path?: string }).path || '';
    if (!filePath) {
      onNotify('无法获取本地文件路径，请点击右上角“导入整合包”选择文件');
      return;
    }
    await importPackFromPath(filePath);
  }

  async function toggleFavorite(versionId: string) {
    const next = !metadata[versionId]?.favorite;
    try {
      await api.instances.updateMetadata({ versionId, patch: { favorite: next } });
      await onRefresh();
      onNotify(next ? '已设为星标置顶' : '已取消星标');
    } catch (error) {
      onNotify(formatErrorMessage(error, '更新星标失败'));
    }
  }

  async function openDir(versionId: string) {
    try {
      const err = await api.launcher.openInstanceGameDirectory({ minecraftRoot: settings.minecraftRoot, versionId });
      if (err) onNotify(err);
    } catch (error) {
      onNotify(formatErrorMessage(error, '无法打开游戏目录'));
    }
  }

  const runningId = launchStatus?.status === 'running' ? launchStatus.versionId : undefined;

  return (
    <div
      className={`cd-view ${dropActive ? 'is-drop-active' : ''}`}
      data-testid="view-instances"
      onDragOver={(e) => {
        e.preventDefault();
        if (!dropActive) setDropActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDropActive(false);
      }}
      onDrop={(e) => void handlePackDrop(e)}
    >
      <div className="cd-title-row">
        <div>
          <h1 className="cd-title">实例</h1>
          <p className="cd-subline">每个实例相互独立，可直接在卡片上启动、置顶或拖入 .mrpack / .zip 整合包导入。</p>
        </div>
        <div className="cd-actions">
          <Button onClick={() => void importPack()}>导入整合包</Button>
          <Button variant="primary" onClick={() => onNavigate('download')}>新建实例</Button>
        </div>
      </div>

      {instances.length === 0 ? (
        <EmptyState
          title="还没有实例"
          description="在下载页选择 Minecraft 版本安装，或导入一个 .mrpack 整合包。"
          action={<Button variant="primary" onClick={() => onNavigate('download')}>前往下载</Button>}
        />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <Tabs
            label="按加载器筛选"
            value={filter}
            onChange={setFilter}
            items={[
              { id: 'all', label: '全部', count: counts.all },
              { id: 'modded', label: '模组实例', count: counts.modded },
              { id: 'vanilla', label: '原版', count: counts.vanilla }
            ]}
          />
          <div className="cd-filter-row">
            <label className="cd-search" style={{ width: 280 }}>
              <MagnifyingGlass size={14} />
              <input
                className="cd-input"
                aria-label="搜索实例"
                placeholder="搜索名称、版本或加载器"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span className="muted num" style={{ fontSize: 13 }}>{rows.length} 个实例</span>
              <Segment
                label="视图"
                value={layout}
                onChange={setLayout}
                items={[
                  { id: 'cards', label: '卡片' },
                  { id: 'list', label: '列表' }
                ]}
              />
            </div>
          </div>

          {allTags.length > 0 && (
            <div className="cd-chip-row" role="group" aria-label="按标签筛选实例">
              <button
                type="button"
                className={`cd-chip ${selectedTag === '' ? 'is-active' : ''}`}
                aria-pressed={selectedTag === ''}
                onClick={() => setSelectedTag('')}
              >
                全部标签
              </button>
              {allTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={`cd-chip ${selectedTag === tag ? 'is-active' : ''}`}
                  aria-pressed={selectedTag === tag}
                  onClick={() => setSelectedTag(selectedTag === tag ? '' : tag)}
                >
                  {tag}
                </button>
              ))}
            </div>
          )}

          {rows.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>没有符合“{query}”的实例。</p>
          ) : layout === 'cards' ? (
            <div className="cd-inst-grid">
              {rows.map((item) => {
                const current = item.versionId === settings.selectedVersionId;
                const isRunningThis = runningId === item.versionId;
                const meta = metadata[item.versionId];
                const isFav = Boolean(meta?.favorite);
                const displayName = meta?.displayName?.trim() || item.versionName || item.versionId;
                const lastPlayed = formatLastPlayed(meta?.lastPlayedAt);
                const playtime = formatPlaytime(meta?.totalPlaytimeSeconds);
                return (
                  <article
                    key={item.versionId}
                    className={`cd-inst-card ${current ? 'is-current' : ''}`}
                  >
                    <div
                      className="cd-inst-card-head"
                      role="button"
                      tabIndex={0}
                      onClick={() => onSelectDetailId(item.versionId)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectDetailId(item.versionId); } }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
                        {covers[item.versionId] ? (
                          <img src={covers[item.versionId]} alt={displayName} className="cd-project-icon" />
                        ) : (
                          <div className="cd-project-icon cd-project-icon--fallback" aria-hidden="true">
                            {displayName.slice(0, 1).toUpperCase()}
                          </div>
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span className="cd-cell-title truncate" style={{ fontSize: 15 }}>{displayName}</span>
                            {current && <Badge tone="accent">当前</Badge>}
                            {(meta?.tags ?? []).slice(0, 2).map((t) => (
                              <Badge key={t}>{t}</Badge>
                            ))}
                          </div>
                          <div className="cd-cell-sub num" style={{ marginTop: 2 }}>
                            {loaderLabel(item.loaderType)} · Minecraft {item.minecraftVersion} · {playtime ? `已玩 ${playtime}` : `上次 ${lastPlayed}`}
                          </div>
                          {meta?.notes?.trim() && (
                            <div className="cd-cell-sub truncate" style={{ marginTop: 2 }} title={meta.notes}>
                              {meta.notes}
                            </div>
                          )}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 'none' }}>
                        {item.missing.length > 0 && (
                          <Badge tone="negative">缺 {item.missing.length} 个</Badge>
                        )}
                        <button
                          type="button"
                          className={`cd-star-btn ${isFav ? 'is-active' : ''}`}
                          title={isFav ? '取消星标置顶' : '设为星标置顶'}
                          aria-label={isFav ? `取消星标 ${displayName}` : `星标置顶 ${displayName}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void toggleFavorite(item.versionId);
                          }}
                        >
                          <Star size={15} weight={isFav ? 'fill' : 'regular'} />
                        </button>
                      </div>
                    </div>

                    <div className="cd-inst-card-foot">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {onLaunchInstance && (
                          <Button
                            size="sm"
                            variant={current && !isRunningThis ? 'accent' : 'secondary'}
                            disabled={launching || (!isRunningThis && item.missing.length > 0)}
                            onClick={() => onLaunchInstance(item.versionId)}
                          >
                            {isRunningThis ? <Stop size={13} weight="fill" /> : <Play size={13} weight="fill" />}
                            <span>{isRunningThis ? '结束' : launching ? '启动中…' : '启动'}</span>
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => onSelectDetailId(item.versionId)}>
                          <SlidersHorizontal size={13} />
                          <span>管理</span>
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => void openDir(item.versionId)}>
                          <FolderOpen size={13} />
                          <span>目录</span>
                        </Button>
                      </div>
                      {!current && (
                        <button
                          type="button"
                          className="cd-text-action"
                          style={{ fontSize: 12, color: 'var(--muted)' }}
                          onClick={() => void onActivateInstance(item.versionId)}
                        >
                          设为当前
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <table className="cd-table">
              <colgroup>
                <col style={{ width: '42%' }} />
                <col style={{ width: '15%' }} />
                <col style={{ width: '18%' }} />
                <col style={{ width: '19%' }} />
                <col style={{ width: 32 }} />
              </colgroup>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>加载器</th>
                  <th>状态</th>
                  <th className="num">上次游玩</th>
                  <th aria-label="打开" />
                </tr>
              </thead>
              <tbody>
                {rows.map((item) => {
                  const current = item.versionId === settings.selectedVersionId;
                  const meta = metadata[item.versionId];
                  const isFav = Boolean(meta?.favorite);
                  const playtime = formatPlaytime(meta?.totalPlaytimeSeconds);
                  return (
                    <tr
                      key={item.versionId}
                      className="is-clickable"
                      tabIndex={0}
                      onClick={() => onSelectDetailId(item.versionId)}
                      onKeyDown={(e) => { if (e.key === 'Enter') onSelectDetailId(item.versionId); }}
                    >
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          {covers[item.versionId] && (
                            <img src={covers[item.versionId]} alt="" className="cd-cover-avatar cd-cover-avatar--sm" />
                          )}
                          {isFav && <Star size={13} weight="fill" style={{ flex: 'none', color: 'var(--accent)' }} aria-label="已星标" />}
                          <span className="cd-cell-title truncate">{meta?.displayName?.trim() || item.versionName || item.versionId}</span>
                          {current && <Badge tone="accent">当前</Badge>}
                        </div>
                        <div className="cd-cell-sub num truncate">
                          Minecraft {item.minecraftVersion}{playtime ? ` · 已玩 ${playtime}` : ''}{meta?.notes?.trim() ? ` · ${meta.notes}` : ''}
                        </div>
                      </td>
                      <td>{loaderLabel(item.loaderType)}</td>
                      <td>
                        {item.missing.length > 0
                          ? <Badge tone="negative">缺少 {item.missing.length} 个文件</Badge>
                          : <span className="muted">可以启动</span>}
                      </td>
                      <td className="num muted">{formatLastPlayed(metadata[item.versionId]?.lastPlayedAt)}</td>
                      <td style={{ textAlign: 'right' }}><CaretRight size={14} className="faint" /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
