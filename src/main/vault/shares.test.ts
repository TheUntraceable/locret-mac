import { createHash, randomBytes } from 'node:crypto';
import { combine } from 'shamir-secret-sharing';
import { describe, expect, it } from 'vitest';
import { RECOVERY_PRESETS } from '../../shared/types';
import { WORDS } from './bip39-english';
import { combineShares, encodeShare, readShare, readShares, SHARE_WORDS, type Share, splitSecret } from './shares';

const KIT = Buffer.from('a1b2c3d4', 'hex');
const words = (share: Share) => encodeShare(share).join(' ');

/** Every way to choose `k` of `items`, in order. */
function subsets<T>(items: T[], k: number): T[][] {
  if (k === 0) return [[]];
  return items.flatMap((item, index) => subsets(items.slice(index + 1), k - 1).map((rest) => [item, ...rest]));
}

async function freshSet(preset: { threshold: number; shares: number }, secret = randomBytes(32)) {
  const shares = await splitSecret(secret, KIT, preset);
  return { secret, texts: shares.map(words) };
}

describe('the word list', () => {
  it('is the BIP39 English list: 2048 unique lowercase words, sorted, unique in their first four letters', () => {
    expect(WORDS).toHaveLength(2048);
    expect(new Set(WORDS).size).toBe(2048);
    expect(WORDS.every((word) => /^[a-z]{3,8}$/.test(word))).toBe(true);
    expect([...WORDS].sort()).toEqual(WORDS);
    expect(new Set(WORDS.map((word) => word.slice(0, 4))).size).toBe(2048);
    // english.txt from bitcoin/bips, byte for byte.
    expect(
      createHash('sha256')
        .update(`${WORDS.join('\n')}\n`)
        .digest('hex'),
    ).toBe('2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda');
  });
});

describe('recovery shares', () => {
  it.each(RECOVERY_PRESETS.map((preset) => [preset.threshold, preset.shares, preset] as const))(
    '%i of %i: every subset of that many rebuilds the secret, and the words round-trip',
    async (threshold, count, preset) => {
      const { secret, texts } = await freshSet(preset);
      expect(texts).toHaveLength(count);
      for (const text of texts) expect(text.split(' ')).toHaveLength(SHARE_WORDS);
      const indices = texts.map((_, index) => index);
      for (const chosen of subsets(indices, threshold)) {
        const shares = readShares(
          chosen.map((index) => texts[index]),
          { kitId: KIT, threshold },
        );
        expect(shares.map((share) => share.number)).toEqual(chosen.map((index) => index + 1));
        expect((await combineShares(shares)).equals(secret)).toBe(true);
        expect(shares.every((share) => share.point.every((byte) => byte === 0))).toBe(true);
      }
    },
  );

  it('with one share fewer, refuses outright, and the polynomial through them gives a different secret', async () => {
    for (const preset of RECOVERY_PRESETS) {
      const { secret, texts } = await freshSet(preset);
      const fewer = texts.slice(0, preset.threshold - 1);
      expect(() => readShares(fewer, { kitId: KIT, threshold: preset.threshold })).toThrow(
        `This vault needs ${preset.threshold} shares to open; ${preset.threshold === 2 ? 'one was' : '2 were'} entered.`,
      );
      if (fewer.length < 2) continue;
      // Forced through the library anyway, k-1 points interpolate some other polynomial.
      const points = fewer.map((text, index) => Uint8Array.from(readShare(text, `share ${index}`).point));
      expect(Buffer.from(await combine(points)).equals(secret)).toBe(false);
    }
  });

  it('decodes a frozen share, so paper shares written today keep reading the same', () => {
    const share: Share = {
      version: 1,
      threshold: 2,
      number: 1,
      kitId: KIT,
      point: Buffer.from(Array.from({ length: 33 }, (_, i) => (i * 7 + 3) & 0xff)),
    };
    const frozen =
      'bamboo artist hole marble dizzy lunar dutch advance change have attract loyal never close kangaroo pulse inflict staff giraffe busy hawk spoil put fire school dinosaur rely right crucial brother current grunt holiday';
    expect(words(share)).toBe(frozen);
    const read = readShare(frozen, 'The share');
    expect(read).toMatchObject({ version: 1, threshold: 2, number: 1 });
    expect(read.kitId.equals(KIT)).toBe(true);
    expect(read.point.equals(share.point)).toBe(true);
  });

  it('combines a frozen 2-of-3 set, so a change of library cannot orphan written shares', async () => {
    const frozen = [
      'bamboo artist hole marble ecology ramp orbit sand sure insect broccoli certain this obvious virtual dignity ozone leader brief image ladder grid cloth evidence place phone humor stock quality edit surround useful exile',
      'bamboo bench hole marble embody north verify skull receive short mirror super ten ill tiny discover embody ice social faint flight jacket pretty cross clay trophy reopen engine exhibit adult milk enhance elbow',
      'bamboo brown hole marble employ already figure jungle lens pigeon village digital bomb perfect pottery tribe result mouse elevator virtual gap east uncover cause awful dry final drop device breeze head present yellow',
    ];
    const secret = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
    for (const pair of subsets(frozen, 2)) {
      expect((await combineShares(readShares(pair, { kitId: KIT, threshold: 2 }))).equals(secret)).toBe(true);
    }
  });

  it('reads words in any case, with numbering, commas and new lines, and by their first four letters', async () => {
    const { texts } = await freshSet({ threshold: 2, shares: 3 });
    const list = (texts[0] ?? '').split(' ');
    const messy = list
      .map(
        (word, index) => `${index + 1}. ${index % 2 ? word.toUpperCase() : word.slice(0, 4)}${index % 3 ? ',' : '\n'}`,
      )
      .join(' ');
    expect(readShare(messy, 'The share').number).toBe(1);
  });

  it('names the word that is not on the list, and its position', async () => {
    const { texts } = await freshSet({ threshold: 2, shares: 3 });
    const list = (texts[1] ?? '').split(' ');
    list[11] = 'zebraa';
    expect(() => readShares([texts[0], list.join(' ')], { kitId: KIT, threshold: 2 })).toThrow(
      'The second share: word 12, “zebraa”, isn’t one of the share words. Check it against your copy.',
    );
  });

  it('finds the one changed word by position, and two swapped neighbours', async () => {
    const { texts } = await freshSet({ threshold: 2, shares: 3 });
    const list = (texts[0] ?? '').split(' ');
    for (const position of [0, 9, 32]) {
      const changed = [...list];
      changed[position] = changed[position] === 'zoo' ? 'zone' : 'zoo';
      expect(() => readShares([changed.join(' '), texts[1]], { kitId: KIT, threshold: 2 })).toThrow(
        `The first share: word ${position + 1} doesn’t fit with the others. Check it against your copy.`,
      );
    }
    const swapped = [...list];
    [swapped[4], swapped[5]] = [list[5] ?? '', list[4] ?? ''];
    if (swapped[4] !== swapped[5]) {
      expect(() => readShare(swapped.join(' '), 'The share')).toThrow('The share: words 5 and 6 look swapped.');
    }
    const twice = [...list];
    twice[3] = twice[3] === 'zoo' ? 'zone' : 'zoo';
    twice[20] = twice[20] === 'zoo' ? 'zone' : 'zoo';
    expect(() => readShare(twice.join(' '), 'The share')).toThrow(/more than one word may be mistyped/);
  });

  it('refuses a share from another set, a duplicate, the wrong count and a newer format, each by name', async () => {
    const { texts } = await freshSet({ threshold: 2, shares: 3 });
    const other = (await splitSecret(randomBytes(32), Buffer.from('0badc0de', 'hex'), { threshold: 2, shares: 3 })).map(
      words,
    );
    const kit = { kitId: KIT, threshold: 2 };
    expect(() => readShares([texts[0], other[1]], kit)).toThrow(
      'The second share is from a different set: one that was replaced, or made for another vault.',
    );
    expect(() => readShares([other[0], texts[1]], kit)).toThrow(/^The first share is from a different set/);
    expect(() => readShares([texts[2], texts[2]], kit)).toThrow(
      'The second share is the same share as the first (share 3). Use another one.',
    );
    expect(() => readShares([texts[0], ''], kit)).toThrow('The second share is empty.');
    expect(() => readShares(texts, kit)).toThrow('This vault needs 2 shares; enter just 2.');
    expect(() => readShares([texts[0], (texts[1] ?? '').split(' ').slice(0, 30).join(' ')], kit)).toThrow(
      'The second share has 30 words; a share has 33.',
    );
    for (const hostile of [null, 'words', [1, 2], [texts[0], 'x'.repeat(5000)]]) {
      expect(() => readShares(hostile, kit)).toThrow('Shares are typed as words.');
    }

    // A version 2 share, framed and checked the same way: told apart from a typo.
    const share: Share = { version: 2, threshold: 2, number: 1, kitId: KIT, point: randomBytes(33) };
    expect(() => readShare(words(share), 'The first share')).toThrow(
      'The first share was made by a newer version of Locret. Update Locret to use it.',
    );
  });
});
