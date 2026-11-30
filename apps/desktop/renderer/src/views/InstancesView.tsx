import React, { useMemo, useState } from 'react';
import { MagnifyingGlass, UploadSimple } from '@phosphor-icons/react';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi, NavTabId } from '../api/launcherApi.js';
import { Badge, Button, EmptyState } from '../components/UiPrimitives.js';
import { InstanceDetailView } from './InstanceDetailView.js';

export function InstancesView({
  api,
  settings,
  instances,
  metadata,
  detailId,
  onSelectDetailId,
  onActivateInstance,
  onNavigate,
  onRefresh,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  metadata: Record<string, InstanceMetadata>;
  detailId: string | null;
  onSelectDetailId: (id: string | null) => void;
  onActivateInstance: (versionId: string) => Promise<void>;
  onNavigate: (tab: NavTabId) => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return instances;
    return instances.filter(
      (i) =>
        i.versionId.toLowerCase().includes(q) ||
        (i.versionName ?? '').toLowerCase().includes(q) ||
        i.minecraftVersion.toLowerCase().includes(q)
    );
  }, [instances, query]);

  const activeDetail = detailId ? instances.find((i) => i.versionId === detailId) : undefined;
  if (activeDetail) {
    return (
      <InstanceDetailView
        api={api}
        settings={settings}
        instance={activeDetail}
        metadata={metadata[activeDetail.versionId]}
        onBack={() => onSelectDetailId(null)}
        onRefresh={onRefresh}
        onNotify={onNotify}
      />
    );
  }

  async function importMrpack() {
    const archivePath = await api.dialogs.selectFile([
      { name: '整合包 (.mrpack / .zip)', extensions: ['mrpack', 'zip'] }
    ]);
    if (!archivePath) return;
    try {
      const inspected = await api.content.inspectPack({ archivePath });
      await api.content.importPack({
        archivePath,
        minecraftRoot: settings.minecraftRoot,
        instanceId: inspected.name.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 48) || 'modpack'
      });
      onNotify(`已提交整合包导入任务：${inspected.name}`);
      await onRefresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '导入整合包失败');
    }
  }

  return (
    <div className="cd-view" data-testid="view-instances">
      <div className="cd-view-header">
        <div>
          <h1 className="cd-title">游戏实例</h1>
          <p className="cd-subtitle">点击任意实例管理模组、存档备份、日志与独立启动设置。</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Button onClick={() => void importMrpack()}>
            <UploadSimple size={15} />
            <span>导入整合包</span>
          </Button>
          <Button variant="primary" onClick={() => onNavigate('download')}>
            新建实例
          </Button>
        </div>
      </div>

      <div style={{ position: 'relative', maxWidth: 320 }}>
        <MagnifyingGlass
          size={15}
          style={{ position: 'absolute', left: 10, top: 9, color: 'var(--ink-muted)' }}
        />
        <input
          className="cd-input"
          style={{ paddingLeft: 32 }}
          placeholder="搜索实例名称或 MC 版本…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title="没有匹配的实例"
          description="前往下载页安装游戏版本，或导入 .mrpack 整合包。"
          action={<Button variant="primary" onClick={() => onNavigate('download')}>前往下载</Button>}
        />
      ) : (
        <div className="cd-grid-cards">
          {filtered.map((item) => {
            const isSelected = item.versionId === settings.selectedVersionId;
            return (
              <div
                key={item.versionId}
                className="cd-card cd-card-compact"
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: 12,
                  borderColor: isSelected ? 'var(--accent)' : undefined
                }}
              >
                <div>
                  <div className="cd-row" style={{ marginBottom: 6 }}>
                    <Badge tone="info">{item.loaderType.toUpperCase()}</Badge>
                    {isSelected && <Badge tone="info">当前默认</Badge>}
                  </div>
                  <div className="cd-truncate" style={{ fontSize: 15, fontWeight: 600 }}>
                    {item.versionName || item.versionId}
                  </div>
                  <div className="tabular" style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
                    Minecraft {item.minecraftVersion}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {!isSelected && (
                    <Button size="sm" onClick={() => void onActivateInstance(item.versionId)}>
                      设为当前
                    </Button>
                  )}
                  <Button size="sm" variant="primary" onClick={() => onSelectDetailId(item.versionId)}>
                    管理详情
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
