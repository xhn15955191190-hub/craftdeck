import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { Readable, Transform, pipeline } from 'node:stream';
import { promisify } from 'node:util';

const pipelineAsync = promisify(pipeline);

export type SafeFetchBodyProgress = (bytes: number) => void;

/**
 * Pipe a fetch/undici Response body to a file using Node streams.
 * Prefer this over getReader()+createWriteStream/drain+cancel(): cancelling a
 * web body while the underlying undici parser is paused can trip undici#5360.
 */
export async function pipeResponseBodyToFile(
  body: ReadableStream<Uint8Array>,
  destPath: string,
  options: {
    signal?: AbortSignal;
    onBytes?: SafeFetchBodyProgress;
    maxBytes?: number;
    flags?: string;
    /** When true, delete destPath if the pipe fails (Temurin .part). Default false preserves resumable partials. */
    unlinkOnError?: boolean;
  } = {}
): Promise<number> {
  const { signal, onBytes, maxBytes, flags = 'w', unlinkOnError = false } = options;
  let bytes = 0;
  const nodeReadable = Readable.fromWeb(body as never, { signal });
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (typeof maxBytes === 'number' && bytes > maxBytes) {
        cb(new Error(`download exceeded maxBytes ${maxBytes}`));
        return;
      }
      try {
        onBytes?.(bytes);
      } catch (err) {
        cb(err as Error);
        return;
      }
      cb(null, chunk);
    }
  });
  const file = createWriteStream(destPath, { flags });
  try {
    await pipelineAsync(nodeReadable, counter, file);
  } catch (error) {
    if (unlinkOnError) {
      await unlink(destPath).catch(() => undefined);
    }
    // Prefer the AbortSignal reason (e.g. ContentError idle timeout) over a bare AbortError
    // from Readable.fromWeb / pipeline teardown.
    if (signal?.aborted && signal.reason instanceof Error) {
      throw signal.reason;
    }
    throw error;
  }
  return bytes;
}

/** Cancel an unused response body without leaving undici paused when possible. */
export async function discardResponseBody(body: ReadableStream<Uint8Array> | null | undefined): Promise<void> {
  if (!body) return;
  try {
    // Prefer cancel after locking is released; arrayBuffer consumes and completes the parser.
    await body.cancel();
  } catch {
    /* ignore */
  }
}
