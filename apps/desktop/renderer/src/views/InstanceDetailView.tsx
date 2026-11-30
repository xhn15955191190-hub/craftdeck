import React, { useEffect, useState } from 'react';
import { ArrowLeft, FolderOpen } from '@phosphor-icons/react';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { LocalCrashAnalysis } from '../../../../../src/launcher/crashAnalyzer.js';
import type { CraftDeckApi, ModListEntry, PackEntry, SaveEntry } from '../api/launcherApi.js';
import { Badge, Button } from '../components/UiPrimitives.js';

type DetailTab = 'overview' | 'content' | 'saves' | 'diagnostics';

export function InstanceDetailView({
  api,
  settings,
  instance,
  metadata,
  onBack,
  onRefresh,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instance: LauncherVersionInfo;
  metadata?: InstanceMetadata;
  onBack: () => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [tab, setTab] = useState<DetailTab>('overview');
  const [customJavaPath, setCustomJavaPath] = useState(metadata?.customJavaPath ?? '');
  const [customMaxMem, setCustomMaxMem] = useState(String(metadata?.customMaxMemoryMb ?? settings.maxMemoryMb));
  const [mods, setMods] = useState<ModListEntry[]>([]);
  const [resourcePacks, setResourcePacks] = useState<PackEntry[]>([]);
  const [shaderPacks, setShaderPacks] = useState<PackEntry[]>([]);
  const [saves, setSaves] = useState<SaveEntry[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [analysis, setAnalysis] = useState<LocalCrashAnalysis | null>(null);
  const [contentKind, setContentKind] = useState<'mods' | 'rp' | 'sp'>('mods');

  const req = { minecraftRoot: settings.minecraftRoot, versionId: instance.versionId };

  useEffect(() => {
    if (tab === 'content') {
      void api.instances.listMods(req).then((r) => setMods(r.mods)).catch(() => setMods([]));
      void api.instances.listResourcePacks(req).then(setResourcePacks).catch(() => setResourcePacks([]));
      void api.instances.listShaderPacks(req).then(setShaderPacks).catch(() => setShaderPacks([]));
    } else if (tab === 'saves') {
      void api.instances.listSaves(req).then(setSaves).catch(() => setSaves([]));
    } else if (tab === 'diagnostics') {
      void api.launcher.tailLatestLog(req).then(setLogs).catch(() => setLogs([]));
    }
  }, [tab, instance.versionId]);

  async function saveOverview() {
    const parsedMem = Number(customMaxMem);
    await api.instances.updateMetadata({
      versionId: instance.versionId,
      patch: {
        customJavaPath: customJavaPath.trim(),
        ...(Number.isInteger(parsedMem) && parsedMem >= 512 ? { customMaxMemoryMb: parsedMem } : {})
      }
    });
    await onRefresh();
    onNotify('已保存实例配置');
  }

  async function exportMrpack() {
    const outputPath = await api.dialogs.selectSaveMrpack(instance.versionId);
    if (!outputPath) return;
    await api.instances.exportMrpack({ ...req, outputPath });
    onNotify(`已导出整合包至 ${outputPath}`);
  }

  async function backupInstance() {
    const res = await api.instances.backup(req);
    onNotify(`实例已备份至 ${res.backupPath}`);
  }

  async function runRepair() {
    const plan = await api.repair.plan(req);
    const total = plan.summary.autoRepairCount;
    if (total === 0) {
      onNotify('文件完整，无需修复');
      return;
    }
    await api.repair.start({ ...req, confirm: true });
    onNotify(`已开始补全 ${total} 个缺失文件`);
  }

  async function runLocalCrashAnalysis() {
    const res = await api.launcher.analyzeCrash({ ...req, kind: 'latest-log' });
    setAnalysis(res);
  }

  return (
    <div className="cd-view" data-testid="view-instance-detail">
      <div className="cd-view-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Button size="sm" onClick={onBack}>
            <ArrowLeft size={14} />
            <span>返回</span>
          </Button>
          <div>
            <h1 className="cd-title">{instance.versionName || instance.versionId}</h1>
            <p className="cd-subtitle tabular">
              {instance.loaderType.toUpperCase()} · Minecraft {instance.minecraftVersion}
            </p>
          </div>
        </div>
        <Button size="sm" onClick={() => void api.launcher.openInstanceGameDirectory(req)}>
          <FolderOpen size={14} />
          <span>打开目录</span>
        </Button>
      </div>

      <div>
        <div className="cd-tabs" role="tablist">
          {([
            ['overview', '概览与设置'],
            ['content', '内容管理'],
            ['saves', '存档与备份'],
            ['diagnostics', '日志与修复']
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`cd-tab ${tab === id ? 'is-active' : ''}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {tab === 'overview' && (
        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="cd-grid-2">
            <label>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginBottom: 6 }}>实例专属 Java 路径（留空则继承全局）</div>
              <input className="cd-input mono" value={customJavaPath} onChange={(e) => setCustomJavaPath(e.target.value)} placeholder="自动继承全局 Java" />
            </label>
            <label>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginBottom: 6 }}>最大内存 (MB)</div>
              <input className="cd-input tabular" type="number" min={512} max={65536} step={256} value={customMaxMem} onChange={(e) => setCustomMaxMem(e.target.value)} />
            </label>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="primary" onClick={() => void saveOverview()}>保存设置</Button>
            <Button onClick={() => void backupInstance()}>备份实例</Button>
            <Button onClick={() => void exportMrpack()}>导出 .mrpack</Button>
            <Button onClick={() => void api.instances.createShortcut({ instanceId: instance.versionId, displayName: instance.versionName })}>
              创建桌面快捷方式
            </Button>
          </div>
        </section>
      )}

      {tab === 'content' && (
        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="cd-row">
            <div className="cd-tabs">
              <button type="button" className={`cd-tab ${contentKind === 'mods' ? 'is-active' : ''}`} onClick={() => setContentKind('mods')}>模组 ({mods.length})</button>
              <button type="button" className={`cd-tab ${contentKind === 'rp' ? 'is-active' : ''}`} onClick={() => setContentKind('rp')}>资源包 ({resourcePacks.length})</button>
              <button type="button" className={`cd-tab ${contentKind === 'sp' ? 'is-active' : ''}`} onClick={() => setContentKind('sp')}>光影 ({shaderPacks.length})</button>
            </div>
            <Button size="sm" onClick={() => void api.launcher.openInstanceContentDir({ ...req, kind: contentKind === 'mods' ? 'mods' : contentKind === 'rp' ? 'resourcepacks' : 'shaderpacks' })}>
              打开对应文件夹
            </Button>
          </div>

          <div className="cd-list">
            {contentKind === 'mods' && mods.map((m) => (
              <div key={m.fileName} className="cd-list-item">
                <div className="cd-truncate">
                  <span style={{ fontWeight: 600 }}>{m.name || m.fileName}</span>
                  {m.version && <span className="tabular" style={{ marginLeft: 8, fontSize: 12, color: 'var(--ink-muted)' }}>{m.version}</span>}
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  <Badge tone={m.enabled ? 'info' : 'neutral'}>{m.enabled ? '已启用' : '已禁用'}</Badge>
                  <Button
                    size="sm"
                    onClick={async () => {
                      await api.instances.toggleMod({ ...req, fileName: m.fileName, enabled: !m.enabled });
                      const next = await api.instances.listMods(req);
                      setMods(next.mods);
                    }}
                  >
                    {m.enabled ? '禁用' : '启用'}
                  </Button>
                </div>
              </div>
            ))}
            {contentKind === 'rp' && resourcePacks.map((p) => (
              <div key={p.fileName} className="cd-list-item">
                <span className="cd-truncate">{p.fileName}</span>
                <Button size="sm" onClick={async () => {
                  await api.instances.toggleResourcePack({ ...req, fileName: p.fileName, enabled: !p.enabled });
                  setResourcePacks(await api.instances.listResourcePacks(req));
                }}>{p.enabled ? '停用' : '启用'}</Button>
              </div>
            ))}
            {contentKind === 'sp' && shaderPacks.map((p) => (
              <div key={p.fileName} className="cd-list-item">
                <span className="cd-truncate">{p.fileName}</span>
                <Button size="sm" onClick={async () => {
                  await api.instances.toggleShaderPack({ ...req, fileName: p.fileName, enabled: !p.enabled });
                  setShaderPacks(await api.instances.listShaderPacks(req));
                }}>{p.enabled ? '停用' : '启用'}</Button>
              </div>
            ))}
          </div>
        </section>
      )}

      {tab === 'saves' && (
        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="cd-list">
            {saves.map((s) => (
              <div key={s.saveName} className="cd-list-item">
                <div className="cd-truncate" style={{ fontWeight: 600 }}>{s.saveName}</div>
                <Button
                  size="sm"
                  onClick={async () => {
                    const out = await api.instances.backupSave({ ...req, saveName: s.saveName });
                    onNotify(`存档已备份：${out.backupPath}`);
                  }}
                >
                  流式 ZIP 备份
                </Button>
              </div>
            ))}
            {saves.length === 0 && <p style={{ margin: 0, color: 'var(--ink-muted)' }}>当前实例下暂无存档。</p>}
          </div>
        </section>
      )}

      {tab === 'diagnostics' && (
        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="primary" onClick={() => void runLocalCrashAnalysis()}>本地崩溃规则诊断</Button>
            <Button onClick={() => void runRepair()}>检查并修复缺失文件</Button>
          </div>
          {analysis && (
            <div className="cd-card cd-card-compact" style={{ background: 'var(--bg-surface-subtle)' }}>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{analysis.summary}</div>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--ink-secondary)' }}>
                {analysis.suggestions.map((s) => <li key={s}>{s}</li>)}
              </ul>
            </div>
          )}
          <pre className="mono" style={{ margin: 0, padding: 12, borderRadius: 8, background: 'var(--bg-surface-subtle)', maxHeight: 220, overflow: 'auto', fontSize: 11.5 }}>
            {logs.length ? logs.slice(-80).join('\n') : '暂无最新日志输出。'}
          </pre>
        </section>
      )}
    </div>
  );
}
