import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** Fallback when package.json cannot be read (tests may stub this module). */
const PACKAGE_VERSION_FALLBACK = '0.4.6';

function readPackageAppVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../package.json'), // src/desktop or dist/src/desktop sibling layout
    path.resolve(here, '../../../package.json'), // dist-desktop/src/desktop -> repo root
    path.resolve(here, '../../../../package.json'), // deeper emit layouts
    path.resolve(process.cwd(), 'package.json')
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const version = (require(candidate) as { version?: unknown }).version;
      if (typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version.trim())) {
        return version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return PACKAGE_VERSION_FALLBACK;
}

/** Runtime app version from package.json (Electron also exposes this via app.getVersion()). */
export function getAppVersion(): string {
  return readPackageAppVersion();
}

export const CURRENT_APP_VERSION = readPackageAppVersion();
export const CURRENT_DATA_VERSION = 1;
export const CURRENT_BACKUP_VERSION = 1;
export const CURRENT_MEMORY_DB_VERSION = 1;
export const CURRENT_MODPACK_DB_VERSION = 1;

export type DesktopDataVersion = {
  appVersion: string;
  dataVersion: number;
  memoryDbVersion: number;
  modpackDbVersion: number;
  lastMigratedAt: string;
};

export function createCurrentDataVersion(appVersion = CURRENT_APP_VERSION, now = new Date().toISOString()): DesktopDataVersion {
  return {
    appVersion,
    dataVersion: CURRENT_DATA_VERSION,
    memoryDbVersion: CURRENT_MEMORY_DB_VERSION,
    modpackDbVersion: CURRENT_MODPACK_DB_VERSION,
    lastMigratedAt: now
  };
}
