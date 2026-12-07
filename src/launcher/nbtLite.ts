import zlib from 'node:zlib';

export const NBT_TAG = {
  End: 0,
  Byte: 1,
  Short: 2,
  Int: 3,
  Long: 4,
  Float: 5,
  Double: 6,
  ByteArray: 7,
  String: 8,
  List: 9,
  Compound: 10,
  IntArray: 11,
  LongArray: 12
} as const;

export type NbtTagType = (typeof NBT_TAG)[keyof typeof NBT_TAG];

export type NbtValue =
  | { type: typeof NBT_TAG.Byte; value: number }
  | { type: typeof NBT_TAG.Short; value: number }
  | { type: typeof NBT_TAG.Int; value: number }
  | { type: typeof NBT_TAG.Long; value: bigint }
  | { type: typeof NBT_TAG.Float; value: number }
  | { type: typeof NBT_TAG.Double; value: number }
  | { type: typeof NBT_TAG.ByteArray; value: Buffer }
  | { type: typeof NBT_TAG.String; value: string }
  | { type: typeof NBT_TAG.List; itemType: NbtTagType; value: NbtValue[] }
  | { type: typeof NBT_TAG.Compound; value: Record<string, NbtValue> }
  | { type: typeof NBT_TAG.IntArray; value: number[] }
  | { type: typeof NBT_TAG.LongArray; value: bigint[] };

export type NbtCompound = Record<string, NbtValue>;

const MAX_NBT_BYTES = 16 * 1024 * 1024;
const MAX_DEPTH = 64;

function isGzip(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

export function encodeModifiedUtf8(s: string): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0x0001 && c <= 0x007f) {
      bytes.push(c);
    } else if (c > 0x07ff) {
      bytes.push(0xe0 | ((c >> 12) & 0x0f));
      bytes.push(0x80 | ((c >> 6) & 0x3f));
      bytes.push(0x80 | (c & 0x3f));
    } else {
      bytes.push(0xc0 | ((c >> 6) & 0x1f));
      bytes.push(0x80 | (c & 0x3f));
    }
  }
  return Buffer.from(bytes);
}

export function decodeModifiedUtf8(buf: Buffer, start: number, len: number): string {
  const end = start + len;
  const codeUnits: number[] = [];
  let i = start;
  while (i < end) {
    const b1 = buf[i++]!;
    if ((b1 & 0x80) === 0) {
      codeUnits.push(b1);
    } else if ((b1 & 0xe0) === 0xc0 && i < end) {
      const b2 = buf[i++]!;
      codeUnits.push(((b1 & 0x1f) << 6) | (b2 & 0x3f));
    } else if ((b1 & 0xf0) === 0xe0 && i + 1 < end) {
      const b2 = buf[i++]!;
      const b3 = buf[i++]!;
      codeUnits.push(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
    } else if ((b1 & 0xf8) === 0xf0 && i + 2 < end) {
      // Graceful fallback for non-MUTF-8 standard 4-byte UTF-8
      const b2 = buf[i++]!;
      const b3 = buf[i++]!;
      const b4 = buf[i++]!;
      const cp = ((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
      if (cp >= 0x10000 && cp <= 0x10ffff) {
        const u = cp - 0x10000;
        codeUnits.push(0xd800 | (u >> 10), 0xdc00 | (u & 0x3ff));
      } else {
        codeUnits.push(0xfffd);
      }
    } else {
      codeUnits.push(0xfffd);
    }
  }
  // Build in chunks to avoid call-stack limits on long strings
  let out = '';
  for (let offset = 0; offset < codeUnits.length; offset += 8192) {
    out += String.fromCharCode(...codeUnits.slice(offset, offset + 8192));
  }
  return out;
}

class NbtReader {
  private offset = 0;

  constructor(private readonly buf: Buffer) {}

  private ensure(bytes: number): void {
    if (this.offset + bytes > this.buf.length) {
      throw new Error('Unexpected end of NBT buffer');
    }
  }

  readUInt8(): number {
    this.ensure(1);
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readInt8(): number {
    this.ensure(1);
    const v = this.buf.readInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readUInt16(): number {
    this.ensure(2);
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt16(): number {
    this.ensure(2);
    const v = this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt32(): number {
    this.ensure(4);
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readBigInt64(): bigint {
    this.ensure(8);
    const v = this.buf.readBigInt64BE(this.offset);
    this.offset += 8;
    return v;
  }

  readFloat(): number {
    this.ensure(4);
    const v = this.buf.readFloatBE(this.offset);
    this.offset += 4;
    return v;
  }

  readDouble(): number {
    this.ensure(8);
    const v = this.buf.readDoubleBE(this.offset);
    this.offset += 8;
    return v;
  }

  readString(): string {
    const len = this.readUInt16();
    this.ensure(len);
    const s = decodeModifiedUtf8(this.buf, this.offset, len);
    this.offset += len;
    return s;
  }

  readPayload(tagType: NbtTagType, depth: number): NbtValue {
    if (depth > MAX_DEPTH) throw new Error('NBT nesting depth exceeded');
    switch (tagType) {
      case NBT_TAG.Byte:
        return { type: NBT_TAG.Byte, value: this.readInt8() };
      case NBT_TAG.Short:
        return { type: NBT_TAG.Short, value: this.readInt16() };
      case NBT_TAG.Int:
        return { type: NBT_TAG.Int, value: this.readInt32() };
      case NBT_TAG.Long:
        return { type: NBT_TAG.Long, value: this.readBigInt64() };
      case NBT_TAG.Float:
        return { type: NBT_TAG.Float, value: this.readFloat() };
      case NBT_TAG.Double:
        return { type: NBT_TAG.Double, value: this.readDouble() };
      case NBT_TAG.ByteArray: {
        const len = this.readInt32();
        if (len < 0 || len > MAX_NBT_BYTES) throw new Error('Invalid NBT ByteArray length');
        this.ensure(len);
        const slice = Buffer.from(this.buf.subarray(this.offset, this.offset + len));
        this.offset += len;
        return { type: NBT_TAG.ByteArray, value: slice };
      }
      case NBT_TAG.String:
        return { type: NBT_TAG.String, value: this.readString() };
      case NBT_TAG.List: {
        const itemType = this.readUInt8() as NbtTagType;
        const len = this.readInt32();
        if (len > 1_000_000) throw new Error('Invalid NBT List length');
        const safeLen = Math.max(0, len);
        const value: NbtValue[] = [];
        for (let i = 0; i < safeLen; i += 1) {
          value.push(this.readPayload(itemType, depth + 1));
        }
        return { type: NBT_TAG.List, itemType, value };
      }
      case NBT_TAG.Compound: {
        const map: NbtCompound = Object.create(null) as NbtCompound;
        while (true) {
          const childType = this.readUInt8() as NbtTagType;
          if (childType === NBT_TAG.End) break;
          const name = this.readString();
          map[name] = this.readPayload(childType, depth + 1);
        }
        return { type: NBT_TAG.Compound, value: map };
      }
      case NBT_TAG.IntArray: {
        const len = this.readInt32();
        if (len < 0 || len > 1_000_000) throw new Error('Invalid NBT IntArray length');
        const arr: number[] = [];
        for (let i = 0; i < len; i += 1) arr.push(this.readInt32());
        return { type: NBT_TAG.IntArray, value: arr };
      }
      case NBT_TAG.LongArray: {
        const len = this.readInt32();
        if (len < 0 || len > 1_000_000) throw new Error('Invalid NBT LongArray length');
        const arr: bigint[] = [];
        for (let i = 0; i < len; i += 1) arr.push(this.readBigInt64());
        return { type: NBT_TAG.LongArray, value: arr };
      }
      default:
        throw new Error(`Unknown NBT tag type: ${String(tagType)}`);
    }
  }
}

export function parseNbtBuffer(raw: Buffer): { name: string; root: NbtCompound } {
  const data = isGzip(raw)
    ? zlib.gunzipSync(raw, { maxOutputLength: MAX_NBT_BYTES })
    : raw;
  if (data.length > MAX_NBT_BYTES) {
    throw new Error('NBT file exceeds size limit');
  }
  const reader = new NbtReader(data);
  const rootType = reader.readUInt8() as NbtTagType;
  if (rootType !== NBT_TAG.Compound) {
    throw new Error('NBT root must be a Compound tag');
  }
  const name = reader.readString();
  const compound = reader.readPayload(NBT_TAG.Compound, 0);
  if (compound.type !== NBT_TAG.Compound) {
    throw new Error('NBT root payload mismatch');
  }
  return { name, root: compound.value };
}

class NbtWriter {
  private chunks: Buffer[] = [];

  writeUInt8(v: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeUInt8(v & 0xff, 0);
    this.chunks.push(b);
  }

  writeInt8(v: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeInt8(v, 0);
    this.chunks.push(b);
  }

  writeUInt16(v: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(v, 0);
    this.chunks.push(b);
  }

  writeInt16(v: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16BE(v, 0);
    this.chunks.push(b);
  }

  writeInt32(v: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(v, 0);
    this.chunks.push(b);
  }

  writeBigInt64(v: bigint): void {
    const b = Buffer.allocUnsafe(8);
    b.writeBigInt64BE(v, 0);
    this.chunks.push(b);
  }

  writeFloat(v: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatBE(v, 0);
    this.chunks.push(b);
  }

  writeDouble(v: number): void {
    const b = Buffer.allocUnsafe(8);
    b.writeDoubleBE(v, 0);
    this.chunks.push(b);
  }

  writeString(s: string): void {
    const strBuf = encodeModifiedUtf8(s);
    if (strBuf.length > 65535) throw new Error('NBT string too long');
    this.writeUInt16(strBuf.length);
    this.chunks.push(strBuf);
  }

  writePayload(val: NbtValue): void {
    switch (val.type) {
      case NBT_TAG.Byte:
        this.writeInt8(val.value);
        break;
      case NBT_TAG.Short:
        this.writeInt16(val.value);
        break;
      case NBT_TAG.Int:
        this.writeInt32(val.value);
        break;
      case NBT_TAG.Long:
        this.writeBigInt64(val.value);
        break;
      case NBT_TAG.Float:
        this.writeFloat(val.value);
        break;
      case NBT_TAG.Double:
        this.writeDouble(val.value);
        break;
      case NBT_TAG.ByteArray:
        this.writeInt32(val.value.length);
        this.chunks.push(val.value);
        break;
      case NBT_TAG.String:
        this.writeString(val.value);
        break;
      case NBT_TAG.List:
        this.writeUInt8(val.itemType);
        this.writeInt32(val.value.length);
        for (const item of val.value) {
          this.writePayload(item);
        }
        break;
      case NBT_TAG.Compound:
        for (const [key, child] of Object.entries(val.value)) {
          this.writeUInt8(child.type);
          this.writeString(key);
          this.writePayload(child);
        }
        this.writeUInt8(NBT_TAG.End);
        break;
      case NBT_TAG.IntArray:
        this.writeInt32(val.value.length);
        for (const n of val.value) this.writeInt32(n);
        break;
      case NBT_TAG.LongArray:
        this.writeInt32(val.value.length);
        for (const n of val.value) this.writeBigInt64(n);
        break;
    }
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

export function serializeNbtCompound(root: NbtCompound, options?: { name?: string; gzip?: boolean }): Buffer {
  const writer = new NbtWriter();
  writer.writeUInt8(NBT_TAG.Compound);
  writer.writeString(options?.name ?? '');
  writer.writePayload({ type: NBT_TAG.Compound, value: root });
  const raw = writer.toBuffer();
  return options?.gzip ? zlib.gzipSync(raw) : raw;
}

export function getNbtCompound(map: NbtCompound | undefined, key: string): NbtCompound | undefined {
  const entry = map?.[key];
  return entry?.type === NBT_TAG.Compound ? entry.value : undefined;
}

export function getNbtString(map: NbtCompound | undefined, key: string): string | undefined {
  const entry = map?.[key];
  return entry?.type === NBT_TAG.String ? entry.value : undefined;
}

export function getNbtNumber(map: NbtCompound | undefined, key: string): number | undefined {
  const entry = map?.[key];
  if (!entry) return undefined;
  if (
    entry.type === NBT_TAG.Byte
    || entry.type === NBT_TAG.Short
    || entry.type === NBT_TAG.Int
    || entry.type === NBT_TAG.Float
    || entry.type === NBT_TAG.Double
  ) {
    return entry.value;
  }
  return undefined;
}

export function getNbtLongString(map: NbtCompound | undefined, key: string): string | undefined {
  const entry = map?.[key];
  if (!entry) return undefined;
  if (entry.type === NBT_TAG.Long) return entry.value.toString();
  if (entry.type === NBT_TAG.Int) return String(entry.value);
  return undefined;
}
