import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';

export type IntegrityExpectation = { sha1: string; size: number };
export type IntegrityResult = {
  ok: boolean;
  actualSha1: string;
  actualSize: number;
  reason?: string;
};

export async function verifyFileIntegrity(
  filePath: string,
  expected: IntegrityExpectation
): Promise<IntegrityResult> {
  const stat = await fsp.stat(filePath);
  const actualSha1 = await sha1File(filePath);
  const sizeMatches = stat.size === expected.size;
  const hashMatches = actualSha1.toLowerCase() === expected.sha1.toLowerCase();
  const reasons = [
    ...(sizeMatches ? [] : [`size 不匹配：期望 ${expected.size}，实际 ${stat.size}`]),
    ...(hashMatches ? [] : [`SHA-1 不匹配：期望 ${expected.sha1}，实际 ${actualSha1}`])
  ];
  return {
    ok: sizeMatches && hashMatches,
    actualSha1,
    actualSize: stat.size,
    reason: reasons.length ? reasons.join('；') : undefined
  };
}

async function sha1File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha1');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });
  return hash.digest('hex');
}
