import React, { useEffect, useState } from 'react';
import { UploadSimple, X } from '@phosphor-icons/react';
import type { LauncherAccountCatalog } from '../../../../../src/desktop/launcherAccountSchemas.js';
import type { ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { ClassifiedDropFile, SmartDropKind } from '../../../../../src/launcher/smartDropClassifier.js';
import type { CraftDeckApi, SaveEntry } from '../api/launcherApi.js';
import { formatErrorMessage } from '../errors.js';
import { formatBytes, sanitizeInstanceId } from '../format.js';
import { Badge, Button, Segment, type Tone } from './UiPrimitives.js';

const KIND_META: Record<SmartDropKind, { label: string; tone: Tone }> = {
  modpack: { label: '整合包', tone: 'accent' },
  mod: { label: '模组', tone: 'accent' },
  world: { label: '地图存档', tone: 'accent' },
  shaderpack: { label: '光影包', tone: 'neutral' },
  resourcepack: { label: '材质包', tone: 'neutral' },
  datapack: { label: '数据包', tone: 'neutral' },
  skin_or_cover: { label: '皮肤 / 封面', tone: 'accent' },
  cover: { label: '实例封面', tone: 'neutral' },
  config_backup: { label: '配置备份', tone: 'accent' },
  unknown: { label: '未识别', tone: 'warning' }
};

export function SmartDropModal({
  api,
  settings,
  instances,
  metadata,
  accounts,
  items,
  onClose,
  onPackInstallStarted,
  onSkinChanged,
  onCoverChanged,
  onRefresh,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  metadata: Record<string, InstanceMetadata>;
  accounts?: LauncherAccountCatalog | null;
  items: ClassifiedDropFile[];
  onClose: () => void;
  onPackInstallStarted: (snap: ContentTaskSnapshot) => void;
  onSkinChanged?: () => Promise<void>;
  onCoverChanged?: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const defaultInstanceId =
    (settings.selectedVersionId && instances.some((i) => i.versionId === settings.selectedVersionId))
      ? settings.selectedVersionId
      : (instances[0]?.versionId ?? '');
  const [targetVersionId, setTargetVersionId] = useState(defaultInstanceId);
  const [saves, setSaves] = useState<SaveEntry[]>([]);
  const [targetSaveName, setTargetSaveName] = useState('');
  const [packNames, setPackNames] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const item of items) {
      if (item.kind === 'modpack') {
        map[item.filePath] = sanitizeInstanceId(
          item.suggestedName || item.fileName.replace(/\.(mrpack|zip)$/i, ''),
          `modpack-${Date.now().toString(36).slice(-4)}`
        );
      }
    }
    return map;
  });
  const [includeOptional, setIncludeOptional] = useState(true);
  const activeOfflineAccount = accounts?.accounts.find((a) => a.id === accounts.activeAccountId && a.provider === 'offline')
    ?? accounts?.accounts.find((a) => a.provider === 'offline');
  const [imageModes, setImageModes] = useState<Record<string, 'skin' | 'cover'>>(() => {
    const map: Record<string, 'skin' | 'cover'> = {};
    for (const item of items) {
      if (item.kind === 'skin_or_cover') {
        map[item.filePath] = activeOfflineAccount ? 'skin' : 'cover';
      }
    }
    return map;
  });
  const [installing, setInstalling] = useState(false);

  const hasDatapack = items.some((i) => i.kind === 'datapack');
  const hasModpack = items.some((i) => i.kind === 'modpack');
  const needsInstance = items.some((i) =>
    ['mod', 'world', 'shaderpack', 'resourcepack', 'datapack', 'cover'].includes(i.kind)
    || (i.kind === 'skin_or_cover' && imageModes[i.filePath] === 'cover')
  );
  const actionable = items.filter((i) => i.kind !== 'unknown');

  useEffect(() => {
    if (!hasDatapack || !targetVersionId || !settings.minecraftRoot) {
      setSaves([]);
      setTargetSaveName('');
      return;
    }
    let live = true;
    void api.instances
      .listSaves({ minecraftRoot: settings.minecraftRoot, versionId: targetVersionId })
      .then((list) => {
        if (!live) return;
        setSaves(list);
        setTargetSaveName((prev) => (prev && list.some((s) => s.saveName === prev) ? prev : (list[0]?.saveName ?? '')));
      })
      .catch(() => { if (live) setSaves([]); });
    return () => { live = false; };
  }, [api, hasDatapack, targetVersionId, settings.minecraftRoot]);

  async function installAll() {
    if (!actionable.length) {
      onClose();
      return;
    }
    if (!settings.minecraftRoot) {
      onNotify('请先在设置中选择游戏目录');
      return;
    }
    if (needsInstance && !targetVersionId) {
      onNotify('当前还没有实例，请先安装一个游戏版本或直接导入整合包');
      return;
    }

    setInstalling(true);
    let okCount = 0;
    let packStarted = 0;
    const errors: string[] = [];

    try {
      const mods = actionable.filter((i) => i.kind === 'mod').map((i) => i.filePath);
      const shaders = actionable.filter((i) => i.kind === 'shaderpack').map((i) => i.filePath);
      const resourcepacks = actionable.filter((i) => i.kind === 'resourcepack').map((i) => i.filePath);

      if (mods.length && api.instances.importLocalFiles) {
        const res = await api.instances.importLocalFiles({
          minecraftRoot: settings.minecraftRoot,
          versionId: targetVersionId,
          kind: 'mods',
          filePaths: mods
        });
        okCount += res.imported.length;
        for (const s of res.skipped) errors.push(`${s.fileName}: ${s.reason}`);
      }

      if (shaders.length && api.instances.importLocalFiles) {
        const res = await api.instances.importLocalFiles({
          minecraftRoot: settings.minecraftRoot,
          versionId: targetVersionId,
          kind: 'shaderpacks',
          filePaths: shaders
        });
        okCount += res.imported.length;
        for (const s of res.skipped) errors.push(`${s.fileName}: ${s.reason}`);
      }

      if (resourcepacks.length && api.instances.importLocalFiles) {
        const res = await api.instances.importLocalFiles({
          minecraftRoot: settings.minecraftRoot,
          versionId: targetVersionId,
          kind: 'resourcepacks',
          filePaths: resourcepacks
        });
        okCount += res.imported.length;
        for (const s of res.skipped) errors.push(`${s.fileName}: ${s.reason}`);
      }

      for (const world of actionable.filter((i) => i.kind === 'world')) {
        if (!api.instances.importWorldZip) continue;
        try {
          await api.instances.importWorldZip({
            minecraftRoot: settings.minecraftRoot,
            versionId: targetVersionId,
            zipPath: world.filePath,
            worldName: world.suggestedName
          });
          okCount += 1;
        } catch (error) {
          errors.push(`${world.fileName}: ${formatErrorMessage(error, '导入地图失败')}`);
        }
      }

      for (const dp of actionable.filter((i) => i.kind === 'datapack')) {
        if (!api.instances.importLocalDatapack) continue;
        if (!targetSaveName) {
          errors.push(`${dp.fileName}: 目标实例没有可用存档，请先进入游戏创建一个世界`);
          continue;
        }
        try {
          await api.instances.importLocalDatapack({
            minecraftRoot: settings.minecraftRoot,
            versionId: targetVersionId,
            saveName: targetSaveName,
            filePath: dp.filePath
          });
          okCount += 1;
        } catch (error) {
          errors.push(`${dp.fileName}: ${formatErrorMessage(error, '导入数据包失败')}`);
        }
      }

      const modpacks = actionable.filter((i) => i.kind === 'modpack');
      if (modpacks.length > 0) {
        const firstPack = modpacks[0]!;
        try {
          const inspected = await api.content.inspectPack({ archivePath: firstPack.filePath });
          const fallbackId = sanitizeInstanceId(inspected.name, `modpack-${Date.now().toString(36).slice(-4)}`);
          const chosenId = sanitizeInstanceId(packNames[firstPack.filePath] || fallbackId, fallbackId);
          const snap = await api.content.importPack({
            archivePath: firstPack.filePath,
            minecraftRoot: settings.minecraftRoot,
            instanceId: chosenId,
            includeOptional
          });
          onPackInstallStarted(snap);
          packStarted += 1;
        } catch (error) {
          errors.push(`${firstPack.fileName}: ${formatErrorMessage(error, '导入整合包失败')}`);
        }
        if (modpacks.length > 1) {
          errors.push(`其余 ${modpacks.length - 1} 个整合包请待当前整合包导入完成后再拖入`);
        }
      }

      let skinUpdated = false;
      let coverUpdated = false;
      for (const img of actionable.filter((i) => i.kind === 'skin_or_cover' || i.kind === 'cover')) {
        const mode = img.kind === 'cover' ? 'cover' : (imageModes[img.filePath] ?? 'cover');
        if (mode === 'skin') {
          if (!api.skins?.setOffline || !activeOfflineAccount) {
            errors.push(`${img.fileName}: 请先在账号抽屉创建或切换到一个离线账号后再设置皮肤`);
            continue;
          }
          try {
            await api.skins.setOffline({ accountId: activeOfflineAccount.id, sourcePngPath: img.filePath });
            skinUpdated = true;
            okCount += 1;
          } catch (error) {
            errors.push(`${img.fileName}: ${formatErrorMessage(error, '设置离线皮肤失败')}`);
          }
        } else {
          if (!api.instances.setCover || !targetVersionId) {
            errors.push(`${img.fileName}: 未选择目标实例`);
            continue;
          }
          try {
            await api.instances.setCover({ versionId: targetVersionId, sourceImagePath: img.filePath });
            coverUpdated = true;
            okCount += 1;
          } catch (error) {
            errors.push(`${img.fileName}: ${formatErrorMessage(error, '设置实例封面失败')}`);
          }
        }
      }

      for (const backup of actionable.filter((i) => i.kind === 'config_backup')) {
        if (!api.launcher.importConfigBundle) continue;
        try {
          await api.launcher.importConfigBundle({ bundlePath: backup.filePath });
          okCount += 1;
        } catch (error) {
          errors.push(`${backup.fileName}: ${formatErrorMessage(error, '恢复配置备份失败')}`);
        }
      }

      if (skinUpdated) await onSkinChanged?.();
      if (coverUpdated) await onCoverChanged?.();
      await onRefresh();
      const parts: string[] = [];
      if (okCount > 0) parts.push(`已安装 ${okCount} 项内容`);
      if (packStarted > 0) parts.push(`已开始导入 ${packStarted} 个整合包（顶部查看进度）`);
      if (errors.length > 0) parts.push(`${errors.length} 项失败（${errors[0]}）`);
      onNotify(parts.join('，') || '已完成处理');
      onClose();
    } catch (error) {
      onNotify(formatErrorMessage(error, '拖入安装失败'));
    } finally {
      setInstalling(false);
    }
  }

  return (
    <div className="cd-modal-backdrop" role="dialog" aria-modal="true" aria-label="智能识别拖入文件" onClick={() => !installing && onClose()}>
      <div className="cd-modal" style={{ maxWidth: 560, width: '92vw' }} onClick={(e) => e.stopPropagation()}>
        <div className="cd-panel-head" style={{ margin: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <UploadSimple size={18} style={{ color: 'var(--accent)' }} />
            <h2 className="cd-section-title">智能识别拖入文件（{items.length}）</h2>
          </div>
          <Button size="sm" variant="ghost" aria-label="关闭" disabled={installing} onClick={onClose}>
            <X size={14} />
          </Button>
        </div>

        <p className="cd-subline" style={{ margin: 0 }}>
          已自动分析文件内部结构并匹配安装方式；整合包会自动创建新实例，模组、地图、光影与材质包会安装到下方选定的实例。
        </p>

        {needsInstance && (
          <div className="cd-grid-2" style={{ gap: 10 }}>
            <label className="cd-field">
              <span>安装到目标实例</span>
              <select
                className="cd-select"
                value={targetVersionId}
                disabled={installing || instances.length === 0}
                onChange={(e) => setTargetVersionId(e.target.value)}
              >
                {instances.length === 0 && <option value="">当前没有可用实例</option>}
                {instances.map((inst) => (
                  <option key={inst.versionId} value={inst.versionId}>
                    {metadata[inst.versionId]?.displayName?.trim() || inst.versionName || inst.versionId}（{inst.minecraftVersion}）
                  </option>
                ))}
              </select>
            </label>
            {hasDatapack && (
              <label className="cd-field">
                <span>数据包目标世界存档</span>
                <select
                  className="cd-select"
                  value={targetSaveName}
                  disabled={installing || saves.length === 0}
                  onChange={(e) => setTargetSaveName(e.target.value)}
                >
                  {saves.length === 0 && <option value="">该实例暂无存档</option>}
                  {saves.map((s) => (
                    <option key={s.saveName} value={s.saveName}>
                      {s.levelName || s.saveName}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}

        <div className="cd-rows" style={{ maxHeight: 280, overflowY: 'auto' }}>
          {items.map((item) => {
            const meta = KIND_META[item.kind];
            return (
              <div key={item.filePath} className="cd-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                    <span className="cd-cell-title truncate" title={item.fileName}>{item.fileName}</span>
                  </div>
                  <div className="cd-cell-sub num">
                    {item.detail} · {formatBytes(item.sizeBytes)}
                  </div>
                </div>
                {item.kind === 'modpack' && (
                  <input
                    className="cd-input code"
                    style={{ width: 170, height: 30 }}
                    aria-label={`整合包新实例 ID ${item.fileName}`}
                    placeholder="新实例文件夹名"
                    value={packNames[item.filePath] ?? ''}
                    disabled={installing}
                    onChange={(e) => setPackNames((prev) => ({ ...prev, [item.filePath]: e.target.value }))}
                  />
                )}
                {item.kind === 'skin_or_cover' && (
                  <Segment
                    label={`选择 ${item.fileName} 用途`}
                    value={imageModes[item.filePath] ?? 'cover'}
                    onChange={(v) => setImageModes((prev) => ({ ...prev, [item.filePath]: v }))}
                    items={[
                      { id: 'skin', label: '离线皮肤' },
                      { id: 'cover', label: '实例封面' }
                    ]}
                  />
                )}
              </div>
            );
          })}
        </div>

        {hasModpack && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={includeOptional}
              disabled={installing}
              onChange={(e) => setIncludeOptional(e.target.checked)}
            />
            <span>同时安装整合包内标记为可选的模组（如优化、光影等）</span>
          </label>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button variant="ghost" disabled={installing} onClick={onClose}>取消</Button>
          <Button
            variant="accent"
            disabled={installing || actionable.length === 0 || (needsInstance && !targetVersionId)}
            onClick={() => void installAll()}
          >
            {installing ? '正在安装…' : `确认安装（${actionable.length} 项）`}
          </Button>
        </div>
      </div>
    </div>
  );
}
