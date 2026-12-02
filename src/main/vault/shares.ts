import { createHash, timingSafeEqual } from 'node:crypto';
import { combine, split } from 'shamir-secret-sharing';
import { AppError } from '../errors';
import { WORDS } from './bip39-english';

/*
 * A recovery share: 33 words from the BIP39 English list, 11 bits each, most significant bit first.
 *
 *   bits      field
 *   0-3       format version (1)
 *   4-7       threshold: how many shares of the set rebuild the secret (2-15)
 *   8-15      share number, as printed: "Share 2 of 3"
 *   16-47     kit id: the same on every share of a set, and in vault.recovery
 *   48-303    the Shamir share: each of the secret's 32 bytes is the constant term of its own random
 *             polynomial of degree threshold-1 over GF(2^8); these are their values at x
 *   304-311   x, distinct and non-zero within a set (shamir-secret-sharing's layout: values, then x)
 *   312-362   check: the first 51 bits of SHA-256("locret/recovery-share\0" ‖ bits 0-311)
 *
 * The version sits in the first word and the check is made the same way in every version, so a share
 * from a newer Locret is told apart from a mistyped one. The check only catches typing; what proves a set
 * is the key pair the rebuilt secret derives, which must equal the one in vault.recovery.
 */
export const SHARE_VERSION = 1;
export const SHARE_WORDS = 33;
export const SECRET_BYTES = 32;
export const KIT_ID_BYTES = 4;
const MAX_THRESHOLD = 15;
const WORD_BITS = 11;
const PAYLOAD_BYTES = 2 + KIT_ID_BYTES + SECRET_BYTES + 1;
const FRAME_BYTES = Math.ceil((SHARE_WORDS * WORD_BITS) / 8);
// The bits of the last byte past the last word.
const FRAME_TAIL_MASK = (0xff << (FRAME_BYTES * 8 - SHARE_WORDS * WORD_BITS)) & 0xff;
const CHECK_LABEL = Buffer.from('locret/recovery-share\0');
const MAX_SHARE_CHARS = 2000;

export interface Share {
  version: number;
  threshold: number;
  number: number;
  kitId: Buffer;
  /** The 32 values, then x. */
  point: Buffer;
}

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
const ordinal = (index: number) => ORDINALS[index] ?? `${index + 1}th`;

const BY_WORD = new Map(WORDS.map((word, index) => [word, index]));
// The list's first four letters are unique, so they alone name a word, as BIP39 intends.
const BY_PREFIX = new Map(WORDS.map((word, index) => [word.slice(0, 4), index]));

function problem(message: string): AppError {
  return new AppError('invalid-request', message);
}

/** Splits `secret` into `shares` shares, any `threshold` of which rebuild it. The caller zeroes the points. */
export async function splitSecret(
  secret: Buffer,
  kitId: Buffer,
  preset: { threshold: number; shares: number },
): Promise<Share[]> {
  // The library checks for a plain Uint8Array, which a Buffer is not.
  const plain = Uint8Array.from(secret);
  try {
    const points = await split(plain, preset.shares, preset.threshold);
    return points.map((point, index) => {
      const share = {
        version: SHARE_VERSION,
        threshold: preset.threshold,
        number: index + 1,
        kitId,
        point: Buffer.from(point),
      };
      point.fill(0);
      return share;
    });
  } finally {
    plain.fill(0);
  }
}

/** Rebuilds the secret from shares already checked by readShares; zeroes their points. The caller zeroes it. */
export async function combineShares(shares: Share[]): Promise<Buffer> {
  const points = shares.map((share) => Uint8Array.from(share.point));
  for (const share of shares) share.point.fill(0);
  try {
    const rebuilt = await combine(points);
    const secret = Buffer.alloc(SECRET_BYTES);
    secret.set(rebuilt);
    rebuilt.fill(0);
    return secret;
  } finally {
    for (const point of points) point.fill(0);
  }
}

export function encodeShare(share: Share): string[] {
  const payload = Buffer.alloc(PAYLOAD_BYTES);
  payload.writeUInt8((share.version << 4) | share.threshold, 0);
  payload.writeUInt8(share.number, 1);
  share.kitId.copy(payload, 2);
  share.point.copy(payload, 2 + KIT_ID_BYTES);
  const framed = frame(payload);
  payload.fill(0);
  const words = Array.from({ length: SHARE_WORDS }, (_, position) => WORDS[readWord(framed, position)] ?? '');
  framed.fill(0);
  return words;
}

/** SHA-256 of the share's fields, to recognise it again without keeping it. */
export function shareDigest(share: Share): Buffer {
  return createHash('sha256')
    .update(Buffer.from([share.version, share.threshold, share.number]))
    .update(share.kitId)
    .update(share.point)
    .digest();
}

export function sameDigest(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * One share as typed or pasted: words separated by spaces, commas or new lines, any case, numbered
 * ("1.", "12)") or not, and any word's first four letters standing for it. `name` starts each message.
 */
export function readShare(text: string, name: string): Share {
  const tokens = ordered(
    text
      .normalize('NFKC')
      .toLowerCase()
      .split(/[\s,;]+/),
  );
  if (tokens.length === 0) throw problem(`${name} is empty.`);
  const indices = tokens.map((token, position) => {
    const index = wordIndex(token);
    if (index === undefined) {
      const shown = token.length > 16 ? `${token.slice(0, 16)}…` : token;
      throw problem(
        `${name}: word ${position + 1}, “${shown}”, isn’t one of the share words. Check it against your copy.`,
      );
    }
    return index;
  });
  const version = (indices[0] ?? 0) >> (WORD_BITS - 4);
  if (indices.length !== SHARE_WORDS) {
    if (version > SHARE_VERSION) throw newer(name);
    throw problem(
      `${name} has ${indices.length} ${indices.length === 1 ? 'word' : 'words'}; a share has ${SHARE_WORDS}.`,
    );
  }
  const framed = Buffer.alloc(FRAME_BYTES);
  indices.forEach((index, position) => {
    writeWord(framed, position, index);
  });
  try {
    if (!checks(framed)) throw problem(mistyped(framed, name));
    if (version > SHARE_VERSION) throw newer(name);
    const threshold = framed.readUInt8(0) & 0x0f;
    const number = framed.readUInt8(1);
    const point = Buffer.from(framed.subarray(2 + KIT_ID_BYTES, PAYLOAD_BYTES));
    if (version !== SHARE_VERSION || threshold < 2 || number < 1 || point.readUInt8(SECRET_BYTES) === 0) {
      point.fill(0);
      throw problem(`${name} isn’t a Locret recovery share.`);
    }
    return { version, threshold, number, kitId: Buffer.from(framed.subarray(2, 2 + KIT_ID_BYTES)), point };
  } finally {
    framed.fill(0);
  }
}

/**
 * Exactly `threshold` shares of the set `kit` names, each once. The input comes from the renderer, so it
 * is checked here to the last field. The caller zeroes the points (combineShares does).
 */
export function readShares(input: unknown, kit: { kitId: Buffer; threshold: number }): Share[] {
  const valid =
    Array.isArray(input) &&
    input.length <= MAX_THRESHOLD &&
    input.every((text) => typeof text === 'string' && text.length <= MAX_SHARE_CHARS);
  if (!valid) throw problem('Shares are typed as words.');
  const texts = input as string[];
  if (texts.length !== kit.threshold) {
    throw problem(
      texts.length < kit.threshold
        ? `This vault needs ${kit.threshold} shares to open; ${texts.length === 1 ? 'one was' : `${texts.length} were`} entered.`
        : `This vault needs ${kit.threshold} shares; enter just ${kit.threshold}.`,
    );
  }
  const shares: Share[] = [];
  try {
    for (const [index, text] of texts.entries()) {
      const name = `The ${ordinal(index)} share`;
      const share = readShare(text, name);
      shares.push(share);
      if (!share.kitId.equals(kit.kitId) || share.threshold !== kit.threshold) {
        throw problem(`${name} is from a different set: one that was replaced, or made for another vault.`);
      }
      const earlier = shares.findIndex(
        (other) =>
          other !== share &&
          (other.number === share.number ||
            other.point.readUInt8(SECRET_BYTES) === share.point.readUInt8(SECRET_BYTES)),
      );
      if (earlier !== -1) {
        throw problem(`${name} is the same share as the ${ordinal(earlier)} (share ${share.number}). Use another one.`);
      }
    }
    return shares;
  } catch (error) {
    for (const share of shares) share.point.fill(0);
    throw error;
  }
}

/**
 * The words without their numbering. When every word has its own number, as when the saved file's grid
 * (numbered down its columns) is pasted row by row, the numbers set the order.
 */
function ordered(tokens: string[]): string[] {
  const numbered: { number: number | null; word: string }[] = [];
  let number: number | null = null;
  for (const token of tokens) {
    if (token === '') continue;
    const numbering = /^(\d+)[.):]?$/.exec(token);
    if (numbering) number = Number(numbering[1]);
    else {
      numbered.push({ number, word: token });
      number = null;
    }
  }
  const positions = numbered.map((entry) => entry.number);
  const placed = positions.every((position) => position !== null) && new Set(positions).size === positions.length;
  if (placed) numbered.sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  return numbered.map((entry) => entry.word);
}

function wordIndex(token: string): number | undefined {
  const exact = BY_WORD.get(token);
  if (exact !== undefined || token.length < 4) return exact;
  const byPrefix = BY_PREFIX.get(token.slice(0, 4));
  return byPrefix !== undefined && WORDS[byPrefix]?.startsWith(token) ? byPrefix : undefined;
}

function newer(name: string): AppError {
  return problem(`${name} was made by a newer version of Locret. Update Locret to use it.`);
}

/** The payload with its check appended, padded to whole bytes with zero bits. */
function frame(payload: Buffer): Buffer {
  const framed = Buffer.alloc(FRAME_BYTES);
  payload.copy(framed);
  const digest = createHash('sha256').update(CHECK_LABEL).update(payload).digest();
  digest.copy(framed, PAYLOAD_BYTES);
  digest.fill(0);
  framed.writeUInt8(framed.readUInt8(FRAME_BYTES - 1) & FRAME_TAIL_MASK, FRAME_BYTES - 1);
  return framed;
}

function checks(framed: Buffer): boolean {
  const expected = frame(framed.subarray(0, PAYLOAD_BYTES));
  const same = timingSafeEqual(expected, framed);
  expected.fill(0);
  return same;
}

/**
 * Names the word to look at when one substitution, or one swap of neighbours, makes the check pass: at
 * most 33 × 2047 + 32 checks, a fraction of a second, and only after a share has failed. A wrong guess
 * needs 51 bits to line up by chance.
 */
function mistyped(framed: Buffer, name: string): string {
  const trial = Buffer.alloc(FRAME_BYTES);
  try {
    const original = Array.from({ length: SHARE_WORDS }, (_, position) => readWord(framed, position));
    const fits = new Set<number>();
    for (let position = 0; position < SHARE_WORDS; position++) {
      framed.copy(trial);
      for (let index = 0; index < WORDS.length; index++) {
        if (index === original[position]) continue;
        writeWord(trial, position, index);
        if (checks(trial)) fits.add(position);
      }
    }
    if (fits.size === 1) {
      const [position = 0] = fits;
      return `${name}: word ${position + 1} doesn’t fit with the others. Check it against your copy.`;
    }
    for (let position = 0; position + 1 < SHARE_WORDS && fits.size === 0; position++) {
      framed.copy(trial);
      writeWord(trial, position, original[position + 1] ?? 0);
      writeWord(trial, position + 1, original[position] ?? 0);
      if (checks(trial)) return `${name}: words ${position + 1} and ${position + 2} look swapped.`;
    }
    return `${name} doesn’t check out: more than one word may be mistyped. Check each against your copy.`;
  } finally {
    trial.fill(0);
  }
}

function readWord(bytes: Buffer, position: number): number {
  let value = 0;
  for (let bit = position * WORD_BITS; bit < (position + 1) * WORD_BITS; bit++) {
    value = (value << 1) | ((bytes.readUInt8(bit >> 3) >> (7 - (bit & 7))) & 1);
  }
  return value;
}

function writeWord(bytes: Buffer, position: number, value: number): void {
  for (let offset = 0; offset < WORD_BITS; offset++) {
    const bit = position * WORD_BITS + offset;
    const mask = 0x80 >> (bit & 7);
    const byte = bytes.readUInt8(bit >> 3);
    const set = (value >> (WORD_BITS - 1 - offset)) & 1;
    bytes.writeUInt8(set ? byte | mask : byte & ~mask & 0xff, bit >> 3);
  }
}
