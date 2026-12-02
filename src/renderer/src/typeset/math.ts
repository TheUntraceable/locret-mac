// Ported from r-notes (packages/doc/src/math.ts and the web app's typeset/math.ts), which decide
// there whether a model's maths typesets; kept close to the original so fixes can be carried over.
import katex from 'katex';
import type { Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

type MdNode = {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: Record<string, unknown>;
};

// Stands in for a `$` that must stay literal. It is one UTF-16 unit, like `$`, so source offsets
// still hold, and a symbol, like `$`, so emphasis flanking around it is unchanged.
export const literalDollar = '₰';

const codeFence = /^[\s>]*(`{3,}(?=[^`]*$)|~{3,})/;
const mathFence = /^[\s>]*\$\$\s*$/;
const displayOpen = /^[\s>]*\\\[\s*$/;
const displayClose = /^[\s>]*\\\]\s*$/;
const tableRow = /^[\s>]*\|/;
const heading = /^[\s>]*#{1,6}(?:\s|$)/;
const blockStart = /^[\s>]*(?:[-*+]\s|\d{1,9}[.)]\s)/;

function runLength(text: string, i: number, ch: string) {
  let j = i;
  while (text[j] === ch) j++;
  return j - i;
}

function escapedAt(text: string, i: number) {
  let n = 0;
  while (text[i - 1 - n] === '\\') n++;
  return n % 2 === 1;
}

// A pair of single dollars is a formula only where it cannot be prices or shell variables
// (`$10–$20`, `$HOME/$USER`, `${A}/${B}`, `$5 or 5$`). Content that starts with a digit and holds a
// space counts as a price unless it also has a command, script, brace or operator, as maths here
// so often does (`$12\ \text{m}$`, `$2x + 3$`).
function isInlineMath(text: string, open: number, close: number) {
  const content = text.slice(open + 1, close);
  if (!content || /^\s|\s$/.test(content)) return false;
  if (/[\w{(]/.test(text[close + 1] ?? '')) return false;
  return !(/^\d/.test(content) && /\s/.test(content) && !/[\\^_{}=+\-<>]/.test(content));
}

// Scans one paragraph, heading or table cell as micromark reads it, so a code span or a `$$…$$` run
// is skipped whole. `\(…\)` and `\[…\]` become `$$…$$` of the same length, and a lone `$` that is
// not a formula becomes `literalDollar`, which remark-math never pairs.
function scanInline(text: string, start: number, end: number, out: string[], literal: boolean) {
  // Once a closing delimiter is missing from the rest of the chunk it is missing for every later
  // opener too; remembering that keeps a run of unclosed openers linear instead of quadratic.
  const unclosed = new Set<string>();
  let i = start;
  while (i < end) {
    const c = text[i];
    if (c === '\\') {
      const n = runLength(text, i, '\\');
      const next = text[i + n];
      if (n % 2 === 1 && (next === '(' || next === '[')) {
        const closing = next === '(' ? '\\)' : '\\]';
        let k = unclosed.has(closing) ? -1 : text.indexOf(closing, i + n + 1);
        while (k !== -1 && k < end && escapedAt(text, k)) k = text.indexOf(closing, k + 1);
        if (k !== -1 && k + 1 < end) {
          out[i + n - 1] = out[i + n] = out[k] = out[k + 1] = '$';
          i = k + 2;
          continue;
        }
        unclosed.add(closing);
      }
      i += n + (n % 2);
    } else if (c === '`' || (c === '$' && runLength(text, i, '$') > 1)) {
      const n = runLength(text, i, c);
      let k = i + n;
      while (k < end) {
        const m = runLength(text, k, c);
        if (m === n) break;
        k += Math.max(m, 1);
      }
      i = k < end ? k + n : i + n;
    } else if (c === '$') {
      let k = i + 1;
      while (k < end && text[k] !== '$') k++;
      if (k < end && runLength(text, k, '$') === 1 && isInlineMath(text, i, k)) {
        i = k + 1;
        continue;
      }
      if (literal) out[i] = literalDollar;
      i++;
    } else i++;
  }
}

// Without one of these no formula can be found, so nothing needs parsing for maths.
export function mayHoldMath(text: string): boolean {
  return text.includes('$') || /\\[([]/.test(text);
}

// The text's length never changes, so every source offset still holds. CommonMark reads `\(` and
// `\[` as escaped brackets, hence their rewrite to dollar maths. A `\[` alone on a line opens a
// `$$` block when a `\]` alone on a line closes it, or when nothing closes it before the text ends.
// Paragraph and cell boundaries are found line by line, close enough to micromark's that a missed
// one only leaves a `$` literal.
export function prepareMath(text: string, literal = !text.includes(literalDollar)) {
  if (!mayHoldMath(text)) return text;
  const out = text.split('');
  const lines: [number, number][] = [];
  for (let s = 0; s <= text.length; ) {
    const e = text.indexOf('\n', s);
    lines.push([s, e === -1 ? text.length : e]);
    s = e === -1 ? text.length + 1 : e + 1;
  }
  const start = (n: number) => lines[n]?.[0] ?? text.length;
  const end = (n: number) => lines[n]?.[1] ?? text.length;
  const line = (n: number) => text.slice(start(n), end(n));
  let last = lines.length;
  while (last > 0 && !line(last - 1).trim()) last--;
  let chunk = -1;
  // Where the last unclosed `\[` stopped looking: a later `\[` above that line stops there too.
  let openUntil = -1;
  const flush = (at: number) => {
    if (chunk !== -1) scanInline(text, chunk, at, out, literal);
    chunk = -1;
  };
  for (let n = 0; n < lines.length; n++) {
    const s = start(n);
    const e = end(n);
    const l = line(n);
    const fence = codeFence.exec(l)?.[1];
    if (fence || mathFence.test(l)) {
      flush(s);
      const close = fence ? new RegExp(`^[\\s>]*${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`) : mathFence;
      while (++n < lines.length && !close.test(line(n)));
      continue;
    }
    if (displayOpen.test(l) && n >= openUntil) {
      let m = n + 1;
      while (m < last && line(m).trim() && !line(m).includes('\\]')) m++;
      const closed = m < last && displayClose.test(line(m));
      if (closed || m >= last) {
        flush(s);
        const at = s + l.indexOf('\\[');
        out[at] = out[at + 1] = '$';
        if (closed) {
          const to = start(m) + line(m).indexOf('\\]');
          out[to] = out[to + 1] = '$';
        }
        n = m;
        continue;
      }
      openUntil = m;
    }
    if (!l.trim()) flush(s);
    else if (heading.test(l)) {
      flush(s);
      scanInline(text, s, e, out, literal);
    } else if (tableRow.test(l)) {
      flush(s);
      let cell = s;
      for (let k = s; k <= e; k++) {
        if (k === e || (text[k] === '|' && !escapedAt(text, k))) {
          scanInline(text, cell, k, out, literal);
          cell = k + 1;
        }
      }
    } else {
      if (blockStart.test(l)) flush(s);
      if (chunk === -1) chunk = s;
    }
  }
  flush(text.length);
  return out.join('');
}

export function remarkLiteralDollars() {
  const restore = (node: MdNode) => {
    const fields = node as Record<string, unknown>;
    for (const key of ['value', 'url', 'title', 'alt', 'label', 'identifier']) {
      const v = fields[key];
      if (typeof v === 'string' && v.includes(literalDollar)) {
        fields[key] = v.replaceAll(literalDollar, '$');
      }
    }
    node.children?.forEach(restore);
  };
  return restore;
}

// remark-math makes display maths only from `$$` fenced on lines of its own, but `$$…$$` inside a
// line, the form models write most, parses as inline maths. Those, and `\[…\]`, are told apart by
// the source and set in display mode; `\(…\)` stays inline.
export function isDisplayAt(source: string, start: number): boolean {
  return source.startsWith('$$', start) || source.startsWith('\\[', start);
}

export function remarkDisplayDollars({ source }: { source: string }) {
  return (tree: MdNode) => {
    const walk = (node: MdNode) => {
      for (const child of node.children ?? []) {
        if (child.type === 'inlineMath') {
          const start = child.position?.start.offset;
          if (start !== undefined && isDisplayAt(source, start)) {
            child.data = {
              ...child.data,
              hProperties: { className: ['language-math', 'math-display'] },
            };
          }
        } else walk(child);
      }
    };
    walk(tree);
  };
}

// maxExpand counts expansions, not the tokens they produce: one definition with a long body,
// expanded maxExpand times, takes minutes and gigabytes. Nothing a person or their AI writes needs
// its own commands, so every way of defining one is a parse error, shown like any other. KaTeX
// builds \tag, \nonumber and \notag on \gdef: \tag fails with it, and the other two, which models
// write in aligned working out of habit, expand to nothing (an `align` then keeps its numbers).
const definers = [
  '\\def',
  '\\gdef',
  '\\edef',
  '\\xdef',
  '\\let',
  '\\futurelet',
  '\\global',
  '\\long',
  '\\newcommand',
  '\\renewcommand',
  '\\providecommand',
];

const refuseDefinition = (): never => {
  throw new katex.ParseError('Defining commands is not supported here');
};

// `trust` stays off, so \href, \url, \includegraphics and \html… are errors, never links, fetches
// or attributes. An unparseable formula shows its source in the error colour rather than throwing.
export const katexOptions = {
  trust: false,
  strict: 'ignore',
  maxSize: 10,
  maxExpand: 1000,
  errorColor: 'var(--color-danger-fg)',
  macros: {
    ...Object.fromEntries(definers.map((name) => [name, refuseDefinition])),
    '\\nonumber': '',
    '\\notag': '',
  },
} as const;

// The tree comes from `prepareMath(source)`, whose offsets are `source`'s, so the source as written
// can be read at a node's position.
export function remarkPluginsFor(source: string): Options['remarkPlugins'] {
  const plugins: Options['remarkPlugins'] = [remarkGfm, remarkMath];
  if (!source.includes(literalDollar)) plugins.push(remarkLiteralDollars);
  plugins.push([remarkDisplayDollars, { source }]);
  return plugins;
}
