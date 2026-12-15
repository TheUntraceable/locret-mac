import { plainText } from '../search/text';
import { numbersInWords } from './numbers';

export interface Passage {
  /** What to say; empty for something passed over, such as a block of code. */
  text: string;
  /** Where in the Markdown the next passage starts. */
  next: number;
  /** Silence to leave after it. */
  pauseMs: number;
}

const PARAGRAPH_PAUSE_MS = 350;
/** Long enough for the voice to find its tone; a sentence shorter than this is said with the one after it. */
const MIN_CHARS = 40;
/** The first thing said may be shorter, so that speech starts sooner. */
const MIN_FIRST_CHARS = 12;
const MAX_CHARS = 240;

const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|no|mr|mrs|ms|dr|prof|st|[A-Z])\.$/i;
const SENTENCE_END = /[.!?…][)\]"'”’*_]*(?=\s)|[。！？]/gu;

/**
 * The next thing to say of a reply in Markdown, or null when there is nothing more or, while it is still
 * being written (`finished` false), when what there is may yet change how it reads.
 *
 * Whole lines are what Markdown gives meaning to, so a line is cut only after a sentence, and only where no
 * emphasis, code span or link is still open. Code blocks and display maths are passed over: read aloud
 * they are noise.
 */
export function nextPassage(markdown: string, from: number, finished: boolean): Passage | null {
  let start = from;
  while (start < markdown.length && /\s/.test(markdown[start] ?? '')) start++;
  if (start >= markdown.length) return null;

  const newline = markdown.indexOf('\n', start);
  const complete = newline !== -1 || finished;
  const end = newline === -1 ? markdown.length : newline;
  const line = markdown.slice(start, end);

  const fence = /^(`{3,}|~{3,}|\$\$|\\\[)/.exec(line)?.[1];
  if (fence) return passOver(markdown, start, fence, finished);
  // Could still turn into a fence, a table or a rule.
  if (!complete && /^[`~$\\|*_=-]{1,3}$/.test(line)) return null;

  const atLineStart = start === 0 || markdown.slice(from, start).includes('\n') || markdown[start - 1] === '\n';
  if (atLineStart && line.startsWith('|')) {
    if (!complete) return null;
    const rule = /^[|\s:-]+$/.test(line);
    const cells = line.split(/(?<!\\)\|/).map((cell) => say(plainText(cell)));
    return { text: rule ? '' : cells.filter(Boolean).join(', '), next: end, pauseMs: 0 };
  }

  const least = from === 0 ? MIN_FIRST_CHARS : MIN_CHARS;
  let cut = 0;
  for (const match of line.matchAll(SENTENCE_END)) {
    const stop = match.index + match[0].length;
    const sentence = line.slice(0, stop);
    // "1. " opens a list item and "e.g. " goes on; neither ends anything.
    if (/^\s*\d{1,9}\.$/.test(sentence) || ABBREVIATION.test(sentence) || !closed(sentence)) continue;
    if (cut > 0 && stop > MAX_CHARS) break;
    cut = stop;
    if (cut >= least) break;
  }
  const wholeLine = complete && (cut === 0 || line.slice(cut).trim() === '' || cut < least);
  if (wholeLine) return { text: say(plainText(line)), next: end, pauseMs: PARAGRAPH_PAUSE_MS };
  if (cut < least) return null;
  return { text: say(plainText(line.slice(0, cut))), next: start + cut, pauseMs: 0 };
}

/** A passage in lengths made one at a time, so a sentence that goes on and on does not hold up the sound. */
export function lengths(text: string): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > MAX_CHARS) {
    const head = rest.slice(0, MAX_CHARS);
    const clause = Math.max(
      ...[...head.matchAll(/[,;:.!?]["'”’)]*\s/g)].map((match) => match.index + match[0].length),
      0,
    );
    const space = head.lastIndexOf(' ') + 1;
    const cut = clause > MAX_CHARS / 3 ? clause : space > 0 ? space : MAX_CHARS;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  if (rest.trim()) pieces.push(rest.trim());
  return pieces;
}

function passOver(markdown: string, start: number, fence: string, finished: boolean): Passage | null {
  const close = fence === '\\[' ? '\\]' : fence;
  const at = markdown.indexOf(close, start + fence.length);
  if (at === -1) return finished ? { text: '', next: markdown.length, pauseMs: 0 } : null;
  const after = markdown.indexOf('\n', at);
  if (after === -1 && !finished) return null;
  return { text: '', next: after === -1 ? markdown.length : after, pauseMs: PARAGRAPH_PAUSE_MS };
}

function closed(text: string): boolean {
  const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
  const outsideCode = text.replace(/`[^`]*`/g, '');
  if (outsideCode.includes('`')) return false;
  if (count(/\*\*/g) % 2 === 1 || count(/__/g) % 2 === 1) return false;
  return (outsideCode.match(/\[/g)?.length ?? 0) === (outsideCode.match(/\]/g)?.length ?? 0);
}

/** Plain text as it is said: no addresses, emoji or stray symbols, and numbers in words, which the model needs. */
function say(text: string): string {
  const spoken = numbersInWords(
    text
      .replace(/https?:\/\/(?:www\.)?([^\s/)]+)[^\s)]*/g, '$1')
      .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u{fe0f}|\u{200d}|\u{20e3}/gu, '')
      .replace(/\s*[—–]\s+|\s+[—–]\s*/g, ', ')
      .replace(/\s*(?:→|⇒|->|=>)\s*/g, ' to ')
      .replace(/(\w)\s*&\s*(\w)/g, '$1 and $2')
      .replace(/\s*=\s*/g, ' equals ')
      .replace(/[*_`~#^|<>{}\\•·]/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .replace(/ ([,.!?;:])/g, '$1')
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : '';
}
