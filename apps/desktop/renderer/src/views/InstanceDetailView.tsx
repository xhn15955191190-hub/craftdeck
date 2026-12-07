import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, FolderOpen, Image as ImageIcon, MagnifyingGlass, Star, TerminalWindow, Trash, UploadSimple, Warning, X } from '@phosphor-icons/react';
import type { ContentTaskSnapshot, InstalledContent } from '../../../../../src/desktop/launcherContentSchemas.js';
import type { DatapackEntry } from '../../../../../src/launcher/datapackManager.js';
import type { CommonGameOptions } from '../../../../../src/launcher/gameOptionsManager.js';
import type { InstanceMetadata } from '../../../../../src/launcher/instanceMetadata.js';
import type { SyncCategory } from '../../../../../src/launcher/instanceSync.js';
import type { JavaRuntimeInfo } from '../../../../../src/launcher/javaRuntimeManager.js';
import { checkJvmPresetCompatibility, JVM_OPTIMIZATION_PRESETS, type JvmPresetId } from '../../../../../src/launcher/jvmPresets.js';
import type { LauncherSettings, LauncherVersionInfo } from '../../../../../src/launcher/launcherSchemas.js';
import { createBisectSession, recordBisectOutcome, type ModBisectState } from '../../../../../src/launcher/modBisect.js';
import { diffModLists, normalizeModDiffKey, parseModManifestOrList, type DiffModRecord, type ModDiffReport } from '../../../../../src/launcher/modDiff.js';
import { formatModManifestText } from '../../../../../src/launcher/modManifestFormat.js';
import type { ModTogglePreset } from '../../../../../src/launcher/modPresetManager.js';
import type { MemorySuggestion } from '../../../../../src/launcher/runtimeAdvisor.js';
import type { ScreenshotEntry } from '../../../../../src/launcher/screenshotManager.js';
import type { LocalCrashAnalysis } from '../../../../../src/launcher/crashAnalyzer.js';
import type {
  ConfigFileEntry,
  ConfigPreviewEntry,
  CraftDeckApi,
  DuplicateModGroupEntry,
  LogSearchMatchEntry,
  ModListEntry,
  ModUpdateCheckResponse,
  PackEntry,
  SaveEntry,
  TrashedModEntry
} from '../api/launcherApi.js';
import type { QueuedContentInstall } from '../hooks/useCraftDeck.js';
import { Badge, Button, Segment, Tabs, ToggleSwitch } from '../components/UiPrimitives.js';
import { formatErrorMessage } from '../errors.js';
import { formatBytes, formatGameMode, formatIsoDate, formatLastPlayed, formatMb, formatPlaytime, loaderLabel, shortPath, supportsQuickPlayWorld } from '../format.js';

export type DetailTab = 'overview' | 'content' | 'saves' | 'screenshots' | 'diagnostics';
type ContentKind = 'mods' | 'rp' | 'sp' | 'config';
type ModFilter = 'all' | 'enabled' | 'disabled' | 'updatable';
type ModUpdateEntry = ModUpdateCheckResponse['updates'][number];
type IsolationInfo = {
  gameDir: string;
  minecraftVersion: string;
  loader: string;
  isolationMode?: 'isolated' | 'shared' | 'custom';
};

function isolationBadge(mode: IsolationInfo['isolationMode']): { label: string; tone: 'accent' | 'neutral' | 'warning' } {
  if (mode === 'shared') return { label: '共享目录', tone: 'warning' };
  if (mode === 'custom') return { label: '自定义目录', tone: 'neutral' };
  return { label: '已隔离', tone: 'accent' };
}

export function InstanceDetailView({
  api,
  settings,
  instance,
  allInstances = [],
  allMetadata = {},
  metadata,
  coverDataUrl,
  onCoverChanged,
  javaRuntimes = [],
  isCurrent = false,
  initialTab = 'overview',
  autoStartBisect = false,
  onConsumeAutoBisect,
  onEnqueueContentInstall,
  onActivate,
  onLaunch,
  onOpenLiveLogs,
  onContentInstallStarted,
  onBack,
  onRefresh,
  onNotify
}: {
  api: CraftDeckApi;
  settings: LauncherSettings;
  instance: LauncherVersionInfo;
  allInstances?: LauncherVersionInfo[];
  allMetadata?: Record<string, InstanceMetadata>;
  metadata?: InstanceMetadata;
  coverDataUrl?: string;
  onCoverChanged?: () => Promise<void>;
  javaRuntimes?: JavaRuntimeInfo[];
  isCurrent?: boolean;
  initialTab?: DetailTab;
  autoStartBisect?: boolean;
  onConsumeAutoBisect?: () => void;
  onEnqueueContentInstall?: (item: QueuedContentInstall) => void;
  onActivate?: () => Promise<void>;
  onLaunch?: () => void;
  onOpenLiveLogs?: () => void;
  onContentInstallStarted?: (snap: ContentTaskSnapshot) => void;
  onBack: () => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const [tab, setTab] = useState<DetailTab>(initialTab);
  const [displayName, setDisplayName] = useState(metadata?.displayName ?? '');
  const [notes, setNotes] = useState(metadata?.notes ?? '');
  const [customJavaPath, setCustomJavaPath] = useState(metadata?.customJavaPath ?? '');
  const [customMaxMem, setCustomMaxMem] = useState(metadata?.customMaxMemoryMb ? String(metadata.customMaxMemoryMb) : '');
  const [customWidth, setCustomWidth] = useState(metadata?.customWindowWidth ? String(metadata.customWindowWidth) : '');
  const [customHeight, setCustomHeight] = useState(metadata?.customWindowHeight ? String(metadata.customWindowHeight) : '');
  const [customJvmArgs, setCustomJvmArgs] = useState(metadata?.customJvmArgs ?? '');
  const [tags, setTags] = useState<string[]>(metadata?.tags ?? []);
  const [tagInput, setTagInput] = useState('');
  const [memSuggestion, setMemSuggestion] = useState<MemorySuggestion | null>(null);
  const [gameOptions, setGameOptions] = useState<CommonGameOptions | null>(null);
  const [savingOptions, setSavingOptions] = useState(false);
  const [locationInfo, setLocationInfo] = useState<IsolationInfo | null>(null);
  const [templateExists, setTemplateExists] = useState(false);

  // Cross-instance sync state
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncSourceId, setSyncSourceId] = useState('');
  const [syncCats, setSyncCats] = useState<SyncCategory[]>(['options', 'shaderpacks', 'resourcepacks']);

  // Mod bisect & dependency protection state (persisted in localStorage so navigating away or restarting never orphans disabled mods!)
  const bisectStorageKey = `craftdeck:bisect:${instance.versionId}`;
  const [bisect, setBisectState] = useState<ModBisectState | null>(() => {
    try {
      const raw = window.localStorage.getItem(bisectStorageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as ModBisectState;
      if (parsed && Array.isArray(parsed.initialEnabled) && Array.isArray(parsed.suspects)) {
        return parsed;
      }
    } catch {
      /* ignore corrupt storage */
    }
    return null;
  });
  const setBisect = (next: ModBisectState | null) => {
    setBisectState(next);
    try {
      if (next) window.localStorage.setItem(bisectStorageKey, JSON.stringify(next));
      else window.localStorage.removeItem(bisectStorageKey);
    } catch {
      /* ignore storage quota */
    }
  };
  const [installedContent, setInstalledContent] = useState<InstalledContent[]>([]);
  const [pendingDepWarning, setPendingDepWarning] = useState<{
    modName: string;
    actionLabel: string;
    dependents: string[];
    proceed: () => Promise<void>;
  } | null>(null);

  // Save datapacks state
  const [datapacksSave, setDatapacksSave] = useState<string | null>(null);
  const [datapacks, setDatapacks] = useState<DatapackEntry[]>([]);

  // Screenshots state
  const [screenshots, setScreenshots] = useState<ScreenshotEntry[]>([]);
  const [shotPreviews, setShotPreviews] = useState<Record<string, string>>({});
  const [lightboxShot, setLightboxShot] = useState<ScreenshotEntry | null>(null);
  const [lightboxFullUrl, setLightboxFullUrl] = useState<string | null>(null);

  const [mods, setMods] = useState<ModListEntry[]>([]);
  const [duplicateMods, setDuplicateMods] = useState<DuplicateModGroupEntry[]>([]);
  const [trashedMods, setTrashedMods] = useState<TrashedModEntry[]>([]);
  const [modUpdates, setModUpdates] = useState<Record<string, ModUpdateEntry>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingMods, setUpdatingMods] = useState(false);
  const [modQuery, setModQuery] = useState('');
  const [modFilter, setModFilter] = useState<ModFilter>('all');
  const [selectedModFiles, setSelectedModFiles] = useState<Set<string>>(new Set());
  const [modPresets, setModPresets] = useState<ModTogglePreset[]>([]);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [presetBarOpen, setPresetBarOpen] = useState(false);

  // Mod diff comparison state
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffMode, setDiffMode] = useState<'paste' | 'instance'>('paste');
  const [diffText, setDiffText] = useState('');
  const [diffInstanceId, setDiffInstanceId] = useState('');
  const [diffReport, setDiffReport] = useState<ModDiffReport | null>(null);
  const [installingMissingKey, setInstallingMissingKey] = useState<string | null>(null);

  // World level.dat quick rule editor state
  const [editingSave, setEditingSave] = useState<string | null>(null);
  const [saveRuleDraft, setSaveRuleDraft] = useState<{
    levelName: string;
    gameType: 0 | 1 | 2 | 3;
    allowCommands: boolean;
    hardcore: boolean;
    clearWeather: boolean;
  }>({ levelName: '', gameType: 0, allowCommands: false, hardcore: false, clearWeather: false });

  const [resourcePacks, setResourcePacks] = useState<PackEntry[]>([]);
  const [shaderPacks, setShaderPacks] = useState<PackEntry[]>([]);
  const [configs, setConfigs] = useState<ConfigFileEntry[]>([]);
  const [configQuery, setConfigQuery] = useState('');
  const [selectedConfigPath, setSelectedConfigPath] = useState<string | null>(null);
  const [configPreview, setConfigPreview] = useState<ConfigPreviewEntry | null>(null);
  const [editingConfig, setEditingConfig] = useState(false);
  const [configDraft, setConfigDraft] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);
  const [loadingConfig, setLoadingConfig] = useState(false);

  const [saves, setSaves] = useState<SaveEntry[]>([]);
  const [copySaveTarget, setCopySaveTarget] = useState<string | null>(null);
  const [copySaveName, setCopySaveName] = useState('');
  const [confirmTrashSave, setConfirmTrashSave] = useState<string | null>(null);

  const [logs, setLogs] = useState<string[]>([]);
  const [logQuery, setLogQuery] = useState('');
  const [logMatches, setLogMatches] = useState<LogSearchMatchEntry[] | null>(null);
  const [searchingLogs, setSearchingLogs] = useState(false);
  const [crashReports, setCrashReports] = useState<Array<{ fileName: string; filePath: string; modifiedAt: string }>>([]);
  const [analysis, setAnalysis] = useState<LocalCrashAnalysis | null>(null);
  const [repairIssues, setRepairIssues] = useState<Array<{ label: string; reason: string }>>([]);
  const [contentKind, setContentKind] = useState<ContentKind>('mods');
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyName, setCopyName] = useState('');
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [busy, setBusy] = useState(false);

  const req = { minecraftRoot: settings.minecraftRoot, versionId: instance.versionId };

  const reloadLocation = async () => {
    try {
      const loc = await api.content.location(req);
      setLocationInfo(loc);
    } catch {
      setLocationInfo(null);
    }
  };

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, instance.versionId]);

  useEffect(() => {
    if (!autoStartBisect || bisect || mods.length === 0) return;
    setTab('content');
    setContentKind('mods');
    onConsumeAutoBisect?.();
    void startBisect();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartBisect, mods.length]);

  useEffect(() => {
    setDisplayName(metadata?.displayName ?? '');
    setNotes(metadata?.notes ?? '');
    setCustomJavaPath(metadata?.customJavaPath ?? '');
    setCustomMaxMem(metadata?.customMaxMemoryMb ? String(metadata.customMaxMemoryMb) : '');
    setCustomWidth(metadata?.customWindowWidth ? String(metadata.customWindowWidth) : '');
    setCustomHeight(metadata?.customWindowHeight ? String(metadata.customWindowHeight) : '');
    setCustomJvmArgs(metadata?.customJvmArgs ?? '');
    setTags(metadata?.tags ?? []);
    setTagInput('');
    setConfirmTrash(false);
    setCopyOpen(false);
    setCopyName('');
    setRepairIssues([]);
    setModUpdates({});
    setModQuery('');
    setModFilter('all');
    setSelectedModFiles(new Set());
    setPresetBarOpen(false);
    setPresetNameInput('');
    setDiffOpen(false);
    setDiffReport(null);
    setSelectedConfigPath(null);
    setConfigPreview(null);
    setEditingConfig(false);
    setConfigDraft('');
    setPendingDepWarning(null);
    setCopySaveTarget(null);
    setConfirmTrashSave(null);
    setLogQuery('');
    setLogMatches(null);
    setAnalysis(null);
  }, [
    instance.versionId,
    metadata?.displayName,
    metadata?.notes,
    metadata?.customJavaPath,
    metadata?.customMaxMemoryMb,
    metadata?.customWindowWidth,
    metadata?.customWindowHeight,
    metadata?.customJvmArgs,
    metadata?.tags
  ]);

  useEffect(() => {
    let live = true;
    void api.content.location(req)
      .then((loc) => { if (live) setLocationInfo(loc); })
      .catch(() => { if (live) setLocationInfo(null); });
    void api.instances.optionsTemplateStatus?.()
      .then((res) => { if (live) setTemplateExists(Boolean(res?.exists)); })
      .catch(() => undefined);
    void api.instances.readGameOptions?.(req)
      .then((opts) => { if (live) setGameOptions(opts); })
      .catch(() => { if (live) setGameOptions(null); });
    void api.launcher.recommendMemory?.({
      isModpack: instance.isModpack || instance.hasMods,
      modCount: instance.isModpack ? 80 : instance.hasMods ? 20 : 0
    })
      .then((rec) => { if (live) setMemSuggestion(rec); })
      .catch(() => undefined);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance.versionId, settings.minecraftRoot, settings.versionIsolationMode]);

  const reloadMods = async () => {
    const [modRes, t] = await Promise.all([
      api.instances.listMods(req).catch(() => ({ mods: [] as ModListEntry[], duplicates: [] as DuplicateModGroupEntry[] })),
      api.instances.listTrashedMods?.(req).catch(() => [] as TrashedModEntry[]) ?? Promise.resolve([] as TrashedModEntry[])
    ]);
    setMods(modRes.mods);
    setDuplicateMods(modRes.duplicates ?? []);
    setTrashedMods(t);
  };

  const reloadSaves = async () => {
    const list = await api.instances.listSaves(req).catch(() => [] as SaveEntry[]);
    setSaves(list);
  };

  useEffect(() => {
    let live = true;
    if (tab === 'content') {
      void Promise.all([
        api.instances.listMods(req).catch(() => ({ mods: [] as ModListEntry[], duplicates: [] as DuplicateModGroupEntry[] })),
        api.instances.listTrashedMods?.(req).catch(() => [] as TrashedModEntry[]) ?? Promise.resolve([] as TrashedModEntry[]),
        api.instances.listResourcePacks(req).catch(() => [] as PackEntry[]),
        api.instances.listShaderPacks(req).catch(() => [] as PackEntry[]),
        api.instances.listConfigs?.(req).catch(() => [] as ConfigFileEntry[]) ?? Promise.resolve([] as ConfigFileEntry[]),
        api.content.location(req).then((loc) => api.content.installed({ gameDir: loc.gameDir })).catch(() => [] as InstalledContent[]),
        api.instances.listModPresets?.(req).catch(() => [] as ModTogglePreset[]) ?? Promise.resolve([] as ModTogglePreset[])
      ]).then(([modRes, t, rp, sp, cfgs, instContent, presets]) => {
        if (!live) return;
        setMods(modRes.mods);
        setDuplicateMods(modRes.duplicates ?? []);
        setTrashedMods(t);
        setResourcePacks(rp);
        setShaderPacks(sp);
        setConfigs(cfgs);
        setInstalledContent(instContent);
        setModPresets(presets);
        if (modRes.mods.length > 0) {
          void api.launcher.recommendMemory?.({
            isModpack: instance.isModpack || modRes.mods.length > 0,
            modCount: modRes.mods.length
          }).then((rec) => { if (live) setMemSuggestion(rec); }).catch(() => undefined);
        }
      });
    } else if (tab === 'saves') {
      void api.instances.listSaves(req).then((list) => { if (live) setSaves(list); }).catch(() => { if (live) setSaves([]); });
    } else if (tab === 'screenshots') {
      void api.instances.listScreenshots?.(req).then(async (list) => {
        if (!live) return;
        setScreenshots(list);
        for (const shot of list.slice(0, 36)) {
          if (!live) break;
          const preview = await api.instances.readScreenshot?.({ ...req, fileName: shot.fileName, thumbnail: true }).catch(() => null);
          if (live && preview?.dataUrl) {
            setShotPreviews((prev) => ({ ...prev, [shot.fileName]: preview.dataUrl }));
          }
        }
      }).catch(() => { if (live) setScreenshots([]); });
    } else if (tab === 'diagnostics') {
      void api.launcher.tailLatestLog(req).then((lines) => { if (live) setLogs(lines); }).catch(() => { if (live) setLogs([]); });
      void api.launcher.listCrashReports(req).then((list) => { if (live) setCrashReports(list); }).catch(() => { if (live) setCrashReports([]); });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, instance.versionId]);

  useEffect(() => {
    let live = true;
    setLightboxFullUrl(null);
    if (!lightboxShot || !api.instances.readScreenshot) return;
    void api.instances.readScreenshot({ ...req, fileName: lightboxShot.fileName, thumbnail: false })
      .then((res) => { if (live && res?.dataUrl) setLightboxFullUrl(res.dataUrl); })
      .catch(() => undefined);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightboxShot?.fileName]);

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

  const toggleFavorite = () => run(async () => {
    const next = !metadata?.favorite;
    await api.instances.updateMetadata({
      versionId: instance.versionId,
      patch: { favorite: next }
    });
    await onRefresh();
    onNotify(next ? '已加入星标并置顶' : '已取消星标');
  });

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
        notes: notes.trim(),
        tags,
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

  function applyJvmPreset(presetId: JvmPresetId) {
    const activeJavaPath = customJavaPath.trim() || settings.javaPath;
    const matchedJava = javaRuntimes.find((j) => j.path === activeJavaPath);
    const check = checkJvmPresetCompatibility(presetId, matchedJava?.version?.major);
    if (!check.compatible && check.warning) {
      onNotify(check.warning);
      return;
    }
    setCustomJvmArgs(check.preset.args);
    onNotify(`已填入「${check.preset.label}」参数，点击下方保存生效`);
  }

  async function batchToggleSelectedMods(enable: boolean) {
    const targets = mods.filter((m) => selectedModFiles.has(m.fileName) && m.enabled !== enable);
    if (!targets.length) {
      setSelectedModFiles(new Set());
      return;
    }
    await run(async () => {
      for (const m of targets) {
        await api.instances.toggleMod({ ...req, fileName: m.fileName, enabled: enable });
      }
      setSelectedModFiles(new Set());
      await reloadMods();
      onNotify(`已批量${enable ? '启用' : '停用'} ${targets.length} 个模组`);
    });
  }

  async function batchTrashSelectedMods() {
    const targets = mods.filter((m) => selectedModFiles.has(m.fileName));
    if (!targets.length) return;
    await run(async () => {
      for (const m of targets) {
        await api.instances.trashMod({ ...req, fileName: m.fileName });
      }
      setSelectedModFiles(new Set());
      await reloadMods();
      onNotify(`已将 ${targets.length} 个模组移入回收站`);
    });
  }

  async function saveCurrentModPreset() {
    if (!api.instances.saveModPreset) return;
    const clean = presetNameInput.trim();
    if (!clean) {
      onNotify('请输入预设方案名称（如：日常光影、极速生电）');
      return;
    }
    await run(async () => {
      const enabledFiles = mods.filter((m) => m.enabled).map((m) => m.fileName.replace(/\.disabled$/i, ''));
      const next = await api.instances.saveModPreset!({ ...req, name: clean, enabledFiles });
      setModPresets(next);
      setPresetNameInput('');
      onNotify(`已保存模组预设「${clean}」（含 ${enabledFiles.length} 个启用模组）`);
    });
  }

  async function applyModPreset(preset: ModTogglePreset) {
    await run(async () => {
      const allBases = mods.map((m) => m.fileName.replace(/\.disabled$/i, ''));
      await applyModEnabledMask(new Set(preset.enabledFiles), allBases);
      onNotify(`已切换到模组预设「${preset.name}」`);
    });
  }

  async function copyModManifest() {
    const text = formatModManifestText({
      instanceTitle: shownTitle,
      minecraftVersion: instance.minecraftVersion,
      loaderLabel: loaderLabel(instance.loaderType),
      mods: mods.map((m) => ({
        name: m.chineseTitle?.trim() || m.metadata?.mods?.[0]?.displayName?.trim() || m.name || m.guessedName || m.fileName,
        version: m.metadata?.mods?.[0]?.version?.trim() || m.version || m.guessedVersion,
        fileName: m.fileName,
        enabled: m.enabled
      }))
    });
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`已复制 ${mods.length} 个模组的清单到剪贴板`);
    } catch {
      onNotify('复制失败，请检查剪贴板权限');
    }
  }

  async function launchIntoWorld(save: SaveEntry) {
    await run(async () => {
      const folder = save.folderName || save.saveName;
      const res = await api.launcher.start({
        minecraftRoot: settings.minecraftRoot,
        javaPath: settings.javaPath,
        versionId: instance.versionId,
        worldName: folder
      });
      onNotify(
        res.started
          ? `正在启动 ${shownTitle} 并直接进入世界「${save.levelName || save.saveName}」`
          : res.reason || '未能启动，请检查 Java 与游戏文件'
      );
      await onRefresh();
    });
  }

  function toDiffRecords(list: readonly ModListEntry[]): DiffModRecord[] {
    return list
      .filter((m) => m.enabled)
      .map((m) => ({
        key: normalizeModDiffKey(m.fileName),
        name: m.chineseTitle?.trim() || m.metadata?.mods?.[0]?.displayName?.trim() || m.name || m.guessedName || m.fileName,
        version: m.metadata?.mods?.[0]?.version?.trim() || m.version || m.guessedVersion || '',
        fileName: m.fileName
      }));
  }

  async function runModDiff() {
    const localRecords = toDiffRecords(mods);
    if (diffMode === 'paste') {
      const remoteRecords = parseModManifestOrList(diffText);
      if (!remoteRecords.length) {
        onNotify('未在粘贴内容中识别到任何 .jar 模组，请粘贴 CraftDeck 导出的模组清单或 .jar 列表');
        return;
      }
      setDiffReport(diffModLists(localRecords, remoteRecords));
      return;
    }
    if (!diffInstanceId) {
      onNotify('请选择要对比的本机实例');
      return;
    }
    await run(async () => {
      const other = await api.instances.listMods({ minecraftRoot: settings.minecraftRoot, versionId: diffInstanceId });
      setDiffReport(diffModLists(localRecords, toDiffRecords(other.mods)));
    });
  }

  function addTag() {
    const clean = tagInput.trim().slice(0, 24);
    if (!clean) return;
    if (tags.includes(clean)) {
      setTagInput('');
      return;
    }
    setTags((prev) => [...prev, clean]);
    setTagInput('');
  }

  function removeTag(target: string) {
    setTags((prev) => prev.filter((t) => t !== target));
  }

  async function pickCustomCover() {
    if (!api.instances.setCover) return;
    const picked = await api.dialogs.selectFile([{ name: '图片文件 (PNG/JPG/WEBP)', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]);
    if (!picked) return;
    await run(async () => {
      await api.instances.setCover!({ versionId: instance.versionId, sourceImagePath: picked });
      await onCoverChanged?.();
      await onRefresh();
      onNotify('已更新实例封面图');
    });
  }

  async function clearCustomCover() {
    if (!api.instances.clearCover) return;
    await run(async () => {
      await api.instances.clearCover!({ versionId: instance.versionId });
      await onCoverChanged?.();
      await onRefresh();
      onNotify('已恢复默认实例图标');
    });
  }

  async function saveVisualGameOptions() {
    if (!gameOptions || !api.instances.saveGameOptions) return;
    setSavingOptions(true);
    try {
      const updated = await api.instances.saveGameOptions({
        ...req,
        patch: {
          lang: gameOptions.lang,
          renderDistance: gameOptions.renderDistance,
          maxFps: gameOptions.maxFps,
          fovDegrees: gameOptions.fovDegrees,
          fullscreen: gameOptions.fullscreen,
          skipTutorial: gameOptions.skipTutorial
        }
      });
      setGameOptions(updated);
      onNotify('已保存常用游戏选项（options.txt）');
    } catch (error) {
      onNotify(formatErrorMessage(error, '保存游戏选项失败'));
    } finally {
      setSavingOptions(false);
    }
  }

  function findRequiredDependents(mod: ModListEntry): string[] {
    if (!installedContent.length) return [];
    const baseName = mod.fileName.replace(/\.disabled$/i, '').toLowerCase();
    const matched = installedContent.find((item) =>
      item.kind === 'mod'
      && item.files.some((f) => (f.path.split(/[\\/]/).pop() || '').toLowerCase() === baseName)
    );
    if (!matched) return [];
    const enabledBases = new Set(
      mods.filter((m) => m.enabled).map((m) => m.fileName.replace(/\.disabled$/i, '').toLowerCase())
    );
    return installedContent
      .filter((other) => {
        if (other.projectId === matched.projectId || other.kind !== 'mod') return false;
        const isEnabled = other.files.some((f) => enabledBases.has((f.path.split(/[\\/]/).pop() || '').toLowerCase()));
        if (!isEnabled) return false;
        return Boolean(other.dependencies?.some((dep) => dep.type === 'required' && dep.projectId === matched.projectId));
      })
      .map((other) => other.name || other.projectId);
  }

  async function checkUpdates() {
    if (!api.instances.checkModUpdates) return;
    setCheckingUpdates(true);
    try {
      const res = await api.instances.checkModUpdates(req);
      const findings = Array.isArray(res) ? res : (res?.updates ?? []);
      const map: Record<string, ModUpdateEntry> = {};
      for (const u of findings) {
        if (u && typeof u.fileName === 'string' && typeof u.latestVersion === 'string' && u.latestVersion) {
          map[u.fileName] = u;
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

  async function waitForContentIdle(): Promise<ContentTaskSnapshot> {
    for (let i = 0; i < 240; i += 1) {
      const snap = await api.content.snapshot();
      if (snap.status !== 'running') return snap;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return api.content.snapshot();
  }

  async function applyModUpdates(targets: ModUpdateEntry[]) {
    if (!targets.length) return;
    setUpdatingMods(true);
    try {
      const loc = locationInfo ?? await api.content.location(req);
      const loader = (loc.loader === 'fabric' || loc.loader === 'forge' || loc.loader === 'neoforge' || loc.loader === 'quilt')
        ? loc.loader
        : 'fabric';
      let updatedCount = 0;
      let failedCount = 0;
      for (const item of targets) {
        if (!item.projectId || !item.latestVersionId) {
          failedCount += 1;
          continue;
        }
        try {
          const snap = await api.content.install({
            gameDir: loc.gameDir,
            provider: 'modrinth',
            projectId: item.projectId,
            versionId: item.latestVersionId,
            minecraftVersion: loc.minecraftVersion,
            loader,
            kind: 'mod',
            adoptFileName: item.fileName,
            ...(item.installedVersionId ? { adoptVersionId: item.installedVersionId } : {})
          });
          onContentInstallStarted?.(snap);
          const finalSnap = snap.status === 'running' ? await waitForContentIdle() : snap;
          if (finalSnap.status === 'ready') {
            updatedCount += 1;
            setModUpdates((prev) => {
              const next = { ...prev };
              delete next[item.fileName];
              return next;
            });
          } else {
            failedCount += 1;
          }
        } catch {
          failedCount += 1;
        }
      }
      await reloadMods();
      if (updatedCount > 0 && failedCount === 0) {
        onNotify(`已原子更新 ${updatedCount} 个模组`);
      } else if (updatedCount > 0) {
        onNotify(`已更新 ${updatedCount} 个模组，${failedCount} 个失败`);
      } else {
        onNotify('模组更新未能完成，请检查网络或顶部进度提示');
      }
    } catch (error) {
      onNotify(formatErrorMessage(error, '模组更新失败'));
    } finally {
      setUpdatingMods(false);
    }
  }

  async function openConfigPreview(relativePath: string) {
    if (!api.instances.previewConfig) return;
    setSelectedConfigPath(relativePath);
    setEditingConfig(false);
    setConfigDraft('');
    setLoadingConfig(true);
    try {
      const preview = await api.instances.previewConfig({ ...req, relativePath });
      setConfigPreview(preview);
    } catch (error) {
      onNotify(formatErrorMessage(error, '读取配置文件失败'));
      setConfigPreview(null);
    } finally {
      setLoadingConfig(false);
    }
  }

  async function beginEditConfig() {
    if (!configPreview || !api.instances.readConfigForEdit) return;
    setLoadingConfig(true);
    try {
      const editable = await api.instances.readConfigForEdit({ ...req, relativePath: configPreview.relativePath });
      setConfigDraft(editable.content);
      setEditingConfig(true);
    } catch (error) {
      onNotify(formatErrorMessage(error, '无法编辑该配置文件'));
    } finally {
      setLoadingConfig(false);
    }
  }

  async function saveEditedConfig() {
    if (!configPreview || !api.instances.saveConfig) return;
    setSavingConfig(true);
    try {
      const saved = await api.instances.saveConfig({
        ...req,
        relativePath: configPreview.relativePath,
        content: configDraft
      });
      setEditingConfig(false);
      await openConfigPreview(configPreview.relativePath);
      onNotify(`已保存配置并自动备份至 ${shortPath(saved.backupPath, 2)}`);
    } catch (error) {
      onNotify(formatErrorMessage(error, '保存配置文件失败'));
    } finally {
      setSavingConfig(false);
    }
  }

  async function applyModEnabledMask(enabledSet: Set<string>, scopeFiles: readonly string[]) {
    const currentRes = await api.instances.listMods(req);
    const byBase = new Map<string, ModListEntry>();
    for (const m of currentRes.mods) {
      byBase.set(m.fileName.replace(/\.disabled$/i, ''), m);
    }
    for (const rawFile of scopeFiles) {
      const base = rawFile.replace(/\.disabled$/i, '');
      const cur = byBase.get(base);
      if (!cur) continue;
      const wantEnabled = enabledSet.has(base);
      if (cur.enabled !== wantEnabled) {
        await api.instances.toggleMod({ ...req, fileName: cur.fileName, enabled: wantEnabled });
      }
    }
    await reloadMods();
  }

  async function startBisect() {
    const enabledNames = mods.filter((m) => m.enabled).map((m) => m.fileName.replace(/\.disabled$/i, ''));
    if (enabledNames.length < 2) {
      onNotify('至少需要 2 个已启用模组才能进行二分排查');
      return;
    }
    const session = createBisectSession(enabledNames);
    // Persist initialEnabled BEFORE mutating disk so even partial failure or crash allows 1-click full restore!
    setBisect(session);
    await run(async () => {
      await applyModEnabledMask(new Set(session.activeHalf), session.initialEnabled);
      onNotify(`已开启二分排查（预计最多 ${session.maxSteps} 轮）：已临时停用后半批 ${session.inactiveHalf.length} 个模组`);
    });
  }

  async function advanceBisect(crashed: boolean) {
    if (!bisect) return;
    const next = recordBisectOutcome(bisect, crashed);
    await run(async () => {
      if (next.status === 'testing') {
        await applyModEnabledMask(new Set(next.activeHalf), next.initialEnabled);
        setBisect(next);
        onNotify(`进入第 ${next.step} 轮测试：剩余 ${next.suspects.length} 个嫌疑模组，请启动游戏验证`);
      } else if (next.status === 'found') {
        setBisect(next);
        onNotify(`已锁定冲突模组：${next.culprit}`);
      } else {
        await applyModEnabledMask(new Set(next.initialEnabled), next.initialEnabled);
        setBisect(null);
        onNotify('未能复现崩溃，已恢复全部初始模组状态');
      }
    });
  }

  async function exitBisect(disableCulprit: boolean) {
    if (!bisect) return;
    await run(async () => {
      const restoreSet = new Set(bisect.initialEnabled);
      if (disableCulprit && bisect.culprit) restoreSet.delete(bisect.culprit);
      await applyModEnabledMask(restoreSet, bisect.initialEnabled);
      const culpritName = bisect.culprit;
      setBisect(null);
      onNotify(
        disableCulprit && culpritName
          ? `已停用冲突模组 ${culpritName} 并恢复其余全部模组`
          : '已结束排查并恢复全部初始模组'
      );
    });
  }

  async function openSaveDatapacks(saveName: string) {
    if (datapacksSave === saveName) {
      setDatapacksSave(null);
      return;
    }
    setEditingSave(null);
    setDatapacksSave(saveName);
    const list = await api.instances.listDatapacks?.({ ...req, saveName }).catch(() => [] as DatapackEntry[]) ?? [];
    setDatapacks(list);
  }

  function openSaveRuleEditor(save: SaveEntry) {
    if (editingSave === save.saveName) {
      setEditingSave(null);
      return;
    }
    setDatapacksSave(null);
    setCopySaveTarget(null);
    setConfirmTrashSave(null);
    const gt = save.gameType === 1 || save.gameType === 2 || save.gameType === 3 ? save.gameType : 0;
    setSaveRuleDraft({
      levelName: save.levelName || save.saveName,
      gameType: gt,
      allowCommands: Boolean(save.allowCommands),
      hardcore: Boolean(save.hardcore),
      clearWeather: false
    });
    setEditingSave(save.saveName);
  }

  async function commitSaveRules(saveName: string) {
    if (!api.instances.updateSaveLevelDat) return;
    await run(async () => {
      await api.instances.updateSaveLevelDat!({
        ...req,
        saveName,
        patch: {
          levelName: saveRuleDraft.levelName.trim() || undefined,
          gameType: saveRuleDraft.gameType,
          allowCommands: saveRuleDraft.allowCommands,
          hardcore: saveRuleDraft.hardcore,
          clearWeather: saveRuleDraft.clearWeather || undefined
        }
      });
      setEditingSave(null);
      await reloadSaves();
      onNotify(`已更新存档「${saveName}」规则并自动生成 level.dat_craftdeck_bak 备份`);
    });
  }

  async function installMissingDiffMods(targets: DiffModRecord[]) {
    if (!targets.length) return;
    setInstallingMissingKey(targets.length === 1 ? targets[0]!.key : '__all__');
    try {
      const loc = await api.content.location(req);
      const loader: 'fabric' | 'forge' | 'neoforge' | 'quilt' | 'vanilla' =
        (loc.loader === 'fabric' || loc.loader === 'forge' || loc.loader === 'neoforge' || loc.loader === 'quilt' || loc.loader === 'vanilla')
          ? loc.loader
          : 'fabric';
      let queued = 0;
      const unmatched: string[] = [];

      for (const item of targets) {
        // Extract English/filename stem rather than localized Chinese title so Modrinth search matches accurately
        const fileStem = item.fileName
          .replace(/\.jar(\.disabled)?$/i, '')
          .replace(/[-_+ ]+(fabric|forge|neoforge|quilt)(?:[-_+ ]+\d.*|$)/i, '')
          .replace(/[-_+ ]+mc\d+\.\d+.*$/i, '')
          .replace(/[-_+ ]+v?\d+\.\d+.*$/i, '')
          .replace(/[-_+]+/g, ' ')
          .trim();
        const asciiName = /^[A-Za-z0-9 ._+-]+$/.test(item.name.trim()) ? item.name.trim() : '';
        const rawQuery = fileStem || asciiName;
        const keyNeedle = normalizeModDiffKey(fileStem || asciiName || item.fileName);
        if (!rawQuery || !keyNeedle || keyNeedle.length < 2) {
          unmatched.push(item.name || item.fileName);
          continue;
        }
        try {
          const searchRes = await api.content.search({
            provider: 'modrinth',
            kind: 'mod',
            query: rawQuery,
            minecraftVersion: loc.minecraftVersion,
            loader,
            offset: 0
          });
          // Strict similarity gate: NEVER blindly install searchRes.projects[0] when slug/title does not match!
          const exactMatch = searchRes.projects.find((p) => {
            const slugKey = normalizeModDiffKey(p.slug);
            const titleKey = normalizeModDiffKey(p.title);
            return slugKey === keyNeedle || titleKey === keyNeedle;
          });
          const closeMatch = !exactMatch && keyNeedle.length >= 4
            ? searchRes.projects.find((p) => {
                const slugKey = normalizeModDiffKey(p.slug);
                const titleKey = normalizeModDiffKey(p.title);
                return slugKey.startsWith(keyNeedle) || keyNeedle.startsWith(slugKey) || titleKey === keyNeedle;
              })
            : undefined;
          const match = exactMatch ?? closeMatch;
          if (!match) {
            unmatched.push(item.name || rawQuery);
            continue;
          }
          const versions = await api.content.versions({
            provider: 'modrinth',
            projectId: match.id,
            kind: 'mod',
            minecraftVersion: loc.minecraftVersion,
            loader
          });
          const targetVer = item.version.trim().toLowerCase();
          const chosen =
            (targetVer ? versions.find((v) => v.version.toLowerCase().includes(targetVer) || v.name.toLowerCase().includes(targetVer)) : undefined)
            ?? versions.find((v) => v.releaseChannel === 'release')
            ?? versions[0];
          if (!chosen) {
            unmatched.push(item.name || rawQuery);
            continue;
          }
          const installReq = {
            gameDir: loc.gameDir,
            provider: 'modrinth' as const,
            projectId: match.id,
            versionId: chosen.id,
            minecraftVersion: loc.minecraftVersion,
            loader,
            kind: 'mod' as const
          };
          if (onEnqueueContentInstall) {
            onEnqueueContentInstall({
              key: `diff:${match.id}:${chosen.id}:${loc.gameDir}`,
              projectKey: `modrinth:${match.id}`,
              title: match.chineseTitle || match.title,
              targetLabel: shownTitle,
              request: installReq
            });
          } else {
            const snap = await api.content.install(installReq);
            onContentInstallStarted?.(snap);
          }
          queued += 1;
        } catch {
          unmatched.push(rawQuery);
        }
      }

      if (queued > 0 && unmatched.length === 0) {
        onNotify(`已自动匹配并将 ${queued} 个缺失模组加入后台安装队列（顶部查看进度）`);
      } else if (queued > 0) {
        onNotify(`已加入 ${queued} 个模组到安装队列；${unmatched.length} 个未在 Modrinth 自动匹配（${unmatched.slice(0, 2).join('、')}）`);
      } else {
        onNotify(`未能自动匹配缺失模组（可能来自 CurseForge 或私有模组），可在下载页手动搜索`);
      }
    } catch (error) {
      onNotify(formatErrorMessage(error, '自动补装缺失模组失败'));
    } finally {
      setInstallingMissingKey(null);
    }
  }

  async function reloadScreenshots() {
    const list = await api.instances.listScreenshots?.(req).catch(() => [] as ScreenshotEntry[]) ?? [];
    setScreenshots(list);
  }

  async function searchLogsNow(e?: React.FormEvent) {
    e?.preventDefault();
    const q = logQuery.trim();
    if (!q) {
      setLogMatches(null);
      return;
    }
    if (!api.launcher.searchLogs) return;
    setSearchingLogs(true);
    try {
      const hits = await api.launcher.searchLogs({ ...req, query: q, limit: 120 });
      setLogMatches(hits);
    } catch (error) {
      onNotify(formatErrorMessage(error, '搜索日志失败'));
    } finally {
      setSearchingLogs(false);
    }
  }

  const shownTitle = metadata?.displayName?.trim() || instance.versionName || instance.versionId;
  const playtimeText = formatPlaytime(metadata?.totalPlaytimeSeconds);
  const enabledMods = mods.filter((m) => m.enabled).length;
  const updatableCount = Object.keys(modUpdates).length;
  const memory = metadata?.customMaxMemoryMb ?? settings.maxMemoryMb;
  const javaShown = metadata?.customJavaPath || settings.javaPath;
  const knownJava = javaRuntimes.some((j) => j.path === customJavaPath);
  const isoBadge = isolationBadge(locationInfo?.isolationMode);

  const filteredMods = useMemo(() => {
    const q = modQuery.trim().toLowerCase();
    return mods.filter((m) => {
      if (modFilter === 'enabled' && !m.enabled) return false;
      if (modFilter === 'disabled' && m.enabled) return false;
      if (modFilter === 'updatable' && !modUpdates[m.fileName]) return false;
      if (!q) return true;
      const primaryMeta = m.metadata?.mods?.[0];
      const text = `${m.chineseTitle ?? ''} ${m.chineseDescription ?? ''} ${primaryMeta?.displayName ?? ''} ${primaryMeta?.modId ?? ''} ${m.name ?? ''} ${m.guessedName ?? ''} ${m.fileName}`.toLowerCase();
      return text.includes(q);
    });
  }, [mods, modQuery, modFilter, modUpdates]);

  const filteredConfigs = useMemo(() => {
    const q = configQuery.trim().toLowerCase();
    if (!q) return configs;
    return configs.filter((c) => c.relativePath.toLowerCase().includes(q));
  }, [configs, configQuery]);

  const contentRows: Array<{
    key: string;
    name: string;
    englishName?: string;
    sub: string;
    version?: string;
    update?: ModUpdateEntry;
    size: number;
    enabled: boolean;
    priority?: number;
    canMoveUp?: boolean;
    canMoveDown?: boolean;
    movePriority?: (dir: 'up' | 'down') => Promise<void>;
    toggle: () => Promise<void>;
    trash?: () => Promise<void>;
  }> =
    contentKind === 'mods'
      ? filteredMods.map((m) => {
          const primaryMeta = m.metadata?.mods?.[0];
          const rawName = primaryMeta?.displayName?.trim() || m.name || m.guessedName || m.fileName;
          const zhTitle = m.chineseTitle?.trim();
          const display = zhTitle || rawName;
          const englishName = zhTitle && !zhTitle.toLowerCase().includes(rawName.toLowerCase()) ? rawName : undefined;
          const ver = primaryMeta?.version?.trim() || m.version || m.guessedVersion || undefined;
          return {
            key: m.fileName,
            name: display,
            englishName,
            sub: m.chineseDescription ? `${m.chineseDescription} · ${m.fileName}` : m.fileName,
            version: ver,
            update: modUpdates[m.fileName],
            size: m.sizeBytes,
            enabled: m.enabled,
            toggle: async () => {
              const doToggle = async () => {
                await api.instances.toggleMod({ ...req, fileName: m.fileName, enabled: !m.enabled });
                await reloadMods();
              };
              if (m.enabled) {
                const dependents = findRequiredDependents(m);
                if (dependents.length > 0) {
                  setPendingDepWarning({
                    modName: display,
                    actionLabel: '停用',
                    dependents,
                    proceed: doToggle
                  });
                  return;
                }
              }
              await doToggle();
            },
            trash: async () => {
              const doTrash = async () => {
                await api.instances.trashMod({ ...req, fileName: m.fileName });
                await reloadMods();
                onNotify(`已将 ${display} 移入模组回收站`);
              };
              const dependents = findRequiredDependents(m);
              if (dependents.length > 0) {
                setPendingDepWarning({
                  modName: display,
                  actionLabel: '移除',
                  dependents,
                  proceed: doTrash
                });
                return;
              }
              await doTrash();
            }
          };
        })
      : contentKind === 'rp' || contentKind === 'sp'
        ? (contentKind === 'rp' ? resourcePacks : shaderPacks).map((p) => {
            const rawName = p.fileName.replace(/\.zip$/i, '');
            const zhTitle = p.chineseTitle?.trim();
            const display = zhTitle || rawName;
            const englishName = zhTitle && !zhTitle.toLowerCase().includes(rawName.toLowerCase()) ? rawName : undefined;
            const baseSub = (p.type === 'folder' || p.isDirectory) ? '文件夹' : p.fileName;
            const enabledRpCount = contentKind === 'rp' ? resourcePacks.filter((item) => item.enabled).length : 0;
            const canReorder = contentKind === 'rp' && p.enabled && enabledRpCount > 1 && Boolean(api.instances.reorderResourcePack);
            return {
              key: p.fileName,
              name: display,
              englishName,
              sub: p.chineseDescription ? `${p.chineseDescription} · ${baseSub}` : baseSub,
              size: p.sizeBytes,
              enabled: p.enabled,
              priority: contentKind === 'rp' ? p.priority : undefined,
              canMoveUp: canReorder && (p.priority ?? 0) > 0,
              canMoveDown: canReorder && (p.priority ?? enabledRpCount) < enabledRpCount - 1,
              movePriority: canReorder
                ? async (direction) => {
                    await api.instances.reorderResourcePack!({ ...req, fileName: p.fileName, direction });
                    setResourcePacks(await api.instances.listResourcePacks(req));
                  }
                : undefined,
              toggle: async () => {
                if (contentKind === 'rp') {
                  await api.instances.toggleResourcePack({ ...req, fileName: p.fileName, enabled: !p.enabled });
                  setResourcePacks(await api.instances.listResourcePacks(req));
                } else {
                  await api.instances.toggleShaderPack({ ...req, fileName: p.fileName, enabled: !p.enabled });
                  setShaderPacks(await api.instances.listShaderPacks(req));
                }
              }
            };
          })
        : [];

  const contentFolder = contentKind === 'mods' ? 'mods' : contentKind === 'rp' ? 'resourcepacks' : contentKind === 'sp' ? 'shaderpacks' : 'config';
  const contentNoun = contentKind === 'mods' ? '模组' : contentKind === 'rp' ? '材质包' : contentKind === 'sp' ? '光影' : '配置文件';

  return (
    <div className="cd-view" data-testid="view-instance-detail">
      <div className="cd-title-row">
        <div>
          <nav className="cd-crumbs" aria-label="位置">
            <button type="button" onClick={onBack}>实例</button>
            <span>/</span>
          </nav>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {coverDataUrl && (
              <img src={coverDataUrl} alt={shownTitle} className="cd-cover-avatar" />
            )}
            <h1 className="cd-title truncate">{shownTitle}</h1>
            <Badge tone={isoBadge.tone}>{isoBadge.label}</Badge>
            {(metadata?.tags ?? []).map((t) => (
              <Badge key={t}>{t}</Badge>
            ))}
          </div>
          <p className="cd-subline num">
            {loaderLabel(instance.loaderType)} · Minecraft {instance.minecraftVersion}
            {instance.requiredJavaMajor ? ` · Java ${instance.requiredJavaMajor}+` : ''} · 上次游玩 {formatLastPlayed(metadata?.lastPlayedAt)}
            {playtimeText ? ` · 累计 ${playtimeText}` : ''}
          </p>
        </div>
        <div className="cd-actions">
          <Button
            variant="ghost"
            disabled={busy}
            title={metadata?.favorite ? '取消星标置顶' : '设为星标置顶'}
            aria-label={metadata?.favorite ? '取消星标置顶' : '设为星标置顶'}
            onClick={() => void toggleFavorite()}
          >
            <Star size={15} weight={metadata?.favorite ? 'fill' : 'regular'} style={metadata?.favorite ? { color: 'var(--accent)' } : undefined} />
            <span>{metadata?.favorite ? '已星标' : '星标'}</span>
          </Button>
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
          { id: 'screenshots', label: '截图' },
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
              <div className="cd-strip-note">{playtimeText ? `已游玩 ${playtimeText}` : instance.hasMods ? '含 mods 文件夹' : '无模组'}</div>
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
                <span>实例备注（可选）</span>
                <input
                  className="cd-input"
                  placeholder="记录服务器地址、整合包用途或注意事项"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </label>
              <div className="cd-field">
                <span>实例封面与标签</span>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  {api.instances.setCover && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void pickCustomCover()}>
                      <ImageIcon size={14} /> {coverDataUrl ? '更换封面' : '自定义封面'}
                    </Button>
                  )}
                  {coverDataUrl && api.instances.clearCover && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void clearCustomCover()}>
                      恢复默认图标
                    </Button>
                  )}
                  <input
                    className="cd-input"
                    style={{ width: 150, height: 30 }}
                    placeholder="添加标签（如 联机）"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addTag();
                      }
                    }}
                  />
                  <Button size="sm" variant="ghost" disabled={!tagInput.trim()} onClick={addTag}>添加标签</Button>
                </div>
                {tags.length > 0 && (
                  <div className="cd-tags" style={{ marginTop: 4 }}>
                    {tags.map((t) => (
                      <span key={t} className="cd-tag-chip">
                        {t}
                        <button type="button" aria-label={`移除标签 ${t}`} onClick={() => removeTag(t)}>
                          <X size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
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
                  <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span>最大内存（MB）</span>
                    {memSuggestion && (
                      <button
                        type="button"
                        className="cd-text-action"
                        style={{ fontSize: 12 }}
                        onClick={() => setCustomMaxMem(String(memSuggestion.recommendedMaxMb))}
                      >
                        应用推荐 {memSuggestion.recommendedMaxMb} MB
                      </button>
                    )}
                  </span>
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
                <div className="cd-chip-row" style={{ marginBottom: 4 }}>
                  {JVM_OPTIMIZATION_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`cd-chip ${customJvmArgs.trim() === preset.args ? 'is-active' : ''}`}
                      title={preset.summary}
                      onClick={() => applyJvmPreset(preset.id)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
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
                <div className="cd-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                    <div className="cd-cell-title">导出整合包 / 开黑同步包</div>
                    <div className="cd-cell-sub">标准 .mrpack 体积小；开黑同步包会把模组、配置、光影与设置全部离线打包，朋友拖入即 1:1 复刻</div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flex: 'none', flexWrap: 'wrap' }}>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                      const outputPath = await api.dialogs.selectSaveMrpack(instance.versionId);
                      if (!outputPath) return;
                      await api.instances.exportMrpack({ ...req, outputPath });
                      onNotify(`已导出标准整合包 ${shortPath(outputPath, 1)}`);
                    })}>标准 .mrpack</Button>
                    <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                      const outputPath = await api.dialogs.selectSaveMrpack(`${instance.versionId}-friends`);
                      if (!outputPath) return;
                      const out = await api.instances.exportMrpack({
                        ...req,
                        outputPath,
                        bundleAllOverrides: true,
                        includeOptions: true
                      });
                      onNotify(`已导出开黑同步包 ${shortPath(out.outputPath, 1)}（含 ${out.overrideFiles ?? 0} 个文件）`);
                    })}>开黑同步包</Button>
                  </div>
                </div>
                {api.instances.syncAssets && allInstances.length > 1 && (
                  <div className="cd-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                      <div className="cd-cell-title">从其他实例同步</div>
                      <div className="cd-cell-sub">一键复制已有实例的按键视频设置、光影、材质包或模组，不用重复配置</div>
                    </div>
                    {!syncOpen ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          const firstOther = allInstances.find((i) => i.versionId !== instance.versionId);
                          setSyncSourceId(firstOther?.versionId ?? '');
                          setSyncOpen(true);
                        }}
                      >
                        导入设置/资源
                      </Button>
                    ) : (
                      <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 }}>
                        <select
                          className="cd-select"
                          style={{ height: 34 }}
                          aria-label="选择来源实例"
                          value={syncSourceId}
                          onChange={(e) => setSyncSourceId(e.target.value)}
                        >
                          {allInstances
                            .filter((i) => i.versionId !== instance.versionId)
                            .map((i) => (
                              <option key={i.versionId} value={i.versionId}>
                                来源：{allMetadata[i.versionId]?.displayName?.trim() || i.versionName || i.versionId}（{i.minecraftVersion}）
                              </option>
                            ))}
                        </select>
                        <div className="cd-chip-row">
                          {(
                            [
                              ['options', '游戏设置 (options.txt)'],
                              ['shaderpacks', '光影'],
                              ['resourcepacks', '材质包'],
                              ['mods', '模组']
                            ] as const
                          ).map(([cat, label]) => {
                            const active = syncCats.includes(cat);
                            return (
                              <button
                                key={cat}
                                type="button"
                                className={`cd-chip ${active ? 'is-active' : ''}`}
                                aria-pressed={active}
                                onClick={() => setSyncCats((prev) => (active ? prev.filter((c) => c !== cat) : [...prev, cat]))}
                              >
                                {label}
                              </button>
                            );
                          })}
                        </div>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={busy || !syncSourceId || syncCats.length === 0}
                            onClick={() => void run(async () => {
                              const res = await api.instances.syncAssets!({
                                minecraftRoot: settings.minecraftRoot,
                                sourceVersionId: syncSourceId,
                                targetVersionId: instance.versionId,
                                categories: syncCats,
                                overwriteExisting: true
                              });
                              setSyncOpen(false);
                              await onRefresh();
                              onNotify(`同步完成：共复制 ${res.copiedFiles} 项`);
                            })}
                          >
                            开始同步
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setSyncOpen(false)}>取消</Button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {api.instances.saveOptionsTemplate && (
                  <div className="cd-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                      <div className="cd-cell-title">全局默认按键/视频模板</div>
                      <div className="cd-cell-sub">
                        {templateExists ? '已保存全局 options.txt 模板，可一键套用到当前实例或新建实例自动应用' : '将本实例的 options.txt 存为全局模板，以后新建实例无需重调键位与灵敏度'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                        await api.instances.saveOptionsTemplate!(req);
                        setTemplateExists(true);
                        onNotify('已将当前实例的 options.txt 存为全局默认模板');
                      })}>存为默认</Button>
                      {templateExists && (
                        <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                          const res = await api.instances.applyOptionsTemplate!({ ...req, overwrite: true });
                          onNotify(res.applied ? '已将全局默认设置套用到当前实例' : (res.reason || '套用失败'));
                        })}>套用模板</Button>
                      )}
                    </div>
                  </div>
                )}
                <div className="cd-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                    <div className="cd-cell-title" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span>版本隔离与游戏目录</span>
                      <Badge tone={isoBadge.tone}>{isoBadge.label}</Badge>
                    </div>
                    <div className="cd-cell-sub code truncate" title={locationInfo?.gameDir ?? instance.versionPath}>
                      {shortPath(locationInfo?.gameDir ?? instance.versionPath, 3)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flex: 'none', flexWrap: 'wrap' }}>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                      await api.games.setGameDirectory({ ...req, gameDir: instance.versionPath });
                      await reloadLocation();
                      await onRefresh();
                      onNotify('已设为独立版本目录（版本隔离）');
                    })}>独立目录</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                      await api.games.setGameDirectory({ ...req, gameDir: settings.minecraftRoot });
                      await reloadLocation();
                      await onRefresh();
                      onNotify('已切换为共享 .minecraft 根目录');
                    })}>共享目录</Button>
                    <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                      const picked = await api.dialogs.selectDirectory();
                      if (!picked) return;
                      await api.games.setGameDirectory({ ...req, gameDir: picked });
                      await reloadLocation();
                      await onRefresh();
                      onNotify(`已绑定游戏目录 ${shortPath(picked, 2)}`);
                    })}>选择目录</Button>
                  </div>
                </div>
                {api.instances.exportBat && api.dialogs.selectSaveBat && (
                  <div className="cd-row">
                    <div style={{ minWidth: 0 }}>
                      <div className="cd-cell-title">导出独立启动脚本 (.bat)</div>
                      <div className="cd-cell-sub">生成可脱离启动器运行的 Windows 批处理脚本（仅离线占位身份，不含账号凭据）</div>
                    </div>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                      const outputPath = await api.dialogs.selectSaveBat!(`launch-${instance.versionId}`);
                      if (!outputPath) return;
                      const out = await api.instances.exportBat!({ ...req, outputPath });
                      onNotify(
                        out.missingCount > 0
                          ? `已导出启动脚本 ${shortPath(out.outputPath, 1)}（注意：当前有 ${out.missingCount} 个缺失文件）`
                          : `已导出独立启动脚本 ${shortPath(out.outputPath, 1)}`
                      );
                    })}>导出 .bat</Button>
                  </div>
                )}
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
          {gameOptions && api.instances.saveGameOptions && (
            <section className="cd-panel" aria-labelledby="visual-options-title" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="cd-panel-head" style={{ margin: 0 }}>
                <div>
                  <h2 className="cd-section-title" id="visual-options-title">常用游戏选项（options.txt）</h2>
                  <p className="cd-subline" style={{ margin: '2px 0 0' }}>
                    无需启动游戏即可可视化调整语言、视距、帧率上限与全屏设置，保存后直接写入 options.txt。
                  </p>
                </div>
                <Button size="sm" variant="primary" disabled={savingOptions || busy} onClick={() => void saveVisualGameOptions()}>
                  {savingOptions ? '保存中…' : '保存选项'}
                </Button>
              </div>
              <div className="cd-grid-2" style={{ gap: 12 }}>
                <label className="cd-field">
                  <span>游戏语言</span>
                  <select
                    className="cd-select"
                    value={gameOptions.lang}
                    onChange={(e) => setGameOptions((prev) => prev ? { ...prev, lang: e.target.value } : prev)}
                  >
                    <option value="zh_cn">简体中文 (zh_cn)</option>
                    <option value="zh_tw">繁體中文 (zh_tw)</option>
                    <option value="en_us">English (en_us)</option>
                    {!['zh_cn', 'zh_tw', 'en_us'].includes(gameOptions.lang) && (
                      <option value={gameOptions.lang}>{gameOptions.lang}</option>
                    )}
                  </select>
                </label>
                <div className="cd-grid-2" style={{ gap: 10 }}>
                  <label className="cd-field">
                    <span>渲染视距（区块）</span>
                    <input
                      className="cd-input num"
                      type="number"
                      min={2}
                      max={32}
                      value={gameOptions.renderDistance}
                      onChange={(e) => setGameOptions((prev) => prev ? { ...prev, renderDistance: Number(e.target.value) || 12 } : prev)}
                    />
                  </label>
                  <label className="cd-field">
                    <span>最大帧率（260=无限）</span>
                    <select
                      className="cd-select num"
                      value={gameOptions.maxFps}
                      onChange={(e) => setGameOptions((prev) => prev ? { ...prev, maxFps: Number(e.target.value) } : prev)}
                    >
                      {[60, 90, 120, 144, 165, 240, 260].map((fps) => (
                        <option key={fps} value={fps}>{fps >= 260 ? '无限制 (260)' : `${fps} FPS`}</option>
                      ))}
                      {![60, 90, 120, 144, 165, 240, 260].includes(gameOptions.maxFps) && (
                        <option value={gameOptions.maxFps}>{gameOptions.maxFps} FPS</option>
                      )}
                    </select>
                  </label>
                </div>
                <label className="cd-field">
                  <span>视场角 FOV（{gameOptions.fovDegrees}°）</span>
                  <input
                    type="range"
                    min={50}
                    max={110}
                    value={gameOptions.fovDegrees}
                    onChange={(e) => setGameOptions((prev) => prev ? { ...prev, fovDegrees: Number(e.target.value) } : prev)}
                  />
                </label>
                <div style={{ display: 'flex', gap: 18, alignItems: 'center', flexWrap: 'wrap' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                    <ToggleSwitch
                      label="全屏模式"
                      checked={gameOptions.fullscreen}
                      onChange={(fullscreen) => setGameOptions((prev) => prev ? { ...prev, fullscreen } : prev)}
                    />
                    <span>启动时全屏</span>
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                    <ToggleSwitch
                      label="关闭新手引导"
                      checked={gameOptions.skipTutorial}
                      onChange={(skipTutorial) => setGameOptions((prev) => prev ? { ...prev, skipTutorial } : prev)}
                    />
                    <span>跳过新手教程提示</span>
                  </label>
                </div>
              </div>
            </section>
          )}
          {javaShown && (
            <p className="faint" style={{ margin: 0, fontSize: 12 }}>
              当前生效的 Java：<span className="code">{javaShown}</span>
            </p>
          )}
        </>
      )}

      {tab === 'content' && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 16, borderRadius: 10 }}>
          <div className="cd-panel-head" style={{ margin: 0, flexWrap: 'wrap', gap: 10 }}>
            <Segment
              label="内容类型"
              value={contentKind}
              onChange={setContentKind}
              items={[
                { id: 'mods', label: `模组 ${mods.length}` },
                { id: 'rp', label: `材质包 ${resourcePacks.length}` },
                { id: 'sp', label: `光影 ${shaderPacks.length}` },
                { id: 'config', label: `配置 ${configs.length}` }
              ]}
            />
            <div className="cd-actions">
              {contentKind === 'mods' && (
                <>
                  <span className="muted num">已启用 {enabledMods} / {mods.length}</span>
                  {updatableCount > 0 && (
                    <Button
                      size="sm"
                      variant="accent"
                      disabled={busy || updatingMods}
                      onClick={() => void applyModUpdates(Object.values(modUpdates))}
                    >
                      {updatingMods ? '更新中…' : `全部更新 (${updatableCount})`}
                    </Button>
                  )}
                  {api.instances.checkModUpdates && mods.length > 0 && (
                    <Button size="sm" disabled={busy || checkingUpdates || updatingMods} onClick={() => void checkUpdates()}>
                      {checkingUpdates ? '检查中…' : '检查更新'}
                    </Button>
                  )}
                  {!bisect && enabledMods >= 2 && (
                    <Button size="sm" variant="ghost" disabled={busy || updatingMods} onClick={() => void startBisect()}>
                      冲突排查
                    </Button>
                  )}
                  {mods.length > 0 && (
                    <>
                      {api.instances.listModPresets && (
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setPresetBarOpen((v) => !v)}>
                          {presetBarOpen ? '收起预设' : `模组预设${modPresets.length ? ` (${modPresets.length})` : ''}`}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void copyModManifest()}>
                        复制清单
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          setDiffOpen((v) => !v);
                          if (!diffInstanceId) {
                            const firstOther = allInstances.find((i) => i.versionId !== instance.versionId);
                            if (firstOther) setDiffInstanceId(firstOther.versionId);
                          }
                        }}
                      >
                        {diffOpen ? '收起对比' : '对比差异'}
                      </Button>
                    </>
                  )}
                </>
              )}
              <Button size="sm" onClick={() => void openDir(() => api.launcher.openInstanceContentDir({ ...req, kind: contentFolder }), '无法打开目录')}>
                打开文件夹
              </Button>
            </div>
          </div>

          {contentKind === 'mods' && bisect && (
            <section className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="mod-bisect-panel">
              <div className="cd-panel-head" style={{ margin: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <h2 className="cd-section-title">模组冲突二分排查</h2>
                  <Badge tone="accent">
                    {bisect.status === 'found' ? '已锁定目标' : `第 ${bisect.step} / ${bisect.maxSteps} 轮`}
                  </Badge>
                </div>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void exitBisect(false)}>
                  结束并恢复全部模组
                </Button>
              </div>
              {bisect.status === 'found' ? (
                <>
                  <p style={{ margin: 0, fontSize: 13 }}>
                    已锁定引发崩溃的嫌疑模组：<strong className="code">{bisect.culprit}</strong>
                  </p>
                  <div className="cd-actions">
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => void exitBisect(true)}>
                      停用该模组并恢复其余全部模组
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void exitBisect(false)}>
                      仅恢复全部模组
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <p className="muted" style={{ margin: 0, fontSize: 13 }}>
                    当前嫌疑池剩 <strong className="num">{bisect.suspects.length}</strong> 个模组：已自动启用前 <strong className="num">{bisect.activeHalf.length}</strong> 个并临时停用其余模组。请启动游戏测试是否依然崩溃，然后点下方结果：
                  </p>
                  <div className="cd-actions" style={{ flexWrap: 'wrap' }}>
                    {onLaunch && (
                      <Button size="sm" variant="accent" disabled={busy} onClick={onLaunch}>启动游戏测试</Button>
                    )}
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => void advanceBisect(false)}>
                      能正常进入（排查另一半）
                    </Button>
                    <Button size="sm" variant="danger" disabled={busy} onClick={() => void advanceBisect(true)}>
                      还是崩溃（缩小本批范围）
                    </Button>
                  </div>
                </>
              )}
            </section>
          )}

          {contentKind === 'mods' && pendingDepWarning && (
            <div className="cd-notice cd-notice--warning" role="alert" style={{ flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: '1 1 280px' }}>
                <Warning size={16} style={{ flex: 'none' }} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    前置依赖提醒：{pendingDepWarning.modName} 被 {pendingDepWarning.dependents.length} 个已启用模组依赖
                  </div>
                  <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                    依赖它的模组：{pendingDepWarning.dependents.join('、')}。直接{pendingDepWarning.actionLabel}可能导致启动报错。
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => void run(async () => {
                    const action = pendingDepWarning;
                    setPendingDepWarning(null);
                    await action.proceed();
                  })}
                >
                  仍要{pendingDepWarning.actionLabel}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setPendingDepWarning(null)}>取消</Button>
              </div>
            </div>
          )}

          {contentKind === 'mods' && duplicateMods.length > 0 && (
            <div className="cd-notice cd-notice--warning" role="alert">
              <Warning size={16} style={{ flex: 'none' }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>检测到 {duplicateMods.length} 组重复模组，启动游戏时可能会崩溃</div>
                <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                  {duplicateMods.map((d) => `${d.normalizedName}（${d.files.join(' / ')}）`).join('；')}
                </div>
              </div>
            </div>
          )}

          {contentKind === 'mods' && diffOpen && (
            <section className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="cd-panel-head" style={{ margin: 0, flexWrap: 'wrap', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <h2 className="cd-section-title">开黑模组差异对比</h2>
                  <Segment
                    label="对比来源"
                    value={diffMode}
                    onChange={(m) => { setDiffMode(m); setDiffReport(null); }}
                    items={[
                      { id: 'paste', label: '粘贴朋友清单' },
                      ...(allInstances.length > 1 ? [{ id: 'instance' as const, label: '对比本机实例' }] : [])
                    ]}
                  />
                </div>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => void runModDiff()}>开始对比</Button>
              </div>
              {diffMode === 'paste' ? (
                <textarea
                  className="cd-config-editor"
                  style={{ minHeight: 96, maxHeight: 160 }}
                  aria-label="粘贴朋友的模组清单"
                  placeholder="把朋友通过「复制清单」发来的文本（或每行一个 .jar 文件名）粘贴到这里，然后点「开始对比」"
                  value={diffText}
                  onChange={(e) => setDiffText(e.target.value)}
                />
              ) : (
                <select
                  className="cd-select"
                  value={diffInstanceId}
                  onChange={(e) => setDiffInstanceId(e.target.value)}
                >
                  {allInstances
                    .filter((i) => i.versionId !== instance.versionId)
                    .map((i) => (
                      <option key={i.versionId} value={i.versionId}>
                        对比实例：{allMetadata[i.versionId]?.displayName?.trim() || i.versionName || i.versionId}（{i.minecraftVersion}）
                      </option>
                    ))}
                </select>
              )}
              {diffReport && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="cd-chip-row">
                    <Badge tone="accent">完全一致 {diffReport.matchedCount}</Badge>
                    <Badge tone={diffReport.missingInLocal.length ? 'negative' : 'neutral'}>你缺少 {diffReport.missingInLocal.length}</Badge>
                    <Badge tone={diffReport.extraInLocal.length ? 'warning' : 'neutral'}>你多了 {diffReport.extraInLocal.length}</Badge>
                    <Badge tone={diffReport.versionMismatches.length ? 'warning' : 'neutral'}>版本不同 {diffReport.versionMismatches.length}</Badge>
                  </div>
                  {diffReport.missingInLocal.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 12, color: 'var(--negative)' }}>
                          你缺少的模组（{diffReport.missingInLocal.length}）：
                        </strong>
                        <Button
                          size="sm"
                          variant="accent"
                          disabled={busy || installingMissingKey !== null}
                          onClick={() => void installMissingDiffMods(diffReport.missingInLocal)}
                        >
                          {installingMissingKey === '__all__' ? '匹配补装中…' : '一键补装全部缺失模组'}
                        </Button>
                      </div>
                      <div className="cd-chip-row">
                        {diffReport.missingInLocal.map((m) => (
                          <span key={m.key} className="cd-tag-chip" style={{ gap: 6, paddingRight: 6 }}>
                            <span className="code">{m.name || m.fileName}</span>
                            <button
                              type="button"
                              style={{ color: 'var(--accent)', fontWeight: 500 }}
                              disabled={busy || installingMissingKey !== null}
                              onClick={() => void installMissingDiffMods([m])}
                            >
                              {installingMissingKey === m.key ? '匹配中…' : '补装'}
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {diffReport.versionMismatches.length > 0 && (
                    <div style={{ fontSize: 12 }}>
                      <strong>版本不一致：</strong>
                      <span className="code">
                        {diffReport.versionMismatches.map((m) => `${m.name}（本地 ${m.localVersion} / 对方 ${m.remoteVersion}）`).join('；')}
                      </span>
                    </div>
                  )}
                  {diffReport.extraInLocal.length > 0 && (
                    <div style={{ fontSize: 12 }} className="muted">
                      <strong>你多出的模组：</strong>
                      <span className="code">{diffReport.extraInLocal.map((m) => m.name || m.fileName).join('、')}</span>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {contentKind === 'mods' && presetBarOpen && api.instances.saveModPreset && (
            <section className="cd-panel cd-panel--well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  className="cd-input"
                  style={{ width: 220, height: 30 }}
                  placeholder="输入方案名（如：日常光影、极速生电）"
                  value={presetNameInput}
                  onChange={(e) => setPresetNameInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void saveCurrentModPreset();
                    }
                  }}
                />
                <Button size="sm" variant="primary" disabled={busy || !presetNameInput.trim()} onClick={() => void saveCurrentModPreset()}>
                  保存当前开关组合
                </Button>
                <span className="muted" style={{ fontSize: 12 }}>仅记录启停状态，不重复占用磁盘空间</span>
              </div>
              {modPresets.length > 0 && (
                <div className="cd-chip-row">
                  {modPresets.map((p) => (
                    <span key={p.id} className="cd-tag-chip" style={{ gap: 6, paddingRight: 6 }}>
                      <button
                        type="button"
                        style={{ color: 'var(--ink)', fontWeight: 500 }}
                        disabled={busy}
                        onClick={() => void applyModPreset(p)}
                        title={`点击切换为「${p.name}」（启用 ${p.enabledFiles.length} 个模组）`}
                      >
                        {p.name}（{p.enabledFiles.length}）
                      </button>
                      {api.instances.deleteModPreset && (
                        <button
                          type="button"
                          aria-label={`删除预设 ${p.name}`}
                          disabled={busy}
                          onClick={() => void run(async () => {
                            const next = await api.instances.deleteModPreset!({ ...req, presetId: p.id });
                            setModPresets(next);
                            onNotify(`已删除预设「${p.name}」`);
                          })}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}
            </section>
          )}

          {contentKind === 'mods' && selectedModFiles.size > 0 && (
            <div className="cd-panel cd-panel--well" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 12px', flexWrap: 'wrap' }}>
              <span className="num" style={{ fontSize: 13, fontWeight: 500 }}>已选中 {selectedModFiles.size} 个模组</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <Button size="sm" disabled={busy} onClick={() => void batchToggleSelectedMods(true)}>批量启用</Button>
                <Button size="sm" disabled={busy} onClick={() => void batchToggleSelectedMods(false)}>批量停用</Button>
                <Button size="sm" variant="danger" disabled={busy} onClick={() => void batchTrashSelectedMods()}>批量移入回收站</Button>
                <Button size="sm" variant="ghost" onClick={() => setSelectedModFiles(new Set())}>取消选择</Button>
              </div>
            </div>
          )}

          {contentKind === 'mods' && mods.length > 0 && (
            <div className="cd-filter-row">
              <label className="cd-search" style={{ width: 260 }}>
                <MagnifyingGlass size={14} />
                <input
                  className="cd-input"
                  aria-label="筛选已安装模组"
                  placeholder="搜索模组名称或文件名"
                  value={modQuery}
                  onChange={(e) => setModQuery(e.target.value)}
                />
              </label>
              <div className="cd-chip-row" role="group" aria-label="按状态筛选模组">
                {(
                  [
                    ['all', `全部 ${mods.length}`],
                    ['enabled', `已启用 ${enabledMods}`],
                    ['disabled', `已停用 ${mods.length - enabledMods}`],
                    ...(updatableCount > 0 ? [['updatable', `可更新 ${updatableCount}`] as const] : [])
                  ] as ReadonlyArray<readonly [ModFilter, string]>
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`cd-chip ${modFilter === id ? 'is-active' : ''}`}
                    aria-pressed={modFilter === id}
                    onClick={() => setModFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {contentKind === 'config' ? (
            configs.length === 0 ? (
              <p className="cd-empty" style={{ margin: 0 }}>
                当前实例尚未生成配置文件。启动一次游戏后，config 目录下的 .toml / .json / .cfg 文件会出现在这里。
              </p>
            ) : (
              <div className="cd-config-layout">
                <div className="cd-panel" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <label className="cd-search" style={{ width: '100%' }}>
                    <MagnifyingGlass size={14} />
                    <input
                      className="cd-input"
                      aria-label="搜索配置文件"
                      placeholder="筛选配置文件路径"
                      value={configQuery}
                      onChange={(e) => setConfigQuery(e.target.value)}
                    />
                  </label>
                  <div className="cd-config-list">
                    {filteredConfigs.map((cfg) => (
                      <button
                        key={cfg.relativePath}
                        type="button"
                        className={`cd-config-item ${selectedConfigPath === cfg.relativePath ? 'is-active' : ''}`}
                        onClick={() => void openConfigPreview(cfg.relativePath)}
                      >
                        <span className="truncate code" title={cfg.relativePath}>{cfg.relativePath}</span>
                        <span className="faint num" style={{ fontSize: 11 }}>{formatBytes(cfg.sizeBytes)}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="cd-panel" style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
                  {configPreview ? (
                    <>
                      <div className="cd-panel-head" style={{ margin: 0, flexWrap: 'wrap', gap: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span className="cd-cell-title code truncate" title={configPreview.relativePath}>{configPreview.relativePath}</span>
                          {configPreview.hasSensitiveFields && <Badge tone="warning">{editingConfig ? '含敏感字段，请小心修改' : '敏感字段已脱敏'}</Badge>}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flex: 'none' }}>
                          {editingConfig ? (
                            <>
                              <Button size="sm" variant="primary" disabled={savingConfig || busy} onClick={() => void saveEditedConfig()}>
                                {savingConfig ? '保存中…' : '保存（自动备份）'}
                              </Button>
                              <Button size="sm" variant="ghost" disabled={savingConfig} onClick={() => { setEditingConfig(false); setConfigDraft(''); }}>
                                取消
                              </Button>
                            </>
                          ) : (
                            <>
                              {api.instances.readConfigForEdit && api.instances.saveConfig && (
                                <Button size="sm" variant="accent" disabled={loadingConfig || busy} onClick={() => void beginEditConfig()}>
                                  编辑配置
                                </Button>
                              )}
                              {api.instances.backupConfig && (
                                <Button
                                  size="sm"
                                  disabled={busy}
                                  onClick={() => void run(async () => {
                                    const res = await api.instances.backupConfig!({ ...req, relativePath: configPreview.relativePath });
                                    onNotify(`已备份配置到 ${shortPath(res.backupPath, 2)}`);
                                  })}
                                >
                                  备份此配置
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                      {editingConfig ? (
                        <textarea
                          className="cd-config-editor"
                          aria-label={`编辑配置文件 ${configPreview.relativePath}`}
                          value={configDraft}
                          onChange={(e) => setConfigDraft(e.target.value)}
                          spellCheck={false}
                        />
                      ) : (
                        <pre className="cd-log" style={{ maxHeight: 420 }}>{configPreview.content}</pre>
                      )}
                    </>
                  ) : (
                    <p className="cd-empty" style={{ margin: 0 }}>
                      {loadingConfig ? '正在读取配置文件…' : '从左侧选择一个配置文件进行安全预览与备份。'}
                    </p>
                  )}
                </div>
              </div>
            )
          ) : contentRows.length === 0 ? (
            <div className="cd-empty" style={{ margin: 0 }}>
              {contentKind === 'mods' && mods.length > 0
                ? '没有符合当前筛选条件的模组。'
                : `这个实例还没有${contentNoun}。可直接把 ${contentKind === 'mods' ? '.jar' : '.zip'} 文件拖入此处，或在下载页搜索安装。`}
            </div>
          ) : (
            <>
              <table className="cd-table">
                <colgroup>
                  <col style={{ width: '44%' }} />
                  <col style={{ width: '18%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '10%' }} />
                  <col style={{ width: '16%' }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {contentKind === 'mods' && filteredMods.length > 0 && (
                          <input
                            type="checkbox"
                            aria-label="全选当前筛选模组"
                            checked={filteredMods.length > 0 && filteredMods.every((m) => selectedModFiles.has(m.fileName))}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedModFiles(new Set(filteredMods.map((m) => m.fileName)));
                              } else {
                                setSelectedModFiles(new Set());
                              }
                            }}
                          />
                        )}
                        <span>名称</span>
                      </div>
                    </th>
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
                          {contentKind === 'mods' && (
                            <input
                              type="checkbox"
                              aria-label={`选择 ${row.name}`}
                              checked={selectedModFiles.has(row.key)}
                              onChange={(e) => {
                                setSelectedModFiles((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(row.key);
                                  else next.delete(row.key);
                                  return next;
                                });
                              }}
                            />
                          )}
                          <span className="cd-cell-title truncate" style={row.enabled ? undefined : { color: 'var(--muted)' }}>
                            {row.name}
                            {row.englishName && (
                              <span className="muted" style={{ fontWeight: 400, fontSize: 12, marginLeft: 6 }}>{row.englishName}</span>
                            )}
                          </span>
                          {row.priority !== undefined && (
                            <Badge tone={row.priority === 0 ? 'accent' : 'neutral'}>#{row.priority + 1}</Badge>
                          )}
                          {row.update && <Badge tone="accent">可更新 {row.update.latestVersion}</Badge>}
                        </div>
                        <div className="cd-cell-sub truncate" title={row.sub}>{row.sub}</div>
                      </td>
                      <td className="num muted">{row.version ?? '—'}</td>
                      <td className="num muted">{formatBytes(row.size)}</td>
                      <td className="num">
                        <ToggleSwitch
                          label={`${row.enabled ? '停用' : '启用'} ${row.name}`}
                          checked={row.enabled}
                          disabled={busy || updatingMods}
                          onChange={() => void run(row.toggle)}
                        />
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          {row.movePriority && (
                            <>
                              <button
                                type="button"
                                className="cd-star-btn"
                                title="提高加载优先级（上移）"
                                aria-label={`提高 ${row.name} 加载优先级`}
                                disabled={busy || !row.canMoveUp}
                                onClick={() => void run(() => row.movePriority!('up'))}
                              >
                                <ArrowUp size={13} />
                              </button>
                              <button
                                type="button"
                                className="cd-star-btn"
                                title="降低加载优先级（下移）"
                                aria-label={`降低 ${row.name} 加载优先级`}
                                disabled={busy || !row.canMoveDown}
                                onClick={() => void run(() => row.movePriority!('down'))}
                              >
                                <ArrowDown size={13} />
                              </button>
                            </>
                          )}
                          {row.update && (
                            <button
                              type="button"
                              className="cd-text-action"
                              disabled={busy || updatingMods}
                              onClick={() => void applyModUpdates([row.update!])}
                            >
                              更新
                            </button>
                          )}
                          {row.trash && (
                            <button
                              type="button"
                              className="cd-text-action"
                              style={{ color: 'var(--muted)' }}
                              disabled={busy || updatingMods}
                              onClick={() => void run(row.trash!)}
                            >
                              移除
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="cd-drop-hint">
                <UploadSimple size={13} />
                <span>支持直接拖入本地 {contentKind === 'mods' ? '.jar 模组' : '.zip 压缩包'} 到此处自动安装</span>
              </div>
            </>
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
        <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="cd-panel-head" style={{ margin: 0, flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
              <span className="muted num">共 {saves.length} 个世界存档</span>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <ToggleSwitch
                  label="启动前自动备份最新存档"
                  checked={metadata?.autoBackupSaveOnLaunch === true}
                  disabled={busy}
                  onChange={(next) => void run(async () => {
                    await api.instances.updateMetadata({
                      versionId: instance.versionId,
                      patch: { autoBackupSaveOnLaunch: next }
                    });
                    await onRefresh();
                    onNotify(next ? '已开启启动前自动滚动备份（保留最近 5 份）' : '已关闭启动前自动备份');
                  })}
                />
                <span className="muted">启动前自动备份最新存档（留 5 份）</span>
              </label>
            </div>
            <div className="cd-actions">
              {api.instances.importWorldZip && (
                <Button size="sm" variant="accent" disabled={busy} onClick={() => void run(async () => {
                  const zipPath = await api.dialogs.selectFile([{ name: '世界地图压缩包 (.zip)', extensions: ['zip'] }]);
                  if (!zipPath) return;
                  const imported = await api.instances.importWorldZip!({ ...req, zipPath });
                  await reloadSaves();
                  onNotify(`已导入地图存档「${imported.saveName}」`);
                })}>
                  导入地图 (.zip)
                </Button>
              )}
              {api.instances.restoreSave && (
                <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                  const backupPath = await api.dialogs.selectFile([{ name: '存档备份 (.zip)', extensions: ['zip'] }]);
                  if (!backupPath) return;
                  const restored = await api.instances.restoreSave!({ ...req, backupPath, overwrite: false });
                  await reloadSaves();
                  onNotify(`已从备份还原存档 ${restored.saveName}`);
                })}>
                  从备份还原
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => void openDir(() => api.launcher.openInstanceContentDir({ ...req, kind: 'saves' }), '无法打开存档文件夹')}>
                打开存档文件夹
              </Button>
            </div>
          </div>
          {saves.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>这个实例还没有存档。进入游戏创建世界后会出现在这里，也可从上方还原备份。</p>
          ) : (
            <table className="cd-table">
              <colgroup>
                <col style={{ width: '42%' }} />
                <col style={{ width: '20%' }} />
                <col style={{ width: '12%' }} />
                <col style={{ width: '26%' }} />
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
                {saves.map((s) => {
                  const mode = formatGameMode(s.gameType, s.hardcore);
                  const canQuickPlay = supportsQuickPlayWorld(instance.minecraftVersion);
                  return (
                  <tr key={s.saveName}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                        {s.iconDataUrl && (
                          <img src={s.iconDataUrl} alt="" className="cd-cover-avatar cd-cover-avatar--sm" />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span className="cd-cell-title truncate">{s.levelName || s.saveName}</span>
                            {mode && <Badge tone={s.hardcore ? 'negative' : 'neutral'}>{mode}</Badge>}
                            {s.versionName && <Badge>{s.versionName}</Badge>}
                          </div>
                          <div className="cd-cell-sub truncate" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span>saves/{s.folderName || s.saveName}</span>
                            {s.seed && (
                              <button
                                type="button"
                                className="cd-text-action code"
                                style={{ fontSize: 11, color: 'var(--muted)' }}
                                title="点击复制世界种子"
                                onClick={() => {
                                  void navigator.clipboard.writeText(s.seed!)
                                    .then(() => onNotify(`已复制世界种子：${s.seed}`))
                                    .catch(() => onNotify('复制种子失败'));
                                }}
                              >
                                种子: {s.seed}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                      {copySaveTarget === s.saveName && (
                        <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                          <input
                            className="cd-input"
                            style={{ height: 30 }}
                            placeholder={`${s.saveName}-copy`}
                            value={copySaveName}
                            onChange={(e) => setCopySaveName(e.target.value)}
                            disabled={busy}
                          />
                          <Button size="sm" variant="primary" disabled={busy} onClick={() => void run(async () => {
                            const newSaveName = copySaveName.trim() || `${s.saveName}-copy`;
                            await api.instances.copySave?.({ ...req, saveName: s.saveName, newSaveName });
                            setCopySaveTarget(null);
                            setCopySaveName('');
                            await reloadSaves();
                            onNotify(`已克隆存档为 ${newSaveName}`);
                          })}>确认</Button>
                          <Button size="sm" variant="ghost" onClick={() => setCopySaveTarget(null)}>取消</Button>
                        </div>
                      )}
                      {editingSave === s.saveName && (
                        <div className="cd-panel cd-panel--well" style={{ marginTop: 10, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ fontSize: 12, fontWeight: 600 }}>快捷世界规则编辑（自动备份 level.dat_craftdeck_bak）</span>
                            <button type="button" className="cd-text-action" style={{ fontSize: 12, color: 'var(--muted)' }} onClick={() => setEditingSave(null)}>收起</button>
                          </div>
                          <div className="cd-grid-2" style={{ gap: 8 }}>
                            <label className="cd-field">
                              <span style={{ fontSize: 12 }}>世界名称</span>
                              <input
                                className="cd-input"
                                style={{ height: 32 }}
                                value={saveRuleDraft.levelName}
                                onChange={(e) => setSaveRuleDraft((prev) => ({ ...prev, levelName: e.target.value }))}
                                disabled={busy}
                              />
                            </label>
                            <label className="cd-field">
                              <span style={{ fontSize: 12 }}>默认游戏模式</span>
                              <select
                                className="cd-select"
                                style={{ height: 32 }}
                                value={saveRuleDraft.gameType}
                                onChange={(e) => setSaveRuleDraft((prev) => ({ ...prev, gameType: Number(e.target.value) as 0 | 1 | 2 | 3 }))}
                                disabled={busy}
                              >
                                <option value={0}>生存模式</option>
                                <option value={1}>创造模式</option>
                                <option value={2}>冒险模式</option>
                                <option value={3}>旁观模式</option>
                              </select>
                            </label>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 12 }}>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <ToggleSwitch
                                label="允许作弊"
                                checked={saveRuleDraft.allowCommands}
                                disabled={busy}
                                onChange={(next) => setSaveRuleDraft((prev) => ({ ...prev, allowCommands: next }))}
                              />
                              <span>允许作弊命令</span>
                            </label>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <ToggleSwitch
                                label="极限模式"
                                checked={saveRuleDraft.hardcore}
                                disabled={busy}
                                onChange={(next) => setSaveRuleDraft((prev) => ({ ...prev, hardcore: next }))}
                              />
                              <span>极限模式（关闭可救档）</span>
                            </label>
                            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <input
                                type="checkbox"
                                checked={saveRuleDraft.clearWeather}
                                disabled={busy}
                                onChange={(e) => setSaveRuleDraft((prev) => ({ ...prev, clearWeather: e.target.checked }))}
                              />
                              <span>清除雨雷天气</span>
                            </label>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditingSave(null)}>取消</Button>
                            <Button size="sm" variant="primary" disabled={busy} onClick={() => void commitSaveRules(s.saveName)}>保存修改</Button>
                          </div>
                        </div>
                      )}
                      {datapacksSave === s.saveName && (
                        <div className="cd-panel cd-panel--well" style={{ marginTop: 10, padding: '10px 12px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                            <span style={{ fontSize: 12, fontWeight: 600 }}>数据包（{datapacks.length}）</span>
                            <button type="button" className="cd-text-action" style={{ fontSize: 12, color: 'var(--muted)' }} onClick={() => setDatapacksSave(null)}>收起</button>
                          </div>
                          {datapacks.length === 0 ? (
                            <div className="muted" style={{ fontSize: 12 }}>此存档还没有数据包，可在「下载 → 模组与资源 → 数据包」直接安装到这里。</div>
                          ) : (
                            <div className="cd-rows">
                              {datapacks.map((dp) => (
                                <div key={dp.fileName} className="cd-row" style={{ padding: '6px 0' }}>
                                  <span className="truncate code" style={{ fontSize: 12, color: dp.enabled ? 'var(--text)' : 'var(--muted)' }}>{dp.fileName}</span>
                                  <div style={{ display: 'inline-flex', gap: 10, alignItems: 'center', flex: 'none' }}>
                                    {dp.type === 'zip' && api.instances.toggleDatapack && (
                                      <ToggleSwitch
                                        label={`${dp.enabled ? '停用' : '启用'} ${dp.fileName}`}
                                        checked={dp.enabled}
                                        disabled={busy}
                                        onChange={() => void run(async () => {
                                          await api.instances.toggleDatapack!({ ...req, saveName: s.saveName, fileName: dp.fileName, enabled: !dp.enabled });
                                          setDatapacks(await api.instances.listDatapacks!({ ...req, saveName: s.saveName }));
                                        })}
                                      />
                                    )}
                                    {api.instances.trashDatapack && (
                                      <button
                                        type="button"
                                        className="cd-text-action"
                                        style={{ fontSize: 12, color: 'var(--muted)' }}
                                        disabled={busy}
                                        onClick={() => void run(async () => {
                                          await api.instances.trashDatapack!({ ...req, saveName: s.saveName, fileName: dp.fileName });
                                          setDatapacks(await api.instances.listDatapacks!({ ...req, saveName: s.saveName }));
                                          onNotify(`已移除数据包 ${dp.fileName}`);
                                        })}
                                      >
                                        移除
                                      </button>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="num muted">{formatLastPlayed(s.lastModified || s.lastPlayed)}</td>
                    <td className="num muted">{formatBytes(s.sizeBytes)}</td>
                    <td style={{ textAlign: 'right' }}>
                      {confirmTrashSave === s.saveName ? (
                        <div style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                          <button
                            type="button"
                            className="cd-text-action"
                            style={{ color: 'var(--negative)' }}
                            disabled={busy}
                            onClick={() => void run(async () => {
                              await api.instances.trashSave?.({ ...req, saveName: s.saveName, confirm: true });
                              setConfirmTrashSave(null);
                              await reloadSaves();
                              onNotify(`已将存档 ${s.saveName} 移入回收站`);
                            })}
                          >
                            确认移入回收站
                          </button>
                          <button type="button" className="cd-text-action" style={{ color: 'var(--muted)' }} onClick={() => setConfirmTrashSave(null)}>
                            取消
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: 'inline-flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                          {canQuickPlay && (
                            <Button
                              size="sm"
                              variant="accent"
                              disabled={busy || instance.missing.length > 0}
                              onClick={() => void launchIntoWorld(s)}
                            >
                              进世界
                            </Button>
                          )}
                          {api.instances.updateSaveLevelDat && (
                            <button type="button" className="cd-text-action" disabled={busy} onClick={() => openSaveRuleEditor(s)}>
                              {editingSave === s.saveName ? '收起规则' : '编辑规则'}
                            </button>
                          )}
                          {api.instances.listDatapacks && (
                            <button type="button" className="cd-text-action" disabled={busy} onClick={() => void openSaveDatapacks(s.saveName)}>
                              {datapacksSave === s.saveName ? '收起数据包' : '数据包'}
                            </button>
                          )}
                          <button type="button" className="cd-text-action" disabled={busy} onClick={() => void run(async () => {
                            const out = await api.instances.backupSave({ ...req, saveName: s.saveName });
                            onNotify(`已备份 ${s.saveName} 到 ${shortPath(out.backupPath, 2)}`);
                          })}>备份</button>
                          {api.instances.exportWorldZip && api.dialogs.selectSaveZip && (
                            <button type="button" className="cd-text-action" style={{ color: 'var(--muted)' }} disabled={busy} onClick={() => void run(async () => {
                              const outputPath = await api.dialogs.selectSaveZip!(s.saveName);
                              if (!outputPath) return;
                              const out = await api.instances.exportWorldZip!({ ...req, saveName: s.saveName, outputPath });
                              onNotify(`已导出通用地图 ${shortPath(out.outputPath, 1)}（${formatBytes(out.sizeBytes)}）`);
                            })}>导出地图</button>
                          )}
                          {api.instances.copySave && (
                            <button type="button" className="cd-text-action" style={{ color: 'var(--muted)' }} disabled={busy} onClick={() => {
                              setCopySaveTarget(s.saveName);
                              setCopySaveName(`${s.saveName}-copy`);
                              setConfirmTrashSave(null);
                            }}>克隆</button>
                          )}
                          {api.instances.trashSave && (
                            <button type="button" className="cd-text-action" style={{ color: 'var(--muted)' }} disabled={busy} onClick={() => {
                              setConfirmTrashSave(s.saveName);
                              setCopySaveTarget(null);
                            }}>移除</button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      )}

      {tab === 'screenshots' && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="cd-panel-head" style={{ margin: 0 }}>
            <span className="muted num">共 {screenshots.length} 张游戏截图</span>
            <Button size="sm" variant="ghost" onClick={() => void openDir(() => api.launcher.openInstanceGameDirectory(req), '无法打开游戏目录')}>
              打开游戏目录
            </Button>
          </div>
          {screenshots.length === 0 ? (
            <p className="cd-empty" style={{ margin: 0 }}>还没有截图。在 Minecraft 里按 F2 拍照后，截图会自动出现在这里并支持一键复制发给朋友。</p>
          ) : (
            <div className="cd-shot-grid">
              {screenshots.map((shot) => {
                const src = shotPreviews[shot.fileName];
                return (
                  <article key={shot.fileName} className="cd-shot-card">
                    <button
                      type="button"
                      className="cd-shot-thumb"
                      onClick={() => setLightboxShot(shot)}
                      title={`点击大图预览 ${shot.fileName}`}
                    >
                      {src ? <img src={src} alt={shot.fileName} loading="lazy" /> : <span className="muted" style={{ fontSize: 12 }}>加载中…</span>}
                    </button>
                    <div className="cd-shot-foot">
                      <div style={{ minWidth: 0 }}>
                        <div className="cd-cell-title truncate" style={{ fontSize: 12 }} title={shot.fileName}>{shot.fileName}</div>
                        <div className="cd-cell-sub num">{formatIsoDate(shot.modifiedAt)} · {formatBytes(shot.sizeBytes)}</div>
                      </div>
                      <div style={{ display: 'inline-flex', gap: 4, flex: 'none' }}>
                        {api.instances.setCoverFromScreenshot && (
                          <button
                            type="button"
                            className="cd-star-btn"
                            title="设为实例封面"
                            aria-label="设为实例封面"
                            onClick={() => void run(async () => {
                              await api.instances.setCoverFromScreenshot!({ ...req, fileName: shot.fileName });
                              await onCoverChanged?.();
                              await onRefresh();
                              onNotify('已将此截图设为实例封面');
                            })}
                          >
                            <ImageIcon size={14} />
                          </button>
                        )}
                        {api.instances.copyScreenshot && (
                          <button
                            type="button"
                            className="cd-star-btn"
                            title="复制图片到剪贴板"
                            aria-label="复制图片到剪贴板"
                            onClick={() => void run(async () => {
                              await api.instances.copyScreenshot!({ ...req, fileName: shot.fileName });
                              onNotify('截图已复制到剪贴板，可直接 Ctrl+V 粘贴发给朋友');
                            })}
                          >
                            <Copy size={14} />
                          </button>
                        )}
                        {api.instances.revealScreenshot && (
                          <button
                            type="button"
                            className="cd-star-btn"
                            title="在资源管理器中显示"
                            aria-label="在资源管理器中显示"
                            onClick={() => void api.instances.revealScreenshot!({ ...req, fileName: shot.fileName })}
                          >
                            <FolderOpen size={14} />
                          </button>
                        )}
                        {api.instances.trashScreenshot && (
                          <button
                            type="button"
                            className="cd-star-btn"
                            title="移入回收站"
                            aria-label="移入回收站"
                            onClick={() => void run(async () => {
                              await api.instances.trashScreenshot!({ ...req, fileName: shot.fileName });
                              await reloadScreenshots();
                              onNotify(`已移除截图 ${shot.fileName}`);
                            })}
                          >
                            <Trash size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {lightboxShot && (
            <div className="cd-lightbox" role="dialog" aria-modal="true" aria-label="截图预览" onClick={() => setLightboxShot(null)}>
              <div className="cd-lightbox-inner" onClick={(e) => e.stopPropagation()}>
                <div className="cd-lightbox-bar">
                  <span className="truncate">{lightboxShot.fileName}</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {api.instances.setCoverFromScreenshot && (
                      <Button size="sm" variant="ghost" onClick={() => void run(async () => {
                        await api.instances.setCoverFromScreenshot!({ ...req, fileName: lightboxShot.fileName });
                        await onCoverChanged?.();
                        await onRefresh();
                        onNotify('已将此截图设为实例封面');
                      })}>
                        <ImageIcon size={13} /> 设为封面
                      </Button>
                    )}
                    {api.instances.copyScreenshot && (
                      <Button size="sm" onClick={() => void run(async () => {
                        await api.instances.copyScreenshot!({ ...req, fileName: lightboxShot.fileName });
                        onNotify('截图已复制到剪贴板');
                      })}>
                        <Copy size={13} /> 复制图片
                      </Button>
                    )}
                    <Button size="sm" aria-label="关闭" onClick={() => setLightboxShot(null)}>
                      <X size={14} />
                    </Button>
                  </div>
                </div>
                {(lightboxFullUrl || shotPreviews[lightboxShot.fileName]) && (
                  <img
                    src={lightboxFullUrl || shotPreviews[lightboxShot.fileName]}
                    alt={lightboxShot.fileName}
                    className="cd-lightbox-img"
                  />
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {tab === 'diagnostics' && (
        <div className="cd-grid-wide">
          <section className="cd-panel" aria-labelledby="log-title">
            <div className="cd-panel-head">
              <h2 className="cd-section-title" id="log-title">最新日志</h2>
              <div style={{ display: 'inline-flex', gap: 12, alignItems: 'center' }}>
                {onOpenLiveLogs && (
                  <button type="button" className="cd-text-action" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} onClick={onOpenLiveLogs}>
                    <TerminalWindow size={14} /> 实时日志窗口
                  </button>
                )}
                <button type="button" className="cd-text-action" onClick={() => void openDir(() => api.launcher.openInstanceContentDir({ ...req, kind: 'logs' }), '无法打开日志文件夹')}>
                  打开日志文件夹
                </button>
              </div>
            </div>
            {api.launcher.searchLogs && (
              <form className="cd-filter-row" style={{ marginBottom: 10 }} onSubmit={(e) => void searchLogsNow(e)}>
                <label className="cd-search" style={{ flex: 1, width: 'auto' }}>
                  <MagnifyingGlass size={14} />
                  <input
                    className="cd-input"
                    aria-label="搜索日志关键词"
                    placeholder="在日志与崩溃报告中搜索关键词（如 Exception、Mixin）"
                    value={logQuery}
                    onChange={(e) => setLogQuery(e.target.value)}
                  />
                </label>
                <Button size="sm" type="submit" disabled={searchingLogs}>{searchingLogs ? '搜索中…' : '搜索'}</Button>
                {logMatches !== null && (
                  <Button size="sm" variant="ghost" onClick={() => { setLogQuery(''); setLogMatches(null); }}>清除</Button>
                )}
              </form>
            )}
            {logMatches !== null ? (
              <pre className="cd-log">
                {logMatches.length > 0
                  ? logMatches.map((m) => `[${m.source}:${m.lineNumber}] ${m.line}`).join('\n')
                  : `未在日志或崩溃报告中匹配到“${logQuery.trim()}”。`}
              </pre>
            ) : (
              <pre className="cd-log">{logs.length ? logs.slice(-80).join('\n') : '还没有日志。启动一次游戏后会在这里显示最后 80 行。'}</pre>
            )}
          </section>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <section className="cd-panel" aria-labelledby="crash-title">
              <h2 className="cd-section-title" id="crash-title">崩溃诊断与导出</h2>
              <p className="cd-subline" style={{ marginBottom: 12 }}>在本机分析日志与崩溃报告，也可导出自动脱敏的诊断 ZIP 方便排查问题。</p>
              {analysis ? (
                <div style={{ marginBottom: 12 }}>
                  <div className="cd-cell-title">{analysis.summary}</div>
                  {analysis.suspectedMods && analysis.suspectedMods.length > 0 && (
                    <div className="cd-panel cd-panel--well" style={{ marginTop: 10, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div style={{ fontSize: 12, fontWeight: 600 }}>定位到的嫌疑模组</div>
                      {analysis.suspectedMods.map((sm) => (
                        <div key={sm.fileName} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <div style={{ minWidth: 0 }}>
                            <div className="code truncate" style={{ fontSize: 12 }}>{sm.fileName}</div>
                            <div className="muted" style={{ fontSize: 11 }}>{sm.reason}</div>
                          </div>
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={busy}
                            onClick={() => void run(async () => {
                              await api.instances.toggleMod({ ...req, fileName: sm.fileName, enabled: false });
                              await reloadMods();
                              setAnalysis((prev) => prev
                                ? { ...prev, suspectedMods: prev.suspectedMods?.filter((x) => x.fileName !== sm.fileName) }
                                : prev);
                              onNotify(`已停用嫌疑模组 ${sm.fileName}`);
                            })}
                          >
                            一键停用
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                  <ul style={{ margin: '8px 0 0', paddingLeft: 18, color: 'var(--muted)' }}>
                    {analysis.suggestions.map((s) => <li key={s}>{s}</li>)}
                  </ul>
                </div>
              ) : null}
              <div className="cd-actions" style={{ flexWrap: 'wrap' }}>
                <Button size="sm" disabled={busy} onClick={() => void run(async () => {
                  setAnalysis(await api.launcher.analyzeCrash({ ...req, kind: 'latest-log' }));
                })}>{analysis ? '重新分析日志' : '分析最新日志'}</Button>
                {crashReports.length > 0 && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                    setAnalysis(await api.launcher.analyzeCrash({ ...req, kind: 'crash-report', fileName: crashReports[0]!.fileName }));
                  })}>分析崩溃报告（{formatIsoDate(crashReports[0]!.modifiedAt)}）</Button>
                )}
                {api.launcher.exportDiagnostics && (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
                    const out = await api.launcher.exportDiagnostics!(req);
                    onNotify(`已导出脱敏诊断包 ${out.fileName}（共 ${out.includedFiles.length} 项）`);
                  })}>导出诊断包</Button>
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
