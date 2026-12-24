import type { Block } from './blocks';

// Most of what the Markdown parser does takes time in proportion to the text, but some of it goes over
// everything before each new piece: emphasis, brackets and words within a paragraph, lines within a block, quotes
// and lists within each other. A reply is whatever the model was led to write, and the last chat opens again on
// unlock, so a few kilobytes of `*a_ ` must not hold the window. Rounded up from measurements on an M-series Mac.
const MICROSECONDS = { char: 3, codeChar: 0.4, block: 90, mark: 0.012, token: 0.003, line: 0.018, depth: 0.1 };

/** Milliseconds one block, and all the blocks of one text, may take to typeset. Ordinary replies come to a few. */
const BLOCK_MS = 250;
const TEXT_MS = 1_000;

const container = /[ \t]*(?:>|[-*+](?=\s|$)|\d{1,9}[.)](?=\s|$))/y;
const blank = /^[ \t]*$/;
const heading = /^ {0,3}#{1,6}[ \t]/;
const listItem = /^( *)([-*+]|(\d{1,9})[.)])( +)\S/;
const delimiterRow = /^ {0,3}\|?(?: *:?-+:? *\|)* *:?-+:? *\|? *$/;
const fenceOpen = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;
// Lines after which one that looks like a fence or a table may not be: it could be inside HTML, maths, a quote, a
// list item or a definition, or have just left one.
const enclosing = /^(?:[ \t]|[<>$[]|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$))/;

const cellsIn = (line: string) =>
  line
    .replace(/\\\|/g, '')
    .replace(/^ *\||\| *$/g, '')
    .split('|').length;

/**
 * An upper estimate, in milliseconds. Emphasis and brackets pair up within one paragraph, item or table row, so
 * those are where a run of marks ends; wherever the parser might not agree that one has, the run goes on.
 */
export function typesettingCost(text: string): number {
  let cost = MICROSECONDS.block;
  let lines = 0;
  let marks = 0;
  let tokens = 0;
  let previous = '';
  let simple = true;
  let table = false;
  let closing: RegExp | null = null;
  // The columns at which the text of each open list item starts.
  let items: number[] = [];
  const endRun = () => {
    cost += MICROSECONDS.mark * marks * marks + MICROSECONDS.token * tokens * tokens;
    marks = 0;
    tokens = 0;
  };

  for (const line of text.split(/\r\n?|\n/)) {
    if (closing) {
      cost += MICROSECONDS.codeChar * line.length;
      if (closing.test(line)) closing = null;
      continue;
    }
    lines++;
    cost += MICROSECONDS.char * line.length;
    let depth = 0;
    container.lastIndex = 0;
    while (container.test(line)) depth++;
    cost += MICROSECONDS.depth * depth * depth;

    if (simple && enclosing.test(line)) simple = false;
    const opened = simple ? fenceOpen.exec(line) : null;
    const fence = opened?.[1] ?? opened?.[2];
    if (fence) closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);

    const item = listItem.exec(line);
    if (blank.test(line)) {
      endRun();
      table = false;
    } else if (fence || heading.test(line)) {
      endRun();
      table = false;
      items = [];
    } else if (item) {
      const indent = item[1]?.length ?? 0;
      const open = items.filter((column) => column <= indent);
      // Only a list numbered from 1 can begin in the middle of a paragraph, and nothing indented by four can.
      const begins = open.length < items.length || !item[3] || Number(item[3]) === 1 || blank.test(previous);
      if (indent - (open.at(-1) ?? 0) < 4 && begins) {
        endRun();
        const gap = item[4]?.length ?? 1;
        items = [...open, indent + (item[2]?.length ?? 1) + (gap > 4 ? 1 : gap)];
      }
    } else if (/^[^\w\s]/.test(line)) {
      // Perhaps a rule, HTML or a quote: the list may be over.
      items = [];
    }
    if (table) endRun();
    else if (simple && !item && delimiterRow.test(line) && cellsIn(line) === cellsIn(previous)) table = true;
    marks += line.length - line.replace(/[*_~[\]<]/g, '').length;
    tokens += line.match(/\w+|[^\w\s]/g)?.length ?? 0;
    previous = line;
  }
  endRun();
  return (cost + MICROSECONDS.line * lines * lines) / 1_000;
}

/** Characters of maths one block, and one text, may have typeset: KaTeX takes about 25 µs for each. */
const BLOCK_MATHS = 10_000;
const TEXT_MATHS = 40_000;

/** Shares a text's maths out among its blocks, first come first served. */
export class MathsBudget {
  readonly #spent = new Map<number, number>();
  #total = 0;

  /** For one typesetting of the block at `start`, which replaces what an earlier one spent. */
  forBlock(start: number): (length: number) => boolean {
    this.#total -= this.#spent.get(start) ?? 0;
    this.#spent.delete(start);
    return (length) => {
      const own = (this.#spent.get(start) ?? 0) + length;
      if (own > BLOCK_MATHS || this.#total + length > TEXT_MATHS) return false;
      this.#spent.set(start, own);
      this.#total += length;
      return true;
    };
  }
}

export interface CostedBlock extends Block {
  /** Shown as it was written: typesetting it would hold the window. */
  plain: boolean;
}

/** Which blocks are typeset. Once a text has used up its time the rest of it is one plain block. */
export function affordable(blocks: Block[], markdown: string): CostedBlock[] {
  const costed: CostedBlock[] = [];
  let left = TEXT_MS;
  for (const block of blocks) {
    const cost = typesettingCost(block.text);
    const plain = cost > BLOCK_MS;
    if (!plain) left -= cost;
    if (left < 0) {
      costed.push({ start: block.start, text: markdown.slice(block.start), plain: true });
      break;
    }
    costed.push({ ...block, plain });
  }
  return costed;
}
