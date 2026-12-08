import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CaretRight, Check, MagnifyingGlass, Sparkle } from '@phosphor-icons/react';
import type { GameInstallationSnapshot, GameVersionCatalog } from '../../../../../src/desktop/gameInstallationSchemas.js';
import type {
  ContentKind,
  ContentProject,
  ContentSearchProvider,
  ContentTaskSnapshot
} from '../../../../../src/desktop/launcherContentSchemas.js';
import { pickRecommendedContentVersion } from '../../../../../src/launcher/content/contentVersionPicker.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi, SaveEntry } from '../api/launcherApi.js';
import { Badge, Button, Segment, Tabs } from '../components/UiPrimitives.js';
import { useSpotlight } from '../components/MotionPrimitives.js';
import { formatErrorMessage } from '../errors.js';
import { formatCount, formatIsoDate, loaderLabel, sanitizeInstanceId, shortPath } from '../format.js';
import type { QueuedContentInstall } from '../hooks/useCraftDeck.js';
import { ContentDetailView } from './ContentDetailView.js';
import { cachedSearches, clearDownloadViewCaches, type CachedSearchPage } from './downloadSearchCache.js';

export { clearDownloadViewCaches };

type Loader = 'vanilla' | 'fabric' | 'forge' | 'neoforge' | 'quilt';
export type SearchKind = 'mod' | 'modpack' | 'shader' | 'resourcepack' | 'datapack';
type SearchSort = 'downloads' | 'updated' | 'newest';

type OptimizationPresetMod = {
  projectId: string;
  label: string;
  desc: string;
  loaders: Array<'fabric' | 'neoforge' | 'quilt' | 'forge'>;
  defaultChecked?: boolean;
};

const OPTIMIZATION_PRESETS: OptimizationPresetMod[] = [
  { projectId: 'sodium', label: '钠 (Sodium)', desc: '渲染引擎重构，帧率翻倍', loaders: ['fabric', 'neoforge', 'quilt'], defaultChecked: true },
  { projectId: 'lithium', label: '锂 (Lithium)', desc: '游戏逻辑与服务端性能优化', loaders: ['fabric', 'neoforge', 'quilt'], defaultChecked: true },
  { projectId: 'embeddium', label: 'Embeddium', desc: 'Forge 平台钠移植渲染优化', loaders: ['forge'], defaultChecked: true },
  { projectId: 'ferrite-core', label: '铁氧体核心 (FerriteCore)', desc: '显著降低内存占用', loaders: ['fabric', 'neoforge', 'quilt', 'forge'], defaultChecked: true },
  { projectId: 'entityculling', label: '实体剔除 (EntityCulling)', desc: '跳过被遮挡的实体渲染', loaders: ['fabric', 'neoforge', 'quilt', 'forge'], defaultChecked: true },
  { projectId: 'immediatelyfast', label: '立即加速 (ImmediatelyFast)', desc: '优化文字、方块实体与界面渲染', loaders: ['fabric', 'neoforge', 'quilt'], defaultChecked: true },
  { projectId: 'modernfix', label: '现代修复 (ModernFix)', desc: '大幅加快启动并减少内存消耗', loaders: ['forge'], defaultChecked: true },
  { projectId: 'iris', label: '鸢尾花 (Iris Shaders)', desc: '光影加载器（兼容钠）', loaders: ['fabric', 'neoforge', 'quilt'], defaultChecked: false },
  { projectId: 'oculus', label: 'Oculus', desc: 'Forge 平台光影加载器', loaders: ['forge'], defaultChecked: false },
  { projectId: 'modmenu', label: '模组菜单 (Mod Menu)', desc: '在游戏内查看与配置模组', loaders: ['fabric', 'quilt'], defaultChecked: true }
];

const MOD_CATEGORIES: Array<{ id: string; label: string }> = [
  { id: '', label: '全部' },
  { id: 'optimization', label: '优化' },
  { id: 'technology', label: '科技' },
  { id: 'magic', label: '魔法' },
  { id: 'adventure', label: '冒险' },
  { id: 'decoration', label: '装饰' },
  { id: 'utility', label: '实用' },
  { id: 'library', label: '前置库' }
];

const VISUAL_CATEGORIES: Array<{ id: string; label: string }> = [
  { id: '', label: '全部' },
  { id: 'realistic', label: '写实' },
  { id: 'vanilla-like', label: '原版风格' },
  { id: 'fantasy', label: '奇幻' },
  { id: 'optimization', label: '性能优化' }
];

const KIND_LABELS: Record<SearchKind, string> = {
  mod: '模组',
  modpack: '整合包',
  shader: '光影',
  resourcepack: '材质包',
  datapack: '数据包'
};

const KIND_PLACEHOLDERS: Record<SearchKind, string> = {
  mod: '搜索模组（支持中文，如 钠、机械动力）',
  modpack: '搜索整合包（支持中文，如 优化、冒险）',
  shader: '搜索光影（支持中文，如 互补、BSL、低配）',
  resourcepack: '搜索材质包（支持中文，如 动画、高清、暗黑）',
  datapack: '搜索数据包（如 Terralith、Tectonic、世界生成）'
};

// Renderer-side memory cache so switching tabs is instant with zero reload flicker
let cachedCatalog: GameVersionCatalog | null = null;
let rememberedDownloadTab: 'game' | 'content' | null = null;
const cachedLoaders = new Map<string, string[]>();

function instanceLabel(item: LauncherVersionInfo, metadata?: Record<string, InstanceMetadata>): string {
  return metadata?.[item.versionId]?.displayName?.trim() || item.versionName || item.versionId;
}

export function DownloadView({
  api,
  settings,
  instances,
  metadata,
  contentInstallStatus,
  contentCompletedSeq = 0,
  queuedContentItems = [],
  activeContentQueueItem = null,
  onEnqueueContentInstall,
  onOpenInstanceContent,
  initialTab,
  initialKind,
  onGameInstallStarted,
  onContentInstallStarted,
  onPackInstallStarted,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instances: LauncherVersionInfo[];
  metadata?: Record<string, InstanceMetadata>;
  contentInstallStatus?: ContentTaskSnapshot['status'];
  contentCompletedSeq?: number;
  queuedContentItems?: QueuedContentInstall[];
  activeContentQueueItem?: QueuedContentInstall | null;
  onEnqueueContentInstall?: (item: QueuedContentInstall) => 'started' | 'queued' | 'duplicate';
  onOpenInstanceContent?: (versionId: string) => void;
  initialTab?: 'game' | 'content';
  initialKind?: SearchKind;
  onGameInstallStarted: (snap: GameInstallationSnapshot) => void;
  onContentInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onPackInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onNotify: (msg: string) => void;
}) {
  const [tab, setTab] = useState<'game' | 'content'>(() => initialTab ?? rememberedDownloadTab ?? 'game');
  const [catalog, setCatalog] = useState<GameVersionCatalog | null>(cachedCatalog);
  const [loadingCatalog, setLoadingCatalog] = useState(!cachedCatalog);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [channel, setChannel] = useState<'release' | 'snapshot'>('release');
  const [versionQuery, setVersionQuery] = useState('');
  const [mcVersion, setMcVersion] = useState(cachedCatalog?.latest.release ?? '');
  const [loader, setLoader] = useState<Loader>('fabric');
  const initialLoaderKey = cachedCatalog?.latest.release ? `${cachedCatalog.latest.release}:fabric` : '';
  const [loaderVersions, setLoaderVersions] = useState<string[]>(initialLoaderKey ? cachedLoaders.get(initialLoaderKey) ?? [] : []);
  const [loadingLoaders, setLoadingLoaders] = useState(false);
  const [loaderVersion, setLoaderVersion] = useState(initialLoaderKey ? (cachedLoaders.get(initialLoaderKey)?.[0] ?? '') : '');
  const [instanceName, setInstanceName] = useState('');
  const [installing, setInstalling] = useState(false);

  const [targetId, setTargetId] = useState(settings.selectedVersionId || instances[0]?.versionId || '');
  const [query, setQuery] = useState('');
  const [provider, setProvider] = useState<ContentSearchProvider>('modrinth');
  const [kind, setKind] = useState<SearchKind>(initialKind ?? 'mod');
  const [sortBy, setSortBy] = useState<SearchSort>('downloads');
  const [category, setCategory] = useState('');
  const [strictVersionFilter, setStrictVersionFilter] = useState(false);
  const [pageState, setPageState] = useState<CachedSearchPage>({ projects: [], total: 0 });
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [installedKeys, setInstalledKeys] = useState<Set<string>>(new Set());
  const [resolvingKeys, setResolvingKeys] = useState<Set<string>>(new Set());
  const [hasShaderLoader, setHasShaderLoader] = useState<boolean | null>(null);
  const [installingShaderLoader, setInstallingShaderLoader] = useState(false);
  const [targetSaves, setTargetSaves] = useState<SaveEntry[]>([]);
  const [targetWorldName, setTargetWorldName] = useState('');
  const [presetOpen, setPresetOpen] = useState(false);
  const resSpotlight = useSpotlight();
  const [selectedPresets, setSelectedPresets] = useState<string[]>(() =>
    OPTIMIZATION_PRESETS.filter((p) => p.defaultChecked).map((p) => p.projectId)
  );
  const [installingPresets, setInstallingPresets] = useState(false);
  const [selectedProject, setSelectedProject] = useState<ContentProject | null>(null);
  const [brokenIcons, setBrokenIcons] = useState<Set<string>>(new Set());
  const searchSeqRef = useRef(0);
  const prevSelectedVersionRef = useRef(settings.selectedVersionId);

  useEffect(() => {
    rememberedDownloadTab = tab;
  }, [tab]);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (initialKind) {
      setKind(initialKind);
      setCategory('');
      setSelectedProject(null);
      setSearched(false);
    }
  }, [initialKind]);

  // Keep Download target instance synchronized when the user switches selectedVersionId (e.g. via Sidebar or Ctrl+K)
  useEffect(() => {
    const selectedChanged = settings.selectedVersionId !== prevSelectedVersionRef.current;
    prevSelectedVersionRef.current = settings.selectedVersionId;
    if (selectedChanged && settings.selectedVersionId && instances.some((i) => i.versionId === settings.selectedVersionId)) {
      if (targetId !== settings.selectedVersionId) {
        setTargetId(settings.selectedVersionId);
        if (tab === 'content') setSearched(false);
      }
      return;
    }
    if (!targetId || !instances.some((i) => i.versionId === targetId)) {
      const nextId = settings.selectedVersionId || instances[0]?.versionId || '';
      if (nextId !== targetId) {
        setTargetId(nextId);
        if (tab === 'content') setSearched(false);
      }
    }
  }, [instances, settings.selectedVersionId, targetId, tab]);

  const target = instances.find((i) => i.versionId === targetId) ?? instances[0];
  const isVanillaModSearch = kind === 'mod' && target?.loaderType === 'vanilla';

  // Refresh installed content badges for the active target instance (and whenever a queued install completes)
  useEffect(() => {
    if (tab !== 'content' || !target || !settings.minecraftRoot) {
      setInstalledKeys(new Set());
      setHasShaderLoader(null);
      return;
    }
    let live = true;
    void (async () => {
      try {
        const loc = await api.content.location({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
        const list = await api.content.installed({ gameDir: loc.gameDir });
        if (!live) return;
        setInstalledKeys(new Set(list.map((item) => `${item.provider}:${item.projectId}`)));
      } catch {
        if (live) setInstalledKeys(new Set());
      }
      if (kind === 'shader' && target.loaderType !== 'vanilla') {
        try {
          const { mods } = await api.instances.listMods({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
          if (!live) return;
          const found = mods.some((m) => {
            if (!m.enabled) return false;
            const hay = `${m.fileName} ${m.modId ?? ''} ${m.name ?? ''} ${m.guessedName ?? ''} ${m.metadata?.mods?.[0]?.modId ?? ''}`.toLowerCase();
            return /\b(iris|oculus|optifine)\b/.test(hay) || hay.includes('iris-') || hay.includes('oculus-') || hay.includes('optifine');
          });
          setHasShaderLoader(found);
        } catch {
          if (live) setHasShaderLoader(null);
        }
      } else {
        setHasShaderLoader(null);
      }
      if (kind === 'datapack') {
        try {
          const savesList = await api.instances.listSaves({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
          if (!live) return;
          setTargetSaves(savesList);
          setTargetWorldName((prev) => (savesList.some((s) => s.saveName === prev) ? prev : (savesList[0]?.saveName ?? '')));
        } catch {
          if (live) {
            setTargetSaves([]);
            setTargetWorldName('');
          }
        }
      }
    })();
    return () => { live = false; };
  }, [tab, kind, target, settings.minecraftRoot, api, contentInstallStatus, contentCompletedSeq]);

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

  const versions = useMemo(() => {
    const q = versionQuery.trim().toLowerCase();
    return (catalog?.versions ?? [])
      .filter((v) => (channel === 'release' ? v.type === 'release' : v.type === 'snapshot'))
      .filter((v) => !q || v.id.toLowerCase().includes(q))
      .slice(0, q ? 100 : 80);
  }, [catalog, channel, versionQuery]);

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

  const buildSearchParams = useCallback((
    activeKind: SearchKind,
    activeProvider: ContentSearchProvider,
    activeTarget: LauncherVersionInfo | undefined,
    cleanQuery: string,
    activeSort: SearchSort,
    activeCategory: string,
    activeStrictVersion: boolean
  ) => {
    // Never pass loader='vanilla' to mod searches (Modrinth has no `vanilla` mod category -> 0 hits)
    const loaderFilter =
      activeTarget
      && activeKind === 'mod'
      && activeTarget.loaderType !== 'unknown'
      && activeTarget.loaderType !== 'vanilla'
        ? activeTarget.loaderType
        : undefined;
    // Mods & datapacks filter by MC version; shaders & resourcepacks are cross-version unless user explicitly enables strict filtering
    const shouldFilterMc = activeKind === 'mod' || activeKind === 'datapack' || ((activeKind === 'shader' || activeKind === 'resourcepack') && activeStrictVersion);
    const mcFilter = activeTarget && shouldFilterMc ? activeTarget.minecraftVersion : undefined;
    const key = [
      activeProvider,
      activeKind,
      cleanQuery.toLowerCase(),
      mcFilter ?? '',
      loaderFilter ?? '',
      activeSort,
      activeCategory
    ].join('|');
    return { key, mcFilter, loaderFilter };
  }, []);

  const runSearch = useCallback(async (opts?: {
    kind?: SearchKind;
    provider?: ContentSearchProvider;
    targetOverride?: LauncherVersionInfo;
    sortOverride?: SearchSort;
    categoryOverride?: string;
    strictVersionOverride?: boolean;
    force?: boolean;
    append?: boolean;
  }) => {
    const activeKind = opts?.kind ?? kind;
    const activeProvider = opts?.provider ?? provider;
    const activeTarget = opts?.targetOverride ?? target;
    const activeSort = opts?.sortOverride ?? sortBy;
    const activeCategory = opts?.categoryOverride !== undefined ? opts.categoryOverride : category;
    const activeStrictVersion = opts?.strictVersionOverride !== undefined ? opts.strictVersionOverride : strictVersionFilter;
    const cleanQuery = query.trim();
    const { key, mcFilter, loaderFilter } = buildSearchParams(
      activeKind,
      activeProvider,
      activeTarget,
      cleanQuery,
      activeSort,
      activeCategory,
      activeStrictVersion
    );

    const seq = ++searchSeqRef.current;

    if (!opts?.append && !opts?.force && cachedSearches.has(key)) {
      setPageState(cachedSearches.get(key)!);
      setSearchError(null);
      setSearched(true);
      setSearching(false);
      setLoadingMore(false);
      return;
    }

    if (opts?.append) setLoadingMore(true);
    else setSearching(true);
    setSearchError(null);

    try {
      const res = await api.content.search({
        provider: activeProvider,
        kind: activeKind,
        query: cleanQuery,
        sortBy: activeSort,
        ...(activeCategory ? { category: activeCategory } : {}),
        ...(mcFilter ? { minecraftVersion: mcFilter } : {}),
        ...(loaderFilter ? { loader: loaderFilter } : {}),
        offset: opts?.append ? pageState.projects.length : 0,
        ...(opts?.append && activeProvider === 'all'
          ? {
              modrinthOffset: pageState.modrinthOffset ?? 0,
              curseforgeOffset: pageState.curseforgeOffset ?? 0,
              excludeKeys: pageState.emittedKeys ?? []
            }
          : {})
      });
      if (seq !== searchSeqRef.current) return;
      setPageState((prev) => {
        const mergedProjects = opts?.append
          ? [
              ...prev.projects,
              ...res.projects.filter((p) => !prev.projects.some((ex) => ex.provider === p.provider && ex.id === p.id))
            ]
          : res.projects;
        const next: CachedSearchPage = {
          projects: mergedProjects,
          total: res.total,
          modrinthOffset: res.modrinthOffset,
          curseforgeOffset: res.curseforgeOffset,
          modrinthExhausted: res.modrinthExhausted,
          curseforgeExhausted: res.curseforgeExhausted,
          emittedKeys: opts?.append
            ? [...new Set([...(prev.emittedKeys ?? []), ...(res.emittedKeys ?? [])])]
            : res.emittedKeys
        };
        if (!res.sourceErrors?.length) {
          if (cachedSearches.size >= 40) {
            const oldest = cachedSearches.keys().next().value;
            if (oldest) cachedSearches.delete(oldest);
          }
          cachedSearches.set(key, next);
        }
        return next;
      });
      setSearched(true);
    } catch (error) {
      if (seq !== searchSeqRef.current) return;
      const msg = formatErrorMessage(error, '搜索失败，请检查网络');
      if (!opts?.append) {
        setSearchError(msg);
        setPageState({ projects: [], total: 0 });
        setSearched(true);
      }
      onNotify(msg);
    } finally {
      if (seq === searchSeqRef.current) {
        setSearching(false);
        setLoadingMore(false);
      }
    }
  }, [api, kind, provider, query, target, sortBy, category, strictVersionFilter, pageState, buildSearchParams, onNotify]);

  useEffect(() => {
    if (tab === 'content' && !searched && !searching) void runSearch();
  }, [tab, searched, searching, runSearch]);

  async function installProject(project: ContentProject) {
    const projectKey = `${project.provider}:${project.id}`;
    const displayTitle = project.chineseTitle || project.title;
    if (resolvingKeys.has(projectKey)) return;

    if (project.kind === 'modpack') {
      if (!settings.minecraftRoot) {
        onNotify('请先在设置中选择游戏目录');
        return;
      }
      setResolvingKeys((prev) => new Set(prev).add(projectKey));
      try {
        const versionsForPack = await api.content.versions({
          provider: project.provider,
          projectId: project.id,
          kind: 'modpack'
        });
        const picked = pickRecommendedContentVersion(versionsForPack, { kind: 'modpack' })?.version ?? versionsForPack[0];
        if (!picked) {
          onNotify(`${displayTitle} 暂无可下载的整合包版本`);
          return;
        }
        const safeId = sanitizeInstanceId(project.slug, `pack-${project.id}`);
        const task = await api.content.installPack({
          minecraftRoot: settings.minecraftRoot,
          instanceId: safeId,
          provider: project.provider,
          projectId: project.id,
          versionId: picked.id
        });
        onPackInstallStarted?.(task);
        onNotify(`开始安装整合包 ${displayTitle}，进度显示在顶部`);
      } catch (error) {
        onNotify(formatErrorMessage(error, '整合包安装失败'));
      } finally {
        setResolvingKeys((prev) => { const next = new Set(prev); next.delete(projectKey); return next; });
      }
      return;
    }

    if (!target) {
      onNotify('请先安装一个游戏实例');
      return;
    }
    if (project.kind === 'mod' && target.loaderType === 'vanilla') {
      onNotify('原版实例无法加载模组，请先在上方切换为 Fabric / Forge / NeoForge 实例');
      return;
    }
    if (project.kind === 'datapack' && !targetWorldName) {
      onNotify('数据包需安装到已有世界存档中，请先进入游戏创建一个世界或选择目标存档');
      return;
    }

    setResolvingKeys((prev) => new Set(prev).add(projectKey));
    try {
      const location = await api.content.location({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
      const loaderKey = location.loader as Loader;
      const allowCrossVersion = project.kind === 'shader' || project.kind === 'resourcepack';

      let candidates = await api.content.versions({
        provider: project.provider,
        projectId: project.id,
        kind: project.kind,
        minecraftVersion: location.minecraftVersion,
        ...(project.kind === 'mod' ? { loader: loaderKey } : {})
      });
      if (!candidates.length && allowCrossVersion) {
        candidates = await api.content.versions({
          provider: project.provider,
          projectId: project.id,
          kind: project.kind
        });
      }
      const picked = pickRecommendedContentVersion(candidates, {
        kind: project.kind,
        minecraftVersion: location.minecraftVersion,
        loader: loaderKey
      });
      if (!picked) {
        onNotify(`${displayTitle} 暂无适配 ${location.minecraftVersion} ${project.kind === 'mod' ? loaderLabel(loaderKey) : ''} 的版本`);
        return;
      }

      const installRequest = {
        gameDir: location.gameDir,
        provider: project.provider,
        projectId: project.id,
        versionId: picked.version.id,
        minecraftVersion: location.minecraftVersion,
        loader: loaderKey,
        kind: project.kind as Exclude<ContentKind, 'modpack'>,
        ...(project.kind === 'datapack' && targetWorldName ? { worldName: targetWorldName } : {})
      };
      const targetName = instanceLabel(target, metadata);
      const reqDeps = picked.version.dependencies.filter((d) => d.type === 'required').length;
      const depNote = reqDeps > 0 ? `（自动包含 ${reqDeps} 个前置）` : '';

      if (onEnqueueContentInstall) {
        const outcome = onEnqueueContentInstall({
          key: `${location.gameDir}|${projectKey}`,
          projectKey,
          title: displayTitle,
          targetLabel: targetName,
          request: installRequest
        });
        if (outcome === 'queued') {
          onNotify(`已加入安装队列：${displayTitle}${depNote}`);
        } else if (outcome === 'started') {
          onNotify(`正在把 ${displayTitle}（${picked.version.version}）装进 ${targetName}${depNote}`);
        }
      } else {
        const task = await api.content.install(installRequest);
        onContentInstallStarted?.(task);
        onNotify(`正在把 ${displayTitle}（${picked.version.version}）装进 ${targetName}${depNote}`);
      }
    } catch (error) {
      onNotify(formatErrorMessage(error, '安装失败'));
    } finally {
      setResolvingKeys((prev) => { const next = new Set(prev); next.delete(projectKey); return next; });
    }
  }

  async function installRecommendedShaderLoader() {
    if (!target || target.loaderType === 'vanilla' || installingShaderLoader) return;
    const isForge = target.loaderType === 'forge';
    const loaderProjectId = isForge ? 'oculus' : 'iris';
    const loaderTitle = isForge ? 'Oculus（Forge 光影前置）' : 'Iris Shaders（光影前置）';
    setInstallingShaderLoader(true);
    try {
      const location = await api.content.location({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
      const loaderKey = location.loader as Loader;
      const list = await api.content.versions({
        provider: 'modrinth',
        projectId: loaderProjectId,
        kind: 'mod',
        minecraftVersion: location.minecraftVersion,
        loader: loaderKey
      });
      const picked = pickRecommendedContentVersion(list, {
        kind: 'mod',
        minecraftVersion: location.minecraftVersion,
        loader: loaderKey
      });
      if (!picked) {
        onNotify(`暂未找到适配 ${location.minecraftVersion} ${loaderLabel(loaderKey)} 的 ${loaderTitle}`);
        return;
      }
      const installRequest = {
        gameDir: location.gameDir,
        provider: 'modrinth' as const,
        projectId: loaderProjectId,
        versionId: picked.version.id,
        minecraftVersion: location.minecraftVersion,
        loader: loaderKey,
        kind: 'mod' as const
      };
      const targetName = instanceLabel(target, metadata);
      if (onEnqueueContentInstall) {
        const outcome = onEnqueueContentInstall({
          key: `${location.gameDir}|modrinth:${loaderProjectId}`,
          projectKey: `modrinth:${loaderProjectId}`,
          title: loaderTitle,
          targetLabel: targetName,
          request: installRequest
        });
        onNotify(outcome === 'queued'
          ? `已将 ${loaderTitle} 加入安装队列`
          : `正在自动安装 ${loaderTitle} 及必需前置到 ${targetName}`);
      } else {
        const task = await api.content.install(installRequest);
        onContentInstallStarted?.(task);
        onNotify(`正在安装 ${loaderTitle} 到 ${targetName}`);
      }
    } catch (error) {
      onNotify(formatErrorMessage(error, `安装 ${loaderTitle} 失败`));
    } finally {
      setInstallingShaderLoader(false);
    }
  }

  const availablePresets = useMemo(() => {
    if (!target || target.loaderType === 'vanilla' || target.loaderType === 'unknown') return [];
    const loaderName = target.loaderType as 'fabric' | 'neoforge' | 'quilt' | 'forge';
    return OPTIMIZATION_PRESETS.filter((p) => p.loaders.includes(loaderName));
  }, [target]);

  async function installOptimizationPresets() {
    if (!target || !availablePresets.length || installingPresets) return;
    const chosen = availablePresets.filter((p) => selectedPresets.includes(p.projectId));
    if (!chosen.length) {
      onNotify('请至少勾选一个优化模组');
      return;
    }
    setInstallingPresets(true);
    try {
      const location = await api.content.location({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
      const loaderKey = location.loader as Loader;
      const targetName = instanceLabel(target, metadata);
      let queuedCount = 0;
      let skippedCount = 0;
      for (const preset of chosen) {
        const key = `modrinth:${preset.projectId}`;
        if (installedKeys.has(key)) {
          skippedCount += 1;
          continue;
        }
        try {
          const versionsList = await api.content.versions({
            provider: 'modrinth',
            projectId: preset.projectId,
            kind: 'mod',
            minecraftVersion: location.minecraftVersion,
            loader: loaderKey
          });
          const picked = pickRecommendedContentVersion(versionsList, {
            kind: 'mod',
            minecraftVersion: location.minecraftVersion,
            loader: loaderKey
          });
          if (!picked) {
            skippedCount += 1;
            continue;
          }
          const installRequest = {
            gameDir: location.gameDir,
            provider: 'modrinth' as const,
            projectId: preset.projectId,
            versionId: picked.version.id,
            minecraftVersion: location.minecraftVersion,
            loader: loaderKey,
            kind: 'mod' as const
          };
          if (onEnqueueContentInstall) {
            const outcome = onEnqueueContentInstall({
              key: `${location.gameDir}|${key}`,
              projectKey: key,
              title: preset.label,
              targetLabel: targetName,
              request: installRequest
            });
            if (outcome !== 'duplicate') queuedCount += 1;
          } else {
            const task = await api.content.install(installRequest);
            onContentInstallStarted?.(task);
            queuedCount += 1;
          }
        } catch {
          skippedCount += 1;
        }
      }
      setPresetOpen(false);
      onNotify(
        queuedCount > 0
          ? `已将 ${queuedCount} 个优化模组加入安装队列${skippedCount > 0 ? `（跳过 ${skippedCount} 个已安装或暂未适配）` : ''}`
          : '所选优化模组已安装或暂未适配当前版本'
      );
    } catch (error) {
      onNotify(formatErrorMessage(error, '批量安装优化包失败'));
    } finally {
      setInstallingPresets(false);
    }
  }

  const results = pageState.projects;
  const mergedExhausted = provider === 'all' && pageState.modrinthExhausted === true && pageState.curseforgeExhausted === true;
  const hasMore = results.length > 0 && results.length < pageState.total && !mergedExhausted;

  if (selectedProject) {
    return (
      <ContentDetailView
        api={api}
        settings={settings}
        project={selectedProject}
        instances={instances}
        metadata={metadata}
        targetId={target?.versionId ?? ''}
        worldName={selectedProject.kind === 'datapack' ? targetWorldName : undefined}
        installed={installedKeys.has(`${selectedProject.provider}:${selectedProject.id}`)}
        queuedContentItems={queuedContentItems}
        activeContentQueueItem={activeContentQueueItem}
        onEnqueueContentInstall={onEnqueueContentInstall}
        onTargetChange={(nextId) => {
          setTargetId(nextId);
          const nextInst = instances.find((i) => i.versionId === nextId);
          if (nextInst) void runSearch({ targetOverride: nextInst });
        }}
        onBack={() => setSelectedProject(null)}
        onInstalled={(key) => setInstalledKeys((prev) => new Set(prev).add(key))}
        onContentInstallStarted={onContentInstallStarted}
        onPackInstallStarted={onPackInstallStarted}
        onNotify={onNotify}
      />
    );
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
                  ? `按实例 ${instanceLabel(target, metadata)}（${loaderLabel(target.loaderType)} ${target.minecraftVersion}）筛选，支持中文搜索与简介汉化。`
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
            <div className="cd-panel-head" style={{ flexWrap: 'wrap' }}>
              <h2 className="cd-section-title" id="versions-title">Minecraft 版本</h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <label className="cd-search" style={{ width: 170 }}>
                  <MagnifyingGlass size={14} />
                  <input
                    className="cd-input"
                    aria-label="筛选游戏版本"
                    placeholder="筛选，如 1.20.1"
                    value={versionQuery}
                    onChange={(e) => setVersionQuery(e.target.value)}
                  />
                </label>
                <Segment
                  label="版本类型"
                  value={channel}
                  onChange={setChannel}
                  items={[{ id: 'release', label: '正式版' }, { id: 'snapshot', label: '快照' }]}
                />
              </div>
            </div>
            {catalogError ? (
              <div className="cd-empty" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <span>{catalogError}</span>
                <Button size="sm" onClick={() => loadCatalog(true)}>重试</Button>
              </div>
            ) : (
              <div style={{ maxHeight: 'calc(100vh - 290px)', minHeight: 340, overflowY: 'auto' }}>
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
                      <tr><td colSpan={2}><span className="muted">{loadingCatalog ? '正在读取版本列表…' : '没有匹配这一条件的版本。'}</span></td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="cd-panel" aria-labelledby="install-title" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <h2 className="cd-section-title num" id="install-title">安装 {mcVersion || '…'}</h2>
            <div className="cd-field">
              <span>加载器</span>
              <div className="cd-loader-grid" role="radiogroup" aria-label="选择加载器">
                {(
                  [
                    ['fabric', 'Fabric'],
                    ['forge', 'Forge'],
                    ['neoforge', 'NeoForge'],
                    ['vanilla', '原版'],
                    ['quilt', 'Quilt']
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={loader === id}
                    className={`cd-loader-tile ${loader === id ? 'is-active' : ''}`}
                    onClick={() => setLoader(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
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
              variant="accent"
              size="lg"
              disabled={installing || !mcVersion || !settings.minecraftRoot || (loader !== 'vanilla' && !loaderVersion)}
              onClick={() => void installGame()}
            >
              {installing ? '正在提交…' : `安装 ${instanceName.trim() || defaultName}`}
            </Button>
          </section>
        </div>
      ) : (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <form
            className="cd-filter-stack"
            onSubmit={(e) => { e.preventDefault(); void runSearch({ force: true }); }}
          >
            <div className="cd-filter-row" style={{ flexWrap: 'nowrap' }}>
              <label className="cd-search" style={{ flex: 1, width: 'auto' }}>
                <MagnifyingGlass size={14} />
                <input
                  className="cd-input"
                  aria-label="搜索资源"
                  placeholder={KIND_PLACEHOLDERS[kind]}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <select
                className="cd-select"
                style={{ width: 136, height: 34, flex: 'none' }}
                aria-label="来源"
                value={provider}
                onChange={(e) => {
                  const next = e.target.value as ContentSearchProvider;
                  setProvider(next);
                  void runSearch({ provider: next });
                }}
              >
                <option value="all">全部（聚合）</option>
                <option value="modrinth">Modrinth</option>
                <option value="curseforge">CurseForge</option>
              </select>
              <Button type="submit" variant="primary" disabled={searching}>{searching ? '搜索中…' : '搜索'}</Button>
            </div>
            <div className="cd-filter-row">
              <Segment
                label="资源类型"
                value={kind}
                onChange={(next) => {
                  setKind(next);
                  setCategory('');
                  void runSearch({ kind: next, categoryOverride: '' });
                }}
                items={(Object.keys(KIND_LABELS) as SearchKind[]).map((id) => ({ id, label: KIND_LABELS[id] }))}
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <select
                  className="cd-select"
                  style={{ width: 120, height: 34 }}
                  aria-label="排序方式"
                  value={sortBy}
                  onChange={(e) => {
                    const next = e.target.value as SearchSort;
                    setSortBy(next);
                    void runSearch({ sortOverride: next });
                  }}
                >
                  <option value="downloads">最热下载</option>
                  <option value="updated">最近更新</option>
                  <option value="newest">最新发布</option>
                </select>
                {kind !== 'modpack' && instances.length > 0 && (
                  <>
                    <select
                      className="cd-select"
                      style={{ width: 204, height: 34 }}
                      aria-label="安装目标实例"
                      value={target?.versionId ?? ''}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setTargetId(nextId);
                        const nextInst = instances.find((i) => i.versionId === nextId);
                        if (nextInst) void runSearch({ targetOverride: nextInst });
                      }}
                    >
                      {instances.map((item) => (
                        <option key={item.versionId} value={item.versionId}>
                          安装到：{instanceLabel(item, metadata)}
                        </option>
                      ))}
                    </select>
                    {kind === 'datapack' && (
                      <select
                        className="cd-select"
                        style={{ width: 170, height: 34 }}
                        aria-label="目标存档"
                        value={targetWorldName}
                        onChange={(e) => setTargetWorldName(e.target.value)}
                        disabled={targetSaves.length === 0}
                      >
                        {targetSaves.length === 0 ? (
                          <option value="">暂无存档（先建世界）</option>
                        ) : (
                          targetSaves.map((s) => (
                            <option key={s.saveName} value={s.saveName}>
                              存档：{s.levelName || s.saveName}
                            </option>
                          ))
                        )}
                      </select>
                    )}
                    {target && onOpenInstanceContent && (
                      <Button size="sm" variant="ghost" onClick={() => onOpenInstanceContent(target.versionId)}>
                        管理已装
                      </Button>
                    )}
                  </>
                )}
              </div>
            </div>
            {(provider !== 'curseforge' || kind === 'shader' || kind === 'resourcepack') && (
              <div className="cd-chip-row" role="group" aria-label="分类筛选">
                {provider !== 'curseforge' && (kind === 'mod' || kind === 'modpack' || kind === 'datapack' ? MOD_CATEGORIES : VISUAL_CATEGORIES).map((c) => (
                  <button
                    key={c.id || 'all'}
                    type="button"
                    className={`cd-chip ${category === c.id ? 'is-active' : ''}`}
                    aria-pressed={category === c.id}
                    onClick={() => {
                      setCategory(c.id);
                      void runSearch({ categoryOverride: c.id });
                    }}
                  >
                    {c.label}
                  </button>
                ))}
                {(kind === 'shader' || kind === 'resourcepack') && target && (
                  <button
                    type="button"
                    className={`cd-chip ${strictVersionFilter ? 'is-active' : ''}`}
                    aria-pressed={strictVersionFilter}
                    title="光影和材质包通常可跨版本通用；勾选后仅显示显式标注当前小版本的项目"
                    onClick={() => {
                      const next = !strictVersionFilter;
                      setStrictVersionFilter(next);
                      void runSearch({ strictVersionOverride: next });
                    }}
                  >
                    仅看 {target.minecraftVersion} 标注
                  </button>
                )}
              </div>
            )}
          </form>

          {isVanillaModSearch && (
            <div className="cd-notice" role="status">
              <span>当前目标实例是原版（不支持模组），结果未按加载器过滤；请先在右侧切换为 Fabric / Forge / NeoForge 实例再安装模组。</span>
            </div>
          )}

          {kind === 'mod' && target && availablePresets.length > 0 && (
            <section className="cd-panel cd-panel--well" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <Sparkle size={15} style={{ flex: 'none', color: 'var(--accent)' }} />
                  <span className="truncate" style={{ fontSize: 13 }}>
                    <strong>性能优化一键包</strong>
                    <span className="muted" style={{ marginLeft: 8 }}>一键安装适配 {loaderLabel(target.loaderType)} {target.minecraftVersion} 的经典优化组合</span>
                  </span>
                </div>
                <Button size="sm" variant={presetOpen ? 'ghost' : 'secondary'} onClick={() => setPresetOpen((v) => !v)}>
                  {presetOpen ? '收起' : '展开勾选'}
                </Button>
              </div>
              {presetOpen && (
                <>
                  <div className="cd-chip-row">
                    {availablePresets.map((p) => {
                      const already = installedKeys.has(`modrinth:${p.projectId}`);
                      const checked = selectedPresets.includes(p.projectId);
                      return (
                        <button
                          key={p.projectId}
                          type="button"
                          className={`cd-chip ${checked || already ? 'is-active' : ''}`}
                          disabled={already}
                          title={p.desc}
                          onClick={() => setSelectedPresets((prev) => (checked ? prev.filter((id) => id !== p.projectId) : [...prev, p.projectId]))}
                        >
                          {p.label}{already ? '（已装）' : ''}
                        </button>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span className="muted" style={{ fontSize: 12 }}>支持后台排队连续安装，已安装的模组会自动跳过。</span>
                    <Button
                      size="sm"
                      variant="accent"
                      disabled={installingPresets || availablePresets.filter((p) => selectedPresets.includes(p.projectId) && !installedKeys.has(`modrinth:${p.projectId}`)).length === 0}
                      onClick={() => void installOptimizationPresets()}
                    >
                      {installingPresets
                        ? '正在匹配版本…'
                        : `一键安装所选 (${availablePresets.filter((p) => selectedPresets.includes(p.projectId) && !installedKeys.has(`modrinth:${p.projectId}`)).length})`}
                    </Button>
                  </div>
                </>
              )}
            </section>
          )}

          {kind === 'shader' && target && target.loaderType === 'vanilla' && (
            <div className="cd-notice" role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span>原版实例无法直接加载光影；可以先安装光影文件，或新建一个 Fabric / NeoForge 实例并安装 Iris 光影加载器。</span>
              <Button size="sm" onClick={() => { setLoader('fabric'); setTab('game'); }}>
                新建 Fabric 实例
              </Button>
            </div>
          )}

          {kind === 'shader' && target && target.loaderType !== 'vanilla' && hasShaderLoader === false && (
            <div className="cd-notice" role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <Sparkle size={15} style={{ flex: 'none', color: 'var(--accent)' }} />
                <span>
                  {target.loaderType === 'forge'
                    ? '当前 Forge 实例未检测到 Oculus / OptiFine 光影加载器，装完光影后可能无法在视频设置中开启。'
                    : '当前实例未检测到 Iris 光影加载器，安装后即可在游戏内直接启用光影（会自动装好必需前置）。'}
                </span>
              </span>
              <Button
                size="sm"
                variant="accent"
                disabled={installingShaderLoader}
                onClick={() => void installRecommendedShaderLoader()}
              >
                {installingShaderLoader
                  ? '准备中…'
                  : target.loaderType === 'forge'
                    ? '一键安装 Oculus'
                    : '一键安装 Iris 光影前置'}
              </Button>
            </div>
          )}

          {(activeContentQueueItem || queuedContentItems.length > 0) && (
            <div className="cd-notice" role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span>
                {activeContentQueueItem ? `正在安装 ${activeContentQueueItem.title}` : '资源安装进行中'}
                {queuedContentItems.length > 0 ? ` · 队列中还有 ${queuedContentItems.length} 项等待自动安装（可继续点击安装更多）` : ' · 可继续点击其他资源的“安装”加入队列'}
              </span>
              {target && onOpenInstanceContent && (
                <button type="button" className="cd-text-action" onClick={() => onOpenInstanceContent(target.versionId)}>
                  查看已安装
                </button>
              )}
            </div>
          )}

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
            <>
              <div className="cd-res-list">
                {results.map((p, idx) => {
                  const desc = p.chineseDescription || p.description;
                  const projectKey = `${p.provider}:${p.id}`;
                  const installed = installedKeys.has(projectKey);
                  const isResolving = resolvingKeys.has(projectKey);
                  const isInstallingNow = activeContentQueueItem?.projectKey === projectKey;
                  const isQueued = queuedContentItems.some((q) => q.projectKey === projectKey);
                  const showIcon = Boolean(p.iconUrl) && !brokenIcons.has(projectKey);
                  const fallbackChar = (p.chineseTitle || p.title).slice(0, 1).toUpperCase();
                  return (
                    <article
                      key={`${p.provider}-${p.id}`}
                      className="cd-res-card cd-spotlight cd-stagger-item"
                      style={{ '--stagger-i': Math.min(idx, 10) } as React.CSSProperties}
                      role="button"
                      tabIndex={0}
                      {...resSpotlight}
                      onClick={() => setSelectedProject(p)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedProject(p);
                        }
                      }}
                    >
                      {showIcon ? (
                        <img
                          src={p.iconUrl}
                          alt=""
                          className="cd-project-icon"
                          style={{ width: 44, height: 44 }}
                          loading="lazy"
                          onError={() => setBrokenIcons((prev) => new Set(prev).add(projectKey))}
                        />
                      ) : (
                        <div className="cd-project-icon cd-project-icon--fallback" style={{ width: 44, height: 44, fontSize: 16 }} aria-hidden="true">
                          {fallbackChar}
                        </div>
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span className="cd-cell-title truncate" style={{ fontSize: 15 }} title={p.chineseTitle ? `${p.chineseTitle} (${p.title})` : p.title}>
                            {p.chineseTitle ? (
                              <>
                                {p.chineseTitle}{' '}
                                <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>{p.title}</span>
                              </>
                            ) : p.title}
                          </span>
                        </div>
                        <div className="cd-res-desc" title={p.description}>{desc}</div>
                        <div className="cd-res-meta">
                          <Badge>{p.provider === 'modrinth' ? 'Modrinth' : 'CurseForge'}</Badge>
                          <span className="num">下载 {formatCount(p.downloads)}</span>
                          {p.author && <span className="truncate">作者 {p.author}</span>}
                        </div>
                      </div>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                        {isInstallingNow ? (
                          <Badge tone="accent">安装中…</Badge>
                        ) : isQueued ? (
                          <Badge>排队中</Badge>
                        ) : installed ? (
                          <Badge tone="accent">
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <Check size={12} weight="bold" /> 已安装
                            </span>
                          </Badge>
                        ) : (
                          <Button
                            size="sm"
                            disabled={isResolving}
                            onClick={(e) => {
                              e.stopPropagation();
                              void installProject(p);
                            }}
                          >
                            {isResolving ? '匹配中…' : '安装'}
                          </Button>
                        )}
                        <CaretRight size={15} className="faint" aria-hidden="true" />
                      </div>
                    </article>
                  );
                })}
              </div>
              <div className="cd-panel-head" style={{ margin: 0 }}>
                <span className="muted num">已显示 {results.length} / {formatCount(pageState.total)} 项</span>
                {hasMore && (
                  <Button size="sm" disabled={loadingMore} onClick={() => void runSearch({ append: true })}>
                    {loadingMore ? '加载中…' : '加载更多'}
                  </Button>
                )}
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}
