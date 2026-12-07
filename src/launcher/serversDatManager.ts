import fs from 'node:fs/promises';
import path from 'node:path';
import {
  NBT_TAG,
  getNbtString,
  parseNbtBuffer,
  serializeNbtCompound,
  type NbtCompound,
  type NbtValue
} from './nbtLite.js';
import { parseServerAddressInput, type FavoriteServer } from './serverListManager.js';

export type ServersDatEntry = {
  name: string;
  ip: string;
  host: string;
  port: number;
};

export async function readInstanceServersDat(gameDir: string): Promise<ServersDatEntry[]> {
  const filePath = path.join(gameDir, 'servers.dat');
  const raw = await fs.readFile(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!raw || raw.length === 0) return [];

  const parsed = parseNbtBuffer(raw);
  const listTag = parsed.root.servers;
  if (!listTag || listTag.type !== NBT_TAG.List) return [];

  const entries: ServersDatEntry[] = [];
  for (const item of listTag.value) {
    if (item.type !== NBT_TAG.Compound) continue;
    const ip = getNbtString(item.value, 'ip')?.trim();
    if (!ip) continue;
    const name = getNbtString(item.value, 'name')?.trim() || ip;
    try {
      const addr = parseServerAddressInput(ip);
      entries.push({ name, ip, host: addr.host, port: addr.port });
    } catch {
      /* skip malformed address */
    }
  }
  return entries;
}

export async function syncFavoriteServersToInstance(options: {
  gameDir: string;
  favorites: readonly FavoriteServer[];
}): Promise<{ addedCount: number; totalCount: number; serversDatPath: string }> {
  const filePath = path.join(options.gameDir, 'servers.dat');
  let existingItems: NbtValue[] = [];

  const existingRaw = await fs.readFile(filePath).catch(() => null);
  if (existingRaw && existingRaw.length > 0) {
    // Always preserve a safety backup BEFORE attempting to parse existing servers.dat
    const bakPath = `${filePath}.bak`;
    const bakExists = await fs.access(bakPath).then(() => true).catch(() => false);
    if (!bakExists) {
      await fs.writeFile(bakPath, existingRaw).catch(() => undefined);
    }
    let parsed: ReturnType<typeof parseNbtBuffer>;
    try {
      parsed = parseNbtBuffer(existingRaw);
    } catch {
      throw new Error('现有 servers.dat 无法解析或超出大小限制，已中止同步以保护原有服务器列表');
    }
    const listTag = parsed.root.servers;
    if (listTag?.type === NBT_TAG.List) {
      existingItems = [...listTag.value];
    }
  }

  const seenIps = new Set<string>();
  for (const item of existingItems) {
    if (item.type !== NBT_TAG.Compound) continue;
    const ip = getNbtString(item.value, 'ip')?.trim().toLowerCase();
    if (ip) seenIps.add(ip);
  }

  let addedCount = 0;
  for (const fav of options.favorites) {
    const ip = fav.port === 25565 ? fav.host : `${fav.host}:${fav.port}`;
    const key = ip.toLowerCase();
    if (seenIps.has(key)) continue;
    seenIps.add(key);
    const compound: NbtCompound = {
      name: { type: NBT_TAG.String, value: fav.name || fav.host },
      ip: { type: NBT_TAG.String, value: ip }
    };
    existingItems.push({ type: NBT_TAG.Compound, value: compound });
    addedCount += 1;
  }

  const outBuf = serializeNbtCompound({
    servers: {
      type: NBT_TAG.List,
      itemType: existingItems.length > 0 ? NBT_TAG.Compound : NBT_TAG.End,
      value: existingItems
    }
  });
  await fs.mkdir(options.gameDir, { recursive: true });
  const tmpPath = `${filePath}.craftdeck-tmp-${Date.now()}`;
  try {
    await fs.writeFile(tmpPath, outBuf);
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }

  return {
    addedCount,
    totalCount: existingItems.length,
    serversDatPath: filePath
  };
}
