import fs from 'node:fs/promises';
import path from 'node:path';
import { redactSensitiveText } from '../desktop/appConfig.js';
import { getInstanceVersionPath } from './instanceManager.js';

export type CrashReportSummary = {
  fileName: string;
  filePath: string;
  sizeBytes: number;
  modifiedAt: string;
};

export type CrashReportContent = CrashReportSummary & {
  content: string;
};

export type LogSearchMatch = {
  source: string;
  lineNumber: number;
  line: string;
};

// Content lives in the instance's bound game directory when one is set;
// the version directory is only the fallback (round 9 review R9-3).
function instanceBaseDir(options: { minecraftRoot: string; versionId: string; gameDirectory?: string }): string {
  return options.gameDirectory ?? getInstanceVersionPath(options.minecraftRoot, options.versionId);
}

export async function tailLatestLog(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  lines?: number;
}): Promise<string[]> {
  const filePath = path.join(instanceBaseDir(options), 'logs', 'latest.log');
  const text = await readOptionalText(filePath);
  if (text === undefined) return [];
  return tailLines(redactSensitiveText(text), options.lines ?? 500);
}

export async function listCrashReports(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  limit?: number;
}): Promise<CrashReportSummary[]> {
  const crashDir = getCrashReportsDir(options.minecraftRoot, options.versionId, options.gameDirectory);
  let dirents: Array<import('node:fs').Dirent>;
  try {
    dirents = await fs.readdir(crashDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const reports: CrashReportSummary[] = [];
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.toLowerCase().endsWith('.txt')) continue;
    const filePath = path.join(crashDir, dirent.name);
    const stat = await fs.stat(filePath);
    reports.push({
      fileName: dirent.name,
      filePath,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString()
    });
  }
  return reports
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
    .slice(0, options.limit ?? 20);
}

export async function readCrashReport(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  fileName: string;
  maxChars?: number;
}): Promise<CrashReportContent> {
  const fileName = validateTextFileName(options.fileName);
  const filePath = path.join(getCrashReportsDir(options.minecraftRoot, options.versionId, options.gameDirectory), fileName);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error('crash report must be a file');
  const raw = await fs.readFile(filePath, 'utf8');
  return {
    fileName,
    filePath,
    sizeBytes: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    content: truncateMiddle(redactSensitiveText(raw), options.maxChars ?? 80_000)
  };
}

export async function searchGameLogs(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  query: string;
  limit?: number;
}): Promise<LogSearchMatch[]> {
  const query = options.query.trim().toLowerCase();
  if (!query) return [];
  const versionPath = instanceBaseDir(options);
  const sources = [
    { source: 'latest.log', filePath: path.join(versionPath, 'logs', 'latest.log') },
    { source: 'debug.log', filePath: path.join(versionPath, 'logs', 'debug.log') },
    ...(await listCrashReports(options)).map((report) => ({
      source: report.fileName,
      filePath: report.filePath
    }))
  ];
  const matches: LogSearchMatch[] = [];
  for (const source of sources) {
    const text = await readOptionalText(source.filePath);
    if (text === undefined) continue;
    const redactedLines = redactSensitiveText(text).split(/\r?\n/);
    redactedLines.forEach((line, index) => {
      if (matches.length >= (options.limit ?? 100)) return;
      if (line.toLowerCase().includes(query)) {
        matches.push({
          source: source.source,
          lineNumber: index + 1,
          line
        });
      }
    });
    if (matches.length >= (options.limit ?? 100)) break;
  }
  return matches;
}

export async function readGameLogFile(options: {
  minecraftRoot: string;
  versionId: string;
  gameDirectory?: string;
  logName: 'latest.log' | 'debug.log';
  maxChars?: number;
}): Promise<string> {
  const filePath = path.join(instanceBaseDir(options), 'logs', options.logName);
  const text = await readOptionalText(filePath);
  return text === undefined ? '' : truncateMiddle(redactSensitiveText(text), options.maxChars ?? 80_000);
}

export function getCrashReportsDir(minecraftRoot: string, versionId: string, gameDirectory?: string): string {
  return path.join(gameDirectory ?? getInstanceVersionPath(minecraftRoot, versionId), 'crash-reports');
}

export function tailLines(text: string, lines: number): string[] {
  if (lines <= 0) return [];
  return text.split(/\r?\n/).slice(-lines);
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.55);
  const tail = Math.max(0, maxChars - head - 40);
  return `${text.slice(0, head)}\n...[truncated ${text.length - head - tail} chars]...\n${text.slice(-tail)}`;
}

function validateTextFileName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error('fileName must be a file name, not a path');
  }
  if (!trimmed.toLowerCase().endsWith('.txt')) throw new Error('fileName must be a .txt crash report');
  return trimmed;
}

async function readOptionalText(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
