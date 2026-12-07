import fs from 'node:fs/promises';
import path from 'node:path';
import { ZipReader, type FileEntry } from '@zip.js/zip.js/index-native.js';
import { NodeRandomAccessReader } from '../localization/nodeRandomAccessReader.js';
import type { ParsedMinecraftVersion } from './launcherSchemas.js';
import { isNonSymlinkRealpathEquivalent } from './pathSecurity.js';

class NativeReader extends NodeRandomAccessReader {
  private readBytes = 0;
  override async readUint8Array(offset: number, length: number) {
    this.readBytes += length;
    if (length > 8 * 1024 * 1024 || this.readBytes > 128 * 1024 * 1024) throw new Error('NATIVE_ARCHIVE_READ_LIMIT');
    return super.readUint8Array(offset, length);
  }
}

/** Only into a fresh launcher-owned temporary directory; never extracts into a user's game directory. */
export async function extractVersionNatives(options: {
  minecraftRoot: string; version: ParsedMinecraftVersion; destination: string; signal?: AbortSignal;
}): Promise<string[]> {
  const destination = path.resolve(options.destination);
  const stat = await fs.lstat(destination);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.readdir(destination)).length) throw new Error('NATIVE_DESTINATION_NOT_EMPTY');
  const written: string[] = [];
  const writtenSet = new Set<string>();
  let outputBytes = 0;
  let count = 0;
  for (const archive of options.version.nativeArchives ?? []) {
    options.signal?.throwIfAborted();
    const seenInArchive = new Set<string>();
    const root = path.resolve(options.minecraftRoot, 'libraries');
    const source = path.resolve(root, archive.path);
    if (!isChild(root, source)) throw new Error('NATIVE_ARCHIVE_PATH_INVALID');
    const sourceStat = await fs.lstat(source);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || !(await isNonSymlinkRealpathEquivalent(source, await fs.realpath(source)))) throw new Error('NATIVE_ARCHIVE_NOT_REGULAR');
    const reader = new NativeReader(source);
    const zip = new ZipReader(reader, { useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true, signal: options.signal });
    try {
      await reader.init();
      for await (const raw of zip.getEntriesGenerator()) {
        options.signal?.throwIfAborted();
        if (++count > 20000) throw new Error('NATIVE_ARCHIVE_ENTRY_LIMIT');
        const name = raw.filename;
        if (name.includes('\\') || name.startsWith('/') || name.split('/').some(part => part === '..' || part === '.') || /[\u0000-\u001f<>:"|?*]/.test(name)) throw new Error('NATIVE_ENTRY_PATH_INVALID');
        const mode = ((raw.externalFileAttributes ?? 0) >>> 16) & 0xf000;
        if (mode === 0xa000) throw new Error('NATIVE_ENTRY_LINK_REJECTED');
        if (raw.directory || name.startsWith('META-INF/') || archive.exclude.some(prefix => name.startsWith(prefix))) continue;
        if (!/\.(?:dll|so(?:\.\d+)*|dylib|jnilib)$/i.test(name)) continue;
        const entry = raw as FileEntry;
        if (entry.encrypted || ![0, 8].includes(entry.compressionMethod) || !Number.isSafeInteger(entry.uncompressedSize)
          || entry.uncompressedSize < 0 || entry.uncompressedSize > 64 * 1024 * 1024) throw new Error('NATIVE_ENTRY_UNSUPPORTED');
        const target = path.resolve(destination, ...name.split('/'));
        if (!isChild(destination, target)) throw new Error('NATIVE_ENTRY_PATH_INVALID');
        const key = process.platform === 'win32' ? target.toLowerCase() : target;
        if (seenInArchive.has(key)) throw new Error('NATIVE_ENTRY_DUPLICATE');
        seenInArchive.add(key);
        await fs.mkdir(path.dirname(target), { recursive: true });
        const file = await fs.open(target, 'w');
        let entryBytes = 0;
        try {
          await entry.getData(new WritableStream<Uint8Array>({ write: async chunk => {
            outputBytes += chunk.byteLength; entryBytes += chunk.byteLength;
            if (outputBytes > 256 * 1024 * 1024 || entryBytes > 64 * 1024 * 1024) throw new Error('NATIVE_OUTPUT_LIMIT');
            let offset = 0;
            while (offset < chunk.byteLength) {
              const result = await file.write(chunk, offset, chunk.byteLength - offset);
              if (!result.bytesWritten) throw new Error('NATIVE_WRITE_FAILED');
              offset += result.bytesWritten;
            }
          } }), { signal: options.signal, useWebWorkers: false, checkSignature: true, checkOverlappingEntry: true });
        } finally { await file.close(); }
        if (!writtenSet.has(key)) {
          writtenSet.add(key);
          written.push(target);
        }
      }
    } finally { try { await zip.close(); } finally { await reader.close(); } }
  }
  return written;
}
function isChild(root: string, target: string) {
  const relative = path.relative(root, target);
  return Boolean(relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function samePath(left: string, right: string) { return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right; }
