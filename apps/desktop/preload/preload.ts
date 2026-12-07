import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { FULL_LAUNCHER_CHANNELS as C } from '../../../src/desktop/fullLauncherChannels.js';
import { MULTIPLAYER_IPC } from '../../../src/multiplayer/multiplayerSchemas.js';

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  return ipcRenderer.invoke(channel, ...args);
}

function subscribe(channel: string, listener: (...args: unknown[]) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => listener(...args);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld('craftdeckApi', {
  windowControls: {
    isMaximized: () => invoke('window:isMaximized'),
    minimize: () => invoke('window:minimize'),
    toggleMaximize: () => invoke('window:toggleMaximize'),
    close: () => invoke('window:close'),
    onMaximizedChange: (listener: (maximized: boolean) => void) =>
      subscribe('window:maximized-changed', (value) => listener(Boolean(value)))
  },
  dialogs: {
    selectDirectory: () => invoke('dialog:selectDirectory'),
    selectFile: (filters?: Array<{ name: string; extensions: string[] }>) => invoke('dialog:selectFile', filters),
    selectSaveMrpack: (suggestedName?: string) => invoke('dialog:selectSaveMrpack', suggestedName),
    selectSaveZip: (suggestedName?: string) => invoke('dialog:selectSaveZip', suggestedName),
    selectSaveBat: (suggestedName?: string) => invoke('dialog:selectSaveBat', suggestedName)
  },
  openExternalHttps: (url: string) => invoke('desktop:external-link:open', { url }),
  getPathForFile: (file: File) => {
    try {
      return typeof webUtils?.getPathForFile === 'function' ? webUtils.getPathForFile(file) : '';
    } catch {
      return '';
    }
  },
  defaults: () => invoke(C.defaults),
  configure: (payload: unknown) => invoke(C.configure, payload),
  settings: {
    read: () => invoke('launcher:settings:read'),
    save: (payload: unknown) => invoke('launcher:settings:save', payload)
  },
  accounts: {
    catalog: () => invoke(C.accounts.catalog),
    addOffline: (payload: unknown) => invoke(C.accounts.addOffline, payload),
    activate: (payload: unknown) => invoke(C.accounts.activate, payload),
    beginMicrosoft: () => invoke(C.accounts.beginMicrosoft),
    completeMicrosoft: (payload: unknown) => invoke(C.accounts.completeMicrosoft, payload),
    cancelLogin: (payload: unknown) => invoke(C.accounts.cancelLogin, payload),
    discoverServer: (payload: unknown) => invoke(C.accounts.discoverServer, payload),
    loginServer: (payload: unknown) => invoke(C.accounts.loginServer, payload),
    chooseProfile: (payload: unknown) => invoke(C.accounts.chooseProfile, payload),
    refresh: (payload: unknown) => invoke(C.accounts.refresh, payload),
    forget: (payload: unknown) => invoke(C.accounts.forget, payload)
  },
  games: {
    catalog: () => invoke(C.games.catalog),
    loaders: (payload: unknown) => invoke(C.games.loaders, payload),
    install: (payload: unknown) => invoke(C.games.install, payload),
    snapshot: (payload?: unknown) => invoke(C.games.snapshot, payload),
    cancel: (payload: unknown) => invoke(C.games.cancel, payload),
    resume: (payload: unknown) => invoke(C.games.resume, payload),
    adopt: (payload: unknown) => invoke(C.games.adopt, payload),
    setGameDirectory: (payload: unknown) => invoke(C.games.setGameDirectory, payload)
  },
  content: {
    location: (payload: unknown) => invoke(C.content.location, payload),
    search: (payload: unknown) => invoke(C.content.search, payload),
    project: (payload: unknown) => invoke(C.content.project, payload),
    translate: (payload: unknown) => invoke(C.content.translate, payload),
    versions: (payload: unknown) => invoke(C.content.versions, payload),
    plan: (payload: unknown) => invoke(C.content.plan, payload),
    install: (payload: unknown) => invoke(C.content.install, payload),
    snapshot: () => invoke(C.content.snapshot),
    cancel: (payload: unknown) => invoke(C.content.cancel, payload),
    retry: (payload: unknown) => invoke(C.content.retry, payload),
    installed: (payload: unknown) => invoke(C.content.installed, payload),
    updates: (payload: unknown) => invoke(C.content.updates, payload),
    remove: (payload: unknown) => invoke(C.content.remove, payload),
    inspectPack: (payload: unknown) => invoke(C.content.inspectPack, payload),
    importPack: (payload: unknown) => invoke(C.content.importPack, payload),
    installPack: (payload: unknown) => invoke(C.content.installPack, payload),
    packSnapshot: () => invoke(C.content.packSnapshot),
    cancelPack: (payload: unknown) => invoke(C.content.cancelPack, payload),
    retryPack: (payload: unknown) => invoke(C.content.retryPack, payload)
  },
  launcher: {
    scanVersions: (payload?: unknown) => invoke('launcher:scanVersions', payload),
    start: (payload?: unknown) => invoke('launcher:start', payload),
    stop: () => invoke('launcher:stop'),
    status: () => invoke('launcher:status'),
    onState: (listener: (snapshot: unknown) => void) => subscribe('launcher:state', listener),
    scanJava: (payload?: unknown) => invoke('launcher:runtime:java:scan', payload),
    installJava: (payload: unknown) => invoke('launcher:runtime:java:install', payload),
    checkJavaVersion: (payload: unknown) => invoke('launcher:runtime:java:version', payload),
    runtimeAdvice: (payload?: unknown) => invoke('launcher:runtime:advice', payload),
    healthCheck: (payload?: unknown) => invoke('launcher:runtime:health', payload),
    probePaths: (payload: unknown) => invoke('launcher:probeLaunchPaths', payload),
    openPath: (payload: unknown) => invoke('launcher:openPath', payload),
    openInstanceGameDirectory: (payload?: unknown) => invoke('launcher:openInstanceGameDirectory', payload),
    openInstanceContentDir: (payload?: unknown) => invoke('launcher:openInstanceContentDir', payload),
    openLatestLog: (payload?: unknown) => invoke('launcher:openLatestLog', payload),
    openCrashReports: (payload?: unknown) => invoke('launcher:openCrashReports', payload),
    tailLatestLog: (payload: unknown) => invoke('launcher:logs:tailLatest', payload),
    getLiveLogs: () => invoke('launcher:logs:liveBuffer'),
    onLogLine: (listener: (line: string) => void) =>
      subscribe('launcher:log:line', (line) => {
        if (typeof line === 'string') listener(line);
      }),
    searchLogs: (payload: unknown) => invoke('launcher:logs:search', payload),
    listCrashReports: (payload: unknown) => invoke('launcher:crashReports:list', payload),
    readCrashReport: (payload: unknown) => invoke('launcher:crashReports:read', payload),
    analyzeCrash: (payload?: unknown) => invoke('launcher:diagnostics:analyze', payload),
    exportDiagnostics: (payload: unknown) => invoke('launcher:diagnostics:exportGame', payload),
    discoverRoots: (payload?: unknown) => invoke('launcher:roots:discover', payload),
    recommendMemory: (payload?: unknown) => invoke('launcher:memory:recommend', payload),
    speedTest: () => invoke('launcher:network:speedTest'),
    exportConfigBundle: (payload: unknown) => invoke('launcher:configBundle:export', payload),
    importConfigBundle: (payload: unknown) => invoke('launcher:configBundle:import', payload),
    classifyDropFiles: (payload: unknown) => invoke('launcher:smartDrop:classify', payload),
    processStats: () => invoke('launcher:runtime:processStats'),
    openGraphicsSettings: (payload?: unknown) => invoke('launcher:system:openGraphicsSettings', payload)
  },
  storage: {
    analyze: (payload?: unknown) => invoke('launcher:storage:analyze', payload),
    clean: (payload: unknown) => invoke('launcher:storage:clean', payload)
  },
  instances: {
    readMetadata: () => invoke('launcher:instances:metadata:read'),
    updateMetadata: (payload: unknown) => invoke('launcher:instances:metadata:update', payload),
    copy: (payload: unknown) => invoke('launcher:instances:copy', payload),
    trash: (payload: unknown) => invoke('launcher:instances:trash', payload),
    backup: (payload: unknown) => invoke('launcher:instances:backup', payload),
    restore: (payload: unknown) => invoke('launcher:instances:restore', payload),
    exportMrpack: (payload: unknown) => invoke('launcher:instances:exportMrpack', payload),
    importLocalFiles: (payload: unknown) => invoke('launcher:instances:importLocalFiles', payload),
    syncAssets: (payload: unknown) => invoke('launcher:instances:syncAssets', payload),
    optionsTemplateStatus: () => invoke('launcher:optionsTemplate:status'),
    saveOptionsTemplate: (payload: unknown) => invoke('launcher:optionsTemplate:save', payload),
    applyOptionsTemplate: (payload: unknown) => invoke('launcher:optionsTemplate:apply', payload),
    listMods: (payload: unknown) => invoke('launcher:mods:list', payload),
    toggleMod: (payload: unknown) => invoke('launcher:mods:toggle', payload),
    trashMod: (payload: unknown) => invoke('launcher:mods:trash', payload),
    restoreMod: (payload: unknown) => invoke('launcher:mods:restore', payload),
    listTrashedMods: (payload: unknown) => invoke('launcher:mods:trashList', payload),
    checkModUpdates: (payload: unknown) => invoke('launcher:mods:checkUpdates', payload),
    listModPresets: (payload: unknown) => invoke('launcher:modPresets:list', payload),
    saveModPreset: (payload: unknown) => invoke('launcher:modPresets:save', payload),
    deleteModPreset: (payload: unknown) => invoke('launcher:modPresets:delete', payload),
    listResourcePacks: (payload: unknown) => invoke('launcher:resourcePacks:list', payload),
    toggleResourcePack: (payload: unknown) => invoke('launcher:resourcePacks:toggle', payload),
    reorderResourcePack: (payload: unknown) => invoke('launcher:resourcePacks:reorder', payload),
    backupResourcePack: (payload: unknown) => invoke('launcher:resourcePacks:backup', payload),
    listShaderPacks: (payload: unknown) => invoke('launcher:shaderPacks:list', payload),
    toggleShaderPack: (payload: unknown) => invoke('launcher:shaderPacks:toggle', payload),
    backupShaderPack: (payload: unknown) => invoke('launcher:shaderPacks:backup', payload),
    listConfigs: (payload: unknown) => invoke('launcher:configs:list', payload),
    previewConfig: (payload: unknown) => invoke('launcher:configs:preview', payload),
    readConfigForEdit: (payload: unknown) => invoke('launcher:configs:readForEdit', payload),
    saveConfig: (payload: unknown) => invoke('launcher:configs:save', payload),
    backupConfig: (payload: unknown) => invoke('launcher:configs:backup', payload),
    readGameOptions: (payload: unknown) => invoke('launcher:gameOptions:read', payload),
    saveGameOptions: (payload: unknown) => invoke('launcher:gameOptions:save', payload),
    ensureChineseLanguage: (payload: unknown) => invoke('launcher:gameOptions:ensureChinese', payload),
    readAllCovers: (payload?: unknown) => invoke('launcher:instances:cover:readAll', payload),
    setCover: (payload: unknown) => invoke('launcher:instances:cover:set', payload),
    setCoverFromScreenshot: (payload: unknown) => invoke('launcher:instances:cover:setFromScreenshot', payload),
    clearCover: (payload: unknown) => invoke('launcher:instances:cover:clear', payload),
    listSaves: (payload: unknown) => invoke('launcher:saves:list', payload),
    copySave: (payload: unknown) => invoke('launcher:saves:copy', payload),
    trashSave: (payload: unknown) => invoke('launcher:saves:trash', payload),
    backupSave: (payload: unknown) => invoke('launcher:saves:backup', payload),
    restoreSave: (payload: unknown) => invoke('launcher:saves:restore', payload),
    importWorldZip: (payload: unknown) => invoke('launcher:saves:importWorldZip', payload),
    exportWorldZip: (payload: unknown) => invoke('launcher:saves:exportWorldZip', payload),
    updateSaveLevelDat: (payload: unknown) => invoke('launcher:saves:updateLevelDat', payload),
    listDatapacks: (payload: unknown) => invoke('launcher:datapacks:list', payload),
    toggleDatapack: (payload: unknown) => invoke('launcher:datapacks:toggle', payload),
    trashDatapack: (payload: unknown) => invoke('launcher:datapacks:trash', payload),
    importLocalDatapack: (payload: unknown) => invoke('launcher:datapacks:importLocal', payload),
    exportBat: (payload: unknown) => invoke('launcher:instances:exportBat', payload),
    listScreenshots: (payload: unknown) => invoke('launcher:screenshots:list', payload),
    readScreenshot: (payload: unknown) => invoke('launcher:screenshots:read', payload),
    copyScreenshot: (payload: unknown) => invoke('launcher:screenshots:copy', payload),
    revealScreenshot: (payload: unknown) => invoke('launcher:screenshots:reveal', payload),
    trashScreenshot: (payload: unknown) => invoke('launcher:screenshots:trash', payload),
    shortcutSupport: () => invoke('launcher:instances:shortcut:support'),
    createShortcut: (payload: unknown) => invoke('launcher:instances:shortcut:create', payload),
    startupSelection: () => invoke('launcher:instances:startupSelection'),
    onShortcutSelection: (listener: (payload: { instanceId: string }) => void) =>
      subscribe('launcher:instances:shortcutSelection', (payload) => {
        if (payload && typeof payload === 'object' && typeof (payload as { instanceId?: unknown }).instanceId === 'string') {
          listener({ instanceId: (payload as { instanceId: string }).instanceId });
        }
      })
  },
  profiles: {
    list: () => invoke('launcher:profiles:list'),
    get: (payload: unknown) => invoke('launcher:profiles:get', payload),
    create: (payload: unknown) => invoke('launcher:profiles:create', payload),
    update: (payload: unknown) => invoke('launcher:profiles:update', payload),
    copy: (payload: unknown) => invoke('launcher:profiles:copy', payload),
    delete: (payload: unknown) => invoke('launcher:profiles:delete', payload),
    setDefault: (payload: unknown) => invoke('launcher:profiles:setDefault', payload),
    apply: (payload: unknown) => invoke('launcher:profiles:apply', payload)
  },
  repair: {
    readSources: () => invoke('launcher:repair:sources:read'),
    saveSources: (payload: unknown) => invoke('launcher:repair:sources:save', payload),
    plan: (payload: unknown) => invoke('launcher:repair:plan', payload),
    start: (payload: unknown) => invoke('launcher:repair:start', payload),
    pause: (payload: unknown) => invoke('launcher:repair:pause', payload),
    resume: (payload: unknown) => invoke('launcher:repair:resume', payload),
    retry: (payload: unknown) => invoke('launcher:repair:retry', payload),
    snapshot: () => invoke('launcher:repair:snapshot'),
    openTarget: (payload: unknown) => invoke('launcher:repair:openTarget', payload),
    cancelNow: (payload: unknown) => invoke('launcher:repair:cancelNow', payload),
    onProgress: (listener: (snapshot: unknown) => void) => subscribe('launcher:repair:progress', listener)
  },
  multiplayer: {
    getStatus: () => invoke(MULTIPLAYER_IPC.getStatus),
    hostStart: (payload?: unknown) => invoke(MULTIPLAYER_IPC.hostStart, payload),
    hostContinue: (payload: unknown) => invoke(MULTIPLAYER_IPC.hostContinue, payload),
    hostStop: () => invoke(MULTIPLAYER_IPC.hostStop),
    joinStart: (payload: unknown) => invoke(MULTIPLAYER_IPC.joinStart, payload),
    joinStop: () => invoke(MULTIPLAYER_IPC.joinStop),
    inviteCopy: () => invoke(MULTIPLAYER_IPC.inviteCopy),
    feedLogLine: (payload: unknown) => invoke(MULTIPLAYER_IPC.feedLogLine, payload),
    onEvent: (listener: (snapshot: unknown) => void) => subscribe(MULTIPLAYER_IPC.event, listener)
  },
  servers: {
    list: () => invoke('launcher:servers:list'),
    upsert: (payload: unknown) => invoke('launcher:servers:upsert', payload),
    remove: (payload: unknown) => invoke('launcher:servers:remove', payload),
    ping: (payload: unknown) => invoke('launcher:servers:ping', payload),
    importFromInstance: (payload: unknown) => invoke('launcher:servers:importFromInstance', payload),
    syncToInstance: (payload: unknown) => invoke('launcher:servers:syncToInstance', payload)
  },
  skins: {
    get: (payload: unknown) => invoke('launcher:skins:get', payload),
    setOffline: (payload: unknown) => invoke('launcher:skins:setOffline', payload),
    clearOffline: (payload: unknown) => invoke('launcher:skins:clearOffline', payload),
    applyOfflinePack: (payload: unknown) => invoke('launcher:skins:applyOfflinePack', payload)
  },
  updater: {
    check: (payload?: unknown) => invoke('launcher:updater:check', payload),
    status: () => invoke('launcher:updater:status'),
    download: () => invoke('launcher:updater:download'),
    cancel: () => invoke('launcher:updater:cancel'),
    install: () => invoke('launcher:updater:install'),
    onProgress: (listener: (state: unknown) => void) => subscribe('launcher:updater:progress', listener)
  },
  voice: {
    setHotkey: (payload: unknown) => invoke('voice:hotkey:set', payload),
    updateOverlay: (payload: unknown) => invoke('voice:overlay:update', payload),
    fetchRelayIce: (payload: unknown) => invoke('voice:relay:ice', payload),
    onToggleMute: (listener: () => void) => subscribe('voice:hotkey:toggleMute', () => listener())
  },
  reportRendererCrash: (payload: unknown) => invoke('renderer:crash', payload)
});
