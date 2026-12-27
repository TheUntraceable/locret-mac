import { describe, expect, it } from 'vitest';
import { ciSlack } from '../../shared/test/ci-slack';
import {
  CHUNK_MAX_BYTES,
  CHUNK_TARGET_BYTES,
  chunkText,
  clip,
  distinctiveTerms,
  ftsQuery,
  headAndTail,
  highlightRanges,
  plainText,
  queryTerms,
  snippet,
} from './text';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

describe('plain text', () => {
  it('strips Markdown syntax and keeps what a reader sees', () => {
    const markdown = [
      '# Lisbon **plan**',
      '',
      '> Quoted _advice_ with `inline code` and a [link](https://example.com) and ![a photo](x.png).',
      '',
      '- first item',
      '1. numbered ~~old~~ item',
      '- [x] done task',
      '',
      '```ts',
      'const snake_case_name = 2 * 3;',
      '```',
      '',
      '| Day | Plan |',
      '| --- | :--: |',
      '| 1 | Alfama |',
      '',
      '---',
      'Math $x^2$ and an escaped \\*star\\* and <b>bold</b> html, snake_case_word stays.',
    ].join('\n');
    expect(plainText(markdown)).toBe(
      [
        'Lisbon plan',
        '',
        'Quoted advice with inline code and a link and a photo.',
        '',
        'first item',
        'numbered old item',
        'done task',
        '',
        'const snake_case_name = 2 * 3;',
        '',
        'Day Plan',
        '1 Alfama',
        '',
        'Math x^2 and an escaped *star* and bold html, snake_case_word stays.',
      ].join('\n'),
    );
  });

  it.each(['*a_ ', '__a ', '![', '[a](', '~~a ', '<a ', '|   '])('is not held up by a long line of %j', (unit) => {
    // Three to nine seconds each, before long lines were taken in pieces.
    const started = performance.now();
    plainText(unit.repeat(100_000 / unit.length));
    plainText(`${' '.repeat(100_000)}a`);
    expect(performance.now() - started).toBeLessThan(ciSlack(1_500));
  });

  it('loses nothing where it cuts a long line', () => {
    const words = Array.from({ length: 3_000 }, (_, index) => `word${index}`);
    expect(plainText(words.map((word) => `**${word}**`).join(' '))).toBe(words.join(' '));
    expect(plainText('字'.repeat(10_000))).toBe('字'.repeat(10_000));
  });
});

describe('chunking', () => {
  it('keeps a short message whole', () => {
    expect(chunkText('Just one line.')).toEqual(['Just one line.']);
    expect(chunkText('')).toEqual([]);
  });

  it('cuts long text between sentences near the target size, never over the maximum, losing nothing', () => {
    const sentences = Array.from({ length: 60 }, (_, index) => `Sentence number ${index} says something useful.`);
    const text = `${sentences.slice(0, 30).join(' ')}\n\n${sentences.slice(30).join(' ')}`;
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(bytes(chunk)).toBeLessThanOrEqual(CHUNK_TARGET_BYTES);
      expect(chunk).toMatch(/^Sentence number \d+ .*useful\.$/s);
    }
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(text.replace(/\s+/g, ' '));
  });

  it('cuts a run with no sentence breaks between words, and a run with no spaces anywhere', () => {
    const words = 'word '.repeat(1000).trim();
    for (const chunk of chunkText(words)) expect(bytes(chunk)).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
    const blob = 'x'.repeat(5000);
    const pieces = chunkText(blob);
    expect(pieces.join('')).toBe(blob);
    for (const chunk of pieces) expect(bytes(chunk)).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
  });

  it('measures in bytes, so multi-byte scripts make smaller chunks that still fit the embedder', () => {
    const japanese = '東京で美味しいラーメンを食べました。'.repeat(200);
    const chunks = chunkText(japanese);
    for (const chunk of chunks) expect(bytes(chunk)).toBeLessThanOrEqual(CHUNK_TARGET_BYTES);
    expect(chunks.join('')).toBe(japanese);
    const emoji = '🙂'.repeat(1000);
    for (const chunk of chunkText(emoji)) {
      expect(bytes(chunk)).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
      expect(chunk).not.toMatch(/�/);
    }
  });

  it('keeps the head and tail of a long query within the byte limit', () => {
    const text = `Question start ${'filler '.repeat(2000)} question end?`;
    const short = headAndTail(text, 1800);
    expect(bytes(short)).toBeLessThanOrEqual(1800);
    expect(short.startsWith('Question start')).toBe(true);
    expect(short.endsWith('question end?')).toBe(true);
    expect(headAndTail('short', 1800)).toBe('short');
  });
});

describe('query terms and FTS expressions', () => {
  it('keeps only words, folded, deduplicated and capped', () => {
    expect(queryTerms('Café "São" NEAR(x) -y *z AND OR (( ')).toEqual([
      'cafe',
      'sao',
      'near',
      'x',
      'y',
      'z',
      'and',
      'or',
    ]);
    expect(queryTerms('a a a')).toEqual(['a']);
    expect(queryTerms(' "*()- ')).toEqual([]);
    expect(queryTerms('w '.repeat(5000) + Array.from({ length: 30 }, (_, i) => `t${i}`).join(' '))).toEqual(['w']);
    expect(queryTerms(Array.from({ length: 30 }, (_, i) => `t${i}`).join(' '))).toHaveLength(12);
  });

  it('keeps for any-word matching only words that are neither common nor very short', () => {
    expect(distinctiveTerms(queryTerms('Tomatoes at the HOME of my gran'))).toEqual(['tomatoes', 'gran']);
    expect(distinctiveTerms(queryTerms('what is the time at home'))).toEqual([]);
    expect(distinctiveTerms(['sourdough', 'starter'])).toEqual(['sourdough', 'starter']);
  });

  it('quotes every term as a prefix', () => {
    expect(ftsQuery(['near', 'x'], 'all')).toBe('"near"* "x"*');
    expect(ftsQuery(['a', 'b'], 'any')).toBe('"a"* OR "b"*');
  });
});

describe('snippets', () => {
  const text =
    'We talked about many things before getting to the point. After a long detour through the weather and the ' +
    'football, the plan for **Lisbon** in May finally came up, with a day in Sintra and a night in Alfama, and ' +
    'then we went on to discuss other things for quite a while longer than anyone expected.';

  it('centres on the first match, cuts at words with ellipses, and marks every matching word', () => {
    const { snippet: line, highlights } = snippet(plainText(text), ['lisb', 'sintra']);
    expect(line.startsWith('…')).toBe(true);
    expect(line.endsWith('…')).toBe(true);
    expect(line.length).toBeLessThanOrEqual(182);
    expect(line).not.toContain('**');
    expect(highlights.map(([start, end]) => line.slice(start, end))).toEqual(['Lisbon', 'Sintra']);
  });

  it('starts at the beginning when nothing matches, and highlights accented words by their folded form', () => {
    expect(snippet('Short and sweet.', []).snippet).toBe('Short and sweet.');
    const accented = snippet('Coffee at the Café São Jorge', ['cafe', 'sao']);
    expect(accented.highlights.map(([start, end]) => accented.snippet.slice(start, end))).toEqual(['Café', 'São']);
    expect(highlightRanges('nothing', [])).toEqual([]);
  });

  it('clips to a length at a word boundary', () => {
    expect(clip('one two three four', 100)).toBe('one two three four');
    expect(clip('one two three four', 12)).toBe('one two…');
  });
});
