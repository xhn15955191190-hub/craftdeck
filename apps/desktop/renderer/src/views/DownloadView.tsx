import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { MagnifyingGlass } from '@phosphor-icons/react';
import type { GameInstallationSnapshot, GameVersionCatalog } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type { ContentKind, ContentProject, ContentTaskSnapshot } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Badge, Button, Segment, Tabs } from '../components/UiPrimitives.js';
import { formatErrorMessage } from '../errors.js';
import { formatCount, formatIsoDate, loaderLabel, shortPath } from '../format.js';

type Loader = 'vanilla' | 'fabric' | 'forge' | 'neoforge' | 'quilt';
type SearchKind = 'mod' | 'modpack' | 'shader' | 'resourcepack';

const KIND_LABELS: Record<SearchKind, string> = {
  mod: '模组',
  modpack: '整合包',
  shader: '光影',
  resourcepack: '材质包'
};

const KIND_PLACEHOLDERS: Record<SearchKind, string> = {
  mod: '搜索模组（支持中文，如 钠、机械动力）',
  modpack: '搜索整合包（支持中文，如 优化、冒险）',
  shader: '搜索光影（支持中文，如 互补、BSL、低配）',
  resourcepack: '搜索材质包（支持中文，如 动画、高清、暗黑）'
};

// Renderer-side memory cache so switching tabs is instant with zero reload flicker
let cachedCatalog: GameVersionCatalog | null = null;
const cachedLoaders = new Map<string, string[]>();
const cachedSearches = new Map<string, ContentProject[]>();

export function DownloadView({
  api,
  settings,
  instances,
  onGameInstallStarted,
  onContentInstallStarted,
  onPackInstallStarted,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  onGameInstallStarted: (snap: GameInstallationSnapshot) => void;
  onContentInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onPackInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onNotify: (msg: string) => void;
}) {
  const [tab, setTab] = useState<'game' | 'content'>('game');
  const [catalog, setCatalog] = useState<GameVersionCatalog | null>(cachedCatalog);
  const [loadingCatalog, setLoadingCatalog] = useState(!cachedCatalog);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [channel, setChannel] = useState<'release' | 'snapshot'>('release');
  const [mcVersion, setMcVersion] = useState(cachedCatalog?.latest.release ?? '');
  const [loader, setLoader] = useState<Loader>('fabric');
  const initialLoaderKey = cachedCatalog?.latest.release ? `${cachedCatalog.latest.release}:fabric` : '';
  const [loaderVersions, setLoaderVersions] = useState<string[]>(initialLoaderKey ? cachedLoaders.get(initialLoaderKey) ?? [] : []);
  const [loadingLoaders, setLoadingLoaders] = useState(false);
  const [loaderVersion, setLoaderVersion] = useState(initialLoaderKey ? (cachedLoaders.get(initialLoaderKey)?.[0] ?? '') : '');
  const [instanceName, setInstanceName] = useState('');
  const [installing, setInstalling] = useState(false);

  const [query, setQuery] = useState('');
  const [provider, setProvider] = useState<'modrinth' | 'curseforge'>('modrinth');
  const [kind, setKind] = useState<SearchKind>('mod');
  const [results, setResults] = useState<ContentProject[]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const target = instances.find((i) => i.versionId === settings.selectedVersionId) ?? instances[0];

  const loadCatalog = useCallback((force = false) => {
    if (!force && cachedCatalog) {
      setCatalog(cachedCatalog);
      setMcVersion((v) => v || cachedCatalog!.latest.release);
      setLoadingCatalog(false);
      return;
    }
    setLoadingCatalog(true);
    setCatalogError(null);
    void api.games.catalog().then((c) => {
      cachedCatalog = c;
      setCatalog(c);
      setMcVersion((v) => v || c.latest.release);
    }).catch((error) => {
      setCatalogError(formatErrorMessage(error, '无法获取版本列表，请检查网络连接或切换下载源。'));
    }).finally(() => {
      setLoadingCatalog(false);
    });
  }, [api]);

  useEffect(() => {
    loadCatalog(false);
  }, [loadCatalog]);

  useEffect(() => {
    if (loader === 'vanilla' || !mcVersion) {
      setLoaderVersions([]);
      setLoaderVersion('');
      setLoadingLoaders(false);
      return;
    }
    const cacheKey = `${mcVersion}:${loader}`;
    const hit = cachedLoaders.get(cacheKey);
    if (hit) {
      setLoaderVersions(hit);
      setLoaderVersion(hit[0] ?? '');
      setLoadingLoaders(false);
      return;
    }
    let live = true;
    setLoadingLoaders(true);
    void api.games.loaders({ minecraftVersion: mcVersion, loader }).then((res) => {
      if (!live) return;
      const list = res.versions.map((v) => v.version);
      cachedLoaders.set(cacheKey, list);
      setLoaderVersions(list);
      setLoaderVersion(list[0] ?? '');
    }).catch(() => {
      if (!live) return;
      setLoaderVersions([]);
      setLoaderVersion('');
    }).finally(() => {
      if (live) setLoadingLoaders(false);
    });
    return () => { live = false; };
  }, [api, mcVersion, loader]);

  const versions = useMemo(
    () => (catalog?.versions ?? []).filter((v) => (channel === 'release' ? v.type === 'release' : v.type === 'snapshot')).slice(0, 60),
    [catalog, channel]
  );

  const defaultName = `${mcVersion}${loader === 'vanilla' ? '' : `-${loader}`}`;

  async function installGame() {
    if (!settings.minecraftRoot) {
      onNotify('请先在设置中选择游戏目录');
      return;
    }
    setInstalling(true);
    try {
      const snap = await api.games.install({
        minecraftRoot: settings.minecraftRoot,
        instanceId: instanceName.trim() || defaultName,
        minecraftVersion: mcVersion,
        loader,
        ...(loader !== 'vanilla' && loaderVersion ? { loaderVersion } : {})
      });
      onGameInstallStarted(snap);
      onNotify(`开始安装 ${snap.request.instanceId}，进度显示在顶部`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '没能开始安装'));
    } finally {
      setInstalling(false);
    }
  }

  const runSearch = useCallback(async (opts?: { kind?: SearchKind; provider?: 'modrinth' | 'curseforge'; force?: boolean }) => {
    const activeKind = opts?.kind ?? kind;
    const activeProvider = opts?.provider ?? provider;
    const cleanQuery = query.trim();
    const key = [
      activeProvider,
      activeKind,
      cleanQuery.toLowerCase(),
      target && activeKind !== 'modpack' ? target.minecraftVersion : '',
      target && activeKind === 'mod' && target.loaderType !== 'unknown' ? target.loaderType : ''
    ].join('|');

    if (!opts?.force && cachedSearches.has(key)) {
      setResults(cachedSearches.get(key)!);
      setSearchError(null);
      setSearched(true);
      return;
    }

    setSearching(true);
    setSearchError(null);
    try {
      const res = await api.content.search({
        provider: activeProvider,
        kind: activeKind,
        query: cleanQuery,
        ...(target && activeKind !== 'modpack' ? { minecraftVersion: target.minecraftVersion } : {}),
        ...(target && activeKind === 'mod' && target.loaderType !== 'unknown' ? { loader: target.loaderType } : {}),
        offset: 0
      });
      cachedSearches.set(key, res.projects);
      setResults(res.projects);
      setSearched(true);
    } catch (error) {
      const msg = formatErrorMessage(error, '搜索失败，请检查网络');
      setSearchError(msg);
      setResults([]);
      setSearched(true);
      onNotify(msg);
    } finally {
      setSearching(false);
    }
  }, [api, kind, provider, query, target, onNotify]);

  useEffect(() => {
    if (tab === 'content' && !searched && !searching) void runSearch();
  }, [tab, searched, searching, runSearch]);

  async function installProject(project: ContentProject) {
    if (project.kind === 'modpack') {
      if (!settings.minecraftRoot) {
        onNotify('请先在设置中选择游戏目录');
        return;
      }
      try {
        const versionsForPack = await api.content.versions({
          provider: project.provider,
          projectId: project.id,
          kind: 'modpack'
        });
        const pick = versionsForPack[0];
        if (!pick) {
          onNotify(`${project.chineseTitle || project.title} 暂无可下载的整合包版本`);
          return;
        }
        const safeId = project.slug.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 48) || project.id;
        const task = await api.content.installPack({
          minecraftRoot: settings.minecraftRoot,
          instanceId: safeId,
          provider: project.provider,
          projectId: project.id,
          versionId: pick.id
        });
        onPackInstallStarted?.(task);
        onNotify(`开始安装整合包 ${project.chineseTitle || project.title}，进度显示在顶部`);
      } catch (error) {
        onNotify(formatErrorMessage(error, '整合包安装失败'));
      }
      return;
    }

    if (!target) {
      onNotify('先安装一个游戏实例');
      return;
    }
    try {
      const location = await api.content.location({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
      const loaderKey = location.loader as Loader;
      const versionsForTarget = await api.content.versions({
        provider: project.provider,
        projectId: project.id,
        kind: project.kind,
        minecraftVersion: location.minecraftVersion,
        ...(project.kind === 'mod' ? { loader: loaderKey } : {})
      });
      const pick = versionsForTarget[0];
      if (!pick) {
        onNotify(`${project.chineseTitle || project.title} 没有适配 ${location.minecraftVersion} ${loaderLabel(loaderKey)} 的版本`);
        return;
      }
      const task = await api.content.install({
        gameDir: location.gameDir,
        provider: project.provider,
        projectId: project.id,
        versionId: pick.id,
        minecraftVersion: location.minecraftVersion,
        loader: loaderKey,
        kind: project.kind as Exclude<ContentKind, 'modpack'>
      });
      onContentInstallStarted?.(task);
      onNotify(`正在把 ${project.chineseTitle || project.title} 装进 ${target.versionName || target.versionId}`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '安装失败'));
    }
  }

  return (
    <div className="cd-view" data-testid="view-download">
      <div className="cd-title-row">
        <div>
          <h1 className="cd-title">下载</h1>
          <p className="cd-subline">
            {tab === 'game'
              ? '新建实例：选一个 Minecraft 版本，再选加载器。'
              : kind === 'modpack'
                ? '整合包会安装为一个独立实例，支持中文搜索与简介汉化。'
                : target
                  ? `按当前实例 ${target.versionName || target.versionId}（${loaderLabel(target.loaderType)} ${target.minecraftVersion}）过滤，支持中文搜索与简介汉化。`
                  : '先安装一个实例，再为它添加模组、光影或材质包。'}
          </p>
        </div>
      </div>

      <Tabs
        label="下载类型"
        value={tab}
        onChange={setTab}
        items={[
          { id: 'game', label: '游戏版本' },
          { id: 'content', label: '模组与资源' }
        ]}
      />

      {tab === 'game' ? (
        <div className="cd-grid-wide">
          <section className="cd-panel" aria-labelledby="versions-title">
            <div className="cd-panel-head">
              <h2 className="cd-section-title" id="versions-title">Minecraft 版本</h2>
              <Segment
                label="版本类型"
                value={channel}
                onChange={setChannel}
                items={[{ id: 'release', label: '正式版' }, { id: 'snapshot', label: '快照' }]}
              />
            </div>
            {catalogError ? (
              <div className="cd-empty" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <span>{catalogError}</span>
                <Button size="sm" onClick={() => loadCatalog(true)}>重试</Button>
              </div>
            ) : (
              <div style={{ maxHeight: 380, overflowY: 'auto' }}>
                <table className="cd-table">
                  <thead>
                    <tr>
                      <th>版本</th>
                      <th className="num">发布日期</th>
                    </tr>
                  </thead>
                  <tbody>
                    {versions.map((v) => (
                      <tr
                        key={v.id}
                        className={`is-clickable ${v.id === mcVersion ? 'is-selected' : ''}`}
                        tabIndex={0}
                        aria-selected={v.id === mcVersion}
                        onClick={() => setMcVersion(v.id)}
                        onKeyDown={(e) => { if (e.key === 'Enter') setMcVersion(v.id); }}
                      >
                        <td>
                          <span className="cd-cell-title num">{v.id}</span>
                          {v.id === catalog?.latest.release && <span className="faint" style={{ marginLeft: 8 }}>最新</span>}
                        </td>
                        <td className="num muted">{formatIsoDate(v.releaseTime)}</td>
                      </tr>
                    ))}
                    {versions.length === 0 && (
                      <tr><td colSpan={2}><span className="muted">{loadingCatalog ? '正在读取版本列表…' : '没有这一类版本。'}</span></td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="cd-panel" aria-labelledby="install-title" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <h2 className="cd-section-title num" id="install-title">安装 {mcVersion || '…'}</h2>
            <label className="cd-field">
              <span>加载器</span>
              <select className="cd-select" value={loader} onChange={(e) => setLoader(e.target.value as Loader)}>
                <option value="vanilla">原版（不装模组）</option>
                <option value="fabric">Fabric</option>
                <option value="forge">Forge</option>
                <option value="neoforge">NeoForge</option>
                <option value="quilt">Quilt</option>
              </select>
            </label>
            {loader !== 'vanilla' && (
              <label className="cd-field">
                <span>{loaderLabel(loader)} 版本</span>
                <select className="cd-select num" value={loaderVersion} onChange={(e) => setLoaderVersion(e.target.value)} disabled={loadingLoaders || !loaderVersions.length}>
                  {loadingLoaders
                    ? <option value="">正在获取可用版本…</option>
                    : loaderVersions.length
                      ? loaderVersions.map((v, i) => <option key={v} value={v}>{v}{i === 0 ? '（推荐）' : ''}</option>)
                      : <option value="">{mcVersion ? `暂无支持 ${mcVersion} 的版本` : '先选择游戏版本'}</option>}
                </select>
              </label>
            )}
            <label className="cd-field">
              <span>实例名称</span>
              <input className="cd-input" placeholder={defaultName} value={instanceName} onChange={(e) => setInstanceName(e.target.value)} />
            </label>
            <div className="cd-kv" style={{ padding: 0 }}>
              <dt className="muted">安装到</dt>
              <dd className="truncate" title={settings.minecraftRoot}>{shortPath(settings.minecraftRoot, 2) || '未设置游戏目录'}</dd>
            </div>
            <Button
              variant="primary"
              disabled={installing || !mcVersion || !settings.minecraftRoot || (loader !== 'vanilla' && !loaderVersion)}
              onClick={() => void installGame()}
            >
              {installing ? '正在提交…' : '安装'}
            </Button>
          </section>
        </div>
      ) : (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <form
            className="cd-panel-head"
            style={{ margin: 0, flexWrap: 'wrap', justifyContent: 'flex-start' }}
            onSubmit={(e) => { e.preventDefault(); void runSearch({ force: true }); }}
          >
            <label className="cd-search" style={{ width: 320 }}>
              <MagnifyingGlass size={14} />
              <input
                className="cd-input"
                aria-label="搜索资源"
                placeholder={KIND_PLACEHOLDERS[kind]}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <Segment
              label="资源类型"
              value={kind}
              onChange={(next) => { setKind(next); void runSearch({ kind: next }); }}
              items={(Object.keys(KIND_LABELS) as SearchKind[]).map((id) => ({ id, label: KIND_LABELS[id] }))}
            />
            <select
              className="cd-select"
              style={{ width: 128, height: 34 }}
              aria-label="来源"
              value={provider}
              onChange={(e) => {
                const next = e.target.value as 'modrinth' | 'curseforge';
                setProvider(next);
                void runSearch({ provider: next });
              }}
            >
              <option value="modrinth">Modrinth</option>
              <option value="curseforge">CurseForge</option>
            </select>
            <Button type="submit" variant="primary" disabled={searching}>{searching ? '搜索中…' : '搜索'}</Button>
          </form>

          {searchError ? (
            <div className="cd-empty" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span>{searchError}</span>
              <Button size="sm" onClick={() => void runSearch({ force: true })}>重试</Button>
            </div>
          ) : results.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>
              {searching ? '正在搜索并加载中文简介…' : searched ? `没有找到符合条件的${KIND_LABELS[kind]}，换个关键词试试。` : '输入关键词后按回车搜索。'}
            </p>
          ) : (
            <table className="cd-table">
              <colgroup>
                <col style={{ width: '62%' }} />
                <col style={{ width: '14%' }} />
                <col style={{ width: '14%' }} />
                <col style={{ width: '10%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>来源</th>
                  <th className="num">下载量</th>
                  <th aria-label="操作" />
                </tr>
              </thead>
              <tbody>
                {results.map((p) => {
                  const desc = p.chineseDescription || p.description;
                  return (
                    <tr key={`${p.provider}-${p.id}`}>
                      <td>
                        <div className="cd-cell-title truncate" title={p.chineseTitle ? `${p.chineseTitle} (${p.title})` : p.title}>
                          {p.chineseTitle ? (
                            <>
                              {p.chineseTitle}{' '}
                              <span className="muted" style={{ fontWeight: 400 }}>{p.title}</span>
                            </>
                          ) : p.title}
                        </div>
                        <div className="cd-cell-sub truncate" title={p.description}>
                          {desc}
                        </div>
                      </td>
                      <td><Badge>{p.provider === 'modrinth' ? 'Modrinth' : 'CurseForge'}</Badge></td>
                      <td className="num muted">{formatCount(p.downloads)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <button type="button" className="cd-text-action" onClick={() => void installProject(p)}>安装</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
