import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowSquareOut, CaretLeft, CaretRight, DownloadSimple, X } from '@phosphor-icons/react';
import type {
  ContentKind,
  ContentProject,
  ContentProjectDetail,
  ContentSideSupport,
  ContentTaskSnapshot,
  ContentTranslateResult,
  ContentVersion
} from '../../../../../src/desktop/launcherContentSchemas.js';
import { pickRecommendedContentVersion } from '../../../../../src/launcher/content/contentVersionPicker.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import type { CraftDeckApi } from '../api/launcherApi.js';
import { Badge, Button, Segment, Tabs } from '../components/UiPrimitives.js';
import { formatErrorMessage } from '../errors.js';
import { formatBytes, formatCount, formatIsoDate, loaderLabel, sanitizeInstanceId } from '../format.js';
import type { QueuedContentInstall } from '../hooks/useCraftDeck.js';

type Loader = 'vanilla' | 'fabric' | 'forge' | 'neoforge' | 'quilt';
type DetailTab = 'overview' | 'versions';

const cachedDetails = new Map<string, ContentProjectDetail>();
const cachedTranslations = new Map<string, ContentTranslateResult>();
function cachePut<V>(map: Map<string, V>, key: string, value: V, max = 60): void {
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
  map.set(key, value);
}

const KIND_LABELS: Record<ContentKind, string> = {
  mod: '模组',
  modpack: '整合包',
  shader: '光影',
  resourcepack: '材质包',
  datapack: '数据包'
};

const CATEGORY_LABELS: Record<string, string> = {
  optimization: '性能优化',
  performance: '性能优化',
  technology: '科技',
  magic: '魔法',
  adventure: '冒险',
  decoration: '装饰',
  utility: '实用工具',
  worldgen: '世界生成',
  equipment: '装备武器',
  food: '食物农业',
  mobs: '生物',
  library: '前置库',
  storage: '存储',
  management: '管理',
  social: '社交联机',
  multiplayer: '多人联机',
  minigame: '小游戏',
  game_mechanics: '游戏机制',
  'game-mechanics': '游戏机制',
  economy: '经济',
  cursed: '趣味恶搞',
  transportation: '交通载具',
  combat: '战斗',
  quests: '任务剧情',
  challenging: '高难度',
  lightweight: '轻量',
  'kitchen-sink': '综合大杂烩',
  realistic: '写实',
  'vanilla-like': '原版风格',
  fantasy: '奇幻',
  semi_realistic: '半写实',
  'semi-realistic': '半写实',
  cartoon: '卡通',
  atmospheric: '氛围',
  shadows: '阴影',
  reflections: '反射',
  path_tracing: '光追',
  'path-tracing': '光追',
  bloom: '泛光',
  colored_lighting: '彩色光照',
  'colored-lighting': '彩色光照',
  foliage: '植被',
  pbr: 'PBR 材质',
  gui: '界面美化',
  audio: '音效',
  blocks: '方块',
  items: '物品',
  entities: '实体',
  models: '模型',
  tweaks: '微调',
  simplistic: '极简',
  themed: '主题'
};

function localizeCategory(raw: string): string {
  const key = raw.trim().toLowerCase();
  return CATEGORY_LABELS[key] ?? raw;
}

function sideLabel(side?: ContentSideSupport): string {
  switch (side) {
    case 'required': return '必需';
    case 'optional': return '可选';
    case 'unsupported': return '不支持';
    default: return '未知';
  }
}

function channelMeta(channel?: 'release' | 'beta' | 'alpha'): { label: string; tone?: 'accent' | 'warning' } {
  if (channel === 'beta') return { label: '测试版', tone: 'warning' };
  if (channel === 'alpha') return { label: '预览版', tone: 'warning' };
  return { label: '正式版', tone: 'accent' };
}

function instanceLabel(item: LauncherVersionInfo, metadata?: Record<string, InstanceMetadata>): string {
  return metadata?.[item.versionId]?.displayName?.trim() || item.versionName || item.versionId;
}

function renderInlineMarkdown(text: string, onOpenLink: (url: string) => void): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /\[([^\]]+)\]\((https:\/\/[^)\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let idx = 0;
  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    if (match[1] && match[2]) {
      const label = match[1];
      const href = match[2];
      nodes.push(
        <button
          key={`l-${idx++}`}
          type="button"
          className="cd-md-link"
          onClick={() => onOpenLink(href)}
        >
          {label}
        </button>
      );
    } else if (match[3]) {
      nodes.push(<code key={`c-${idx++}`} className="cd-md-code">{match[3]}</code>);
    } else if (match[4]) {
      nodes.push(<strong key={`b-${idx++}`}>{match[4]}</strong>);
    }
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function SafeMarkdownBody({ text, onOpenLink }: { text: string; onOpenLink: (url: string) => void }) {
  const blocks = useMemo(() => {
    const cleaned = text
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // Strip unverified third-party markdown images to stay CSP-clean
      .replace(/<[^>]+>/g, '') // Never render raw HTML tags
      .replace(/\r\n/g, '\n');
    const lines = cleaned.split('\n');
    const out: Array<
      | { type: 'h1' | 'h2' | 'h3'; text: string }
      | { type: 'p'; text: string }
      | { type: 'ul'; items: string[] }
      | { type: 'code'; text: string }
      | { type: 'quote'; text: string }
    > = [];
    let i = 0;
    while (i < lines.length && out.length < 180) {
      const raw = lines[i]!;
      const line = raw.trim();
      if (!line || /^[-*_]{3,}$/.test(line)) {
        i += 1;
        continue;
      }
      if (line.startsWith('```')) {
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
          codeLines.push(lines[i]!);
          i += 1;
        }
        i += 1;
        if (codeLines.length) out.push({ type: 'code', text: codeLines.join('\n') });
        continue;
      }
      const heading = /^(#{1,3})\s+(.+)$/.exec(line);
      if (heading) {
        const level = heading[1]!.length as 1 | 2 | 3;
        out.push({ type: `h${level}` as 'h1' | 'h2' | 'h3', text: heading[2]!.trim() });
        i += 1;
        continue;
      }
      if (/^[-*+•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length) {
          const cur = lines[i]!.trim();
          const m = /^(?:[-*+•]|\d+\.)\s+(.+)$/.exec(cur);
          if (!m) break;
          items.push(m[1]!.trim());
          i += 1;
        }
        if (items.length) out.push({ type: 'ul', items });
        continue;
      }
      if (line.startsWith('>')) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i]!.trim().startsWith('>')) {
          quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
          i += 1;
        }
        out.push({ type: 'quote', text: quoteLines.join(' ') });
        continue;
      }
      const paraLines: string[] = [line];
      i += 1;
      while (
        i < lines.length
        && lines[i]!.trim()
        && !/^(#{1,3}\s|[-*+•]\s|\d+\.\s|```|>|[-*_]{3,}$)/.test(lines[i]!.trim())
      ) {
        paraLines.push(lines[i]!.trim());
        i += 1;
      }
      out.push({ type: 'p', text: paraLines.join(' ') });
    }
    return out;
  }, [text]);

  if (!blocks.length) {
    return <p className="muted" style={{ margin: 0 }}>作者暂未提供更详细的图文说明，可点击上方外链前往原站或 MC百科查看。</p>;
  }

  return (
    <div className="cd-markdown">
      {blocks.map((block, idx) => {
        if (block.type === 'h1') return <h3 key={idx}>{renderInlineMarkdown(block.text, onOpenLink)}</h3>;
        if (block.type === 'h2') return <h4 key={idx}>{renderInlineMarkdown(block.text, onOpenLink)}</h4>;
        if (block.type === 'h3') return <h5 key={idx}>{renderInlineMarkdown(block.text, onOpenLink)}</h5>;
        if (block.type === 'code') return <pre key={idx} className="cd-log">{block.text}</pre>;
        if (block.type === 'quote') return <blockquote key={idx}>{renderInlineMarkdown(block.text, onOpenLink)}</blockquote>;
        if (block.type === 'ul') {
          return (
            <ul key={idx}>
              {block.items.map((item, j) => (
                <li key={j}>{renderInlineMarkdown(item, onOpenLink)}</li>
              ))}
            </ul>
          );
        }
        return <p key={idx}>{renderInlineMarkdown(block.text, onOpenLink)}</p>;
      })}
    </div>
  );
}

export function ContentDetailView({
  api,
  settings,
  project,
  instances,
  metadata,
  targetId,
  worldName,
  installed,
  queuedContentItems = [],
  activeContentQueueItem = null,
  onEnqueueContentInstall,
  onTargetChange,
  onBack,
  onInstalled,
  onContentInstallStarted,
  onPackInstallStarted,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  project: ContentProject;
  instances: LauncherVersionInfo[];
  metadata?: Record<string, InstanceMetadata>;
  targetId: string;
  worldName?: string;
  installed: boolean;
  queuedContentItems?: QueuedContentInstall[];
  activeContentQueueItem?: QueuedContentInstall | null;
  onEnqueueContentInstall?: (item: QueuedContentInstall) => 'started' | 'queued' | 'duplicate';
  onTargetChange: (nextId: string) => void;
  onBack: () => void;
  onInstalled: (key: string) => void;
  onContentInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onPackInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onNotify: (msg: string) => void;
}) {
  const cacheKey = `${project.provider}:${project.id}`;
  const [tab, setTab] = useState<DetailTab>('overview');
  const [detail, setDetail] = useState<ContentProjectDetail | null>(cachedDetails.get(cacheKey) ?? null);
  const [loadingDetail, setLoadingDetail] = useState(!cachedDetails.has(cacheKey));
  const [detailError, setDetailError] = useState<string | null>(null);
  const [translation, setTranslation] = useState<ContentTranslateResult | null>(cachedTranslations.get(cacheKey) ?? null);
  const [translating, setTranslating] = useState(false);
  const [translateFailed, setTranslateFailed] = useState(false);
  const [translateRetryTick, setTranslateRetryTick] = useState(0);
  const [langMode, setLangMode] = useState<'zh' | 'original'>('zh');
  const [iconFailed, setIconFailed] = useState(false);

  const [versionScope, setVersionScope] = useState<'compatible' | 'all'>(project.kind === 'modpack' ? 'all' : 'compatible');
  const [versions, setVersions] = useState<ContentVersion[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [packInstanceName, setPackInstanceName] = useState(() =>
    project.slug.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 48) || project.id
  );
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const target = instances.find((i) => i.versionId === targetId) ?? instances[0];
  const isModpack = project.kind === 'modpack';
  const isCrossVersionKind = project.kind === 'shader' || project.kind === 'resourcepack';
  const isVanillaMod = project.kind === 'mod' && target?.loaderType === 'vanilla';
  const isInstallingInQueue = activeContentQueueItem?.projectKey === cacheKey;
  const isQueuedInQueue = queuedContentItems.some((q) => q.projectKey === cacheKey);

  useEffect(() => {
    setIconFailed(false);
    setLightboxIndex(null);
    setTranslation(cachedTranslations.get(cacheKey) ?? null);
    setTranslateFailed(false);
    setTranslateRetryTick(0);
    setLangMode('zh');
    setPackInstanceName(project.slug.replace(/[^A-Za-z0-9_.-]+/g, '-').slice(0, 48) || project.id);
  }, [cacheKey, project.id, project.provider, project.slug]);

  useEffect(() => {
    const hit = cachedDetails.get(cacheKey);
    if (hit) {
      setDetail(hit);
      setLoadingDetail(false);
      setDetailError(null);
      return;
    }
    if (!api.content.project) {
      setLoadingDetail(false);
      return;
    }
    let live = true;
    setLoadingDetail(true);
    setDetailError(null);
    void api.content.project({
      provider: project.provider,
      projectId: project.id,
      kind: project.kind
    }).then((res) => {
      if (!live) return;
      cachePut(cachedDetails, cacheKey, res);
      setDetail(res);
    }).catch((error) => {
      if (!live) return;
      setDetailError(formatErrorMessage(error, '暂时无法读取完整详情，已显示基础信息。'));
    }).finally(() => {
      if (live) setLoadingDetail(false);
    });
    return () => { live = false; };
  }, [api, cacheKey, project.id, project.kind, project.provider]);

  // Automatically translate body, missing Chinese summary, and gallery captions in the background
  useEffect(() => {
    if (!detail || !api.content.translate) return;
    const hit = cachedTranslations.get(cacheKey);
    if (hit && translateRetryTick === 0) {
      setTranslation(hit);
      setTranslating(false);
      setTranslateFailed(false);
      return;
    }
    const needSummary = !(detail.chineseDescription ?? project.chineseDescription) && Boolean(detail.description?.trim());
    const needBody = Boolean(detail.body?.trim());
    const rawCaptions = detail.gallery
      .slice(0, 30)
      .flatMap((img) => [(img.title ?? '').slice(0, 800), (img.description ?? '').slice(0, 800)]);
    const hasCaptions = rawCaptions.some((c) => c.trim().length > 0);
    if (!needSummary && !needBody && !hasCaptions) {
      setTranslating(false);
      return;
    }
    let live = true;
    setTranslating(true);
    setTranslateFailed(false);
    void api.content.translate({
      ...(needSummary ? { summary: detail.description.slice(0, 4000) } : {}),
      ...(needBody ? { body: detail.body.slice(0, 32000) } : {}),
      ...(hasCaptions ? { captions: rawCaptions } : {})
    }).then((res) => {
      if (!live) return;
      if (res.translated) {
        cachePut(cachedTranslations, cacheKey, res);
        setTranslation(res);
      } else {
        setTranslateFailed(true);
      }
    }).catch(() => {
      if (live) setTranslateFailed(true);
    }).finally(() => {
      if (live) setTranslating(false);
    });
    return () => { live = false; };
  }, [api, cacheKey, detail, project.chineseDescription, translateRetryTick]);

  useEffect(() => {
    let live = true;
    setLoadingVersions(true);
    setVersionsError(null);
    const useCompat = !isModpack && versionScope === 'compatible' && Boolean(target);
    const loaderFilter =
      useCompat
      && project.kind === 'mod'
      && target?.loaderType
      && target.loaderType !== 'vanilla'
      && target.loaderType !== 'unknown'
        ? (target.loaderType as Loader)
        : undefined;
    void (async () => {
      try {
        let list = await api.content.versions({
          provider: project.provider,
          projectId: project.id,
          kind: project.kind,
          ...(useCompat && target?.minecraftVersion ? { minecraftVersion: target.minecraftVersion } : {}),
          ...(loaderFilter ? { loader: loaderFilter } : {})
        });
        // Shaders & resourcepacks work across Minecraft versions; fall back to full list automatically if exact patch has 0 tags
        if (list.length === 0 && useCompat && isCrossVersionKind) {
          list = await api.content.versions({
            provider: project.provider,
            projectId: project.id,
            kind: project.kind
          });
        }
        if (!live) return;
        setVersions(list);
      } catch (error) {
        if (!live) return;
        setVersions([]);
        setVersionsError(formatErrorMessage(error, '无法读取可下载版本列表'));
      } finally {
        if (live) setLoadingVersions(false);
      }
    })();
    return () => { live = false; };
  }, [api, isCrossVersionKind, isModpack, project.id, project.kind, project.provider, target, versionScope]);

  const recommendedPick = useMemo(
    () => pickRecommendedContentVersion(versions, {
      kind: project.kind,
      minecraftVersion: !isModpack ? target?.minecraftVersion : undefined,
      loader: project.kind === 'mod' ? target?.loaderType : undefined
    }),
    [versions, project.kind, isModpack, target?.minecraftVersion, target?.loaderType]
  );

  const gallery = detail?.gallery ?? [];

  useEffect(() => {
    if (lightboxIndex === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxIndex(null);
      else if (e.key === 'ArrowLeft' && gallery.length > 1) {
        setLightboxIndex((prev) => (prev === null ? null : (prev - 1 + gallery.length) % gallery.length));
      } else if (e.key === 'ArrowRight' && gallery.length > 1) {
        setLightboxIndex((prev) => (prev === null ? null : (prev + 1) % gallery.length));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxIndex, gallery.length]);

  const openLink = (url: string) => {
    void api.openExternalHttps(url).catch(() => onNotify('无法打开外部链接'));
  };

  async function installVersion(version?: ContentVersion) {
    const displayTitle = detail?.chineseTitle || project.chineseTitle || project.title;
    if (isModpack) {
      if (!settings.minecraftRoot) {
        onNotify('请先在设置中选择游戏目录');
        return;
      }
      setInstallingId(version?.id ?? 'latest');
      try {
        const pick = version ?? versions[0] ?? (await api.content.versions({
          provider: project.provider,
          projectId: project.id,
          kind: 'modpack'
        }))[0];
        if (!pick) {
          onNotify(`${displayTitle} 暂无可下载的整合包版本`);
          return;
        }
        const safeId = sanitizeInstanceId(packInstanceName.trim() || project.slug, `pack-${project.id}`);
        const task = await api.content.installPack({
          minecraftRoot: settings.minecraftRoot,
          instanceId: safeId,
          provider: project.provider,
          projectId: project.id,
          versionId: pick.id
        });
        onPackInstallStarted?.(task);
        onNotify(`开始安装整合包 ${displayTitle}（${pick.version}），进度显示在顶部`);
      } catch (error) {
        onNotify(formatErrorMessage(error, '整合包安装失败'));
      } finally {
        setInstallingId(null);
      }
      return;
    }

    if (!target) {
      onNotify('请先安装一个游戏实例');
      return;
    }
    if (isVanillaMod) {
      onNotify('原版实例无法加载模组，请先切换为 Fabric / Forge / NeoForge 实例');
      return;
    }
    setInstallingId(version?.id ?? 'latest');
    try {
      const location = await api.content.location({ minecraftRoot: settings.minecraftRoot, versionId: target.versionId });
      const loaderKey = location.loader as Loader;
      let pick = version ?? recommendedPick?.version;
      if (!pick) {
        let compat = await api.content.versions({
          provider: project.provider,
          projectId: project.id,
          kind: project.kind,
          minecraftVersion: location.minecraftVersion,
          ...(project.kind === 'mod' ? { loader: loaderKey } : {})
        });
        if (compat.length === 0 && isCrossVersionKind) {
          compat = await api.content.versions({
            provider: project.provider,
            projectId: project.id,
            kind: project.kind
          });
        }
        pick = pickRecommendedContentVersion(compat, {
          kind: project.kind,
          minecraftVersion: location.minecraftVersion,
          loader: loaderKey
        })?.version;
      }
      if (!pick) {
        onNotify(`${displayTitle} 没有适配 ${location.minecraftVersion} ${project.kind === 'mod' ? loaderLabel(loaderKey) : ''} 的版本`);
        return;
      }
      const installRequest = {
        gameDir: location.gameDir,
        provider: project.provider,
        projectId: project.id,
        versionId: pick.id,
        minecraftVersion: location.minecraftVersion,
        loader: loaderKey,
        kind: project.kind as Exclude<ContentKind, 'modpack'>,
        ...(project.kind === 'datapack' && worldName ? { worldName } : {})
      };
      const targetName = instanceLabel(target, metadata);
      const reqDeps = pick.dependencies.filter((d) => d.type === 'required').length;
      const depNote = reqDeps > 0 ? `（自动包含 ${reqDeps} 个前置）` : '';
      void onInstalled;
      if (onEnqueueContentInstall) {
        const outcome = onEnqueueContentInstall({
          key: `${location.gameDir}|${cacheKey}`,
          projectKey: cacheKey,
          title: displayTitle,
          targetLabel: targetName,
          request: installRequest
        });
        if (outcome === 'queued') {
          onNotify(`已加入安装队列：${displayTitle}（${pick.version}）${depNote}`);
        } else if (outcome === 'started') {
          onNotify(`正在把 ${displayTitle}（${pick.version}）装进 ${targetName}${depNote}`);
        }
      } else {
        const task = await api.content.install(installRequest);
        onContentInstallStarted?.(task);
        onNotify(`正在把 ${displayTitle}（${pick.version}）装进 ${targetName}${depNote}`);
      }
    } catch (error) {
      onNotify(formatErrorMessage(error, '安装失败'));
    } finally {
      setInstallingId(null);
    }
  }

  const titleZh = detail?.chineseTitle ?? project.chineseTitle;
  const titleEn = detail?.title ?? project.title;
  const summaryZh = detail?.chineseDescription ?? project.chineseDescription ?? translation?.summary;
  const summaryRaw = detail?.description ?? project.description;
  const bodyDisplay = langMode === 'zh' && translation?.body ? translation.body : (detail?.body ?? '');
  const localizedGallery = useMemo(() => {
    const caps = langMode === 'zh' ? translation?.captions : undefined;
    return gallery.map((img, i) => ({
      ...img,
      displayTitle: (caps?.[i * 2] && caps[i * 2]!.trim()) ? caps[i * 2]! : img.title,
      displayDescription: (caps?.[i * 2 + 1] && caps[i * 2 + 1]!.trim()) ? caps[i * 2 + 1]! : img.description
    }));
  }, [gallery, langMode, translation?.captions]);
  const iconUrl = !iconFailed ? (detail?.iconUrl ?? project.iconUrl) : undefined;
  const authors = detail?.authors?.length ? detail.authors : project.author ? [project.author] : [];
  const mcmodUrl = detail?.mcmodUrl ?? project.mcmodUrl;
  const websiteUrl = detail?.links.website ?? project.website;

  const envSummary = useMemo(() => {
    if (detail?.clientSide || detail?.serverSide) {
      return `客户端${sideLabel(detail.clientSide)} · 服务端${sideLabel(detail.serverSide)}`;
    }
    if (detail?.license) return detail.license;
    return isModpack ? '独立整合包实例' : KIND_LABELS[project.kind];
  }, [detail?.clientSide, detail?.serverSide, detail?.license, isModpack, project.kind]);

  const versionRangeText = useMemo(() => {
    const list = detail?.gameVersions ?? [];
    if (!list.length) return loadingDetail ? '读取中…' : '见版本列表';
    const releases = list.filter((v) => /^\d+\.\d+/.test(v));
    const shown = (releases.length ? releases : list).slice(-4).reverse();
    return shown.join(' / ');
  }, [detail?.gameVersions, loadingDetail]);

  const loadersSummary = useMemo(() => {
    const list = detail?.loaders ?? [];
    if (!list.length) return detail?.license ? `协议：${detail.license}` : '—';
    return list.map((l) => loaderLabel(l)).join(' · ');
  }, [detail?.loaders, detail?.license]);

  return (
    <div className="cd-view" data-testid="view-content-detail">
      <div className="cd-title-row" style={{ alignItems: 'center' }}>
        <div className="cd-crumbs" style={{ margin: 0 }}>
          <button type="button" onClick={onBack}>下载</button>
          <span>/</span>
          <button type="button" onClick={onBack}>{KIND_LABELS[project.kind]}</button>
          <span>/</span>
          <span className="truncate">{titleZh || titleEn}</span>
        </div>
        <Button size="sm" onClick={onBack}>
          <ArrowLeft size={14} /> 返回列表
        </Button>
      </div>

      {isVanillaMod && (
        <div className="cd-notice" role="status">
          <span>当前目标实例是原版（不支持模组），请在右侧栏切换到 Fabric / Forge / NeoForge 实例后再安装。</span>
        </div>
      )}

      {detailError && (
        <div className="cd-notice" role="status">
          <span>{detailError}</span>
        </div>
      )}

      <div className="cd-detail-layout">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
          <div className="cd-project-head">
            {iconUrl ? (
              <img
                src={iconUrl}
                alt=""
                className="cd-project-icon"
                style={{ width: 56, height: 56 }}
                onError={() => setIconFailed(true)}
              />
            ) : (
              <div className="cd-project-icon cd-project-icon--fallback" style={{ width: 56, height: 56, fontSize: 22 }} aria-hidden="true">
                {(titleZh || titleEn).slice(0, 1).toUpperCase()}
              </div>
            )}
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h1 className="cd-title">{titleZh || titleEn}</h1>
                <Badge>{project.provider === 'modrinth' ? 'Modrinth' : 'CurseForge'}</Badge>
                <Badge>{KIND_LABELS[project.kind]}</Badge>
                {installed && <Badge tone="accent">已安装</Badge>}
              </div>
              <p className="cd-subline truncate">
                {titleZh ? `${titleEn}` : ''}
                {titleZh && authors.length ? ' · ' : ''}
                {authors.length ? `作者：${authors.join(', ')}` : (!titleZh ? (summaryZh || summaryRaw) : '')}
              </p>
            </div>
          </div>

          <Tabs
            label="资源详情标签"
            value={tab}
            onChange={setTab}
            items={[
              { id: 'overview', label: '简介与预览' },
              { id: 'versions', label: '版本列表', count: versions.length || undefined }
            ]}
          />

          {tab === 'overview' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <section className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <h2 className="cd-section-title">摘要</h2>
            <p style={{ margin: 0 }}>{summaryZh || summaryRaw || '暂无摘要。'}</p>
            {summaryZh && summaryRaw && summaryZh !== summaryRaw && (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>{summaryRaw}</p>
            )}
            {detail?.categories && detail.categories.length > 0 && (
              <div className="cd-tags" style={{ marginTop: 4 }}>
                {detail.categories.map((cat) => (
                  <Badge key={cat}>{localizeCategory(cat)}</Badge>
                ))}
              </div>
            )}
          </section>

          {localizedGallery.length > 0 && (
            <section className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="cd-panel-head" style={{ margin: 0 }}>
                <h2 className="cd-section-title">预览截图</h2>
                <span className="muted num" style={{ fontSize: 12 }}>{localizedGallery.length} 张 · 点击放大查看</span>
              </div>
              <div className="cd-gallery">
                {localizedGallery.map((img, idx) => (
                  <button
                    key={img.url}
                    type="button"
                    className="cd-gallery-card"
                    onClick={() => setLightboxIndex(idx)}
                    title={img.displayTitle || img.displayDescription || '点击查看大图'}
                  >
                    <img src={img.thumbnailUrl || img.url} alt={img.displayTitle || '预览图'} loading="lazy" />
                    {img.displayTitle && <span className="cd-gallery-cap truncate">{img.displayTitle}</span>}
                  </button>
                ))}
              </div>
            </section>
          )}

          <section className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="cd-panel-head" style={{ margin: 0, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <h2 className="cd-section-title">详细介绍</h2>
                {translating && <span className="muted" style={{ fontSize: 12 }}>正在自动翻译为中文…</span>}
                {!translating && translateFailed && (
                  <>
                    <span className="muted" style={{ fontSize: 12 }}>翻译暂不可用，已显示原文</span>
                    <Button size="sm" variant="ghost" onClick={() => setTranslateRetryTick((n) => n + 1)}>重试翻译</Button>
                  </>
                )}
              </div>
              {translation?.body && (
                <Segment
                  label="介绍语言"
                  value={langMode}
                  onChange={setLangMode}
                  items={[
                    { id: 'zh', label: '中文' },
                    { id: 'original', label: '原文' }
                  ]}
                />
              )}
            </div>
            {loadingDetail && !detail?.body ? (
              <p className="muted" style={{ margin: 0 }}>正在从{project.provider === 'modrinth' ? ' Modrinth ' : ' CurseForge '}拉取项目详情…</p>
            ) : (
              <SafeMarkdownBody text={bodyDisplay} onOpenLink={openLink} />
            )}
          </section>
        </div>
      ) : (
        <section className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="cd-panel-head" style={{ margin: 0, flexWrap: 'wrap' }}>
            <div>
              <h2 className="cd-section-title">可安装版本</h2>
              <p className="cd-subline" style={{ fontSize: 13 }}>
                {isModpack
                  ? '选择任意整合包版本安装为新的独立实例。'
                  : versionScope === 'compatible' && target
                    ? `已按 ${instanceLabel(target, metadata)}（${target.minecraftVersion}${project.kind === 'mod' && target.loaderType !== 'vanilla' ? ` ${loaderLabel(target.loaderType)}` : ''}）筛选兼容版本。`
                    : '显示该资源的全部发布版本；安装时仍需与目标实例匹配。'}
              </p>
            </div>
            {!isModpack && target && (
              <Segment
                label="版本筛选"
                value={versionScope}
                onChange={setVersionScope}
                items={[
                  { id: 'compatible', label: '适配当前实例' },
                  { id: 'all', label: '全部版本' }
                ]}
              />
            )}
          </div>

          {isModpack && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, maxWidth: 420 }}>
              <span className="muted" style={{ flex: 'none', fontSize: 13 }}>新实例名称</span>
              <input
                className="cd-input"
                style={{ height: 34 }}
                aria-label="整合包新实例名称"
                placeholder={project.slug}
                value={packInstanceName}
                onChange={(e) => setPackInstanceName(e.target.value)}
              />
            </div>
          )}

          {versionsError ? (
            <div className="cd-empty">{versionsError}</div>
          ) : loadingVersions ? (
            <p className="muted" style={{ margin: 0 }}>正在读取版本列表…</p>
          ) : versions.length === 0 ? (
            <div className="cd-empty" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <span>
                {!isModpack && versionScope === 'compatible' && target
                  ? `暂未找到适配 ${target.minecraftVersion} ${project.kind === 'mod' ? loaderLabel(target.loaderType) : ''} 的版本。`
                  : '暂无可下载版本。'}
              </span>
              {!isModpack && versionScope === 'compatible' && (
                <Button size="sm" onClick={() => setVersionScope('all')}>查看全部版本</Button>
              )}
            </div>
          ) : (
            <table className="cd-table">
              <colgroup>
                <col style={{ width: '36%' }} />
                <col style={{ width: '18%' }} />
                <col style={{ width: '14%' }} />
                <col style={{ width: '16%' }} />
                <col style={{ width: '16%' }} />
              </colgroup>
              <thead>
                <tr>
                  <th>版本</th>
                  <th>游戏版本</th>
                  <th>加载器</th>
                  <th className="num">发布日期</th>
                  <th aria-label="安装" />
                </tr>
              </thead>
              <tbody>
                {versions.slice(0, 40).map((ver) => {
                  const primaryFile = ver.files.find((f) => f.primary) ?? ver.files[0];
                  const reqDeps = ver.dependencies.filter((d) => d.type === 'required').length;
                  const ch = channelMeta(ver.releaseChannel);
                  const isBusy = installingId === ver.id;
                  const compatibleWithTarget = isModpack || !target || isCrossVersionKind
                    ? true
                    : (ver.minecraftVersions.length === 0 || ver.minecraftVersions.includes(target.minecraftVersion))
                      && (project.kind !== 'mod'
                        || ver.loaders.length === 0
                        || (target.loaderType !== 'vanilla' && ver.loaders.includes(target.loaderType)));
                  const isRecommended = recommendedPick?.version.id === ver.id;
                  return (
                    <tr key={ver.id}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span className="cd-cell-title truncate" title={ver.name}>{ver.name}</span>
                          {isRecommended && <Badge tone="accent">推荐</Badge>}
                        </div>
                        <div className="cd-cell-sub truncate">
                          <span className="num">{ver.version}</span>
                          {primaryFile?.size ? ` · ${formatBytes(primaryFile.size)}` : ''}
                          {reqDeps > 0 ? ` · 自动安装 ${reqDeps} 项前置` : ''}
                        </div>
                      </td>
                      <td className="num muted truncate" title={ver.minecraftVersions.join(', ')}>
                        {ver.minecraftVersions.slice(0, 3).join(', ') || '—'}
                        {ver.minecraftVersions.length > 3 ? ` +${ver.minecraftVersions.length - 3}` : ''}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {ver.loaders.length > 0
                            ? ver.loaders.slice(0, 2).map((l) => <Badge key={l}>{loaderLabel(l)}</Badge>)
                            : <Badge tone={ch.tone}>{ch.label}</Badge>}
                        </div>
                      </td>
                      <td className="num muted">{formatIsoDate(ver.published)}</td>
                      <td style={{ textAlign: 'right' }}>
                        <Button
                          size="sm"
                          disabled={installingId !== null || (!isModpack && (!target || isVanillaMod || !compatibleWithTarget))}
                          title={!isModpack && target && !compatibleWithTarget ? `不适配当前实例（${target.minecraftVersion} ${loaderLabel(target.loaderType)}）` : undefined}
                          onClick={() => void installVersion(ver)}
                        >
                          {isBusy ? '提交中…' : (!isModpack && target && !compatibleWithTarget ? '不适配' : '安装')}
                        </Button>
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

        <aside className="cd-detail-rail" aria-label="安装与项目信息">
          <section className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h2 className="cd-section-title">{isModpack ? '安装整合包' : '安装到实例'}</h2>
            {isModpack ? (
              <label className="cd-field">
                <span style={{ fontSize: 13 }}>新实例名称</span>
                <input
                  className="cd-input"
                  style={{ height: 34 }}
                  aria-label="新实例名称"
                  placeholder={project.slug}
                  value={packInstanceName}
                  onChange={(e) => setPackInstanceName(e.target.value)}
                />
              </label>
            ) : instances.length > 0 ? (
              <label className="cd-field">
                <span style={{ fontSize: 13 }}>目标实例</span>
                <select
                  className="cd-select"
                  style={{ height: 36 }}
                  aria-label="安装目标实例"
                  value={target?.versionId ?? ''}
                  onChange={(e) => onTargetChange(e.target.value)}
                >
                  {instances.map((item) => (
                    <option key={item.versionId} value={item.versionId}>
                      {instanceLabel(item, metadata)}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>请先在「游戏版本」安装一个实例。</p>
            )}
            {!isModpack && target && !isVanillaMod && (
              <div style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', flexDirection: 'column', gap: 3 }}>
                {loadingVersions ? (
                  <span>正在匹配适配版本…</span>
                ) : recommendedPick ? (
                  <>
                    <span className="truncate" title={recommendedPick.version.name}>
                      自动匹配：<strong style={{ color: 'var(--text)' }}>{recommendedPick.version.version}</strong>
                      {' · '}{channelMeta(recommendedPick.version.releaseChannel).label}
                      {!recommendedPick.exactMatch && isCrossVersionKind ? '（跨版本通用）' : ''}
                    </span>
                    {recommendedPick.version.dependencies.filter((d) => d.type === 'required').length > 0 && (
                      <span>
                        将自动一并安装 {recommendedPick.version.dependencies.filter((d) => d.type === 'required').length} 个必需前置
                      </span>
                    )}
                  </>
                ) : (
                  <span>暂未找到适配 {target.minecraftVersion} {project.kind === 'mod' ? loaderLabel(target.loaderType) : ''} 的版本</span>
                )}
              </div>
            )}
            <Button
              variant="accent"
              size="lg"
              style={{ width: '100%' }}
              disabled={
                installingId !== null
                || isInstallingInQueue
                || isQueuedInQueue
                || (!isModpack && (!target || isVanillaMod || (!loadingVersions && !recommendedPick)))
              }
              onClick={() => void installVersion()}
            >
              <DownloadSimple size={15} />
              {isInstallingInQueue
                ? '正在安装…'
                : isQueuedInQueue
                  ? '已在安装队列中'
                  : installingId === 'latest'
                    ? '正在提交…'
                    : isModpack
                      ? '安装为新实例'
                      : installed
                        ? '重新安装最新版'
                        : '一键安装'}
            </Button>
          </section>

          <section className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <h2 className="cd-section-title" style={{ marginBottom: 4 }}>项目信息</h2>
            <dl style={{ margin: 0, fontSize: 13 }}>
              <div className="cd-kv">
                <dt>下载量</dt>
                <dd className="num">{formatCount(detail?.downloads ?? project.downloads)}</dd>
              </div>
              {detail?.followers !== undefined && (
                <div className="cd-kv">
                  <dt>关注人数</dt>
                  <dd className="num">{formatCount(detail.followers)}</dd>
                </div>
              )}
              <div className="cd-kv">
                <dt>最近更新</dt>
                <dd className="num">{detail?.updated ? formatIsoDate(detail.updated) : (loadingDetail ? '…' : '—')}</dd>
              </div>
              <div className="cd-kv">
                <dt>运行环境</dt>
                <dd className="truncate" title={envSummary}>{envSummary}</dd>
              </div>
              <div className="cd-kv">
                <dt>支持版本</dt>
                <dd className="num truncate" title={versionRangeText}>{versionRangeText}</dd>
              </div>
              <div className="cd-kv">
                <dt>加载器</dt>
                <dd className="truncate" title={loadersSummary}>{loadersSummary}</dd>
              </div>
              {detail?.license && (
                <div className="cd-kv">
                  <dt>开源协议</dt>
                  <dd className="truncate">{detail.license}</dd>
                </div>
              )}
            </dl>
          </section>

          <section className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <h2 className="cd-section-title" style={{ marginBottom: 4 }}>相关链接</h2>
            {websiteUrl && (
              <Button size="sm" style={{ justifyContent: 'flex-start' }} onClick={() => openLink(websiteUrl)}>
                <ArrowSquareOut size={14} /> {project.provider === 'modrinth' ? 'Modrinth 主页' : 'CurseForge 主页'}
              </Button>
            )}
            {mcmodUrl && (
              <Button size="sm" style={{ justifyContent: 'flex-start' }} onClick={() => openLink(mcmodUrl)}>
                <ArrowSquareOut size={14} /> MC百科词条
              </Button>
            )}
            {detail?.links.wiki && (
              <Button size="sm" variant="ghost" style={{ justifyContent: 'flex-start' }} onClick={() => openLink(detail.links.wiki!)}>
                <ArrowSquareOut size={14} /> Wiki 文档
              </Button>
            )}
            {detail?.links.source && (
              <Button size="sm" variant="ghost" style={{ justifyContent: 'flex-start' }} onClick={() => openLink(detail.links.source!)}>
                <ArrowSquareOut size={14} /> 开源代码
              </Button>
            )}
            {detail?.links.issues && (
              <Button size="sm" variant="ghost" style={{ justifyContent: 'flex-start' }} onClick={() => openLink(detail.links.issues!)}>
                <ArrowSquareOut size={14} /> 问题反馈
              </Button>
            )}
          </section>
        </aside>
      </div>

      {lightboxIndex !== null && localizedGallery[lightboxIndex] && (
        <div
          className="cd-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="预览大图"
          onClick={() => setLightboxIndex(null)}
        >
          <div className="cd-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="cd-lightbox-bar">
              <span className="truncate">
                {localizedGallery[lightboxIndex]!.displayTitle || `截图 ${lightboxIndex + 1} / ${localizedGallery.length}`}
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                {localizedGallery.length > 1 && (
                  <>
                    <Button
                      size="sm"
                      aria-label="上一张"
                      onClick={() => setLightboxIndex((lightboxIndex - 1 + localizedGallery.length) % localizedGallery.length)}
                    >
                      <CaretLeft size={14} />
                    </Button>
                    <Button
                      size="sm"
                      aria-label="下一张"
                      onClick={() => setLightboxIndex((lightboxIndex + 1) % localizedGallery.length)}
                    >
                      <CaretRight size={14} />
                    </Button>
                  </>
                )}
                <Button size="sm" aria-label="关闭预览" onClick={() => setLightboxIndex(null)}>
                  <X size={14} />
                </Button>
              </div>
            </div>
            <img
              src={localizedGallery[lightboxIndex]!.url}
              alt={localizedGallery[lightboxIndex]!.displayTitle || '预览大图'}
              className="cd-lightbox-img"
            />
            {localizedGallery[lightboxIndex]!.displayDescription && (
              <p className="muted" style={{ margin: 0, fontSize: 13 }}>{localizedGallery[lightboxIndex]!.displayDescription}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
