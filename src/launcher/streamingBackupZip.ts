import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import {
  Uint8ArrayReader,
  ZipReader,
  ZipWriter,
  type Entry,
  type FileEntry
} from '@zip.js/zip.js/index-native.js';
import { NodeRandomAccessReader } from '../localization/nodeRandomAccessReader.js';

export type ArchiveFileSpec = {
  archiveName: string;
  sourcePath: string;
  sizeBytes: number;
};

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_STREAM_ARCHIVE_ENTRIES = 60_000;
const MAX_STREAM_ENTRY_BYTES = 1024 * 1024 * 1024; // 1 GiB per file
const MAX_STREAM_TOTAL_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB total archive budget

export function assertSafeArchiveEntryName(name: string): void {
  if (!name || name.includes('\0') || name.includes('\\') || name.includes(':')) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) throw new Error(`Unsafe archive path: ${name}`);
  const parts = trimmed.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part) || WINDOWS_RESERVED_NAME_RE.test(part))) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
}

export function resolveInside(rootDir: string, relativeName: string): string {
  assertSafeArchiveEntryName(relativeName);
  const root = path.resolve(rootDir);
  const target = path.resolve(rootDir, relativeName.replace(/\//g, path.sep));
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Unsafe restore path: ${relativeName}`);
  }
  return target;
}

export async function collectDirectoryFileSpecs(
  sourceDir: string,
  archivePrefix: string
): Promise<{ files: ArchiveFileSpec[]; fileCount: number; sizeBytes: number }> {
  const files: ArchiveFileSpec[] = [];
  let fileCount = 0;
  let sizeBytes = 0;
  const walk = async (dirPath: string, prefix: string): Promise<void> => {
    const dirents = await fs.readdir(dirPath, { withFileTypes: true });
    for (const dirent of dirents) {
      const sourcePath = path.join(dirPath, dirent.name);
      const archiveName = path.posix.join(prefix, dirent.name);
      assertSafeArchiveEntryName(archiveName);
      if (dirent.isSymbolicLink()) {
        throw new Error(`Unsafe symbolic link in backup source: ${sourcePath}`);
      }
      if (dirent.isDirectory()) {
        await walk(sourcePath, archiveName);
      } else if (dirent.isFile()) {
        const stat = await fs.lstat(sourcePath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error(`Unsafe backup entry source: ${sourcePath}`);
        }
        files.push({ archiveName, sourcePath, sizeBytes: stat.size });
        fileCount += 1;
        sizeBytes += stat.size;
      }
    }
  };
  await walk(sourceDir, archivePrefix);
  return { files, fileCount, sizeBytes };
}

export async function writeStreamingZip(
  backupPath: string,
  manifestJson: string,
  files: readonly ArchiveFileSpec[]
): Promise<void> {
  await fs.mkdir(path.dirname(backupPath), { recursive: true });
  const tempPath = `${backupPath}.tmp-${process.pid}-${randomUUID()}`;
  const fileStream = createWriteStream(tempPath, { flags: 'wx' });
  let streamError: unknown;
  fileStream.on('error', (error) => {
    streamError ??= error;
  });
  const totalSizeBytes =
    Buffer.byteLength(manifestJson, 'utf8') +
    files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const needsArchiveZip64 = totalSizeBytes >= 0xf000_0000 || files.length >= 65_000;
  try {
    const writer = new ZipWriter(Writable.toWeb(fileStream) as WritableStream<Uint8Array>, {
      useWebWorkers: false,
      zip64: needsArchiveZip64
    });
    await writer.add('manifest.json', new Uint8ArrayReader(Buffer.from(manifestJson, 'utf8')), {
      zip64: needsArchiveZip64
    });
    for (const file of files) {
      assertSafeArchiveEntryName(file.archiveName);
      await writer.add(
        file.archiveName,
        Readable.toWeb(createReadStream(file.sourcePath)) as ReadableStream<Uint8Array>,
        { zip64: needsArchiveZip64 || file.sizeBytes >= 0xf000_0000 }
      );
    }
    await writer.close();
    await finished(fileStream);
    if (streamError) throw streamError;
    await fs.rename(tempPath, backupPath);
  } catch (error) {
    fileStream.destroy();
    await finished(fileStream).catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writePlainStreamingZip(
  outputPath: string,
  files: readonly ArchiveFileSpec[]
): Promise<void> {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.tmp-${process.pid}-${randomUUID()}`;
  const fileStream = createWriteStream(tempPath, { flags: 'wx' });
  let streamError: unknown;
  fileStream.on('error', (error) => {
    streamError ??= error;
  });
  const totalSizeBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const needsArchiveZip64 = totalSizeBytes >= 0xf000_0000 || files.length >= 65_000;
  try {
    const writer = new ZipWriter(Writable.toWeb(fileStream) as WritableStream<Uint8Array>, {
      useWebWorkers: false,
      zip64: needsArchiveZip64
    });
    for (const file of files) {
      assertSafeArchiveEntryName(file.archiveName);
      await writer.add(
        file.archiveName,
        Readable.toWeb(createReadStream(file.sourcePath)) as ReadableStream<Uint8Array>,
        { zip64: needsArchiveZip64 || file.sizeBytes >= 0xf000_0000 }
      );
    }
    await writer.close();
    await finished(fileStream);
    if (streamError) throw streamError;
    await fs.rename(tempPath, outputPath);
  } catch (error) {
    fileStream.destroy();
    await finished(fileStream).catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function withBackupZipEntries<T>(
  backupPath: string,
  handler: (entries: readonly Entry[]) => Promise<T>
): Promise<T> {
  const archiveStat = await fs.lstat(backupPath);
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink()) {
    throw new Error(`Backup archive must be a regular file: ${backupPath}`);
  }
  const reader = new NodeRandomAccessReader(backupPath);
  const zip = new ZipReader(reader, {
    useWebWorkers: false,
    checkSignature: true,
    checkOverlappingEntry: true
  });
  try {
    await reader.init();
    const entries: Entry[] = [];
    const seen = new Set<string>();
    let declaredTotalBytes = 0;
    for await (const raw of zip.getEntriesGenerator()) {
      if (entries.length >= MAX_STREAM_ARCHIVE_ENTRIES) {
        throw new Error('Archive exceeds maximum entry count.');
      }
      assertSafeArchiveEntryName(raw.filename);
      const mode = ((raw.externalFileAttributes ?? 0) >>> 16) & 0xf000;
      if (mode === 0xa000) {
        throw new Error(`Unsafe symbolic link archive entry: ${raw.filename}`);
      }
      if (raw.encrypted) {
        throw new Error(`Encrypted backup entries are not supported: ${raw.filename}`);
      }
      if (!raw.directory) {
        if (![0, 8].includes(raw.compressionMethod)) {
          throw new Error(`Unsupported compression method in archive entry: ${raw.filename}`);
        }
        const entrySize = (raw as FileEntry).uncompressedSize ?? 0;
        if (entrySize > MAX_STREAM_ENTRY_BYTES) {
          throw new Error(`Archive entry exceeds size limit: ${raw.filename}`);
        }
        declaredTotalBytes += entrySize;
        if (declaredTotalBytes > MAX_STREAM_TOTAL_BYTES) {
          throw new Error('Archive total uncompressed size exceeds safety limit.');
        }
        const key = process.platform === 'win32' ? raw.filename.toLowerCase() : raw.filename;
        if (seen.has(key)) {
          throw new Error(`Duplicate archive entry: ${raw.filename}`);
        }
        seen.add(key);
      }
      entries.push(raw);
    }
    return await handler(entries);
  } finally {
    try {
      await zip.close();
    } finally {
      await reader.close();
    }
  }
}

export async function readZipEntryBuffer(entry: Entry, maxBytes = 1024 * 1024): Promise<Buffer> {
  if (entry.directory) {
    throw new Error(`Expected file entry instead of directory: ${entry.filename}`);
  }
  const fileEntry = entry as FileEntry;
  if (Number.isSafeInteger(fileEntry.uncompressedSize) && fileEntry.uncompressedSize > maxBytes) {
    throw new Error(`Archive entry exceeds size limit: ${entry.filename}`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  await fileEntry.getData(
    new WritableStream<Uint8Array>({
      write: async (chunk) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          throw new Error(`Archive entry exceeds size limit: ${entry.filename}`);
        }
        chunks.push(Buffer.from(chunk));
      }
    }),
    { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true }
  );
  return Buffer.concat(chunks, total);
}

export async function extractZipFileEntry(
  entry: Entry,
  targetFilePath: string,
  maxBytes = MAX_STREAM_ENTRY_BYTES
): Promise<void> {
  if (entry.directory) return;
  const fileEntry = entry as FileEntry;
  if (Number.isSafeInteger(fileEntry.uncompressedSize) && fileEntry.uncompressedSize > maxBytes) {
    throw new Error(`Archive entry exceeds size limit: ${entry.filename}`);
  }
  await fs.mkdir(path.dirname(targetFilePath), { recursive: true });
  const handle = await fs.open(targetFilePath, 'w');
  let writtenTotal = 0;
  try {
    await fileEntry.getData(
      new WritableStream<Uint8Array>({
        write: async (chunk) => {
          writtenTotal += chunk.byteLength;
          if (writtenTotal > maxBytes) {
            throw new Error(`Archive entry exceeds size limit: ${entry.filename}`);
          }
          let offset = 0;
          while (offset < chunk.byteLength) {
            const written = await handle.write(chunk, offset, chunk.byteLength - offset);
            if (!written.bytesWritten) throw new Error(`Failed writing extracted file: ${targetFilePath}`);
            offset += written.bytesWritten;
          }
        }
      }),
      { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true }
    );
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.rm(targetFilePath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
}

export async function commitStagedDirectory(options: {
  stagingDir: string;
  targetDir: string;
  overwrite: boolean;
  alreadyExistsError: string;
}): Promise<void> {
  const targetExists = await pathExists(options.targetDir);
  if (targetExists && !options.overwrite) {
    throw new Error(options.alreadyExistsError);
  }
  if (!targetExists) {
    await fs.rename(options.stagingDir, options.targetDir);
    return;
  }
  const backupOldDir = path.join(
    path.dirname(options.targetDir),
    `.restore-bak-${process.pid}-${randomUUID()}`
  );
  await fs.rename(options.targetDir, backupOldDir);
  try {
    await fs.rename(options.stagingDir, options.targetDir);
  } catch (error) {
    await fs.rename(backupOldDir, options.targetDir).catch(() => undefined);
    throw error;
  }
  await fs.rm(backupOldDir, { recursive: true, force: true }).catch(() => undefined);
}

export function createRestoreStagingPath(targetDir: string): string {
  return path.join(
    path.dirname(targetDir),
    `.restore-tmp-${process.pid}-${randomUUID()}`
  );
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function isSameNormalizedPath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
