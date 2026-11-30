/**
 * Scaffolding-MC / Terracotta room codes: U/XXXX-XXXX-XXXX-XXXX
 *
 * Algorithm matches burningtnt/Terracotta `src/controller/rooms/scaffolding/room.rs`:
 * - Alphabet 0-9 A-H J-N P-Z (34 chars); I→1, O→0 when parsing
 * - 16 digits encode one little-endian base-34 u128 (leftmost digit = LSB)
 * - Value must be divisible by 7
 * Spec: https://github.com/Scaffolding-MC/Scaffolding-MC
 */

export const SCAFFOLDING_ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const RADIX = 34n;
const MOD = 7n;
const DIGIT_COUNT = 16;

export type ParsedInviteCode = {
  display: string;
  networkName: string;
  networkSecret: string;
  easytierNetworkName: string;
  easytierNetworkSecret: string;
  seed: bigint;
};

export type InviteCodeParseResult =
  | { ok: true; value: ParsedInviteCode }
  | { ok: false; reason: 'empty' | 'format' | 'alphabet' | 'checksum' };

function lookupChar(char: string): number | null {
  let ch = char.toUpperCase();
  if (ch === 'I') ch = '1';
  if (ch === 'O') ch = '0';
  const idx = SCAFFOLDING_ALPHABET.indexOf(ch);
  return idx >= 0 ? idx : null;
}

/** Decode 16 alphabet digits (no dashes) little-endian → bigint. */
export function decodeDigitsToSeed(digits16: string): bigint | null {
  if (digits16.length !== DIGIT_COUNT) return null;
  let value = 0n;
  let place = 1n;
  for (let i = 0; i < DIGIT_COUNT; i += 1) {
    const idx = lookupChar(digits16[i]!);
    if (idx == null) return null;
    value += BigInt(idx) * place;
    place *= RADIX;
  }
  return value;
}

export function isValidInviteSeed(seed: bigint): boolean {
  return seed % MOD === 0n;
}

function fromSeed(seed: bigint): ParsedInviteCode {
  let value = seed;
  let digits = '';
  for (let i = 0; i < DIGIT_COUNT; i += 1) {
    digits += SCAFFOLDING_ALPHABET[Number(value % RADIX)]!;
    value /= RADIX;
  }
  if (value !== 0n) throw new Error('INVITE_SEED_OVERFLOW');

  const networkName = `${digits.slice(0, 4)}-${digits.slice(4, 8)}`;
  const networkSecret = `${digits.slice(8, 12)}-${digits.slice(12, 16)}`;
  return {
    display: `U/${networkName}-${networkSecret}`,
    networkName,
    networkSecret,
    easytierNetworkName: `scaffolding-mc-${networkName}`,
    easytierNetworkSecret: networkSecret,
    seed
  };
}

function defaultRandom(n: number): Uint8Array {
  const out = new Uint8Array(n);
  const g = globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } };
  if (g.crypto?.getRandomValues) {
    g.crypto.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < n; i += 1) out[i] = Math.floor(Math.random() * 256);
  return out;
}

function randomSeedCandidate(randomBytes: (n: number) => Uint8Array): bigint {
  const bytes = randomBytes(16);
  let value = 0n;
  for (let i = 0; i < 16; i += 1) value = (value << 8n) | BigInt(bytes[i]!);
  const mod34_16 = 34n ** 16n;
  value %= mod34_16;
  return value - (value % MOD);
}

export function parseInviteCode(input: string): InviteCodeParseResult {
  if (!input || !input.trim()) return { ok: false, reason: 'empty' };
  const upper = input.trim().toUpperCase();
  const match = /U\/([0-9A-Z]{4})-([0-9A-Z]{4})-([0-9A-Z]{4})-([0-9A-Z]{4})/.exec(upper);
  if (!match) {
    // Tolerant: strip spaces/dashes and rebuild if 16 alphabet-ish chars
    const compact = upper.replace(/[\s_\-]/g, '').replace(/^U\/?/, '');
    if (!/^[0-9A-Z]{16}$/.test(compact)) return { ok: false, reason: 'format' };
    const rebuilt = `U/${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}`;
    return parseInviteCode(rebuilt);
  }

  const digits = `${match[1]}${match[2]}${match[3]}${match[4]}`;
  for (const ch of digits) {
    if (lookupChar(ch) == null) return { ok: false, reason: 'alphabet' };
  }
  const seed = decodeDigitsToSeed(digits);
  if (seed == null) return { ok: false, reason: 'alphabet' };
  if (!isValidInviteSeed(seed)) return { ok: false, reason: 'checksum' };
  return { ok: true, value: fromSeed(seed) };
}

export function generateInviteCode(randomBytes: (n: number) => Uint8Array = defaultRandom): ParsedInviteCode {
  return fromSeed(randomSeedCandidate(randomBytes));
}

/** Spec / README example (Scaffolding-MC). */
export const SCAFFOLDING_SPEC_EXAMPLE = 'U/YNZE-U61D-2206-HXRG';
/** Real Terracotta host log sample. */
export const TERRACOTTA_SAMPLE_CODE = 'U/1KB4-30GH-3U1K-9AVB';
