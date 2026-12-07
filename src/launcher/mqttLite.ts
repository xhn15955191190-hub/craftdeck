/**
 * Zero-dependency MQTT 3.1.1 binary packet encoder/decoder for WebSocket signaling.
 * Browser & Node compatible (uses Uint8Array + TextEncoder/TextDecoder only).
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const MQTT_PACKET = {
  CONNECT: 1,
  CONNACK: 2,
  PUBLISH: 3,
  SUBSCRIBE: 8,
  SUBACK: 9,
  PINGREQ: 12,
  PINGRESP: 13,
  DISCONNECT: 14
} as const;

export type DecodedMqttPacket = {
  type: number;
  topic?: string;
  payload?: string;
  returnCode?: number;
};

function encodeRemainingLength(len: number): number[] {
  const bytes: number[] = [];
  let x = len;
  do {
    let encoded = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return bytes;
}

function encodeUtf8String(value: string): Uint8Array {
  const raw = textEncoder.encode(value);
  const out = new Uint8Array(2 + raw.length);
  out[0] = (raw.length >> 8) & 0xff;
  out[1] = raw.length & 0xff;
  out.set(raw, 2);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function encodeMqttConnect(clientId: string, keepAliveSec = 30): Uint8Array {
  const protoName = encodeUtf8String('MQTT');
  const varHeader = concatBytes([
    protoName,
    new Uint8Array([
      0x04, // Protocol Level 4 (MQTT 3.1.1)
      0x02, // Clean Session
      (keepAliveSec >> 8) & 0xff,
      keepAliveSec & 0xff
    ])
  ]);
  const payload = encodeUtf8String(clientId);
  const body = concatBytes([varHeader, payload]);
  const remLen = new Uint8Array(encodeRemainingLength(body.length));
  return concatBytes([new Uint8Array([0x10]), remLen, body]);
}

export function encodeMqttSubscribe(packetId: number, topic: string): Uint8Array {
  const varHeader = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicBytes = encodeUtf8String(topic);
  const body = concatBytes([varHeader, topicBytes, new Uint8Array([0x00])]); // QoS 0
  const remLen = new Uint8Array(encodeRemainingLength(body.length));
  return concatBytes([new Uint8Array([0x82]), remLen, body]);
}

export function encodeMqttPublish(topic: string, payloadUtf8: string): Uint8Array {
  const topicBytes = encodeUtf8String(topic);
  const payloadBytes = textEncoder.encode(payloadUtf8);
  const body = concatBytes([topicBytes, payloadBytes]);
  const remLen = new Uint8Array(encodeRemainingLength(body.length));
  return concatBytes([new Uint8Array([0x30]), remLen, body]); // QoS 0
}

export function encodeMqttPingReq(): Uint8Array {
  return new Uint8Array([0xc0, 0x00]);
}

export function decodeMqttPackets(buffer: Uint8Array): {
  packets: DecodedMqttPacket[];
  remaining: Uint8Array;
} {
  const packets: DecodedMqttPacket[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) break;
    const header = buffer[offset]!;
    const type = (header >> 4) & 0x0f;
    const qos = (header >> 1) & 0x03;

    let multiplier = 1;
    let remLen = 0;
    let lenBytes = 0;
    let incomplete = false;

    for (let i = 1; i <= 4; i += 1) {
      if (offset + i >= buffer.length) {
        incomplete = true;
        break;
      }
      const digit = buffer[offset + i]!;
      remLen += (digit & 0x7f) * multiplier;
      lenBytes += 1;
      if ((digit & 0x80) === 0) break;
      multiplier *= 128;
    }
    if (incomplete) break;

    const frameStart = offset + 1 + lenBytes;
    const frameEnd = frameStart + remLen;
    if (frameEnd > buffer.length) break;

    if (type === MQTT_PACKET.PUBLISH && remLen >= 2) {
      const topicLen = (buffer[frameStart]! << 8) | buffer[frameStart + 1]!;
      const topicStart = frameStart + 2;
      const topicEnd = topicStart + topicLen;
      if (topicEnd <= frameEnd) {
        const topic = textDecoder.decode(buffer.subarray(topicStart, topicEnd));
        const payloadStart = topicEnd + (qos > 0 ? 2 : 0);
        const payload = payloadStart <= frameEnd
          ? textDecoder.decode(buffer.subarray(payloadStart, frameEnd))
          : '';
        packets.push({ type, topic, payload });
      }
    } else if (type === MQTT_PACKET.CONNACK && remLen >= 2) {
      packets.push({ type, returnCode: buffer[frameStart + 1] });
    } else if (type === MQTT_PACKET.SUBACK && remLen >= 3) {
      packets.push({ type, returnCode: buffer[frameStart + 2] });
    } else {
      packets.push({ type });
    }

    offset = frameEnd;
  }

  return {
    packets,
    remaining: offset < buffer.length ? buffer.slice(offset) : new Uint8Array(0)
  };
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateShortVoiceRoomCode(length = 6): string {
  const bytes = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += ROOM_ALPHABET[bytes[i]! % ROOM_ALPHABET.length];
  }
  return out;
}

export async function deriveVoiceTopicKey(roomCode: string): Promise<string> {
  const normalized = roomCode.trim().toUpperCase();
  const input = textEncoder.encode(`craftdeck-voice-v1:${normalized}`);
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const hashBuf = await globalThis.crypto.subtle.digest('SHA-256', input);
    const bytes = new Uint8Array(hashBuf);
    return Array.from(bytes.slice(0, 16))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Deterministic non-crypto fallback for bare environments
  let h1 = 0x811c9dc5;
  for (const b of input) {
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0');
}
