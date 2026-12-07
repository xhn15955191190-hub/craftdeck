import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

export type ZipArchiveEntry = {
  name: string;
  data: Buffer;
};

const MAX_BACKUP_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_BACKUP_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_BACKUP_ENTRY_COUNT = 20_000;
const MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const WINDOWS_RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const crcTable = createCrc32Table();

export type ReadBackupArchiveOptions = {
  maxArchiveBytes?: number;
  maxEntryCount?: number;
  maxEntryBytes?: number;
  maxTotalUncompressedBytes?: number;
  entryNameFilter?: (name: string) => boolean;
};

export async function writeZipArchive(
  filePath: string,
  entries: ZipArchiveEntry[],
  options: { unsafeAllowEntryNamesForTesting?: boolean } = {}
): Promise<void> {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    if (!options.unsafeAllowEntryNamesForTesting) {
      assertSafeArchiveEntryName(entry.name);
    }
    const archiveName = options.unsafeAllowEntryNamesForTesting ? entry.name : normalizeArchiveName(entry.name);
    const name = Buffer.from(archiveName, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, name, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, name);

    offset += localHeader.length + name.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  await fs.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await fs.writeFile(filePath, Buffer.concat([...localParts, centralDirectory, end]));
}

export async function readBackupArchiveEntries(
  filePath: string,
  options: ReadBackupArchiveOptions = {}
): Promise<Map<string, Buffer>> {
  const maxArchiveBytes = options.maxArchiveBytes ?? MAX_BACKUP_ARCHIVE_BYTES;
  const maxEntryCount = options.maxEntryCount ?? MAX_BACKUP_ENTRY_COUNT;
  const maxEntryBytes = options.maxEntryBytes ?? MAX_BACKUP_ENTRY_BYTES;
  const maxTotalUncompressedBytes = options.maxTotalUncompressedBytes ?? MAX_BACKUP_TOTAL_UNCOMPRESSED_BYTES;

  const fileStat = await fs.lstat(filePath);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error('Backup archive must be a regular file.');
  }
  if (fileStat.size > maxArchiveBytes) {
    throw new Error('Backup archive exceeds maximum allowed size.');
  }
  const buffer = await fs.readFile(filePath);
  const endOffset = findEndOfCentralDirectory(buffer);
  const diskNumber = buffer.readUInt16LE(endOffset + 4);
  const centralDiskNumber = buffer.readUInt16LE(endOffset + 6);
  if (diskNumber !== 0 || centralDiskNumber !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }
  const totalEntries = buffer.readUInt16LE(endOffset + 10);
  if (totalEntries > maxEntryCount) {
    throw new Error('ZIP archive exceeds maximum entry count.');
  }
  const centralSize = buffer.readUInt32LE(endOffset + 12);
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  const centralEnd = centralOffset + centralSize;
  if (centralOffset > endOffset || centralEnd > endOffset) {
    throw new Error('Invalid ZIP central directory bounds.');
  }

  const entries = new Map<string, Buffer>();
  let cursor = centralOffset;
  let totalUncompressed = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralEnd) {
      throw new Error('Truncated ZIP central directory entry.');
    }
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory.');
    }
    const generalPurposeFlag = buffer.readUInt16LE(cursor + 8);
    if ((generalPurposeFlag & 0x0001) !== 0) {
      throw new Error('Encrypted ZIP entries are not supported.');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    if (method !== 0 && method !== 8) {
      throw new Error('Unsupported ZIP compression method.');
    }
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttributes = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > centralEnd) {
      throw new Error('Invalid ZIP central directory record length.');
    }
    if (((externalAttributes >>> 16) & 0xf000) === 0xa000) {
      throw new Error('Symbolic link ZIP entries are not supported.');
    }
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    assertSafeArchiveEntryName(name);
    if (entries.has(name)) {
      throw new Error(`Duplicate ZIP entry: ${name}`);
    }
    if (options.entryNameFilter && !options.entryNameFilter(name)) {
      cursor = recordEnd;
      continue;
    }
    if (uncompressedSize > maxEntryBytes || compressedSize > maxEntryBytes) {
      throw new Error('ZIP entry exceeds maximum allowed size.');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new Error('ZIP archive total uncompressed size exceeds safety limit.');
    }
    if (localOffset + 30 > centralOffset) {
      throw new Error('Invalid ZIP local file header offset.');
    }
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('Invalid ZIP local file header signature.');
    }

    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < localOffset + 30 || dataEnd > centralOffset) {
      throw new Error('Invalid ZIP entry data bounds.');
    }

    const compressed = Buffer.from(buffer.subarray(dataStart, dataEnd));
    const data = method === 8
      ? zlib.inflateRawSync(compressed, { maxOutputLength: Math.min(uncompressedSize, maxEntryBytes) })
      : compressed;
    if (data.length !== uncompressedSize) {
      throw new Error(`ZIP entry size mismatch: ${name}`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP entry CRC32 mismatch: ${name}`);
    }
    entries.set(name, data);
    cursor = recordEnd;
  }
  if (cursor !== centralEnd) {
    throw new Error('Truncated ZIP central directory.');
  }
  return entries;
}

function assertSafeArchiveEntryName(name: string): void {
  if (!name || name.includes('\0') || name.includes('\\') || name.includes(':')) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) throw new Error(`Unsafe archive path: ${name}`);
  const segments = trimmed.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || /[. ]$/.test(segment) || WINDOWS_RESERVED_SEGMENT_RE.test(segment))) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized !== trimmed || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
}

function normalizeArchiveName(name: string): string {
  assertSafeArchiveEntryName(name);
  return path.posix.normalize(name);
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) return index;
  }
  throw new Error('Invalid ZIP archive: missing end of central directory.');
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createCrc32Table(): number[] {
  const table: number[] = [];
  for (let index = 0; index < 256; index += 1) {
    let crc = index;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
    table[index] = crc >>> 0;
  }
  return table;
}
