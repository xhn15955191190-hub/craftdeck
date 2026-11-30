import { open as openNodeFile } from 'node:fs/promises';
import { Reader } from '@zip.js/zip.js/index-native.js';

export type NodeRandomAccessReaderErrorCode =
  | 'invalid_range'
  | 'range_out_of_bounds'
  | 'unexpected_eof'
  | 'reader_closed'
  | 'reader_not_initialized'
  | 'not_regular_file'
  | 'invalid_file_size'
  | 'reader_init_failed'
  | 'reader_read_failed';

export class NodeRandomAccessReaderError extends Error {
  readonly code: NodeRandomAccessReaderErrorCode;

  constructor(code: NodeRandomAccessReaderErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'NodeRandomAccessReaderError';
    this.code = code;
  }
}

export interface RandomAccessFileStat {
  size: number;
  isFile(): boolean;
}

export interface RandomAccessFileHandle {
  stat(): Promise<RandomAccessFileStat>;
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number
  ): Promise<{ bytesRead: number; buffer: Uint8Array }>;
  close(): Promise<void>;
}

export type OpenRandomAccessFile = (
  filePath: string,
  flags: 'r'
) => Promise<RandomAccessFileHandle>;

export interface NodeRandomAccessReaderOptions {
  openFile?: OpenRandomAccessFile;
}

const defaultOpenFile: OpenRandomAccessFile = async (filePath, flags) => {
  return openNodeFile(filePath, flags);
};

export class NodeRandomAccessReader extends Reader<void> {
  readonly #filePath: string;
  readonly #openFile: OpenRandomAccessFile;
  #handle: RandomAccessFileHandle | undefined;
  #closed = false;

  constructor(filePath: string, options: NodeRandomAccessReaderOptions = {}) {
    super(undefined);
    this.#filePath = filePath;
    this.#openFile = options.openFile ?? defaultOpenFile;
  }

  async init(): Promise<void> {
    if (this.#closed) {
      throw new NodeRandomAccessReaderError('reader_closed', 'Archive reader is closed.');
    }
    if (this.#handle) return;

    let handle: RandomAccessFileHandle | undefined;
    try {
      handle = await this.#openFile(this.#filePath, 'r');
      this.#handle = handle;
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new NodeRandomAccessReaderError(
          'not_regular_file',
          'Archive reader requires a regular file.'
        );
      }
      if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
        throw new NodeRandomAccessReaderError(
          'invalid_file_size',
          'Archive file size is not a safe integer.'
        );
      }
      this.size = stat.size;
      await super.init?.();
    } catch (error) {
      this.#handle = undefined;
      if (handle) {
        try {
          await handle.close();
        } catch {
          // Preserve the initialization failure.
        }
      }
      if (error instanceof NodeRandomAccessReaderError) throw error;
      throw new NodeRandomAccessReaderError(
        'reader_init_failed',
        'Archive reader initialization failed.',
        error
      );
    }
  }

  async readUint8Array(offset: number, length: number): Promise<Uint8Array> {
    if (this.#closed) {
      throw new NodeRandomAccessReaderError('reader_closed', 'Archive reader is closed.');
    }
    const handle = this.#handle;
    if (!handle) {
      throw new NodeRandomAccessReaderError(
        'reader_not_initialized',
        'Archive reader is not initialized.'
      );
    }
    assertSafeRange(offset, length);
    const end = offset + length;
    if (end > this.size) {
      throw new NodeRandomAccessReaderError(
        'range_out_of_bounds',
        'Requested archive range exceeds the file size.'
      );
    }

    const output = new Uint8Array(length);
    let totalRead = 0;
    try {
      while (totalRead < length) {
        const remaining = length - totalRead;
        const result = await handle.read(output, totalRead, remaining, offset + totalRead);
        if (!Number.isSafeInteger(result.bytesRead)
          || result.bytesRead < 0
          || result.bytesRead > remaining) {
          throw new NodeRandomAccessReaderError(
            'reader_read_failed',
            'Archive reader returned an invalid byte count.'
          );
        }
        if (result.bytesRead === 0) {
          throw new NodeRandomAccessReaderError(
            'unexpected_eof',
            'Archive ended before the requested range was read.'
          );
        }
        totalRead += result.bytesRead;
      }
      return output;
    } catch (error) {
      if (error instanceof NodeRandomAccessReaderError) throw error;
      throw new NodeRandomAccessReaderError(
        'reader_read_failed',
        'Archive range read failed.',
        error
      );
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const handle = this.#handle;
    this.#handle = undefined;
    if (handle) await handle.close();
  }
}

function assertSafeRange(offset: number, length: number): void {
  if (!Number.isSafeInteger(offset)
    || !Number.isSafeInteger(length)
    || offset < 0
    || length < 0
    || !Number.isSafeInteger(offset + length)) {
    throw new NodeRandomAccessReaderError(
      'invalid_range',
      'Archive read range must contain non-negative safe integers.'
    );
  }
}
