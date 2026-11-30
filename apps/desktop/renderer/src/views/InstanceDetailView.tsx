import React, { useEffect, useState } from 'react';
import { FolderOpen } from '@phosphor-icons/react';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { LocalCrashAnalysis } from '../../../../../src/launcher/crashAnalyzer.js';
import type { CraftDeckApi, ModListEntry, PackEntry, SaveEntry, TrashedModEntry } from '../api/launcherApi.js';
import { Badge, Button, Segment, Tabs, ToggleSwitch } from '../components/UiPrimitives.js';
import { formatErrorMessage } from '../errors.js';
import { formatBytes, formatIsoDate, formatLastPlayed, formatMb, loaderLabel, shortPath } from '../format.js';

export type DetailTab = 'overview' | 'content' | 'saves' | 'diagnostics';
type ContentKind = 'mods' | 'rp' | 'sp';

export function InstanceDetailView({
  api,
  settings,
  instance,
  metadata,
  javaRuntimes = [],
  isCurrent = false,
  initialTab = 'overview',
  onActivate,
  onBack,
  onRefresh,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instance: LauncherVersionInfo;
  metadata?: InstanceMetadata;
  javaRuntimes?: JavaRuntimeInfo[];
  isCurrent?: boolean;
  initialTab?: DetailTab;
  onActivate?: () => Promise<void>;
  onBack: () => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [tab, setTab] = useState<DetailTab>(initialTab);
  const [displayName, setDisplayName] = useState(metadata?.displayName ?? '');
  const [customJavaPath, setCustomJavaPath] = useState(metadata?.customJavaPath ?? '');
  const [customMaxMem, setCustomMaxMem] = useState(metadata?.customMaxMemoryMb ? String(metadata.customMaxMemoryMb) : '');
  const [customWidth, setCustomWidth] = useState(metadata?.customWindowWidth ? String(metadata.customWindowWidth) : '');
  const [customHeight, setCustomHeight] = useState(metadata?.customWindowHeight ? String(metadata.customWindowHeight) : '');
  const [customJvmArgs, setCustomJvmArgs] = useState(metadata?.customJvmArgs ?? '');

  const [mods, setMods] = useState<ModListEntry[]>([]);
  const [trashedMods, setTrashedMods] = useState<TrashedModEntry[]>([]);
  const [modUpdates, setModUpdates] = useState<Record<string, string>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [resourcePacks, setResourcePacks] = useState<PackEntry[]>([]);
  const [shaderPacks, setShaderPacks] = useState<PackEntry[]>([]);
  const [saves, setSaves] = useState<SaveEntry[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [crashReports, setCrashReports] = useState<Array<{ fileName: string; filePath: string; modifiedAt: string }>>([]);
  const [analysis, setAnalysis] = useState<LocalCrashAnalysis | null>(null);
  const [repairIssues, setRepairIssues] = useState<Array<{ label: string; reason: string }>>([]);
  const [contentKind, setContentKind] = useState<ContentKind>('mods');
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyName, setCopyName] = useState('');
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [busy, setBusy] = useState(false);

  const req = { minecraftRoot: settings.minecraftRoot, versionId: instance.versionId };

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, instance.versionId]);

  useEffect(() => {
    setDisplayName(metadata?.displayName ?? '');
    setCustomJavaPath(metadata?.customJavaPath ?? '');
    setCustomMaxMem(metadata?.customMaxMemoryMb ? String(metadata.customMaxMemoryMb) : '');
    setCustomWidth(metadata?.customWindowWidth ? String(metadata.customWindowWidth) : '');
    setCustomHeight(metadata?.customWindowHeight ? String(metadata.customWindowHeight) : '');
    setCustomJvmArgs(metadata?.customJvmArgs ?? '');
    setConfirmTrash(false);
    setCopyOpen(false);
    setCopyName('');
    setRepairIssues([]);
    setModUpdates({});
    setAnalysis(null);
  }, [
    instance.versionId,
    metadata?.displayName,
    metadata?.customJavaPath,
    metadata?.customMaxMemoryMb,
    metadata?.customWindowWidth,
    metadata?.customWindowHeight,
    metadata?.customJvmArgs
  ]);

  const reloadMods = async () => {
    const [m, t] = await Promise.all([
      api.instances.listMods(req).then((r) => r.mods).catch(() => [] as ModListEntry[]),
      api.instances.listTrashedMods?.(req).catch(() => [] as TrashedModEntry[]) ?? Promise.resolve([] as TrashedModEntry[])
    ]);
    setMods(m);
    setTrashedMods(t);
  };

  useEffect(() => {
    let live = true;
    if (tab === 'content') {
      void Promise.all([
        api.instances.listMods(req).then((r) => r.mods).catch(() => [] as ModListEntry[]),
        api.instances.listTrashedMods?.(req).catch(() => [] as TrashedModEntry[]) ?? Promise.resolve([] as TrashedModEntry[]),
        api.instances.listResourcePacks(req).catch(() => [] as PackEntry[]),
        api.instances.listShaderPacks(req).catch(() => [] as PackEntry[])
      ]).then(([m, t, rp, sp]) => {
        if (!live) return;
        setMods(m);
        setTrashedMods(t);
        setResourcePacks(rp);
        setShaderPacks(sp);
      });
    } else if (tab === 'saves') {
      void api.instances.listSaves(req).then((list) => { if (live) setSaves(list); }).catch(() => { if (live) setSaves([]); });
    } else if (tab === 'diagnostics') {
      void api.launcher.tailLatestLog(req).then((lines) => { if (live) setLogs(lines); }).catch(() => { if (live) setLogs([]); });
      void api.launcher.listCrashReports(req).then((list) => { if (live) setCrashReports(list); }).catch(() => { if (live) setCrashReports([]); });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, instance.versionId]);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    try {
      await task();
    } catch (error) {
      onNotify(formatErrorMessage(error, '操作失败'));
    } finally {
      setBusy(false);
    }
  }

  async function openDir(fn: () => Promise<string>, fallbackMsg: string) {
    try {
      const errMsg = await fn();
      if (errMsg) onNotify(errMsg);
    } catch (error) {
      onNotify(formatErrorMessage(error, fallbackMsg));
    }
  }

  const saveOverview = () => run(async () => {
    const memText = customMaxMem.trim();
    const widthText = customWidth.trim();
    const heightText = customHeight.trim();
    const parsedMem = memText ? Number(memText) : null;
    const parsedW = widthText ? Number(widthText) : null;
    const parsedH = heightText ? Number(heightText) : null;
    if (parsedMem !== null && (!Number.isInteger(parsedMem) || parsedMem < 512 || parsedMem > 65536)) {
      onNotify('最大内存需在 512 到 65536 MB 之间，留空则沿用全局');
      return;
    }
    if ((parsedW !== null && (!Number.isInteger(parsedW) || parsedW < 320 || parsedW > 7680))
      || (parsedH !== null && (!Number.isInteger(parsedH) || parsedH < 240 || parsedH > 4320))) {
      onNotify('窗口分辨率超出合理范围，留空则沿用全局');
      return;
    }
    await api.instances.updateMetadata({
      versionId: instance.versionId,
      patch: {
        displayName: displayName.trim(),
        customJavaPath: customJavaPath.trim(),
        customMaxMemoryMb: parsedMem,
        customWindowWidth: parsedW,
        customWindowHeight: parsedH,
        customJvmArgs: customJvmArgs.trim()
      }
    });
    await onRefresh();
    onNotify('已保存实例启动设置');
  });

  async function checkUpdates() {
    if (!api.instances.checkModUpdates) return;
    setCheckingUpdates(true);
    try {
      const res = await api.instances.checkModUpdates(req);
      const findings = Array.isArray(res) ? res : (res?.updates ?? []);
      const map: Record<string, string> = {};
      for (const u of findings) {
        if (u && typeof u.fileName === 'string' && typeof u.latestVersion === 'string' && u.latestVersion) {
          map[u.fileName] = u.latestVersion;
        }
      }
      setModUpdates(map);
      const count = Object.keys(map).length;
      const identifiedCount = Array.isArray(res) ? findings.length : (res?.identified?.length ?? 0);
      onNotify(
        count > 0
          ? `发现 ${count} 个模组有新版本`
          : identifiedCount > 0
            ? `已核验 ${identifiedCount} 个模组，均为最新版本`
            : '未在 Modrinth 匹配到可检查更新的模组'
      );
    } catch (error) {
      onNotify(formatErrorMessage(error, '检查模组更新失败'));
    } finally {
      setCheckingUpdates(false);
    }
  }

  const shownTitle = metadata?.displayName?.trim() || instance.versionName || instance.versionId;
  const enabledMods = mods.filter((m) => m.enabled).length;
  const memory = metadata?.customMaxMemoryMb ?? settings.maxMemoryMb;
  const javaShown = metadata?.customJavaPath || settings.javaPath;
  const knownJava = javaRuntimes.some((j) => j.path === customJavaPath);

  const contentRows: Array<{
    key: string;
    name: string;
    sub: string;
    version?: string;
    updateTo?: string;
    size: number;
    enabled: boolean;
    toggle: () => Promise<void>;
    trash?: () => Promise<void>;
  }> =
    contentKind === 'mods'
      ? mods.map((m) => {
          const primaryMeta = m.metadata?.mods?.[0];
          const display = primaryMeta?.displayName?.trim() || m.name || m.guessedName || m.fileName;
          const ver = primaryMeta?.version?.trim() || m.version || m.guessedVersion || undefined;
          return {
            key: m.fileName,
            name: display,
            sub: m.fileName,
            version: ver,
            updateTo: modUpdates[m.fileName],
            size: m.sizeBytes,
            enabled: m.enabled,
            toggle: async () => {
              await api.instances.toggleMod({ ...req, fileName: m.fileName, enabled: !m.enabled });
              await reloadMods();
            },
            trash: async () => {
              await api.instances.trashMod({ ...req, fileName: m.fileName });
              await reloadMods();
              onNotify(`已将 ${display} 移入模组回收站`);
            }
          };
        })
      : (contentKind === 'rp' ? resourcePacks : shaderPacks).map((p) => ({
          key: p.fileName,
          name: p.fileName.replace(/\.zip$/i, ''),
          sub: (p.type === 'folder' || p.isDirectory) ? '文件夹' : p.fileName,
          size: p.sizeBytes,
          enabled: p.enabled,
          toggle: async () => {
            if (contentKind === 'rp') {
              await api.instances.toggleResourcePack({ ...req, fileName: p.fileName, enabled: !p.enabled });
              setResourcePacks(await api.instances.listResourcePacks(req));
            } else {
              await api.instances.toggleShaderPack({ ...req, fileName: p.fileName, enabled: !p.enabled });
              setShaderPacks(await api.instances.listShaderPacks(req));
            }
          }
        }));

  const contentFolder = contentKind === 'mods' ? 'mods' : contentKind === 'rp' ? 'resourcepacks' : 'shaderpacks';
  const contentNoun = contentKind === 'mods' ? '模组' : contentKind === 'rp' ? '材质包' : '光影';

  return (
    <div className="cd-view" data-testid="view-instance-detail">
      <div className="cd-title-row">
        <div>
          <nav className="cd-crumbs" aria-label="位置">
            <button type="button" onClick={onBack}>实例</button>
            <span>/</span>
          </nav>
          <h1 className="cd-title truncate">{shownTitle}</h1>
          <p className="cd-subline num">
            {loaderLabel(instance.loaderType)} · Minecraft {instance.minecraftVersion}
            {instance.requiredJavaMajor ? ` · Java ${instance.requiredJavaMajor}+` : ''} · 上次游玩 {formatLastPlayed(metadata?.lastPlayedAt)}
          </p>
        </div>
        <div className="cd-actions">
          <Button onClick={() => void openDir(() => api.launcher.openInstanceGameDirectory(req), '无法打开游戏目录')}>
            <FolderOpen size={15} />
            <span>打开目录</span>
          </Button>
          {isCurrent ? (
            <Button disabled>当前实例</Button>
          ) : (
            <Button variant="primary" disabled={busy} onClick={() => void run(async () => { await onActivate?.(); onNotify('已设为当前实例'); })}>
              设为当前实例
            </Button>
          )}
        </div>
      </div>

      <Tabs
        label="实例内容"
        value={tab}
        onChange={setTab}
        items={[
          { id: 'overview', label: '概览' },
          { id: 'content', label: '模组与资源' },
          { id: 'saves', label: '存档' },
          { id: 'diagnostics', label: '日志与修复' }
        ]}
      />

      {tab === 'overview' && (
        <>
          <div className="cd-strip" style={{ gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' }}>
            <div>
              <div className="cd-strip-label">游戏版本</div>
              <div className="cd-strip-value">{instance.minecraftVersion}</div>
              <div className="cd-strip-note">{instance.isModpack ? '整合包实例' : '独立实例'}</div>
            </div>
            <div>
              <div className="cd-strip-label">加载器</div>
              <div className="cd-strip-value">{loaderLabel(instance.loaderType)}</div>
              <div className="cd-strip-note">{instance.hasMods ? '含 mods 文件夹' : '无模组'}</div>
            </div>
            <div>
              <div className="cd-strip-label">内存上限</div>
              <div className="cd-strip-value">{formatMb(memory)}</div>
              <div className="cd-strip-note">{metadata?.customMaxMemoryMb ? '实例单独设置' : '沿用全局设置'}</div>
            </div>
            <div>
              <div className="cd-strip-label">游戏文件</div>
              <div className="cd-strip-value" style={instance.missing.length ? { color: 'var(--negative)' } : undefined}>
                {instance.missing.length ? `缺少 ${instance.missing.length} 个` : '完整'}
              </div>
              {instance.missing.length ? (
                <button type="button" className="cd-text-action" style={{ marginTop: 4 }} onClick={() => setTab('diagnostics')}>
                  去补全文件
                </button>
              ) : (
                <div className="cd-strip-note">已通过校验</div>
              )}
            </div>
          </div>

          <div className="cd-grid-2 cd-grid-2--stretch">
            <section className="cd-panel" aria-labelledby="launch-settings" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <h2 className="cd-section-title" id="launch-settings">启动设置</h2>
              <label className="cd-field">
                <span>显示名称</span>
                <input
                  className="cd-input"
                  placeholder={instance.versionId}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                />
              </label>
              <label className="cd-field">
                <span>实例 Java</span>
                <select
                  className="cd-select"
                  value={customJavaPath}
                  onChange={(e) => setCustomJavaPath(e.target.value)}
                >
                  <option value="">
                    {settings.javaPath ? `沿用全局（${shortPath(settings.javaPath, 2)}）` : '沿用全局（自动匹配）'}
                  </option>
                  {customJavaPath && !knownJava && <option value={customJavaPath}>{customJavaPath}</option>}
                  {javaRuntimes.map((j) => (
                    <option key={j.path} value={j.path}>
                      {j.version ? `Java ${j.version.major}（${j.version.version}）` : j.executable} · {shortPath(j.path, 2)}
                    </option>
                  ))}
                </select>
              </label>
              <div className="cd-grid-2" style={{ gap: 10 }}>
                <label className="cd-field">
                  <span>最大内存（MB）</span>
                  <input
                    className="cd-input num"
                    type="number"
                    min={512}
                    max={65536}
                    step={256}
                    placeholder={`${settings.maxMemoryMb}（沿用全局）`}
                    value={customMaxMem}
                    onChange={(e) => setCustomMaxMem(e.target.value)}
                  />
                </label>
                <div className="cd-field">
                  <span>窗口分辨率</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      className="cd-input num"
                      aria-label="窗口宽度"
                      inputMode="numeric"
                      placeholder={String(settings.gameWindowWidth)}
                      value={customWidth}
                      onChange={(e) => setCustomWidth(e.target.value)}
                    />
                    <span className="faint">×</span>
                    <input
                      className="cd-input num"
                      aria-label="窗口高度"
                      inputMode="numeric"
                      placeholder={String(settings.gameWindowHeight)}
                      value={customHeight}
                      onChange={(e) => setCustomHeight(e.target.value)}
                    />
                  </div>
                </div>
              </div>
              <label className="cd-field">
                <span>额外 JVM 参数（可选）</span>
                <input
                  className="cd-input code"
                  placeholder="例如 -XX:+UseG1GC"
                  value={customJvmArgs}
                  onChange={(e) => setCustomJvmArgs(e.target.value)}
                />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 'auto' }}>
                <Button disabled={busy} onClick={() => void saveOverview()}>保存</Button>
              </div>
            </section>

            <section className="cd-panel" aria-labelledby="instance-actions">
              <h2 className="cd-section-title" id="instance-actions">实例操作</h2>
              <div className="cd-rows" style={{ marginTop: 4 }}>
                <div className="cd-row" style={{ flexWrap: 'wrap' }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title">复制实例</div>
                    <div className="cd-cell-sub">克隆一份独立配置和模组用于测试</div>
                  </div>
                  {copyOpen ? (
                    <div style={{ display: 'flex', gap: 6, width: '100%', marginTop: 8 }}>
                      <input
                        className="cd-input"
                        placeholder={`${instance.versionId}-copy`}
                        value={copyName}
                        onChange={(e) => setCopyName(e.target.value)}
                        disabled={busy}
                      />
                      <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(async () => {
                        const targetId = copyName.trim() || `${instance.versionId}-copy`;
                        await api.instances.copy({
                          minecraftRoot: settings.minecraftRoot,
                          sourceVersionId: instance.versionId,
                          newVersionId: targetId
                        });
                        setCopyOpen(false);
                        setCopyName('');
                        await onRefresh();
                        onNotify(`已复制为新实例 ${targetId}`);
                      })}>确认</Button>
                      <Button size="sm" variant="ghost" onClick={() => setCopyOpen(false)}>取消</Button>
                    </div>
                  ) : (
                    <Button size="sm" disabled={busy} onClick={() => { setCopyName(`${instance.versionId}-copy`); setCopyOpen(true); }}>复制</Button>
                  )}
                </div>
                <div className="cd-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title">备份与还原</div>
                    <div className="cd-cell-sub">打包为 ZIP 备份，或从已有备份 ZIP 恢复</div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                    <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                      const res = await api.instances.backup(req);
                      onNotify(`已备份到 ${shortPath(res.backupPath, 2)}`);
                    })}>备份</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                      const backupPath = await api.dialogs.selectFile([{ name: '实例备份 (.zip)', extensions: ['zip'] }]);
                      if (!backupPath) return;
                      await api.instances.restore({
                        minecraftRoot: settings.minecraftRoot,
                        backupPath,
                        restoreVersionId: instance.versionId,
                        overwrite: true
                      });
                      await onRefresh();
                      onNotify('已从备份还原实例');
                    })}>还原</Button>
                  </div>
                </div>
                <div className="cd-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title">导出整合包</div>
                    <div className="cd-cell-sub">生成 .mrpack，可发给朋友或导入其他启动器</div>
                  </div>
                  <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                    const outputPath = await api.dialogs.selectSaveMrpack(instance.versionId);
                    if (!outputPath) return;
                    await api.instances.exportMrpack({ ...req, outputPath });
                    onNotify(`已导出 ${shortPath(outputPath, 1)}`);
                  })}>导出</Button>
                </div>
                <div className="cd-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title">实例游戏目录</div>
                    <div className="cd-cell-sub">为外部导入的模组实例指定独立目录或共享 .minecraft 目录</div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                      await api.games.setGameDirectory({ ...req, gameDir: instance.versionPath });
                      await onRefresh();
                      onNotify('已设为独立版本目录');
                    })}>独立目录</Button>
                    <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                      const picked = await api.dialogs.selectDirectory();
                      if (!picked) return;
                      await api.games.setGameDirectory({ ...req, gameDir: picked });
                      await onRefresh();
                      onNotify(`已绑定游戏目录 ${shortPath(picked, 2)}`);
                    })}>选择目录</Button>
                  </div>
                </div>
                <div className="cd-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title">桌面快捷方式</div>
                    <div className="cd-cell-sub">双击直接打开 CraftDeck 并选中此实例</div>
                  </div>
                  <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                    const res = await api.instances.createShortcut({ instanceId: instance.versionId, displayName: shownTitle });
                    onNotify(res.ok ? '已在桌面创建快捷方式' : '没有创建成功，可能已存在同名快捷方式');
                  })}>创建</Button>
                </div>
                <div className="cd-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="cd-cell-title">移至回收站</div>
                    <div className="cd-cell-sub">安全移除实例文件夹，可在系统回收站找回</div>
                  </div>
                  {confirmTrash ? (
                    <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                      <Button size="sm" variant="danger" disabled={busy} onClick={() => void run(async () => {
                        await api.instances.trash({ ...req, confirm: true });
                        await onRefresh();
                        onNotify(`已将 ${shownTitle} 移至回收站`);
                        onBack();
                      })}>确认移除</Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmTrash(false)}>取消</Button>
                    </div>
                  ) : (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmTrash(true)}>移除</Button>
                  )}
                </div>
              </div>
            </section>
          </div>
          {javaShown && (
            <p className="faint" style={{ margin: 0, fontSize: 12 }}>
              当前生效的 Java：<span className="code">{javaShown}</span>
            </p>
          )}
        </>
      )}

      {tab === 'content' && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="cd-panel-head" style={{ margin: 0 }}>
            <Segment
              label="内容类型"
              value={contentKind}
              onChange={setContentKind}
              items={[
                { id: 'mods', label: `模组 ${mods.length}` },
                { id: 'rp', label: `材质包 ${resourcePacks.length}` },
                { id: 'sp', label: `光影 ${shaderPacks.length}` }
              ]}
            />
            <div className="cd-actions">
              {contentKind === 'mods' && (
                <>
                  <span className="muted num">已启用 {enabledMods} / {mods.length}</span>
                  {api.instances.checkModUpdates && mods.length > 0 && (
                    <Button size="sm" disabled={busy || checkingUpdates} onClick={() => void checkUpdates()}>
                      {checkingUpdates ? '检查中…' : '检查更新'}
                    </Button>
                  )}
                </>
              )}
              <Button size="sm" onClick={() => void openDir(() => api.launcher.openInstanceContentDir({ ...req, kind: contentFolder }), '无法打开目录')}>
                打开文件夹
              </Button>
            </div>
          </div>
          {contentRows.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>
              这个实例还没有{contentNoun}。把文件放进 {contentFolder} 文件夹，或在下载页搜索安装。
            </p>
          ) : (
            <table className="cd-table">
              <colgroup>
                <col style={{ width: '46%' }} />
                <col style={{ width: '20%' }} />
                <col style={{ width: '14%' }} />
                <col style={{ width: '10%' }} />
                <col style={{ width: '10%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>版本</th>
                  <th className="num">大小</th>
                  <th className="num">启用</th>
                  <th aria-label="操作" />
                </tr>
              </thead>
              <tbody>
                {contentRows.map((row) => (
                  <tr key={row.key}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <span className="cd-cell-title truncate" style={row.enabled ? undefined : { color: 'var(--muted)' }}>{row.name}</span>
                        {row.updateTo && <Badge tone="accent">可更新 {row.updateTo}</Badge>}
                      </div>
                      <div className="cd-cell-sub truncate">{row.sub}</div>
                    </td>
                    <td className="num muted">{row.version ?? '—'}</td>
                    <td className="num muted">{formatBytes(row.size)}</td>
                    <td className="num">
                      <ToggleSwitch
                        label={`${row.enabled ? '停用' : '启用'} ${row.name}`}
                        checked={row.enabled}
                        disabled={busy}
                        onChange={() => void run(row.toggle)}
                      />
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {row.trash && (
                        <button
                          type="button"
                          className="cd-text-action"
                          style={{ color: 'var(--muted)' }}
                          disabled={busy}
                          onClick={() => void run(row.trash!)}
                        >
                          移除
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {contentKind === 'mods' && trashedMods.length > 0 && (
            <section className="cd-panel cd-panel--well" aria-labelledby="trashed-mods-title">
              <div className="cd-panel-head">
                <h2 className="cd-section-title" id="trashed-mods-title">模组回收站（{trashedMods.length}）</h2>
                <span className="muted">已移除的模组可随时恢复</span>
              </div>
              <div className="cd-rows">
                {trashedMods.map((tm) => (
                  <div key={tm.trashFileName} className="cd-row">
                    <div style={{ minWidth: 0 }}>
                      <div className="cd-cell-title truncate">{tm.originalFileName}</div>
                      <div className="cd-cell-sub num">
                        {tm.trashedAt ? `移入于 ${formatIsoDate(tm.trashedAt)}` : tm.sizeBytes ? formatBytes(tm.sizeBytes) : '已移入回收站'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="cd-text-action"
                      disabled={busy}
                      onClick={() => void run(async () => {
                        await api.instances.restoreMod?.({
                          ...req,
                          trashFileName: tm.trashFileName,
                          fileName: tm.originalFileName
                        });
                        await reloadMods();
                        onNotify(`已恢复模组 ${tm.originalFileName}`);
                      })}
                    >
                      恢复
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
        </section>
      )}

      {tab === 'saves' && (
        <section>
          {saves.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>这个实例还没有存档。进入游戏创建世界后会出现在这里。</p>
          ) : (
            <table className="cd-table">
              <colgroup>
                <col style={{ width: '50%' }} />
                <col style={{ width: '22%' }} />
                <col style={{ width: '14%' }} />
                <col style={{ width: '14%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>世界</th>
                  <th className="num">上次游玩</th>
                  <th className="num">大小</th>
                  <th aria-label="操作" />
                </tr>
              </thead>
              <tbody>
                {saves.map((s) => (
                  <tr key={s.saveName}>
                    <td>
                      <div className="cd-cell-title truncate">{s.levelName || s.saveName}</div>
                      <div className="cd-cell-sub truncate">saves/{s.folderName || s.saveName}</div>
                    </td>
                    <td className="num muted">{formatLastPlayed(s.lastModified || s.lastPlayed)}</td>
                    <td className="num muted">{formatBytes(s.sizeBytes)}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button type="button" className="cd-text-action" disabled={busy} onClick={() => void run(async () => {
                        const out = await api.instances.backupSave({ ...req, saveName: s.saveName });
                        onNotify(`已备份 ${s.saveName} 到 ${shortPath(out.backupPath, 2)}`);
                      })}>备份</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {tab === 'diagnostics' && (
        <div className="cd-grid-wide">
          <section className="cd-panel" aria-labelledby="log-title">
            <div className="cd-panel-head">
              <h2 className="cd-section-title" id="log-title">最新日志</h2>
              <button type="button" className="cd-text-action" onClick={() => void openDir(() => api.launcher.openInstanceContentDir({ ...req, kind: 'logs' }), '无法打开日志文件夹')}>
                打开日志文件夹
              </button>
            </div>
            <pre className="cd-log">{logs.length ? logs.slice(-80).join('\n') : '还没有日志。启动一次游戏后会在这里显示最后 80 行。'}</pre>
          </section>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <section className="cd-panel" aria-labelledby="crash-title">
              <h2 className="cd-section-title" id="crash-title">崩溃诊断</h2>
              <p className="cd-subline" style={{ marginBottom: 12 }}>在本机分析日志与崩溃报告，不上传任何内容。</p>
              {analysis ? (
                <div style={{ marginBottom: 12 }}>
                  <div className="cd-cell-title">{analysis.summary}</div>
                  <ul style={{ margin: '8px 0 0', paddingLeft: 18, color: 'var(--muted)' }}>
                    {analysis.suggestions.map((s) => <li key={s}>{s}</li>)}
                  </ul>
                </div>
              ) : null}
              <div className="cd-actions">
                <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                  setAnalysis(await api.launcher.analyzeCrash({ ...req, kind: 'latest-log' }));
                })}>{analysis ? '重新分析日志' : '分析最新日志'}</Button>
                {crashReports.length > 0 && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                    setAnalysis(await api.launcher.analyzeCrash({ ...req, kind: 'crash-report', fileName: crashReports[0]!.fileName }));
                  })}>分析最新崩溃报告（{formatIsoDate(crashReports[0]!.modifiedAt)}）</Button>
                )}
              </div>
            </section>
            <section className="cd-panel" aria-labelledby="repair-title">
              <h2 className="cd-section-title" id="repair-title">文件完整性</h2>
              <p className="cd-subline" style={{ marginBottom: 12 }}>
                {instance.missing.length ? `缺少 ${instance.missing.length} 个文件，请检查并补全后再启动。` : '上次扫描未发现缺失文件。'}
              </p>
              {instance.missing.length > 0 && repairIssues.length === 0 && (
                <ul style={{ margin: '0 0 12px', paddingLeft: 18, color: 'var(--muted)', fontSize: 12 }}>
                  {instance.missing.slice(0, 6).map((entry) => (
                    <li key={entry} className="code">{entry}</li>
                  ))}
                  {instance.missing.length > 6 && <li>还有 {instance.missing.length - 6} 项…</li>}
                </ul>
              )}
              {repairIssues.length > 0 && (
                <ul style={{ margin: '0 0 12px', paddingLeft: 18, color: 'var(--negative)', fontSize: 12 }}>
                  {repairIssues.slice(0, 6).map((item, idx) => (
                    <li key={`${item.label}-${idx}`}>{item.label}：{item.reason}</li>
                  ))}
                  {repairIssues.length > 6 && <li>还有 {repairIssues.length - 6} 项需手动处理…</li>}
                </ul>
              )}
              <Button size="sm" variant={instance.missing.length ? 'primary' : 'secondary'} disabled={busy} onClick={() => void run(async () => {
                const plan = await api.repair.plan(req);
                const manualItems = [
                  ...plan.unsupportedItems,
                  ...plan.missingVersionJar,
                  ...plan.missingLibraries,
                  ...plan.missingAssetsIndex,
                  ...plan.missingAssetsObjects,
                  ...plan.missingNatives
                ]
                  .filter((item) => !item.canAutoRepair)
                  .map((item) => ({ label: item.label, reason: item.reason || '缺少可用下载地址，无法自动补全' }));
                setRepairIssues(manualItems);

                if (plan.summary.autoRepairCount > 0) {
                  const res = await api.repair.start({ ...req, confirm: true });
                  if (!res.ok) {
                    onNotify(res.error?.message || '无法开始补全');
                    return;
                  }
                  onNotify(
                    manualItems.length > 0
                      ? `开始补全 ${plan.summary.autoRepairCount} 个文件，另有 ${manualItems.length} 项无法自动下载`
                      : `开始补全 ${plan.summary.autoRepairCount} 个文件`
                  );
                  return;
                }

                if (manualItems.length > 0 || plan.summary.manualCount > 0) {
                  onNotify(`发现 ${manualItems.length || plan.summary.manualCount} 项无法自动补全，请查看详情或重新安装`);
                  return;
                }

                await onRefresh();
                if (instance.missing.length > 0) {
                  onNotify('未发现可自动补全的缺失文件，已刷新实例状态');
                } else {
                  onNotify('文件完整，不需要补全');
                }
              })}>检查并补全</Button>
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
