import React, { useEffect, useState } from 'react';
import { MagnifyingGlass } from '@phosphor-icons/react';
import type { GameInstallationSnapshot, GameVersionCatalog } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type { ContentProject } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Badge, Button } from '../components/UiPrimitives.js';

export function DownloadView({
  api,
  settings,
  instances,
  onGameInstallStarted,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  onGameInstallStarted: (snap: GameInstallationSnapshot) => void;
  onNotify: (msg: string) => void;
}) {
  const [subTab, setSubTab] = useState<'game' | 'content'>('game');
  const [catalog, setCatalog] = useState<GameVersionCatalog | null>(null);
  const [mcVersion, setMcVersion] = useState('1.21.4');
  const [loader, setLoader] = useState<'vanilla' | 'fabric' | 'forge' | 'neoforge' | 'quilt'>('fabric');
  const [loaderVersions, setLoaderVersions] = useState<string[]>([]);
  const [loaderVersion, setLoaderVersion] = useState('');
  const [instanceId, setInstanceId] = useState('');

  const [searchQuery, setSearchQuery] = useState('');
  const [provider, setProvider] = useState<'modrinth' | 'curseforge'>('modrinth');
  const [kind, setKind] = useState<'mod' | 'modpack' | 'resourcepack' | 'shader'>('mod');
  const [items, setItems] = useState<ContentProject[]>([]);

  useEffect(() => {
    void api.games.catalog().then((c) => {
      setCatalog(c);
      if (c.latest.release) setMcVersion(c.latest.release);
    }).catch(() => undefined);
  }, [api]);

  useEffect(() => {
    if (loader === 'vanilla' || !mcVersion) {
      setLoaderVersions([]);
      setLoaderVersion('');
      return;
    }
    void api.games.loaders({ minecraftVersion: mcVersion, loader }).then((res) => {
      const list = res.versions.map((v) => v.version);
      setLoaderVersions(list);
      setLoaderVersion(list[0] ?? '');
    }).catch(() => {
      setLoaderVersions([]);
      setLoaderVersion('');
    });
  }, [api, mcVersion, loader]);

  async function installGame() {
    try {
      const snap = await api.games.install({
        minecraftRoot: settings.minecraftRoot,
        instanceId: instanceId.trim() || `${mcVersion}-${loader}`,
        minecraftVersion: mcVersion,
        loader,
        ...(loader !== 'vanilla' && loaderVersion ? { loaderVersion } : {})
      });
      onGameInstallStarted(snap);
      onNotify(`已加入安装队列：${snap.versionId}`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '发起安装失败');
    }
  }

  async function searchResources() {
    try {
      const res = await api.content.search({
        provider,
        query: searchQuery.trim() || 'optimization',
        kind,
        offset: 0
      });
      setItems(res.projects);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : '搜索失败');
    }
  }

  useEffect(() => {
    if (subTab === 'content' && items.length === 0) {
      void searchResources();
    }
  }, [subTab]);

  const releases = (catalog?.versions ?? []).filter((v) => v.type === 'release').slice(0, 40);

  return (
    <div className="cd-view" data-testid="view-download">
      <div className="cd-view-header">
        <div>
          <h1 className="cd-title">下载与安装</h1>
          <p className="cd-subtitle">自动匹配镜像源下载原版游戏、加载器，或搜索 Modrinth / CurseForge 资源。</p>
        </div>
        <div className="cd-tabs">
          <button type="button" className={`cd-tab ${subTab === 'game' ? 'is-active' : ''}`} onClick={() => setSubTab('game')}>
            游戏版本
          </button>
          <button type="button" className={`cd-tab ${subTab === 'content' ? 'is-active' : ''}`} onClick={() => setSubTab('content')}>
            整合包与资源
          </button>
        </div>
      </div>

      {subTab === 'game' ? (
        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="cd-grid-2">
            <label>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginBottom: 6 }}>Minecraft 版本</div>
              <select className="cd-select tabular" value={mcVersion} onChange={(e) => setMcVersion(e.target.value)}>
                {releases.length ? releases.map((v) => (
                  <option key={v.id} value={v.id}>{v.id}</option>
                )) : <option value={mcVersion}>{mcVersion}</option>}
              </select>
            </label>
            <label>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginBottom: 6 }}>模组加载器</div>
              <select className="cd-select" value={loader} onChange={(e) => setLoader(e.target.value as typeof loader)}>
                <option value="vanilla">原版 (Vanilla)</option>
                <option value="fabric">Fabric</option>
                <option value="forge">Forge</option>
                <option value="neoforge">NeoForge</option>
                <option value="quilt">Quilt</option>
              </select>
            </label>
            {loader !== 'vanilla' && (
              <label>
                <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginBottom: 6 }}>加载器版本</div>
                <select className="cd-select tabular" value={loaderVersion} onChange={(e) => setLoaderVersion(e.target.value)}>
                  {loaderVersions.length ? loaderVersions.map((v) => <option key={v} value={v}>{v}</option>) : <option value="">自动获取中…</option>}
                </select>
              </label>
            )}
            <label>
              <div style={{ fontSize: 12.5, color: 'var(--ink-secondary)', marginBottom: 6 }}>实例名称（可选）</div>
              <input className="cd-input" placeholder={`${mcVersion}-${loader}`} value={instanceId} onChange={(e) => setInstanceId(e.target.value)} />
            </label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button variant="primary" onClick={() => void installGame()}>安装到当前目录</Button>
          </div>
        </section>
      ) : (
        <section className="cd-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ position: 'relative', flex: '1 1 220px' }}>
              <MagnifyingGlass size={15} style={{ position: 'absolute', left: 10, top: 9, color: 'var(--ink-muted)' }} />
              <input className="cd-input" style={{ paddingLeft: 32 }} placeholder="搜索模组 / 光影 / 整合包…" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} />
            </div>
            <select className="cd-select" style={{ width: 120 }} value={provider} onChange={(e) => setProvider(e.target.value as 'modrinth' | 'curseforge')}>
              <option value="modrinth">Modrinth</option>
              <option value="curseforge">CurseForge</option>
            </select>
            <select className="cd-select" style={{ width: 110 }} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="mod">模组</option>
              <option value="modpack">整合包</option>
              <option value="resourcepack">资源包</option>
              <option value="shader">光影</option>
            </select>
            <Button variant="primary" onClick={() => void searchResources()}>搜索</Button>
          </div>

          <div className="cd-list">
            {items.map((item) => (
              <div key={`${item.provider}-${item.id}`} className="cd-list-item">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontWeight: 600 }}>{item.chineseTitle || item.title}</span>
                    <Badge>{item.provider}</Badge>
                  </div>
                  <div className="cd-truncate" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{item.description}</div>
                </div>
                <Button
                  size="sm"
                  disabled={instances.length === 0}
                  onClick={() => onNotify(`请在“实例 → 内容管理”确认目标版本后安装 ${item.title}`)}
                >
                  安装
                </Button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
