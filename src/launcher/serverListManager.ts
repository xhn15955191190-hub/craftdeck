import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const favoriteServerSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  host: z.string().min(1).max(255),
  port: z.coerce.number().int().min(1).max(65535).default(25565),
  preferredVersionId: z.string().max(160).optional(),
  createdAt: z.string().optional()
});

export type FavoriteServer = z.infer<typeof favoriteServerSchema>;

const serverStoreSchema = z.object({
  servers: z.array(favoriteServerSchema).max(100).default([])
});

export type ServerPingResult = {
  online: boolean;
  host: string;
  port: number;
  latencyMs?: number;
  motd?: string;
  versionName?: string;
  playersOnline?: number;
  playersMax?: number;
  error?: string;
};

export async function readFavoriteServers(storePath: string): Promise<FavoriteServer[]> {
  try {
    const raw = await fs.readFile(storePath, 'utf8');
    return serverStoreSchema.parse(JSON.parse(raw)).servers;
  } catch {
    return [];
  }
}

export async function saveFavoriteServers(storePath: string, servers: FavoriteServer[]): Promise<FavoriteServer[]> {
  const clean = serverStoreSchema.parse({ servers }).servers;
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  const temp = `${storePath}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify({ servers: clean }, null, 2)}\n`, 'utf8');
  await fs.rename(temp, storePath);
  return clean;
}

export function parseServerAddressInput(rawAddress: string): { host: string; port: number } {
  const trimmed = rawAddress.trim().replace(/^minecraft:\/\//i, '');
  if (!trimmed || /[\s/\\]/.test(trimmed)) {
    throw new Error('服务器地址格式无效');
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  if (bracketed) {
    const port = bracketed[2] ? Number(bracketed[2]) : 25565;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('服务器端口无效');
    return { host: bracketed[1]!, port };
  }
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > 0 && trimmed.indexOf(':') === lastColon) {
    const host = trimmed.slice(0, lastColon).trim();
    const port = Number(trimmed.slice(lastColon + 1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('服务器地址或端口无效');
    return { host, port };
  }
  return { host: trimmed, port: 25565 };
}

export async function upsertFavoriteServer(
  storePath: string,
  input: { id?: string; name: string; address: string; preferredVersionId?: string }
): Promise<FavoriteServer[]> {
  const name = input.name.trim();
  if (!name) throw new Error('请填写服务器名称');
  const { host, port } = parseServerAddressInput(input.address);
  const current = await readFavoriteServers(storePath);
  const id = input.id?.trim() || randomUUID();
  const entry: FavoriteServer = favoriteServerSchema.parse({
    id,
    name: name.slice(0, 80),
    host,
    port,
    ...(input.preferredVersionId?.trim() ? { preferredVersionId: input.preferredVersionId.trim() } : {}),
    createdAt: new Date().toISOString()
  });
  const idx = current.findIndex((s) => s.id === id);
  const next = idx >= 0 ? current.map((s, i) => (i === idx ? entry : s)) : [entry, ...current];
  return saveFavoriteServers(storePath, next);
}

export async function removeFavoriteServer(storePath: string, id: string): Promise<FavoriteServer[]> {
  const current = await readFavoriteServers(storePath);
  return saveFavoriteServers(storePath, current.filter((s) => s.id !== id));
}

function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let part = v & 0x7f;
    v >>>= 7;
    if (v !== 0) part |= 0x80;
    bytes.push(part);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buf: Buffer, offset: number): { value: number; nextOffset: number } | null {
  let numRead = 0;
  let result = 0;
  while (offset + numRead < buf.length) {
    const byte = buf[offset + numRead]!;
    result |= (byte & 0x7f) << (7 * numRead);
    numRead += 1;
    if (numRead > 5) throw new Error('VarInt too large');
    if ((byte & 0x80) === 0) return { value: result, nextOffset: offset + numRead };
  }
  return null;
}

function packet(packetId: number, payload: Buffer): Buffer {
  const body = Buffer.concat([encodeVarInt(packetId), payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function extractMotdText(description: unknown): string {
  if (typeof description === 'string') return description.replace(/§[0-9a-fk-or]/gi, '').trim();
  if (!description || typeof description !== 'object') return '';
  const obj = description as { text?: unknown; extra?: unknown[] };
  const parts: string[] = [];
  if (typeof obj.text === 'string') parts.push(obj.text);
  if (Array.isArray(obj.extra)) {
    for (const child of obj.extra) parts.push(extractMotdText(child));
  }
  return parts.join('').replace(/§[0-9a-fk-or]/gi, '').replace(/\s+/g, ' ').trim();
}

/** Real Minecraft Server List Ping (SLP 1.7+ protocol) over TCP with bounded timeout. */
export function pingMinecraftServer(host: string, port = 25565, timeoutMs = 3_500): Promise<ServerPingResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let buffer = Buffer.alloc(0);
    const socket = net.createConnection({ host, port });

    const done = (result: ServerPingResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => done({ online: false, host, port, error: '连接超时' }));
    socket.once('error', (err) => done({ online: false, host, port, error: err.message || '无法连接' }));

    socket.once('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);
      const handshakePayload = Buffer.concat([
        encodeVarInt(765), // protocol 1.20.4+ universal SLP handshake
        encodeVarInt(hostBuf.length),
        hostBuf,
        portBuf,
        encodeVarInt(1) // next state: status
      ]);
      socket.write(Buffer.concat([packet(0x00, handshakePayload), packet(0x00, Buffer.alloc(0))]));
    });

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 512 * 1024) {
        done({ online: false, host, port, error: '服务器响应过大' });
        return;
      }
      try {
        const lenInfo = decodeVarInt(buffer, 0);
        if (!lenInfo) return;
        const packetEnd = lenInfo.nextOffset + lenInfo.value;
        if (buffer.length < packetEnd) return;
        const idInfo = decodeVarInt(buffer, lenInfo.nextOffset);
        if (!idInfo || idInfo.value !== 0x00) {
          done({ online: false, host, port, error: '服务器协议响应无效' });
          return;
        }
        const strLenInfo = decodeVarInt(buffer, idInfo.nextOffset);
        if (!strLenInfo) return;
        const jsonText = buffer.subarray(strLenInfo.nextOffset, strLenInfo.nextOffset + strLenInfo.value).toString('utf8');
        const parsed = JSON.parse(jsonText) as {
          version?: { name?: string };
          players?: { online?: number; max?: number };
          description?: unknown;
        };
        done({
          online: true,
          host,
          port,
          latencyMs: Math.max(1, Date.now() - startedAt),
          motd: extractMotdText(parsed.description).slice(0, 140),
          versionName: typeof parsed.version?.name === 'string' ? parsed.version.name.slice(0, 60) : undefined,
          playersOnline: typeof parsed.players?.online === 'number' ? parsed.players.online : undefined,
          playersMax: typeof parsed.players?.max === 'number' ? parsed.players.max : undefined
        });
      } catch {
        done({ online: false, host, port, error: '无法解析服务器状态' });
      }
    });
  });
}
