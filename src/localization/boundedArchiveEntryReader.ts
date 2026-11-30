import type { FileEntry } from '@zip.js/zip.js/index-native.js';

export type ArchiveEntryReadErrorCode =
  | 'oversized_entry'
  | 'encrypted_archive_entry'
  | 'unsupported_archive_feature'
  | 'invalid_archive_metadata'
  | 'invalid_utf8'
  | 'read_error';

export class ArchiveEntryReadError extends Error {
  readonly code: ArchiveEntryReadErrorCode;

  constructor(code: ArchiveEntryReadErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ArchiveEntryReadError';
    this.code = code;
  }
}

export interface BoundedArchiveEntryReadOptions {
  maxBytes: number;
  signal?: AbortSignal;
  /** Only for metadata readers that separately reject replacement characters in identity fields. */
  utf8Mode?: 'strict' | 'replace';
}

export interface BoundedArchiveEntryReadResult {
  bytes: Uint8Array;
  text: string;
  byteLength: number;
}

const supportedCompressionMethods = new Set([0, 8]);

export async function readBoundedArchiveEntry(
  entry: FileEntry,
  options: BoundedArchiveEntryReadOptions
): Promise<BoundedArchiveEntryReadResult> {
  assertSafeLimit(options.maxBytes);
  assertReadableEntry(entry, options.maxBytes);

  const abortController = new AbortController();
  const forwardAbort = () => abortController.abort(options.signal?.reason);
  if (options.signal?.aborted) forwardAbort();
  else options.signal?.addEventListener('abort', forwardAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let actualBytes = 0;
  let limitError: ArchiveEntryReadError | undefined;
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      const nextSize = actualBytes + bytes.byteLength;
      if (!Number.isSafeInteger(nextSize) || nextSize > options.maxBytes) {
        limitError = new ArchiveEntryReadError(
          'oversized_entry',
          'Archive entry output exceeded the configured byte limit.'
        );
        abortController.abort(limitError);
        throw limitError;
      }
      chunks.push(bytes.slice());
      actualBytes = nextSize;
    }
  });

  try {
    await entry.getData(writable, {
      checkSignature: true,
      checkOverlappingEntry: true,
      signal: abortController.signal,
      useWebWorkers: false
    });
  } catch (error) {
    if (limitError) throw limitError;
    if (error instanceof ArchiveEntryReadError) throw error;
    throw new ArchiveEntryReadError('read_error', 'Archive entry read failed.', error);
  } finally {
    options.signal?.removeEventListener('abort', forwardAbort);
  }

  const bytes = concatenateChunks(chunks, actualBytes);
  try {
    return {
      bytes,
      text: new TextDecoder('utf-8', { fatal: options.utf8Mode !== 'replace' }).decode(bytes),
      byteLength: actualBytes
    };
  } catch (error) {
    throw new ArchiveEntryReadError(
      'invalid_utf8',
      'Archive entry is not valid UTF-8.',
      error
    );
  }
}

function assertSafeLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new ArchiveEntryReadError(
      'invalid_archive_metadata',
      'Archive entry byte limit must be a non-negative safe integer.'
    );
  }
}

function assertReadableEntry(entry: FileEntry, maxBytes: number): void {
  if (entry.directory) {
    throw new ArchiveEntryReadError(
      'unsupported_archive_feature',
      'Directory entries cannot be read as language files.'
    );
  }
  if (entry.encrypted) {
    throw new ArchiveEntryReadError(
      'encrypted_archive_entry',
      'Encrypted archive entries are not supported.'
    );
  }
  if (!supportedCompressionMethods.has(entry.compressionMethod)) {
    throw new ArchiveEntryReadError(
      'unsupported_archive_feature',
      'Archive entry compression method is not supported.'
    );
  }
  for (const size of [entry.compressedSize, entry.uncompressedSize]) {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new ArchiveEntryReadError(
        'invalid_archive_metadata',
        'Archive entry size metadata is not a non-negative safe integer.'
      );
    }
  }
  if (entry.uncompressedSize > maxBytes) {
    throw new ArchiveEntryReadError(
      'oversized_entry',
      'Archive entry declared size exceeds the configured byte limit.'
    );
  }
}

function concatenateChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
