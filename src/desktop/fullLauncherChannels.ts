/** Browser-safe fixed channel names for standalone CraftDeck launcher. */
export const FULL_LAUNCHER_CHANNELS = {
  defaults: 'full-launcher:defaults',
  configure: 'full-launcher:configure',
  accounts: {
    catalog: 'full-launcher:accounts:catalog',
    addOffline: 'full-launcher:accounts:add-offline',
    activate: 'full-launcher:accounts:activate',
    beginMicrosoft: 'full-launcher:accounts:microsoft:begin',
    completeMicrosoft: 'full-launcher:accounts:microsoft:complete',
    cancelLogin: 'full-launcher:accounts:login:cancel',
    discoverServer: 'full-launcher:accounts:server:discover',
    loginServer: 'full-launcher:accounts:server:login',
    chooseProfile: 'full-launcher:accounts:server:profile',
    refresh: 'full-launcher:accounts:refresh',
    forget: 'full-launcher:accounts:forget'
  },
  games: {
    catalog: 'full-launcher:games:catalog',
    loaders: 'full-launcher:games:loaders',
    install: 'full-launcher:games:install',
    snapshot: 'full-launcher:games:snapshot',
    cancel: 'full-launcher:games:cancel',
    resume: 'full-launcher:games:resume',
    adopt: 'full-launcher:games:adopt',
    setGameDirectory: 'full-launcher:games:set-directory'
  },
  content: {
    location: 'full-launcher:content:location',
    search: 'full-launcher:content:search',
    project: 'full-launcher:content:project',
    translate: 'full-launcher:content:translate',
    versions: 'full-launcher:content:versions',
    plan: 'full-launcher:content:plan',
    install: 'full-launcher:content:install',
    snapshot: 'full-launcher:content:snapshot',
    cancel: 'full-launcher:content:cancel',
    retry: 'full-launcher:content:retry',
    installed: 'full-launcher:content:installed',
    updates: 'full-launcher:content:updates',
    remove: 'full-launcher:content:remove',
    inspectPack: 'full-launcher:content:pack:inspect',
    importPack: 'full-launcher:content:pack:import',
    installPack: 'full-launcher:content:pack:install',
    packSnapshot: 'full-launcher:content:pack:snapshot',
    cancelPack: 'full-launcher:content:pack:cancel',
    retryPack: 'full-launcher:content:pack:retry'
  }
} as const;
