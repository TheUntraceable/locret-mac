import { seeded } from './random.js';

/** Speech's shape: syllables of uneven length and loudness, gathered into words, with breaths between. */
export function syllables() {
  const random = seeded(2405);
  const list = [];
  let at = 0.08;
  while (at < 2.2) {
    const count = 1 + Math.floor(random() * 3);
    for (let i = 0; i < count; i++) {
      const length = 0.09 + random() * 0.14;
      list.push({ at, length, peak: 0.55 + 0.45 * random() });
      at += length + 0.015;
    }
    at += random() < 0.2 ? 0.22 + random() * 0.15 : 0.04 + random() * 0.06;
  }
  return list;
}
