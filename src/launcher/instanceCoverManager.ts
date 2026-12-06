import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_COVER_BYTES = 8 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function safeCoverKey(versionId: string): string {
  const clean = versionId.trim().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 96);
  if (!clean) throw new Error('versionId 无效');
  return clean;
}

function detectImageType(buf: Buffer): { ext: '.png' | '.jpg' | '.webp'; mime: string } | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  return null;
}

const KNOWN_EXTS = ['.png', '.jpg', '.webp'] as const;

export async function saveInstanceCover(options: {
  coversDir: string;
  versionId: string;
  sourceImagePath: string;
}): Promise<{ coverPath: string; dataUrl: string }> {
  const stat = await fs.stat(options.sourceImagePath);
  if (!stat.isFile() || stat.size > MAX_COVER_BYTES) {
    throw new Error('封面图片不能超过 8 MB');
  }
  const buf = await fs.readFile(options.sourceImagePath);
  const detected = detectImageType(buf);
  if (!detected) {
    throw new Error('仅支持 PNG、JPG 或 WEBP 格式图片');
  }
  const key = safeCoverKey(options.versionId);
  await fs.mkdir(options.coversDir, { recursive: true });
  for (const ext of KNOWN_EXTS) {
    if (ext !== detected.ext) {
      await fs.rm(path.join(options.coversDir, `${key}${ext}`), { force: true }).catch(() => undefined);
    }
  }
  const dest = path.join(options.coversDir, `${key}${detected.ext}`);
  await fs.writeFile(dest, buf);
  return {
    coverPath: dest,
    dataUrl: `data:${detected.mime};base64,${buf.toString('base64')}`
  };
}

export async function readInstanceCoverDataUrl(options: {
  coversDir: string;
  versionId: string;
}): Promise<string | undefined> {
  const key = safeCoverKey(options.versionId);
  for (const ext of KNOWN_EXTS) {
    const filePath = path.join(options.coversDir, `${key}${ext}`);
    const buf = await fs.readFile(filePath).catch(() => null);
    if (!buf) continue;
    const detected = detectImageType(buf);
    if (!detected) continue;
    return `data:${detected.mime};base64,${buf.toString('base64')}`;
  }
  return undefined;
}

export async function readAllInstanceCoverDataUrls(options: {
  coversDir: string;
  versionIds: string[];
}): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  await Promise.all(
    options.versionIds.map(async (versionId) => {
      try {
        const dataUrl = await readInstanceCoverDataUrl({ coversDir: options.coversDir, versionId });
        if (dataUrl) result[versionId] = dataUrl;
      } catch {
        /* ignore invalid id */
      }
    })
  );
  return result;
}

export async function clearInstanceCover(options: {
  coversDir: string;
  versionId: string;
}): Promise<void> {
  const key = safeCoverKey(options.versionId);
  for (const ext of KNOWN_EXTS) {
    await fs.rm(path.join(options.coversDir, `${key}${ext}`), { force: true }).catch(() => undefined);
  }
}
