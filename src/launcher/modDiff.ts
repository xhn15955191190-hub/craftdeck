export type DiffModRecord = {
  key: string;
  name: string;
  version: string;
  fileName: string;
};

export type ModDiffMismatch = {
  key: string;
  name: string;
  localVersion: string;
  remoteVersion: string;
  localFile: string;
  remoteFile: string;
};

export type ModDiffReport = {
  missingInLocal: DiffModRecord[];
  extraInLocal: DiffModRecord[];
  versionMismatches: ModDiffMismatch[];
  matchedCount: number;
};

function stripDisabled(fileName: string): string {
  return fileName.trim().replace(/\.disabled$/i, '');
}

export function normalizeModDiffKey(nameOrFile: string): string {
  const base = stripDisabled(nameOrFile).replace(/\.jar$/i, '');
  const clean = base
    .replace(/[-_+ ]+(fabric|forge|neoforge|quilt)(?:[-_+ ]+\d.*|$)/i, '')
    .replace(/[-_+ ]+mc\d+\.\d+.*$/i, '')
    .replace(/[-_+ ]+v?\d+\.\d+.*$/i, '');
  const asciiNorm = clean.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (asciiNorm) return asciiNorm;
  const fallbackAscii = base.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (fallbackAscii) return fallbackAscii;
  // Preserve non-ASCII (e.g., Chinese) jar filenames instead of silently dropping them
  return base.toLowerCase().replace(/\s+/g, '');
}

function guessVersionFromFile(fileName: string): string {
  const clean = stripDisabled(fileName).replace(/\.jar$/i, '');
  const m = clean.match(/[-_+ ]v?(\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.]+)?)$/);
  return m?.[1] ?? '';
}

/**
 * Parses CraftDeck exported mod manifests (`- Name (1.2.3) — file.jar`)
 * as well as plain `.jar` filename lists (one per line).
 */
export function parseModManifestOrList(text: string): DiffModRecord[] {
  const results = new Map<string, DiffModRecord>();
  let inDisabledSection = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^##\s*已停用/i.test(line)) {
      inDisabledSection = true;
      continue;
    }
    if (line.startsWith('#') || /^Minecraft\s+/i.test(line)) continue;
    if (inDisabledSection || /^-\s*\[停用\]/.test(line)) continue;

    // Format: - Display Name (1.2.3) — file.jar
    const manifestMatch = line.match(/^-\s+(.+?)(?:\s+\(([^)]+)\))?\s+[—–-]\s+(.+\.jar(?:\.disabled)?)$/i);
    if (manifestMatch) {
      const name = manifestMatch[1]!.trim();
      const version = (manifestMatch[2] ?? '').trim() || guessVersionFromFile(manifestMatch[3]!);
      const fileName = stripDisabled(manifestMatch[3]!);
      const key = normalizeModDiffKey(fileName);
      if (key && !results.has(key)) {
        results.set(key, { key, name, version, fileName });
      }
      continue;
    }

    // Fallback: any line mentioning a .jar filename
    const jarMatch = line.match(/([A-Za-z0-9._+-]+\.jar)/i);
    if (jarMatch) {
      const fileName = jarMatch[1]!;
      const key = normalizeModDiffKey(fileName);
      if (key && !results.has(key)) {
        results.set(key, {
          key,
          name: fileName.replace(/\.jar$/i, ''),
          version: guessVersionFromFile(fileName),
          fileName
        });
      }
    }
  }

  return Array.from(results.values());
}

export function diffModLists(
  localMods: readonly DiffModRecord[],
  remoteMods: readonly DiffModRecord[]
): ModDiffReport {
  const localMap = new Map<string, DiffModRecord>();
  for (const m of localMods) {
    if (m.key) localMap.set(m.key, m);
  }
  const remoteMap = new Map<string, DiffModRecord>();
  for (const m of remoteMods) {
    if (m.key) remoteMap.set(m.key, m);
  }

  const missingInLocal: DiffModRecord[] = [];
  const extraInLocal: DiffModRecord[] = [];
  const versionMismatches: ModDiffMismatch[] = [];
  let matchedCount = 0;

  for (const [key, remote] of remoteMap.entries()) {
    const local = localMap.get(key);
    if (!local) {
      missingInLocal.push(remote);
      continue;
    }
    const lv = local.version.trim().toLowerCase();
    const rv = remote.version.trim().toLowerCase();
    if (lv && rv && lv !== rv && local.fileName.toLowerCase() !== remote.fileName.toLowerCase()) {
      versionMismatches.push({
        key,
        name: local.name || remote.name,
        localVersion: local.version,
        remoteVersion: remote.version,
        localFile: local.fileName,
        remoteFile: remote.fileName
      });
    } else {
      matchedCount += 1;
    }
  }

  for (const [key, local] of localMap.entries()) {
    if (!remoteMap.has(key)) {
      extraInLocal.push(local);
    }
  }

  missingInLocal.sort((a, b) => a.name.localeCompare(b.name));
  extraInLocal.sort((a, b) => a.name.localeCompare(b.name));
  versionMismatches.sort((a, b) => a.name.localeCompare(b.name));

  return { missingInLocal, extraInLocal, versionMismatches, matchedCount };
}
