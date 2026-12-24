/**
 * Sizes are UTF-8 bytes: a token is never less than a byte, so a chunk can never overflow the embedder's
 * 2048-token context whatever the script. 700 bytes is about 150-200 tokens of English (a third as many
 * CJK characters, at a similar token count): small enough that a chunk is about one point, so a hit is
 * precise and a chunk can be quoted whole as a recall snippet.
 */
export const CHUNK_TARGET_BYTES = 700;
export const CHUNK_MAX_BYTES = 1000;
/** Search looks at the start of a long query only; nobody types more into a search box. */
const QUERY_MAX_CHARS = 256;
const QUERY_MAX_TERMS = 12;
const SNIPPET_CHARS = 180;
const SNIPPET_LEAD = 60;

const WORD = /[\p{L}\p{N}\p{M}]+/gu;

/**
 * Markdown as the plain text a person reads: syntax gone, code and link text kept. Line structure stays
 * (paragraphs separate chunks); whitespace inside lines is collapsed.
 */
export function plainText(markdown: string): string {
  const lines: string[] = [];
  let fence: string | null = null;
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const fenceMark = /^\s*(`{3,}|~{3,}|\$\$)/.exec(raw)?.[1];
    if (fenceMark) {
      if (fence === null) fence = fenceMark;
      else if (fenceMark.startsWith(fence[0] ?? '') && fenceMark.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) {
      lines.push(raw.trim());
      continue;
    }
    // Collapsed first: some of what follows takes time in the square of a run of spaces.
    let line = raw.replace(/\s+/g, ' ');
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      lines.push('');
      continue;
    }
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) continue;
    line = line
      .replace(/^\s*(>\s?)+/, '')
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*([-*+]|\d{1,9}[.)])\s+(\[[ xX]\]\s+)?/, '');
    if (line.includes('|'))
      line = line
        .replace(/^\s*\|/, '')
        .replace(/\|\s*$/, '')
        .replace(/\s*\|\s*/g, '  ');
    lines.push(inlinePieces(line).map(inline).join('').replace(/\s+/g, ' ').trim());
  }
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Longer than any paragraph someone writes. Finding a pair to an opening mark looks through the rest of the line,
 * so without a limit one line of `*a_ ` or `![` in a reply would hold main for seconds when it is indexed.
 */
const INLINE_MAX_CHARS = 4000;

function inlinePieces(line: string): string[] {
  if (line.length <= INLINE_MAX_CHARS) return [line];
  const out: string[] = [];
  let start = 0;
  while (line.length - start > INLINE_MAX_CHARS) {
    const space = line.lastIndexOf(' ', start + INLINE_MAX_CHARS - 1);
    const end = space > start ? space + 1 : start + INLINE_MAX_CHARS;
    out.push(line.slice(start, end));
    start = end;
  }
  out.push(line.slice(start));
  return out;
}

function inline(line: string): string {
  // Code spans are taken out first so nothing inside them is read as emphasis or links; escaped characters
  // are hidden in the Private Use Area until emphasis is gone, so `\\*` stays a literal star.
  return line
    .split(/(`+)([^`]|[^`].*?[^`])\1/)
    .map((part, index) => {
      if (index % 3 === 2) return part.trim();
      if (index % 3 === 1) return '';
      return part
        .replace(/\\([\\`*_{}[\]()#+\-.!|~<>$])/g, (_, char: string) =>
          String.fromCharCode(0xe000 + char.charCodeAt(0)),
        )
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
        .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
        .replace(/<\/?[a-zA-Z][\w-]*(\s[^<>]*)?\/?>/g, ' ')
        .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
        .replace(/(^|[^\w*])\*(?=\S)(.+?)(?<=\S)\*(?!\*)/g, '$1$2')
        .replace(/(^|[^\w])_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1$2')
        .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1')
        .replace(/\$(?=\S)([^$]+?)(?<=\S)\$/g, '$1')
        .replace(/[\ue000-\ue07f]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xe000));
    })
    .join('');
}

/**
 * Plain text in pieces of about CHUNK_TARGET_BYTES, never more than CHUNK_MAX_BYTES, cut between
 * paragraphs, else between sentences, else between words. No overlap: cuts fall on sentence
 * boundaries, so nothing is split mid-thought, and overlap would cost a sixth more vectors.
 */
export function chunkText(text: string): string[] {
  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    const chunk = current.trim();
    if (chunk) chunks.push(chunk);
    current = '';
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    if (current.trim()) current += '\n';
    for (const sentence of paragraph.match(SENTENCE) ?? []) {
      for (const piece of pieces(sentence)) {
        if (current.trim() && bytes(current) + bytes(piece) > CHUNK_TARGET_BYTES) flush();
        current += piece;
      }
    }
  }
  flush();
  return chunks;
}

/**
 * A sentence with the space after it: up to a full stop, question or exclamation mark followed by a space
 * (or the CJK ones, which no space follows), a line break, or the end.
 */
const SENTENCE = /[^\n]*?(?:[.!?]+(?=\s|$)|[。！？]+|\n|$)[^\S\n]*/gu;

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** A sentence longer than a chunk, cut between words, or between characters in a run with no spaces. */
function pieces(sentence: string): string[] {
  if (bytes(sentence) <= CHUNK_MAX_BYTES) return sentence ? [sentence] : [];
  const out: string[] = [];
  let current = '';
  for (const word of sentence.match(/\S+\s*|\s+/g) ?? []) {
    for (const part of bytes(word) <= CHUNK_MAX_BYTES ? [word] : cut(Array.from(word), CHUNK_MAX_BYTES)) {
      if (current && bytes(current) + bytes(part) > CHUNK_MAX_BYTES) {
        out.push(current);
        current = '';
      }
      current += part;
    }
  }
  if (current) out.push(current);
  return out;
}

/** Characters in runs of at most `max` bytes. */
function cut(chars: string[], max: number): string[] {
  const parts: string[] = [];
  let start = 0;
  let size = 0;
  chars.forEach((char, index) => {
    const charBytes = bytes(char);
    if (size + charBytes > max) {
      parts.push(chars.slice(start, index).join(''));
      start = index;
      size = 0;
    }
    size += charBytes;
  });
  if (start < chars.length) parts.push(chars.slice(start).join(''));
  return parts;
}

/** At most `max` bytes: the start and the end, where a long message usually puts its question. */
export function headAndTail(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  const half = Math.floor(max / 2) - 3;
  const head = cut(Array.from(text.slice(0, half)), half)[0] ?? '';
  const tail = cut(Array.from(text.slice(-half)).reverse(), half)[0] ?? '';
  return `${head} … ${Array.from(tail).reverse().join('')}`;
}

/** Lower case without accents, as FTS5's unicode61 tokenizer with remove_diacritics 2 sees text. */
export function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Scripts written without spaces between words. */
const UNSPACED = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmr}\p{scx=Mymr}]/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

export function isUnspaced(word: string): boolean {
  return UNSPACED.test(word);
}

/**
 * The words of a text, folded and in order. Where a script puts no spaces between them they are found by
 * dictionary, so a name or a rare word may come out as single characters.
 */
export function wordsOf(text: string): string[] {
  const words: string[] = [];
  for (const [run] of text.normalize('NFKC').matchAll(WORD)) {
    if (!isUnspaced(run)) words.push(fold(run));
    else for (const { segment } of segmenter.segment(run)) words.push(fold(segment));
  }
  return words.filter(Boolean);
}

/** An English word without its ending, so that "prices" and "pricing" are "price"; anything else as it is. */
export function stem(word: string): string {
  if (!/^[a-z]{4,}$/.test(word)) return word;
  const bare = word.replace(/(?:ies|ied)$/, 'y').replace(/^([a-z]{3,}?)(?:ing|ed|es|s|e)$/, '$1');
  return bare.replace(/([b-df-hj-np-tv-z])\1$/, '$1');
}

/** Whether two folded words are forms of one ("diabetes" and "diabetic"), as far as spelling tells. */
export function sameWord(a: string, b: string): boolean {
  if (stem(a) === stem(b)) return true;
  if (/\d/.test(a + b)) return false;
  const longer = Math.max(a.length, b.length);
  let shared = 0;
  while (shared < longer && a[shared] === b[shared]) shared++;
  return shared >= WORD_KEY_CHARS && shared * 4 >= longer * 3;
}

/** Words that `sameWord` could match by spelling start with the same characters, this many. */
export const WORD_KEY_CHARS = 6;

/** The words of a search box query, folded, at most a dozen. Everything else in it is ignored. */
export function queryTerms(query: string): string[] {
  const words = fold(query.slice(0, QUERY_MAX_CHARS)).match(WORD) ?? [];
  return [...new Set(words)].slice(0, QUERY_MAX_TERMS);
}

/**
 * Words too common to pick out a message alone: matched one at a time ("the", "home") they bring in every
 * message that happens to use them. Words shorter than MIN_DISTINCTIVE_CHARS ("at") go the same way.
 */
const COMMON = new Set(
  `about after again all also and any are back been before being both but can could day days did does doing
  down each even every for from get getting give going good got great had has have help her here him his home
  how into its just know let like look made make many may more most much must need new not nothing now old one
  only other our out over people please put really said same say see she should some something such take tell
  than thank thanks that the them then there these they thing things think this those through time too two use
  very want was way well were what when where which while who why will with would year years yes yet you your`.split(
    /\s+/,
  ),
);
const MIN_DISTINCTIVE_CHARS = 3;

/** The terms worth matching on their own, for when a message need not have every word of the query. */
export function distinctiveTerms(terms: string[]): string[] {
  return terms.filter((term) => term.length >= MIN_DISTINCTIVE_CHARS && !COMMON.has(term));
}

/**
 * An FTS5 expression that can never be a syntax error: every term is a quoted prefix, and terms hold
 * only letters and digits, so quotes, operators (AND, OR, NOT, NEAR), column filters, `-`, `^`, `*` and
 * brackets in what was typed never reach FTS5 as syntax.
 */
export function ftsQuery(terms: string[], mode: 'all' | 'any'): string {
  return terms.map((term) => `"${term}"*`).join(mode === 'all' ? ' ' : ' OR ');
}

/** Words in `text` that start with one of `terms`, as [start, end) ranges. */
export function highlightRanges(text: string, terms: string[]): [number, number][] {
  if (terms.length === 0) return [];
  const ranges: [number, number][] = [];
  for (const match of text.matchAll(WORD)) {
    const word = fold(match[0]);
    if (terms.some((term) => word.startsWith(term))) ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

/**
 * One line of plain text around the first matching word (or from the start when nothing matches),
 * cut at word boundaries with an ellipsis where text was left out, and the ranges to emphasise in it.
 */
export function snippet(text: string, terms: string[]): { snippet: string; highlights: [number, number][] } {
  const line = text.replace(/\s+/g, ' ').trim();
  const first = highlightRanges(line, terms)[0]?.[0] ?? 0;
  let start = first <= SNIPPET_LEAD ? 0 : first - SNIPPET_LEAD;
  let end = Math.min(line.length, start + SNIPPET_CHARS);
  if (end === line.length) start = Math.max(0, end - SNIPPET_CHARS);
  if (start > 0) {
    const space = line.indexOf(' ', start);
    start = space !== -1 && space < first ? space + 1 : start;
  }
  if (end < line.length) {
    const space = line.lastIndexOf(' ', end);
    end = space > Math.max(start, first) ? space : end;
  }
  const body = `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
  return { snippet: body, highlights: highlightRanges(body, terms) };
}

/** `text` on one line, at most `max` characters, cut at a word with an ellipsis. */
export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= max) return line;
  const cut = line.lastIndexOf(' ', max - 1);
  return `${line.slice(0, cut > max / 2 ? cut : max - 1).trimEnd()}…`;
}
